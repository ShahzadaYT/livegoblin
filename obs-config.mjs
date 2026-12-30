// Writes the settings the built-in OBS engine needs before each launch, so it starts hidden, private and ready to stream.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

export function iniSet(file, section, values, { onlyMissing = false } = {}) {
  const text = read(file);
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let start = lines.findIndex((l) => l.trim() === `[${section}]`);
  if (start < 0) {
    while (lines.length && !lines.at(-1).trim()) lines.pop();
    if (lines.length) lines.push('');
    start = lines.push(`[${section}]`) - 1;
    lines.push('');
  }
  for (const [key, value] of Object.entries(values)) {
    let end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
    if (end < 0) end = lines.length;
    const at = lines.findIndex((l, i) => i > start && i < end && l.startsWith(`${key}=`));
    if (at < 0) lines.splice(start + 1, 0, `${key}=${value}`);
    else if (!onlyMissing) lines[at] = `${key}=${value}`;
  }
  const out = bom + lines.join('\n');
  if (out === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, out, 'utf8');
}

export function iniGet(file, section, key) {
  let inside = false;
  for (const l of read(file).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (/^\s*\[/.test(l)) inside = l.trim() === `[${section}]`;
    else if (inside && l.startsWith(`${key}=`)) return l.slice(key.length + 1).trim();
  }
  return null;
}

// Our encoder names -> the names OBS "Simple" output mode uses.
export const OBS_ENCODERS = { h264_nvenc: 'nvenc', h264_amf: 'amd', h264_qsv: 'qsv', libx264: 'x264' };

// The engine files can live in the read-only install folder; only settings and scenes live in the user's data folder.
export function linkBundledObs(bundled, runtimeDir) {
  const exe = ['bin', '64bit', 'obs64.exe'];
  if (!bundled || !fs.existsSync(path.join(bundled, ...exe)) || fs.existsSync(path.join(runtimeDir, ...exe))) return false;
  fs.mkdirSync(runtimeDir, { recursive: true });
  for (const entry of fs.readdirSync(bundled, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'config') continue;
    const link = path.join(runtimeDir, entry.name);
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link); // left over from a moved install
    if (!fs.existsSync(link)) fs.symlinkSync(path.join(bundled, entry.name), link, 'junction');
  }
  fs.writeFileSync(path.join(runtimeDir, 'portable_mode.txt'), '');
  return fs.existsSync(path.join(runtimeDir, ...exe));
}

export function readWsConfig(cfgDir) {
  try { return JSON.parse(read(path.join(cfgDir, 'plugin_config', 'obs-websocket', 'config.json')).replace(/^\uFEFF/, '')); } catch { return null; }
}

function writeWsConfig(cfgDir, cfg) {
  const file = path.join(cfgDir, 'plugin_config', 'obs-websocket', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), 'utf8');
}

const connection = (ws) => ({ url: `ws://127.0.0.1:${ws.server_port || 4455}`, password: ws.auth_required ? ws.server_password || '' : '' });
const newPassword = () => crypto.randomBytes(18).toString('base64url');

// The user's own OBS: only switch the control server on, never change their password or profile.
export function prepareSystemObs(cfgDir) {
  const ws = readWsConfig(cfgDir) || { alerts_enabled: false, auth_required: true, server_password: newPassword(), server_port: 4455 };
  if (ws.server_enabled !== true) { ws.server_enabled = true; writeWsConfig(cfgDir, ws); }
  return connection(ws);
}

export function preparePortableObs(cfgDir, { port, output, encoder, platformKeys = [] }) {
  try { for (const f of fs.readdirSync(path.join(cfgDir, '.sentinel'))) fs.unlinkSync(path.join(cfgDir, '.sentinel', f)); } catch {}
  const user = path.join(cfgDir, 'user.ini');
  // FirstRun=true means "already ran". Without it a hidden setup wizard opens and blocks streaming, recording and replays.
  iniSet(user, 'General', { FirstRun: 'true', ConfirmOnExit: 'false' });
  iniSet(user, 'BasicWindow', { SysTrayEnabled: 'true', SysTrayWhenStarted: 'true' });
  iniSet(user, 'Basic', { Profile: 'Untitled', ProfileDir: 'Untitled' }, { onlyMissing: true });
  iniSet(path.join(cfgDir, 'global.ini'), 'General', { FirstRun: 'true', EnableAutoUpdates: 'false' });

  const profile = path.join(cfgDir, 'basic', 'profiles', iniGet(user, 'Basic', 'ProfileDir') || 'Untitled', 'basic.ini');
  const fresh = !fs.existsSync(profile);
  // After a crash while live, OBS still has the platform's key in a readable file. LiveGoblin keeps its own encrypted copy.
  const service = path.join(path.dirname(profile), 'service.json');
  try { if (platformKeys.includes(JSON.parse(fs.readFileSync(service, 'utf8')).settings?.key)) fs.rmSync(service); } catch {}
  try { if (platformKeys.includes(JSON.parse(fs.readFileSync(`${service}.bak`, 'utf8')).settings?.key)) fs.rmSync(`${service}.bak`); } catch {}
  if (fresh) iniSet(profile, 'General', { Name: iniGet(user, 'Basic', 'Profile') || 'Untitled' });
  const video = output || (fresh ? { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fps: 60, bitrateKbps: 6000 } : null);
  if (video) {
    iniSet(profile, 'Video', {
      BaseCX: video.baseWidth, BaseCY: video.baseHeight, OutputCX: video.outputWidth, OutputCY: video.outputHeight,
      FPSType: 2, FPSNum: video.fps, FPSDen: 1
    });
    if (video.bitrateKbps) iniSet(profile, 'SimpleOutput', { VBitrate: video.bitrateKbps });
  }
  // The replay buffer can only be used when it is on before OBS starts.
  iniSet(profile, 'SimpleOutput', { RecRB: 'true', RecRBTime: 30 });
  if (OBS_ENCODERS[encoder]) iniSet(profile, 'SimpleOutput', { StreamEncoder: OBS_ENCODERS[encoder] }, { onlyMissing: !output?.encoder });

  // A private password keeps other programs and web pages from controlling this OBS or reading stream keys from it.
  const old = readWsConfig(cfgDir) || {};
  const ws = { ...old, alerts_enabled: false, auth_required: true, first_load: false, server_enabled: true, server_port: port, server_password: old.auth_required && old.server_password ? old.server_password : newPassword() };
  writeWsConfig(cfgDir, ws);
  return { ...connection(ws), encoder: iniGet(profile, 'SimpleOutput', 'StreamEncoder') };
}
