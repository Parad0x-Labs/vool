<#
.SYNOPSIS
  VOOL Goblin — Windows PowerShell Lifecycle & Verification Controller
.DESCRIPTION
  Validates Node.js >= 22.13.0 and built-in node:sqlite capability, and delegates installation
  integrity check, background start, status, ownership-verified shutdown, restart, foreground
  execution, diagnostic export, and deterministic smoke testing to the shared cross-platform
  controller (`src\launcher_ctl.mjs`).
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'restart', 'status', 'foreground', 'verify', 'export', 'smoke', 'prereq', 'paths', 'help')]
  [string]$Action = 'status',

  [Parameter(Position = 1)]
  [string]$OutputPath = '',

  [int]$Port = 0,
  [switch]$Portable,
  [switch]$UseOsAppData,
  [switch]$OpenBrowser,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$ExtraArgs = @()
)

$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
if (Test-Path -LiteralPath (Join-Path $ScriptDir 'src\launcher_ctl.mjs')) {
  $RootDir = $ScriptDir
} elseif (Test-Path -LiteralPath (Join-Path $ScriptDir '..\..\src\launcher_ctl.mjs')) {
  $RootDir = (Resolve-Path -LiteralPath (Join-Path $ScriptDir '..\..')).Path
} else {
  $RootDir = $ScriptDir
}

function Assert-SupportedNode {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    [Console]::Error.WriteLine("[ERROR] Node.js >= 22.13.0 with built-in node:sqlite is required (tested baseline: v22.23.1), but 'node.exe' was not found on PATH.")
    exit 1
  }
  $verRaw = (& $nodeCmd.Source -p "process.versions.node" 2>$null)
  if (-not $verRaw) {
    [Console]::Error.WriteLine("[ERROR] Failed to query Node.js version from '$($nodeCmd.Source)'.")
    exit 1
  }
  $verClean = $verRaw.Trim()
  $parts = $verClean.Split('.')
  $major = 0
  $minor = 0
  if ($parts.Length -ge 2) {
    [void][int]::TryParse($parts[0], [ref]$major)
    [void][int]::TryParse($parts[1], [ref]$minor)
  }
  if (($major -lt 22) -or (($major -eq 22) -and ($minor -lt 13))) {
    [Console]::Error.WriteLine("[ERROR] Node.js >= 22.13.0 with built-in node:sqlite is required (tested baseline: v22.23.1; detected v$verClean). Node 22.0-22.12 lack unflagged node:sqlite.")
    exit 1
  }
  return $nodeCmd.Source
}

if ($Action -eq 'help') {
  Write-Host "Usage: .\goblin.cmd {start|stop|restart|status|foreground|verify|smoke|prereq|paths|export [path]} [-Port <N>] [-Portable | -UseOsAppData] [-OpenBrowser]"
  exit 0
}

$nodeExe = Assert-SupportedNode
$ctlScript = Join-Path $RootDir 'src\launcher_ctl.mjs'
if (-not (Test-Path -LiteralPath $ctlScript)) {
  [Console]::Error.WriteLine("[ERROR] Missing controller module: $ctlScript")
  exit 1
}

$ctlArgs = @($ctlScript, $Action)
if ($OutputPath -ne '') {
  $ctlArgs += $OutputPath
}
if ($Port -gt 0) {
  $ctlArgs += @('--port', "$Port")
}
if ($Portable) {
  $ctlArgs += '--portable'
}
if ($UseOsAppData) {
  $ctlArgs += '--use-os-appdata'
}
if ($OpenBrowser) {
  $ctlArgs += '--open-browser'
}
if ($ExtraArgs -and $ExtraArgs.Count -gt 0) {
  $ctlArgs += $ExtraArgs
}

& $nodeExe @ctlArgs
exit $LASTEXITCODE
