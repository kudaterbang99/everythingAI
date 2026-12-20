@echo off
echo Stopping Everything AI, DeskDive, and Tunnel...
powershell -NoProfile -Command "$dd = $env:DESKDIVE_EXE; if (-not $dd) { $dd = Join-Path $env:LOCALAPPDATA 'DeskDive\bin\deskdive.exe' }; if (Test-Path $dd) { & $dd daemon stop 2>$null | Out-Null }; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*everything-ai*server.js*' -or $_.CommandLine -match 'node\s+server\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
taskkill /F /IM deskdive.exe >nul 2>&1
taskkill /F /IM cloudflared.exe >nul 2>&1
echo All Everything AI background services stopped!
timeout /t 2 >nul
