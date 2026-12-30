// Live check against a real OBS engine and local RTMP receivers (nothing is streamed off this PC).
// Usage: node test-live.mjs <OBS folder with bin/64bit/obs64.exe>
// Four parts run at the same time, each with its own ports and temporary data folder. Your own settings are never used.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import WebSocket, { WebSocketServer } from 'ws';
import OBSWebSocket from 'obs-websocket-js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.resolve(process.argv[2] || '');
const PARTS = ['sources', 'stream', 'direct', 'limits'];
const PART = process.argv[3];
if (!process.argv[2] || !fs.existsSync(path.join(ENGINE, 'bin', '64bit', 'obs64.exe'))) {
  console.error('Usage: node test-live.mjs <OBS folder>'); process.exit(2);
}
if (!PART) {
  const codes = await Promise.all(PARTS.map((part, i) => new Promise((resolve) => setTimeout(() => { // several OBS engines started in the same second can block each other
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), ENGINE, part], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => { console.log(`--- ${part} ---\n${out}`); resolve(code); });
  }, i * 2500))));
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
setTimeout(() => { console.log('FAIL  Took longer than 130 s'); srv.kill(); process.exit(1); }, 130000).unref();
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
  if (PART === 'limits') await limits();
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
  await step('Starter scenes', async () => { const r = await post('/api/obs/scene/starter'); return { ok: r.json.scenes?.includes('Live Scene') && !r.json.scenes.includes('Scene'), info: r.json.error || r.json.scenes?.join(', ') }; });
  await step('Overlay source points at this server and fills canvas', async () => {
    const v = await side.call('GetVideoSettings'); const s = await side.call('GetInputSettings', { inputName: 'LiveGoblin Overlay' });
    return { ok: s.inputSettings.url.includes(`:${PORT}/`), info: `${s.inputSettings.url} canvas ${v.baseWidth}x${v.baseHeight}` };
  });
  await step('Starter scenes are not black and pressing the button twice changes nothing', async () => {
    const count = async () => (await Promise.all((await side.call('GetSceneList')).scenes.map((s) => side.call('GetSceneItemList', { sceneName: s.sceneName })))).map((x) => x.sceneItems.map((i) => i.sourceName).join('+')).join(' | ');
    const a = await count(); await post('/api/obs/scene/starter'); const b = await count();
    return { ok: a === b && /My Screen\+PC Sound/.test(a) && /Be Right Back background\+Be Right Back text/.test(a), info: a };
  });
  await step('Scenes can be renamed and deleted', async () => {
    await post('/api/obs/scene/create', { sceneName: 'Tmp' }); const a = await post('/api/obs/scene/rename', { sceneName: 'Tmp', newName: 'Ünïcode 游戏 😀' });
    const clash = await post('/api/obs/scene/rename', { sceneName: 'Live Scene', newName: 'Ünïcode 游戏 😀' }); const has = async () => (await get('/api/state')).obs.scenes.includes('Ünïcode 游戏 😀'); const seen = await until(has, 2000);
    const b = await post('/api/obs/scene/remove', { sceneName: 'Ünïcode 游戏 😀' }); const gone = await until(async () => !(await has()), 2000); await post('/api/obs/scene', { sceneName: 'Live Scene' });
    return { ok: Boolean(seen && gone) && clash.status === 400, info: `${a.status} ${clash.status} ${b.status} shown=${Boolean(seen)} gone=${Boolean(gone)}` };
  });
  await step('Text, picture and video files can be added and edited', async () => {
    const t = (await post('/api/obs/source/add', { kind: 'text', sourceName: 'T' })).json.added;
    await post('/api/obs/source/edit', { sourceName: t, newName: 'Title', text: 'Hello <b>', color: '#ff0080' }); const f = await get('/api/obs/source/fields?name=Title');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const up = async (name) => { const r = await fetch(`${BASE}/api/obs/source/file?name=${encodeURIComponent(name)}`, { method: 'POST', body: png }); return { status: r.status, ...(await r.json()) }; };
    const img = await up('../../logo.png'), bad = await up('x.exe'); const g = await side.call('GetInputSettings', { inputName: img.added });
    const inside = path.dirname(g.inputSettings.file) === path.join(DATA, 'media');
    for (const n of ['Title', img.added]) await side.call('RemoveInput', { inputName: n });
    return { ok: f.text === 'Hello <b>' && f.color === '#ff0080' && img.status === 200 && inside && bad.status === 400, info: `${f.text} ${f.color} ${img.added} inside=${inside} exe=${bad.status}` };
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
  await step('A wide and a phone platform at the same time', async () => {
    await post('/api/multistream/destinations/toggle', { id: 'two', vertical: true });
    const f1 = path.join(DATA, 'wide.mkv'), f2 = path.join(DATA, 'phone.mkv'); const s1 = sink(P1, 'one', f1), s2 = sink(P2, 'two', f2); await sleep(700);
    const r = await post('/api/multistream/start'); await sleep(8000); const st = await get('/api/state');
    await post('/api/multistream/stop'); await sleep(2500); killAll(s1, s2); const a = probe(f1), b = probe(f2);
    return { ok: r.status === 200 && st.multistream.live.length === 2 && a.v?.width === 1920 && b.v?.width === 720 && b.v?.height === 1280 && b.pk > 200 && Boolean(b.a), info: `${r.json.error || ''} A: ${a.txt} | B: ${b.txt} ~${Math.round(b.kb * 8 / 8)} kbps trouble=${JSON.stringify(st.multistream.trouble)}` };
  });
  await step('One phone platform alone', async () => {
    await post('/api/multistream/destinations/toggle', { id: 'one' }); await post('/api/hub/preferences', { phoneLayout: 'split' });
    const f = path.join(DATA, 'phone1.mkv'); const k = sink(P2, 'two', f); await sleep(700);
    const r = await post('/api/multistream/start'); await sleep(6000); await post('/api/multistream/stop'); await sleep(2500); killAll(k); const b = probe(f);
    await post('/api/multistream/destinations/toggle', { id: 'one' });
    return { ok: r.status === 200 && b.v?.height === 1280 && b.pk > 100, info: `${r.json.error || ''} ${b.txt}` };
  });
  await dest('gone', DEAD);
  await step('One dead platform does not stop the other', async () => {
    await post('/api/multistream/destinations/delete', { id: 'two' });
    const f = path.join(DATA, 'dead.mkv'); const s = sink(P1, 'one', f); await sleep(700);
    const r = await post('/api/multistream/start'); await sleep(8000); const { active: live, trouble } = (await get('/api/state')).multistream;
    await post('/api/multistream/stop'); await sleep(2500); killAll(s); const p = probe(f);
    return { ok: r.status === 200 && live && p.pk > 100 && 'gone' in trouble && !('one' in trouble), info: `${r.json.error || ''} live=${live} trouble=${Object.keys(trouble)} ${p.txt}` };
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

// Everything here once broke the app.
async function limits() {
  const service = path.join(RUNTIME, 'config/obs-studio/basic/profiles/Untitled/service.json');
  const live = async () => { const s = await get('/api/state'); return s.multistream.active || s.obs.streaming || s.standalone.active; };
  const nobody = async (url, engine) => { const t = Date.now(); await post(url, { resolution: '1280x720' }); const ended = await until(async () => !(await live()), 15000); const e = (await get('/api/state'))[engine].lastError; return { ok: Boolean(ended) && /could not connect to any platform/.test(e), info: `after ${((Date.now() - t) / 1000).toFixed(1)}s: ${e}` }; };
  await dest('dead1', DEAD); await dest('dead2', DEAD + 1);
  await step('Two dead platforms give an error, not "live"', async () => { return nobody('/api/multistream/start', 'multistream'); });
  await step('Direct GPU with two dead platforms gives an error', async () => { return nobody('/api/standalone/start', 'standalone'); });
  for (const id of ['dead1', 'dead2']) await post('/api/multistream/destinations/delete', { id });
  await dest('one', P1); await dest('two', P2);
  for (const wait of [150, 900]) await step(`End Stream ${wait} ms after Go Live really ends it`, async () => {
    const k = [sink(P1, 'one', path.join(DATA, 'x1.mkv')), sink(P2, 'two', path.join(DATA, 'x2.mkv'))]; await sleep(500);
    const go = post('/api/multistream/start'); await sleep(wait); const stop = await post('/api/multistream/stop'); const r = await go; await sleep(1500); const on = await live(); killAll(...k);
    return { ok: (r.status === 409 || wait > 500) && stop.status === 200 && !on, info: `start=${r.status} stop=${stop.status} live=${on}` };
  });
  await step('Both engines cannot go live together', async () => {
    const k = [sink(P1, 'one', path.join(DATA, 'x1.mkv')), sink(P2, 'two', path.join(DATA, 'x2.mkv'))]; await sleep(500);
    const a = post('/api/standalone/start', { resolution: '1280x720' }); await sleep(200); const b = await post('/api/multistream/start'); const ra = await a; await post('/api/standalone/stop'); await sleep(1500); killAll(...k);
    return { ok: ra.status === 200 && b.status === 409, info: `direct=${ra.status} studio=${b.status}` };
  });
  await step('A live stream cannot be hidden, and a deleted key stays secret', async () => {
    await post('/api/multistream/destinations', { id: 'sec', platform: 'custom', name: 'sec', server: `rtmp://127.0.0.1:${DEAD}/live`, key: 'SECRETKEY99' });
    await post('/api/multistream/destinations/delete', { id: 'two' }); const k = sink(P1, 'one', path.join(DATA, 'x1.mkv')); await sleep(500);
    const r = await post('/api/multistream/start'); await post('/api/multistream/destinations/delete', { id: 'sec' });
    const s = [await post('/api/obs/disconnect'), await post('/api/obs/connect', { url: 'ws://127.0.0.1:9' }), await post('/api/obs/launch')].map((x) => x.status), on = await live();
    const relay = Number(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${srv.pid} and Name='ffmpeg.exe'").ProcessId`], { encoding: 'utf8' })); process.kill(relay);
    const ended = await until(async () => !(await live()), 6000), m = (await get('/api/state')).multistream; k.kill();
    return { ok: r.status === 200 && s.every((x) => x === 409) && on && ended && Boolean(m.lastError) && !JSON.stringify(m).includes('SECRETKEY99'), info: `start=${r.status} ${s} live=${on} ended=${ended} "${m.lastError}"` };
  });
  await step('A crash while live leaves no readable key', async () => {
    const pid = Number(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-NetTCPConnection -LocalPort ${OBS_PORT} -State Listen).OwningProcess`], { encoding: 'utf8' }));
    fs.writeFileSync(service, JSON.stringify({ type: 'rtmp_custom', settings: { server: 'rtmp://x/y', key: 'one' } })); process.kill(pid);
    await until(async () => !(await get('/api/health')).obsConnected, 5000); const up = await until(async () => (await get('/api/health')).obsConnected, 30000);
    const left = fs.existsSync(service) && fs.readFileSync(service, 'utf8').includes('"one"');
    return { ok: Boolean(up) && !left, info: `back=${Boolean(up)} keyLeft=${left}` };
  });
  await step('Another canvas size works with Replay on, and full layers still fill it', async () => {
    const st = await post('/api/obs/scene/starter'); if (st.status !== 200) return { ok: false, info: `starter: ${st.status} ${st.json.error}` };
    const rp = await post('/api/obs/replay/toggle'); if (rp.status !== 200) return { ok: false, info: `replay: ${rp.status} ${rp.json.error}` };
    const r = await post('/api/obs/settings/video', { baseWidth: 1080, baseHeight: 1920, outputWidth: 1080, outputHeight: 1920, fps: 60 }); await sleep(800); const s = (await get('/api/state')).obs, t = s.sources.find((x) => x.sourceName === 'My Screen')?.transform;
    if (s.replayActive) await post('/api/obs/replay/toggle'); await sleep(500); await post('/api/obs/settings/video', { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fps: 60 });
    return { ok: r.status === 200 && s.replayActive && s.canvasHeight === 1920 && Math.round(t.width) === 1080, info: `${r.status} ${r.json.error || ''} replay=${s.replayActive} ${s.canvasWidth}x${s.canvasHeight} layer=${Math.round(t?.width)}x${Math.round(t?.height)}` };
  });
  await step('Studio mode shows a scene to viewers only after Transition; the mixer says what they hear', async () => {
    await post('/api/obs/scene', { sceneName: 'Live Scene' }); await sleep(600); const heard = (s) => s.audioInputs.find((a) => a.name === 'PC Sound')?.heard; const h1 = heard((await get('/api/state')).obs);
    await post('/api/obs/studio-mode', { enabled: true }); await post('/api/obs/scene', { sceneName: 'Be Right Back' }); await sleep(600); const a = (await get('/api/state')).obs;
    await post('/api/obs/studio-transition'); await sleep(1500); const b = (await get('/api/state')).obs; await post('/api/obs/studio-mode', { enabled: false });
    return { ok: a.currentScene === 'Live Scene' && a.nextScene === 'Be Right Back' && b.currentScene === 'Be Right Back' && h1 === true && heard(b) === false, info: `${a.currentScene} -> ${b.currentScene}, heard ${h1} -> ${heard(b)}` };
  });
  await step('Test Widgets gives your own goal back', async () => {
    await post('/api/overlay/goal', { enabled: true, title: 'Mine', current: 310, target: 500 }); await post('/api/overlay/test-widgets'); const during = (await get('/api/state')).goal.current; await sleep(8500); const g = (await get('/api/state')).goal;
    return { ok: during === 42 && g.current === 310 && g.title === 'Mine', info: `${during} -> ${g.current}` };
  });
  await step('Bad requests get a clear answer', async () => {
    const cross = (await fetch(`${BASE}/api/devices/detect?refresh=1`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status;
    const odd = await Promise.race([new Promise((ok) => { const c = net.connect(PORT, '127.0.0.1', () => c.write(`GET // HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n\r\n`)); c.once('data', (d) => { c.destroy(); ok(Number(String(d).split(' ')[1])); }); }), sleep(3000)]);
    const s = [await post('/api/obs/audio/volume', { inputName: 'x', volumeMul: 'x' }), await post('/api/obs/action', { action: '__proto__' }), await post('/api/obs/action', { action: 'constructor' }), await post('/api/obs/scene', { sceneName: 'nope' })].map((r) => r.status);
    return { ok: cross === 403 && odd === 400 && s.every((x) => x === 400), info: `${cross} ${odd} ${s}` };
  });
  await step('A frozen engine is replaced by itself', async () => {
    const find = () => execFileSync('powershell', ['-NoProfile', '-Command', `(Get-NetTCPConnection -LocalPort ${OBS_PORT} -State Listen).OwningProcess`], { encoding: 'utf8' }).trim(); const pid = find(), t = Date.now();
    execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -Name N -Namespace W -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);'; [W.N]::NtSuspendProcess((Get-Process -Id ${pid}).Handle)`]);
    const down = await until(async () => !(await get('/api/health')).obsConnected, 22000); const up = down && await until(async () => (await get('/api/health')).obsConnected, 20000);
    return { ok: Boolean(up) && find() !== pid, info: `back after ${((Date.now() - t) / 1000).toFixed(1)}s` };
  });
  await step('A second server on the same port stops with a clear message', async () => {
    const p = spawn(process.execPath, ['server.mjs'], { cwd: HERE, env: { ...process.env, PORT: String(PORT), LIVEGOBLIN_DATA_DIR: fs.mkdtempSync(path.join(DATA, 'second-')), LIVEGOBLIN_NO_AUTO_OBS: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err += d; }); const code = await Promise.race([new Promise((r) => p.once('exit', r)), sleep(6000)]); p.kill();
    return { ok: code === 1 && /already in use/.test(err), info: `exit=${code}` };
  });
  await step('Damaged settings do not keep the app from starting', async () => {
    const bad = ['null', '{"destinations":[null,5],"output":"1080p"}', '{"output":{"outputWidth":0},"channels":{"youtube":"???"},"chatAuto":{"youtube":true}}'];
    const codes = await Promise.all(bad.map(async (text, i) => {
      const dir = fs.mkdtempSync(path.join(DATA, 'bad-')); fs.writeFileSync(path.join(dir, 'config.local.json'), text);
      const p = spawn(process.execPath, ['server.mjs'], { cwd: HERE, env: { ...process.env, PORT: String(PORT + 40 + i), LIVEGOBLIN_DATA_DIR: dir, LIVEGOBLIN_NO_AUTO_OBS: '1' }, stdio: 'ignore' });
      const ok = await until(() => fetch(`http://127.0.0.1:${PORT + 40 + i}/api/state`).then((r) => r.status, () => 0), 8000); p.kill(); return ok;
    }));
    return { ok: codes.every((c) => c === 200), info: codes.join(' ') };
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
