@echo off
cd /d D:\AI\stream-hub

powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', 8787); $c.Close(); exit 0 } catch { exit 1 }"
if errorlevel 1 (
  start "LiveGoblin Backend" /min cmd /c "node server.mjs"
  timeout /t 2 /nobreak >nul
)

where msedge >nul 2>&1
if not errorlevel 1 (
  start "" msedge --app=http://127.0.0.1:8787
  exit /b 0
)

where chrome >nul 2>&1
if not errorlevel 1 (
  start "" chrome --app=http://127.0.0.1:8787
  exit /b 0
)

start "" http://127.0.0.1:8787
