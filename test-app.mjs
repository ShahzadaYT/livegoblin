// Starts the packaged app the way a new PC would see it: empty settings, no FFmpeg, Node or OBS on PATH.
// Usage: node test-app.mjs dist/win-unpacked/LiveGoblin.exe [screenshot.png]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import WebSocket from 'ws';

const exe = path.resolve(process.argv[2]);
const res = path.join(path.dirname(exe), 'resources');
const ffmpeg = path.join(res, 'ffmpeg', 'ffmpeg.exe');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'livegoblin-app-'));
const PORT = 8797, CDP = 9337, SINK = 1981;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (p, body) => (await fetch(`http://127.0.0.1:${PORT}${p}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
async function until(what, fn, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { try { const v = await fn(); if (v) return v; } catch {} }
  throw new Error(`Timed out: ${what}`);
}
const listFiles = () => fs.readdirSync(path.join(res, 'obs'), { recursive: true }).length;
const running = (name, part) => execFileSync('powershell', ['-NoProfile', '-Command', `@(Get-CimInstance Win32_Process -Filter "Name='${name}'" | Where-Object { $_.CommandLine -like '*${part}*' }).Count`], { encoding: 'utf8' }).trim();
const ok = (msg) => console.log(`PASS  ${msg}`);

const before = listFiles();
const env = { ...process.env, PATH: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot};${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`, PORT: String(PORT), LIVEGOBLIN_OBS_PORT: '4497' };
delete env.Path;
const t0 = Date.now();
const app = spawn(exe, [`--user-data-dir=${data}`, `--remote-debugging-port=${CDP}`], { env, stdio: 'ignore' });
const exited = new Promise((r) => app.once('exit', r));
let sink, failed = false;
try {
  await until('window backend', async () => (await api('/api/health')).app === 'livegoblin');
  ok(`App backend answers after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await until('built-in engine', async () => (await api('/api/health')).obsConnected);
  ok(`Built-in OBS engine connected after ${((Date.now() - t0) / 1000).toFixed(1)} s, nothing downloaded`);
  await until('ffmpeg', async () => (await api('/api/health')).ffmpegAvailable);
  ok('Built-in FFmpeg found without PATH');

  await api('/api/obs/scene/starter', {});
  await api('/api/obs/scene', { sceneName: 'Live Scene' });
  const out = path.join(data, 'sink.flv');
  sink = spawn(ffmpeg, ['-loglevel', 'error', '-y', '-listen', '1', '-i', `rtmp://127.0.0.1:${SINK}/live/k1`, '-c', 'copy', out], { stdio: 'ignore' });
  await sleep(500);
  await api('/api/multistream/destinations', { platform: 'custom', name: 'Local', server: `rtmp://127.0.0.1:${SINK}/live`, key: 'k1', vertical: true }); // phone format also proves the built-in FFmpeg can encode
  const live = await api('/api/multistream/start', {});
  assert.ok(!live.error, live.error);
  await sleep(4000);

  const page = (await (await fetch(`http://127.0.0.1:${CDP}/json`)).json()).find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.once('open', r));
  const cdp = (method, params = {}) => new Promise((r) => { ws.once('message', (m) => r(JSON.parse(m).result)); ws.send(JSON.stringify({ id: 1, method, params })); });
  const { result } = await cdp('Runtime.evaluate', { expression: "closeWizard(); document.getElementById('onAirLabel').textContent + '|' + document.getElementById('btnStream').textContent" });
  assert.equal(result.value, 'ON AIR|End Stream');
  await sleep(600);
  if (process.argv[3]) fs.writeFileSync(process.argv[3], Buffer.from((await cdp('Page.captureScreenshot')).data, 'base64'));
  ws.close();
  await api('/api/multistream/stop', {});
  await sleep(1000);
  const { size } = fs.statSync(out);
  assert.ok(size > 50000, `only ${size} bytes received`);
  ok(`Window shows ON AIR and the receiver got the stream (${Math.round(size / 1024)} KB)`);

  execFileSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' }); // same as pressing X
  await Promise.race([exited, sleep(25000).then(() => { throw new Error('The app did not close'); })]);
  await sleep(1500);
  assert.equal(running('LiveGoblin.exe', path.basename(data)), '0');
  assert.equal(running('obs64.exe', path.basename(data)), '0');
  ok('Closing the window also closes the engine and the backend');
  assert.equal(listFiles(), before);
  ok('Nothing was written into the program folder');
  console.log('\nPACKAGED APP PASSED');
} catch (e) {
  failed = true;
  console.error('FAILED:', e.message);
  try { console.error(fs.readFileSync(path.join(data, 'backend.log'), 'utf8').slice(-2000)); } catch {}
} finally {
  sink?.kill();
  if (app.exitCode === null) try { execFileSync('taskkill', ['/T', '/F', '/PID', String(app.pid)], { stdio: 'ignore' }); } catch {}
  await sleep(500);
  // Remove the link to the engine first, so deleting the test folder can never reach the engine itself.
  for (const d of ['bin', 'core', 'data']) try { const l = path.join(data, 'runtime', 'obs', d); if (fs.lstatSync(l).isSymbolicLink()) fs.unlinkSync(l); } catch {}
  try { fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { console.error('Left behind:', data, e.message); }
}
process.exit(failed ? 1 : 0);
