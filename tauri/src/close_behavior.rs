//! Last-window-close behaviour for the main window.
//!
//! Two modes: `quit` (the default: closing the main window ends the app, as
//! before) and `hide` (closing the main window hides it and keeps showMe
//! running, reachable from the tray icon). The front-end owns the saved
//! preference and pushes it here through `set_close_behavior` at start-up and
//! whenever the user changes it. Cmd+Q and the tray "Quit" item always quit,
//! whatever the mode.

use std::sync::atomic::{AtomicU8, Ordering};

/// Label of the main webview window.
pub const MAIN_WINDOW: &str = "main";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseBehavior {
    Quit,
    HideToTray,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseAction {
    /// Let the window close as usual.
    Close,
    /// Prevent the close and hide the window instead.
    Hide,
}

static MODE: AtomicU8 = AtomicU8::new(0);

impl CloseBehavior {
    fn to_u8(self) -> u8 {
        match self {
            CloseBehavior::Quit => 0,
            CloseBehavior::HideToTray => 1,
        }
    }

    fn from_u8(raw: u8) -> Self {
        if raw == 1 {
            CloseBehavior::HideToTray
        } else {
            CloseBehavior::Quit
        }
    }
}

/// Parses the wire value sent by the front-end. Unknown values are rejected
/// rather than guessed, so a typo can never silently change the behaviour.
pub fn parse(raw: &str) -> Option<CloseBehavior> {
    match raw.trim() {
        "quit" => Some(CloseBehavior::Quit),
        "hide" => Some(CloseBehavior::HideToTray),
        _ => None,
    }
}

pub fn current() -> CloseBehavior {
    CloseBehavior::from_u8(MODE.load(Ordering::Relaxed))
}

pub fn set(mode: CloseBehavior) {
    MODE.store(mode.to_u8(), Ordering::Relaxed);
}

/// What to do with a close request for the window called `label`.
/// Only the main window is ever hidden; secondary windows always close.
pub fn close_action(mode: CloseBehavior, label: &str) -> CloseAction {
    match (mode, label) {
        (CloseBehavior::HideToTray, MAIN_WINDOW) => CloseAction::Hide,
        _ => CloseAction::Close,
    }
}

#[tauri::command]
pub fn set_close_behavior(mode: String) -> Result<String, String> {
    let parsed = parse(&mode).ok_or_else(|| format!("unknown close behaviour: {mode}"))?;
    set(parsed);
    Ok(mode.trim().to_string())
}

#[tauri::command]
pub fn get_close_behavior() -> String {
    match current() {
        CloseBehavior::Quit => "quit".to_string(),
        CloseBehavior::HideToTray => "hide".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_the_two_known_modes() {
        assert_eq!(parse("quit"), Some(CloseBehavior::Quit));
        assert_eq!(parse(" hide "), Some(CloseBehavior::HideToTray));
        assert_eq!(parse("tray"), None);
        assert_eq!(parse(""), None);
    }

    #[test]
    fn quit_mode_never_hides() {
        assert_eq!(close_action(CloseBehavior::Quit, MAIN_WINDOW), CloseAction::Close);
    }

    #[test]
    fn hide_mode_hides_only_the_main_window() {
        assert_eq!(close_action(CloseBehavior::HideToTray, MAIN_WINDOW), CloseAction::Hide);
        assert_eq!(close_action(CloseBehavior::HideToTray, "chart-popout"), CloseAction::Close);
    }

    #[test]
    fn stored_mode_round_trips() {
        set(CloseBehavior::HideToTray);
        assert_eq!(current(), CloseBehavior::HideToTray);
        set(CloseBehavior::Quit);
        assert_eq!(current(), CloseBehavior::Quit);
    }
}
