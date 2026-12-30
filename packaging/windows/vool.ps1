#!/usr/bin/env pwsh
$ErrorActionPreference = 'Stop'
$voolDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$entryCandidates = @(
  (Join-Path $voolDir 'bin\vool.mjs'),
  (Join-Path $voolDir 'vool.mjs'),
  (Join-Path $voolDir 'resources\runtime\bin\vool.mjs')
)
if ($env:LOCALAPPDATA) {
  $entryCandidates += (Join-Path $env:LOCALAPPDATA 'VOOL\resources\runtime\bin\vool.mjs')
}
$voolEntry = $entryCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $voolEntry) {
  [Console]::Error.WriteLine("[ERROR] Unable to locate bin\vool.mjs relative to `"$voolDir`".")
  exit 1
}

$nodeCandidates = @(
  (Join-Path $voolDir 'vool-goblin-node.exe'),
  (Join-Path $voolDir '..\..\vool-goblin-node.exe'),
  (Join-Path $voolDir '..\..\..\vool-goblin-node.exe')
)
if ($env:LOCALAPPDATA) {
  $nodeCandidates += (Join-Path $env:LOCALAPPDATA 'VOOL\vool-goblin-node.exe')
}
$voolNode = $nodeCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $voolNode) {
  $sysNode = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $sysNode) {
    [Console]::Error.WriteLine('[ERROR] Bundled vool-goblin-node.exe not found and Node.js >= 22.13.0 is not on PATH.')
    exit 1
  }
  & $sysNode.Source -e "const p=process.versions.node.split('.').map(Number);process.exit(p[0]>22||(p[0]===22&&p[1]>=13)?0:2)" 2>$null
  if ($LASTEXITCODE -ne 0) {
    [Console]::Error.WriteLine('[ERROR] VOOL CLI requires Node.js >= 22.13.0 with built-in node:sqlite.')
    exit 1
  }
  $voolNode = $sysNode.Source
}

if ($MyInvocation.ExpectingInput) {
  @($input) -join "`r`n" | & $voolNode --no-warnings --max-old-space-size=256 $voolEntry @args
} else {
  & $voolNode --no-warnings --max-old-space-size=256 $voolEntry @args
}
exit $LASTEXITCODE
