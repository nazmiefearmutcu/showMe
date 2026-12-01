//! Tauri `invoke` commands exposed to the frontend.
//!
//! Each command is a thin façade — actual work lives in the corresponding
//! module (sidecar / dock / biometric / filesystem). Keep this file small
//! and the I/O boundaries flat.

use crate::{biometric, dock, filesystem, ipc, notifications as notif, presets, AppState, SidecarHealth};
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Window, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;

/// Maximum size of a serialized workspace JSON, in bytes (FUNC-04 P0).
/// 1 MiB is comfortably larger than any real layout tree but small enough
/// that a malicious renderer cannot DoS the disk by writing GB-sized blobs.
const MAX_WORKSPACE_BYTES: usize = 1_048_576;

// SEC-04 P1 — caps on user-controlled command inputs. Pinned conservatively;
// the frontend has no legitimate need to push above any of these.
const MAX_LOG_MSG_BYTES: usize = 4 * 1024;
const MAX_NOTIFY_TITLE_BYTES: usize = 256;
const MAX_NOTIFY_BODY_BYTES: usize = 2 * 1024;
const MAX_WINDOW_LABEL: usize = 64;
const MAX_WINDOW_TITLE: usize = 256;
const MAX_WINDOW_URL: usize = 1024;
/// Allow-list of log levels accepted by `write_log_entry`. Anything else
/// is silently downgraded to `debug` and a warning is logged once on the
/// Rust side so a forgotten typo never gets silently dropped.
const VALID_LOG_LEVELS: &[&str] = &["error", "warn", "info", "debug", "trace"];

#[derive(Serialize, Clone, Debug)]
pub struct PortPayload {
    pub port: Option<u16>,
}

#[tauri::command]
pub fn sidecar_status(state: State<'_, AppState>) -> SidecarHealth {
    state.sidecar_health.read().clone()
}

#[tauri::command]
pub fn sidecar_port(state: State<'_, AppState>) -> PortPayload {
    PortPayload { port: *state.sidecar_port.read() }
}

/// Return the per-boot auth token shared with the Python sidecar. The
/// frontend attaches this to every HTTP/WS call as `X-ShowMe-Token` so a
/// co-resident process on loopback cannot reach the broker/portfolio
/// endpoints (ARCH-05 P2). Returns `None` if the sidecar has not booted
/// yet — callers should listen on the `sidecar:auth_token` event.
#[tauri::command]
pub fn sidecar_auth_token(state: State<'_, AppState>) -> Option<String> {
    state.sidecar_auth_token.read().clone()
}

#[tauri::command]
pub fn open_data_folder(state: State<'_, AppState>) -> Result<(), String> {
    let root = state.data_root.read().clone();
    let Some(p) = root else { return Err("data root not initialized".into()) };
    open_folder_in_finder(p.to_string_lossy().as_ref())
}

/// Largest file the native Save As and Save a copy paths write. Matches the managed store cap in files.py.
const MAX_SAVE_BYTES: usize = 20 * 1024 * 1024;

/// A failed native save. `category` uses the same names as files.py (folder_missing, permission_denied,
/// file_locked, disk_full, incomplete_write, write_failed) so the renderer maps them to one set of causes.
#[derive(Serialize, Clone, Debug)]
pub struct FileWriteFailure {
    pub category: &'static str,
    pub reason: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct FileWriteResult {
    pub path: String,
    pub size_bytes: usize,
}

fn write_failure(category: &'static str, detail: &str) -> FileWriteFailure {
    let text = match category {
        "folder_missing" => "the folder does not exist; choose another folder",
        "permission_denied" => "the folder is not writable; choose another folder or fix its permissions",
        "file_locked" => "the file is open in another program; close it there and retry",
        "disk_full" => "the disk is full; free some space and retry",
        "incomplete_write" => "the write did not finish; the existing file was left unchanged",
        _ => "the file could not be written",
    };
    FileWriteFailure { category, reason: format!("{text} ({detail})") }
}

/// Map one I/O error from a save step to a category. Mirrors classify_write_error in files.py.
fn classify_save_error(err: &std::io::Error, stage: &str) -> &'static str {
    if err.kind() == std::io::ErrorKind::NotFound {
        return "folder_missing";
    }
    match err.raw_os_error() {
        Some(32) | Some(33) => return "file_locked", // Windows sharing or lock violation
        Some(28) | Some(112) => return "disk_full",  // ENOSPC on Unix, ERROR_DISK_FULL on Windows
        _ => {}
    }
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        // On replace, a denied rename means the target is held open by another program.
        return if stage == "replace" { "file_locked" } else { "permission_denied" };
    }
    if stage == "write" || stage == "sync" {
        "incomplete_write"
    } else {
        "write_failed"
    }
}

/// Write `bytes` to `target` through a temporary sibling file and a rename, so an interrupted write never
/// leaves a half-written file under the chosen name. The existing target is replaced only at the end.
fn write_file_atomically(target: &Path, bytes: &[u8]) -> Result<(), FileWriteFailure> {
    use std::io::Write as _;
    let dir = match target.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    if !dir.is_dir() {
        return Err(write_failure("folder_missing", &format!("open: {}", dir.display())));
    }
    let base = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(".{base}.{}.{nonce}.part", std::process::id()));

    let staged = (|| -> Result<(), (&'static str, std::io::Error)> {
        let mut file = fs::File::create(&tmp).map_err(|e| ("open", e))?;
        file.write_all(bytes).map_err(|e| ("write", e))?;
        file.sync_all().map_err(|e| ("sync", e))?;
        Ok(())
    })();
    if let Err((stage, err)) = staged {
        let _ = fs::remove_file(&tmp);
        return Err(write_failure(classify_save_error(&err, stage), &format!("{stage}: {err}")));
    }
    if let Err(err) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(write_failure(classify_save_error(&err, "replace"), &format!("replace: {err}")));
    }
    Ok(())
}

/// The renderer names a save target only through the native save dialog, which returns an absolute path.
fn validated_save_target(path: &str) -> Result<PathBuf, FileWriteFailure> {
    let candidate = PathBuf::from(path);
    if path.trim().is_empty() || !candidate.is_absolute() {
        return Err(write_failure("write_failed", "no absolute file path was given"));
    }
    Ok(candidate)
}

