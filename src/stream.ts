import { EventEmitter } from 'node:events';
import type { AnyaWaveNode, Track } from './node';
import { errMsg, playUrlOf } from './util';

/**
 * Real audio for the web player.
 *
 * AnyaWave's /hifi/stream decodes a song and answers with AAC in ADTS frames. A browser cannot seek in that, and
 * only some browsers accept it piece by piece, so the frames are repacked here (no re-encoding) as fragmented MP4,
 * which Media Source Extensions play everywhere. One song is fetched from AnyaWave once and shared by everyone who
 * listens to it; finished songs stay in memory (oldest out first) so seeking and replaying are instant.
 */

const FRAME_SAMPLES = 1024;
const LIVE_KEEP = 40; // fragments of a radio station kept in memory (about 40 s)
const GRACE_MS = 5_000; // a song nobody listens to any more is dropped after this, to free AnyaWave's encoder slot
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// ------------------------------------------------------------------ ADTS -> fragmented MP4
export interface AacFormat {
  objectType: number;
  rateIndex: number;
  rate: number;
  channels: number;
}

const u16 = (n: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const box = (type: string, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]);
};
const zeros = (n: number): Buffer => Buffer.alloc(n);
const MATRIX = Buffer.concat([0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32));

/** the `ftyp` + `moov` header every listener gets first */
export function initSegment(f: AacFormat): Buffer {
  const asc = u16((f.objectType << 11) | (f.rateIndex << 7) | (f.channels << 3));
  const tag = (id: number, ...body: Buffer[]): Buffer => {
    const b = Buffer.concat(body);
    return Buffer.concat([Buffer.from([id, b.length]), b]);
  };
  const esds = box('esds', zeros(4),
    tag(3, u16(1), Buffer.from([0]),
      tag(4, Buffer.from([0x40, 0x15]), zeros(3), zeros(4), zeros(4), tag(5, asc)),
      tag(6, Buffer.from([2]))));
  const mp4a = box('mp4a', zeros(6), u16(1), zeros(8), u16(f.channels), u16(16), zeros(4), u32(f.rate * 65536), esds);
  const stbl = box('stbl',
    box('stsd', zeros(4), u32(1), mp4a),
    box('stts', zeros(8)), box('stsc', zeros(8)), box('stsz', zeros(12)), box('stco', zeros(8)));
  const minf = box('minf', box('smhd', zeros(8)), box('dinf', box('dref', zeros(4), u32(1), box('url ', u32(1)))), stbl);
  const mdia = box('mdia',
    box('mdhd', zeros(12), u32(f.rate), zeros(4), u16(0x55c4), zeros(2)),
    box('hdlr', zeros(8), Buffer.from('soun'), zeros(12), Buffer.from('AnyaWave\0')),
    minf);
  const tkhd = box('tkhd', u32(7), zeros(8), u32(1), zeros(8), zeros(8), zeros(4), u16(0x0100), zeros(2), MATRIX, zeros(8));
  const mvhd = box('mvhd', zeros(12), u32(f.rate), zeros(4), u32(0x10000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(2));
  const mvex = box('mvex', box('trex', zeros(4), u32(1), u32(1), u32(FRAME_SAMPLES), zeros(8)));
  return Buffer.concat([
    box('ftyp', Buffer.from('iso5'), u32(512), Buffer.from('iso5iso6mp41')),
    box('moov', mvhd, box('trak', tkhd, mdia), mvex),
  ]);
}

/** one `moof` + `mdat`: raw AAC frames that start at frame number `firstFrame` */
export function mediaSegment(seq: number, firstFrame: number, frames: Buffer[]): Buffer {
  const time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(firstFrame) * BigInt(FRAME_SAMPLES));
  const build = (offset: number): Buffer => box('moof',
    box('mfhd', zeros(4), u32(seq)),
    box('traf',
      box('tfhd', u32(0x020000), u32(1)), // default-base-is-moof
      box('tfdt', u32(0x01000000), time),
      box('trun', u32(0x000201), u32(frames.length), u32(offset), ...frames.map((x) => u32(x.length)))));
  const moof = build(build(0).length + 8);
  return Buffer.concat([moof, box('mdat', ...frames)]);
}

