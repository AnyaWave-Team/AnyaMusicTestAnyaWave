import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config';
import type { Track } from './node';
import type { GuildPlayer } from './player';
import { errMsg } from './util';

/**
 * What a server listens to: how often each song was played in its voice channels. Only the songs are kept, not who
 * asked for them, and nothing of what somebody plays in his own browser. The web player recommends from it.
 */

export interface Played {
  track: Track;
  count: number;
  last: number;
}

const PER_SERVER = 400;
const SAVE_AFTER_MS = 10_000;

export class History {
  private readonly servers = new Map<string, Map<string, Played>>();
  private readonly seen = new Map<string, string>(); // server -> the queue entry that was counted last
  private readonly file = path.join(config.dataDir, 'history.json');
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly log: (msg: string) => void) {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, Played[]>;
      for (const [guild, list] of Object.entries(data)) {
        this.servers.set(guild, new Map(list.filter((p) => p.track?.encoded && p.track.info).map((p) => [this.key(p.track), p])));
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`history: ${errMsg(e)}`);
    }
  }

  private key(t: Track): string {
    return `${t.info.title}|${t.info.author}`.toLowerCase();
  }

  /** called whenever a player changed: counts a song once, when it becomes the current one */
  update(p: GuildPlayer): void {
    const now = p.current;
    if (!now || this.seen.get(p.guildId) === now.uid) return;
    this.seen.set(p.guildId, now.uid);
    if (now.track.info.isStream) return;
    let songs = this.servers.get(p.guildId);
    if (!songs) this.servers.set(p.guildId, (songs = new Map()));
    const key = this.key(now.track);
    const old = songs.get(key);
    const { encoded, info } = now.track;
    songs.set(key, { track: { encoded, info, pluginInfo: {}, userData: {} }, count: (old?.count ?? 0) + 1, last: Date.now() });
    if (songs.size > PER_SERVER) {
      const worst = [...songs].sort((a, b) => score(a[1]) - score(b[1]))[0]!;
      songs.delete(worst[0]);
    }
    this.timer ??= setTimeout(() => this.save(), SAVE_AFTER_MS);
  }

  /** the songs of a server, what it plays most (and lately) first */
  of(guildId: string): Played[] {
    return [...(this.servers.get(guildId)?.values() ?? [])].sort((a, b) => score(b) - score(a));
  }

  save(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.servers.size) return;
    try {
      mkdirSync(config.dataDir, { recursive: true });
      const data = Object.fromEntries([...this.servers].map(([guild, songs]) => [guild, [...songs.values()]]));
      writeFileSync(`${this.file}.new`, JSON.stringify(data));
      renameSync(`${this.file}.new`, this.file); // never a half-written file
    } catch (e) {
      this.log(`history: could not save (${errMsg(e)})`);
    }
  }
}

/** a play counts half after three weeks */
function score(p: Played): number {
  return p.count * 0.5 ** ((Date.now() - p.last) / (21 * 86_400_000));
}
