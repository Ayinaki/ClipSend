# Installer smoke test for CI.
#
# Installs the built ClipSend installer silently into a temporary directory on
# a fresh GitHub Actions runner, checks the installed files, version metadata,
# Send To shortcut, Explorer context-menu entries, and bundled FFmpeg, then
# silently uninstalls and checks that the shortcuts and registry keys are gone.
#
# It refuses to run anywhere except GitHub Actions: the installer writes HKCU
# entries and a Send To shortcut that would replace a real install on a user's
# machine. CI runners are disposable, so a silent install there is safe.

[CmdletBinding()]
param(
  [string]$InstallerPath = '',
  [string]$ExpectedVersion = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($env:GITHUB_ACTIONS -ne 'true') {
  throw 'This script installs and uninstalls ClipSend and changes HKCU menu entries and the Send To folder. It only runs on a disposable GitHub Actions runner.'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$package = Get-Content -Raw (Join-Path $repoRoot 'package.json') | ConvertFrom-Json
if (-not $ExpectedVersion) {
  $ExpectedVersion = [string]$package.version
}
if (-not $InstallerPath) {
  $InstallerPath = Join-Path (Join-Path $repoRoot 'dist') "ClipSend.Setup.$ExpectedVersion.exe"
}
if (-not (Test-Path -LiteralPath $InstallerPath)) {
  throw "Installer not found at $InstallerPath. Run npm run build first."
}

$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$installDir = Join-Path $tempRoot ("clipsend-smoke-" + [guid]::NewGuid().ToString('N'))
if ($installDir -match '\s') {
  throw "The temporary install directory must not contain spaces: $installDir"
}
$installExe = Join-Path $installDir 'ClipSend.exe'
$appAsar = Join-Path $installDir 'resources\app.asar'
$unpackedBin = Join-Path $installDir 'resources\app.asar.unpacked\bin'
$ffmpeg = Join-Path $unpackedBin 'ffmpeg.exe'
$ffprobe = Join-Path $unpackedBin 'ffprobe.exe'
$gifski = Join-Path $unpackedBin 'gifski.exe'
$sendToShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\SendTo\ClipSend.lnk'
$videoExtensions = @('.mp4', '.mkv', '.mov', '.avi', '.webm')

function Assert-File([string]$Path, [string]$Label) {
  if (-not (Test-Path -LiteralPath $Path)) {
    throw "Missing $Label at $Path"
  }
}

function Get-VerbKey([string]$Extension) {
  return "HKCU:\Software\Classes\SystemFileAssociations\$Extension\shell\ClipSendCompress"
}

function Wait-Until([scriptblock]$Condition, [int]$TimeoutSeconds = 30) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if (& $Condition) { return $true }
    Start-Sleep -Milliseconds 250
  }
  return [bool](& $Condition)
}