/// Resolve a path the renderer names to a file inside the managed store, or refuse it. Open and reveal
/// only ever run on files showMe itself stored, never on an arbitrary path from the renderer.
fn managed_file(state: &AppState, raw: &str) -> Result<PathBuf, String> {
    let root = state.data_root.read().clone().ok_or("data root not initialized")?;
    let store = root
        .join("state")
        .join("files")
        .canonicalize()
        .map_err(|e| format!("managed store unavailable: {e}"))?;
    let file = PathBuf::from(raw)
        .canonicalize()
        .map_err(|_| "file is not in the managed store".to_string())?;
    if !file.starts_with(&store) || !file.is_file() {
        return Err("file is not in the managed store".into());
    }
    Ok(plain_path(&file))
}

/// Canonical paths on Windows carry a `\\?\` (or `\\?\UNC\`) prefix, which explorer does not accept
/// in its arguments. The prefix is removed once the path has been checked against the store.
fn plain_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    match text.strip_prefix(r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => path.to_path_buf(),
    }
}

/// Extensions that run code when opened. A file uploaded into the store can carry any name, so
/// these are shown in their folder instead of being launched.
const EXECUTABLE_EXTENSIONS: &[&str] = &[
    "exe", "com", "bat", "cmd", "msi", "msp", "ps1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "scr", "lnk",
    "reg", "hta", "cpl", "msc", "jar", "app", "command", "sh", "pkg",
];

/// True when the file name ends in a code-running extension. Trailing dots and spaces are ignored
/// because Windows strips them when it resolves a name.
fn is_executable_like(file: &Path) -> bool {
    let Some(name) = file.file_name() else { return false };
    let name = name.to_string_lossy().trim_end_matches(['.', ' ']).to_ascii_lowercase();
    match name.rsplit_once('.') {
        Some((_, ext)) => EXECUTABLE_EXTENSIONS.contains(&ext),
        None => false,
    }
}

/// Save bytes to a path the user chose in the native save dialog. Writes through a temp file and a rename.
#[tauri::command]
pub fn write_file_to_path(path: String, bytes: Vec<u8>) -> Result<FileWriteResult, FileWriteFailure> {
    ipc::check("write_file_to_path").map_err(|e| write_failure("write_failed", &e))?;
    if bytes.len() > MAX_SAVE_BYTES {
        return Err(write_failure("write_failed", "the file is larger than the 20 MB save limit"));
    }
    let target = validated_save_target(&path)?;
    write_file_atomically(&target, &bytes)?;
    Ok(FileWriteResult { path, size_bytes: bytes.len() })
}

/// Copy a managed file, byte for byte, to a path chosen in the native save dialog.
#[tauri::command]
pub fn copy_managed_file_to_path(
    state: State<'_, AppState>,
    source: String,
    path: String,
) -> Result<FileWriteResult, FileWriteFailure> {
    ipc::check("copy_managed_file_to_path").map_err(|e| write_failure("write_failed", &e))?;
    let from = managed_file(&state, &source).map_err(|e| write_failure("write_failed", &e))?;
    let bytes = fs::read(&from)
        .map_err(|e| write_failure("write_failed", &format!("could not read the stored file: {e}")))?;
    if bytes.len() > MAX_SAVE_BYTES {
        return Err(write_failure("write_failed", "the file is larger than the 20 MB save limit"));
    }
    let target = validated_save_target(&path)?;
    write_file_atomically(&target, &bytes)?;
    Ok(FileWriteResult { path, size_bytes: bytes.len() })
}

/// Largest notebook the native open dialog reads, in bytes (matches the save limit).
const MAX_OPEN_BYTES: u64 = 20 * 1024 * 1024;

/// Text of a file the user picked in the native open dialog.
#[derive(Serialize, Clone, Debug)]
pub struct PickedTextFile {
    pub name: String,
    pub text: String,
}

/// Show the native open dialog (filtered to notebooks) and return the chosen file's text. The read
/// happens here, on the file the user picked, so the renderer never names an arbitrary path. Async so
/// the blocking dialog call never runs on the main thread. Returns None when the dialog is cancelled.
#[tauri::command]
pub async fn pick_notebook_file<R: Runtime>(app: AppHandle<R>) -> Result<Option<PickedTextFile>, String> {
    ipc::check("pick_notebook_file")?;
    let Some(picked) = app
        .dialog()
        .file()
        .add_filter("Jupyter notebook", &["ipynb", "json"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|e| format!("the chosen file has no local path: {e}"))?;
    let size = fs::metadata(&path)
        .map_err(|e| format!("could not read the file: {e}"))?
        .len();
    if size > MAX_OPEN_BYTES {
        return Err("the notebook is larger than the 20 MB open limit".into());
    }
    let bytes = fs::read(&path).map_err(|e| format!("could not read the file: {e}"))?;
    let text = String::from_utf8(bytes).map_err(|_| "the file is not UTF-8 text".to_string())?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "notebook.ipynb".to_string());
    Ok(Some(PickedTextFile { name, text }))
}

/// Largest surface or GEX CSV the native open dialog reads, in bytes (matches SURF_CSV_MAX_BYTES in the UI).
const MAX_CSV_IMPORT_BYTES: u64 = 2 * 1024 * 1024;

/// Show the native open dialog (filtered to delimited text) and return the chosen file's text for a
/// surface or GEX CSV import. Same contract as `pick_notebook_file`: the read happens here on the file
/// the user picked, so the renderer never names a path and the fs scope stays unchanged (SEC-03).
/// The 2 MB cap is checked before the file is read. Returns None when the dialog is cancelled.
#[tauri::command]
pub async fn pick_csv_file<R: Runtime>(app: AppHandle<R>) -> Result<Option<PickedTextFile>, String> {
    ipc::check("pick_csv_file")?;
    let Some(picked) = app
        .dialog()
        .file()
        .add_filter("Delimited text", &["csv", "tsv", "txt"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|e| format!("the chosen file has no local path: {e}"))?;
    let size = fs::metadata(&path)
        .map_err(|e| format!("could not read the file: {e}"))?
        .len();
    if size > MAX_CSV_IMPORT_BYTES {
        return Err(format!(
            "the file is {:.1} MB; the import limit is 2 MB",
            size as f64 / 1024.0 / 1024.0
        ));
    }
    let bytes = fs::read(&path).map_err(|e| format!("could not read the file: {e}"))?;
    // A UTF-8 BOM is kept here; the shared CSV parser strips it, as it does for webview imports.
    let text = String::from_utf8(bytes).map_err(|_| "the file is not UTF-8 text".to_string())?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "import.csv".to_string());
    Ok(Some(PickedTextFile { name, text }))
}

