import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readdirSync, readFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import type { Guild, VoiceBasedChannel } from 'discord.js';
import { albumLink, albumOf, searchAlbums } from './albums';
import { toIdentifier, tuneIn, type Ctx } from './commands';
import { config, SOURCES } from './config';
import type { History } from './history';
import type { LoadResult, Track } from './node';
import { makeEntry, type Entry, type GuildPlayer, type LoopMode } from './player';
import { feed, genres, mix, picks, songLink } from './recommend';
import { AudioCache } from './stream';
import { errMsg } from './util';

/**
 * The web player: search, listen in the browser (real audio, see stream.ts) or play in a Discord voice channel.
 *
 * Who may use it: /web in Discord gives a personal link. Opening it signs that browser in as that person in that
 * server for a week. The Discord side then follows the same rules as the slash commands: you must sit in the voice
 * channel. With WEB_PUBLIC=true anybody may search and listen in the browser, but not touch Discord.
 */

interface Session {
  userId: string;
  guildId: string;
  channelId: string;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code = '') {
    super(message);
  }
}

const COOKIE = 'aw_session';
const SESSION_MS = 7 * 86_400_000;
const LOGIN_MS = 10 * 60_000;
const MAX_TRACKS = 6000;
const secret = createHash('sha256').update(`anyawave-web:${config.token}`).digest();

// ------------------------------------------------------------------ signing in
const logins = new Map<string, Session & { until: number }>();

/** the personal link of /web: works once, for ten minutes (the part after # never reaches a server log) */
export function loginLink(s: Session): string {
  const now = Date.now();
  for (const [k, v] of logins) if (v.until < now) logins.delete(k);
  const token = randomBytes(24).toString('base64url');
  logins.set(token, { ...s, until: now + LOGIN_MS });
  return `${config.webUrl}/#login=${token}`;
}

const sign = (text: string): string => createHmac('sha256', secret).update(text).digest('base64url');

function makeCookie(s: Session): string {
  const body = [s.userId, s.guildId, s.channelId, Date.now() + SESSION_MS].join('.');
  const secure = config.webUrl.startsWith('https:') ? '; Secure' : '';
  return `${COOKIE}=${body}.${sign(body)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure}`;
}

function readSession(req: IncomingMessage): Session | null {
  const raw = (req.headers.cookie ?? '').split(';').map((x) => x.trim()).find((x) => x.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!raw) return null;
  const cut = raw.lastIndexOf('.');
  const body = raw.slice(0, cut);
  const given = Buffer.from(raw.slice(cut + 1));
  const wanted = Buffer.from(sign(body));
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  const [userId, guildId, channelId, until] = body.split('.');
  if (!userId || !guildId || Number(until) < Date.now()) return null;
  return { userId, guildId, channelId: channelId ?? '' };
}

// ------------------------------------------------------------------ tracks the pages know, by a short id
const tracks = new Map<string, Track>();

function remember(t: Track): string {
  const id = createHash('sha256').update(t.encoded).digest('base64url').slice(0, 16);
  tracks.delete(id); // to the end of the line
  tracks.set(id, t);
  if (tracks.size > MAX_TRACKS) tracks.delete(tracks.keys().next().value!);
  return id;
}

function trackById(id: unknown): Track {
  const t = typeof id === 'string' ? tracks.get(id) : undefined;
  if (!t) throw new HttpError(404, 'ไม่พบเพลงนี้แล้ว ลองค้นหาใหม่อีกครั้ง', 'unknown_track');
  return t;
}

/**
 * The same for songs of the recommendations, which AnyaWave has not seen yet: they are opened when they are needed.
 * The track is kept under both ids.
 */
const opening = new Map<string, Promise<Track>>();
async function openTrack(ctx: Ctx, id: unknown): Promise<Track> {
  const link = typeof id === 'string' && !tracks.has(id) ? songLink(id) : undefined;
  if (!link) return trackById(id);
  const key = id as string;
  let job = opening.get(key);
  if (!job) {
    job = (async () => {
      const r = await ctx.node.loadTracks(link);
      const t = r.loadType === 'track' ? r.data : undefined;
      if (!t) throw new HttpError(502, `เปิดเพลงนี้ไม่ได้${r.loadType === 'error' ? `: ${r.data.message.replace(/^HTTP \d+: /, '')}` : ''}`, 'audio');
      remember(t);
      tracks.set(key, t);
      return t;
    })();
    opening.set(key, job);
    void job.catch(() => {}).finally(() => opening.delete(key));
  }
  return job;
}

