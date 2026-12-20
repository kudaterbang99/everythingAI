@echo off
cd /d "%~dp0"
echo Starting Everything AI...
powershell -NoProfile -Command "$dd = $env:DESKDIVE_EXE; if (-not $dd) { $dd = Join-Path $env:LOCALAPPDATA 'DeskDive\bin\deskdive.exe' }; if ((Test-Path $dd) -and -not (Get-Process -Name 'deskdive' -ErrorAction SilentlyContinue)) { & $dd daemon start | Out-Null; Write-Host 'DeskDive daemon started.' }; $existing = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*everything-ai*server.js*' -or ($_.CommandLine -eq 'node  server.js ' ) }; if ($existing) { Write-Host 'Everything AI is already running.' } else { Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%~dp0' -WindowStyle Minimized; Write-Host 'Everything AI started! Check logs or open http://localhost:3333' }"
timeout /t 2 >nul
