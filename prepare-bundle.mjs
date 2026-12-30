// Collects the two programs that ship inside the LiveGoblin installer: the OBS engine and FFmpeg.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
if (!fs.existsSync(path.join(root, 'runtime/obs/bin/64bit/obs64.exe'))) execFileSync(process.execPath, [path.join(root, 'setup-runtime.mjs')], { stdio: 'inherit' });

const out = path.join(root, 'runtime/ffmpeg');
if (!fs.existsSync(path.join(out, 'ffmpeg.exe'))) {
  const found = execFileSync('where', ['ffmpeg'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  const exe = fs.realpathSync(found); // winget puts a link on PATH
  fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(exe, path.join(out, 'ffmpeg.exe'));
  const licence = path.join(path.dirname(exe), '..', 'LICENSE');
  if (fs.existsSync(licence)) fs.copyFileSync(licence, path.join(out, 'LICENSE.txt'));
}
// A copy that needs extra DLLs would only work on this PC, so run it from its new place without PATH.
execFileSync(path.join(out, 'ffmpeg.exe'), ['-version'], { env: { SystemRoot: process.env.SystemRoot }, stdio: 'ignore' });
console.log('Bundle ready: OBS engine and FFmpeg');
