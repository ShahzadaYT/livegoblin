// Live check against a real OBS engine and local RTMP receivers (nothing is streamed off this PC).
// Usage: node test-live.mjs <OBS folder with bin/64bit/obs64.exe>
// Three parts run at the same time, each with its own ports and temporary data folder. Your own settings are never used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import WebSocket, { WebSocketServer } from 'ws';
import OBSWebSocket from 'obs-websocket-js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.resolve(process.argv[2] || '');
const PARTS = ['sources', 'stream', 'direct'];
const PART = process.argv[3];
if (!process.argv[2] || !fs.existsSync(path.join(ENGINE, 'bin', '64bit', 'obs64.exe'))) {
  console.error('Usage: node test-live.mjs <OBS folder>'); process.exit(2);
}
if (!PART) {
  const codes = await Promise.all(PARTS.map((part) => new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), ENGINE, part], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => { console.log(`--- ${part} ---\n${out}`); resolve(code); });
  })));
  console.log(codes.every((c) => c === 0) ? 'ALL LIVE PARTS PASSED' : 'SOME LIVE CHECKS FAILED');
  process.exit(codes.every((c) => c === 0) ? 0 : 1);
}
const N = PARTS.indexOf(PART);
if (N < 0) { console.error(`Unknown part ${PART}`); process.exit(2); }
const PORT = 8791 + N, OBS_PORT = 4471 + N, P1 = 1941 + N * 10, P2 = P1 + 1, DEAD = P1 + 2, BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), `livegoblin-test-${PART}-`));
const RUNTIME = path.join(DATA, 'runtime', 'obs');
const REC = path.join(DATA, 'rec'); fs.mkdirSync(REC, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log('FAIL  Took longer than 100 s'); srv.kill(); process.exit(1); }, 100000).unref();
const results = [];
const rec = (name, ok, info = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  [${info}]` : ''}`); };
const step = async (name, fn) => { try { const r = await fn(); rec(name, r.ok, r.info); } catch (e) { rec(name, false, `threw: ${e.message}`); } };
const post = async (p, b, h = {}) => { const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(b ?? {}) }); return { status: r.status, json: await r.json().catch(() => null) }; };
const get = async (p) => (await fetch(BASE + p)).json();
const until = async (fn, ms) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(250); } return null; };
const sink = (port, key, file) => { const p = spawn('ffmpeg', ['-y', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/${key}`, '-c', 'copy', '-f', 'matroska', file], { stdio: 'ignore' }); return p; };
const probe = (file) => { try { const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,codec_name,width,height,nb_read_packets,avg_frame_rate:format=duration', '-of', 'json', file], { encoding: 'utf8' })); const v = j.streams.find((s) => s.codec_type === 'video'); const a = j.streams.find((s) => s.codec_type === 'audio'); return { v, a, pk: Number(v?.nb_read_packets || 0), kb: Math.round(fs.statSync(file).size / 1024), txt: `${v?.codec_name} ${v?.width}x${v?.height} pk=${v?.nb_read_packets} audio=${a?.codec_name || 'none'}` }; } catch (e) { return { pk: 0, txt: `unreadable: ${String(e.message).slice(0, 80)}` }; } };

const dest = (id, port) => post('/api/multistream/destinations', { id, platform: 'custom', name: id, server: `rtmp://127.0.0.1:${port}/live`, key: id });
const portOpen = () => fetch(`http://127.0.0.1:${OBS_PORT}`).then(() => true, (e) => e.cause?.code !== 'ECONNREFUSED');
const killAll = (...p) => p.forEach((x) => x.kill());

const srv = spawn(process.execPath, ['server.mjs'], {
  cwd: HERE,
  env: { ...process.env, PORT: String(PORT), LIVEGOBLIN_DATA_DIR: DATA, LIVEGOBLIN_OBS_PORT: String(OBS_PORT), LIVEGOBLIN_BUNDLED_OBS: ENGINE, LIVEGOBLIN_NO_AUTO_OBS: PART === 'direct' ? '1' : '' },
  stdio: ['ignore', 'pipe', 'pipe']
});
srv.stderr.on('data', (d) => console.log('  [srv err]', d.toString().trim().slice(0, 300)));
const side = new OBSWebSocket();
try {
  await until(() => fetch(BASE + '/api/health').then(() => true, () => false), 10000);
  if (PART !== 'direct') {
    const t0 = Date.now();
    const up = await until(async () => (await get('/api/health')).obsConnected, 45000);
    rec('OBS engine boots and connects', Boolean(up), `${((Date.now() - t0) / 1000).toFixed(1)}s`);
    const wsCfg = JSON.parse(fs.readFileSync(path.join(RUNTIME, 'config/obs-studio/plugin_config/obs-websocket/config.json'), 'utf8'));
    await side.connect(`ws://127.0.0.1:${OBS_PORT}`, wsCfg.server_password);
    await side.call('SetRecordDirectory', { recordDirectory: REC });
  }
  if (PART === 'sources') await sources();
  if (PART === 'stream') await stream();
  if (PART === 'direct') await direct();
} catch (e) { rec('Part finished', false, e.stack); } finally {
  await Promise.race([side.disconnect().catch(() => {}), sleep(1500)]);
  await Promise.race([post('/api/shutdown').catch(() => {}), sleep(16000)]);
  srv.kill();
  await sleep(800);
  try {
    for (const d of ['bin', 'core', 'data']) { try { fs.unlinkSync(path.join(RUNTIME, d)); } catch {} } // links first, so the engine folder itself is never touched
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch (e) { console.log(`  temp folder left: ${e.message}`); }
}
console.log(`${results.filter(Boolean).length}/${results.length} live checks passed`);
process.exit(results.length && results.every(Boolean) ? 0 : 1);

async function sources() {
  await step('OBS control port needs a password', async () => {
    const o = new OBSWebSocket();
    try { await Promise.race([o.connect(`ws://127.0.0.1:${OBS_PORT}`), sleep(4000).then(() => { throw new Error('refused'); })]); await o.disconnect(); return { ok: false, info: 'any program or web page can control OBS and read the stream key' }; } catch (e) { return { ok: true, info: e.message.slice(0, 60) }; }
  });
  await step('Starter scenes', async () => { const r = await post('/api/obs/scene/starter'); return { ok: r.json.scenes?.includes('Live Scene'), info: r.json.scenes?.join(', ') }; });
  await step('Overlay source points at this server and fills canvas', async () => {
    const v = await side.call('GetVideoSettings'); const s = await side.call('GetInputSettings', { inputName: 'LiveGoblin Overlay' });
    return { ok: s.inputSettings.url.includes(`:${PORT}/`), info: `${s.inputSettings.url} canvas ${v.baseWidth}x${v.baseHeight}` };
  });
  const dev = await get('/api/devices/detect');
  const picks = [
    ['webcam', 'video_device_id', dev.videoDevices?.[0], (v) => ({ kind: 'webcam', sourceName: 'pCam', settings: { video_device_id: v }, deviceHint: v })],
    ['display', 'monitor_id', dev.monitors?.at(-1) && dev.monitors.at(-1).name, (v) => ({ kind: 'display', sourceName: 'pMon', settings: { monitor: dev.monitors.length - 1 }, deviceHint: v })],
    ['window', 'window', dev.windows?.[0]?.title, (v) => ({ kind: 'window', sourceName: 'pWin', settings: {}, deviceHint: v })],
    ['mic', 'device_id', dev.audioDevices?.[0], (v) => ({ kind: 'mic', sourceName: 'pMic', settings: {}, deviceHint: v })]
  ];
  for (const [kind, prop, value, mk] of picks) {
    if (!value) { console.log(`SKIP  Picked ${kind} (none on this PC)`); continue; }
    await step(`Picked ${kind} is the device OBS really uses`, async () => {
      const r = await post('/api/obs/source/add', mk(value)); if (r.status !== 200) return { ok: false, info: r.json.error };
      const name = mk(value).sourceName; const { inputSettings } = await side.call('GetInputSettings', { inputName: name });
      const { propertyItems } = await side.call('GetInputPropertiesListPropertyItems', { inputName: name, propertyName: prop });
      const cur = propertyItems.find((i) => i.itemValue === inputSettings[prop]);
      return { ok: Boolean(cur) && cur.itemValue !== 'default', info: `selected: ${cur?.itemName ?? 'nothing'}`.slice(0, 80) };
    });
  }
  await step('A camera starts small, a monitor fills the canvas, the overlay stays on top', async () => {
    const list = (await get('/api/state')).obs.sources; const cam = list.find((s) => s.sourceName === 'pCam'); const mon = list.find((s) => s.sourceName === 'pMon');
    return { ok: (!cam || cam.transform.width <= 481) && mon.transform.width <= 1921 && list[0].sourceName === 'LiveGoblin Overlay', info: `cam ${Math.round(cam?.transform.width)} mon ${Math.round(mon.transform.width)}x${Math.round(mon.transform.height)} top ${list[0].sourceName}` };
  });
  await step('Dragging a fitted source keeps its size', async () => {
    const pick = async () => (await get('/api/state')).obs.sources.find((s) => s.sourceName === 'pMon');
    const a = await pick(); await post('/api/obs/source/transform', { sceneItemId: a.sceneItemId, positionX: 100, positionY: 50 }); const b = await pick();
    return { ok: Math.abs(b.transform.positionX - 100) < 1 && Math.abs(b.transform.positionY - 50) < 1 && Math.abs(a.transform.width - b.transform.width) < 1, info: `${b.transform.positionX},${b.transform.positionY} width ${Math.round(a.transform.width)} -> ${Math.round(b.transform.width)}` };
  });
  await step('Fit fills a 1440p canvas', async () => {
    await post('/api/obs/settings/video', { baseWidth: 2560, baseHeight: 1440, outputWidth: 1280, outputHeight: 720, fps: 30 });
    const pick = async () => (await get('/api/state')).obs.sources.find((s) => s.sourceName === 'LiveGoblin Overlay');
    await post('/api/obs/source/transform', { sceneItemId: (await pick()).sceneItemId, fitToScreen: true }); const { transform: t } = await pick();
    return { ok: Math.round(t.width) === 2560 && Math.round(t.height) === 1440, info: `${Math.round(t.width)}x${Math.round(t.height)}` };
  });
  await step('Audio filters', async () => { const n = (await get('/api/state')).obs.audioInputs[0]?.name; const r = await post('/api/obs/audio/filter', { inputName: n, preset: 'rnnoise' }); return { ok: r.status === 200, info: `${n} ${r.json.error || ''}` }; });
  await step('Preview image', async () => { const t = Date.now(); const r = await get('/api/obs/preview'); return { ok: Boolean(r.imageData), info: `${Date.now() - t} ms, ${Math.round((r.imageData || '').length / 1024)} KB` }; });

  await step('Replay buffer starts and saves a clip', async () => {
    const a = await post('/api/obs/replay/toggle'); if (a.status !== 200) return { ok: false, info: a.json.error };
    await until(async () => (await side.call('GetReplayBufferStatus')).outputActive, 5000); await sleep(3000);
    const b = await post('/api/obs/replay/save'); await sleep(2500); await post('/api/obs/replay/toggle'); await sleep(1000);
    const f = fs.readdirSync(REC).filter((x) => /replay/i.test(x)); return { ok: b.status === 200 && f.length > 0, info: f[0] || b.json.error || 'no file' };
  });

  await dest('one', P1);
  await step('Wizard bitrate and encoder reach OBS', async () => {
    await post('/api/wizard/apply', { resolution: '1280x720', fps: 30, bitrateKbps: 3300, encoder: 'h264_nvenc', engineMode: 'obs' });
    const g = async (n) => (await side.call('GetProfileParameter', { parameterCategory: 'SimpleOutput', parameterName: n })).parameterValue;
    const [br, enc] = [await g('VBitrate'), await g('StreamEncoder')]; return { ok: br === '3300' && enc === 'nvenc', info: `bitrate=${br} encoder=${enc}` };
  });
  await step('A crashed engine comes back by itself', async () => {
    const pid = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-NetTCPConnection -LocalPort ${OBS_PORT} -State Listen).OwningProcess | Select-Object -First 1`], { encoding: 'utf8' }).trim();
    await side.disconnect(); process.kill(Number(pid));
    const down = await until(async () => !(await get('/api/health')).obsConnected, 5000); const t = Date.now();
    const back = await until(async () => (await get('/api/health')).obsConnected, 25000);
    return { ok: Boolean(down && back), info: `back after ${((Date.now() - t) / 1000).toFixed(1)}s` };
  });
}

async function stream() {
  await dest('one', P1);
  await step('OBS -> one platform (local receiver)', async () => {
    const f = path.join(DATA, 'obs1.mkv'); const s = sink(P1, 'one', f); await sleep(700);
    const r = await post('/api/multistream/start'); await sleep(7000); const live = (await get('/api/state')).obs.streaming;
    await post('/api/multistream/stop'); await sleep(2500); s.kill(); const p = probe(f);
    return { ok: r.status === 200 && live && p.pk > 60 && Boolean(p.a), info: `${p.txt} ~${Math.round(p.kb * 8 / 7)} kbps shownLive=${live}` };
  });
  await step('Platform key is not left behind in OBS', async () => { const { streamServiceSettings: v } = await side.call('GetStreamServiceSettings'); return { ok: !['one', 'two', 'hub'].includes(v.key), info: v.key ? 'a key is set' : 'empty' }; });
  await dest('two', P2);
  await step('OBS -> two platforms at once (tee)', async () => {
    const f1 = path.join(DATA, 'tee1.mkv'), f2 = path.join(DATA, 'tee2.mkv'); const s1 = sink(P1, 'one', f1), s2 = sink(P2, 'two', f2); await sleep(700);
    const r = await post('/api/multistream/start'); await sleep(8000); const st = await get('/api/state');
    await post('/api/multistream/stop'); await sleep(2500); s1.kill(); s2.kill(); const a = probe(f1), b = probe(f2);
    return { ok: r.status === 200 && a.pk > 60 && b.pk > 60, info: `${r.json.error || ''} A: ${a.txt} | B: ${b.txt} err=${st.multistream.lastError}` };
  });
  await step('Platform key is not left behind after multistream', async () => { const { streamServiceSettings: v } = await side.call('GetStreamServiceSettings'); return { ok: !['one', 'two', 'hub'].includes(v.key), info: v.key ? 'a key is set' : 'empty' }; });
  await dest('gone', DEAD);
  await step('One dead platform does not stop the other', async () => {
    await post('/api/multistream/destinations/delete', { id: 'two' });
    const f = path.join(DATA, 'dead.mkv'); const s = sink(P1, 'one', f); await sleep(700);
    const r = await post('/api/multistream/start'); await sleep(8000); const live = (await get('/api/state')).multistream.active;
    await post('/api/multistream/stop'); await sleep(2500); killAll(s); const p = probe(f);
    return { ok: r.status === 200 && live && p.pk > 100, info: `${r.json.error || ''} live=${live} ${p.txt}` };
  });
  await step('Unreachable platform gives a clear error, not a fake "live"', async () => {
    await post('/api/multistream/destinations/delete', { id: 'one' });
    const r = await post('/api/multistream/start'); const st = await get('/api/state'); await post('/api/multistream/destinations/delete', { id: 'gone' });
    return { ok: r.status >= 400 && !st.multistream.active, info: `${r.status} ${r.json.error}` };
  });
  await step('Closing while recording keeps the recording', async () => {
    await post('/api/obs/action', { action: 'toggleRecord' }); await sleep(4000);
    const shown = (await get('/api/state')).obs.recording;
    await Promise.race([post('/api/shutdown').catch(() => {}), sleep(16000)]); await sleep(1000);
    const f = fs.readdirSync(REC).filter((x) => !/replay/i.test(x)).map((x) => path.join(REC, x)).at(-1); const p = f ? probe(f) : { pk: 0, txt: 'no file' };
    const left = await portOpen();
    return { ok: shown && p.pk > 30 && !left, info: `shownRecording=${shown} ${p.txt} obsLeftRunning=${left}` };
  });
}

async function direct() {
  await step('State socket refuses other websites', () => new Promise((res) => {
    const w = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { origin: 'https://evil.example' });
    w.on('message', () => { w.close(); res({ ok: false, info: 'evil.example received full app state' }); });
    w.on('error', (e) => res({ ok: true, info: e.message }));
  }));
  await step('Hostile platform name cannot inject HTML', async () => {
    const r = await post('/api/chat', { platform: 'x"><img src=x onerror=alert(1)>', user: 'a', text: 'hi' });
    return { ok: !/[<>"]/.test(r.json.message.platform), info: r.json.message.platform };
  });
  await step('null JSON body gives 400 not 500', async () => { const r = await post('/api/chat', null); const r2 = await fetch(BASE + '/api/chat', { method: 'POST', body: 'null' }); return { ok: r2.status === 400, info: String(r2.status) }; });

  await step('A foreign host name is refused', async () => {
    const http = await import('node:http');
    const code = await new Promise((r) => http.get({ host: '127.0.0.1', port: PORT, path: '/api/state', headers: { Host: 'evil.example' } }, (x) => { x.resume(); r(x.statusCode); }));
    return { ok: code === 403, info: String(code) };
  });
  await dest('one', P1);
  await dest('two', P2);
  await step('Direct GPU engine -> two platforms', async () => {
    const f1 = path.join(DATA, 'gpu1.mkv'), f2 = path.join(DATA, 'gpu2.mkv'); const s1 = sink(P1, 'one', f1), s2 = sink(P2, 'two', f2); await sleep(700);
    const r = await post('/api/standalone/start', { resolution: '1280x720', fps: 30 }); await sleep(8000); const st = (await get('/api/state')).standalone;
    await post('/api/standalone/stop'); await sleep(1500); s1.kill(); s2.kill(); const a = probe(f1), b = probe(f2);
    return { ok: r.status === 200 && st.active && a.pk > 60 && b.pk > 60, info: `active=${st.active} A: ${a.txt} | B: ${b.txt} err=${String(st.lastError).slice(0, 160)}` };
  });

  await step('Social Stream follow is a follow, not a donation', async () => {
    const w = new WebSocketServer({ port: 8799, host: '127.0.0.1' });
    w.on('connection', (c) => setTimeout(() => c.send(JSON.stringify({ type: 'twitch', event: 'follow', chatname: 'Zed' })), 200));
    await post('/api/ssn/connect', { url: 'ws://127.0.0.1:8799' }); await sleep(900);
    const a = (await get('/api/state')).alerts.at(-1); await post('/api/ssn/disconnect'); w.close(); for (const c of w.clients) c.terminate();
    return { ok: a?.type === 'follow' && a.platform === 'twitch', info: `${a?.type} on ${a?.platform}` };
  });
  await step('YouTube "Connected" is honest for a video that is not live', async () => { const r = await post('/api/chat/youtube/connect', { videoId: 'aaaaaaaaaaa' }); await sleep(1500); const s = (await get('/api/state')).chatBridge; await post('/api/chat/youtube/disconnect'); return { ok: !s.youtubeConnected, info: `connected=${s.youtubeConnected} ${s.youtubeError || r.json.error || ''}` }; });
  await step('Twitch connect keeps the other chat bridges', async () => { await post('/api/chat/twitch/connect', { channel: 'twitch' }); await sleep(1500); const s = (await get('/api/state')).chatBridge; await post('/api/chat/twitch/disconnect'); return { ok: 'youtubeVideoId' in s && 'kickChannel' in s && s.twitchConnected, info: Object.keys(s).join(',') }; });

}
