// Read-only live chat readers: Twitch (IRC), Kick (Pusher), YouTube (public live-chat page). Never sends chat messages.
import WebSocket from 'ws';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const fatal = (msg) => Object.assign(new Error(msg), { fatal: true });
const getFetch = (url, opts = {}) => fetch(url, { signal: AbortSignal.timeout(10000), ...opts, headers: { 'User-Agent': UA, 'Accept-Language': 'en', ...(opts.headers || {}) } });

export function parseTwitchLine(line) {
  const m = String(line).match(/^(?:@(\S+) )?(?::([^!\s]+)\S* )?([A-Z0-9]+)(?: (?!:)([^:]*?))?(?: :(.*))?$/s);
  if (!m) return null;
  const tags = Object.fromEntries((m[1] || '').split(';').filter(Boolean).map((t) => {
    const i = t.indexOf('=');
    return [t.slice(0, i), t.slice(i + 1).replace(/\\s/g, ' ').replace(/\\:/g, ';')];
  }));
  return { tags, nick: m[2] || '', cmd: m[3], text: (m[5] || '').replace(/^\u0001ACTION (.*)\u0001$/, '$1') };
}

export function parseYouTubeAction(action) {
  const item = action?.addChatItemAction?.item;
  const r = item?.liveChatTextMessageRenderer || item?.liveChatPaidMessageRenderer || item?.liveChatMembershipItemRenderer;
  if (!r) return null;
  const text = (r.message?.runs || []).map((x) => x.text ?? x.emoji?.shortcuts?.[0] ?? '').join('');
  const user = r.authorName?.simpleText || 'Viewer';
  if (item.liveChatPaidMessageRenderer) return { alert: { type: 'donation', user, detail: `${r.purchaseAmountText?.simpleText || ''} ${text}`.trim() } };
  if (item.liveChatMembershipItemRenderer) return { alert: { type: 'sub', user, detail: 'became a member' } };
  return { message: { user, text } };
}

