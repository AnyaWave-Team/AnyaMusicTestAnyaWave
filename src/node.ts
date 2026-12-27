import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

// ------------------------------------------------------------------ Lavalink v4 / AnyaWave types
export interface TrackInfo {
  identifier: string;
  isSeekable: boolean;
  author: string;
  length: number;
  isStream: boolean;
  position: number;
  title: string;
  uri?: string | null;
  artworkUrl?: string | null;
  isrc?: string | null;
  sourceName: string;
}

export interface Track {
  encoded: string;
  info: TrackInfo;
  pluginInfo: Record<string, unknown>;
  userData: Record<string, unknown>;
}

export interface LoadError {
  message: string;
  severity: string;
  cause: string;
}

export type LoadResult =
  | { loadType: 'track'; data: Track }
  | { loadType: 'playlist'; data: { info: { name: string; selectedTrack: number }; pluginInfo: Record<string, unknown>; tracks: Track[] } }
  | { loadType: 'search'; data: Track[] }
  | { loadType: 'empty'; data: Record<string, never> }
  | { loadType: 'error'; data: LoadError };

export interface PlayerState {
  time: number;
  position: number;
  connected: boolean;
  ping: number;
}

export interface FrameStats {
  sent: number;
  nulled: number;
  deficit: number;
}

export interface NodeStats {
  players: number;
  playingPlayers: number;
  uptime: number;
  memory: { free: number; used: number; allocated: number; reservable: number };
  cpu: { cores: number; systemLoad: number; lavalinkLoad: number };
  frameStats?: FrameStats | null;
  [key: string]: unknown;
}

export interface TrackException {
  message: string | null;
  severity: string;
  cause: string;
}

export type NodeEvent =
  | { op: 'event'; type: 'TrackStartEvent'; guildId: string; track: Track }
  | { op: 'event'; type: 'TrackEndEvent'; guildId: string; track: Track; reason: string }
  | { op: 'event'; type: 'TrackExceptionEvent'; guildId: string; track: Track; exception: TrackException }
  | { op: 'event'; type: 'TrackStuckEvent'; guildId: string; track: Track; thresholdMs: number }
  | { op: 'event'; type: 'WebSocketClosedEvent'; guildId: string; code: number; reason: string; byRemote: boolean };

export interface PlayerUpdateMsg {
  op: 'playerUpdate';
  guildId: string;
  state: PlayerState;
}

export type RepeatMode = 'off' | 'track' | 'queue';

export interface QueueView {
  tracks: Track[];
  history: Track[];
  repeat: RepeatMode;
  revision: string;
}

export interface PlayerView {
  guildId: string;
  status: 'idle' | 'paused' | 'playing';
  track: Track | null;
  positionMs: number;
  paused: boolean;
  volume: number;
  filters: Record<string, unknown>;
  crossfade: { durationMs: number; mode: 'smart' | 'fixed' | 'off' };
  voice: { connected: boolean; pingMs: number; endpoint: string | null; channelId: string | null };
  queue: QueueView;
  sleep: { remainingMs: number; action: 'pause' | 'stop' } | null;
}

/** what GET .../snapshot returns; sent back unchanged to restore a player */
export interface Snapshot {
  version: number;
  current: { encoded: string; userData: Record<string, unknown> } | null;
  positionMs: number;
  queue: { encoded: string; userData: Record<string, unknown> }[];
  repeat: RepeatMode;
  volume: number;
  paused: boolean;
  filters: Record<string, unknown>;
  crossfade: { durationMs: number; mode: string };
}

/** body of PATCH /v5/sessions/{sessionId}/players/{guildId}; unknown fields are refused */
export interface UpdatePlayerBody {
  track?: { encoded?: string; query?: string; userData?: Record<string, unknown> };
  positionMs?: number;
  endTimeMs?: number;
  volume?: number;
  paused?: boolean;
  filters?: Record<string, unknown>;
  voice?: { token: string; endpoint: string; sessionId: string; channelId: string };
  crossfade?: { durationMs: number; mode: 'smart' | 'fixed' | 'off' };
  noReplace?: boolean;
}

export class NodeError extends Error {
  constructor(public status: number, message: string, public code = '') {
    super(message);
    this.name = 'NodeError';
  }
}

interface ErrorBody {
  message?: string;
  error?: string | { code?: string; message?: string };
  trace?: string;
}

// ------------------------------------------------------------------ the node client
/**
 * AnyaWave client: API v5 for tracks, players and the queue; the v4 WebSocket for the session and events
 * (v5 has no socket of its own); a few v4 / extra endpoints for diagnostics.
 */
export class AnyaWaveNode extends EventEmitter {
  sessionId: string | null = null;
  connected = false;
  stats: NodeStats | null = null;

