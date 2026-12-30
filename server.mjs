import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import WebSocket, { WebSocketServer } from 'ws';
import OBSWebSocket from 'obs-websocket-js';
import { createChatBridges, parseYouTubeInput } from './chat-bridges.mjs';
import { PHONE_LAYOUTS, phoneFilter, phoneParts } from './phone.mjs';
import { linkBundledObs, OBS_ENCODERS, preparePortableObs, prepareSystemObs } from './obs-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.LIVEGOBLIN_DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONFIG_PATH = path.join(DATA_DIR, 'config.local.json');
const PORT = Number(process.env.PORT || 8787);
const PORTABLE_DIR = path.join(DATA_DIR, 'runtime', 'obs');
const PORTABLE_CFG = path.join(PORTABLE_DIR, 'config', 'obs-studio');
const PORTABLE_OBS_EXE = path.join(PORTABLE_DIR, 'bin', '64bit', 'obs64.exe');
const SYSTEM_OBS_EXE = 'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe';
const SYSTEM_CFG = path.join(process.env.APPDATA || '', 'obs-studio');
const OBS_PORT = Number(process.env.LIVEGOBLIN_OBS_PORT || 4466); // not 4455, so it never clashes with an OBS you installed yourself
const BUNDLED_OBS = process.env.LIVEGOBLIN_BUNDLED_OBS || '';
const BUNDLED_FFMPEG = process.env.LIVEGOBLIN_FFMPEG || '';
const FFMPEG = BUNDLED_FFMPEG && fs.existsSync(BUNDLED_FFMPEG) ? BUNDLED_FFMPEG : 'ffmpeg';

try { linkBundledObs(BUNDLED_OBS, PORTABLE_DIR); } catch (err) { console.error('Built-in OBS could not be prepared:', err.message); }

function resolveObsPath() {
  if (fs.existsSync(PORTABLE_OBS_EXE)) return PORTABLE_OBS_EXE;
  if (fs.existsSync(SYSTEM_OBS_EXE)) return SYSTEM_OBS_EXE;
  return null;
}

const httpError = (status, message) => Object.assign(new Error(message), { status });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PERSONAS = {
  nova: {
    id: 'nova',
    name: 'Nova',
    role: 'Curious Co-Host',
    color: '#22d3ee',
    systemPrompt:
      'You are Nova, a curious, upbeat AI co-host on a gaming livestream. Reply in 1-2 short punchy sentences (max 180 chars). Ask a sharp follow-up about the game or streamer, or welcome a real viewer by name.'
  },
  rift: {
    id: 'rift',
    name: 'Rift',
    role: 'Playful Skeptic',
    color: '#f59e0b',
    systemPrompt:
      'You are Rift, a witty, playfully skeptical AI co-host on a gaming livestream. Reply in 1-2 short punchy sentences (max 180 chars). Tease lightly or run a quick 1-vs-2 chat poll for lurkers.'
  }
};

const DEMO_LINES = {
  nova: [
    'Wait, was that the actual strat or did you just improvise that whole play?',
    'Chat, quick check: 1 if he clears this next fight, 2 if we are witnessing chaos.',
    'Hold on, you said five minutes ago this build was unstoppable—what happened?',
    'Yo, appreciate everyone lurking! Drop a 1 if you have ever choked this exact spot.'
  ],
  rift: [
    'Bold strategy. Let us see how long that confidence survives the next round.',
    'I am just saying, blaming the game latency only works twice per stream.',
    'Chat, settle this: 1 for calculated genius, 2 for pure luck.',
    'Not bad! Almost looked intentional that time.'
  ]
};

const VIDEO_PRESETS = {
  '4k60': { baseWidth: 3840, baseHeight: 2160, outputWidth: 3840, outputHeight: 2160, fpsNumerator: 60, fpsDenominator: 1 },
  '1440p60': { baseWidth: 2560, baseHeight: 1440, outputWidth: 2560, outputHeight: 1440, fpsNumerator: 60, fpsDenominator: 1 },
  '1080p60': { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 },
  '1080p30': { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 },
  '720p60': { baseWidth: 1280, baseHeight: 720, outputWidth: 1280, outputHeight: 720, fpsNumerator: 60, fpsDenominator: 1 },
  'vertical1080p60': { baseWidth: 1080, baseHeight: 1920, outputWidth: 1080, outputHeight: 1920, fpsNumerator: 60, fpsDenominator: 1 }
};

function recommendedBitrateKbps(height, fps) {
  if (height >= 2160) return fps >= 50 ? 35000 : 20000;
  if (height >= 1440) return fps >= 50 ? 18000 : 12000;
  if (height >= 1080) return fps >= 50 ? 6000 : 4500;
  return fps >= 50 ? 4500 : 3000;
}

const SOURCE_KINDS = {
  game: { obsKind: 'game_capture', settings: { capture_mode: 'any_fullscreen' } },
  window: { obsKind: 'window_capture', settings: {} },
  display: { obsKind: 'monitor_capture', settings: {} },
  webcam: { obsKind: 'dshow_input', settings: {} },
  mic: { obsKind: 'wasapi_input_capture', settings: {} },
  desktop: { obsKind: 'wasapi_output_capture', settings: {} },
  browser: { obsKind: 'browser_source', settings: { url: `http://127.0.0.1:${PORT}/overlay?layout=16x9`, width: 1920, height: 1080 } },
  text: { obsKind: 'text_gdiplus_v3', settings: { text: 'Your text', font: { face: 'Segoe UI', size: 96, style: 'Bold', flags: 1 } } },
  web: { obsKind: 'browser_source', settings: { url: 'about:blank', width: 1920, height: 1080 } },
  image: { obsKind: 'image_source', settings: {} },
  media: { obsKind: 'ffmpeg_source', settings: { is_local_file: true, looping: true } }
};
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const MEDIA_TYPES = { image: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'], media: ['.mp4', '.mov', '.mkv', '.webm', '.mp3', '.wav', '.m4a', '.ogg', '.flac'] };

// Windows encrypts the keys for this user account (DPAPI). One PowerShell run handles the whole list.
const dpapiCache = new Map(); // plain -> encrypted
function runDpapi(method, base64List) {
  const script = `Add-Type -AssemblyName System.Security; foreach ($l in [Console]::In.ReadToEnd().Split("\`n")) { if ($l.Trim()) { try { [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${method}([Convert]::FromBase64String($l.Trim()), $null, 'CurrentUser')) } catch { '!' } } }`;
  const out = execFileSync('powershell', ['-NoProfile', '-Command', script], { input: base64List.join('\n'), encoding: 'utf8', timeout: 15000, windowsHide: true });
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length !== base64List.length) throw new Error('Windows key protection did not answer');
  return lines.map((l) => (l === '!' ? null : l));
}

function encryptAll(plains) {
  if (process.platform !== 'win32') return;
  const todo = [...new Set(plains.filter((s) => s && !dpapiCache.has(s)))];
  if (!todo.length) return;
  const out = runDpapi('Protect', todo.map((s) => Buffer.from(s, 'utf8').toString('base64')));
  todo.forEach((s, i) => {
    if (!out[i]) throw new Error('Windows could not encrypt a key, so it was not saved.');
    dpapiCache.set(s, `dpapi:${out[i]}`);
  });
}
const encrypted = (s) => (s && process.platform === 'win32' ? dpapiCache.get(s) : s || '');

function decryptAll(values) {
  const todo = [...new Set(values.filter((v) => String(v || '').startsWith('dpapi:')))];
  const found = new Map();
  if (todo.length) {
    let out = [];
    try { out = runDpapi('Unprotect', todo.map((v) => v.slice(6))); } catch (err) { console.error('Saved keys could not be read:', err.message); }
    todo.forEach((v, i) => {
      if (!out[i]) return;
      const plain = Buffer.from(out[i], 'base64').toString('utf8');
      found.set(v, plain);
      dpapiCache.set(plain, v);
    });
  }
  return (v) => (String(v || '').startsWith('dpapi:') ? found.get(v) || '' : String(v || ''));
}

const cleanPlatform = (p, fallback = 'stream') => String(p || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20) || fallback;

function loadConfig() {
  const defaults = {
    obsUrl: 'ws://127.0.0.1:4455',
    obsPassword: '',
    obsManual: false,
    output: null,
    chatAuto: { twitch: false, kick: false, youtube: false },
    preferences: {
      confirmGoLive: true,
      autoRecordOnLive: false,
      dualOutput: false,
      gameMode: false,
      engineMode: 'obs',
      wizardCompleted: false,
      phoneLayout: 'fit'
    },
    overlayTheme: {
      theme: 'glass',
      accent: '#31c4a8',
      fontSize: 'md',
      opacity: 86,
      showChat: true,
      showLiveBadge: false,
      alertSound: true,
      chatPos: 'bottom-left',
      scale: 100
    },
    ssnUrl: '',
    channels: { twitch: '', youtube: '', tiktok: '', kick: '' },
    destinations: [],
    ai: {
      provider: 'demo',
      endpoint: 'http://127.0.0.1:11434',
      model: 'qwen2.5:1.5b',
      apiKey: '',
      paused: false,
      cooldownSec: 20,
      autoBanter: false,
      quietSec: 35
    }
  };
  if (!fs.existsSync(CONFIG_PATH)) return defaults;
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('it holds no settings');
  } catch (err) {
    const backup = `${CONFIG_PATH}.damaged-${Date.now()}`;
    try { fs.copyFileSync(CONFIG_PATH, backup); } catch {}
    console.error(`Settings file could not be read (${err.message}). A copy is kept at ${backup}.`);
    return defaults;
  }
  const savedDests = (Array.isArray(saved.destinations) ? saved.destinations : []).filter((d) => d && typeof d === 'object')
    .map((d) => ({ ...d, id: String(d.id), name: String(d.name || 'Platform'), server: String(d.server || ''), key: String(d.key || '') }));
  const plain = decryptAll([saved.obsPassword, saved.ai?.apiKey, ...savedDests.map((d) => d.key)]);
  // keyEnc keeps a key that cannot be read right now, so saving never wipes it.
  const unreadable = (v) => (v && !plain(v) ? v : undefined);
  hasReadableSecrets = [saved.obsPassword, saved.ai?.apiKey, ...savedDests.map((d) => d.key)].some((v) => v && !String(v).startsWith('dpapi:'));
  return {
    ...defaults,
    ...saved,
    obsPassword: plain(saved.obsPassword),
    destinations: savedDests.map((d) => ({ ...d, platform: cleanPlatform(d.platform), key: plain(d.key), keyEnc: unreadable(d.key) })),
    channels: { ...defaults.channels, ...(saved.channels || {}) },
    chatAuto: { ...defaults.chatAuto, ...(saved.chatAuto || {}) },
    preferences: { ...defaults.preferences, ...(saved.preferences || {}) },
    overlayTheme: { ...defaults.overlayTheme, ...(saved.overlayTheme || {}) },
    ai: { ...defaults.ai, ...(saved.ai || {}), apiKey: plain(saved.ai?.apiKey), apiKeyEnc: unreadable(saved.ai?.apiKey) }
  };
}

