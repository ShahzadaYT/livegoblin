const { app, BrowserWindow } = require('electron');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const DEFAULT_PORT = Number(process.env.PORT || 8787);
let activePort = DEFAULT_PORT;
let serverProc = null;
let mainWin = null;
let isQuitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.focus();
    }
  });
}

function checkHealth(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 1000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c.toString(); });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          resolve(res.statusCode === 200 && Boolean(j.ok));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

function getFreePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startBackend() {
  if (await checkHealth(DEFAULT_PORT)) {
    activePort = DEFAULT_PORT;
    return true;
  }
  activePort = (await isPortFree(DEFAULT_PORT)) ? DEFAULT_PORT : await getFreePort();
  const appRoot = app.getAppPath();
  const dataDir = app.getPath('userData');
  serverProc = spawn(process.execPath, [path.join(appRoot, 'server.mjs')], {
    cwd: appRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(activePort),
      LIVEGOBLIN_DATA_DIR: dataDir,
      LIVEGOBLIN_AUTO_INSTALL_OBS: '1'
    },
    stdio: 'ignore',
    windowsHide: true
  });
  serverProc.on('exit', async () => {
    serverProc = null;
    if (!isQuitting && mainWin) {
      const ok = await startBackend();
      if (ok && mainWin) mainWin.loadURL(`http://127.0.0.1:${activePort}`);
    }
  });
  for (let i = 0; i < 40; i += 1) {
    if (await checkHealth(activePort)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function createWindow(ready) {
  mainWin = new BrowserWindow({
    width: 1440,
    height: 860,
    backgroundColor: '#090d12',
    autoHideMenuBar: true,
    icon: path.join(app.getAppPath(), 'assets', 'icon.png'),
    title: 'LiveGoblin — Broadcast Studio',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  if (ready) {
    mainWin.loadURL(`http://127.0.0.1:${activePort}`);
  } else {
    mainWin.loadURL('data:text/html,' + encodeURIComponent(
      '<html><body style="background:#090d12;color:#e2e8f0;font-family:sans-serif;padding:40px">' +
      '<h2>LiveGoblin failed to start</h2><p>Could not boot local backend on 127.0.0.1. Please restart LiveGoblin.</p></body></html>'
    ));
  }
  mainWin.on('closed', () => { mainWin = null; });
}

app.whenReady().then(async () => {
  const ok = await startBackend();
  createWindow(ok);
});

app.on('before-quit', () => {
  isQuitting = true;
  if (serverProc) {
    try { serverProc.kill(); } catch {}
    serverProc = null;
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