/** cuts a byte stream into raw AAC frames (without their ADTS headers) */
export class AdtsParser {
  format: AacFormat | null = null;
  private rest: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    let b = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const out: Buffer[] = [];
    let at = 0;
    while (at + 7 <= b.length) {
      if (b[at] !== 0xff || (b[at + 1]! & 0xf6) !== 0xf0) { at++; continue; } // not a frame start: look for the next one
      const size = ((b[at + 3]! & 3) << 11) | (b[at + 4]! << 3) | (b[at + 5]! >> 5);
      const head = b[at + 1]! & 1 ? 7 : 9;
      if (size <= head) { at++; continue; }
      if (at + size > b.length) break;
      if (!this.format) {
        const rateIndex = (b[at + 2]! >> 2) & 15;
        const rate = RATES[rateIndex];
        if (!rate) { at++; continue; }
        this.format = { objectType: (b[at + 2]! >> 6) + 1, rateIndex, rate, channels: ((b[at + 2]! & 1) << 2) | (b[at + 3]! >> 6) };
      }
      out.push(b.subarray(at + head, at + size));
      at += size;
    }
    b = b.subarray(at);
    this.rest = Buffer.from(b); // a copy, so the big chunk can be freed
    return out;
  }
}

function adtsHeader(f: AacFormat, payload: number): Buffer {
  const n = payload + 7;
  return Buffer.from([
    0xff, 0xf1,
    ((f.objectType - 1) << 6) | (f.rateIndex << 2) | (f.channels >> 2),
    ((f.channels & 3) << 6) | (n >> 11),
    (n >> 3) & 255,
    ((n & 7) << 5) | 31,
    0xfc,
  ]);
}

// ------------------------------------------------------------------ one song (or station), shared by its listeners
interface Fragment {
  first: number; // first AAC frame
  count: number;
  data: Buffer;
  sizes: number[];
  payload: number; // where the raw frames start inside `data`
}

export class SharedAudio extends EventEmitter {
  readonly live: boolean;
  init: Buffer | null = null;
  format: AacFormat | null = null;
  bytes = 0;
  done = false;
  error: string | null = null;
  usedAt = Date.now();

  private fragments: Fragment[] = [];
  private dropped = 0; // fragments of a live station already forgotten
  private frames = 0;
  private seq = 0;
  private readers = 0;
  private abort = new AbortController();
  private idle: NodeJS.Timeout | null = null;

  constructor(private readonly node: AnyaWaveNode, private readonly track: Track, private readonly tier: string) {
    super();
    this.setMaxListeners(0);
    this.live = track.info.isStream;
    void this.run();
  }

  private seconds(): number {
    return this.format ? (this.frames * FRAME_SAMPLES) / this.format.rate : 0;
  }

  /** fetch from AnyaWave until the song is complete; a station is reopened for as long as somebody listens */
  private async run(): Promise<void> {
    try {
      const url = playUrlOf(this.track);
      if (!url) throw new Error('This song has no playable address.');
      const length = this.track.info.length / 1000;
      for (;;) {
        const before = this.frames;
        const started = Date.now();
        await this.pull(url, this.live ? 0 : this.seconds());
        if (this.frames === before) throw new Error('AnyaWave sent no audio for this song.');
        // AnyaWave ends every stream after an hour (AW_HIFI_MAX_SECS): carry on where it stopped
        if (this.live) {
          if (Date.now() - started < 5_000) await new Promise((r) => setTimeout(r, 2_000));
          if (!this.abort.signal.aborted) continue;
        } else if (this.seconds() > 1_500 && this.seconds() < length - 5) continue;
        break;
      }
    } catch (e) {
      if (!this.abort.signal.aborted && !(this.frames && !this.live)) this.error = e instanceof TypeError ? 'ต้นทางไม่ส่งเสียงมา ลองเลือกเวอร์ชันอื่นหรือเปลี่ยนแหล่งเพลง' : errMsg(e);
      // a song that broke off half way is still played up to there, but not kept
      if (this.frames && !this.live) this.usedAt = 0;
    }
    this.done = true;
    this.emit('more');
    this.emit('end');
  }

  private async pull(url: string, from: number): Promise<void> {
    const res = await this.node.openAudio(url, this.tier, from, this.abort.signal);
    const parser = new AdtsParser();
    let batch: Buffer[] = [];
    const flush = (): void => {
      if (!batch.length || !this.format) return;
      const data = mediaSegment(++this.seq, this.frames, batch);
      const sizes = batch.map((x) => x.length);
      this.fragments.push({ first: this.frames, count: batch.length, data, sizes, payload: data.length - sizes.reduce((a, b) => a + b, 0) });
      this.frames += batch.length;
      this.bytes += data.length;
      batch = [];
      if (this.live && this.fragments.length > LIVE_KEEP) {
        this.bytes -= this.fragments.shift()!.data.length;
        this.dropped++;
      }
      this.emit('more');
    };
    for await (const chunk of res) {
      for (const f of parser.push(Buffer.from(chunk))) {
        if (!this.format) {
          this.format = parser.format!;
          this.init = initSegment(this.format);
        }
        batch.push(f);
        // short pieces first, so the music starts quickly; about a second each after that
        if (batch.length >= (this.seq < 4 ? 12 : Math.round(this.format.rate / FRAME_SAMPLES))) flush();
      }
    }
    flush();
  }

