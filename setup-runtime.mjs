import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.LIVEGOBLIN_DATA_DIR || __dirname;
const RUNTIME_DIR = path.join(DATA_DIR, 'runtime', 'obs');
const OBS_EXE = path.join(RUNTIME_DIR, 'bin', '64bit', 'obs64.exe');
const ZIP_PATH = path.join(DATA_DIR, 'runtime', 'obs-portable.zip');

function emit(status, message) {
  console.log(JSON.stringify({ status, message }));
}

function runPs(cmd) {
  return new Promise((resolve, reject) => {
    execFile('powershell', ['-NoProfile', '-Command', cmd], { timeout: 600000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

async function main() {
  if (fs.existsSync(OBS_EXE)) {
    emit('ready', 'Portable OBS runtime already installed.');
    return;
  }

  emit('fetching', 'Querying latest official OBS Studio Windows x64 release...');
  const relRes = await fetch('https://api.github.com/repos/obsproject/obs-studio/releases/latest', {
    headers: { 'User-Agent': 'LiveGoblin-Runtime-Setup' }
  });
  if (!relRes.ok) throw new Error(`GitHub API HTTP ${relRes.status}`);
  const rel = await relRes.json();
  const asset = (rel.assets || []).find((a) => /Windows-x64\.zip$/i.test(a.name) && !/pdb/i.test(a.name));
  if (!asset) throw new Error('Could not find Windows-x64.zip in latest OBS release.');

  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  emit('downloading', `Downloading ${asset.name} (${Math.round(asset.size / (1024 * 1024))} MB)...`);
  const binRes = await fetch(asset.browser_download_url, { headers: { 'User-Agent': 'LiveGoblin-Runtime-Setup' } });
  if (!binRes.ok) throw new Error(`Download failed HTTP ${binRes.status}`);
  const buf = Buffer.from(await binRes.arrayBuffer());
  fs.writeFileSync(ZIP_PATH, buf);

  emit('extracting', 'Extracting portable OBS runtime...');
  try {
    await new Promise((resolve, reject) => {
      execFile('tar', ['-xf', ZIP_PATH, '-C', RUNTIME_DIR], { timeout: 600000 }, (err, _out, stderr) => {
        if (err) reject(new Error(stderr || err.message));
        else resolve();
      });
    });
  } catch {
    await runPs(`Expand-Archive -Path '${ZIP_PATH}' -DestinationPath '${RUNTIME_DIR}' -Force`);
  }
  try { fs.unlinkSync(ZIP_PATH); } catch {}
  if (!fs.existsSync(OBS_EXE)) {
    throw new Error('Extraction completed but obs64.exe was not found in runtime/obs/bin/64bit/.');
  }

  // Enable portable mode, suppress First-Run wizard & tray-minimize GUI, and pre-configure OBS WebSocket v5
  fs.writeFileSync(path.join(RUNTIME_DIR, 'portable_mode.txt'), '', 'utf8');
  const obsCfgDir = path.join(RUNTIME_DIR, 'config', 'obs-studio');
  fs.mkdirSync(obsCfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(obsCfgDir, 'global.ini'),
    '[General]\nFirstRun=true\nEnableAutoUpdates=false\n\n[BasicWindow]\nSysTrayEnabled=true\nSysTrayWhenStarted=true\nSysTrayMinimizeToTray=true\n',
    'utf8'
  );
  const wsDir = path.join(obsCfgDir, 'plugin_config', 'obs-websocket');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, 'config.json'),
    JSON.stringify({ alerts_enabled: false, auth_required: false, server_enabled: true, server_port: 4455 }, null, 2),
    'utf8'
  );

  emit('ready', `Portable OBS runtime installed (${rel.tag_name}).`);
}

main().catch((err) => {
  emit('error', err.message);
  process.exit(1);
});
