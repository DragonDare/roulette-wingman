# Gender Filter for Chrome on Windows: installs it and keeps it up to date. In PowerShell:
#   irm https://raw.githubusercontent.com/DragonDare/roulette-wingman/main/install-windows.ps1 | iex
# Everything goes into <your user folder>\GenderFilter. No account, no password, no admin rights.
# Stop the updates:  powershell -ExecutionPolicy Bypass -File "$HOME\GenderFilter\update.ps1" -Uninstall
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $Base = if ($env:GF_BASE) { $env:GF_BASE } else { 'https://raw.githubusercontent.com/DragonDare/roulette-wingman/main' }
  $Dir = if ($env:GF_DIR) { $env:GF_DIR } else { Join-Path $env:USERPROFILE 'GenderFilter' }
  $Update = Join-Path $Dir 'update.ps1'
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  Write-Host 'Downloading the Gender Filter (about 120 MB, a few minutes)...'
  Invoke-WebRequest -UseBasicParsing -Uri "$Base/update.ps1" -OutFile $Update
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Update
  if ($LASTEXITCODE) { Write-Host 'The download did not finish. Run the same command again.' -ForegroundColor Yellow; return }

  if (-not $env:GF_NO_TASK) {
    # (conhost --headless: no window pops up every 10 minutes)
    $run = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$Update`""
    $when = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(10) -RepetitionInterval (New-TimeSpan -Minutes 10)
    $how = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    Register-ScheduledTask -TaskName 'Gender Filter update' -Action $run -Trigger $when -Settings $how -Force | Out-Null
  }
  $Ext = Join-Path $Dir 'extension'
  Write-Host @"

Downloaded, and it will update itself from now on. One last step in Chrome:
  1. Open  chrome://extensions
  2. Turn on "Developer mode" (top right)
  3. Click "Load unpacked" and choose this folder:  $Ext
  4. Open or reload chatroulette.com
"@
}
