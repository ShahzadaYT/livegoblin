const { app, BrowserWindow } = require('electron');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const PORT = Number(process.env.PORT || 8787);
const APP_URL = `http://127.0.0.1:${PORT}`;
let serverProc = null;
let mainWin = null;

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(`${APP_URL}/api/health`, { timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function startBackend() {
  if (await checkHealth()) return;
  const appRoot = app.getAppPath();
  const dataDir = app.getPath('userData');
  serverProc = spawn(process.execPath, [path.join(appRoot, 'server.mjs')], {
    cwd: appRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(PORT),
      LIVEGOBLIN_DATA_DIR: dataDir,
      LIVEGOBLIN_AUTO_INSTALL_OBS: '1'
    },
    stdio: 'ignore',
    windowsHide: true
  });
  for (let i = 0; i < 40; i += 1) {
    if (await checkHealth()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

function createWindow() {
  mainWin = new BrowserWindow({
    width: 1440,
    height: 860,
    backgroundColor: '#090d12',
    autoHideMenuBar: true,
    title: 'LiveGoblin — Broadcast Studio',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWin.loadURL(APP_URL);
  mainWin.on('closed', () => { mainWin = null; });
}

app.whenReady().then(async () => {
  await startBackend();
  createWindow();
});

app.on('before-quit', () => {
  if (serverProc) {
    try { serverProc.kill(); } catch {}
    serverProc = null;
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