let hasReadableSecrets = false; // saved by an old version without encryption
function saveConfig(cfg) {
  const { apiKeyEnc, ...ai } = cfg.ai || {};
  encryptAll([cfg.obsPassword, ai.apiKey, ...(cfg.destinations || []).map((d) => d.key)]);
  const out = {
    ...cfg,
    obsPassword: encrypted(cfg.obsPassword),
    destinations: (cfg.destinations || []).map(({ keyEnc, ...d }) => ({ ...d, key: encrypted(d.key) || keyEnc || '' })),
    ai: { ...ai, apiKey: encrypted(ai.apiKey) || apiKeyEnc || '' }
  };
  // Write a new file and swap it in, so a crash mid-save cannot leave half a settings file.
  const tmp = `${CONFIG_PATH}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
    fs.renameSync(tmp, CONFIG_PATH);
    lastSaved = structuredClone(cfg);
  } catch (err) { // the app must not go on with settings that are gone after a restart
    fs.rmSync(tmp, { force: true });
    Object.assign(cfg, structuredClone(lastSaved));
    throw new Error(`Settings could not be saved: ${err.message}`);
  }
}

const config = loadConfig();
let lastSaved = structuredClone(config);
if (hasReadableSecrets) { try { saveConfig(config); } catch (err) { console.error(err.message); } }
const state = {
  obs: {
    connected: false,
    engineStatus: 'standby',
    url: '',
    canvasWidth: 1920,
    canvasHeight: 1080,
    obsInstalled: Boolean(resolveObsPath()),
    portableObsInstalled: fs.existsSync(PORTABLE_OBS_EXE),
    systemObsInstalled: fs.existsSync(SYSTEM_OBS_EXE),
    currentScene: null,
    scenes: [],
    sources: [],
    audioInputs: [],
    transitions: [],
    currentTransition: null,
    transitionDuration: 300,
    streaming: false,
    recording: false,
    virtualCam: false,
    replayActive: false,
    studioMode: false,
    streamStartedAt: 0,
    droppedPct: 0,
    reconnecting: false,
    fps: 0,
    cpuUsage: 0,
    skippedFrames: 0,
    lastError: null
  },
  messages: [],
  alerts: [],
  pinnedMessage: null,
  goal: { enabled: false, title: 'Follower Goal', current: 0, target: 100, ...config.goal },
  poll: { enabled: false, question: 'Do we clutch this?', opt1: 'Yes (Type 1)', opt2: 'No (Type 2)', ...config.poll, votes1: 0, votes2: 0 },
  speechContext: [],
  mic: {
    running: false,
    status: 'stopped',
    model: 'tiny.en',
    lastTranscript: '',
    lastError: null
  },
  ssn: {
    connected: false,
    url: config.ssnUrl || '',
    lastError: null
  },
  chatBridge: {
    twitchConnected: false,
    twitchChannel: config.channels?.twitch || '',
    kickConnected: false,
    kickChannel: config.channels?.kick || '',
    youtubeConnected: false,
    youtubeVideoId: config.channels?.youtube || '',
    twitchError: null,
    kickError: null,
    youtubeError: null
  },
  viewers: { total: 0, twitch: 0, kick: 0, youtube: 0 },
  setup: {
    installingMic: false,
    status: 'idle',
    message: ''
  },
  multistream: {
    active: false,
    mode: 'idle',
    targetsCount: 0,
    live: [], // ids of the platforms in this stream
    trouble: {}, // id -> time of the last connection problem
    ffmpegAvailable: false,
    lastError: null
  },
  standalone: {
    active: false,
    targetsCount: 0,
    resolution: '1920x1080',
    fps: 60,
    encoder: '',
    audioDevice: '',
    startedAt: 0,
    lastError: null
  },
  runtime: {
    installing: false,
    status: fs.existsSync(PORTABLE_OBS_EXE) ? 'ready' : 'not_installed',
    message: ''
  },
  lastSpeechAt: 0,
  lastRealChatAt: 0,
  lastAiTriggerAt: 0,
  aiError: null,
  nextPersonaIdx: 0,
  demoIdx: 0
};

let devicesCache = { ts: 0, data: null };
let obsProc = null;
let micProc = null;
let ssnWs = null;
let relayProc = null;
let standaloneProc = null;
let runtimeProc = null;
let micInstallProc = null;
let shuttingDown = false;

let availableEncoders = ['libx264'];
let bestEncoder = 'libx264';

const tryFfmpeg = (args, timeout = 8000) => new Promise((resolve) => {
  execFile(FFMPEG, ['-hide_banner', '-nostdin', ...args], { timeout, windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, text: `${stdout || ''}\n${stderr || ''}` }));
});

// FFmpeg lists every encoder it was built with, even for a graphics card this PC does not have. Encoding 5 frames shows which really work.
async function detectEncoders() {
  const list = await tryFfmpeg(['-encoders']);
  state.multistream.ffmpegAvailable = list.ok;
  let found;
  if (list.ok) {
    const names = ['h264_nvenc', 'h264_amf', 'h264_qsv'].filter((e) => list.text.includes(e));
    const works = await Promise.all(names.map((e) => tryFfmpeg(['-f', 'lavfi', '-i', 'color=black:s=640x360:r=30', '-frames:v', '5', '-c:v', e, '-f', 'null', '-'])));
    found = names.filter((_, i) => works[i].ok);
  } else {
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    found = [['h264_nvenc', 'nvEncodeAPI64.dll'], ['h264_amf', 'amfrt64.dll']].filter(([, dll]) => fs.existsSync(path.join(sys, dll))).map(([e]) => e);
  }
  availableEncoders = [...found, 'libx264'];
  bestEncoder = availableEncoders[0];
}
let encodersReady = detectEncoders();
// Checks again when FFmpeg was missing, so installing it does not need a restart.
async function hasFfmpeg() {
  await encodersReady;
  if (!state.multistream.ffmpegAvailable) await (encodersReady = detectEncoders());
  return state.multistream.ffmpegAvailable;
}

const obs = new OBSWebSocket();
const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
};
const obsCall = obs.call.bind(obs);
obs.call = async (name, data) => { // one lost answer must not freeze the app
  try { return await withTimeout(obsCall(name, data), 15000, `OBS did not answer (${name})`); } catch (err) {
    if (/did not answer/.test(err?.message) && state.obs.connected && engine.kind === 'portable' && !busyInObs()) obsProc?.kill(); // frozen: a new engine starts by itself
    throw err;
  }
};
let obsPollTimer = null;

function isValidRtmpUrl(u) {
  return /^rtmps?:\/\/[^\s|[\]'\\]+$/i.test(String(u || '').trim());
}

function isValidStreamKey(k) {
  return /^[^\s|[\]'\\]+$/.test(String(k || '').trim());
}

function redactSecrets(text, extra = []) {
  let out = String(text || '');
  const secrets = [
    config.obsPassword,
    config.ai?.apiKey,
    engine.password,
    ...extra,
    ...(config.destinations || []).map((d) => d.key)
  ].filter((s) => s && String(s).length >= 4);
  for (const s of secrets) {
    out = out.split(String(s)).join('[REDACTED]');
  }
  return out;
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

function maskDestinations(dests) {
  return (dests || []).map((d) => ({
    id: d.id,
    name: d.name,
    platform: d.platform,
    server: d.server,
    enabled: Boolean(d.enabled),
    vertical: Boolean(d.vertical),
    hasKey: Boolean(d.key),
    keyUnreadable: Boolean(d.keyEnc && !d.key),
    keyMasked: d.key ? `***${d.key.length > 8 ? d.key.slice(-4) : ''}` : ''
  }));
}

function maskedState() {
  return {
    obs: state.obs,
    messages: state.messages.slice(-50),
    alerts: state.alerts.slice(-30),
    pinnedMessage: state.pinnedMessage,
    goal: state.goal,
    poll: state.poll,
    overlayTheme: config.overlayTheme,
    mic: state.mic,
    ssn: state.ssn,
    chatBridge: state.chatBridge,
    viewers: state.viewers,
    setup: state.setup,
    multistream: state.multistream,
    standalone: state.standalone,
    runtime: state.runtime,
    destinations: maskDestinations(config.destinations),
    preferences: config.preferences,
    output: config.output,
    bestEncoder,
    ai: {
      lastError: state.aiError,
      provider: config.ai.provider,
      endpoint: config.ai.endpoint,
      model: config.ai.model,
      hasApiKey: Boolean(config.ai.apiKey),
      apiKeyMasked: config.ai.apiKey ? `***${config.ai.apiKey.slice(-4)}` : '',
      paused: config.ai.paused,
      cooldownSec: config.ai.cooldownSec,
      autoBanter: Boolean(config.ai.autoBanter),
      quietSec: Number(config.ai.quietSec || 35)
    }
  };
}

let wss;
function broadcast(event, payload) {
  if (!wss) return;
  const msg = JSON.stringify({ event, payload });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

// Short message shown as a pop-up in the app window.
function notify(level, text) { broadcast('notice', { level, text }); }

// Chat tools name the same event differently ("new-follower", "cheer", "resub"...).
function alertType(raw) {
  const e = String(raw || '').toLowerCase();
  if (!e || e.length > 40) return null;
  const hit = [[/follow/, 'follow'], [/gift/, 'gift'], [/sub|member/, 'sub'], [/raid|^host/, 'raid'], [/bits|cheer/, 'bits'], [/donat|^tip/, 'donation'], [/^likes?$/, 'like']].find(([re]) => re.test(e));
  return hit ? hit[1] : null;
}

function pushAlert({ type = 'alert', platform = 'stream', user = 'Viewer', detail = '' }) {
  const entry = {
    id: `al-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    type: String(type).toLowerCase(),
    platform: cleanPlatform(platform),
    user: String(user || 'Viewer').slice(0, 40),
    detail: String(detail || '').trim().slice(0, 180)
  };
  state.alerts.push(entry);
  if (state.alerts.length > 50) state.alerts.shift();
  broadcast('stream_alert', entry);
  return entry;
}

let testingWidgets = false;
const pollVoters = new Set();
function pushMessage({ platform = 'system', user = 'Viewer', text = '', isAI = false, persona = null }) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return null;
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    platform: cleanPlatform(platform, 'chat'),
    user: String(user || 'Viewer').slice(0, 40),
    text: cleanText.slice(0, 320),
    isAI: Boolean(isAI),
    persona
  };
  state.messages.push(entry);
  if (state.messages.length > 100) state.messages.shift();
  if (!entry.isAI) {
    state.lastRealChatAt = entry.ts;
    const vote = state.poll.enabled && cleanText.match(/^([12])(?!\w)/)?.[1];
    const voter = `${entry.platform}:${entry.user}`;
    if (vote && (entry.user === 'Viewer' || !pollVoters.has(voter))) { // one vote per person
      pollVoters.add(voter);
      state.poll[`votes${vote}`] += 1;
      broadcast('poll_state', state.poll);
    }
  }
  broadcast('chat_message', entry);
  return entry;
}

async function fetchAudioInputs() {
  const { inputs } = await obs.call('GetInputList');
  const rows = await Promise.all((inputs || []).map(async (inp) => {
    try {
      const [active, vol, mute] = await Promise.all([
        obs.call('GetSourceActive', { sourceName: inp.inputName }),
        obs.call('GetInputVolume', { inputName: inp.inputName }),
        obs.call('GetInputMute', { inputName: inp.inputName })
      ]);
      return {
        name: inp.inputName,
        kind: inp.inputKind,
        heard: Boolean(active.videoActive), // OBS uses this for sound sources too: is it in the scene viewers get?
        muted: Boolean(mute.inputMuted),
        volumeMul: Number(vol.inputVolumeMul ?? 1),
        volumeDb: Number((vol.inputVolumeDb ?? 0).toFixed(1))
      };
    } catch {
      return null; // not an audio source
    }
  }));
  return rows.filter(Boolean);
}

// A source fitted into a box ("bounds") reports its unfitted size. This gives the place and size it really has on screen.
function effectiveTransform(t) {
  if (!t || !t.boundsType || t.boundsType === 'OBS_BOUNDS_NONE') return t;
  if (!t.sourceWidth || !t.sourceHeight) return { ...t, width: t.boundsWidth, height: t.boundsHeight };
  const s = Math.min(t.boundsWidth / t.sourceWidth, t.boundsHeight / t.sourceHeight, t.boundsType === 'OBS_BOUNDS_MAX_ONLY' ? 1 : Infinity);
  const width = t.sourceWidth * s, height = t.sourceHeight * s;
  return { ...t, scaleX: s, scaleY: s, width, height, positionX: t.positionX + (t.boundsWidth - width) / 2, positionY: t.positionY + (t.boundsHeight - height) / 2 };
}
const fitBox = (x, y, w, h) => ({ positionX: x, positionY: y, rotation: 0, alignment: 5, boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsAlignment: 0, boundsWidth: w, boundsHeight: h });

let lastObsSent = '';
function broadcastObs() {
  const sig = JSON.stringify(state.obs);
  if (sig === lastObsSent) return;
  lastObsSent = sig;
  broadcast('obs_state', state.obs);
}

// The camera layout takes its picture from the place where the camera sits in the scene.
function currentPhoneParts() {
  const { canvasWidth: W, canvasHeight: H, sources } = state.obs;
  const t = sources.find((s) => s.enabled && s.kind === 'dshow_input' && s.transform?.width)?.transform;
  let camera = null;
  if (t) {
    const x = Math.max(0, t.positionX / W), y = Math.max(0, t.positionY / H);
    camera = { x, y, w: Math.min(1, (t.positionX + t.width) / W) - x, h: Math.min(1, (t.positionY + t.height) / H) - y };
    if (camera.w < 0.02 || camera.h < 0.02) camera = null;
  }
  return phoneParts(config.preferences.phoneLayout, W, H, camera);
}

async function readObsState() {
  if (!state.obs.connected) return;
  const optional = (name) => obs.call(name).catch(() => ({}));
  try {
    const [sceneList, streamStatus, recordStatus, stats, video, audioInputs, tList, tCur, vc, sm, rb] = await Promise.all([
      obs.call('GetSceneList'),
      obs.call('GetStreamStatus'),
      obs.call('GetRecordStatus'),
      obs.call('GetStats'),
      obs.call('GetVideoSettings'),
      fetchAudioInputs().catch(() => []),
      optional('GetSceneTransitionList'),
      optional('GetCurrentSceneTransition'),
      optional('GetVirtualCamStatus'),
      optional('GetStudioModeEnabled'),
      optional('GetReplayBufferStatus')
    ]);
    const currentScene = sceneList.currentProgramSceneName || null;
    const items = currentScene ? await obs.call('GetSceneItemList', { sceneName: currentScene }).catch(() => ({})) : {};
    if (!state.obs.connected) return;
    Object.assign(state.obs, {
      currentScene,
      scenes: (sceneList.scenes || []).map((s) => s.sceneName).reverse(),
      sources: (items.sceneItems || []).map((item) => ({
        sceneItemId: item.sceneItemId,
        sceneItemIndex: item.sceneItemIndex,
        sourceName: item.sourceName,
        kind: item.inputKind || null,
        enabled: Boolean(item.sceneItemEnabled),
        locked: Boolean(item.sceneItemLocked),
        transform: effectiveTransform(item.sceneItemTransform) || null
      })).reverse(),
      audioInputs,
      transitions: (tList.transitions || []).map((t) => t.transitionName),
      currentTransition: tCur.transitionName || null,
      transitionDuration: Number(tCur.transitionDuration || 300),
      canvasWidth: video.baseWidth || 1920,
      canvasHeight: video.baseHeight || 1080,
      streaming: Boolean(streamStatus.outputActive),
      recording: Boolean(recordStatus.outputActive),
      virtualCam: Boolean(vc.outputActive),
      replayActive: Boolean(rb.outputActive),
      studioMode: Boolean(sm.studioModeEnabled),
      nextScene: sm.studioModeEnabled ? (await obs.call('GetCurrentPreviewScene').catch(() => ({}))).sceneName || null : null,
      fps: Math.round(stats.activeFps || 0),
      cpuUsage: Number((stats.cpuUsage || 0).toFixed(1)),
      skippedFrames: Number(stats.renderSkippedFrames || 0),
      lastError: null
    });
    state.obs.phone = currentPhoneParts();
    broadcastObs();
  } catch (err) {
    state.obs.lastError = err?.message || 'OBS poll error';
  }
}

// One refresh runs at a time. Everyone who asks meanwhile shares the next one, so a burst of OBS events costs two reads, not twenty.
let refreshRunning = null, refreshQueued = null;
function refreshObsState() {
  if (!refreshRunning) return (refreshRunning = readObsState().finally(() => { refreshRunning = null; }));
  return (refreshQueued ??= refreshRunning.then(() => { refreshQueued = null; return refreshObsState(); }));
}

obs.on('ConnectionClosed', () => {
  if (obsPollTimer) clearInterval(obsPollTimer);
  obsPollTimer = null;
  if (!state.obs.connected) return;
  Object.assign(state.obs, {
    connected: false, engineStatus: 'standby', streaming: false, recording: false, virtualCam: false, replayActive: false, studioMode: false,
    currentScene: null, scenes: [], sources: [], audioInputs: [], streamStartedAt: 0, droppedPct: 0, reconnecting: false, fps: 0
  });
  lastStatsSig = '';
  streamOutcome = 'stopped';
  autoRecording = false;
  if (state.multistream.active) endMultistream(shuttingDown ? null : 'The stream stopped because the OBS engine closed.');
  broadcastObs();
});

for (const ev of ['CurrentProgramSceneChanged', 'CurrentPreviewSceneChanged', 'SceneTransitionEnded', 'SceneListChanged', 'SceneCreated', 'SceneRemoved', 'SceneNameChanged', 'SceneItemEnableStateChanged', 'SceneItemLockStateChanged', 'SceneItemCreated',
  'SceneItemRemoved', 'SceneItemListReindexed', 'InputCreated', 'InputRemoved', 'InputNameChanged', 'InputMuteStateChanged', 'InputVolumeChanged',
  'CurrentSceneTransitionChanged', 'StudioModeStateChanged', 'VirtualcamStateChanged', 'ReplayBufferStateChanged']) {
  obs.on(ev, () => { refreshObsState(); });
}

let streamOutcome = null; // 'started' or 'stopped' for the latest start attempt
let stopRequested = false;
let autoRecording = false;
obs.on('StreamStateChanged', async ({ outputState }) => {
  const st = String(outputState).replace('OBS_WEBSOCKET_OUTPUT_', '');
  if (st === 'STARTED') {
    streamOutcome = 'started';
    if (config.preferences.autoRecordOnLive && !state.obs.recording) {
      try { await obs.call('StartRecord'); autoRecording = true; await reallyStarted('GetRecordStatus', 'Recording'); } catch (err) { notify('err', `Automatic recording did not start: ${err.message}`); }
    }
  } else if (st === 'RECONNECTING') notify('warn', 'Connection to the platform dropped. Reconnecting...');
  else if (st === 'RECONNECTED') notify('ok', 'Reconnected. You are live again.');
  else if (st === 'STOPPED') {
    const wasLive = streamOutcome === 'started';
    streamOutcome = 'stopped';
    if (autoRecording) { autoRecording = false; obs.call('StopRecord').catch(() => {}); }
    await endMultistream(null);
    if (wasLive && !stopRequested && !shuttingDown) notify('err', 'The stream stopped unexpectedly. Check your internet connection and stream key.');
  }
  refreshObsState();
});
obs.on('RecordStateChanged', ({ outputState, outputPath }) => {
  if (/_STOPPED$/.test(outputState) && outputPath) notify('ok', `Recording saved: ${outputPath}`);
  refreshObsState();
});
obs.on('ReplayBufferSaved', ({ savedReplayPath }) => notify('ok', `Clip saved: ${savedReplayPath}`));

let lastMeterEmit = 0;
obs.on('InputVolumeMeters', (data) => {
  const now = Date.now();
  if (now - lastMeterEmit < 100) return;
  lastMeterEmit = now;
  const levels = {};
  for (const inp of data?.inputs || []) {
    const peaks = (inp.inputLevelsMul || []).map((ch) => Number(ch?.[1] ?? ch?.[0] ?? 0));
    const maxPeak = peaks.length ? Math.max(...peaks) : 0;
    levels[inp.inputName] = Math.min(100, Math.round(maxPeak * 100));
  }
  broadcast('audio_meters', levels);
});