/// Open a managed file with its default application.
#[tauri::command]
pub fn open_path(state: State<'_, AppState>, path: String) -> Result<(), String> {
    ipc::check("open_path")?;
    let file = managed_file(&state, &path)?;
    if is_executable_like(&file) {
        return Err("programs and scripts are not opened from the store; use Show in folder instead".into());
    }
    open_with_default_app(&file)
}

/// Show a managed file selected in its folder.
#[tauri::command]
pub fn reveal_path(state: State<'_, AppState>, path: String) -> Result<(), String> {
    ipc::check("reveal_path")?;
    let file = managed_file(&state, &path)?;
    reveal_in_folder(&file)
}

fn open_with_default_app(file: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // explorer opens a file with the application associated with its type.
        std::process::Command::new("explorer").arg(file).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(file).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(file).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn reveal_in_folder(file: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // explorer needs "/select," and the quoted path as one exact argument, so raw_arg keeps the quoting.
        std::process::Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", file.display()))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg("-R").arg(file).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let parent = file.parent().unwrap_or(file);
        std::process::Command::new("xdg-open").arg(parent).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize, Clone, Debug)]
pub struct InstallResult {
    pub ok: bool,
    pub source: String,
    pub target: String,
    pub already_installed: bool,
}

#[tauri::command]
pub async fn install_to_applications<R: Runtime>(
    app: AppHandle<R>,
    auth_token: String,
) -> Result<InstallResult, String> {
    ipc::check("install_to_applications")?;
    // SEC-04 P1 / SEC-07 P0 — gate this destructive command behind a
    // single-use biometric token. The renderer must call
    // `request_biometric` first and forward the returned `token`.
    biometric::consume_token(&auth_token)?;

    // HNT-06 — the ditto copy of a multi-hundred-MB .app bundle blocks
    // for seconds; run the whole install on the blocking pool so the
    // main thread stays responsive.
    tauri::async_runtime::spawn_blocking(move || install_to_applications_blocking(app))
        .await
        .map_err(|e| format!("install task failed: {e}"))?
}

fn install_to_applications_blocking<R: Runtime>(
    app: AppHandle<R>,
) -> Result<InstallResult, String> {
    let source = current_app_bundle().ok_or("showMe.app bundle not found")?;
    // SEC-07 P0 — canonicalize the source so a launching DMG that aliases
    // its `.app` to attacker-controlled content cannot have `ditto` copy
    // the wrong tree into `/Applications`. Also assert the canonical path
    // is itself a `.app` bundle.
    let source = source
        .canonicalize()
        .map_err(|e| format!("canonicalize source: {e}"))?;
    if source
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| !s.eq_ignore_ascii_case("app"))
        .unwrap_or(true)
    {
        return Err("source bundle does not end with .app".into());
    }

    let app_name = source
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("showMe.app");
    let target = PathBuf::from("/Applications").join(app_name);
    cleanup_legacy_app_backups();
    if same_path(&source, &target) {
        return Ok(InstallResult {
            ok: true,
            source: source.to_string_lossy().into_owned(),
            target: target.to_string_lossy().into_owned(),
            already_installed: true,
        });
    }
    #[cfg(target_os = "macos")]
    {
        let previous = PathBuf::from("/Applications/showMe.previous.app");
        retain_previous_app(&target, &previous)?;
        remove_path(&target)?;
        ditto_copy(&source, &target)?;
        cleanup_legacy_app_backups();
        let _ = tauri::Emitter::emit(&app, "app:installed", target.to_string_lossy().to_string());
        Ok(InstallResult {
            ok: true,
            source: source.to_string_lossy().into_owned(),
            target: target.to_string_lossy().into_owned(),
            already_installed: false,
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("install_to_applications is macOS-only".into())
    }
}

#[tauri::command]
pub async fn reload_function_index<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    tauri::Emitter::emit(&app, "function-index:reload", ()).map_err(|e| e.to_string())
}

/// Toggle WKWebView devtools on the main window. UI-INT-08 P3 — only
/// available in debug builds; production app refuses to expose devtools
/// because it would let a renderer compromise pivot into the embedding
/// process (eval, `process.env`, fetch).
#[tauri::command]
pub fn open_devtools<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    #[cfg(debug_assertions)]
    {
        if let Some(w) = app.get_webview_window("main") {
            w.open_devtools();
            Ok(())
        } else {
            Err("no main window".into())
        }
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = app;
        Err("devtools are disabled in release builds".into())
    }
}

#[tauri::command]
pub async fn request_biometric(reason: String) -> biometric::BiometricResult {
    if let Err(err) = ipc::check("request_biometric") {
        log::warn!("request_biometric rate-limited: {err}");
        return biometric::BiometricResult {
            allowed: false,
            reason,
            via: biometric::BioVia::Denied,
            capabilities: biometric::capabilities(),
            token: None,
        };
    }
    // HNT-06 — `biometric::evaluate` blocks on the OS prompt for up to
    // 120 s; run it on the blocking pool so the main thread (menus,
    // windows, webview) stays responsive while the prompt is open.
    let reason_for_task = reason.clone();
    match tauri::async_runtime::spawn_blocking(move || biometric::evaluate(&reason_for_task))
        .await
    {
        Ok(result) => result,
        Err(err) => {
            log::error!("request_biometric task failed: {err}");
            biometric::BiometricResult {
                allowed: false,
                reason,
                via: biometric::BioVia::Denied,
                capabilities: biometric::capabilities(),
                token: None,
            }
        }
    }
}

#[tauri::command]
pub fn biometric_capabilities() -> biometric::Capabilities {
    biometric::capabilities()
}

#[tauri::command]
pub fn set_dock_badge<R: Runtime>(app: AppHandle<R>, count: Option<i64>) {
    dock::set_badge(&app, count);
}

