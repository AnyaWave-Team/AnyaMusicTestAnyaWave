import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ChannelType, DiscordAPIError, Routes, type Client } from 'discord.js';
import { config } from './config';
import type { Track } from './node';
import type { GuildPlayer } from './player';
import { errMsg, truncate } from './util';

/**
 * The line under the name of a voice channel: moving bars and the song that plays there.
 *
 * The bars are assets/playing.gif. The bot uploads the picture once as an emoji of its own application, so no server
 * gives up an emoji slot. Replace the file by another GIF (at most 256 KB) and the new one is used after a restart.
 */

const PREFIX = 'aw_playing_';
const CLEAR_AFTER_MS = 1_500; // between two songs there is a moment without one: do not blink

interface Line {
  channelId: string;
  want: string | null;
  sent: string | null;
  timer: NodeJS.Timeout | null;
  busy: Promise<void> | null;
}

/** "Song · Artist", without what could turn into a mention or an emoji */
export function songLine(t: Track): string {
  const clean = (s: string): string => s.replace(/<(?=[@#:a/])/g, '‹').replace(/\s+/g, ' ').trim();
  const title = truncate(clean(t.info.title || 'Unknown title'), 90);
  const author = truncate(clean((t.info.author || '').replace(/ - Topic$/i, '')), 50);
  // uploads are often called "Artist - Song" already
  const known = !author || /^unknown/i.test(author) || title.toLowerCase().includes(author.toLowerCase());
  return known ? title : `${title} · ${author}`;
}

export class VoiceStatus {
  private emoji = '🎵';
  private readonly lines = new Map<string, Line>(); // by server
  private readonly told = new Set<string>();

  constructor(
    private readonly client: Client,
    private readonly log: (msg: string) => void,
    private readonly say: (channelId: string | null, text: string) => void,
  ) {}

  /** find the emoji of the current picture, or upload it (and remove the one of an older picture) */
  async loadEmoji(applicationId: string): Promise<void> {
    if (!config.voiceStatus) return;
    if (config.voiceStatusEmoji) {
      this.emoji = config.voiceStatusEmoji;
      return;
    }
    try {
      const image = readFileSync(path.join(__dirname, '..', 'assets', 'playing.gif'));
      const name = PREFIX + createHash('sha256').update(image).digest('hex').slice(0, 10);
      const route = Routes.applicationEmojis(applicationId);
      const { items } = (await this.client.rest.get(route)) as { items: { id: string; name: string; animated?: boolean }[] };
      let mine = items.find((e) => e.name === name);
      if (!mine) {
        mine = (await this.client.rest.post(route, { body: { name, image: `data:image/gif;base64,${image.toString('base64')}` } })) as typeof mine;
        this.log('voice status: uploaded assets/playing.gif as an emoji of the bot');
      }
      this.emoji = `<${mine!.animated ? 'a' : ''}:${mine!.name}:${mine!.id}>`;
      for (const old of items) {
        if (old.name.startsWith(PREFIX) && old.name !== name) await this.client.rest.delete(Routes.applicationEmoji(applicationId, old.id));
      }
    } catch (e) {
      this.log(`voice status: emoji of assets/playing.gif: ${errMsg(e)}. Using ${this.emoji}`);
    }
  }

  /** called whenever the player changed; only a line that is really different is sent */
  update(p: GuildPlayer): void {
    if (!config.voiceStatus || p.destroyed || !p.voiceChannelId) return;
    const old = this.lines.get(p.guildId);
    if (old && old.channelId !== p.voiceChannelId) {
      this.want(old, null, 0, p.textChannelId); // moved: the old channel must not go on naming the song
      this.lines.delete(p.guildId);
    }
    const line = this.lines.get(p.guildId) ?? { channelId: p.voiceChannelId, want: null, sent: null, timer: null, busy: null };
    this.lines.set(p.guildId, line);
    const text = p.current ? `${p.paused ? '⏸️' : this.emoji} ${songLine(p.current.track)}` : null;
    this.want(line, text, text ? 0 : CLEAR_AFTER_MS, p.textChannelId);
  }

  /** take the line away before the bot leaves: from outside the channel it would need Manage Channels */
  async clear(guildId: string): Promise<void> {
    const line = this.lines.get(guildId);
    if (!line) return;
    this.lines.delete(guildId);
    this.want(line, null, 0, null);
    await Promise.race([line.busy, new Promise((r) => setTimeout(r, 1_500))]);
  }

  private want(line: Line, text: string | null, delayMs: number, textChannelId: string | null): void {
    if (line.want === text && (line.timer || line.busy || line.sent === text)) return;
    line.want = text;
    if (line.timer) clearTimeout(line.timer);
    line.timer = null;
    const go = (): void => {
      line.timer = null;
      line.busy ??= this.send(line, textChannelId).finally(() => { line.busy = null; });
    };
    if (delayMs) line.timer = setTimeout(go, delayMs);
    else go();
  }

  /** one request at a time; what changed meanwhile is sent after it, and only the last of it */
  private async send(line: Line, textChannelId: string | null): Promise<void> {
    while (!line.timer && line.sent !== line.want) {
      const text = line.want;
      line.sent = text;
      const channel = this.client.channels.cache.get(line.channelId);
      if (channel && channel.type !== ChannelType.GuildVoice) return; // stages have a topic instead
      try {
        await this.client.rest.put(Routes.channelVoiceStatus(line.channelId), { body: { status: text } });
      } catch (e) {
        const denied = e instanceof DiscordAPIError && (e.code === 50013 || e.code === 50001);
        this.log(`voice status of channel ${line.channelId}: ${errMsg(e)}`);
        if (denied && text && !this.told.has(line.channelId)) {
          this.told.add(line.channelId);
          this.say(textChannelId, 'ℹ️ I cannot show the song under the voice channel: give me the **Set Voice Channel Status** permission.\nบอทขึ้นชื่อเพลงใต้ห้องเสียงไม่ได้: เปิดสิทธิ์ **Set Voice Channel Status** (ตั้งสถานะช่องเสียง) ให้บอทก่อน');
        }
      }
    }
  }
}
