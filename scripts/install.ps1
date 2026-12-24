# Openship installer (Windows) — https://get.openship.io
#
#   irm https://get.openship.io/windows | iex
#
# Installs the Openship CLI as a self-contained, sha256-verified payload that
# runs under NODE. Node is the shipped runtime: this prefers a system `node`
# with ML-KEM support and otherwise vendors an official Node 24 from nodejs.org into
# ~\.openship\runtime — it NEVER installs, pins, or gates a global runtime (the
# source of the Bun-vs-ssh2 crash class, oven-sh/bun#18546).
#
# After install: `openship` (interactive) or `openship up` runs Openship locally
# (API + dashboard); `openship install` fetches the desktop app.
#
# Env overrides:
#   $env:OPENSHIP_VERSION = "0.5.0"        pin a CLI version (default: latest)
#   $env:OPENSHIP_HOME    = "..."          install root (data dir, runtime, launcher)
#   $env:OPENSHIP_CLI_ASSET_URL = "..."    download the payload tarball from here
#                                          instead of GitHub (its .sha256 sidecar
#                                          must sit beside it); for testing a build

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"  # PS5.1's progress bar cripples downloads
function Info($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Fail($m) { Write-Error $m; exit 1 }

$Repo      = "oblien/openship"
$NodeMajor = 24
$NodeDist  = "https://nodejs.org/dist"

$HomeDir    = if ($env:OPENSHIP_HOME) { $env:OPENSHIP_HOME } else { Join-Path $env:USERPROFILE ".openship" }
$CliDir     = Join-Path $HomeDir "cli"
$RuntimeDir = Join-Path $HomeDir "runtime"
$BinDir     = Join-Path $HomeDir "bin"
$Launcher   = Join-Path $BinDir "openship.cmd"

if (-not (Get-Command tar -ErrorAction SilentlyContinue)) {
  Fail "tar is required (Windows 10 1803+ ships it). Update Windows, or install Git for Windows."
}

$Tmp = Join-Path $HomeDir ("openship-" + [System.IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null

$OwnsLock = $false
function Sha256($path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLower() }

# Stage on the same volume. File.Replace works on Windows PowerShell 5.1
# and never deletes the running launcher or the current release first.
function PublishFile($name, $target, $contents) {
  $staged = Join-Path $Tmp $name
  [IO.File]::WriteAllText($staged, $contents, [Text.UTF8Encoding]::new($false))
  if ([IO.File]::Exists($target)) { [IO.File]::Replace($staged, $target, (Join-Path $Tmp "$name.old")) }
  else { [IO.File]::Move($staged, $target) }
}

try {
  # ── 1. Resolve the release tag ──────────────────────────────────────────────
  if ($env:OPENSHIP_VERSION) {
    $Tag = if ($env:OPENSHIP_VERSION.StartsWith("v")) { $env:OPENSHIP_VERSION } else { "v$($env:OPENSHIP_VERSION)" }
  } else {
    Info "Resolving the latest release..."
    $rel = Invoke-RestMethod -Headers @{ "User-Agent" = "openship-cli" } "https://api.github.com/repos/$Repo/releases/latest"
    $Tag = $rel.tag_name
    if (-not $Tag) { Fail "could not resolve the latest release tag from GitHub" }
  }

  # ── 2. Download + verify + extract the payload → cli\<tag> ───────────────────
  if ($Tag -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?\z') { Fail "Invalid CLI version" }
  $Asset = "openship-cli-$Tag.tar.gz"
  $AssetUrl = if ($env:OPENSHIP_CLI_ASSET_URL) { $env:OPENSHIP_CLI_ASSET_URL } else { "https://github.com/$Repo/releases/download/$Tag/$Asset" }

  Info "Downloading the Openship CLI ($Tag)..."
  $AssetTmp = Join-Path $Tmp $Asset
  Invoke-WebRequest -UseBasicParsing -Uri $AssetUrl -OutFile $AssetTmp
  # Fail-closed: no sidecar → refuse to install an unverified payload.
  $Expect = $null
  try { $Expect = (Invoke-WebRequest -UseBasicParsing -Uri "$AssetUrl.sha256").Content.Trim().Split()[0].ToLower() } catch {}
  if (-not $Expect) { Fail "no .sha256 sidecar for $Asset — refusing an unverified install" }
  $Actual = Sha256 $AssetTmp
  if ($Expect -ne $Actual) { Fail "payload checksum mismatch (expected $Expect, got $Actual)" }

  $Target = Join-Path $Tmp "payload"
  New-Item -ItemType Directory -Path $Target | Out-Null
  tar -xzf $AssetTmp -C $Target
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path (Join-Path $Target "dist\index.js"))) { Fail "CLI extraction failed" }
  New-Item -ItemType File -Path (Join-Path $Target ".extracted") | Out-Null

  # ── 3. Resolve Node: compatible system Node, else vendor from nodejs.org ────────
  $NodeSource = "system"
  $NodeName = "system"
  $NodeBin = "node"
  $sysNodeOk = $false
  if (Get-Command node -ErrorAction SilentlyContinue) {
    try {
      & node -e "process.exit(typeof require('node:crypto').encapsulate === 'function' ? 0 : 1)"
      $sysNodeOk = $LASTEXITCODE -eq 0
    } catch {}
  }
  if ($sysNodeOk) {
    Info "Using system Node $(node --version)."
  } else {
    $NodeSource = "vendored"
    switch ($env:PROCESSOR_ARCHITECTURE) {
      "AMD64" { $NodeArch = "x64" }
      "ARM64" { $NodeArch = "arm64" }
      default { Fail "unsupported CPU arch for vendored Node: $($env:PROCESSOR_ARCHITECTURE) — install Node 24.7+ and re-run" }
    }
    Info "No compatible system Node — fetching an official Node $NodeMajor from nodejs.org..."
    $idx = Invoke-RestMethod -Headers @{ "User-Agent" = "openship-cli" } "$NodeDist/index.json"
    $NodeVer = ($idx | Where-Object { $_.version -like "v$NodeMajor.*" -and $_.lts } | Select-Object -First 1).version
    if (-not $NodeVer) { $NodeVer = ($idx | Where-Object { $_.version -like "v$NodeMajor.*" } | Select-Object -First 1).version }
    if ($NodeVer -cnotmatch '^v24\.\d+\.\d+\z') { Fail "could not resolve a Node $NodeMajor.x version from nodejs.org" }

    $NodeName = "node-$NodeVer-win-$NodeArch"
    $NodeZip  = "$NodeName.zip"
    $NodeZipTmp = Join-Path $Tmp $NodeZip
    Invoke-WebRequest -UseBasicParsing -Uri "$NodeDist/$NodeVer/$NodeZip" -OutFile $NodeZipTmp
    $shas = (Invoke-WebRequest -UseBasicParsing -Uri "$NodeDist/$NodeVer/SHASUMS256.txt").Content
    $NodeExpect = ($shas -split "`n" | Where-Object { $_.Trim().EndsWith(" $NodeZip") } | Select-Object -First 1)
    $NodeExpect = if ($NodeExpect) { $NodeExpect.Trim().Split()[0].ToLower() } else { $null }
    if (-not $NodeExpect) { Fail "no checksum for $NodeZip in SHASUMS256.txt" }
    if ($NodeExpect -ne (Sha256 $NodeZipTmp)) { Fail "Node download checksum mismatch" }

    New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
    $Unpacked = Join-Path $RuntimeDir $NodeName
    if (-not (Test-Path $Unpacked)) {
      Expand-Archive -LiteralPath $NodeZipTmp -DestinationPath $Tmp
      [IO.Directory]::Move((Join-Path $Tmp $NodeName), $Unpacked)
    }
    $NodeBin = Join-Path $Unpacked "node.exe"
    & $NodeBin -e "process.exit(typeof require('node:crypto').encapsulate === 'function' ? 0 : 1)"
    if ($LASTEXITCODE -ne 0) { Fail "Downloaded Node failed its runtime check" }
  }

  # ── 4. Bind Node to the tested payload before switching either ────────────────
  [IO.File]::WriteAllText((Join-Path $Target ".runtime"), $NodeName + [Environment]::NewLine, [Text.Encoding]::ASCII)
  $RunVersion = & $NodeBin (Join-Path $Target "dist\index.js") --version
  if ($LASTEXITCODE -ne 0 -or "v$RunVersion" -ne $Tag) { Fail "CLI version check failed for $Tag" }
  New-Item -ItemType Directory -Force -Path $BinDir, $CliDir | Out-Null
  $LauncherBody = @'
@echo off
setlocal DisableDelayedExpansion
for %%I in ("%~dp0..") do set "HOME_DIR=%%~fI"
set "RELEASE=current"
if exist "%HOME_DIR%\cli\current.txt" set /p "RELEASE=" < "%HOME_DIR%\cli\current.txt"
set "RELEASE=%HOME_DIR%\cli\%RELEASE%"
set "RUNTIME=system"
if exist "%RELEASE%\.runtime" set /p "RUNTIME=" < "%RELEASE%\.runtime"
set "NODE=node"
if not exist "%RELEASE%\.runtime" if exist "%HOME_DIR%\runtime\current\node.exe" set "NODE=%HOME_DIR%\runtime\current\node.exe"
if not "%RUNTIME%"=="system" set "NODE=%HOME_DIR%\runtime\%RUNTIME%\node.exe"
"%NODE%" "%RELEASE%\dist\index.js" %*
exit /b %errorlevel%
'@

  # ── 5. One small file selects the release without replacing a live junction ──
  $LockPath = Join-Path $CliDir ".update.pid"
  if (Test-Path $LockPath) {
    $OwnerId = [int][IO.File]::ReadAllText($LockPath)
    if ($OwnerId -lt 1 -or (Get-Process -Id $OwnerId -ErrorAction SilentlyContinue)) { Fail "An OpenShip update is already running." }
    [IO.File]::Delete($LockPath)
  }
  $OwnerFile = Join-Path $Tmp "owner"
  [IO.File]::WriteAllText($OwnerFile, [string]$PID)
  [IO.File]::Move($OwnerFile, $LockPath)
  $OwnsLock = $true
  $Selection = Join-Path $CliDir "current.txt"
  $Previous = if (Test-Path $Selection) { [IO.File]::ReadAllText($Selection).Trim() } else { "" }
  $Release = if (Test-Path (Join-Path $CliDir $Tag)) { "$Tag-" + [IO.Path]::GetRandomFileName() } else { $Tag }
  [IO.Directory]::Move($Target, (Join-Path $CliDir $Release))
  PublishFile "launcher" $Launcher ($LauncherBody.TrimEnd().Replace("`r`n", "`n") + "`n")
  PublishFile "current" $Selection ($Release + [Environment]::NewLine)
  $marker = [ordered]@{ method = "tarball"; tag = $Tag; launcher = $Launcher; runtime = $NodeSource }
  PublishFile "marker" (Join-Path $HomeDir "cli-install.json") ($marker | ConvertTo-Json)
  if ($Previous) {
    Get-ChildItem -Directory $CliDir | Where-Object {
      $_.Name -match '^v\d' -and $_.Name -ne $Previous -and $_.Name -ne $Release -and
        (Test-Path (Join-Path $_.FullName ".extracted"))
    } | ForEach-Object { Remove-Item -Recurse -Force -LiteralPath $_.FullName -ErrorAction SilentlyContinue }
  }

  # ── 6. Migrate off any previous Bun-global install (never touch the user's Bun) ─
  if (Get-Command bun -ErrorAction SilentlyContinue) {
    try { bun remove -g openship 2>$null | Out-Null } catch {}
  }
  foreach ($f in @("openship", "openship.cmd", "openship.exe", "openship.ps1")) {
    $p = Join-Path $env:USERPROFILE ".bun\bin\$f"
    if (Test-Path $p) { Remove-Item -Force $p -ErrorAction SilentlyContinue }
  }

  # ── 7. Put openship on PATH (user scope) ─────────────────────────────────────
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not (($userPath -split ";") -contains $BinDir)) {
    $newPath = if ($userPath) { "$BinDir;$userPath" } else { $BinDir }
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
  }
  $env:Path = "$BinDir;$env:Path"

  Write-Host ""
  Write-Host "Openship installed ($Tag, running under $NodeSource Node)." -ForegroundColor Green
  Write-Host ""
  Write-Host "  openship            # set up + deploy Openship (interactive)"
  Write-Host "  openship up         # or launch directly with defaults"
  Write-Host "  openship --help     # all commands"
  Write-Host ""
  Write-Host "If 'openship' isn't found, restart your terminal (PATH was updated)."
}
finally {
  if ($OwnsLock) { [IO.File]::Delete($LockPath) }
  Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
}
