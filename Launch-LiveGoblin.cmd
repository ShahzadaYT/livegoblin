@echo off
setlocal
cd /d "%~dp0"

powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8787/api/health' -TimeoutSec 1; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  start "LiveGoblin Backend" /min cmd /c "node server.mjs"
  powershell -NoProfile -Command "for ($i=0; $i -lt 20; $i++) { try { $null = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8787/api/health' -TimeoutSec 1; exit 0 } catch { Start-Sleep -Milliseconds 500 } }; exit 1"
)

set "APP_URL=http://127.0.0.1:8787"
for %%P in (
  "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
  "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
  "%ProgramFiles%\Google\Chrome\Application\chrome.exe"
  "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
  "%LocalAppData%\Google\Chrome\Application\chrome.exe"
) do (
  if exist %%~P (
    start "" %%~P --app=%APP_URL%
    exit /b 0
  )
)

where msedge >nul 2>&1
if not errorlevel 1 (
  start "" msedge --app=%APP_URL%
  exit /b 0
)

where chrome >nul 2>&1
if not errorlevel 1 (
  start "" chrome --app=%APP_URL%
  exit /b 0
)

start "" %APP_URL%