  private more(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const go = (): void => {
        this.off('more', go);
        signal.removeEventListener('abort', go);
        resolve();
      };
      this.once('more', go);
      signal.addEventListener('abort', go, { once: true });
    });
  }

  /** wait for the first sound; throws when there will be none */
  async ready(signal: AbortSignal): Promise<Buffer> {
    while (!(this.init && this.fragments.length) && !this.done && !signal.aborted) await this.more(signal);
    if (this.init && this.fragments.length) return this.init;
    throw new Error(this.error ?? 'The song was stopped before it started.');
  }

  /** the fragments from `seconds` on, as they arrive */
  async *read(seconds: number, signal: AbortSignal): AsyncGenerator<Buffer> {
    this.hold();
    try {
      yield await this.ready(signal);
      const target = Math.floor((seconds * this.format!.rate) / FRAME_SAMPLES);
      let next = this.live ? this.dropped + Math.max(0, this.fragments.length - 4) : -1;
      while (!signal.aborted) {
        if (next < 0) {
          next = this.fragments.findIndex((f) => f.first + f.count > target);
          if (next < 0 && this.done) return;
        }
        if (next >= 0) {
          next = Math.max(next, this.dropped); // too slow for a live station: jump ahead
          const f = this.fragments[next - this.dropped];
          if (f) {
            next++;
            yield f.data;
            continue;
          }
          if (this.done) return;
        }
        await this.more(signal);
      }
    } finally {
      this.release();
    }
  }

  /** the complete song as plain AAC, for browsers without Media Source Extensions */
  async whole(signal: AbortSignal): Promise<Buffer> {
    if (this.live) throw new Error('This browser cannot play live radio.');
    this.hold();
    try {
      while (!this.done && !signal.aborted) await this.more(signal);
      if (!this.format || !this.fragments.length) throw new Error(this.error ?? 'No audio.');
      const parts: Buffer[] = [];
      for (const f of this.fragments) {
        let at = f.payload;
        for (const n of f.sizes) {
          parts.push(adtsHeader(this.format, n), f.data.subarray(at, at + n));
          at += n;
        }
      }
      return Buffer.concat(parts);
    } finally {
      this.release();
    }
  }

  hold(): void {
    this.readers++;
    this.usedAt = Date.now();
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
  }

  release(graceMs = GRACE_MS): void {
    this.readers = Math.max(0, this.readers - 1);
    if (this.readers || this.done) return;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), graceMs);
  }

  /** keep loading for a while although nobody listens yet (the next song of somebody's queue) */
  warm(): void {
    if (this.readers || this.done) return;
    this.hold();
    this.release(60_000);
  }

  get busy(): boolean {
    return this.readers > 0;
  }

  get stopped(): boolean {
    return this.abort.signal.aborted;
  }

  stop(): void {
    this.abort.abort();
  }
}

// ------------------------------------------------------------------ all of them
export class AudioCache {
  private readonly items = new Map<string, SharedAudio>();

  constructor(private readonly node: AnyaWaveNode, private readonly tier: string, private readonly maxBytes: number) {}

  get(id: string, track: Track): SharedAudio {
    const old = this.items.get(id);
    if (old && !old.stopped) return old;
    // an hour of 256 kbps is 115 MB: long mixes are fetched in the smaller format
    const tier = track.info.isStream || track.info.length > 20 * 60_000 ? 'efficient' : this.tier;
    const a = new SharedAudio(this.node, track, tier);
    this.items.set(id, a);
    a.once('end', () => {
      if ((a.error || a.live || !a.usedAt || !a.bytes) && this.items.get(id) === a) this.items.delete(id);
      this.trim();
    });
    this.trim();
    return a;
  }

  private trim(): void {
    let total = 0;
    for (const a of this.items.values()) total += a.bytes;
    const idle = [...this.items].filter(([, a]) => a.done && !a.busy).sort((x, y) => x[1].usedAt - y[1].usedAt);
    for (const [id, a] of idle) {
      if (total <= this.maxBytes) break;
      total -= a.bytes;
      this.items.delete(id);
    }
  }

  close(): void {
    for (const a of this.items.values()) a.stop();
    this.items.clear();
  }
}