#[tauri::command]
pub fn request_attention<R: Runtime>(app: AppHandle<R>, critical: bool) {
    dock::request_attention(&app, critical);
}

#[tauri::command]
pub fn write_log_entry(level: String, msg: String) {
    if ipc::check("write_log_entry").is_err() {
        // Drop silently — writing a "rate limit exceeded" log line every
        // time the rate limit is exceeded would itself spam the log.
        return;
    }
    // SEC-04 P1 — cap and validate inputs before they hit the log target.
    let mut msg = msg;
    if msg.len() > MAX_LOG_MSG_BYTES {
        // HNT-01 — `String::truncate` panics when the byte cut lands
        // inside a multi-byte UTF-8 char (Turkçe text, emoji), and
        // `panic = "abort"` in release turns that into instant process
        // death. Cut on a char boundary instead: keep only the chars
        // that fully fit inside the byte budget.
        msg = msg
            .char_indices()
            .take_while(|(i, c)| i + c.len_utf8() <= MAX_LOG_MSG_BYTES)
            .map(|(_, c)| c)
            .collect();
        msg.push_str("…[truncated]");
    }
    let level = level.to_ascii_lowercase();
    let level_ref = if VALID_LOG_LEVELS.contains(&level.as_str()) {
        level.as_str()
    } else {
        log::warn!("write_log_entry: unknown level {level:?}, downgrading to debug");
        "debug"
    };
    match level_ref {
        "error" => log::error!("{msg}"),
        "warn" => log::warn!("{msg}"),
        "info" => log::info!("{msg}"),
        "trace" => log::trace!("{msg}"),
        _ => log::debug!("{msg}"),
    }
}

/// Validate a renderer-supplied window label.
///
/// SEC-04 P1 — labels are funneled into `WebviewWindowBuilder::new` and
/// later used as keys in window registries. Restrict to a friendly
/// allow-list so a renderer cannot smuggle in path-shaped tokens or
/// over-long blobs that bloat in-memory state.
fn validate_window_label(label: &str) -> Result<&str, String> {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return Err("label required".into());
    }
    if trimmed.len() > MAX_WINDOW_LABEL {
        return Err(format!("label exceeds {MAX_WINDOW_LABEL} bytes"));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("label may only contain ASCII alphanumerics, '-' or '_'".into());
    }
    Ok(trimmed)
}

/// Validate a renderer-supplied URL for `open_window`.
///
/// SEC-04 P1 — Tauri's `WebviewUrl::App` interprets the string as a path
/// inside the bundled frontend asset tree. We restrict to a path that
/// starts with `/` (or `#/`-style hash routes), reject embedded
/// `://`/control characters, cap length, and forbid path traversal.
fn validate_window_url(url: &str) -> Result<&str, String> {
    if url.is_empty() {
        return Ok("/");
    }
    if url.len() > MAX_WINDOW_URL {
        return Err(format!("url exceeds {MAX_WINDOW_URL} bytes"));
    }
    if url.chars().any(|c| c.is_control()) {
        return Err("url contains control characters".into());
    }
    if url.contains("://") {
        return Err("absolute URLs are not allowed for open_window".into());
    }
    if url.split('/').any(|seg| seg == "..") {
        return Err("url contains path-traversal segment '..'".into());
    }
    let first = url.chars().next().unwrap_or(' ');
    if !(first == '/' || first == '#') {
        return Err("url must start with '/' or '#'".into());
    }
    Ok(url)
}