  private ws: WebSocket | null = null;
  private attempt = 0;
  private closing = false;
  private resumeId: string | null = null;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly baseUrl: string,
    private readonly password: string,
    private readonly userId: string,
    private readonly clientName = 'AnyaWave-TestBot/2.0',
  ) {
    super();
  }

  // ---------------------------------------------------------------- websocket
  connect(): void {
    if (this.closing) return;
    const url = `${this.baseUrl.replace(/^http/i, 'ws')}/v4/websocket`;
    const ws = new WebSocket(url, {
      headers: {
        Authorization: this.password,
        'User-Id': this.userId,
        'Client-Name': this.clientName,
        ...(this.resumeId ? { 'Session-Id': this.resumeId } : {}),
      },
      handshakeTimeout: 15000,
    });
    this.ws = ws;

    ws.on('open', () => {
      this.attempt = 0;
      this.connected = true;
    });

    ws.on('message', (raw: WebSocket.RawData) => {
      let msg: { op?: string; [key: string]: unknown };
      try {
        msg = JSON.parse(raw.toString()) as typeof msg;
      } catch {
        return;
      }
      this.onMessage(msg);
    });

    ws.on('error', (e: Error) => {
      const hint = /401/.test(e.message) ? ' (wrong ANYAWAVE_PASSWORD?)' : /429/.test(e.message) ? ' (locked after wrong passwords, wait a bit)' : '';
      this.emit('warn', `websocket error: ${e.message}${hint}`);
    });

    ws.on('close', (code: number, reason: Buffer) => {
      const wasConnected = this.connected;
      this.connected = false;
      this.sessionId = null;
      if (this.ws === ws) this.ws = null;
      if (wasConnected) this.emit('disconnected', code, reason.toString());
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.closing || this.retryTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.attempt++, 5));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private onMessage(msg: { op?: string; [key: string]: unknown }): void {
    switch (msg.op) {
      case 'ready':
        this.sessionId = String(msg.sessionId ?? '');
        this.resumeId = this.sessionId;
        // keep the players alive for 60 s if only the connection drops
        void this.json('PATCH', `/v4/sessions/${this.sessionId}`, { resuming: true, timeout: 60 })
          .catch((e: Error) => this.emit('warn', `could not enable resume: ${e.message}`));
        this.emit('ready', msg);
        break;
      case 'playerUpdate':
        this.emit('playerUpdate', msg as unknown as PlayerUpdateMsg);
        break;
      case 'stats':
        this.stats = msg as unknown as NodeStats;
        this.emit('stats', this.stats);
        break;
      case 'event':
        this.emit('event', msg as unknown as NodeEvent);
        break;
      default:
        break;
    }
  }

  close(): void {
    this.closing = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ws?.close(1000, 'bye');
  }

  // ---------------------------------------------------------------- REST
  private async request(method: string, path: string, body?: unknown, timeoutMs = 35000, extra: Record<string, string> = {}): Promise<string> {
    const headers: Record<string, string> = { Authorization: this.password, ...extra };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      let code = '';
      try {
        const j = JSON.parse(text) as ErrorBody;
        if (j.error && typeof j.error === 'object') {
          code = j.error.code ?? '';
          msg = j.error.message ?? msg;
        } else msg = j.message ?? j.error ?? msg;
      } catch {
        /* plain text error */
      }
      throw new NodeError(res.status, `HTTP ${res.status}: ${msg || res.statusText}`, code);
    }
    return text;
  }

  private async json<T>(method: string, path: string, body?: unknown, timeoutMs?: number, extra?: Record<string, string>): Promise<T> {
    const text = await this.request(method, path, body, timeoutMs, extra);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private requireSession(): string {
    if (!this.sessionId) throw new NodeError(0, 'AnyaWave is not connected right now (it may be waking up or restarting). Try again in a few seconds.');
    return this.sessionId;
  }

  // ---------------------------------------------------------------- API v5 (docs/api-v5.md in AnyaWave)
  async loadTracks(identifier: string): Promise<LoadResult> {
    try {
      const r = await this.json<{ type: string; tracks: Track[]; playlist?: { name: string; selectedTrack: number } }>(
        'GET', `/v5/tracks?query=${encodeURIComponent(identifier)}`);
      if (r.type === 'track') return { loadType: 'track', data: r.tracks[0]! };
      if (r.type === 'search') return { loadType: 'search', data: r.tracks };
      if (r.type === 'playlist') return { loadType: 'playlist', data: { info: r.playlist!, pluginInfo: {}, tracks: r.tracks } };
      return { loadType: 'empty', data: {} };
    } catch (e) {
      // v5 answers a failed lookup with 502
      if (e instanceof NodeError && e.status === 502) return { loadType: 'error', data: { message: e.message, severity: 'common', cause: '' } };
      throw e;
    }
  }

  private playerPath(guildId: string): string {
    return `/v5/sessions/${this.requireSession()}/players/${guildId}`;
  }

  /** one v5 call on a player. `key` = Idempotency-Key, `revision` = If-Match */
  async player<T = PlayerView>(method: string, guildId: string, sub = '', body?: unknown, opts: { key?: string; revision?: string } = {}): Promise<T> {
    const headers: Record<string, string> = {};
    if (opts.key) headers['Idempotency-Key'] = opts.key;
    if (opts.revision) headers['If-Match'] = `"${opts.revision}"`;
    const run = () => this.json<T>(method, `${this.playerPath(guildId)}${sub}`, body, undefined, headers);
    try {
      return await run();
    } catch (e) {
      // with a key a repeat is harmless, so a lost answer is retried once
      if (opts.key && !(e instanceof NodeError)) return run();
      throw e;
    }
  }

  async destroyPlayer(guildId: string): Promise<void> {
    if (!this.sessionId) return;
    await this.request('DELETE', this.playerPath(guildId));
  }

  /** server-sent `player` events of one player; returns when the stream ends or `signal` aborts */
  async watchPlayer(guildId: string, onPlayer: (v: PlayerView) => void, signal: AbortSignal): Promise<void> {
    const res = await fetch(`${this.baseUrl}${this.playerPath(guildId)}/events`, { headers: { Authorization: this.password }, signal });
    if (!res.ok || !res.body) throw new NodeError(res.status, `HTTP ${res.status}: cannot open the event stream`);
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buf.indexOf('\n\n')) >= 0) {
        const data = buf.slice(0, end).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
        buf = buf.slice(end + 2);
        if (data) onPlayer(JSON.parse(data) as PlayerView);
      }
    }
  }

  v5Index(): Promise<{ api: string; stability: string; features: string[] }> {
    return this.json('GET', '/v5');
  }

  v5Node(): Promise<Record<string, any>> {
    return this.json('GET', '/v5/node');
  }

  v5Presets(): Promise<{ presets: { name: string }[] }> {
    return this.json('GET', '/v5/presets');
  }

  info(): Promise<Record<string, any>> {
    return this.json('GET', '/v4/info');
  }

  version(): Promise<string> {
    return this.request('GET', '/version', undefined, 10000);
  }

  /** AnyaWave: filter schema + presets */
  filterSchema(): Promise<Record<string, any>> {
    return this.json('GET', '/v4/filters');
  }

  /** AnyaWave: hi-fi tiers (public, no password) */
  hifiTiers(): Promise<Record<string, any>> {
    return this.json('GET', '/hifi/tiers');
  }

  /** AnyaWave debug: decode `secs` seconds of `url` and report speed (realtime_factor > 1 = fast enough) */
  probe(url: string, secs: number): Promise<Record<string, any>> {
    return this.json('GET', `/debug/probe?url=${encodeURIComponent(url)}&secs=${secs}&key=${encodeURIComponent(this.password)}`, undefined, 120000);
  }

  /** AnyaWave debug: SoundCloud diagnostics for a link */
  debugSoundCloud(url: string): Promise<Record<string, any>> {
    return this.json('GET', `/debug/sc?url=${encodeURIComponent(url)}&key=${encodeURIComponent(this.password)}`, undefined, 60000);
  }

  // ---------------------------------------------------------------- antutu benchmark (AnyaWave /antutu/*)
  antutuStart(opts: { maxRooms?: number; durationSecs?: number; force?: boolean }): Promise<Record<string, any>> {
    return this.json('POST', '/antutu/start', opts, 20000);
  }

  antutuStatus(): Promise<Record<string, any>> {
    return this.json('GET', '/antutu/status', undefined, 15000);
  }

  antutuStop(): Promise<Record<string, any>> {
    return this.json('POST', '/antutu/stop', {}, 15000);
  }

  antutuReport(): Promise<Record<string, any>> {
    return this.json('GET', '/antutu/report', undefined, 30000);
  }

  /** Round trip of GET /health in ms */
  async ping(): Promise<number> {
    const t = Date.now();
    await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(15000) });
    return Date.now() - t;
  }

  /**
   * AnyaWave: open /hifi/stream for the web player. The password travels in a header, so it never reaches a browser.
   * All encoder slots taken (AW_HIFI_MAX) = 503: wait a little and try again.
   */
  async openAudio(url: string, tier: string, startSeconds: number, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const q = new URLSearchParams({ url, tier });
    if (startSeconds > 0) q.set('t', startSeconds.toFixed(3));
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${this.baseUrl}/hifi/stream?${q.toString()}`, { headers: { Authorization: this.password }, signal });
      if (res.ok && res.body) return res.body as unknown as AsyncIterable<Uint8Array>;
      const text = (await res.text()).slice(0, 200);
      if (res.status === 503 && /busy/i.test(text)) {
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 2000));
          signal.throwIfAborted();
          continue;
        }
        throw new NodeError(503, 'AnyaWave is encoding for other listeners right now. Try again in a moment.', 'busy');
      }
      throw new NodeError(res.status, `HTTP ${res.status}: ${text || res.statusText}`);
    }
  }

  /** AnyaWave: hi-fi stream URL. It contains the password: only show it to the owner, privately. */
  hifiStreamUrl(opts: { url: string; tier?: string; format?: string; startSeconds?: number; filters?: Record<string, unknown> }): string {
    const q = new URLSearchParams({ key: this.password, url: opts.url });
    if (opts.tier) q.set('tier', opts.tier);
    if (opts.format) q.set('format', opts.format);
    if (opts.startSeconds) q.set('t', String(opts.startSeconds));
    if (opts.filters && Object.keys(opts.filters).length) q.set('filters', JSON.stringify(opts.filters));
    return `${this.baseUrl}/hifi/stream?${q.toString()}`;
  }
}