let lastStatsSig = '';
async function refreshObsStats() {
  if (!state.obs.connected) return;
  try {
    const [streamStatus, recordStatus, stats] = await Promise.all([
      obs.call('GetStreamStatus'),
      obs.call('GetRecordStatus'),
      obs.call('GetStats')
    ]);
    const streaming = Boolean(streamStatus.outputActive);
    const now = {
      streaming,
      recording: Boolean(recordStatus.outputActive),
      fps: Math.round(stats.activeFps || 0),
      cpuUsage: Number((stats.cpuUsage || 0).toFixed(1)),
      skippedFrames: Number(stats.renderSkippedFrames || 0),
      frameTimeMs: Number((stats.averageFrameRenderTime || 0).toFixed(2)),
      droppedPct: streaming && streamStatus.outputTotalFrames ? Number(((streamStatus.outputSkippedFrames / streamStatus.outputTotalFrames) * 100).toFixed(1)) : 0,
      reconnecting: Boolean(streamStatus.outputReconnecting)
    };
    const sig = JSON.stringify(now);
    if (sig === lastStatsSig) return;
    lastStatsSig = sig;
    // The app counts the seconds itself from this start time.
    if (!streaming) now.streamStartedAt = 0;
    else now.streamStartedAt = state.obs.streamStartedAt || Date.now() - Number(streamStatus.outputDuration || 0);
    Object.assign(state.obs, now);
    broadcast('obs_stats', { ...now, ramMb: Math.round(process.memoryUsage().rss / (1024 * 1024)) });
  } catch {}
}

function resetStatsTimer() {
  if (obsPollTimer) clearInterval(obsPollTimer);
  if (state.obs.connected) {
    obsPollTimer = setInterval(refreshObsStats, config.preferences.gameMode ? 6000 : 3000);
  }
}

let engine = { kind: null, url: '', password: '', encoder: null }; // kind: portable (built in), system (your own OBS) or manual (address typed in Settings)

async function connectObs({ url, password }) {
  if (state.obs.connected) return true;
  try {
    await withTimeout(obs.connect(url, password || undefined, { eventSubscriptions: (1 << 16) | 2047 }), 5000, 'OBS did not answer');
    // The window part of OBS is still starting when it accepts connections. A request in that moment can freeze it for good.
    if (engine.kind === 'portable' && Date.now() - (launches.at(-1) || 0) < 40000) await sleep(2000);
    // OBS accepts connections a moment before its scenes are loaded and answers "not ready" until then.
    for (let i = 0; ; i += 1) {
      try { await obs.call('GetSceneList'); break; } catch (err) { if (i >= 60 || !/not ready/i.test(err?.message)) throw err; }
      await sleep(250);
    }
    Object.assign(state.obs, { connected: true, engineStatus: 'ready', url, lastError: null, streamStartedAt: 0 });
    await retargetOverlays();
    await refreshObsState();
    await refreshObsStats();
    resetStatsTimer();
    return true;
  } catch (err) {
    try { await obs.disconnect(); } catch {}
    state.obs.connected = false;
    state.obs.lastError = err?.message || 'Could not connect to OBS';
    return false;
  }
}

// Overlay sources saved with another port would stay blank, so point them at this server.
async function retargetOverlays() {
  try {
    const { inputs } = await obs.call('GetInputList', { inputKind: 'browser_source' });
    for (const { inputName } of inputs || []) {
      const { inputSettings } = await obs.call('GetInputSettings', { inputName });
      const m = String(inputSettings.url || '').match(/^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)(\/overlay.*)$/);
      if (m && Number(m[1]) !== PORT) await obs.call('SetInputSettings', { inputName, inputSettings: { url: `http://127.0.0.1:${PORT}${m[2]}` } });
    }
  } catch {}
}

function startObsRuntimeInstall() {
  if (runtimeProc) return Promise.resolve(state.runtime);
  return new Promise((resolve) => {
    state.runtime = { installing: true, status: 'starting', message: 'Starting portable OBS setup...' };
    broadcast('runtime_state', state.runtime);
    runtimeProc = spawn(process.execPath, [path.join(__dirname, 'setup-runtime.mjs')], {
      cwd: __dirname,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', LIVEGOBLIN_DATA_DIR: DATA_DIR },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    let buf = '';
    runtimeProc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        try {
          const ev = JSON.parse(line.trim());
          state.runtime = { installing: ev.status !== 'ready' && ev.status !== 'error', status: ev.status, message: ev.message };
          if (ev.status === 'ready') {
            state.obs.obsInstalled = true;
            state.obs.portableObsInstalled = true;
            broadcast('obs_state', state.obs);
          }
          broadcast('runtime_state', state.runtime);
        } catch {}
      }
    });
    runtimeProc.on('close', (code) => {
      runtimeProc = null;
      state.runtime.installing = false;
      if (code && state.runtime.status !== 'error') state.runtime = { installing: false, status: 'error', message: 'OBS setup stopped before it finished. Please try again.' };
      broadcast('runtime_state', state.runtime);
      resolve(state.runtime);
    });
  });
}

let bootPromise = null;
let manualDisconnect = false;
let restarting = false;
let systemLaunched = false;
let launches = [];

function ensureEngineReady(opts = {}) {
  return (bootPromise ??= bootEngine(opts)
    .catch((err) => { state.obs.lastError = err?.message || 'The OBS engine could not start'; })
    .finally(() => {
      bootPromise = null;
      if (!state.obs.connected) state.obs.engineStatus = 'standby';
      broadcastObs();
    }));
}

async function bootEngine({ force = false, install = false }) {
  if (state.obs.connected || shuttingDown) return;
  if (config.obsManual) {
    engine = { kind: 'manual', url: config.obsUrl, password: config.obsPassword, encoder: null };
    await connectObs(engine);
    return;
  }
  if (config.preferences.engineMode !== 'obs' && !force) return;
  if (!resolveObsPath() && install) await startObsRuntimeInstall();
  const exe = resolveObsPath();
  if (!exe) {
    state.obs.lastError = 'The OBS engine is not installed yet. Open Settings and press Install.';
    return;
  }
  state.obs.engineStatus = 'starting';
  broadcastObs();
  const portable = exe === PORTABLE_OBS_EXE;

  if (portable && !obsProc) {
    launches = launches.filter((t) => Date.now() - t < 120000);
    if (launches.length >= 3 && !force) {
      state.obs.lastError = 'The OBS engine closed 3 times in 2 minutes, so it is paused. Press Start Built-In Engine to try again.';
      return;
    }
    const port = (await isPortFree(OBS_PORT)) ? OBS_PORT : await freePort();
    await encodersReady;
    engine = { kind: 'portable', ...preparePortableObs(PORTABLE_CFG, { port, output: config.output, encoder: config.output?.encoder || bestEncoder, platformKeys: ['hub', ...config.destinations.map((d) => d.key)] }) };
    launches.push(Date.now());
  } else if (!portable) {
    engine = { kind: 'system', ...prepareSystemObs(SYSTEM_CFG), encoder: null };
    if (await connectObs(engine)) return;
    if (systemLaunched && !force) return; // you closed your own OBS on purpose
    systemLaunched = true;
  }
  if (!obsProc) {
    const proc = spawn(exe, [...(portable ? ['--multi'] : []), '--minimize-to-tray', '--disable-shutdown-check', '--disable-updater'], {
      cwd: path.dirname(exe),
      detached: !portable,
      windowsHide: true,
      stdio: 'ignore'
    });
    obsProc = proc;
    const gone = () => {
      if (obsProc !== proc) return;
      obsProc = null;
      if (portable && !shuttingDown && !restarting) notify('err', 'The OBS engine closed unexpectedly. Starting it again...');
    };
    proc.on('error', gone);
    proc.on('exit', gone);
    if (!portable) proc.unref();
  }
  const until = Date.now() + 30000;
  while (Date.now() < until && obsProc && !shuttingDown) {
    await sleep(400);
    if (await connectObs(engine)) return;
  }
  if (portable && !shuttingDown) obsProc?.kill(); // never answered, so the next try gets a new engine
}

// Ends stream, recording and replay first, then asks OBS to close normally, so files are finished and settings are saved.
async function stopEngine() {
  const proc = obsProc;
  if (engine.kind !== 'portable') return;
  if (state.obs.connected) {
    stopRequested = true;
    await Promise.all(['StopStream', 'StopRecord', 'StopReplayBuffer'].map((c) => obs.call(c).catch(() => {})));
    for (let i = 0; i < 32; i += 1) {
      try {
        const [s, r] = await Promise.all([obs.call('GetStreamStatus'), obs.call('GetRecordStatus')]);
        if (!s.outputActive && !r.outputActive) break;
      } catch { break; }
      await sleep(250);
    }
    await endMultistream(null);
    try { await obs.disconnect(); } catch {}
  }
  if (!proc) return;
  const exited = new Promise((r) => { if (proc.exitCode !== null) r(true); else proc.once('exit', () => r(true)); });
  execFile('taskkill', ['/PID', String(proc.pid)], { windowsHide: true }, () => {});
  if (!(await Promise.race([exited, sleep(5000)]))) proc.kill();
}

async function restartEngine() {
  if (state.obs.streaming || state.obs.recording) throw httpError(400, 'Stop the stream and recording before restarting the engine.');
  restarting = true;
  try {
    await bootPromise;
    await stopEngine();
    await ensureEngineReady({ force: true });
  } finally { restarting = false; }
}

const BUSY = 'End the stream and the recording first.';
const busyInObs = () => goingLive || state.obs.streaming || state.obs.recording;
async function launchObsBackend() {
  if (busyInObs()) throw httpError(409, BUSY);
  manualDisconnect = false;
  if (state.obs.connected && engine.kind === 'portable') await restartEngine();
  else if (!state.obs.connected) {
    if (config.obsManual) { config.obsManual = false; saveConfig(config); }
    await bootPromise;
    await ensureEngineReady({ force: true });
  }
  return { launched: state.obs.connected, obs: state.obs };
}

// ---------- Video settings: config.output is the one place they are stored ----------
function cleanOutput(b) {
  const n = (v, min, max, name) => {
    const x = Math.round(Number(v));
    if (!Number.isFinite(x) || x < min || x > max) throw httpError(400, `${name} must be between ${min} and ${max}.`);
    return x;
  };
  const outputWidth = n(b.outputWidth, 320, 7680, 'Width'), outputHeight = n(b.outputHeight, 240, 7680, 'Height');
  const [cw, ch] = outputHeight > outputWidth ? [1080, 1920] : [1920, 1080];
  const fps = n(b.fps || 60, 10, 240, 'FPS');
  return {
    baseWidth: n(b.baseWidth || Math.max(cw, outputWidth), 320, 7680, 'Canvas width'),
    baseHeight: n(b.baseHeight || Math.max(ch, outputHeight), 240, 7680, 'Canvas height'),
    outputWidth,
    outputHeight,
    fps,
    bitrateKbps: n(b.bitrateKbps || recommendedBitrateKbps(Math.min(outputWidth, outputHeight), fps), 500, 80000, 'Bitrate'),
    encoder: availableEncoders.includes(b.encoder) ? b.encoder : config.output?.encoder || bestEncoder
  };
}

// OBS says yes to a start and can still fail right after (for example when a game uses all video memory), so look whether it really runs.
async function reallyStarted(statusRequest, what) {
  for (let i = 0; i < 40; i += 1) {
    if ((await obs.call(statusRequest)).outputActive) return;
    await sleep(100);
  }
  throw httpError(502, `${what} did not start. The graphics card may be out of memory. Close a game or another heavy program, then try again.`);
}

// Layers that fill the whole canvas now, so they can fill the new one too.
async function fullLayers() {
  const { baseWidth: w, baseHeight: h } = await obs.call('GetVideoSettings');
  const { scenes } = await obs.call('GetSceneList');
  const all = await Promise.all(scenes.map(async ({ sceneName }) => (await obs.call('GetSceneItemList', { sceneName })).sceneItems
    .filter(({ sceneItemTransform: t }) => t.boundsType !== 'OBS_BOUNDS_NONE' && Math.abs(t.boundsWidth - w) < 2 && Math.abs(t.boundsHeight - h) < 2)
    .map(({ sceneItemId }) => ({ sceneName, sceneItemId }))));
  return all.flat();
}

async function setOutput(settings) {
  if (goingLive || state.obs.streaming || state.obs.recording) throw httpError(400, 'Stop streaming and recording before changing video settings.');
  const next = cleanOutput(settings);
  const replay = state.obs.connected && state.obs.replayActive;
  if (state.obs.connected) {
    if (state.obs.virtualCam) throw httpError(400, 'Turn off the virtual camera before changing video settings.');
    if (replay) { await obs.call('StopReplayBuffer'); await sleep(700); }
    const refit = await fullLayers();
    await obs.call('SetVideoSettings', { baseWidth: next.baseWidth, baseHeight: next.baseHeight, outputWidth: next.outputWidth, outputHeight: next.outputHeight, fpsNumerator: next.fps, fpsDenominator: 1 });
    const set = (parameterName, parameterValue) => obs.call('SetProfileParameter', { parameterCategory: 'SimpleOutput', parameterName, parameterValue });
    await set('VBitrate', String(next.bitrateKbps));
    await set('StreamEncoder', OBS_ENCODERS[next.encoder]);
    for (const l of refit) await obs.call('SetSceneItemTransform', { ...l, sceneItemTransform: fitBox(0, 0, next.baseWidth, next.baseHeight) }).catch(() => {});
  }
  config.output = next;
  saveConfig(config);
  // OBS only picks up another encoder when it starts.
  if (state.obs.connected && engine.kind === 'portable' && engine.encoder !== OBS_ENCODERS[next.encoder]) await restartEngine();
  else if (replay) await obs.call('StartReplayBuffer').then(() => reallyStarted('GetReplayBufferStatus', 'Replay')).catch((err) => notify('err', err.message));
  await refreshObsState();
  return next;
}

// ---------- Going live ----------
let savedService = null; // OBS stream settings from before we changed them, put back afterwards so no platform key stays behind
async function useStreamService(server, key) {
  if (!savedService) {
    const cur = await obs.call('GetStreamServiceSettings');
    savedService = { streamServiceType: cur.streamServiceType, streamServiceSettings: { server: '', key: '', ...cur.streamServiceSettings } }; // blanks, because OBS merges settings and refuses an empty object
  }
  await obs.call('SetStreamServiceSettings', { streamServiceType: 'rtmp_custom', streamServiceSettings: { server, key } });
}

// One start at a time for every way to go live. Pressing Stop meanwhile raises liveRun, and then check() ends the start.
let goingLive = false, liveRun = 0, obsStarting = false;
async function goLive(start) {
  if (state.obs.streaming) await refreshObsState(); // the last stream may have just ended
  if (goingLive || standaloneProc || state.multistream.active || state.obs.streaming) throw httpError(409, 'You are already live or going live.');
  goingLive = true;
  const run = ++liveRun;
  try {
    return await start(() => { if (run !== liveRun) throw httpError(409, 'The stream was stopped while it was starting.'); });
  } catch (err) {
    stopRequested = true;
    const relay = relayProc;
    relayProc = null;
    if (relay) stopFfmpeg(relay);
    // OBS refuses a stop while it is still connecting, so ask until it has really stopped.
    for (let i = 0; i < 100 && obsStarting && streamOutcome !== 'stopped' && state.obs.connected; i += 1) { await obs.call('StopStream').catch(() => {}); await sleep(250); }
    await endMultistream(null);
    await refreshObsState();
    throw err;
  } finally { goingLive = false; obsStarting = false; }
}

async function startObsStream(check) {
  check();
  streamOutcome = null;
  stopRequested = false;
  obsStarting = true;
  await obs.call('StartStream');
  for (let i = 0; i < 200 && !streamOutcome; i += 1) { check(); await sleep(100); }
  check();
  if (streamOutcome === 'started') return;
  throw httpError(502, 'The stream could not connect. Check the server address, stream key and your internet connection.');
}

