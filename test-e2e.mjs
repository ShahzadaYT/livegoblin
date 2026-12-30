import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { parseTwitchLine, parseYouTubeInput } from './chat-bridges.mjs';
import { iniGet, iniSet, preparePortableObs } from './obs-config.mjs';

const PORT = 8788;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'livegoblin-e2e-')); // never your real settings
const CONFIG = path.join(DATA, 'config.local.json');
fs.writeFileSync(CONFIG, JSON.stringify({ obsPassword: 'readable-old-password' })); // as an old version could leave it

async function req(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

function runCmd(cmd, args) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (c) => { out += c.toString(); });
    p.stderr.on('data', (c) => { out += c.toString(); });
    p.on('close', (code) => resolve({ code, out }));
  });
}

async function main() {
  const srv = spawn('node', ['server.mjs'], {
    env: { ...process.env, PORT: String(PORT), LIVEGOBLIN_DATA_DIR: DATA, LIVEGOBLIN_NO_AUTO_OBS: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  // Wait for server listen
  for (let i = 0; i < 20; i++) {
    try {
      const r = await req('/api/health');
      if (r.json?.ffmpegAvailable) break; // encoder check finished
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }

  let passed = 0;
  const check = (name, fn) => fn().then(() => { passed += 1; console.log(`PASS: ${name}`); });

  try {
    await check('Health & Memory (<120 MB)', async () => {
      const r = await req('/api/health');
      assert.equal(r.status, 200);
      assert.equal(r.json.ok, true);
      assert.ok(r.json.memoryMb < 120, `Expected RAM < 120 MB, got ${r.json.memoryMb}`);
      assert.equal(r.json.ffmpegAvailable, true);
      assert.ok(typeof r.json.bestEncoder === 'string' && r.json.bestEncoder.length > 0);
      assert.ok(Array.isArray(r.json.availableEncoders) && r.json.availableEncoders.length >= 1);
    });

    await check('Auto-Optimizer Wizard (Hardware + Speed Test + Apply)', async () => {
      const r = await req('/api/wizard/auto-optimize');
      assert.equal(r.status, 200);
      assert.ok(r.json.hardware.cpuCores >= 2);
      assert.ok(r.json.hardware.ramGb >= 4);
      assert.ok(r.json.recommendation.resolution);
      const ap = await req('/api/wizard/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(r.json.recommendation)
      });
      assert.equal(ap.status, 200);
      assert.equal(ap.json.preferences.wizardCompleted, true);
    });

    await check('Engine A: Standalone Audio Devices & Validation', async () => {
      const det = await req('/api/devices/detect');
      assert.equal(det.status, 200);
      assert.ok(Array.isArray(det.json.monitors) && det.json.monitors.length >= 1);
      assert.ok(Array.isArray(det.json.videoDevices));
      assert.ok(Array.isArray(det.json.audioDevices));
      assert.ok(Array.isArray(det.json.windows));
      const st = await req('/api/standalone/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(st.status, 400);
    });

    await check('Engine A: Direct GPU ddagrab -> h264_nvenc 2s Hardware Encode', async () => {
      const res = await runCmd('ffmpeg', [
        '-y', '-filter_complex', 'ddagrab=framerate=60:draw_mouse=1', '-t', '2',
        '-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll', '-b:v', '6000k', '-f', 'null', '-'
      ]);
      assert.equal(res.code, 0, `FFmpeg exited ${res.code}: ${res.out.slice(-200)}`);
    });

    await check('Engine B: OBS Runtime Status, Plugins & Disconnected Guard', async () => {
      const rt = await req('/api/runtime/status');
      assert.equal(rt.status, 200);
      const pl = await req('/api/obs/plugins');
      assert.equal(pl.status, 200);
      const act = await req('/api/obs/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"action":"toggleStream"}' });
      assert.equal(act.status, 400);
    });

    await check('Security: CSRF Origin Guard, RTMP Validation & Key Masking', async () => {
      const badJson = await req('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad_json' });
      assert.equal(badJson.status, 400);
      const csrf = await req('/api/ai/trigger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: '{"force":true}'
      });
      assert.equal(csrf.status, 403);
      const badUrl = await req('/api/multistream/destinations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"platform":"custom","server":"http://bad.example","key":"abc"}'
      });
      assert.equal(badUrl.status, 400);
      const badKey = await req('/api/multistream/destinations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"platform":"twitch","server":"rtmp://live.twitch.tv/app","key":"bad|key"}'
      });
      assert.equal(badKey.status, 400);
      const rtmpTest = await req('/api/multistream/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targets: [
            { name: 'Twitch', server: 'rtmp://live.twitch.tv/app' },
            { name: 'YouTube', server: 'rtmp://a.rtmp.youtube.com/live2' }
          ]
        })
      });
      assert.equal(rtmpTest.status, 200);
      assert.equal(rtmpTest.json.results.length, 2);
      assert.equal(rtmpTest.json.allReachable, true);
      const added = await req('/api/multistream/destinations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"id":"e2e-dpapi-tmp","platform":"twitch","server":"rtmp://live.twitch.tv/app","key":"live_e2e_secret_9876"}'
      });
      assert.equal(added.status, 200);
      const savedDisk = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
      const savedEntry = (savedDisk.destinations || []).find((d) => d.id === 'e2e-dpapi-tmp');
      assert.ok(savedEntry && savedEntry.key.startsWith('dpapi:'), 'Expected DPAPI-encrypted key on disk');
      const del = await req('/api/multistream/destinations/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"id":"e2e-dpapi-tmp"}'
      });
      assert.equal(del.status, 200);
    });

    await check('UI, Overlays, Widgets & AI Crew', async () => {
      const home = await req('/');
      assert.equal(home.status, 200);
      assert.ok(home.text.includes('Standalone (GPU)'));
      assert.ok(home.text.includes('Auto-Optimize'));
      assert.ok(home.text.includes('stageOv16'));
      assert.ok(home.text.includes('stageOv9'));
      assert.ok(home.text.includes('Connect Live Chat'));
      assert.ok(home.text.includes('Install AI Mic Engine'));
      assert.ok(home.text.includes('sourcePickerModal'));
      assert.ok(!home.text.includes('Launch OBS Backend'));
      const cssRes = await req('/styles.css');
      const jsRes = await req('/app.js');
      assert.equal(cssRes.status, 200);
      assert.equal(jsRes.status, 200);
      assert.ok(jsRes.text.includes('showToast'));
      const badKick = await req('/api/chat/kick/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"channel":""}' });
      assert.equal(badKick.status, 400);
      const badYt = await req('/api/chat/youtube/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"videoId":""}' });
      assert.equal(badYt.status, 400);
      const setupSt = await req('/api/setup/status');
      assert.equal(setupSt.status, 200);
      assert.equal(setupSt.json.micDepsReady, true);
      const badTw = await req('/api/chat/twitch/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"channel":""}' });
      assert.equal(badTw.status, 400);
      const discTw = await req('/api/chat/twitch/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(discTw.status, 200);
      const wsInit = await new Promise((resolve, reject) => {
        const w = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
        w.once('message', (raw) => { w.close(); resolve(JSON.parse(raw.toString())); });
        w.once('error', reject);
      });
      assert.equal(wsInit.event, 'init');
      assert.ok(wsInit.payload.chatBridge);
      assert.ok(wsInit.payload.setup);
      const badSsn = await req('/api/ssn/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"url":"not-a-ws-url"}' });
      assert.equal(badSsn.status, 400);
      const clampAi = await req('/api/ai/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"cooldownSec":-10}' });
      assert.equal(clampAi.status, 200);
      assert.ok(clampAi.json.cooldownSec >= 5);
      const clampGoal = await req('/api/overlay/goal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"current":-5,"target":0}' });
      assert.equal(clampGoal.status, 200);
      assert.equal(clampGoal.json.current, 0);
      assert.ok(clampGoal.json.target >= 1);
      const badTheme = await req('/api/overlay/theme', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"accent":"javascript:alert(1)"}' });
      assert.equal(badTheme.status, 200);
      assert.match(badTheme.json.accent, /^#[0-9a-f]{6}$/i);
      const emptyPoll = await req('/api/overlay/poll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"enabled":true,"question":"","opt1":"","opt2":""}' });
      assert.equal(emptyPoll.status, 200);
      assert.ok(emptyPoll.json.question.length > 0 && emptyPoll.json.opt1.length > 0 && emptyPoll.json.opt2.length > 0);
      const ov16 = await req('/overlay?layout=16x9');
      const ov9 = await req('/overlay?layout=9x16');
      const ovAi = await req('/overlay/ai');
      assert.equal(ov16.status, 200);
      assert.equal(ov9.status, 200);
      assert.equal(ovAi.status, 200);
      assert.ok(ovAi.text.includes('Nova') && ovAi.text.includes('Rift'));
      const tw = await req('/api/overlay/test-widgets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(tw.status, 200);
      const sp = await req('/api/ai/speech', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"Testing live mic context"}' });
      assert.equal(sp.status, 200);
      const ai = await req('/api/ai/trigger', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"force":true}' });
      assert.equal(ai.status, 200);
    });

    await check('Static Integrity: DOM IDs, JS Handlers & Script Syntax', async () => {
      const pairs = [
        { html: 'public/index.html', js: 'public/app.js' },
        { html: 'public/overlay.html', js: null },
        { html: 'public/overlay-ai.html', js: null }
      ];
      for (const p of pairs) {
        const htmlSrc = fs.readFileSync(p.html, 'utf8');
        const jsSrc = p.js ? fs.readFileSync(p.js, 'utf8') : htmlSrc;
        const ids = new Set([...(htmlSrc + '\n' + jsSrc).matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));
        const getIds = [...jsSrc.matchAll(/getElementById\(["']([^"']+)["']\)/g)].map((m) => m[1]);
        assert.deepEqual(getIds.filter((id) => !ids.has(id)), [], `Missing DOM IDs in ${p.html}`);
        const fns = new Set([...jsSrc.matchAll(/(?:async\s+)?function\s+([a-zA-Z0-9_]+)\s*\(/g)].map((m) => m[1]));
        const handlers = [...htmlSrc.matchAll(/on(?:click|change|input|keydown)=["']([^"']+)["']/g)].map((m) => m[1]);
        const missing = [];
        for (const h of handlers) {
          for (const m of h.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g)) {
            if (!fns.has(m[1]) && !['if', 'confirm', 'alert', 'Number', 'String', 'Boolean', 'getElementById'].includes(m[1])) {
              missing.push(m[1]);
            }
          }
        }
        assert.deepEqual(missing, [], `Missing handler functions in ${p.html}`);
        if (p.js) {
          new vm.Script(jsSrc, { filename: p.js });
        } else {
          for (const m of htmlSrc.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
            new vm.Script(m[1], { filename: p.html });
          }
        }
      }
    });

    await check('Settings survive a damaged file, chat parsing and OBS settings writer', async () => {
      assert.ok(!fs.readFileSync(CONFIG, 'utf8').includes('readable-old-password'), 'old readable secrets get encrypted');
      const m = parseTwitchLine('@display-name=Zed;color= :zed!zed@zed.tmi.twitch.tv PRIVMSG #chan :hello : world');
      assert.equal(m.cmd, 'PRIVMSG'); assert.equal(m.tags['display-name'], 'Zed'); assert.equal(m.text, 'hello : world');
      assert.deepEqual(parseYouTubeInput('https://www.youtube.com/live/abcdefghijk?feature=share'), { videoId: 'abcdefghijk' });
      assert.deepEqual(parseYouTubeInput('@some.channel'), { handle: '@some.channel' });
      assert.equal(parseYouTubeInput('https://evil.example/watch?v=abcdefghijk'), null);

      const ini = path.join(DATA, 't.ini');
      fs.writeFileSync(ini, '\uFEFF[A]\nx=1\n\n[B]\nx=2\n');
      iniSet(ini, 'A', { x: 9, y: 3 }); iniSet(ini, 'B', { x: 5 }, { onlyMissing: true });
      assert.deepEqual([iniGet(ini, 'A', 'x'), iniGet(ini, 'A', 'y'), iniGet(ini, 'B', 'x')], ['9', '3', '2']);
      const cfg = path.join(DATA, 'obscfg');
      const a = preparePortableObs(cfg, { port: 4999, output: null, encoder: 'libx264' });
      assert.ok(a.password.length >= 16);
      assert.equal(preparePortableObs(cfg, { port: 4999, output: null, encoder: 'libx264' }).password, a.password);

      const damaged = fs.mkdtempSync(path.join(DATA, 'damaged-'));
      fs.writeFileSync(path.join(damaged, 'config.local.json'), '{"destinations": [');
      const p2 = spawn('node', ['server.mjs'], { env: { ...process.env, PORT: String(PORT + 1), LIVEGOBLIN_DATA_DIR: damaged, LIVEGOBLIN_NO_AUTO_OBS: '1' }, stdio: 'ignore' });
      try {
        let up = false;
        for (let i = 0; i < 40 && !up; i++) { up = await fetch(`http://127.0.0.1:${PORT + 1}/api/health`).then((r) => r.ok, () => false); await new Promise((r) => setTimeout(r, 200)); }
        assert.ok(up, 'starts with a damaged settings file');
        assert.ok(fs.readdirSync(damaged).some((f) => f.includes('.damaged-')), 'keeps a copy of the damaged file');
      } finally { p2.kill(); }
    });

    console.log(`\nALL ${passed} E2E CHECKS PASSED!`);
  } finally {
    srv.kill();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});
