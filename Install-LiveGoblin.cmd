@echo off
setlocal
cd /d "%~dp0"
echo === LiveGoblin 1-Click Installer ===
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install Node.js LTS from https://nodejs.org/ and re-run.
  pause
  exit /b 1
)

echo [1/3] Installing Node dependencies...
call npm install
if errorlevel 1 (
  echo [ERROR] npm install failed.
  pause
  exit /b 1
)

echo [2/3] Checking Python AI Mic Engine (faster-whisper + sounddevice)...
where python >nul 2>&1
if not errorlevel 1 (
  python -m pip install faster-whisper sounddevice
) else (
  echo [INFO] Python not found on PATH - you can install the AI Mic Engine later inside Settings ^> Audio ^& Mic.
)

echo [3/3] Creating Desktop shortcut (LiveGoblin)...
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\LiveGoblin.lnk'); $s.TargetPath = '%~dp0Launch-LiveGoblin.cmd'; $s.WorkingDirectory = '%~dp0'; $s.Save()"

echo.
echo Setup complete! Launching LiveGoblin...
start "" "%~dp0Launch-LiveGoblin.cmd"