const sourceNames: Record<string, string> = {
  soundcloud: 'SoundCloud', youtube: 'YouTube', applemusic: 'Apple Music', deezer: 'Deezer', tidal: 'Tidal', spotify: 'Spotify',
  audius: 'Audius', bandcamp: 'Bandcamp', qqmusic: 'QQ Music', joox: 'JOOX', mixcloud: 'Mixcloud', radio: 'วิทยุ', http: 'ลิงก์ไฟล์เสียง',
};

function trackView(t: Track) {
  const { info } = t;
  return {
    id: remember(t),
    title: info.title || 'ไม่ทราบชื่อ',
    author: info.author || '',
    length: info.isStream ? 0 : info.length,
    live: info.isStream,
    source: sourceNames[info.sourceName] ?? info.sourceName,
    art: !!info.artworkUrl && /^https?:/.test(info.artworkUrl),
    link: info.uri && /^https?:\/\//.test(info.uri) ? info.uri : null,
  };
}

// ------------------------------------------------------------------ small HTTP helpers
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  // a page of another site cannot set this header, so it cannot use somebody's cookie
  if (req.headers['x-anyawave'] !== '1') throw new HttpError(403, 'คำขอไม่ถูกต้อง');
  let text = '';
  for await (const c of req) {
    text += String(c);
    if (text.length > 64_000) throw new HttpError(413, 'ข้อมูลใหญ่เกินไป');
  }
  try {
    const v: unknown = JSON.parse(text || '{}');
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* answered below */
  }
  throw new HttpError(400, 'คำขอไม่ถูกต้อง');
}

/** at most `max` calls per minute and key */
const hits = new Map<string, number[]>();
function limit(key: string, max: number): void {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const list = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= max) throw new HttpError(429, 'ถี่เกินไป รอสักครู่แล้วลองใหม่', 'slow_down');
  list.push(now);
  hits.set(key, list);
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};

/** every file of web/, read once: only these can ever be served */
function loadFiles(): Map<string, { type: string; data: Buffer; etag: string }> {
  const root = path.join(__dirname, '..', 'web');
  const out = new Map<string, { type: string; data: Buffer; etag: string }>();
  for (const f of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const type = TYPES[path.extname(f)];
    if (!type) continue;
    const data = readFileSync(path.join(root, f));
    out.set(`/${f.split(path.sep).join('/')}`, { type, data, etag: `"${createHash('sha256').update(data).digest('base64url').slice(0, 20)}"` });
  }
  const index = out.get('/index.html');
  if (index) out.set('/', index);
  return out;
}

// ------------------------------------------------------------------ cover pictures
/** addresses inside this machine or its network, which a cover must not point to */
function isPrivate(ip: string): boolean {
  const v4 = /(?:^|:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 || b === 0));
  }
  return isIP(ip) !== 6 || !/^[23]/.test(ip); // only global unicast IPv6
}

/**
 * Covers come through the bot: WebGL may only use pictures of its own site, and the listener's address stays private.
 */
async function fetchArt(url: string): Promise<{ type: string; data: Buffer }> {
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') break;
    const found = await lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true });
    if (found.some((x) => isPrivate(x.address))) break;
    const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const next = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && next) {
      url = new URL(next, u).href;
      continue;
    }
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
    if (!res.ok || !res.body || !/^image\/(jpeg|png|webp|gif|avif)$/.test(type)) break;
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += c.length;
      if (size > 6_000_000) throw new HttpError(502, 'รูปใหญ่เกินไป');
      parts.push(c);
    }
    return { type, data: Buffer.concat(parts) };
  }
  throw new HttpError(404, 'ไม่มีรูปปก');
}

// ------------------------------------------------------------------ the server
export interface WebHost {
  ctx(): Ctx | null;
  history: History;
  health(): string;
  log(msg: string): void;
}