async function endMultistream(reason) {
  const relay = relayProc;
  relayProc = null;
  if (relay) stopFfmpeg(relay);
  const wasActive = state.multistream.active;
  Object.assign(state.multistream, { active: false, mode: 'idle', targetsCount: 0, live: [], trouble: {}, lastError: reason || state.multistream.lastError });
  if (wasActive) broadcast('multistream_state', state.multistream);
  if (wasActive && reason) notify('err', reason);
  if (savedService && state.obs.connected) {
    const prev = savedService;
    savedService = null;
    try { await obs.call('SetStreamServiceSettings', prev); } catch (err) { console.error('OBS stream settings were not put back:', err.message); }
  }
}

// Each platform gets its own queue and reconnects by itself, so one bad connection cannot slow down or stop the others.
const teeOutput = (dests) => ['-f', 'tee', '-use_fifo', '1', '-fifo_options', 'queue_size=600:drop_pkts_on_overflow=1:attempt_recovery=1:recover_any_error=1:recovery_wait_time=3:restart_with_keyframe=1',
  dests.map((d) => `[f=flv:flvflags=no_duration_filesize:onfail=ignore]${d.server.replace(/\/$/, '')}/${d.key}`).join('|')];

const ENCODER_FLAGS = {
  h264_nvenc: ['-preset', 'p4', '-tune', 'll', '-rc', 'cbr'],
  h264_amf: ['-quality', 'speed', '-rc', 'cbr'],
  h264_qsv: ['-preset', 'veryfast'],
  libx264: ['-preset', 'veryfast', '-tune', 'zerolatency']
};
const videoEncoder = (encoder, kbps, fps) => ['-c:v', encoder, ...ENCODER_FLAGS[encoder], '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`, '-g', String(fps * 2)];
const PHONE_KBPS = 4000;

// Wide platforms get the stream as it is. Phone platforms get a 9:16 picture made from it, encoded once for all of them.
function relayOutputs(dests, fps) {
  const wide = dests.filter((d) => !d.vertical), phone = dests.filter((d) => d.vertical);
  return [
    ...(phone.length ? ['-filter_complex', phoneFilter(currentPhoneParts())] : []),
    ...(wide.length ? ['-map', '0', '-c', 'copy', '-flags', '+global_header', ...teeOutput(wide)] : []),
    ...(phone.length ? ['-map', '[phone]', '-map', '0:a', ...videoEncoder(availableEncoders.includes(config.output?.encoder) ? config.output.encoder : bestEncoder, PHONE_KBPS, fps), '-c:a', 'copy', '-flags', '+global_header', ...teeOutput(phone)] : [])
  ];
}

// A platform counts as in trouble for 30 seconds after its last connection error. FFmpeg does not say when it is back.
// FFmpeg needs about 5 seconds to report an address that does not answer. When nobody connected at the start, the stream ends with an error.
let troubleTimer = null, liveSince = 0;
function endIfNobodyConnects() {
  const { live, trouble } = state.multistream;
  if (!live.length || Date.now() - liveSince > 20000 || !live.every((id) => id in trouble)) return;
  if (standaloneProc) endStandalone(NO_CONNECT);
  else failLive(NO_CONNECT);
}
function failLive(reason) { // OBS first, because its stream settings cannot be put back while it still sends
  state.multistream.lastError = reason;
  notify('err', reason);
  stopObsStream().catch((err) => console.error(err.message));
}
function endStandalone(reason) {
  const proc = standaloneProc;
  standaloneProc = null;
  if (proc) stopFfmpeg(proc);
  Object.assign(state.standalone, { active: false, targetsCount: 0, startedAt: 0, lastError: reason });
  Object.assign(state.multistream, { live: [], trouble: {} });
  broadcast('standalone_state', state.standalone);
  broadcast('multistream_state', state.multistream);
  if (reason) notify('err', reason);
}
function markTrouble(id) {
  state.multistream.trouble[id] = Date.now();
  broadcast('multistream_state', state.multistream);
  setImmediate(endIfNobodyConnects);
  troubleTimer ??= setInterval(() => {
    const t = state.multistream.trouble, old = Object.keys(t).filter((k) => Date.now() - t[k] > 30000);
    for (const k of old) delete t[k];
    if (old.length) broadcast('multistream_state', state.multistream);
    if (!Object.keys(t).length) { clearInterval(troubleTimer); troubleTimer = null; }
  }, 3000);
}

function runFfmpeg(args, dests, onExit) {
  const proc = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'warning', '-y', ...args], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  proc.tail = '';
  proc.done = false;
  const warned = new Map();
  proc.stdin.on('error', () => {});
  proc.stderr.on('data', (chunk) => {
    const raw = chunk.toString();
    proc.tail = redactSecrets(proc.tail + raw, dests.map((d) => d.key)).slice(-1500);
    for (const line of raw.split(/\r?\n/)) {
      if (!/error|failed|refused|timed out/i.test(line)) continue;
      const d = dests.find((x) => line.includes(`/${x.key}`)) || dests.find((x) => line.includes(x.server.replace(/^\w+:\/\//, '').split('/')[0]));
      if (!d || proc.done || proc.stopping) continue;
      markTrouble(d.id);
      if (Date.now() - (warned.get(d.id) || 0) > 30000) {
        warned.set(d.id, Date.now());
        notify('warn', `${d.name}: connection problem. Trying again${allInTrouble(dests) ? '. No platform is receiving your stream right now.' : '; your other platforms keep going.'}`);
      }
    }
  });
  const finish = (err) => {
    if (proc.done) return;
    proc.done = true;
    if (err) proc.tail += `\n${err.message}`;
    onExit(proc);
  };
  proc.on('error', finish);
  proc.on('close', () => finish());
  return proc;
}
const allInTrouble = (dests) => dests.every((d) => d.id in state.multistream.trouble);
function stopFfmpeg(proc) {
  proc.stopping = true;
  try { proc.stdin.write('q'); } catch {} // lets FFmpeg say goodbye to the platforms
  setTimeout(() => { if (!proc.done) proc.kill(); }, 2500).unref();
}
const lastLine = (proc) => proc.tail.trim().split(/\r?\n/).pop().slice(-220) || 'no details given';

const NO_CONNECT = 'The stream could not connect to any platform. Check the server addresses, stream keys and your internet connection.';
const startMultistream = () => goLive(async (check) => {
  const active = config.destinations.filter((d) => d.enabled && d.server && d.key);
  if (!active.length) throw httpError(400, 'Add and enable at least one destination first.');
  if (!state.obs.connected) throw httpError(400, 'The OBS engine is not running yet.');
  const direct = active.length === 1 && !active[0].vertical; // one wide platform needs no sender in between
  if (!direct && !(await hasFfmpeg())) throw httpError(400, 'Streaming to several platforms or to a phone format needs FFmpeg, which was not found on this PC.');
  check();
  state.multistream.lastError = null;
  if (direct) await useStreamService(active[0].server, active[0].key);
  else {
    const { fpsNumerator, fpsDenominator } = await obs.call('GetVideoSettings');
    const port = (await isPortFree(1935)) ? 1935 : await freePort();
    const relayUrl = `rtmp://127.0.0.1:${port}/live`;
    const relay = runFfmpeg(['-rw_timeout', '15000000', '-listen', '1', '-i', `${relayUrl}/hub`, ...relayOutputs(active, Math.round(fpsNumerator / fpsDenominator))], active, (p) => {
      if (relayProc !== p) return;
      relayProc = null;
      if (!goingLive) failLive(`The multistream sender stopped: ${lastLine(p)}`); // while starting, the start itself reports it
    });
    relayProc = relay;
    await sleep(700);
    check();
    if (relay.done) throw httpError(500, `The multistream sender could not start: ${lastLine(relay)}`);
    await useStreamService(relayUrl, 'hub');
  }
  await startObsStream(check);
  if (allInTrouble(active)) throw httpError(502, NO_CONNECT);
  liveSince = Date.now();
  Object.assign(state.multistream, { active: true, mode: direct ? 'direct-obs' : 'ffmpeg-relay', targetsCount: active.length, live: active.map((d) => d.id) });
  await refreshObsState();
  await refreshObsStats();
  broadcast('multistream_state', state.multistream);
  return state.multistream;
});

async function stopObsStream() {
  liveRun += 1;
  stopRequested = true;
  for (let i = 0; i < 300 && goingLive; i += 1) await sleep(100); // a start that is being cancelled cleans up after itself
  if (state.obs.connected) {
    try { await obs.call('StopStream'); } catch {}
    for (let i = 0; i < 40 && streamOutcome === 'started'; i += 1) await sleep(200);
  }
  await endMultistream(null);
  await refreshObsState();
  await refreshObsStats();
}

// ---------- Sources ----------
const DEVICE_PROPS = { webcam: 'video_device_id', display: 'monitor_id', window: 'window', mic: 'device_id' };
async function pickDevice(inputName, kind, hint) {
  const { propertyItems } = await obs.call('GetInputPropertiesListPropertyItems', { inputName, propertyName: DEVICE_PROPS[kind] });
  const items = (propertyItems || []).filter((i) => i.itemEnabled !== false && i.itemValue && i.itemValue !== 'DUMMY');
  const has = (text) => items.find((i) => i.itemName === text) || items.find((i) => i.itemName.includes(text));
  if (kind === 'display') {
    const mon = hint && (await windowsInfo()).monitors.find((m) => m.name === hint);
    if (hint && !mon) return null;
    return mon ? items.find((i) => `${i.itemName} `.includes(`@ ${mon.x},${mon.y} `)) : items.find((i) => /primary/i.test(i.itemName)) || items[0];
  }
  if (kind === 'window') {
    if (!hint) return null;
    const { title, process: proc } = typeof hint === 'object' ? hint : { title: hint };
    return (proc && items.find((i) => i.itemName.toLowerCase() === `[${proc}.exe]: ${title}`.toLowerCase())) || has(title) || (proc && items.find((i) => i.itemName.toLowerCase().startsWith(`[${proc.toLowerCase()}.exe]`)));
  }
  if (!hint) return kind === 'webcam' ? items[0] : { itemValue: 'default' };
  return has(hint) || items.find((i) => i.itemName && hint.includes(i.itemName));
}

async function addSource(body) {
  const { kind } = body;
  const spec = Object.hasOwn(SOURCE_KINDS, kind) && SOURCE_KINDS[kind];
  if (!spec) throw httpError(400, 'Unknown source preset');
  const sceneName = body.sceneName || state.obs.currentScene;
  if (!sceneName) throw httpError(400, 'Create or pick a scene first.');
  const wanted = String(body.sourceName || kind).trim().slice(0, 80);
  const { inputs } = await obs.call('GetInputList');
  const taken = new Set((inputs || []).map((i) => i.inputName));
  let inputName = wanted;
  for (let n = 2; taken.has(inputName); n += 1) inputName = `${wanted} ${n}`;
  const { sceneItemId } = await obs.call('CreateInput', { sceneName, inputName, inputKind: spec.obsKind, inputSettings: { ...spec.settings, ...(body.settings || {}) }, sceneItemEnabled: true });
  if (DEVICE_PROPS[kind]) {
    const item = await pickDevice(inputName, kind, body.deviceHint).catch(() => null);
    if (!item) {
      await obs.call('RemoveInput', { inputName });
      throw httpError(400, kind === 'window' && !body.deviceHint ? 'Pick the window from the + Add list.' : 'OBS cannot see that device right now. Press Refresh Devices and try again.');
    }
    await obs.call('SetInputSettings', { inputName, inputSettings: { [DEVICE_PROPS[kind]]: item.itemValue } });
  }
  const { baseWidth: cw, baseHeight: ch } = await obs.call('GetVideoSettings');
  if (kind === 'webcam') { // a camera starts small in the corner, not over the whole game
    const w = Math.round(cw / 4), h = Math.round((w * 9) / 16), gap = Math.round(cw / 60);
    await obs.call('SetSceneItemTransform', { sceneName, sceneItemId, sceneItemTransform: fitBox(cw - w - gap, ch - h - gap, w, h) });
  } else if (kind === 'image') { // a logo keeps its size, a big picture is made to fit
    await obs.call('SetSceneItemTransform', { sceneName, sceneItemId, sceneItemTransform: { ...fitBox(0, 0, cw, ch), boundsType: 'OBS_BOUNDS_MAX_ONLY' } });
  } else if (['game', 'window', 'display', 'browser', 'web', 'media'].includes(kind)) {
    await obs.call('SetSceneItemTransform', { sceneName, sceneItemId, sceneItemTransform: fitBox(0, 0, cw, ch) });
  }
  // Keep the chat overlay in front of whatever was just added.
  const { sceneItems } = await obs.call('GetSceneItemList', { sceneName });
  const overlay = sceneItems.find((i) => /^LiveGoblin.*Overlay/.test(i.sourceName));
  if (overlay && overlay.sceneItemIndex !== sceneItems.length - 1) await obs.call('SetSceneItemIndex', { sceneName, sceneItemId: overlay.sceneItemId, sceneItemIndex: sceneItems.length - 1 });
  await refreshObsState();
  return inputName;
}

// ---------- Edit a source ----------
const obsColor = (hex) => (0xff000000 + parseInt(hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3), 16)) >>> 0; // OBS stores colours as ABGR
const hexColor = (n) => `#${[n & 255, (n >>> 8) & 255, (n >>> 16) & 255].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
async function sourceFields(inputName) {
  const { inputSettings: s, inputKind } = await obs.call('GetInputSettings', { inputName });
  if (/^text_gdiplus/.test(inputKind)) return { text: s.text || '', color: hexColor(s.color ?? 0xffffffff) };
  if (/^color_source/.test(inputKind)) return { color: hexColor(s.color ?? 0xffd1d1d1) };
  if (inputKind === 'browser_source') return { url: s.url || '' };
  if (inputKind === 'ffmpeg_source') return { looping: Boolean(s.looping) };
  return {};
}
async function editSource(body) {
  const inputName = String(body.sourceName || '');
  const fields = await sourceFields(inputName), next = {};
  if ('text' in fields && body.text !== undefined) next.text = String(body.text).slice(0, 2000);
  if ('color' in fields && /^#[0-9a-f]{6}$/i.test(String(body.color))) next.color = obsColor(String(body.color));
  if ('looping' in fields && body.looping !== undefined) next.looping = Boolean(body.looping);
  if ('url' in fields && body.url !== undefined) {
    const u = String(body.url).trim();
    if (!/^https?:\/\/[^\s]+$/i.test(u)) throw httpError(400, 'The web address must start with http:// or https://');
    next.url = u;
  }
  if (Object.keys(next).length) await obs.call('SetInputSettings', { inputName, inputSettings: next });
  const newName = String(body.newName ?? inputName).trim().slice(0, 80);
  if (newName && newName !== inputName) await obs.call('SetInputName', { inputName, newInputName: newName }).catch((err) => { throw httpError(400, /already/i.test(err.message) ? 'That name is already used.' : err.message); });
  await refreshObsState();
}

// Pictures and videos are copied into the app's own folder, so a source keeps working when the original file moves.
async function saveMedia(req, name) {
  const ext = path.extname(name).toLowerCase();
  const kind = Object.keys(MEDIA_TYPES).find((k) => MEDIA_TYPES[k].includes(ext));
  if (!kind) throw httpError(400, `This file type is not supported. Use ${Object.values(MEDIA_TYPES).flat().join(' ')}`);
  const label = path.basename(name, path.extname(name)).replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60) || kind;
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const file = path.join(MEDIA_DIR, `${Date.now().toString(36)}-${label}${ext}`);
  try { await pipeline(req, fs.createWriteStream(file)); } catch (err) { fs.rm(file, { force: true }, () => {}); throw httpError(500, `The file could not be saved: ${err.message}`); }
  return { kind, label, file };
}

async function transformSource(body) {
  const sceneName = body.sceneName || state.obs.currentScene;
  const sceneItemId = Number(body.sceneItemId);
  const { sceneItemTransform: cur } = await obs.call('GetSceneItemTransform', { sceneName, sceneItemId });
  const { baseWidth: cw, baseHeight: ch } = await obs.call('GetVideoSettings');
  const eff = effectiveTransform(cur);
  const num = (v) => { if (!Number.isFinite(Number(v))) throw httpError(400, 'Position and size must be numbers.'); return Number(v); };
  const moveTo = (x, y) => ({ positionX: cur.positionX + x - eff.positionX, positionY: cur.positionY + y - eff.positionY });
  let next;
  if (body.fitToScreen) next = fitBox(0, 0, cw, ch);
  else if (body.center) next = moveTo((cw - eff.width) / 2, (ch - eff.height) / 2);
  else if (body.reset) next = { positionX: 0, positionY: 0, scaleX: 1, scaleY: 1, rotation: 0, boundsType: 'OBS_BOUNDS_NONE' };
  else {
    const x = body.positionX === undefined ? eff.positionX : num(body.positionX);
    const y = body.positionY === undefined ? eff.positionY : num(body.positionY);
    if (body.scaleX === undefined && body.scaleY === undefined) next = moveTo(x, y);
    else {
      const scale = (v, old) => (v === undefined ? old : Math.max(0.02, Math.min(20, num(v))));
      next = { positionX: x, positionY: y, scaleX: scale(body.scaleX, eff.scaleX), scaleY: scale(body.scaleY, eff.scaleY), boundsType: 'OBS_BOUNDS_NONE' };
    }
  }
  await obs.call('SetSceneItemTransform', { sceneName, sceneItemId, sceneItemTransform: next });
  await refreshObsState();
}

const STARTER_SCENES = { 'Starting Soon': 'Starting soon', 'Live Scene': null, 'Be Right Back': 'Be right back', 'Ending Soon': 'Thanks for watching' };
// Only fills scenes that it makes itself, so pressing the button again never changes your work.
// OBS answers before the scene is really gone (a fade can still show it), so wait until its list agrees.
async function removeScene(sceneName) {
  await obs.call('RemoveScene', { sceneName });
  for (let i = 0; i < 30 && (await obs.call('GetSceneList')).scenes.some((s) => s.sceneName === sceneName); i += 1) await sleep(100);
}

async function createStarterScenes() {
  const vid = await obs.call('GetVideoSettings');
  if (!config.output && vid.outputHeight === 720 && vid.fpsNumerator / Math.max(1, vid.fpsDenominator) <= 30) {
    await setOutput({ outputWidth: 1920, outputHeight: 1080, fps: 60 });
  }
  const { baseWidth: cw, baseHeight: ch } = await obs.call('GetVideoSettings');
  const have = new Set((await obs.call('GetSceneList')).scenes.map((s) => s.sceneName));
  const skipped = [];
  const overlay = async (sceneName) => {
    const { inputs } = await obs.call('GetInputList');
    if (!inputs.some((i) => i.inputName === 'LiveGoblin Overlay')) return addSource({ kind: 'browser', sceneName, sourceName: 'LiveGoblin Overlay' });
    const { sceneItemId } = await obs.call('CreateSceneItem', { sceneName, sourceName: 'LiveGoblin Overlay' });
    await obs.call('SetSceneItemTransform', { sceneName, sceneItemId, sceneItemTransform: fitBox(0, 0, cw, ch) });
  };
  for (const [sceneName, words] of Object.entries(STARTER_SCENES)) {
    if (have.has(sceneName)) continue;
    await obs.call('CreateScene', { sceneName });
    if (words) {
      const add = async (inputName, inputKind, inputSettings, box) => {
        const { sceneItemId } = await obs.call('CreateInput', { sceneName, inputName, inputKind, inputSettings, sceneItemEnabled: true });
        await obs.call('SetSceneItemTransform', { sceneName, sceneItemId, sceneItemTransform: box });
      };
      try {
        await add(`${sceneName} background`, 'color_source_v3', { color: obsColor('#0b0f17'), width: cw, height: ch }, fitBox(0, 0, cw, ch));
        await add(`${sceneName} text`, 'text_gdiplus_v3', { ...SOURCE_KINDS.text.settings, text: words }, fitBox(cw * 0.1, ch * 0.38, cw * 0.8, ch * 0.14));
      } catch (err) { console.error(`Starter scene ${sceneName}:`, err.message); } // the names are taken by sources of an older version
    } else {
      for (const [kind, sourceName] of [['display', 'My Screen'], ['desktop', 'PC Sound'], ['mic', 'Microphone']]) {
        try { await addSource({ kind, sceneName, sourceName }); } catch { skipped.push(sourceName); }
      }
    }
    await overlay(sceneName);
  }
  await obs.call('SetCurrentProgramScene', { sceneName: 'Live Scene' });
  if (have.has('Scene') && !(await obs.call('GetSceneItemList', { sceneName: 'Scene' })).sceneItems.length) await removeScene('Scene'); // the empty one OBS starts with
  await refreshObsState();
  return { ...state.obs, skipped };
}

function buildContextPrompt(customPrompt) {
  const recentChat = state.messages
    .slice(-8)
    .map((m) => `${m.isAI ? `[AI:${m.user}]` : `[${m.platform}:${m.user}]`}: ${m.text}`)
    .join('\n');
  const recentSpeech = state.speechContext.slice(-5).join(' | ');
  const parts = [];
  if (recentSpeech) parts.push(`Streamer mic just said: "${recentSpeech}"`);
  if (recentChat) parts.push(`Recent overlay/chat:\n${recentChat}`);
  if (customPrompt) parts.push(`Prompt hint: ${customPrompt}`);
  if (parts.length === 0) {
    parts.push('Stream just started or chat is quiet. Say something engaging to spark conversation.');
  }
  return parts.join('\n\n');
}

// Asks the chosen AI service. Returns nothing for the built-in reactor.
async function askAiService(persona, userPrompt) {
  const { provider, endpoint, model, apiKey } = config.ai;
  const signal = AbortSignal.timeout(20000);
  if (provider === 'ollama') {
    const base = (endpoint || 'http://127.0.0.1:11434').replace(/\/$/, '');
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model || 'qwen2.5:1.5b',
        stream: false,
        options: { num_gpu: 0, num_predict: 64 },
        messages: [
          { role: 'system', content: persona.systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      })
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    return data?.message?.content?.trim();
  }
  if (provider === 'openai-compat') {
    const base = (endpoint || 'https://api.openai.com/v1').replace(/\/$/, '');
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify({
        model: model || 'gpt-4o-mini',
        max_tokens: 90,
        temperature: 0.85,
        messages: [
          { role: 'system', content: persona.systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      })
    });
    if (!res.ok) throw new Error(`API HTTP ${res.status}`);
    const data = await res.json();
    return data?.choices?.[0]?.message?.content?.trim();
  }
  return null;
}

function builtInReply(persona) {
  const lastAiMsg = [...state.messages].reverse().find((m) => m.isAI);
  const lastAiText = lastAiMsg ? lastAiMsg.text : '';
  const recentSpeech = state.speechContext[state.speechContext.length - 1];
  const hasFreshSpeech = recentSpeech && (Date.now() - state.lastSpeechAt < 45000);
  if (hasFreshSpeech) {
    const low = recentSpeech.toLowerCase();
    const snippet = recentSpeech.slice(0, 60);
    const candidates = [];
    if (/(clutch|win|won|beat|clean|gg|nice)/.test(low)) {
      candidates.push(
        persona.id === 'nova' ? `Clean! "${snippet}" — chat, drop a 1 if that was pure skill!` : `Okay, I actually respect that play. Don't let it go to your head though.`
      );
    } else if (/(died|dead|choke|lag|bug|lost|fail|rip)/.test(low)) {
      candidates.push(
        persona.id === 'nova' ? `Wait, what happened there? "${snippet}" — run it back!` : `I'm not saying it was a skill issue, but chat definitely saw that.`
      );
    } else if (/(boss|fight|round|level|next|ready)/.test(low)) {
      candidates.push(
        persona.id === 'nova' ? `Locked in! Chat: 1 if we clear this, 2 if chaos wins.` : `Big talk before the fight—let's see if the plan survives 10 seconds.`
      );
    } else {
      candidates.push(
        persona.id === 'nova' ? `Wait, "${snippet}" — tell chat the real story behind that!` : `Hold on, "${snippet}"? Chat, do we actually believe that?`
      );
    }
    const fresh = candidates.find((c) => c !== lastAiText);
    if (fresh) return fresh;
  }

  const realMsgs = state.messages.filter((m) => !m.isAI);
  const lastViewer = realMsgs[realMsgs.length - 1];
  if (lastViewer && Date.now() - lastViewer.ts < 60000) {
    const vOptions = persona.id === 'nova'
      ? [
          `Hey ${lastViewer.user} on ${lastViewer.platform}! Good to see you here—what do you think of this run so far?`,
          `Yo ${lastViewer.user}! Appreciate you hanging out in ${lastViewer.platform} chat today.`
        ]
      : [
          `${lastViewer.user} speaks the truth! Chat, drop a 1 if you agree with ${lastViewer.user}.`,
          `${lastViewer.user} calling it how it is—who else is backing that?`
        ];
    const picked = vOptions.find((c) => c !== lastAiText);
    if (picked) return picked;
  }
  const pool = DEMO_LINES[persona.id];
  for (let i = 0; i < pool.length; i += 1) {
    const line = pool[(state.demoIdx + i) % pool.length];
    if (line !== lastAiText) {
      state.demoIdx += i + 1;
      return line;
    }
  }
  state.demoIdx += 1;
  return pool[0];
}

