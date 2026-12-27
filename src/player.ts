import { config } from './config';
import { NodeError, type AnyaWaveNode, type NodeEvent, type PlayerState, type PlayerView, type QueueView, type RepeatMode, type Snapshot, type Track, type UpdatePlayerBody } from './node';
import { errMsg } from './util';

export type LoopMode = RepeatMode;
export type FadeMode = 'smart' | 'fixed' | 'off';

/** a track with what travels in its userData: who asked, and an id that tells two copies apart */
export interface Entry {
  uid: string;
  track: Track;
  requesterId: string;
}

let uidCounter = 0;
export function makeEntry(track: Track, requesterId: string): Entry {
  return { uid: `${Date.now().toString(36)}-${++uidCounter}`, track, requesterId };
}

function entryOf(t: Track): Entry {
  return { uid: String(t.userData?.uid ?? t.encoded), track: t, requesterId: String(t.userData?.by ?? '') };
}

/** what the player needs from the rest of the bot */
export interface PlayerHost {
  node: AnyaWaveNode;
  sendVoiceState(guildId: string, channelId: string | null): void;
  say(channelId: string | null, text: string): void;
  announce(player: GuildPlayer): void;
  /** the song, pause or voice channel may have changed */
  changed(player: GuildPlayer): void;
  /** the bot is about to leave */
  leaving(guildId: string): Promise<void>;
  removePlayer(guildId: string): void;
  log(msg: string): void;
}

interface Waiter {
  ok: () => void;
  fail: (e: Error) => void;
}

const RECONNECT_CODES_GIVE_UP_PER_MINUTE = 3;
const SNAPSHOT_EVERY_MS = 15_000;

/**
 * One server. The queue, repeat, history, gapless hand-over and crossfade all live in AnyaWave (API v5);
 * this class keeps a mirror for the messages, does the Discord voice hand-shake and keeps a snapshot
 * so the player can be restored after AnyaWave restarts.
 */
export class GuildPlayer {
  queue: Entry[] = [];
  current: Entry | null = null;
  history: Entry[] = [];
  loop: LoopMode = 'off';
  volume = 100;
  paused = false;
  filters: Record<string, unknown> = {};
  crossfade: { durationMs: number; mode: FadeMode } = {
    durationMs: config.defaultCrossfadeMs,
    mode: config.defaultCrossfadeMs > 0 ? 'smart' : 'off',
  };
  sleep: PlayerView['sleep'] = null;
  revision = '';
  textChannelId: string | null = null;
  voiceChannelId: string | null = null;
  ping = -1;
  wsConnected = false;
  destroyed = false;

  private sessionId: string | null = null;
  private vToken: string | null = null;
  private vEndpoint: string | null = null;
  private sentVoiceKey = '';
  private voiceReady = false;
  private waiters: Waiter[] = [];
  private reconnecting = false;
  private reconnectTimes: number[] = [];

  private announcedUid: string | null = null;
  private posMs = 0;
  private posAt = Date.now();
  private nodeDown = false;
  private snapshot: Snapshot | null = null;
  private snapshotAt = 0;

  private endTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private aloneTimer: NodeJS.Timeout | null = null;
  private alone = false;
  private autoPaused = false;

  constructor(readonly guildId: string, private readonly host: PlayerHost) {}

  // ================================================================ voice
  async join(channelId: string): Promise<void> {
    if (this.voiceChannelId === channelId && this.voiceReady) return;
    if (this.voiceChannelId !== channelId) {
      this.voiceReady = false;
      this.sentVoiceKey = '';
    }
    this.voiceChannelId = channelId;
    const wait = this.waitVoice(15000);
    this.host.sendVoiceState(this.guildId, channelId);
    await wait;
  }