#[tauri::command]
pub async fn open_window<R: Runtime>(
    app: AppHandle<R>,
    label: String,
    title: Option<String>,
    url: Option<String>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<(), String> {
    ipc::check("open_window")?;
    let validated_label = validate_window_label(&label)?.to_string();
    if let Some(w) = app.get_webview_window(&validated_label) {
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let url = url.unwrap_or_else(|| "/".to_string());
    let url = validate_window_url(&url)?.to_string();
    let title = match title {
        Some(t) if t.len() > MAX_WINDOW_TITLE => {
            return Err(format!("title exceeds {MAX_WINDOW_TITLE} bytes"));
        }
        Some(t) if t.chars().any(|c| c.is_control()) => {
            return Err("title contains control characters".into());
        }
        Some(t) => t,
        None => "showMe".into(),
    };
    let width = width.unwrap_or(1200.0).clamp(320.0, 8192.0);
    let height = height.unwrap_or(800.0).clamp(240.0, 8192.0);
    let webview_url = tauri::WebviewUrl::App(url.into());
    #[allow(unused_mut)]
    let mut builder =
        tauri::webview::WebviewWindowBuilder::new(&app, &validated_label, webview_url)
            .title(title)
            .inner_size(width, height)
            .min_inner_size(720.0, 480.0)
            .resizable(true)
            .decorations(true)
            // Transparent + Overlay is a macOS-vibrancy look. On Windows it
            // leaves a see-through strip above the UI in WebView2, so only
            // macOS gets it.
            .transparent(cfg!(target_os = "macos"))
            .shadow(true);
    #[cfg(target_os = "macos")]
    {
        builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    }
    let _ = builder.build().map_err(|e| e.to_string())?;
    Ok(())
}

fn open_folder_in_finder(path: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        std::process::Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn current_app_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    exe.ancestors()
        .find(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
        .map(Path::to_path_buf)
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

#[allow(dead_code)]
fn remove_path(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    if path.is_dir() {
        fs::remove_dir_all(path).map_err(|e| format!("remove {}: {e}", path.display()))
    } else {
        fs::remove_file(path).map_err(|e| format!("remove {}: {e}", path.display()))
    }
}

#[cfg(target_os = "macos")]
fn ditto_copy(source: &Path, target: &Path) -> Result<(), String> {
    let status = std::process::Command::new("/usr/bin/ditto")
        .arg(source)
        .arg(target)
        .status()
        .map_err(|e| format!("ditto: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("ditto exited with {status}"))
    }
}

#[cfg(target_os = "macos")]
fn retain_previous_app(target: &Path, previous: &Path) -> Result<(), String> {
    remove_path(previous)?;
    if target.exists() {
        ditto_copy(target, previous)?;
    }
    Ok(())
}

/// Remove leftover `showMe.app.bak-*` directories from previous installs.
///
/// SEC-07 P0 — the previous version called `remove_dir_all` on entries
/// matched only by name prefix, which on macOS happily traversed directory
/// symlinks. An attacker who pre-created `/Applications/showMe.app.bak-evil`
/// containing symlinks could trick this loop into wiping content outside
/// `/Applications/`. The new implementation:
///   1. canonicalizes `/Applications` once;
///   2. only deletes entries whose own `metadata().is_dir()` is true and
///      whose `file_type()` reports it is NOT a symlink;
///   3. re-canonicalizes each candidate and re-checks `starts_with` of the
///      canonical `/Applications` path before calling `remove_dir_all`.
fn cleanup_legacy_app_backups() {
    let apps_root = match Path::new("/Applications").canonicalize() {
        Ok(p) => p,
        Err(_) => return,
    };
    let Ok(entries) = fs::read_dir(&apps_root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy().to_string();
        if !(name.starts_with("showMe.app.bak-") || name.starts_with("showMe.app.backup-")) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        let path = entry.path();
        let Ok(canonical) = path.canonicalize() else { continue };
        if !canonical.starts_with(&apps_root) {
            log::warn!(
                "cleanup_legacy_app_backups: refusing to delete {} (canonical {} escapes {})",
                path.display(),
                canonical.display(),
                apps_root.display()
            );
            continue;
        }
        let _ = fs::remove_dir_all(&canonical);
    }
    // Legacy aggregate folder created by older installers — only remove
    // when it is a real directory and inside /Applications, never via
    // symlink traversal.
    let aggregate = apps_root.join("showMe.app.backups");
    if let Ok(meta) = fs::symlink_metadata(&aggregate) {
        if meta.is_dir() && !meta.file_type().is_symlink() {
            if let Ok(canonical) = aggregate.canonicalize() {
                if canonical.starts_with(&apps_root) {
                    let _ = fs::remove_dir_all(&canonical);
                }
            }
        }
    }
}

#[allow(dead_code)]
pub fn handle_window_event(_window: &Window, _event: &WindowEvent) {}

// ── Layout presets ────────────────────────────────────────────────────────

#[tauri::command]
pub fn list_presets<R: Runtime>(
    app: AppHandle<R>,
) -> Result<Vec<presets::PresetSummary>, String> {
    presets::list(&app)
}

#[tauri::command]
pub fn read_preset<R: Runtime>(app: AppHandle<R>, name: String) -> Result<Value, String> {
    presets::read(&app, &name)
}

#[tauri::command]
pub fn write_preset<R: Runtime>(
    app: AppHandle<R>,
    name: String,
    content: Value,
) -> Result<(), String> {
    presets::write(&app, &name, &content)
}

#[tauri::command]
pub fn delete_preset<R: Runtime>(app: AppHandle<R>, name: String) -> Result<bool, String> {
    presets::delete(&app, &name)
}

// ── Notifications wrapper ────────────────────────────────────────────────

#[derive(serde::Deserialize)]
pub struct NotifyArgs {
    title: String,
    body: String,
    thread: Option<String>,
    severity: Option<String>,
}

#[tauri::command]
pub fn notify<R: Runtime>(app: AppHandle<R>, args: NotifyArgs) -> Result<(), String> {
    ipc::check("notify")?;
    // SEC-04 P1 — bounded inputs + strict severity allow-list. Unknown
    // severity strings are rejected outright so the contract stays
    // honest (no silent downgrade to Info).
    if args.title.is_empty() {
        return Err("title required".into());
    }
    if args.title.len() > MAX_NOTIFY_TITLE_BYTES {
        return Err(format!("title exceeds {MAX_NOTIFY_TITLE_BYTES} bytes"));
    }
    if args.body.len() > MAX_NOTIFY_BODY_BYTES {
        return Err(format!("body exceeds {MAX_NOTIFY_BODY_BYTES} bytes"));
    }
    if args.title.chars().any(|c| c.is_control() && c != '\n') {
        return Err("title contains control characters".into());
    }
    if let Some(thread) = args.thread.as_deref() {
        if thread.len() > 64 || !thread.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') {
            return Err("thread must be ≤64 chars of [A-Za-z0-9-_.]".into());
        }
    }
    let severity = match args.severity.as_deref() {
        None | Some("info") => notif::Severity::Info,
        Some("warn") => notif::Severity::Warn,
        Some("critical") => notif::Severity::Critical,
        Some(other) => return Err(format!("unknown severity {other:?}; expected info|warn|critical")),
    };
    notif::notify(
        &app,
        notif::NotifyOptions {
            title: &args.title,
            body: &args.body,
            thread: args.thread.as_deref(),
            severity,
        },
    )
}

// ── Workspace tree persistence (per-window) ──────────────────────────────

/// Sanitize a window label so it cannot escape the state dir.
/// HNT-15 — also caps the byte length (mirroring `MAX_WINDOW_LABEL`
/// for `open_window`) so a renderer cannot force an OS-limit-exceeding
/// filename with a huge workspace label.
fn safe_label(label: &str) -> Result<String, String> {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return Ok("main".into());
    }
    if trimmed.len() > MAX_WINDOW_LABEL {
        return Err(format!("label exceeds {MAX_WINDOW_LABEL} bytes"));
    }
    Ok(trimmed
        .chars()
        .map(|c| match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '-' | '_' => c,
            _ => '_',
        })
        .collect())
}

fn workspace_state_path<R: Runtime>(
    app: &AppHandle<R>,
    label: Option<&str>,
) -> Result<PathBuf, String> {
    let root = app
        .state::<AppState>()
        .data_root
        .read()
        .clone()
        .ok_or("data root not initialized")?;
    let safe = match label {
        Some(l) => safe_label(l)?,
        None => "main".to_string(),
    };
    Ok(root.join(format!("state/workspace-{safe}.json")))
}

#[tauri::command]
pub fn save_workspace<R: Runtime>(
    app: AppHandle<R>,
    content: Value,
    label: Option<String>,
) -> Result<(), String> {
    ipc::check("save_workspace")?;
    let path = workspace_state_path(&app, label.as_deref())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&content).map_err(|e| e.to_string())?;
    // SEC-04 P2 / FUNC-04 P0 — cap the serialized size so a malicious or
    // buggy renderer cannot fill the disk with a 1 GB workspace blob.
    if text.len() > MAX_WORKSPACE_BYTES {
        return Err("workspace too large".into());
    }
    // FUNC-04 P0 — atomic temp-file rename so a crash mid-save can never
    // leave a zero-byte or half-written workspace JSON on disk.
    filesystem::atomic_write(&path, text.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn load_workspace<R: Runtime>(
    app: AppHandle<R>,
    label: Option<String>,
) -> Result<Option<Value>, String> {
    let path = workspace_state_path(&app, label.as_deref())?;
    if !path.exists() {
        // FUNC-04 P2 — only run the legacy `workspace-main.json` migration
        // when the caller is the main window. Without this guard, every
        // freshly-opened secondary window would adopt a copy of main's
        // tree as its initial state and silently diverge from then on.
        let label_str = label.as_deref().unwrap_or("main");
        if label_str == "main" {
            let legacy = workspace_state_path(&app, Some("main"))?;
            if legacy != path && legacy.exists() {
                let text = std::fs::read_to_string(&legacy).map_err(|e| e.to_string())?;
                return serde_json::from_str(&text).map(Some).map_err(|e| e.to_string());
            }
        }
        return Ok(None);
    }
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map(Some).map_err(|e| e.to_string())
}

// ── Keychain CRUD ────────────────────────────────────────────────────────

#[cfg(target_os = "macos")]
fn secrets_index_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let root = app
        .state::<AppState>()
        .data_root
        .read()
        .clone()
        .ok_or("data root not initialized")?;
    Ok(root.join("state/secrets.index.json"))
}

#[cfg(target_os = "macos")]
fn current_index<R: Runtime>(app: &AppHandle<R>) -> Result<Vec<String>, String> {
    let path = secrets_index_path(app)?;
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Ok(vec![]);
    };
    Ok(serde_json::from_str(&text).unwrap_or_default())
}

#[tauri::command]
pub fn keychain_set<R: Runtime>(
    app: AppHandle<R>,
    account: String,
    value: String,
) -> Result<(), String> {
    ipc::check("keychain_set")?;
    #[cfg(target_os = "macos")]
    {
        crate::secrets::set_secret(&account, &value)?;
        let mut names = current_index(&app)?;
        if !names.contains(&account) {
            names.push(account.clone());
            names.sort();
            crate::secrets::write_index(&secrets_index_path(&app)?, &names)?;
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, account, value);
        Err("keychain only available on macOS".into())
    }
}

#[tauri::command]
pub fn keychain_get<R: Runtime>(
    _app: AppHandle<R>,
    account: String,
    auth_token: Option<String>,
) -> Result<Option<String>, String> {
    ipc::check("keychain_get")?;
    // SEC-08 P1 — sensitive read requires a fresh biometric token. The
    // renderer must call `request_biometric` first and forward the token
    // returned in `BiometricResult.token`. We use `verify_token` (not
    // `consume_token`) so the same prompt can warm the in-memory cache
    // for the full 5-min TTL across many reads.
    if let Some(t) = auth_token.as_deref() {
        biometric::verify_token(t)?;
    } else {
        // On platforms without LocalAuthentication (CI on Linux, dev
        // smoke), fall through with no token so the test rig stays
        // usable. On macOS the renderer must always pass a token.
        #[cfg(target_os = "macos")]
        return Err("auth_token required for keychain_get".into());
    }
    #[cfg(target_os = "macos")]
    {
        // Redact non-not-found error strings so a renderer cannot probe the
        // exact macOS error message (SEC-08 P2). The full text is logged
        // on the Rust side for operator triage.
        //
        // SEC-08 P1 (Round 3C) — `get_or_migrate` opportunistically
        // rewrites legacy entries (pre-hardening) with the new
        // `AccessibleWhenUnlockedThisDeviceOnly` + `Synchronizable=false`
        // attributes. The rewrite is best-effort: a migration failure
        // is logged and the read still returns the value to the caller.
        match crate::secrets::get_or_migrate(&account) {
            Ok(v) => Ok(v),
            Err(err) => {
                log::warn!("keychain_get error for {account}: {err}");
                Err("keychain error".into())
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
        Ok(None)
    }
}

#[tauri::command]
pub fn keychain_delete<R: Runtime>(
    app: AppHandle<R>,
    account: String,
) -> Result<bool, String> {
    ipc::check("keychain_delete")?;
    #[cfg(target_os = "macos")]
    {
        let removed = crate::secrets::delete_secret(&account)?;
        let mut names = current_index(&app)?;
        let before = names.len();
        names.retain(|n| n != &account);
        if names.len() != before {
            crate::secrets::write_index(&secrets_index_path(&app)?, &names)?;
        }
        Ok(removed)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, account);
        Ok(false)
    }
}

#[tauri::command]
pub fn keychain_list<R: Runtime>(app: AppHandle<R>) -> Result<Vec<KeychainEntry>, String> {
    #[cfg(target_os = "macos")]
    {
        let path = secrets_index_path(&app)?;
        let summaries = crate::secrets::list_accounts(&path);
        Ok(summaries
            .into_iter()
            .map(|s| KeychainEntry {
                account: s.account,
                service: s.service,
            })
            .collect())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(vec![])
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct KeychainEntry {
    pub account: String,
    pub service: String,
}

// ── Migration (Faz B) ─────────────────────────────────────────────────────

/// Resolve the bundled migration binary, handling both `--onefile`
/// (single file) and `--onedir` (directory with launcher inside) layouts
/// on all platforms (`.exe` suffix on Windows).
fn resolve_migration_binary<R: Runtime>(paths: &tauri::path::PathResolver<R>) -> Option<PathBuf> {
    // Candidates in priority order.
    #[cfg(target_os = "windows")]
    const CANDIDATES: &[&str] = &[
        "binaries/showme-backend/showme-backend.exe",
        "binaries/showme-backend/showme-backend",
        "binaries/showme-backend.exe",
    ];
    #[cfg(not(target_os = "windows"))]
    const CANDIDATES: &[&str] = &[
        "binaries/showme-backend/showme-backend",
        "binaries/showme-backend",
    ];
    for rel in CANDIDATES {
        if let Ok(p) = paths.resolve(rel, BaseDirectory::Resource) {
            if p.is_file() {
                return Some(p);
            }
            // Onedir layout: `rel` may resolve to a directory containing
            // the launcher (e.g. `binaries/showme-backend/`).
            if p.is_dir() {
                #[cfg(target_os = "windows")]
                let launcher = p.join("showme-backend.exe");
                #[cfg(not(target_os = "windows"))]
                let launcher = p.join("showme-backend");
                if launcher.is_file() {
                    return Some(launcher);
                }
            }
        }
    }
    None
}

/// Run the portfolio-DB migration via the bundled sidecar binary.
///
/// SEC-04 P0 / SEC-07 P1 — the previous version shelled out to `python3`
/// from `$PATH` with a renderer-controlled `--engine` argument and a CWD
/// computed by joining the launcher's `current_dir()` with `../backend`.
/// That is arbitrary code execution waiting to happen.
///
/// The hardened version:
///   1. requires a fresh biometric token (single-use);
///   2. resolves the bundled `showme-backend` binary via Tauri's
///      `BaseDirectory::Resource`; falls back to `which("python3")` only
///      in dev mode and only when the resolved path is in a known system
///      bin dir;
///   3. canonicalizes any caller-supplied `engine_path` and asserts it
///      lives under the app data dir;
///   4. uses `app.path().resource_dir()` for the working dir instead of
///      a `current_dir()`-relative `../backend` join.
#[tauri::command]
pub async fn run_migration<R: Runtime>(
    app: AppHandle<R>,
    auth_token: String,
    engine_path: Option<String>,
    writable: Option<bool>,
) -> Result<Value, String> {
    ipc::check("run_migration")?;
    biometric::consume_token(&auth_token)?;

    let state = app.state::<AppState>();
    let root = state
        .data_root
        .read()
        .clone()
        .ok_or("data root not initialized")?;
    let app_data_root = root
        .canonicalize()
        .map_err(|e| format!("canonicalize app data root: {e}"))?;
    let target = root.join("data/portfolio.db");
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    // Validate caller-supplied engine path: must canonicalize and live
    // under the app data dir.
    if let Some(p) = engine_path.as_deref() {
        let candidate = PathBuf::from(p)
            .canonicalize()
            .map_err(|e| format!("canonicalize engine_path: {e}"))?;
        if !candidate.starts_with(&app_data_root) {
            return Err("engine_path must live inside the app data directory".into());
        }
    }

    // Resolve the migration entry point: prefer the bundled sidecar
    // binary. In dev (debug builds), accept a `python` from a known
    // system location.
    let mut cmd = match resolve_migration_binary(app.path()) {
        Some(bin) => {
            // HNT-06 — tokio's Command so `.output().await` yields the
            // worker instead of blocking it for the whole migration.
            let mut c = tokio::process::Command::new(bin);
            c.arg("--migrate")
                .arg("--to")
                .arg(target.as_os_str());
            c
        }
        _ => {
            #[cfg(debug_assertions)]
            {
                // Dev fallback — only honor python from a vetted prefix so
                // a poisoned $PATH cannot run attacker code.
                let py = which::which("python")
                    .or_else(|_| which::which("python3"))
                    .map_err(|e| format!("python not found: {e}"))?;
                #[cfg(not(target_os = "windows"))]
                let allowed_prefixes = [
                    "/usr/bin/",
                    "/usr/local/bin/",
                    "/opt/homebrew/bin/",
                ];
                let py_str = py.to_string_lossy().to_string();
                #[cfg(target_os = "windows")]
                {
                    // HNT-13 — real prefix check. The old contains-based
                    // test reduced to "path contains 'python'" (the inner
                    // `contains("python")` repeated the outer condition),
                    // so any poisoned PATH entry named `...\python\python.exe`
                    // passed as "trusted".
                    let lowered = py_str.to_lowercase();
                    let localappdata = std::env::var("LOCALAPPDATA")
                        .unwrap_or_default()
                        .to_lowercase();
                    let mut ok = lowered.starts_with("c:\\python")
                        || lowered.starts_with("c:\\program files\\python")
                        || lowered.starts_with("c:\\program files (x86)\\python")
                        // Repo venvs (`backend/.venv`) can live anywhere
                        // the repo is cloned — match the path segment.
                        || lowered.contains("\\.venv\\");
                    if !ok && !localappdata.is_empty() {
                        // %LOCALAPPDATA%\Programs\Python (python.org
                        // per-user installs) and %LOCALAPPDATA%\uv (uv
                        // managed interpreters).
                        ok = lowered.starts_with(&format!("{localappdata}\\programs\\python"))
                            || lowered.starts_with(&format!("{localappdata}\\uv"));
                    }
                    if !ok {
                        return Err(format!(
                            "python at {py_str} is outside the trusted prefixes"
                        ));
                    }
                }
                #[cfg(not(target_os = "windows"))]
                {
                    if !allowed_prefixes.iter().any(|p| py_str.starts_with(p)) {
                        return Err(format!(
                            "python at {py_str} is outside the trusted prefixes"
                        ));
                    }
                }
                let mut c = tokio::process::Command::new(py);
                c.arg("-m")
                    .arg("showme.migration")
                    .arg("--to")
                    .arg(target.as_os_str());
                c
            }
            #[cfg(not(debug_assertions))]
            {
                return Err(
                    "bundled migration binary not found and dev fallback disabled in release"
                        .into(),
                );
            }
        }
    };

    if let Some(p) = engine_path.as_deref() {
        cmd.arg("--engine").arg(p);
    }
    if writable.unwrap_or(false) {
        cmd.arg("--writable");
    }
    cmd.env("PYTHONUNBUFFERED", "1");
    // Use the app's resource dir as the working directory in release; in
    // dev mode fall back to the data root rather than walking up from cwd.
    if let Ok(resource_dir) = app.path().resource_dir() {
        cmd.current_dir(resource_dir);
    } else {
        cmd.current_dir(&app_data_root);
    }

    let output = cmd
        .output()
        .await
        .map_err(|e| format!("spawn migration: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "migration exited {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    // The migration prints its summary as a pretty-printed JSON object
    // (indent=2) whose opening `{` sits alone on its own line.
    let stdout = String::from_utf8_lossy(&output.stdout);
    // HNT-11 — locate that line and parse from there to the end of
    // stdout. The previous `rfind("{")` could land on a `{` inside a
    // warning string or a nested field and yield an unparseable
    // mid-JSON slice.
    let lines: Vec<&str> = stdout.lines().collect();
    if let Some(idx) = lines.iter().rposition(|l| l.trim() == "{") {
        let blob = lines[idx..].join("\n");
        return serde_json::from_str(&blob)
            .map_err(|e| format!("parse summary: {e} — raw: {blob}"));
    }
    // Fallback for a single-line (non-pretty) JSON summary.
    if let Some(start) = stdout.rfind('{') {
        let blob = &stdout[start..];
        return serde_json::from_str(blob)
            .map_err(|e| format!("parse summary: {e} — raw: {blob}"));
    }
    Ok(serde_json::Value::String(stdout.trim().to_string()))
}

#[derive(Serialize, Clone, Debug)]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_date: Option<String>,
    pub release_notes: Option<String>,
    pub error: Option<String>,
}

/// Round 28 — Tauri updater: check the configured release manifest.
///
/// Returns metadata about the latest published build without applying it.
/// The frontend renders the result; the user explicitly opts in by calling
/// `apply_update` afterwards.
#[tauri::command]
pub async fn check_for_updates<R: Runtime>(app: AppHandle<R>) -> UpdateInfo {
    let current = app.package_info().version.to_string();
    let updater = match app.updater() {
        Ok(u) => u,
        Err(err) => {
            return UpdateInfo {
                available: false,
                current_version: current,
                latest_version: None,
                release_date: None,
                release_notes: None,
                error: Some(err.to_string()),
            };
        }
    };
    match updater.check().await {
        Ok(Some(update)) => UpdateInfo {
            available: true,
            current_version: current,
            latest_version: Some(update.version.clone()),
            release_date: update.date.map(|d| d.to_string()),
            release_notes: update.body.clone(),
            error: None,
        },
        Ok(None) => UpdateInfo {
            available: false,
            current_version: current,
            latest_version: None,
            release_date: None,
            release_notes: None,
            error: None,
        },
        Err(err) => UpdateInfo {
            available: false,
            current_version: current,
            latest_version: None,
            release_date: None,
            release_notes: None,
            error: Some(err.to_string()),
        },
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct UpdateProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
}

/// Round 28 — Apply the pending update.
///
/// Downloads the bundle, verifies the signature against the embedded pubkey,
/// then installs and exits the app so the OS relaunches the new build.
///
/// SEC-04 P2 — emits structured progress on `updater:progress` (chunk +
/// running total) and `updater:download_complete` so the frontend can
/// render a real progress bar instead of the stock plugin spinner.
/// `auth_token` is required: privileged installs must always be gated by
/// a fresh biometric prompt.
///
/// SEC-04 P0 (Round 3C) — refuse to call `download_and_install` when the
/// updater pubkey is empty or missing. The updater plugin is `active:
/// false` in `tauri.conf.json` so the manifest fetch path is dead, but
/// belt-and-braces: if a future change re-activates the plugin before
/// the real keypair is generated and committed, an attacker-served
/// `latest.json` over MITM could install arbitrary code on relaunch.
/// The runtime guard fails closed.
#[tauri::command]
pub async fn apply_update<R: Runtime>(
    app: AppHandle<R>,
    auth_token: String,
) -> Result<(), String> {
    ipc::check("apply_update")?;
    biometric::consume_token(&auth_token)?;
    let pubkey = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if pubkey.is_empty() {
        return Err(
            "updater pubkey not configured — refusing to install unsigned update".to_string(),
        );
    }
    let updater = app.updater().map_err(|e| e.to_string())?;
    let pending = updater
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "no update available".to_string())?;
    let app_for_progress = app.clone();
    let app_for_finish = app.clone();
    let downloaded = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let downloaded_clone = downloaded.clone();
    pending
        .download_and_install(
            move |chunk, total| {
                let new_total = downloaded_clone
                    .fetch_add(chunk as u64, std::sync::atomic::Ordering::Relaxed)
                    + chunk as u64;
                let _ = app_for_progress.emit(
                    "updater:progress",
                    UpdateProgress { downloaded: new_total, total },
                );
            },
            move || {
                let _ = app_for_finish.emit("updater:download_complete", ());
            },
        )
        .await
        .map_err(|e| e.to_string())?;
    app.restart();
}

#[cfg(test)]
mod managed_file_tests {
    use super::{is_executable_like, plain_path, write_failure, classify_save_error};
    use std::path::{Path, PathBuf};

    #[test]
    fn strips_the_verbatim_prefix_that_explorer_rejects() {
        assert_eq!(
            plain_path(Path::new(r"\\?\C:\data\state\files\a.txt")),
            PathBuf::from(r"C:\data\state\files\a.txt")
        );
        assert_eq!(
            plain_path(Path::new(r"\\?\UNC\server\share\a.txt")),
            PathBuf::from(r"\\server\share\a.txt")
        );
        assert_eq!(plain_path(Path::new("/home/u/a.txt")), PathBuf::from("/home/u/a.txt"));
    }

    #[test]
    fn refuses_code_running_extensions_in_any_case_and_with_trailing_dots() {
        assert!(is_executable_like(Path::new("setup.EXE")));
        assert!(is_executable_like(Path::new("report.pdf.bat")));
        assert!(is_executable_like(Path::new("tool.ps1 ")));
        assert!(is_executable_like(Path::new("evil.exe.")));
        assert!(!is_executable_like(Path::new("report.pdf")));
        assert!(!is_executable_like(Path::new("exe")));
        assert!(!is_executable_like(Path::new("notes")));
    }

    #[test]
    fn names_each_save_failure_cause() {
        assert_eq!(write_failure("folder_missing", "open").category, "folder_missing");
        assert!(write_failure("file_locked", "replace").reason.contains("open in another program"));
        let not_found = std::io::Error::from(std::io::ErrorKind::NotFound);
        assert_eq!(classify_save_error(&not_found, "open"), "folder_missing");
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        assert_eq!(classify_save_error(&denied, "open"), "permission_denied");
        assert_eq!(classify_save_error(&denied, "replace"), "file_locked");
        let torn = std::io::Error::other("short write");
        assert_eq!(classify_save_error(&torn, "write"), "incomplete_write");
    }
}