$uninstalled = $false
try {
  Write-Host "Installing $InstallerPath silently to $installDir"
  $install = Start-Process -FilePath $InstallerPath -ArgumentList "/S /D=$installDir" -Wait -PassThru
  if ($install.ExitCode -ne 0) {
    throw "Silent install exited with code $($install.ExitCode)"
  }
  if (-not (Wait-Until { Test-Path -LiteralPath $installExe } 30)) {
    throw "Installed ClipSend.exe was not found at $installExe"
  }

  Assert-File $appAsar 'packaged app.asar'
  Assert-File $ffmpeg 'bundled ffmpeg.exe'
  Assert-File $ffprobe 'bundled ffprobe.exe'
  Assert-File $gifski 'bundled gifski.exe'
  if ((Get-Item -LiteralPath $appAsar).Length -lt 100000) {
    throw "Packaged app.asar looks too small: $((Get-Item -LiteralPath $appAsar).Length) bytes"
  }

  $versionInfo = (Get-Item -LiteralPath $installExe).VersionInfo
  if ($versionInfo.FileVersion -ne $ExpectedVersion) {
    throw "Installed FileVersion '$($versionInfo.FileVersion)' does not match package version '$ExpectedVersion'"
  }
  if ($versionInfo.ProductName -ne 'ClipSend') {
    throw "Installed ProductName '$($versionInfo.ProductName)' is not ClipSend"
  }
  if (-not $versionInfo.ProductVersion.StartsWith($ExpectedVersion)) {
    throw "Installed ProductVersion '$($versionInfo.ProductVersion)' does not start with '$ExpectedVersion'"
  }

  $ffmpegOutput = & $ffmpeg -version 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0 -or $ffmpegOutput -notmatch 'ffmpeg version') {
    throw 'Bundled ffmpeg.exe from the installed app did not report a version.'
  }
  $ffprobeOutput = & $ffprobe -version 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0 -or $ffprobeOutput -notmatch 'ffprobe version') {
    throw 'Bundled ffprobe.exe from the installed app did not report a version.'
  }

  Assert-File $sendToShortcut 'Send To shortcut'
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($sendToShortcut)
  if ([IO.Path]::GetFullPath($shortcut.TargetPath) -ne [IO.Path]::GetFullPath($installExe)) {
    throw "Send To shortcut points to '$($shortcut.TargetPath)', expected '$installExe'"
  }

  foreach ($ext in $videoExtensions) {
    $verbKey = Get-VerbKey $ext
    if (-not (Test-Path -LiteralPath $verbKey)) {
      throw "Missing Explorer context-menu key $verbKey"
    }
    $verb = Get-ItemProperty -LiteralPath $verbKey
    if ($verb.MUIVerb -ne 'Compress with ClipSend') {
      throw "Context-menu label for $ext is '$($verb.MUIVerb)', expected 'Compress with ClipSend'"
    }
    if ($verb.Icon -notlike "*ClipSend.exe*") {
      throw "Context-menu icon for $ext does not reference ClipSend.exe: '$($verb.Icon)'"
    }
    $commandKey = Get-Item -LiteralPath "$verbKey\command"
    $command = [string]$commandKey.GetValue('')
    if ($command -notlike "*ClipSend.exe*%1*") {
      throw "Context-menu command for $ext does not pass the selected file: '$command'"
    }
  }
  Write-Host 'Installed files, shortcuts, registry verbs, and bundled FFmpeg look correct.'

  $uninstaller = Get-ChildItem -LiteralPath $installDir -Filter 'Uninstall*.exe' | Select-Object -First 1
  if (-not $uninstaller) {
    throw "No uninstaller was found in $installDir"
  }
  Write-Host "Uninstalling silently with $($uninstaller.FullName)"
  $uninstall = Start-Process -FilePath $uninstaller.FullName -ArgumentList '/S' -Wait -PassThru
  if ($uninstall.ExitCode -ne 0) {
    throw "Silent uninstall exited with code $($uninstall.ExitCode)"
  }

  $cleanupDone = Wait-Until {
    $exeGone = -not (Test-Path -LiteralPath $installExe)
    $shortcutGone = -not (Test-Path -LiteralPath $sendToShortcut)
    $verbsGone = $true
    foreach ($ext in $videoExtensions) {
      if (Test-Path -LiteralPath (Get-VerbKey $ext)) { $verbsGone = $false }
    }
    $exeGone -and $shortcutGone -and $verbsGone
  } 30
  if (-not $cleanupDone) {
    throw 'Silent uninstall did not remove the installed exe, Send To shortcut, or context-menu keys within 30 seconds.'
  }
  $uninstalled = $true
  Write-Host 'Installer smoke test passed.'
} finally {
  if (-not $uninstalled -and (Test-Path -LiteralPath $installDir)) {
    try {
      $leftoverUninstaller = Get-ChildItem -LiteralPath $installDir -Filter 'Uninstall*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($leftoverUninstaller) {
        $cleanup = Start-Process -FilePath $leftoverUninstaller.FullName -ArgumentList '/S' -Wait -PassThru
        if ($cleanup.ExitCode -ne 0) {
          Write-Warning "Cleanup uninstall exited with code $($cleanup.ExitCode)"
        }
      }
    } catch {
      Write-Warning "Cleanup uninstall failed: $($_.Exception.Message)"
    }
  }
}