let aiBusy = false;
async function triggerAiBanter({ force = false, personaId = null, prompt = '' } = {}) {
  if (config.ai.paused && !force) return { skipped: true, reason: 'AI Crew is paused' };
  if (aiBusy) return { skipped: true, reason: 'AI Crew is still answering' };
  const cooldownMs = Number(config.ai.cooldownSec || 20) * 1000;
  if (!force && Date.now() - state.lastAiTriggerAt < cooldownMs) return { skipped: true, reason: 'Cooldown active' };

  const keys = Object.keys(PERSONAS);
  const chosenKey = Object.hasOwn(PERSONAS, String(personaId)) ? personaId : keys[state.nextPersonaIdx % keys.length];
  state.nextPersonaIdx += 1;
  const persona = PERSONAS[chosenKey];

  aiBusy = true;
  state.lastAiTriggerAt = Date.now(); // set before asking, so a broken service is not called again every 5 seconds
  let reply = null, error = null;
  try {
    reply = await askAiService(persona, buildContextPrompt(prompt));
    if (!reply && config.ai.provider !== 'demo') error = 'The AI service sent an empty answer';
  } catch (err) {
    error = err?.name === 'TimeoutError' ? 'The AI service took longer than 20 seconds' : err?.cause?.code === 'ECONNREFUSED' ? 'The AI service is not running' : redactSecrets(err?.message);
  } finally { aiBusy = false; }
  if (error !== state.aiError) {
    state.aiError = error;
    if (error) notify('warn', `${error}. Using the built-in reactor for now.`);
    broadcast('ai_config', maskedState().ai);
  }
  const entry = pushMessage({
    platform: 'ai',
    user: persona.name,
    text: reply || builtInReply(persona),
    isAI: true,
    persona: { id: persona.id, role: persona.role, color: persona.color }
  });
  return { skipped: false, message: entry, warning: error };
}

