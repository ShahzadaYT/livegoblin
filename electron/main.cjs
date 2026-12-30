const { app, BrowserWindow, dialog, globalShortcut, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const DEFAULT_PORT = Number(process.env.PORT || 8787);
let activePort = DEFAULT_PORT;
let serverProc = null;
let mainWin = null;
let isQuitting = false;
let stopped = false;
let crashes = [];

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
          resolve(res.statusCode === 200 && j.app === 'livegoblin' ? j : false);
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
  const bundled = (...p) => { const f = path.join(process.resourcesPath, ...p); return app.isPackaged && fs.existsSync(f) ? f : ''; };
  const obsDir = bundled('obs') || process.env.LIVEGOBLIN_BUNDLED_OBS || '';
  fs.mkdirSync(dataDir, { recursive: true });
  const log = fs.openSync(path.join(dataDir, 'backend.log'), crashes.length ? 'a' : 'w');
  serverProc = spawn(process.execPath, [path.join(appRoot, 'server.mjs')], {
    cwd: appRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(activePort),
      LIVEGOBLIN_DATA_DIR: dataDir,
      LIVEGOBLIN_BUNDLED_OBS: obsDir,
      LIVEGOBLIN_FFMPEG: bundled('ffmpeg', 'ffmpeg.exe') || process.env.LIVEGOBLIN_FFMPEG || '',
      LIVEGOBLIN_AUTO_INSTALL_OBS: obsDir ? '' : '1'
    },
    stdio: ['ignore', log, log],
    windowsHide: true
  });
  fs.closeSync(log);
  serverProc.on('exit', async () => {
    serverProc = null;
    if (!isQuitting && mainWin) {
      crashes = crashes.filter((t) => Date.now() - t < 120000).concat(Date.now());
      if (crashes.length > 3) return mainWin.loadURL(errorPage());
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

const errorPage = () => 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<html><body style="background:#090d12;color:#e2e8f0;font-family:sans-serif;padding:40px">' +
  '<h2>LiveGoblin could not start</h2><p>Close LiveGoblin and open it again. If it keeps happening, the reason is in this file:</p>' +
  `<p><code>${path.join(app.getPath('userData'), 'backend.log')}</code></p></body></html>`
);

// Ends the stream and recording properly and closes the OBS engine before the app goes away.
async function shutdownBackend() {
  if (!serverProc) return;
  const gone = new Promise((r) => serverProc.once('exit', r));
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: activePort, path: '/api/shutdown', method: 'POST', timeout: 18000 }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', resolve);
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.end('{}');
  });
  await Promise.race([gone, new Promise((r) => setTimeout(r, 2000))]);
  try { serverProc?.kill(); } catch {}
}

async function quit() {
  if (isQuitting) return;
  isQuitting = true;
  const h = serverProc && (await checkHealth(activePort));
  if (h && (h.streaming || h.recording) && mainWin) {
    const what = h.streaming && h.recording ? 'streaming and recording' : h.streaming ? 'streaming' : 'recording';
    const { response } = await dialog.showMessageBox(mainWin, {
      type: 'warning', title: 'LiveGoblin', message: `You are still ${what}.`, detail: 'Closing LiveGoblin ends it. A recording is saved first.',
      buttons: ['Keep going', 'End and close'], defaultId: 0, cancelId: 0
    });
    if (response === 0) { isQuitting = false; return; }
  }
  mainWin?.hide();
  await shutdownBackend();
  stopped = true;
  app.quit();
}

function createWindow(ready) {
  mainWin = new BrowserWindow({
    width: 1440,
    height: 860,
    minWidth: 1080,
    minHeight: 680,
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
    mainWin.loadURL(errorPage());
  }
  // Platform pages open in your normal browser, where you are already signed in. Only our own pages open as app windows.
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${activePort}/`)) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWin.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(`http://127.0.0.1:${activePort}/`)) e.preventDefault(); });
  mainWin.on('close', (e) => { if (!stopped) { e.preventDefault(); quit(); } });
  mainWin.on('closed', () => { mainWin = null; });
}

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return;
  const ok = await startBackend();
  createWindow(ok);
  // These work while a game is in front.
  const run = (code) => mainWin?.webContents.executeJavaScript(code).catch(() => {});
  globalShortcut.register('CommandOrControl+F9', () => run('saveReplayClip()'));
  globalShortcut.register('CommandOrControl+F10', () => run('toggleMicMute()'));
});

app.on('before-quit', (e) => {
  if (!stopped && serverProc) { e.preventDefault(); quit(); }
});

app.on('window-all-closed', () => {
  app.quit();
});
