# Gender Filter updater (Windows): downloads the files that changed, checks them, puts them in place.
# Installed by install-windows.ps1, which runs it every 10 minutes.
#   update.ps1 [-Uninstall]
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # (the progress bar makes downloads many times slower)
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Base = if ($env:GF_BASE) { $env:GF_BASE } else { 'https://raw.githubusercontent.com/DragonDare/roulette-wingman/main' }
$Dir = if ($env:GF_DIR) { $env:GF_DIR } else { Join-Path $env:USERPROFILE 'GenderFilter' }
$Ext = Join-Path $Dir 'extension' # Chrome loads the extension from here
$New = Join-Path $Dir '.new'
$Task = 'Gender Filter update'
$Log = Join-Path $Dir 'update.log'
function Write-Note([string]$Text) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Text
  Write-Host $line
  Add-Content -LiteralPath $Log -Value $line -Encoding utf8
}

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Updates are off. To remove the extension: chrome://extensions -> Remove, then delete $Dir"
  exit 0
}

function Get-Sum([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Save-Url([string]$Name, [string]$To) {
  New-Item -ItemType Directory -Force -Path (Split-Path $To) | Out-Null
  Invoke-WebRequest -UseBasicParsing -Uri "$Base/$Name" -OutFile $To -TimeoutSec 600
}
# file of the extension -> full path (forward slashes in the list)
function Join-Ext([string]$Root, [string]$Path) { Join-Path $Root ($Path -replace '/', '\') }

New-Item -ItemType Directory -Force -Path $Ext, $New | Out-Null
$list = Join-Path $New 'files.txt'
$have = Join-Path $Dir 'files.txt'
try { Save-Url 'files.txt' $list } catch { Write-Note 'no connection, trying again later'; exit 1 }
if ((Test-Path $have) -and ((Get-Sum $have) -eq (Get-Sum $list))) { exit 0 } # nothing new

# every line: <sha256> <path>; only plain paths inside the extension folder are accepted
$lines = @(Get-Content -LiteralPath $list | Where-Object { $_ })
if (@($lines | Where-Object { $_ -cnotmatch '^[0-9a-f]{64} [A-Za-z0-9_][A-Za-z0-9_./-]*$' -or $_ -match '\.\.' }).Count -or -not ($lines -match ' manifest\.json$')) {
  Write-Note 'the file list is damaged, trying again later'; exit 1
}

# 1. download everything that differs, and check it, before touching the extension
$changed = @()
foreach ($line in $lines) {
  $want, $path = $line -split ' ', 2
  $at = Join-Ext $Ext $path
  if ((Test-Path -LiteralPath $at) -and ((Get-Sum $at) -eq $want)) { continue }
  $tmp = Join-Ext (Join-Path $New 'f') $path
  if (-not ((Test-Path -LiteralPath $tmp) -and ((Get-Sum $tmp) -eq $want))) {
    Write-Host "  downloading $path"
    try { Save-Url "extension/$path" $tmp } catch { Write-Note "download of $path failed, trying again later"; exit 1 }
    if ((Get-Sum $tmp) -ne $want) { Remove-Item -LiteralPath $tmp -Force; Write-Note "$path is not complete yet, trying again later"; exit 1 }
  }
  $changed += $path
}

# 2. put them in place; build.json last, because it tells the open Chatroulette tab to switch over
foreach ($path in @($changed | Where-Object { $_ -ne 'build.json' }) + @($changed | Where-Object { $_ -eq 'build.json' })) {
  $at = Join-Ext $Ext $path
  New-Item -ItemType Directory -Force -Path (Split-Path $at) | Out-Null
  Move-Item -LiteralPath (Join-Ext (Join-Path $New 'f') $path) -Destination $at -Force
}
# 3. files of the previous version that are gone in this one
if (Test-Path $have) {
  $now = @($lines | ForEach-Object { ($_ -split ' ', 2)[1] })
  foreach ($line in Get-Content -LiteralPath $have) {
    $path = ($line -split ' ', 2)[1]
    if ($path -and $path -notmatch '\.\.' -and $now -cnotcontains $path) { Remove-Item -LiteralPath (Join-Ext $Ext $path) -Force -ErrorAction SilentlyContinue }
  }
}
Move-Item -LiteralPath $list -Destination $have -Force
Remove-Item -LiteralPath $New -Recurse -Force
Write-Note ('updated {0} files to build {1}' -f $changed.Count, (Get-Content -Raw (Join-Path $Ext 'build.json') | ConvertFrom-Json).build)
