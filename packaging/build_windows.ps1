<#
.SYNOPSIS
  Build the showMe Windows installer with both sidecars: showme-backend and awareness-markets.

.DESCRIPTION
  1. Freezes the showme backend (backend/showme-backend.spec) into tauri/binaries/showme-backend.
  2. Freezes the Awareness markets service (packaging/awareness-markets.spec in the Awareness
     repository) into tauri/binaries/awareness-markets.
     Then runs the Awareness repo's packaging/check_bundle.py on it: a bundle missing a package's
     runtime data fails the build.
  3. Runs `tauri build` with the Windows config to produce the NSIS installer.

  The installed app starts awareness-markets itself on 127.0.0.1:8086, with its store and model
  cache under %LOCALAPPDATA%\showme\awareness. The language models (FinBERT and the embedder)
  are downloaded on first run; until then Awareness runs its rule-based fallbacks and says so
  in /v1/markets/health.

.PARAMETER AwarenessRepo
  Path to the Awareness checkout with its .venv (default: $env:SHOWME_AWARENESS_HOME or ~\awareness).

.PARAMETER SkipBackend / SkipAwareness
  Reuse an existing frozen bundle instead of rebuilding it.
#>
param(
  [string]$AwarenessRepo = $(if ($env:SHOWME_AWARENESS_HOME) { $env:SHOWME_AWARENESS_HOME } else { Join-Path $HOME 'awareness' }),
  [switch]$SkipBackend,
  [switch]$SkipAwareness
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Binaries = Join-Path $Root 'tauri\binaries'
New-Item -ItemType Directory -Force $Binaries | Out-Null

if (-not $SkipBackend) {
  Push-Location (Join-Path $Root 'backend')
  try {
    $py = Join-Path (Get-Location) '.venv\Scripts\python.exe'
    if (-not (Test-Path $py)) { throw "backend\.venv not found: run 'uv sync --all-extras' in backend first" }
    & $py -m PyInstaller --noconfirm --clean showme-backend.spec
    if ($LASTEXITCODE -ne 0) { throw 'showme-backend PyInstaller build failed' }
  } finally { Pop-Location }
  $dest = Join-Path $Binaries 'showme-backend'
  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  Copy-Item -Recurse (Join-Path $Root 'backend\dist\showme-backend') $dest
}

if (-not $SkipAwareness) {
  $awPy = Join-Path $AwarenessRepo '.venv\Scripts\python.exe'
  $spec = Join-Path $AwarenessRepo 'packaging\awareness-markets.spec'
  if (-not (Test-Path $awPy)) { throw "Awareness venv not found at $awPy" }
  if (-not (Test-Path $spec)) { throw "Awareness spec not found at $spec (needs the packaging/ folder of the Awareness repo)" }
  Push-Location $AwarenessRepo
  try {
    & $awPy -m PyInstaller --noconfirm --clean --distpath dist --workpath build $spec
    if ($LASTEXITCODE -ne 0) { throw 'awareness-markets PyInstaller build failed' }
  } finally { Pop-Location }
  $dest = Join-Path $Binaries 'awareness-markets'
  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  Copy-Item -Recurse (Join-Path $AwarenessRepo 'dist\awareness-markets') $dest
  # A frozen bundle that lacks a package's runtime data (it happened with tld) behaves differently from a
  # checkout. The Awareness repo's check compares the bundle with site-packages and must report OK.
  $check = Join-Path $AwarenessRepo 'packaging\check_bundle.py'
  if (Test-Path $check) {
    & $awPy $check $dest --site-packages (Join-Path $AwarenessRepo '.venv\Lib\site-packages')
    if ($LASTEXITCODE -ne 0) { throw 'awareness-markets bundle data check failed (see its output above)' }
  } else {
    Write-Warning "packaging\check_bundle.py not found in $AwarenessRepo; the bundle data check was skipped"
  }
}

Push-Location $Root
try {
  npx tauri build --config tauri/tauri.windows.conf.json --bundles nsis
  if ($LASTEXITCODE -ne 0) { throw 'tauri build failed' }
} finally { Pop-Location }
Get-ChildItem (Join-Path $Root 'tauri\target\release\bundle\nsis') -Filter *.exe | Select-Object FullName, Length