// ---------- Live chat ----------
function setSsn(patch) { Object.assign(state.ssn, patch); broadcast('ssn_state', state.ssn); }
const chat = createChatBridges({
  onMessage: pushMessage,
  onAlert: pushAlert,
  onStatus(name, { connected, error }) {
    Object.assign(state.chatBridge, { [`${name}Connected`]: connected, [`${name}Error`]: error });
    broadcast('chat_bridge', state.chatBridge);
  },
  onViewers(name, count) {
    if (state.viewers[name] === count) return;
    state.viewers[name] = count;
    state.viewers.total = state.viewers.twitch + state.viewers.kick + state.viewers.youtube;
    broadcast('viewers_state', state.viewers);
  }
});
const CHAT = {
  twitch: { clean: (b) => String(b.channel || '').trim().replace(/^(https?:\/\/)?(www\.)?twitch\.tv\//i, '').replace(/^[#@]/, '').toLowerCase(), ok: (v) => /^[a-z0-9_]{1,32}$/.test(v), start: (v) => chat.twitch(v), field: 'twitchChannel', error: 'Valid Twitch channel name required' },
  kick: { clean: (b) => String(b.channel || '').trim().replace(/^(https?:\/\/)?(www\.)?kick\.com\//i, '').replace(/^@/, '').toLowerCase(), ok: (v) => /^[a-z0-9_-]{1,40}$/.test(v), start: (v) => chat.kick(v), field: 'kickChannel', error: 'Valid Kick channel name required' },
  youtube: { clean: (b) => { const y = parseYouTubeInput(b.videoId); return y ? y.videoId || y.handle : ''; }, ok: Boolean, start: (v) => chat.youtube(parseYouTubeInput(v)), field: 'youtubeVideoId', error: 'Enter a YouTube live link, video ID or @channel name' }
};
function connectChat(name, body) {
  const c = CHAT[name];
  const value = c.clean(body);
  if (!c.ok(value)) throw httpError(400, c.error);
  config.channels[name] = value;
  config.chatAuto[name] = true;
  saveConfig(config);
  Object.assign(state.chatBridge, { [c.field]: value, [`${name}Connected`]: false, [`${name}Error`]: null });
  c.start(value);
  return state.chatBridge;
}
function disconnectChat(name) {
  if (config.chatAuto[name]) { config.chatAuto[name] = false; saveConfig(config); }
  chat.stop(name);
  return state.chatBridge;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) { chunks.length = 0; reject(httpError(413, 'Body too large')); req.resume(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
        resolve(body);
      } catch {
        reject(httpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function serveFile(res, filePath) {
  const ext = path.extname(filePath);
  const mime = ext === '.html' ? 'text/html; charset=utf-8'
    : ext === '.css' ? 'text/css; charset=utf-8'
      : ext === '.js' ? 'application/javascript; charset=utf-8'
        : 'text/plain';
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "frame-ancestors 'self'" });
    res.end(buf);
  });
}

// Monitors and open windows. Aware of each screen's own scaling, so a 4K screen at 150% is reported as 4K and matches what OBS sees.
const WINDOWS_PS = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -Name D -Namespace W -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);'; [void][W.D]::SetThreadDpiAwarenessContext([IntPtr](-4)); Add-Type -AssemblyName System.Windows.Forms; $m = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object { @{ name=$_.DeviceName; x=$_.Bounds.X; y=$_.Bounds.Y; width=$_.Bounds.Width; height=$_.Bounds.Height; primary=$_.Primary } }); $w = @(Get-Process | Where-Object { $_.ProcessName -ne 'TextInputHost' -and $_.MainWindowTitle -and $_.MainWindowTitle.Trim().Length -gt 0 } | Select-Object -First 25 | ForEach-Object { @{ process=$_.ProcessName; title=$_.MainWindowTitle } }); @{ monitors=$m; windows=$w } | ConvertTo-Json -Compress";
let winInfo = { ts: 0, promise: null };
function windowsInfo(force = false) {
  if (!force && winInfo.promise && Date.now() - winInfo.ts < 15000) return winInfo.promise;
  winInfo = {
    ts: Date.now(),
    promise: new Promise((resolve) => {
      execFile('powershell', ['-NoProfile', '-Command', WINDOWS_PS], { timeout: 8000, windowsHide: true, encoding: 'utf8' }, (_err, stdout) => {
        try {
          const j = JSON.parse(stdout);
          const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
          resolve({ monitors: list(j.monitors), windows: list(j.windows) });
        } catch { resolve({ monitors: [], windows: [] }); }
      });
    })
  };
  return winInfo.promise;
}
async function detectPrimaryDisplay() {
  const { monitors } = await windowsInfo();
  const m = monitors.find((x) => x.primary) || monitors[0];
  return m ? { width: m.width, height: m.height } : { width: 1920, height: 1080 };
}

async function runUploadSpeedTest() {
  try {
    const payload = Buffer.alloc(1500 * 1024); // 1.5 MB test upload
    const t0 = performance.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('https://speed.cloudflare.com/__up', {
      method: 'POST',
      body: payload,
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const sec = Math.max(0.05, (performance.now() - t0) / 1000);
    const mbps = Number(((payload.length * 8) / (sec * 1_000_000)).toFixed(1));
    return { uploadMbps: mbps, tested: true };
  } catch {
    return { uploadMbps: null, tested: false };
  }
}

// Only this app's own pages may talk to the server. The host check stops a website that points its own name at 127.0.0.1.
const LOCAL_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const originAllowed = (o) => LOCAL_HOSTS.has(String(o).replace(/^http:\/\//, ''));

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`); } catch { return sendJson(res, 400, { error: 'Bad address' }); }
  if (!LOCAL_HOSTS.has(req.headers.host)) return sendJson(res, 403, { error: 'Forbidden host' });
  if (req.headers.origin && !originAllowed(req.headers.origin)) return sendJson(res, 403, { error: 'Forbidden cross-origin request' });
  if (req.headers['sec-fetch-site'] === 'cross-site' && url.pathname.startsWith('/api/')) return sendJson(res, 403, { error: 'Forbidden cross-site request' }); // image tags on other websites send no Origin
  try {
    if (req.method === 'GET' && url.pathname === '/') return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
    if (req.method === 'GET' && url.pathname === '/styles.css') return serveFile(res, path.join(PUBLIC_DIR, 'styles.css'));
    if (req.method === 'GET' && url.pathname === '/app.js') return serveFile(res, path.join(PUBLIC_DIR, 'app.js'));
    if (req.method === 'GET' && (url.pathname === '/overlay' || url.pathname === '/overlay.html')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'overlay.html'));
    }
    if (req.method === 'GET' && (url.pathname === '/overlay/ai' || url.pathname === '/overlay-ai.html')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'overlay-ai.html'));
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return sendJson(res, 200, maskedState());
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        app: 'livegoblin',
        port: PORT,
        streaming: state.obs.streaming || state.standalone.active,
        recording: state.obs.recording,
        memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        uptimeSec: Math.round(process.uptime()),
        obsInstalled: Boolean(resolveObsPath()),
        portableObsInstalled: fs.existsSync(PORTABLE_OBS_EXE),
        systemObsInstalled: fs.existsSync(SYSTEM_OBS_EXE),
        obsConnected: state.obs.connected,
        scenesCount: state.obs.scenes.length,
        sourcesCount: state.obs.sources.length,
        audioInputsCount: state.obs.audioInputs.length,
        micRunning: state.mic.running,
        micStatus: state.mic.status,
        ssnConnected: state.ssn.connected,
        multistreamActive: state.multistream.active,
        standaloneActive: state.standalone.active,
        standaloneEngine: `ddagrab-${bestEncoder}`,
        bestEncoder,
        availableEncoders,
        ffmpegAvailable: state.multistream.ffmpegAvailable,
        aiProvider: config.ai.provider,
        dualOutput: config.preferences.dualOutput,
        gameMode: Boolean(config.preferences.gameMode)
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/runtime/status') {
      return sendJson(res, 200, {
        ...state.runtime,
        portableObsInstalled: fs.existsSync(PORTABLE_OBS_EXE),
        systemObsInstalled: fs.existsSync(SYSTEM_OBS_EXE)
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/runtime/install-obs') {
      startObsRuntimeInstall();
      return sendJson(res, 200, state.runtime);
    }
    if (req.method === 'GET' && url.pathname === '/api/setup/status') {
      return execFile('python', ['-c', "import sys, importlib.util as u; sys.exit(0 if all(u.find_spec(m) for m in ('faster_whisper', 'sounddevice')) else 1)"], { timeout: 8000, windowsHide: true }, (err) => {
        sendJson(res, 200, {
          micDepsReady: !err,
          installingMic: state.setup.installingMic,
          setupStatus: state.setup.status,
          setupMessage: state.setup.message,
          ffmpegAvailable: state.multistream.ffmpegAvailable,
          portableObsInstalled: fs.existsSync(PORTABLE_OBS_EXE),
          systemObsInstalled: fs.existsSync(SYSTEM_OBS_EXE)
        });
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/setup/install-mic') {
      if (micInstallProc) return sendJson(res, 200, state.setup);
      state.setup = { installingMic: true, status: 'installing', message: 'Installing faster-whisper & sounddevice...' };
      broadcast('setup_state', state.setup);
      micInstallProc = spawn('python', ['-m', 'pip', 'install', 'faster-whisper', 'sounddevice'], { cwd: DATA_DIR, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let lastLine = '';
      const onOut = (chunk) => {
        const lines = chunk.toString().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (lines.length) {
          lastLine = lines[lines.length - 1].slice(0, 120);
          state.setup.message = lastLine;
          broadcast('setup_state', state.setup);
        }
      };
      micInstallProc.stdout.on('data', onOut);
      micInstallProc.stderr.on('data', onOut);
      micInstallProc.on('error', (err) => {
        micInstallProc = null;
        state.setup = { installingMic: false, status: 'error', message: err?.message || 'Python/pip not found' };
        broadcast('setup_state', state.setup);
      });
      micInstallProc.on('close', (code) => {
        micInstallProc = null;
        state.setup = {
          installingMic: false,
          status: code === 0 ? 'ready' : 'error',
          message: code === 0 ? 'AI Mic Engine installed & ready!' : (lastLine || `pip exited with code ${code}`)
        };
        broadcast('setup_state', state.setup);
      });
      return sendJson(res, 200, state.setup);
    }
    if (req.method === 'GET' && url.pathname === '/api/devices/detect') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      if (!forceRefresh && devicesCache.data && Date.now() - devicesCache.ts < 15000) {
        return sendJson(res, 200, devicesCache.data);
      }
      const dshowP = new Promise((resolve) => {
        execFile(FFMPEG, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { timeout: 6000, windowsHide: true, encoding: 'utf8' }, (_err, _stdout, stderr) => {
          const videoDevices = [];
          const audioDevices = [];
          for (const line of String(stderr || '').split(/\r?\n/)) {
            const vm = line.match(/"([^"]+)"\s+\(video\)/);
            if (vm && !videoDevices.includes(vm[1])) videoDevices.push(vm[1]);
            const am = line.match(/"([^"]+)"\s+\(audio\)/);
            if (am && !audioDevices.includes(am[1])) audioDevices.push(am[1]);
          }
          resolve({ videoDevices, audioDevices });
        });
      });
      const [dshow, win] = await Promise.all([dshowP, windowsInfo(forceRefresh)]);
      const payload = { ...win, ...dshow };
      devicesCache = { ts: Date.now(), data: payload };
      return sendJson(res, 200, payload);
    }
    if (req.method === 'GET' && url.pathname === '/api/obs/plugins') {
      const dirs = [
        'C:\\Program Files\\obs-studio\\obs-plugins\\64bit',
        path.join(process.env.APPDATA || '', 'obs-studio', 'plugins')
      ];
      const found = new Set();
      for (const d of dirs) {
        try {
          if (fs.existsSync(d)) {
            for (const entry of fs.readdirSync(d)) found.add(entry.toLowerCase());
          }
        } catch {}
      }
      const has = (needle) => [...found].some((f) => f.includes(needle));
      return sendJson(res, 200, {
        obsMultiRtmp: has('multi-rtmp'),
        aitumMultistream: has('aitum-multistream'),
        aitumVertical: has('vertical-canvas')
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/destinations') {
      const body = await readJsonBody(req);
      const platform = cleanPlatform(body.platform, 'custom');
      const serverUrl = String(body.server || '').trim();
      const key = String(body.key || '').trim();
      const name = String(body.name || platform.toUpperCase()).trim().slice(0, 32);
      if (!isValidRtmpUrl(serverUrl) || !isValidStreamKey(key)) {
        return sendJson(res, 400, { error: 'Valid rtmp:// or rtmps:// URL and stream key (no spaces, quotes or | [ ] \\) are required.' });
      }
      const dest = {
        id: String(body.id || `${platform}-${Date.now().toString(36)}`).slice(0, 60),
        name,
        platform,
        server: serverUrl,
        key,
        vertical: Boolean(body.vertical),
        enabled: body.enabled !== false
      };
      const idx = config.destinations.findIndex((d) => d.id === dest.id);
      if (idx >= 0) config.destinations[idx] = dest;
      else config.destinations.push(dest);
      saveConfig(config);
      const masked = maskDestinations(config.destinations);
      broadcast('destinations', masked);
      return sendJson(res, 200, { ok: true, destinations: masked });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/destinations/toggle') {
      const body = await readJsonBody(req);
      const dest = config.destinations.find((d) => d.id === body.id);
      if (!dest) return sendJson(res, 404, { error: 'Destination not found' });
      if (body.vertical !== undefined) dest.vertical = Boolean(body.vertical);
      else dest.enabled = !dest.enabled;
      saveConfig(config);
      const masked = maskDestinations(config.destinations);
      broadcast('destinations', masked);
      return sendJson(res, 200, { ok: true, destinations: masked });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/destinations/delete') {
      const body = await readJsonBody(req);
      config.destinations = config.destinations.filter((d) => d.id !== body.id);
      saveConfig(config);
      const masked = maskDestinations(config.destinations);
      broadcast('destinations', masked);
      return sendJson(res, 200, { ok: true, destinations: masked });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/test') {
      const body = await readJsonBody(req);
      const targets = Array.isArray(body.targets) && body.targets.length
        ? body.targets
        : config.destinations.filter((d) => d.enabled && d.server);
      if (!targets.length) {
        return sendJson(res, 400, { error: 'Add and enable at least one destination to test.' });
      }
      const results = await Promise.all(targets.map((t) => new Promise((resolve) => {
        const srv = String(t.server || '').trim();
        const name = String(t.name || t.platform || 'RTMP').slice(0, 32);
        if (!isValidRtmpUrl(srv)) {
          return resolve({ name, server: srv, reachable: false, latencyMs: null, error: 'Invalid RTMP URL' });
        }
        try {
          const u = new URL(srv);
          const port = Number(u.port || (u.protocol === 'rtmps:' ? 443 : 1935));
          const t0 = Date.now();
          const sock = net.createConnection({ host: u.hostname, port });
          sock.setTimeout(3000);
          sock.once('connect', () => {
            const latencyMs = Date.now() - t0;
            sock.destroy();
            resolve({ name, server: srv, host: u.hostname, port, reachable: true, latencyMs });
          });
          sock.once('timeout', () => { sock.destroy(); resolve({ name, server: srv, reachable: false, latencyMs: null, error: 'Timed out' }); });
          sock.once('error', (err) => { sock.destroy(); resolve({ name, server: srv, reachable: false, latencyMs: null, error: err?.code || 'Connect failed' }); });
        } catch {
          resolve({ name, server: srv, reachable: false, latencyMs: null, error: 'Invalid URL' });
        }
      })));
      const relayPort1935Free = await isPortFree(1935);
      return sendJson(res, 200, {
        ok: true,
        allReachable: results.every((r) => r.reachable),
        ffmpegAvailable: state.multistream.ffmpegAvailable,
        relayPort1935Free,
        results
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/start') return sendJson(res, 200, await startMultistream());
    if (req.method === 'POST' && url.pathname === '/api/multistream/stop') {
      await stopObsStream();
      return sendJson(res, 200, state.multistream);
    }
    if (req.method === 'POST' && url.pathname === '/api/standalone/start') {
      const body = await readJsonBody(req);
      const active = config.destinations.filter((d) => d.enabled && isValidRtmpUrl(d.server) && isValidStreamKey(d.key));
      if (active.length === 0) return sendJson(res, 400, { error: 'Add and enable at least one destination first.' });
      if (active.some((d) => d.vertical)) return sendJson(res, 400, { error: 'The phone 9:16 format needs the studio engine. Pick it under Multistream > Streaming Engine, or set the platform to Wide.' });
      return sendJson(res, 200, await goLive(async (check) => {
      if (!(await hasFfmpeg())) throw httpError(400, 'Direct GPU streaming needs FFmpeg, which was not found on this PC.');
      const saved = config.output;
      const resStr = /^\d{3,4}x\d{3,4}$/.test(String(body.resolution || '')) ? String(body.resolution) : saved ? `${saved.outputWidth}x${saved.outputHeight}` : '1920x1080';
      const [w, h] = resStr.split('x').map(Number);
      const fps = Math.max(24, Math.min(120, Number(body.fps || saved?.fps) || 60));
      const bitrateKbps = Math.max(1500, Math.min(50000, Number(body.bitrateKbps || saved?.bitrateKbps) || recommendedBitrateKbps(h, fps)));
      const encoder = [body.encoder, saved?.encoder].find((e) => availableEncoders.includes(e)) || bestEncoder;
      const audioDevice = String(body.audioDevice || '').replace(/["\r\n]/g, '').trim();
      const disp = await detectPrimaryDisplay();
      const nativeMatch = encoder === 'h264_nvenc' && w === disp.width && h === disp.height;
      const filterGraph = nativeMatch
        ? `ddagrab=framerate=${fps}:draw_mouse=1[v]`
        : `ddagrab=framerate=${fps}:draw_mouse=1,hwdownload,format=bgra,scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=${w}:${h}:-1:-1,format=yuv420p[v]`;
      check();
      const proc = runFfmpeg([
        ...(audioDevice ? ['-f', 'dshow', '-i', `audio=${audioDevice}`] : ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000']),
        '-filter_complex', filterGraph,
        '-map', '[v]', '-map', '0:a',
        ...videoEncoder(encoder, bitrateKbps, fps),
        '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
        '-flags', '+global_header',
        ...teeOutput(active)
      ], active, (p) => {
        if (standaloneProc !== p) return; // stopped on purpose, or replaced by a newer stream
        standaloneProc = null;
        endStandalone(state.standalone.active ? `The direct GPU stream stopped: ${lastLine(p)}` : null);
      });
      standaloneProc = proc;
      for (let i = 0; i < 10 && !proc.done; i += 1) await sleep(200); // a wrong device, driver or address shows up right away
      if (proc.done) throw httpError(500, `The stream could not start: ${lastLine(proc)}`);
      if (allInTrouble(active)) { standaloneProc = null; stopFfmpeg(proc); throw httpError(502, NO_CONNECT); }
      check();
      state.multistream.live = active.map((d) => d.id);
      liveSince = Date.now();
      broadcast('multistream_state', state.multistream);
      state.standalone = { active: true, targetsCount: active.length, resolution: resStr, fps, encoder, audioDevice, startedAt: Date.now(), lastError: null };
      broadcast('standalone_state', state.standalone);
      return state.standalone;
      }));
    }
    if (req.method === 'POST' && url.pathname === '/api/standalone/stop') {
      liveRun += 1;
      endStandalone(null);
      return sendJson(res, 200, state.standalone);
    }
    if (req.method === 'GET' && url.pathname === '/api/system/display') {
      return sendJson(res, 200, await detectPrimaryDisplay());
    }
    if (req.method === 'GET' && url.pathname === '/api/wizard/auto-optimize') {
      const cpus = os.cpus() || [];
      const [display, netSpeed] = await Promise.all([detectPrimaryDisplay(), runUploadSpeedTest(), encodersReady]);
      const nvenc = availableEncoders.includes('h264_nvenc');
      const uploadMbps = netSpeed.uploadMbps ?? 12;
      let resolution = '1920x1080';
      let fps = 60;
      let bitrateKbps = 6000;
      if (uploadMbps < 8) {
        resolution = '1280x720';
        fps = 30;
        bitrateKbps = 3000;
      } else if (uploadMbps < 14) {
        resolution = '1920x1080';
        fps = 60;
        bitrateKbps = 5500;
      }
      const maxPlatforms = Math.max(1, Math.min(4, Math.floor((uploadMbps * 700) / bitrateKbps))) // keeps 30% of the upload free;
      const encoder = bestEncoder;
      const engineMode = 'obs';
      return sendJson(res, 200, {
        hardware: {
          cpuModel: (cpus[0]?.model || 'Unknown CPU').trim(),
          cpuCores: cpus.length,
          ramGb: Math.round(os.totalmem() / (1024 ** 3)),
          display: `${display.width}x${display.height}`,
          nvenc,
          bestEncoder,
          availableEncoders,
          obsAvailable: Boolean(resolveObsPath())
        },
        network: netSpeed,
        recommendation: {
          resolution,
          fps,
          bitrateKbps,
          encoder,
          maxPlatforms,
          engineMode
        }
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/wizard/apply') {
      const body = await readJsonBody(req);
      if (body.engineMode && ['standalone', 'obs'].includes(body.engineMode)) {
        config.preferences.engineMode = body.engineMode;
      }
      if (body.resolution) {
        const [outputWidth, outputHeight] = String(body.resolution).split('x');
        await setOutput({ outputWidth, outputHeight, fps: body.fps, bitrateKbps: body.bitrateKbps, encoder: body.encoder });
        if (!standaloneProc) Object.assign(state.standalone, { resolution: `${config.output.outputWidth}x${config.output.outputHeight}`, fps: config.output.fps, encoder: config.output.encoder });
      }
      config.preferences.wizardCompleted = true;
      saveConfig(config);
      broadcast('preferences', config.preferences);
      broadcast('standalone_state', state.standalone);
      return sendJson(res, 200, { ok: true, preferences: config.preferences, standalone: state.standalone });
    }

    if (req.method === 'POST' && url.pathname === '/api/obs/launch') return sendJson(res, 200, await launchObsBackend());
    if (req.method === 'POST' && url.pathname === '/api/obs/connect') {
      const body = await readJsonBody(req);
      const target = String(body.url || engine.url || config.obsUrl).trim();
      if (!/^wss?:\/\/[^\s/]+/i.test(target)) return sendJson(res, 400, { error: 'The address must start with ws:// or wss://' });
      if (busyInObs()) return sendJson(res, 409, { error: BUSY });
      manualDisconnect = false;
      await bootPromise;
      if (!body.url && !body.password && !config.obsManual) { // nothing typed in: use the built-in engine
        await ensureEngineReady({ force: true });
        return sendJson(res, state.obs.connected ? 200 : 502, state.obs.connected ? state.obs : { ...state.obs, error: state.obs.lastError });
      }
      if (state.obs.connected) await obs.disconnect();
      const password = body.password || (target === engine.url ? engine.password : target === config.obsUrl ? config.obsPassword : '');
      const ok = await connectObs({ url: target, password });
      if (ok && target !== engine.url) { // remember an address only when it worked
        engine = { kind: 'manual', url: target, password, encoder: null };
        Object.assign(config, { obsUrl: target, obsPassword: password, obsManual: true });
        saveConfig(config);
      }
      broadcastObs();
      return sendJson(res, ok ? 200 : 502, ok ? state.obs : { ...state.obs, error: state.obs.lastError });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/disconnect') {
      if (busyInObs()) return sendJson(res, 409, { error: BUSY });
      manualDisconnect = true;
      await obs.disconnect();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/shutdown') {
      await shutdown();
      sendJson(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 50);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/scene') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call(state.obs.studioMode ? 'SetCurrentPreviewScene' : 'SetCurrentProgramScene', { sceneName: body.sceneName });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/scene/create') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const sceneName = String(body.sceneName || '').trim();
      if (!sceneName) return sendJson(res, 400, { error: 'Scene name required' });
      try {
        await obs.call('CreateScene', { sceneName });
      } catch (err) {
        if (/already exists/i.test(err?.message || '')) {
          return sendJson(res, 400, { error: 'Scene already exists' });
        }
        return sendJson(res, 400, { error: err?.message || 'Failed to create scene' });
      }
      await obs.call('SetCurrentProgramScene', { sceneName });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/scene/starter') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      return sendJson(res, 200, await createStarterScenes());
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/transition') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      if (body.transitionName) await obs.call('SetCurrentSceneTransition', { transitionName: body.transitionName });
      if (body.durationMs) await obs.call('SetCurrentSceneTransitionDuration', { transitionDuration: Number(body.durationMs) });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source/add') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const sourceName = await addSource(body);
      return sendJson(res, 200, { ...state.obs, added: sourceName });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source/file') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const { kind, label, file } = await saveMedia(req, String(url.searchParams.get('name') || ''));
      const settings = kind === 'image' ? { file } : { local_file: file };
      return sendJson(res, 200, { added: await addSource({ kind, sourceName: label, settings }) });
    }
    if (req.method === 'GET' && url.pathname === '/api/obs/source/fields') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      return sendJson(res, 200, await sourceFields(url.searchParams.get('name') || ''));
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source/edit') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await editSource(body);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && ['/api/obs/scene/rename', '/api/obs/scene/remove'].includes(url.pathname)) {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const sceneName = String(body.sceneName || '');
      if (url.pathname.endsWith('rename')) {
        const newSceneName = String(body.newName || '').trim().slice(0, 80);
        if (!newSceneName) return sendJson(res, 400, { error: 'Scene name required' });
        if (state.obs.scenes.includes(newSceneName)) return sendJson(res, 400, { error: 'That name is already used.' });
        await obs.call('SetSceneName', { sceneName, newSceneName });
      } else {
        if (state.obs.scenes.length < 2) return sendJson(res, 400, { error: 'You need at least one scene.' });
        if (sceneName === state.obs.currentScene && state.obs.streaming) return sendJson(res, 400, { error: 'Viewers see this scene now. Switch to another scene first.' });
        await removeScene(sceneName);
      }
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (url.pathname === '/api/obs/recordings') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const { recordDirectory } = await obs.call('GetRecordDirectory');
      if (req.method === 'GET') return sendJson(res, 200, { folder: recordDirectory });
      const { folder } = await readJsonBody(req);
      if (folder === undefined) { // open it
        fs.mkdirSync(recordDirectory, { recursive: true });
        spawn('explorer.exe', [path.normalize(recordDirectory)], { stdio: 'ignore' }).on('error', () => {});
        return sendJson(res, 200, { ok: true });
      }
      const dir = String(folder).trim();
      if (!path.isAbsolute(dir)) return sendJson(res, 400, { error: 'Type a full folder path, for example D:\\Recordings' });
      try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); } catch { return sendJson(res, 400, { error: 'LiveGoblin cannot save files in that folder.' }); }
      await obs.call('SetRecordDirectory', { recordDirectory: dir });
      return sendJson(res, 200, { folder: dir });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source-toggle') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('SetSceneItemEnabled', {
        sceneName: body.sceneName || state.obs.currentScene,
        sceneItemId: Number(body.sceneItemId),
        sceneItemEnabled: Boolean(body.enabled)
      });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source-lock') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('SetSceneItemLocked', {
        sceneName: body.sceneName || state.obs.currentScene,
        sceneItemId: Number(body.sceneItemId),
        sceneItemLocked: Boolean(body.locked)
      });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source-remove') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('RemoveSceneItem', {
        sceneName: body.sceneName || state.obs.currentScene,
        sceneItemId: Number(body.sceneItemId)
      });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/audio/mute') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('ToggleInputMute', { inputName: body.inputName });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source/transform') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await transformSource(body);
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source/reorder') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('SetSceneItemIndex', {
        sceneName: body.sceneName || state.obs.currentScene,
        sceneItemId: Number(body.sceneItemId),
        sceneItemIndex: Math.max(0, Number(body.sceneItemIndex || 0))
      });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/audio/filter') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const presets = {
        rnnoise: { name: 'LiveGoblin RNNoise', kind: 'noise_suppress_filter_v2', settings: { method: 'rnnoise' } },
        limiter: { name: 'LiveGoblin Limiter', kind: 'limiter_filter', settings: { threshold: -3.0, release_time: 60 } },
        gain: { name: 'LiveGoblin +6dB', kind: 'gain_filter', settings: { db: 6.0 } }
      };
      const spec = presets[body.preset];
      if (!spec) return sendJson(res, 400, { error: 'Unknown audio filter preset' });
      try {
        await obs.call('CreateSourceFilter', {
          sourceName: body.inputName,
          filterName: spec.name,
          filterKind: spec.kind,
          filterSettings: spec.settings
        });
      } catch (err) {
        if (/already exists/i.test(err?.message || '')) {
          await obs.call('SetSourceFilterEnabled', { sourceName: body.inputName, filterName: spec.name, filterEnabled: true });
        } else {
          return sendJson(res, 400, { error: err?.message || 'Filter failed' });
        }
      }
      return sendJson(res, 200, { ok: true, filter: spec.name });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/replay/toggle') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      try {
        const { outputActive } = await obs.call('ToggleReplayBuffer');
        if (outputActive) await reallyStarted('GetReplayBufferStatus', 'Replay');
        await refreshObsState();
        return sendJson(res, 200, { ...state.obs, replayActive: outputActive });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || 'Replay buffer not enabled in OBS Output settings' });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/replay/save') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      try {
        await obs.call('SaveReplayBuffer');
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || 'Start Replay Buffer first' });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/audio/volume') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const mul = Math.max(0, Math.min(1, Number(body.volumeMul ?? 1)));
      if (!Number.isFinite(mul)) return sendJson(res, 400, { error: 'The volume must be a number.' });
      await obs.call('SetInputVolume', { inputName: body.inputName, inputVolumeMul: mul });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'GET' && url.pathname === '/api/obs/settings') {
      if (!state.obs.connected) return sendJson(res, 200, { connected: false });
      const [video, stream] = await Promise.all([
        obs.call('GetVideoSettings'),
        obs.call('GetStreamServiceSettings')
      ]);
      return sendJson(res, 200, {
        connected: true,
        video: {
          baseWidth: video.baseWidth,
          baseHeight: video.baseHeight,
          outputWidth: video.outputWidth,
          outputHeight: video.outputHeight,
          fps: Math.round((video.fpsNumerator || 60) / (video.fpsDenominator || 1))
        },
        output: config.output,
        stream: {
          serviceType: stream.streamServiceType,
          server: stream.streamServiceSettings?.server || '',
          hasKey: Boolean(stream.streamServiceSettings?.key)
        }
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/settings/video') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const preset = Object.hasOwn(VIDEO_PRESETS, String(body.preset)) ? VIDEO_PRESETS[body.preset] : null;
      if (!preset && !(body.outputWidth && body.outputHeight)) return sendJson(res, 400, { error: 'Provide a valid preset or custom scaling dimensions.' });
      const settings = await setOutput(preset ? { ...preset, fps: preset.fpsNumerator } : body);
      return sendJson(res, 200, { ok: true, settings, recommendedBitrateKbps: settings.bitrateKbps });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/settings/stream') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const srv = String(body.server || '').trim();
      const key = String(body.key || '').trim();
      if (!isValidRtmpUrl(srv) || !isValidStreamKey(key)) {
        return sendJson(res, 400, { error: 'Invalid RTMP server URL or stream key.' });
      }
      await obs.call('SetStreamServiceSettings', {
        streamServiceType: 'rtmp_custom',
        streamServiceSettings: { server: srv, key }
      });
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/obs/preview') {
      const targetScene = url.searchParams.get('scene') || state.obs.currentScene;
      if (!state.obs.connected || !targetScene) return sendJson(res, 200, { imageData: null });
      try {
        const shot = await obs.call('GetSourceScreenshot', {
          sourceName: targetScene,
          imageFormat: 'jpeg',
          imageWidth: 854,
          imageCompressionQuality: 60
        });
        return sendJson(res, 200, { imageData: shot.imageData || null });
      } catch {
        return sendJson(res, 200, { imageData: null });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/obs/diagnostics') {
      let previewLatencyMs = null;
      if (state.obs.connected && state.obs.currentScene) {
        const t0 = Date.now();
        try {
          await obs.call('GetSourceScreenshot', {
            sourceName: state.obs.currentScene,
            imageFormat: 'jpeg',
            imageWidth: 854,
            imageCompressionQuality: 60
          });
          previewLatencyMs = Date.now() - t0;
        } catch {}
      }
      return sendJson(res, 200, {
        connected: state.obs.connected,
        fps: state.obs.fps || 0,
        frameTimeMs: state.obs.frameTimeMs || 0,
        cpuUsage: state.obs.cpuUsage || 0,
        skippedFrames: state.obs.skippedFrames || 0,
        currentScene: state.obs.currentScene,
        scenesCount: (state.obs.scenes || []).length,
        sourcesCount: (state.obs.sources || []).length,
        audioInputsCount: (state.obs.audioInputs || []).length,
        previewLatencyMs
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/studio-mode') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('SetStudioModeEnabled', { studioModeEnabled: Boolean(body.enabled) });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/studio-transition') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('TriggerStudioModeTransition');
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/action') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const actionMap = {
        toggleStream: 'ToggleStream',
        toggleRecord: 'ToggleRecord',
        toggleVirtualCam: 'ToggleVirtualCam'
      };
      const cmd = Object.hasOwn(actionMap, String(body.action)) && actionMap[body.action];
      if (!cmd) return sendJson(res, 400, { error: 'Unknown OBS action' });
      if (body.action === 'toggleStream') {
        if (state.obs.streaming) { await stopObsStream(); return sendJson(res, 200, state.obs); }
        const { streamServiceSettings: svc } = await obs.call('GetStreamServiceSettings');
        if (!svc?.key && !svc?.bearer_token) return sendJson(res, 400, { error: 'No stream key yet. Add a platform in the Multistream tab.' });
        await goLive(startObsStream);
        await refreshObsStats();
      } else {
        const { outputActive } = await obs.call(cmd);
        if (outputActive && body.action === 'toggleRecord') await reallyStarted('GetRecordStatus', 'Recording');
      }
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/hub/preferences') {
      const body = await readJsonBody(req);
      if (body.confirmGoLive !== undefined) config.preferences.confirmGoLive = Boolean(body.confirmGoLive);
      if (body.autoRecordOnLive !== undefined) config.preferences.autoRecordOnLive = Boolean(body.autoRecordOnLive);
      if (body.dualOutput !== undefined) config.preferences.dualOutput = Boolean(body.dualOutput);
      if (body.engineMode && ['standalone', 'obs'].includes(body.engineMode)) config.preferences.engineMode = body.engineMode;
      if (body.wizardCompleted !== undefined) config.preferences.wizardCompleted = Boolean(body.wizardCompleted);
      if (body.gameMode !== undefined) {
        config.preferences.gameMode = Boolean(body.gameMode);
        resetStatsTimer();
      }
      if (PHONE_LAYOUTS.includes(body.phoneLayout)) config.preferences.phoneLayout = body.phoneLayout;
      saveConfig(config);
      broadcast('preferences', config.preferences);
      refreshObsState();
      return sendJson(res, 200, config.preferences);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const body = await readJsonBody(req);
      const platform = body.platform || body.type || 'chat';
      const user = body.user || body.chatname || 'Viewer';
      const text = body.text || body.chatmessage || '';
      const eventType = alertType(body.event || body.eventType);
      if (eventType) {
        const alert = pushAlert({ type: eventType, platform, user, detail: text || eventType });
        return sendJson(res, 200, { ok: true, alert });
      }
      const entry = pushMessage({ platform, user, text, isAI: Boolean(body.isAI) });
      return sendJson(res, 200, { ok: true, message: entry });
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/pin') {
      const body = await readJsonBody(req);
      state.pinnedMessage = body && body.text ? {
        id: String(body.id || `pin-${Date.now()}`).slice(0, 60),
        platform: cleanPlatform(body.platform, 'chat'),
        user: String(body.user || 'Viewer').slice(0, 40),
        text: String(body.text).slice(0, 320),
        isAI: Boolean(body.isAI),
        persona: Object.hasOwn(PERSONAS, String(body.persona?.id)) ? { id: body.persona.id, role: PERSONAS[body.persona.id].role, color: PERSONAS[body.persona.id].color } : null
      } : null;
      broadcast('pinned_message', state.pinnedMessage);
      return sendJson(res, 200, { ok: true, pinnedMessage: state.pinnedMessage });
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/goal') {
      const body = await readJsonBody(req);
      state.goal = {
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : state.goal.enabled,
        title: String(body.title ?? state.goal.title).slice(0, 40),
        current: Math.min(1e9, Math.max(0, Number(body.current ?? state.goal.current) || 0)),
        target: Math.min(1e9, Math.max(1, Number(body.target ?? state.goal.target) || 100))
      };
      config.goal = state.goal;
      saveConfig(config);
      broadcast('goal_state', state.goal);
      return sendJson(res, 200, state.goal);
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/poll') {
      const body = await readJsonBody(req);
      if (body.reset || (body.question !== undefined && String(body.question).trim() !== state.poll.question)) { pollVoters.clear(); body.reset = true; } // a new question starts from zero
      state.poll = {
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : state.poll.enabled,
        question: String(body.question ?? state.poll.question).trim().slice(0, 80) || state.poll.question || 'Quick Poll?',
        opt1: String(body.opt1 ?? state.poll.opt1).trim().slice(0, 30) || state.poll.opt1 || 'Option 1',
        opt2: String(body.opt2 ?? state.poll.opt2).trim().slice(0, 30) || state.poll.opt2 || 'Option 2',
        votes1: body.reset ? 0 : Math.max(0, Number(body.votes1 ?? state.poll.votes1) || 0),
        votes2: body.reset ? 0 : Math.max(0, Number(body.votes2 ?? state.poll.votes2) || 0)
      };
      config.poll = { enabled: state.poll.enabled, question: state.poll.question, opt1: state.poll.opt1, opt2: state.poll.opt2 };
      saveConfig(config);
      broadcast('poll_state', state.poll);
      return sendJson(res, 200, state.poll);
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/theme') {
      const body = await readJsonBody(req);
      if (body.theme && ['glass', 'neon', 'minimal', 'broadcast'].includes(body.theme)) config.overlayTheme.theme = body.theme;
      if (body.accent && /^#[0-9a-f]{6}$/i.test(String(body.accent).trim())) {
        config.overlayTheme.accent = String(body.accent).trim();
      } else if (!/^#[0-9a-f]{6}$/i.test(String(config.overlayTheme.accent || ''))) {
        config.overlayTheme.accent = '#31c4a8';
      }
      if (body.fontSize && ['sm', 'md', 'lg'].includes(body.fontSize)) config.overlayTheme.fontSize = body.fontSize;
      if (body.opacity !== undefined) config.overlayTheme.opacity = Math.max(20, Math.min(100, Number(body.opacity) || 86));
      if (body.showChat !== undefined) config.overlayTheme.showChat = Boolean(body.showChat);
      if (body.showLiveBadge !== undefined) config.overlayTheme.showLiveBadge = Boolean(body.showLiveBadge);
      if (body.alertSound !== undefined) config.overlayTheme.alertSound = Boolean(body.alertSound);
      if (body.chatPos && ['bottom-left', 'bottom-right', 'top-left'].includes(body.chatPos)) config.overlayTheme.chatPos = body.chatPos;
      if (body.scale !== undefined) config.overlayTheme.scale = Math.max(80, Math.min(125, Number(body.scale) || 100));
      saveConfig(config);
      broadcast('overlay_theme', config.overlayTheme);
      return sendJson(res, 200, config.overlayTheme);
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/test-widgets') {
      const real = testingWidgets ? null : { goal: state.goal, poll: state.poll, pinnedMessage: state.pinnedMessage };
      const viewerMsg = pushMessage({ platform: 'tiktok', user: 'TestViewer', text: '1 — This overlay looks super clean!' });
      const aiMsg = await triggerAiBanter({ force: true, personaId: 'nova' });
      state.goal = { enabled: true, title: state.goal.title || 'Follower Goal', current: 42, target: 100 };
      state.poll = { enabled: true, question: 'Do we clutch this?', opt1: 'Yes (1)', opt2: 'No (2)', votes1: 7, votes2: 2 };
      state.pinnedMessage = viewerMsg;
      broadcast('goal_state', state.goal);
      broadcast('poll_state', state.poll);
      broadcast('pinned_message', state.pinnedMessage);
      const shown = { goal: state.goal, poll: state.poll, pinnedMessage: state.pinnedMessage };
      if (real) { // examples stay for 8 seconds, then your own goal, poll and pinned message come back
        testingWidgets = true;
        setTimeout(() => {
          testingWidgets = false;
          for (const [name, event] of [['goal', 'goal_state'], ['poll', 'poll_state'], ['pinnedMessage', 'pinned_message']]) {
            if (state[name] && Object.keys(shown[name]).some((k) => k !== 'votes1' && k !== 'votes2' && state[name][k] !== shown[name][k])) continue; // you changed it meanwhile
            state[name] = real[name];
            broadcast(event, state[name]);
          }
        }, 8000);
      }
      pushAlert({ type: 'sub', platform: 'youtube', user: 'CeeDog100', detail: 'subscribed' });
      pushAlert({ type: 'follow', platform: 'tiktok', user: 'Alex', detail: 'followed & liked' });
      return sendJson(res, 200, { ok: true, viewerMsg, aiMsg, goal: state.goal, poll: state.poll });
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/speech') {
      const body = await readJsonBody(req);
      const transcript = String(body.text || '').trim();
      if (transcript) {
        const clean = transcript.slice(0, 300);
        state.speechContext.push(clean);
        if (state.speechContext.length > 10) state.speechContext.shift();
        state.mic.lastTranscript = clean;
        state.lastSpeechAt = Date.now();
        broadcast('mic_state', state.mic);
      }
      return sendJson(res, 200, { ok: true, buffered: state.speechContext.length, lastTranscript: state.mic.lastTranscript });
    }
    if (req.method === 'GET' && url.pathname === '/api/mic/devices') {
      return execFile('python', [path.join(__dirname, 'mic_listener.py'), '--list-devices'], { timeout: 8000, windowsHide: true }, (err, stdout) => {
        if (err) return sendJson(res, 500, { devices: [], error: err.message });
        try { return sendJson(res, 200, JSON.parse(stdout)); } catch { return sendJson(res, 200, { devices: [] }); }
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/mic/start') {
      const body = await readJsonBody(req);
      if (micProc) return sendJson(res, 200, state.mic);
      const model = String(body.model || state.mic.model || 'base.en');
      const args = [path.join(__dirname, 'mic_listener.py'), '--hub-url', `http://127.0.0.1:${PORT}`, '--model', model];
      if (body.device !== undefined && body.device !== '' && body.device !== null) {
        args.push('--device', String(body.device));
      }
      state.mic = { running: true, status: 'starting', model, lastTranscript: state.mic.lastTranscript, lastError: null };
      broadcast('mic_state', state.mic);
      const proc = spawn('python', args, { cwd: __dirname, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      micProc = proc;
      const mine = () => micProc === proc; // an old listener that is still closing must not touch the new one
      let buf = '';
      proc.stdout.on('data', (chunk) => {
        if (!mine()) return;
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          try {
            const ev = JSON.parse(line.trim());
            if (ev.event === 'loading_model') state.mic.status = 'loading_model';
            else if (ev.event === 'listening') state.mic.status = 'listening';
            else if (ev.event === 'heard') state.mic.lastTranscript = ev.text;
            else if (ev.event === 'error') state.mic.lastError = ev.message;
            broadcast('mic_state', state.mic);
          } catch {}
        }
      });
      proc.stderr.on('data', (chunk) => {
        const msg = chunk.toString().trim();
        if (mine() && msg && !state.mic.lastError && /(error|exception|traceback|failed)/i.test(msg)) state.mic.lastError = msg.slice(-200);
      });
      const ended = (error) => {
        if (!mine()) return;
        micProc = null;
        Object.assign(state.mic, { running: false, status: 'stopped', lastError: error || state.mic.lastError });
        broadcast('mic_state', state.mic);
      };
      proc.on('error', (err) => ended(err.code === 'ENOENT' ? 'Python is not installed on this PC' : err.message));
      proc.on('close', (code) => ended(code ? state.mic.lastError || `The mic listener stopped (code ${code})` : null));
      return sendJson(res, 200, state.mic);
    }
    if (req.method === 'POST' && url.pathname === '/api/mic/stop') {
      const proc = micProc;
      micProc = null;
      if (proc) proc.kill();
      Object.assign(state.mic, { running: false, status: 'stopped' });
      broadcast('mic_state', state.mic);
      return sendJson(res, 200, state.mic);
    }
    if (req.method === 'POST' && url.pathname === '/api/ssn/connect') {
      const body = await readJsonBody(req);
      const targetUrl = String(body.url || '').trim();
      if (!/^wss?:\/\/[^\s]+$/i.test(targetUrl)) {
        return sendJson(res, 400, { error: 'Valid ws:// or wss:// WebSocket URL required' });
      }
      const old = ssnWs;
      ssnWs = null;
      try { old?.close(); } catch {}
      config.ssnUrl = targetUrl;
      saveConfig(config);
      setSsn({ connected: false, url: targetUrl, lastError: null });
      const open = () => {
        const sock = new WebSocket(targetUrl);
        ssnWs = sock;
        const mine = () => ssnWs === sock;
        sock.on('open', () => mine() && setSsn({ connected: true, lastError: null }));
        sock.on('message', (raw) => {
          if (!mine()) return;
          try {
            const msg = JSON.parse(raw.toString());
            const who = { platform: msg.type || msg.platform, user: msg.chatname || msg.user || 'Viewer' };
            const text = msg.chatmessage || msg.text || '';
            const type = msg.hasDonation || msg.donation ? 'donation' : alertType(msg.event);
            if (type) pushAlert({ ...who, type, detail: msg.hasDonation || msg.donation || text || type });
            else if (text) pushMessage({ ...who, text });
          } catch {}
        });
        sock.on('error', (err) => mine() && setSsn({ connected: false, lastError: err?.message || 'Connection error' }));
        sock.on('close', () => {
          if (!mine()) return;
          setSsn({ connected: false });
          setTimeout(() => mine() && open(), 5000).unref();
        });
      };
      try { open(); } catch (err) {
        setSsn({ lastError: err?.message || 'Invalid WebSocket address' });
      }
      return sendJson(res, 200, state.ssn);
    }
    if (req.method === 'POST' && url.pathname === '/api/ssn/disconnect') {
      const old = ssnWs;
      ssnWs = null;
      try { old?.close(); } catch {}
      setSsn({ connected: false });
      return sendJson(res, 200, state.ssn);
    }
    const chatRoute = req.method === 'POST' && url.pathname.match(/^\/api\/chat\/(twitch|kick|youtube)\/(connect|disconnect)$/);
    if (chatRoute) {
      const body = await readJsonBody(req);
      return sendJson(res, 200, chatRoute[2] === 'connect' ? connectChat(chatRoute[1], body) : disconnectChat(chatRoute[1]));
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/config') {
      const body = await readJsonBody(req);
      if (['demo', 'ollama', 'openai-compat'].includes(body.provider)) config.ai.provider = body.provider;
      if (body.endpoint && !/^https?:\/\/[^\s]+$/i.test(body.endpoint)) return sendJson(res, 400, { error: 'The AI address must start with http:// or https://' });
      if (body.endpoint !== undefined) config.ai.endpoint = String(body.endpoint);
      if (body.model !== undefined) config.ai.model = String(body.model);
      state.aiError = null;
      if (body.apiKey && !String(body.apiKey).startsWith('***')) {
        config.ai.apiKey = String(body.apiKey).trim();
      }
      if (body.paused !== undefined) config.ai.paused = Boolean(body.paused);
      if (body.cooldownSec !== undefined) config.ai.cooldownSec = Math.max(5, Math.min(600, Number(body.cooldownSec) || 20));
      if (body.autoBanter !== undefined) config.ai.autoBanter = Boolean(body.autoBanter);
      if (body.quietSec !== undefined) config.ai.quietSec = Math.max(10, Math.min(600, Number(body.quietSec) || 35));
      saveConfig(config);
      broadcast('ai_config', maskedState().ai);
      return sendJson(res, 200, maskedState().ai);
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/trigger') {
      const body = await readJsonBody(req);
      const result = await triggerAiBanter({
        force: body.force !== false,
        personaId: body.personaId || null,
        prompt: body.prompt || ''
      });
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    if (res.headersSent) return res.end();
    const refused = Number(err?.code) >= 400 && Number(err?.code) < 700; // OBS says why it refused, for example an unknown scene
    return sendJson(res, err?.status || (refused ? 400 : 500), { error: redactSecrets(err?.message || 'Server error') });
  }
});

wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024, verifyClient: ({ req, origin }) => LOCAL_HOSTS.has(req.headers.host) && (!origin || originAllowed(origin)) });
wss.on('error', () => {}); // server.on('error') below reports it
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ event: 'init', payload: maskedState() }));
});

