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

echo [1/4] Installing Node dependencies...
call npm install
if errorlevel 1 (
  echo [ERROR] npm install failed.
  pause
  exit /b 1
)

echo [2/4] Checking FFmpeg (required for Built-In Standalone GPU & Multistream)...
where ffmpeg >nul 2>&1
if errorlevel 1 (
  echo [INFO] FFmpeg not found on PATH. Install via: winget install Gyan.FFmpeg
) else (
  echo [OK] FFmpeg detected.
)

echo [3/4] Checking Python AI Mic Engine (faster-whisper + sounddevice)...
where python >nul 2>&1
if not errorlevel 1 (
  python -m pip install faster-whisper sounddevice
) else (
  echo [INFO] Python not found on PATH - you can install the AI Mic Engine later inside Settings ^> Audio ^& Mic.
)

echo [4/4] Creating Desktop shortcut (LiveGoblin)...
powershell -NoProfile -Command "$dir = (Get-Location).Path; $ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\LiveGoblin.lnk'); $s.TargetPath = Join-Path $dir 'Launch-LiveGoblin.cmd'; $s.WorkingDirectory = $dir; $s.Save()"

echo.
echo Setup complete! Launching LiveGoblin...
start "" "%~dp0Launch-LiveGoblin.cmd"