  private waitVoice(ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const w: Waiter = { ok: () => {}, fail: () => {} };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error('Timed out joining the voice channel. Check that I have Connect and Speak there.'));
      }, ms);
      w.ok = () => {
        clearTimeout(timer);
        resolve();
      };
      w.fail = (e: Error) => {
        clearTimeout(timer);
        reject(e);
      };
      this.waiters.push(w);
    });
  }

  /** VOICE_STATE_UPDATE of the bot itself */
  handleVoiceState(d: { channel_id: string | null; session_id: string }): void {
    if (d.channel_id === null) {
      if (this.reconnecting || this.destroyed) return;
      this.host.say(this.textChannelId, '👋 I was disconnected from the voice channel.');
      void this.destroy(false);
      return;
    }
    this.sessionId = d.session_id;
    this.voiceChannelId = d.channel_id;
    if (this.current) this.host.changed(this);
    this.trySendVoice();
  }

  /** VOICE_SERVER_UPDATE */
  handleVoiceServer(d: { token: string; endpoint: string | null }): void {
    if (!d.endpoint) return; // Discord is moving the voice server: wait for the next update
    this.vToken = d.token;
    this.vEndpoint = d.endpoint;
    this.trySendVoice();
  }

  private voiceBody(): NonNullable<UpdatePlayerBody['voice']> | null {
    if (!this.sessionId || !this.vToken || !this.vEndpoint || !this.voiceChannelId) return null;
    return { token: this.vToken, endpoint: this.vEndpoint, sessionId: this.sessionId, channelId: this.voiceChannelId };
  }

  private trySendVoice(): void {
    const voice = this.voiceBody();
    if (!voice) return;
    const key = `${voice.sessionId}|${voice.token}|${voice.endpoint}|${voice.channelId}`;
    if (key === this.sentVoiceKey) return;
    this.sentVoiceKey = key;
    this.patch({ voice, volume: this.volume, filters: this.filters, crossfade: this.crossfade })
      .then(() => {
        this.voiceReady = true;
        this.waiters.splice(0).forEach((w) => w.ok());
      })
      .catch((e: unknown) => {
        this.sentVoiceKey = '';
        this.host.log(`[${this.guildId}] voice update failed: ${errMsg(e)}`);
        this.waiters.splice(0).forEach((w) => w.fail(new Error(`AnyaWave refused the voice connection: ${errMsg(e)}`)));
      });
  }

  /** leave + join again to get a fresh Discord voice session (used after the voice websocket died) */
  private reconnectVoice(): void {
    const ch = this.voiceChannelId;
    if (!ch) return;
    this.reconnecting = true;
    this.sentVoiceKey = '';
    this.voiceReady = false;
    this.vToken = null;
    this.vEndpoint = null;
    this.sessionId = null;
    this.host.sendVoiceState(this.guildId, null);
    setTimeout(() => {
      if (this.destroyed) return;
      this.host.sendVoiceState(this.guildId, ch);
      setTimeout(() => {
        this.reconnecting = false;
      }, 5000);
    }, 800);
  }

  // ================================================================ mirror of the server state
  private apply(v: PlayerView): void {
    this.current = v.track ? entryOf(v.track) : null;
    this.paused = v.paused;
    this.volume = v.volume;
    this.filters = v.filters ?? {};
    this.crossfade = v.crossfade;
    this.sleep = v.sleep;
    this.posMs = v.positionMs;
    this.posAt = Date.now();
    this.applyQueue(v.queue);
    if (this.current) this.cancelIdle();
    this.host.changed(this);
  }

  private applyQueue(q: QueueView): void {
    this.queue = q.tracks.map(entryOf);
    this.history = q.history.map(entryOf);
    this.loop = q.repeat;
    this.revision = q.revision;
  }

  async refresh(): Promise<void> {
    this.apply(await this.host.node.player('GET', this.guildId));
  }

  private async patch(body: UpdatePlayerBody): Promise<void> {
    this.apply(await this.host.node.player('PATCH', this.guildId, '', body));
  }

  private async act(body: Record<string, unknown>, key?: string): Promise<void> {
    this.apply(await this.host.node.player('POST', this.guildId, '/actions', body, { key }));
    this.saveSoon();
  }

  /** a queue edit; with `guard` it only happens if the queue is still the one we last saw */
  private async edit(method: string, sub: string, body?: unknown, guard = false): Promise<void> {
    try {
      const q = await this.host.node.player<QueueView>(method, this.guildId, `/queue${sub}`, body, { revision: guard ? this.revision : undefined });
      this.applyQueue(q);
      this.saveSoon();
    } catch (e) {
      if (e instanceof NodeError && e.code === 'revision_mismatch') {
        await this.refresh();
        throw new Error('The queue just changed. Check /queue and try again.');
      }
      throw e;
    }
  }

  private saveSoon(): void {
    void this.saveSnapshot().catch((e: unknown) => this.host.log(`[${this.guildId}] snapshot failed: ${errMsg(e)}`));
  }

  async saveSnapshot(): Promise<Snapshot> {
    this.snapshotAt = Date.now();
    this.snapshot = await this.host.node.player<Snapshot>('GET', this.guildId, '/snapshot');
    return this.snapshot;
  }

  async loadSnapshot(s: Snapshot): Promise<void> {
    this.apply(await this.host.node.player('PUT', this.guildId, '/snapshot', s));
    this.saveSoon();
  }

  // ================================================================ queue
  /** add tracks; AnyaWave starts playing when idle. Returns the 1-based position of the first one (0 = started now). */
  async add(entries: Entry[], where: 'end' | 'next' = 'end', key?: string): Promise<number> {
    this.cancelIdle();
    const wasIdle = !this.current;
    const tracks = entries.map((e) => ({ encoded: e.track.encoded, userData: { uid: e.uid, by: e.requesterId } }));
    const q = await this.host.node.player<QueueView>('POST', this.guildId, '/queue/items', { tracks, ...(where === 'next' ? { position: 0 } : {}) }, { key });
    this.applyQueue(q);
    await this.refresh();
    this.saveSoon();
    if (wasIdle && this.current?.uid === entries[0]?.uid) return 0;
    return this.queue.findIndex((e) => e.uid === entries[0]?.uid) + 1;
  }

  async skip(key?: string): Promise<boolean> {
    if (!this.current) return false;
    await this.act({ type: 'skip' }, key);
    return true;
  }

  async previous(key?: string): Promise<boolean> {
    try {
      await this.act({ type: 'previous' }, key);
      return true;
    } catch (e) {
      if (!(e instanceof NodeError) || e.status !== 409) throw e;
      if (!this.current || this.current.track.info.isStream) return false;
      await this.seek(0);
      return true;
    }
  }

  async skipTo(index1: number): Promise<boolean> {
    await this.refresh();
    if (!this.current || index1 < 1 || index1 > this.queue.length) return false;
    this.apply(await this.host.node.player('POST', this.guildId, '/queue/jump', { index: index1 - 1 }, { revision: this.revision }));
    this.saveSoon();
    return true;
  }

  async stop(): Promise<void> {
    await this.edit('DELETE', '');
    await this.act({ type: 'stop' });
    this.announcedUid = null;
    this.startIdle();
  }

  async remove(index1: number): Promise<Entry | null> {
    await this.refresh();
    const e = this.queue[index1 - 1];
    if (!e) return null;
    await this.edit('DELETE', `/items/${index1 - 1}`, undefined, true);
    return e;
  }

  async move(from1: number, to1: number): Promise<boolean> {
    await this.refresh();
    if (!this.queue[from1 - 1] || !this.queue[to1 - 1]) return false;
    await this.edit('POST', '/move', { from: from1 - 1, to: to1 - 1 }, true);
    return true;
  }

  async clear(): Promise<number> {
    await this.refresh();
    const n = this.queue.length;
    await this.edit('DELETE', '');
    return n;
  }

  shuffle(): Promise<void> { return this.edit('POST', '/shuffle'); }
  undo(): Promise<void> { return this.edit('POST', '/undo'); }
  dedupe(): Promise<void> { return this.edit('POST', '/dedupe'); }
  fair(): Promise<void> { return this.edit('POST', '/fair', { by: 'by' }); }
  setLoop(mode: LoopMode): Promise<void> { return this.edit('PATCH', '', { repeat: mode }); }

  timeline(): Promise<{ items: { index: number; startsInMs: number | null }[]; endsInMs: number | null }> {
    return this.host.node.player('GET', this.guildId, '/queue/timeline');
  }

  async setSleep(afterMs: number | null, action: 'pause' | 'stop' = 'pause'): Promise<void> {
    if (afterMs === null) await this.host.node.player('DELETE', this.guildId, '/sleep');
    else await this.host.node.player('PUT', this.guildId, '/sleep', { afterMs, action });
    await this.refresh();
  }

  // ================================================================ player controls
  async setPaused(paused: boolean): Promise<void> {
    await this.act({ type: paused ? 'pause' : 'resume' });
  }

  async seek(ms: number): Promise<void> {
    await this.act({ type: 'seek', positionMs: Math.max(0, Math.floor(ms)) });
    this.posMs = ms; // the server applies the seek a moment after it answers
    this.posAt = Date.now();
  }

  setVolume(volume: number): Promise<void> { return this.patch({ volume }); }
  setFilters(filters: Record<string, unknown>): Promise<void> { return this.patch({ filters }); }

  setCrossfade(durationMs: number, mode: FadeMode): Promise<void> {
    return this.patch({ crossfade: durationMs <= 0 || mode === 'off' ? { durationMs: 0, mode: 'off' } : { durationMs, mode } });
  }

  position(): number {
    if (!this.current) return 0;
    const running = !this.paused && !this.nodeDown;
    const p = this.posMs + (running ? Date.now() - this.posAt : 0);
    const info = this.current.track.info;
    return Math.max(0, info.length > 0 && !info.isStream ? Math.min(p, info.length) : p);
  }

  // ================================================================ events from AnyaWave
  onNodeEvent(ev: NodeEvent): void {
    const fail = (e: unknown) => this.host.log(`[${this.guildId}] ${ev.type}: ${errMsg(e)}`);
    switch (ev.type) {
      case 'TrackStartEvent':
        this.cancelIdle();
        void this.refresh().then(() => {
          this.saveSoon();
          if (this.current && this.current.uid !== this.announcedUid) {
            this.announcedUid = this.current.uid;
            this.host.announce(this);
          }
        }).catch(fail);
        break;
      case 'TrackEndEvent':
        if (ev.reason !== 'replaced' && ev.reason !== 'cleanup') this.checkFinished(ev.reason !== 'stopped');
        break;
      case 'TrackExceptionEvent':
        this.host.say(this.textChannelId, `❌ Could not play **${ev.track.info?.title ?? 'a song'}**: ${ev.exception.message ?? ev.exception.cause}`);
        break;
      case 'TrackStuckEvent':
        this.host.say(this.textChannelId, `⚠️ **${ev.track.info.title}** is stuck, skipping it.`);
        void this.skip().catch(fail);
        break;
      case 'WebSocketClosedEvent':
        this.onVoiceClosed(ev.code, ev.reason);
        break;
    }
  }

  /** after a track ended: did the server have anything to follow it? */
  private checkFinished(tell: boolean): void {
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = setTimeout(() => {
      void this.refresh().then(() => {
        if (this.current || this.destroyed) return;
        this.announcedUid = null;
        if (tell) this.host.say(this.textChannelId, '✅ The queue is finished.');
        this.startIdle();
      }).catch((e: unknown) => this.host.log(`[${this.guildId}] state check failed: ${errMsg(e)}`));
    }, 1500);
  }

  private onVoiceClosed(code: number, reason: string): void {
    this.host.log(`[${this.guildId}] voice websocket closed: code=${code} reason=${reason}`);
    if (code === 4014 || this.destroyed) return; // moved or kicked: VOICE_STATE_UPDATE tells us what happened
    const now = Date.now();
    this.reconnectTimes = this.reconnectTimes.filter((t) => now - t < 60000);
    if (this.reconnectTimes.length >= RECONNECT_CODES_GIVE_UP_PER_MINUTE) {
      this.host.say(this.textChannelId, `⚠️ Voice keeps disconnecting (last code ${code}). I stop retrying: use /leave and /play again.`);
      return;
    }
    this.reconnectTimes.push(now);
    this.host.say(this.textChannelId, `⚠️ Voice connection closed (code ${code}${reason ? `: ${reason}` : ''}). Reconnecting…`);
    this.reconnectVoice();
  }

  onPlayerUpdate(state: PlayerState): void {
    if (this.nodeDown) return;
    this.posMs = state.position;
    this.posAt = Date.now();
    this.ping = state.ping;
    this.wsConnected = state.connected;
    if (this.current && Date.now() - this.snapshotAt > SNAPSHOT_EVERY_MS) this.saveSoon();
  }

  // ================================================================ AnyaWave went away / came back
  markNodeDown(): void {
    if (this.nodeDown) return;
    this.posMs = this.position();
    this.posAt = Date.now();
    this.nodeDown = true;
  }

  /** `resumed` = the server kept the session; otherwise the player is rebuilt from the last snapshot */
  async resync(resumed: boolean): Promise<void> {
    if (this.destroyed) return;
    const position = Math.floor(this.position());
    this.nodeDown = false;
    try {
      if (resumed) return await this.refresh();
      const voice = this.voiceBody();
      if (!voice) return;
      const saved = this.snapshot;
      const live = this.current?.track.info.isStream;
      this.sentVoiceKey = `${voice.sessionId}|${voice.token}|${voice.endpoint}|${voice.channelId}`;
      await this.patch({ voice });
      this.voiceReady = true;
      if (!saved) return;
      const same = saved.current && saved.current.userData?.uid === this.announcedUid;
      await this.loadSnapshot({ ...saved, positionMs: live ? 0 : same ? position : saved.positionMs });
      this.host.say(this.textChannelId, '🔄 AnyaWave came back. Queue and song restored.');
    } catch (e) {
      this.sentVoiceKey = '';
      this.host.log(`[${this.guildId}] resync failed: ${errMsg(e)}`);
    }
  }

  // ================================================================ alone / idle / destroy
  setAlone(alone: boolean): void {
    if (alone === this.alone || this.destroyed) return;
    this.alone = alone;
    if (alone) {
      if (this.current && !this.paused) {
        this.autoPaused = true;
        void this.setPaused(true).catch(() => undefined);
      }
      if (config.aloneLeaveSeconds > 0) {
        this.aloneTimer = setTimeout(() => {
          this.host.say(this.textChannelId, '👋 Everyone left, so I left too.');
          void this.destroy(true);
        }, config.aloneLeaveSeconds * 1000);
      }
    } else {
      if (this.aloneTimer) clearTimeout(this.aloneTimer);
      this.aloneTimer = null;
      if (this.autoPaused) {
        this.autoPaused = false;
        void this.setPaused(false).catch(() => undefined);
      }
    }
  }

  private startIdle(): void {
    this.cancelIdle();
    if (config.idleLeaveSeconds <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.current) return;
      this.host.say(this.textChannelId, '💤 Nothing was playing for a while, so I left the voice channel.');
      void this.destroy(true);
    }, config.idleLeaveSeconds * 1000);
  }

  private cancelIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  async destroy(leaveVoice = true): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelIdle();
    if (this.endTimer) clearTimeout(this.endTimer);
    if (this.aloneTimer) clearTimeout(this.aloneTimer);
    this.waiters.forEach((w) => w.fail(new Error('The player was closed.')));
    this.waiters = [];
    await this.host.leaving(this.guildId);
    try {
      await this.host.node.destroyPlayer(this.guildId);
    } catch {
      /* node may be down: nothing to clean up there then */
    }
    if (leaveVoice) this.host.sendVoiceState(this.guildId, null);
    this.host.removePlayer(this.guildId);
  }
}
