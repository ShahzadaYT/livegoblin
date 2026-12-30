import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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
    execFile('powershell', ['-NoProfile', '-Command', cmd], { timeout: 600000, windowsHide: true }, (err, stdout, stderr) => {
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
  // Stream to disk (the zip is 200+ MB) and check GitHub's published SHA-256 before running anything from it.
  const hash = crypto.createHash('sha256');
  let done = 0, shown = 0;
  await pipeline(Readable.fromWeb(binRes.body), new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      done += chunk.length;
      const pct = Math.floor((done / asset.size) * 100);
      if (pct >= shown + 5) { shown = pct; emit('downloading', `Downloading ${asset.name}: ${pct}%`); }
      cb(null, chunk);
    }
  }), fs.createWriteStream(ZIP_PATH));
  if (asset.digest && asset.digest !== `sha256:${hash.digest('hex')}`) {
    fs.unlinkSync(ZIP_PATH);
    throw new Error('Downloaded OBS file failed its checksum. Please try again.');
  }

  emit('extracting', 'Extracting portable OBS runtime...');
  try {
    await new Promise((resolve, reject) => {
      execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', ZIP_PATH, '-C', RUNTIME_DIR], { timeout: 600000, windowsHide: true }, (err, _out, stderr) => {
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

  // Portable mode keeps this OBS apart from any OBS you installed. server.mjs writes the rest of its config before each launch.
  fs.writeFileSync(path.join(RUNTIME_DIR, 'portable_mode.txt'), '', 'utf8');

  emit('ready', `Portable OBS runtime installed (${rel.tag_name}).`);
}

main().catch((err) => {
  emit('error', err.message);
  process.exit(1);
});