setInterval(() => {
  if (!config.ai.autoBanter || config.ai.paused) return;
  const now = Date.now();
  const cooldownMs = Number(config.ai.cooldownSec || 20) * 1000;
  const quietMs = Number(config.ai.quietSec || 35) * 1000;
  if (now - state.lastAiTriggerAt < cooldownMs) return;
  if (now - state.lastRealChatAt < quietMs) return; // Human-First Rule
  const hasNewSpeech = state.lastSpeechAt > state.lastAiTriggerAt;
  const longSilence = now - state.lastAiTriggerAt >= quietMs * 2;
  if (hasNewSpeech || longSilence) {
    triggerAiBanter({ force: false }).catch(() => {});
  }
}, 5000);

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  chat.stopAll();
  try { ssnWs?.close(); } catch {}
  const direct = standaloneProc;
  standaloneProc = null;
  if (direct) stopFfmpeg(direct);
  if (relayProc && engine.kind !== 'portable') await stopObsStream(); // your own OBS stays open, but our relay is about to go
  await stopEngine().catch(() => {});
  if (direct && !direct.done) await Promise.race([new Promise((r) => direct.once('close', r)), sleep(2600)]);
}
function cleanup() {
  const own = engine.kind === 'portable' ? obsProc : null;
  for (const p of [own, micProc, relayProc, standaloneProc, micInstallProc, runtimeProc]) { try { p?.kill(); } catch {} }
}
process.on('uncaughtException', (err) => { console.error('Uncaught:', redactSecrets(err?.stack || err)); });
process.on('unhandledRejection', (err) => { console.error('Unhandled:', redactSecrets(err?.stack || err)); });
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => { shutdown().finally(() => process.exit(0)); });

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Is LiveGoblin already open?` : `Server error: ${err.message}`);
  process.exit(1);
});
if (config.output) { try { config.output = cleanOutput(config.output); } catch { config.output = null; } } // a damaged value must not keep the engine from starting
server.listen(PORT, '127.0.0.1', () => {
  for (const name of Object.keys(CHAT)) {
    try { if (config.chatAuto[name] && config.channels[name]) CHAT[name].start(String(config.channels[name])); } catch (err) { console.error(`${name} chat: ${err.message}`); }
  }
  console.log(`LiveGoblin running at http://127.0.0.1:${PORT}`);
  console.log(`OBS 16:9 Overlay: http://127.0.0.1:${PORT}/overlay?layout=16x9`);
  console.log(`OBS 9:16 Overlay: http://127.0.0.1:${PORT}/overlay?layout=9x16`);
  if (process.env.LIVEGOBLIN_NO_AUTO_OBS !== '1') {
    ensureEngineReady({ install: process.env.LIVEGOBLIN_AUTO_INSTALL_OBS === '1' });
    setInterval(() => {
      if (state.obs.connected || bootPromise || restarting || manualDisconnect || shuttingDown || runtimeProc) return;
      ensureEngineReady();
    }, 5000);
  }
});