export function startWeb(host: WebHost): { close(): void } {
  const files = loadFiles();
  let cache: AudioCache | null = null;
  const filling = new Map<string, object>(); // server -> the list that is being added song by song

  const ready = (): Ctx => {
    const ctx = host.ctx();
    if (!ctx) throw new HttpError(503, 'บอทกำลังเริ่มทำงาน รอสักครู่', 'starting');
    return ctx;
  };
  const audio = (): AudioCache => (cache ??= new AudioCache(ready().node, config.webTier, config.webCacheMb * 1_048_576));

  const who = (req: IncomingMessage, s: Session | null): string =>
    s?.userId ?? `ip:${String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',')[0]!.trim()}`;

  const listener = (req: IncomingMessage): { session: Session | null; key: string } => {
    const session = readSession(req);
    if (!session && !config.webPublic) throw new HttpError(401, 'พิมพ์ /web ใน Discord เพื่อรับลิงก์เข้าใช้งาน', 'sign_in');
    return { session, key: who(req, session) };
  };
  const member = (req: IncomingMessage): Session => {
    const s = readSession(req);
    if (!s) throw new HttpError(401, 'พิมพ์ /web ใน Discord ก่อน เพื่อสั่งเล่นในห้องเสียง', 'sign_in');
    return s;
  };

  // ---------------------------------------------------------------- Discord side
  const place = (ctx: Ctx, s: Session): { guild: Guild; voice: VoiceBasedChannel | null; player: GuildPlayer | undefined } => {
    const guild = ctx.client.guilds.cache.get(s.guildId);
    if (!guild) throw new HttpError(404, 'บอทไม่ได้อยู่ในเซิร์ฟเวอร์นี้แล้ว');
    return { guild, voice: guild.voiceStates.cache.get(s.userId)?.channel ?? null, player: ctx.getPlayer(s.guildId) };
  };

  const entryView = (e: Entry) => ({ ...trackView(e.track), uid: e.uid });

  const discordState = (ctx: Ctx, s: Session) => {
    const { guild, voice, player: p } = place(ctx, s);
    const botVoice = p?.voiceChannelId ? guild.channels.cache.get(p.voiceChannelId) : undefined;
    return {
      server: guild.name,
      yourChannel: voice?.name ?? null,
      botChannel: botVoice?.name ?? null,
      together: !!voice && (!p?.voiceChannelId || voice.id === p.voiceChannelId),
      current: p?.current ? entryView(p.current) : null,
      queue: p?.queue.slice(0, 100).map(entryView) ?? [],
      more: Math.max(0, (p?.queue.length ?? 0) - 100),
      paused: p?.paused ?? false,
      volume: p?.volume ?? 100,
      loop: p?.loop ?? 'off',
    };
  };

  /** the player, only for somebody who sits in the bot's voice channel (the rule of the slash commands) */
  const controlled = (ctx: Ctx, s: Session): GuildPlayer => {
    const { voice, player } = place(ctx, s);
    if (!player) throw new HttpError(409, 'ยังไม่มีเพลงเล่นอยู่ใน Discord');
    if (!voice || voice.id !== player.voiceChannelId) throw new HttpError(403, 'เข้าห้องเสียงเดียวกับบอทก่อน');
    return player;
  };

  const discordPlay = async (ctx: Ctx, s: Session, body: Record<string, unknown>) => {
    const { voice, player } = place(ctx, s);
    if (!voice) throw new HttpError(409, 'เข้าห้องเสียงใน Discord ก่อน แล้วกดเล่นอีกครั้ง', 'no_voice');
    if (player?.current && player.voiceChannelId && player.voiceChannelId !== voice.id) throw new HttpError(409, 'บอทกำลังเล่นอยู่ในอีกห้อง');
    if (player?.voiceChannelId !== voice.id && !voice.joinable) throw new HttpError(403, 'บอทเข้าห้องเสียงของคุณไม่ได้ (ไม่มีสิทธิ์หรือห้องเต็ม)');
    const ids = (Array.isArray(body.ids) ? body.ids : []).slice(0, config.maxPlaylistTracks);
    if (!ids.length) throw new HttpError(400, 'ไม่ได้เลือกเพลง');
    // songs AnyaWave has not opened yet: play the first at once and let the others follow
    const later = ids.findIndex((id, i) => i > 0 && !tracks.has(String(id)));
    const list = later < 0 && ids.length > 1 ? ids.map(trackById) : await Promise.all(ids.slice(0, later < 0 ? 1 : later).map((id) => openTrack(ctx, id)));
    const now = body.now === true;
    const next = now || body.next === true;
    const p = ctx.ensurePlayer(s.guildId, s.channelId);
    await p.join(voice.id);
    const first = list[0]!;
    if (list.length === 1 && first.info.isStream) return { position: await tuneIn(p, first, s.userId, now) };
    const position = await p.add(list.map((t) => makeEntry(t, s.userId)), next ? 'next' : 'end');
    if (now && position !== 0) await p.skip();
    if (later > 0) fill(ctx, p, s, ids.slice(later));
    return { position: now ? 0 : position, following: later > 0 ? ids.length - later : 0 };
  };

  /**
   * Adds the rest of a list in the background, slowly: Apple allows about 20 look-ups a minute. The queue still grows
   * much faster than it is played. Ends when the bot leaves, the queue is cleared or another list is started.
   */
  const fill = (ctx: Ctx, p: GuildPlayer, s: Session, ids: unknown[]): void => {
    const me = {};
    filling.set(s.guildId, me);
    void (async () => {
      let failed = 0;
      for (const id of ids) {
        const known = tracks.has(String(id));
        if (!known) await new Promise((r) => setTimeout(r, String(id).startsWith('as-') ? 3_200 : 300));
        if (filling.get(s.guildId) !== me || p.destroyed || !p.current) break; // !current = somebody stopped the music
        try {
          const t = await openTrack(ctx, id);
          if (filling.get(s.guildId) !== me || p.destroyed) return;
          await p.add([makeEntry(t, s.userId)], 'end');
          failed = 0;
        } catch (e) {
          if (++failed > 4) {
            host.log(`web: gave up adding a list: ${errMsg(e)}`);
            break;
          }
        }
      }
      if (filling.get(s.guildId) === me) filling.delete(s.guildId);
    })();
  };

  const discordAction = async (ctx: Ctx, s: Session, body: Record<string, unknown>): Promise<void> => {
    const p = controlled(ctx, s);
    const value = Number(body.value);
    const number = (min: number, max: number): number => {
      if (!Number.isFinite(value)) throw new HttpError(400, 'ค่าไม่ถูกต้อง');
      return Math.min(max, Math.max(min, Math.round(value)));
    };
    /** the queue may have moved since the page drew it: go by the song, not by the number */
    const position = (): number => {
      const i = p.queue.findIndex((e) => e.uid === body.uid);
      if (i < 0) throw new HttpError(409, 'เพลงนี้ไม่อยู่ในคิวแล้ว');
      return i + 1;
    };
    switch (body.type) {
      case 'pause': return p.setPaused(true);
      case 'resume': return p.setPaused(false);
      case 'skip': return void (await p.skip());
      case 'previous': return void (await p.previous());
      case 'seek':
        if (!p.current?.track.info.isSeekable || p.current.track.info.isStream) throw new HttpError(409, 'เพลงนี้เลื่อนไม่ได้');
        return p.seek(number(0, p.current.track.info.length));
      case 'volume': return p.setVolume(number(0, 150));
      case 'shuffle': return p.shuffle();
      case 'loop':
        if (!['off', 'track', 'queue'].includes(String(body.value))) throw new HttpError(400, 'ค่าไม่ถูกต้อง');
        return p.setLoop(body.value as LoopMode);
      case 'jump': return void (await p.skipTo(position()));
      case 'remove': return void (await p.remove(position()));
      case 'clear':
        filling.delete(s.guildId);
        return void (await p.clear());
      default: throw new HttpError(400, 'ไม่รู้จักคำสั่งนี้');
    }
  };

  /** server-sent events: the whole state on every change, and the play position now and then */
  const discordEvents = (req: IncomingMessage, res: ServerResponse, s: Session): void => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    let last = '';
    let sentAt = 0;
    let expected = 0;
    const tick = (): void => {
      try {
        const ctx = ready();
        const state = discordState(ctx, s);
        const p = ctx.getPlayer(s.guildId);
        const at = p?.position() ?? 0;
        const text = JSON.stringify(state);
        const now = Date.now();
        const drift = Math.abs(at - (expected + (state.paused || !state.current ? 0 : now - sentAt)));
        if (text !== last || drift > 1200 || now - sentAt > 15_000) {
          res.write(`data: ${JSON.stringify({ ...state, position: Math.round(at) })}\n\n`);
          last = text;
          sentAt = now;
          expected = at;
        }
      } catch (e) {
        const text = JSON.stringify({ error: errMsg(e) });
        if (text !== last || Date.now() - sentAt > 15_000) {
          res.write(`data: ${text}\n\n`);
          sentAt = Date.now();
        }
        last = text;
      }
    };
    const timer = setInterval(tick, 400);
    req.on('close', () => clearInterval(timer));
    tick();
  };

  // ---------------------------------------------------------------- search
  const search = async (ctx: Ctx, q: string, source: string, anonymous: boolean) => {
    const text = q.trim().slice(0, 500);
    if (!text) return { title: null, tracks: [] };
    if (!(source in SOURCES)) source = config.defaultSource;
    // a stranger may search, but not make the audio server open an address of his choice
    const direct = /^(https?:\/\/|[a-z]+:)/i.test(text) && toIdentifier(text, source) === text;
    if (anonymous && direct) throw new HttpError(403, 'ต้องเข้าผ่าน /web ใน Discord ก่อนจึงจะเปิดลิงก์ได้', 'sign_in');
    const r: LoadResult = await ctx.node.loadTracks(toIdentifier(text, source));
    switch (r.loadType) {
      case 'track': return { title: null, tracks: [trackView(r.data)] };
      case 'search': return { title: null, tracks: r.data.slice(0, 40).map(trackView) };
      case 'playlist': return { title: r.data.info.name, tracks: r.data.tracks.slice(0, config.maxPlaylistTracks).map(trackView) };
      case 'empty': return { title: null, tracks: [] };
      case 'error': throw new HttpError(502, `แหล่งเพลงตอบกลับว่า: ${r.data.message.replace(/^HTTP \d+: /, '')}`, 'source');
    }
  };

  /** every song of an album, looked up by AnyaWave like a pasted link */
  const album = async (ctx: Ctx, id: string) => {
    const link = albumLink(id);
    if (!link) throw new HttpError(404, 'ไม่พบอัลบั้มนี้');
    const r = await ctx.node.loadTracks(link);
    if (r.loadType === 'error') throw new HttpError(502, `เปิดอัลบั้มไม่ได้: ${r.data.message.replace(/^HTTP \d+: /, '')}`, 'source');
    if (r.loadType !== 'playlist' || !r.data.tracks.length) throw new HttpError(404, 'อัลบั้มนี้ไม่มีเพลงที่เปิดได้');
    return { id, title: r.data.info.name.replace(/ - (Single|EP)$/i, ''), tracks: r.data.tracks.slice(0, config.maxPlaylistTracks).map(trackView) };
  };

  // ---------------------------------------------------------------- sound
  const gone = (req: IncomingMessage, res: ServerResponse): AbortSignal => {
    const a = new AbortController();
    res.on('close', () => a.abort());
    req.on('aborted', () => a.abort());
    return a.signal;
  };

  const stream = async (req: IncomingMessage, res: ServerResponse, id: string, from: number): Promise<void> => {
    const track = await openTrack(ready(), id);
    const signal = gone(req, res);
    const shared = audio().get(id, track);
    const parts = shared.read(from, signal);
    let first: IteratorResult<Buffer>;
    try {
      first = await parts.next(); // errors are still an ordinary answer up to here
    } catch (e) {
      if (signal.aborted) return;
      throw new HttpError(502, `เปิดเสียงเพลงนี้ไม่ได้: ${errMsg(e)}`, 'audio');
    }
    res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Cache-Control': 'no-store' });
    if (first.value) res.write(first.value);
    for await (const chunk of parts) {
      if (!res.write(chunk)) {
        await new Promise<void>((r) => {
          const go = (): void => { res.off('drain', go); res.off('close', go); r(); };
          res.on('drain', go);
          res.on('close', go);
        });
      }
    }
    res.end();
  };

  /** browsers without Media Source Extensions (iOS before 17.1): the finished file, with ranges */
  const file = async (req: IncomingMessage, res: ServerResponse, id: string): Promise<void> => {
    const track = await openTrack(ready(), id);
    const signal = gone(req, res);
    const shared = audio().get(id, track);
    let data: Buffer;
    try {
      data = await shared.whole(signal);
    } catch (e) {
      throw new HttpError(502, `เปิดเสียงเพลงนี้ไม่ได้: ${errMsg(e)}`, 'audio');
    }
    if (signal.aborted) return;
    const head: http.OutgoingHttpHeaders = { 'Content-Type': 'audio/aac', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (m) {
      const a = Number(m[1]);
      const b = Math.min(m[2] ? Number(m[2]) : data.length - 1, data.length - 1);
      if (a > b) {
        res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
        res.end();
        return;
      }
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${a}-${b}/${data.length}`, 'Content-Length': b - a + 1 });
      res.end(data.subarray(a, b + 1));
      return;
    }
    res.writeHead(200, { ...head, 'Content-Length': data.length });
    res.end(data);
  };

  // ---------------------------------------------------------------- routes
  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    const get = req.method === 'GET' || req.method === 'HEAD';

    if (get && (p === '/health' || p === '/healthz')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(host.health());
      return;
    }
    const f = get ? files.get(p) : undefined;
    if (f) {
      const head = {
        ETag: f.etag,
        'Cache-Control': p.startsWith('/fonts/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        'Content-Type': f.type,
        'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data: https://*.mzstatic.com https://*.dzcdn.net; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      };
      if (req.headers['if-none-match'] === f.etag) {
        res.writeHead(304, head);
        res.end();
        return;
      }
      res.writeHead(200, { ...head, 'Content-Length': f.data.length });
      res.end(req.method === 'HEAD' ? undefined : f.data);
      return;
    }
    if (!p.startsWith('/api/')) throw new HttpError(404, 'ไม่พบหน้านี้');

    const m = /^\/api\/(stream|file|art|warm)\/([\w-]{4,40})$/.exec(p);
    if (m) {
      const [, what, id] = m as unknown as [string, string, string];
      if (what === 'warm' && req.method === 'POST') {
        const { key } = listener(req);
        await readBody(req);
        limit(`stream:${key}`, 60);
        audio().get(id, await openTrack(ready(), id)).warm();
        json(res, 200, {});
        return;
      }
      if (!get) throw new HttpError(405, 'ใช้วิธีนี้ไม่ได้');
      const { key } = listener(req);
      if (what === 'art') {
        limit(`art:${key}`, 400);
        const art = await fetchArt((await openTrack(ready(), id)).info.artworkUrl ?? '');
        res.writeHead(200, { 'Content-Type': art.type, 'Content-Length': art.data.length, 'Cache-Control': 'private, max-age=86400' });
        res.end(art.data);
        return;
      }
      limit(`stream:${key}`, 60);
      if (what === 'stream') await stream(req, res, id, Math.max(0, Number(url.searchParams.get('t')) || 0));
      else await file(req, res, id);
      return;
    }

    switch (`${req.method} ${p}`) {
      case 'GET /api/me': {
        const s = readSession(req);
        const guild = s ? host.ctx()?.client.guilds.cache.get(s.guildId) : undefined;
        json(res, 200, {
          signedIn: !!s,
          server: guild?.name ?? null,
          canListen: !!s || config.webPublic,
          sources: Object.entries(SOURCES).map(([id, name]) => ({ id, name: id === 'radiosearch' ? 'สถานีวิทยุ' : name })),
          source: config.defaultSource,
        });
        return;
      }
      case 'POST /api/login': {
        limit(`login:${who(req, null)}`, 20);
        const token = String((await readBody(req)).token ?? '');
        const s = logins.get(token);
        logins.delete(token);
        if (!s || s.until < Date.now()) throw new HttpError(401, 'ลิงก์นี้ใช้ไปแล้วหรือหมดอายุ พิมพ์ /web ใน Discord เพื่อรับลิงก์ใหม่', 'bad_link');
        res.setHeader('Set-Cookie', makeCookie(s));
        json(res, 200, {});
        return;
      }
      case 'POST /api/logout':
        await readBody(req);
        res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
        json(res, 200, {});
        return;
      case 'GET /api/search': {
        const { session, key } = listener(req);
        limit(`search:${key}`, 60);
        json(res, 200, await search(ready(), url.searchParams.get('q') ?? '', url.searchParams.get('source') ?? '', !session));
        return;
      }
      case 'GET /api/albums': {
        const { key } = listener(req);
        limit(`search:${key}`, 60);
        const q = (url.searchParams.get('q') ?? '').trim();
        json(res, 200, { albums: q && !/^[a-z]+:/i.test(q) ? await searchAlbums(q) : [] });
        return;
      }
      // the feed of the start page, piece by piece
      case 'GET /api/feed': {
        const { key } = listener(req);
        limit(`feed:${key}`, 180);
        const heard = (url.searchParams.get('heard') ?? '').split('|').map((x) => x.trim().slice(0, 80)).filter(Boolean);
        json(res, 200, await feed(url.searchParams.get('at') ?? '', heard));
        return;
      }
      case 'GET /api/mix': {
        const { key } = listener(req);
        limit(`feed:${key}`, 180);
        const m = await mix(url.searchParams.get('id') ?? '');
        if (!m?.songs.length) throw new HttpError(404, 'ไม่พบรายการเพลงนี้');
        json(res, 200, { title: m.title, tracks: m.songs });
        return;
      }
      // the search page before anything is typed: the server's own songs and the genres
      case 'GET /api/discover': {
        const { session, key } = listener(req);
        limit(`feed:${key}`, 180);
        const guild = session ? host.ctx()?.client.guilds.cache.get(session.guildId) : undefined;
        const played = session ? host.history.of(session.guildId) : [];
        json(res, 200, { server: guild?.name ?? null, often: played.slice(0, 24).map((x) => trackView(x.track)), genres: await genres() });
        return;
      }
      case 'GET /api/picks': {
        const { session, key } = listener(req);
        limit(`feed:${key}`, 180);
        json(res, 200, await picks(session ? host.history.of(session.guildId) : [], Math.min(500, Math.max(0, Math.floor(Number(url.searchParams.get('at'))) || 0))));
        return;
      }
      // what the lists do not say about a song: its length
      case 'GET /api/song': {
        const { key } = listener(req);
        limit(`stream:${key}`, 60);
        json(res, 200, { length: (await openTrack(ready(), url.searchParams.get('id'))).info.length });
        return;
      }
      case 'GET /api/album': {
        const { key } = listener(req);
        limit(`search:${key}`, 60);
        json(res, 200, await album(ready(), url.searchParams.get('id') ?? ''));
        return;
      }
      case 'GET /api/album-of': {
        const { key } = listener(req);
        limit(`search:${key}`, 60);
        const id = await albumOf(await openTrack(ready(), url.searchParams.get('track')));
        if (!id) throw new HttpError(404, 'หาอัลบั้มของเพลงนี้ไม่เจอ ลองค้นหาชื่ออัลบั้มแทน');
        json(res, 200, { id });
        return;
      }
      case 'GET /api/discord/events':
        discordEvents(req, res, member(req));
        return;
      case 'POST /api/discord/play': {
        const s = member(req);
        const body = await readBody(req);
        limit(`play:${s.userId}`, 40);
        json(res, 200, await discordPlay(ready(), s, body));
        return;
      }
      case 'POST /api/discord/action': {
        const s = member(req);
        const body = await readBody(req);
        limit(`action:${s.userId}`, 300);
        await discordAction(ready(), s, body);
        json(res, 200, {});
        return;
      }
      default:
        throw new HttpError(404, 'ไม่พบหน้านี้');
    }
  };

  const server = http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    route(req, res).catch((e: unknown) => {
      if (!(e instanceof HttpError)) host.log(`web: ${req.method} ${(req.url ?? '').split('?')[0]}: ${errMsg(e)}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpError) json(res, e.status, { error: e.message, code: e.code });
      else json(res, 502, { error: errMsg(e), code: 'failed' });
    });
  });
  server.listen(config.port, () => host.log(`web player on ${config.webUrl} (port ${config.port})`));

  return {
    close() {
      cache?.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