export function parseYouTubeInput(raw) {
  const s = String(raw || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return { videoId: s };
  if (/^@[\p{L}\p{N}\p{M}_.·-]{3,40}$/u.test(s)) return { handle: s };
  try {
    const u = new URL(/^https?:/i.test(s) ? s : `https://${s}`);
    if (!/(^|\.)(youtube\.com|youtu\.be)$/i.test(u.hostname)) return null;
    const id = u.searchParams.get('v') || (u.hostname.endsWith('youtu.be') ? u.pathname.slice(1) : u.pathname.match(/^\/(?:live|embed|shorts)\/([^/]+)/)?.[1]);
    if (/^[A-Za-z0-9_-]{11}$/.test(id || '')) return { videoId: id };
    const handle = decodeURIComponent(u.pathname).match(/^\/(@[\p{L}\p{N}\p{M}_.·-]{3,40})/u)?.[1];
    return handle ? { handle } : null;
  } catch { return null; }
}

// hooks: onMessage({platform,user,text}), onAlert({type,platform,user,detail}), onStatus(name,{connected,error}), onViewers(name,count)
export function createChatBridges(hooks) {
  const active = {};

  function stop(name) {
    const c = active[name];
    if (!c) return;
    delete active[name];
    c.stopped = true;
    clearTimeout(c.timer);
    clearInterval(c.viewerTimer);
    try { c.ws?.close(); } catch {}
    hooks.onViewers(name, 0);
    hooks.onStatus(name, { connected: false, error: null });
  }

  // Runs `open(ctl)` and reopens it with a growing delay when it drops, until stop() or a fatal error.
  function start(name, open) {
    stop(name);
    const ctl = { stopped: false, delay: 2000 };
    active[name] = ctl;
    ctl.connected = () => { if (!ctl.stopped) { ctl.delay = 2000; hooks.onStatus(name, { connected: true, error: null }); } };
    ctl.dropped = (err) => {
      if (ctl.stopped || ctl.retrying) return;
      try { ctl.ws?.close(); } catch {}
      clearInterval(ctl.viewerTimer);
      if (err?.fatal) { ctl.stopped = true; delete active[name]; }
      hooks.onStatus(name, { connected: false, error: err?.message || 'Connection lost, reconnecting...' });
      clearTimeout(ctl.timer);
      if (err?.fatal) return;
      ctl.retrying = true;
      ctl.timer = setTimeout(run, ctl.delay);
      ctl.delay = Math.min(60000, ctl.delay * 2);
    };
    const run = async () => { ctl.retrying = false; try { await open(ctl); } catch (err) { ctl.dropped(err); } };
    run();
  }

  function socket(ctl, url, { onOpen, onText }) {
    if (ctl.stopped) return;
    const ws = new WebSocket(url);
    ctl.ws = ws;
    const mine = () => !ctl.stopped && ctl.ws === ws;
    // A connection can die without saying so. Ask every 30 seconds, and reopen when nothing came back since the last question.
    let heard = true;
    const alive = setInterval(() => { if (!heard) return ws.terminate(); heard = false; if (ws.readyState === 1) ws.ping(); }, 30000);
    ws.on('pong', () => { heard = true; });
    ws.on('close', () => clearInterval(alive));
    ws.on('open', () => mine() && onOpen(ws));
    ws.on('message', (raw) => { heard = true; if (mine()) { try { onText(raw.toString(), ws); } catch {} } });
    ws.on('error', (err) => mine() && ctl.dropped(err));
    ws.on('close', () => mine() && ctl.dropped());
  }

  const twitch = (channel) => start('twitch', (ctl) => socket(ctl, 'wss://irc-ws.chat.twitch.tv:443', {
    onOpen(ws) {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands\r\n');
      ws.send(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}\r\n`);
      ws.send(`JOIN #${channel}\r\n`);
      ctl.joined = false;
      ctl.timer = setTimeout(() => { if (!ctl.joined) ctl.dropped(fatal(`Twitch channel "${channel}" not found`)); }, 10000);
    },
    onText(raw, ws) {
      for (const line of raw.split('\r\n')) {
        if (line.length > 16384) continue; // far over what Twitch sends
        if (line.startsWith('PING')) { ws.send('PONG :tmi.twitch.tv\r\n'); continue; }
        const p = parseTwitchLine(line);
        if (!p) continue;
        const user = p.tags['display-name'] || p.nick;
        if (p.cmd === 'ROOMSTATE' && !ctl.joined) { ctl.joined = true; clearTimeout(ctl.timer); ctl.connected(); }
        else if (p.cmd === 'RECONNECT') ctl.dropped();
        else if (p.cmd === 'PRIVMSG') {
          if (Number(p.tags.bits) > 0) hooks.onAlert({ type: 'bits', platform: 'twitch', user, detail: `${p.tags.bits} bits` });
          hooks.onMessage({ platform: 'twitch', user, text: p.text });
        } else if (p.cmd === 'USERNOTICE') {
          const id = p.tags['msg-id'] || '';
          const type = id === 'raid' ? 'raid' : /gift/.test(id) ? 'gift' : /sub/.test(id) ? 'sub' : null;
          if (type) hooks.onAlert({ type, platform: 'twitch', user, detail: p.tags['system-msg'] || type });
        }
      }
    }
  }));

  const kick = (slug) => start('kick', async (ctl) => {
    const lookup = async () => {
      const res = await getFetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, { headers: { Accept: 'application/json' } });
      if (res.status === 404) throw fatal(`Kick channel "${slug}" not found`);
      if (!res.ok) throw new Error(`Kick lookup failed (HTTP ${res.status})`);
      const meta = await res.json();
      if (!ctl.stopped) hooks.onViewers('kick', Number(meta?.livestream?.viewer_count || 0));
      return meta;
    };
    const roomId = (await lookup())?.chatroom?.id;
    if (!roomId) throw fatal('Kick chat room not found');
    if (ctl.stopped) return;
    ctl.viewerTimer = setInterval(() => lookup().catch(() => {}), 60000);
    socket(ctl, 'wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false', {
      onOpen: (ws) => ws.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: '', channel: `chatrooms.${roomId}.v2` } })),
      onText(raw, ws) {
        const pkt = JSON.parse(raw);
        if (pkt.event === 'pusher:ping') ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
        else if (pkt.event === 'pusher_internal:subscription_succeeded') {
          ctl.connected();
          // Pusher drops silent clients after ~2 minutes.
          clearInterval(ctl.pingTimer);
          ctl.pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ event: 'pusher:ping', data: {} })); else clearInterval(ctl.pingTimer); }, 60000);
        } else if (pkt.event === 'App\\Events\\ChatMessageEvent') {
          const d = typeof pkt.data === 'string' ? JSON.parse(pkt.data) : pkt.data;
          if (d?.content) hooks.onMessage({ platform: 'kick', user: d.sender?.username || 'KickUser', text: d.content.replace(/\[emote:\d+:([^\]]*)\]/g, ':$1:') });
        }
      }
    });
  });

  const youtube = ({ videoId, handle }) => start('youtube', async (ctl) => {
    const headers = { Cookie: 'SOCS=CAI' }; // skips the EU cookie page, which has no chat data
    let id = videoId;
    if (handle) {
      const page = await (await getFetch(`https://www.youtube.com/${encodeURI(handle)}/live`, { headers })).text();
      id = page.match(/rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/)?.[1];
      if (!id) throw new Error(`${handle} is not live right now, checking again...`);
    }
    const chatPage = await getFetch(`https://www.youtube.com/live_chat?is_popout=1&v=${id}`, { headers });
    if (!chatPage.ok) throw new Error(`YouTube answered ${chatPage.status}, trying again...`);
    const html = await chatPage.text();
    const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
    const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1];
    let continuation = html.match(/"continuation":"([^"]+)"/)?.[1];
    if (!key || !clientVersion || !continuation) throw fatal('No live chat on that video (not live, or chat is off)');
    const call = async (path, body) => {
      const res = await getFetch(`https://www.youtube.com/youtubei/v1/${path}?key=${key}`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion } }, ...body }) });
      if (!res.ok) throw new Error(`YouTube HTTP ${res.status}`);
      return res.json();
    };
    const viewers = async () => {
      const n = JSON.stringify(await call('updated_metadata', { videoId: id })).match(/"originalViewCount":"(\d+)"/)?.[1];
      if (n && !ctl.stopped) hooks.onViewers('youtube', Number(n));
    };
    let first = true;
    while (!ctl.stopped) {
      const live = (await call('live_chat/get_live_chat', { continuation })).continuationContents?.liveChatContinuation;
      if (ctl.stopped) return;
      const next = Object.values(live?.continuations?.[0] || {})[0];
      if (!next?.continuation) throw handle ? new Error('Stream ended, waiting for the next one...') : fatal('The live stream has ended');
      if (first) { ctl.connected(); viewers().catch(() => {}); ctl.viewerTimer = setInterval(() => viewers().catch(() => {}), 60000); }
      else for (const a of live.actions || []) {
        const p = parseYouTubeAction(a);
        if (p?.message) hooks.onMessage({ platform: 'youtube', ...p.message });
        if (p?.alert) hooks.onAlert({ platform: 'youtube', ...p.alert });
      }
      first = false; // the first page is old chat; skipping it keeps polls and alerts honest
      continuation = next.continuation;
      await new Promise((r) => { ctl.timer = setTimeout(r, Math.max(1500, Math.min(10000, Number(next.timeoutMs) || 5000))); });
    }
  });

  return { twitch, kick, youtube, stop, stopAll: () => Object.keys(active).forEach(stop) };
}
