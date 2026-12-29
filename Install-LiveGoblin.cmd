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

echo [1/5] Installing Node dependencies...
call npm install
if errorlevel 1 (
  echo [ERROR] npm install failed.
  pause
  exit /b 1
)

echo [2/5] Setting up Built-In Embedded OBS Engine (runtime\obs)...
node setup-runtime.mjs
if errorlevel 1 (
  echo [WARN] Embedded OBS setup hit an error - you can retry in Settings ^> General ^& Health.
)

echo [3/5] Checking FFmpeg (required for Multistream ^& Direct GPU)...
where ffmpeg >nul 2>&1
if errorlevel 1 (
  echo [INFO] FFmpeg not found on PATH. Install via: winget install Gyan.FFmpeg
) else (
  echo [OK] FFmpeg detected.
)

echo [4/5] Checking Python AI Mic Engine (faster-whisper + sounddevice)...
where python >nul 2>&1
if not errorlevel 1 (
  python -m pip install faster-whisper sounddevice
) else (
  echo [INFO] Python not found on PATH - you can install the AI Mic Engine later inside Settings ^> Audio ^& Mic.
)

echo [5/5] Creating Desktop shortcut (LiveGoblin)...
powershell -NoProfile -Command "$dir = (Get-Location).Path; $ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\LiveGoblin.lnk'); $s.TargetPath = Join-Path $dir 'Launch-LiveGoblin.cmd'; $s.WorkingDirectory = $dir; $s.Save()"

echo.
echo Setup complete! Launching LiveGoblin...
start "" "%~dp0Launch-LiveGoblin.cmd"
