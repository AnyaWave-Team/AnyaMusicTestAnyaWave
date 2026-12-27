/**
 * Plays /api/stream/<id> (AAC in fragmented MP4) through Media Source Extensions, so a song starts after the first
 * second has arrived. The spectrum for the scene comes from a decoded copy of the same data and never from the
 * <audio> element itself: routing the element through Web Audio would silence iPhones when the screen locks.
 */
const Source = globalThis.ManagedMediaSource ?? globalThis.MediaSource;
const MIME = 'audio/mp4; codecs="mp4a.40.2"';
const AHEAD = 90; // seconds to keep buffered
const PCM_RATE = 22050;
const FFT = 1024;

export class AudioError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

export class Player extends EventTarget {
  constructor() {
    super();
    this.el = new Audio();
    this.el.preload = 'auto';
    this.el.disableRemotePlayback = true; // ManagedMediaSource asks for this
    this.run = null;
    this.live = false;
    this.wave = [];
    this.decoder = null;
    this.level = 1;
    // iPhones ignore el.volume (some report the new value for a moment first), so there the sound needs a detour
    this.own = !/iP(hone|ad|od)/.test(navigator.userAgent) && !(/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
    const probe = new Audio();
    probe.volume = 0.5;
    setTimeout(() => { if (probe.volume !== 0.5) { this.own = false; this.volume = this.level; } }, 50);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.context?.resume(); });
    this.window = Float32Array.from({ length: FFT }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT));
    for (const e of ['play', 'pause', 'playing', 'waiting', 'timeupdate', 'ended']) this.el.addEventListener(e, () => this.tell(e));
    this.el.addEventListener('error', () => {
      if (this.el.error && this.el.src) this.tell('fail', new AudioError('เบราว์เซอร์นี้เล่นเสียงเพลงนี้ไม่ได้', 'decode'));
    });
  }

  tell(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  get time() { return this.live ? 0 : this.el.currentTime; }
  get paused() { return this.el.paused; }

  get volume() { return this.level; }

  /** 0..1 as the ear hears it: loudness is not linear, and a plain slider does nothing until its last quarter */
  set volume(v) {
    this.level = v;
    const g = v * v;
    if (this.own) { this.el.volume = g; return; }
    // at full volume the plain element is best: it survives a locked screen. And no detour before the first tap on play
    if (!this.gain && (v >= 1 || !this.run)) return;
    if (!this.gain) {
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* older iOS */ }
      this.context = new (window.AudioContext ?? window.webkitAudioContext)();
      this.gain = this.context.createGain();
      this.gain.gain.value = g;
      this.context.createMediaElementSource(this.el).connect(this.gain).connect(this.context.destination);
    }
    this.gain.gain.setTargetAtTime(g, this.context.currentTime, 0.015);
    void this.context.resume();
  }

  get muted() { return this.el.muted; }
  set muted(m) { this.el.muted = m; }

  /** call this inside the tap: phones only allow sound that a finger asked for */
  load(id, { live = false, length = 0 } = {}) {
    this.halt();
    const run = { id, stop: new AbortController(), length: length / 1000, sb: null, ms: null, reading: null };
    this.run = run;
    this.live = live;
    this.wave = [];
    if (!Source?.isTypeSupported(MIME)) {
      this.el.src = `/api/file/${id}`;
    } else {
      run.ms = new Source();
      run.ms.addEventListener('sourceopen', () => {
        if (run.sb || this.run !== run) return;
        run.sb = run.ms.addSourceBuffer(MIME);
        if (run.length) run.ms.duration = run.length;
        this.read(run, 0);
      });
      run.url = URL.createObjectURL(run.ms);
      this.el.src = run.url;
    }
    this.play();
  }

  /** the length, when it became known only after the start */
  know(ms) {
    const run = this.run;
    if (!run || !ms) return;
    run.length = ms / 1000;
    const set = () => {
      if (this.run !== run || run.ms?.readyState !== 'open' || !run.sb) return;
      if (run.sb.updating) run.sb.addEventListener('updateend', set, { once: true });
      else if (!(run.ms.duration >= run.length)) run.ms.duration = run.length;
    };
    set();
  }

  play() {
    if (!this.own && this.level < 1) this.volume = this.level;
    void this.context?.resume();
    this.el.play().catch((e) => {
      if (e.name === 'NotAllowedError') this.tell('blocked');
    });
  }

  pause() { this.el.pause(); }

  halt() {
    const run = this.run;
    this.run = null;
    if (!run) return;
    run.stop.abort();
    run.reading?.abort();
    this.el.pause();
    this.el.removeAttribute('src');
    this.el.load();
    if (run.url) URL.revokeObjectURL(run.url);
  }

  seek(t) {
    const run = this.run;
    if (!run || this.live) return;
    const b = this.el.buffered;
    let have = !run.sb;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) && t < b.end(i) - 0.1) have = true;
    this.el.currentTime = t;
    if (!have) this.read(run, t);
  }

  /** fill the source buffer from second `from` on */
  async read(run, from) {
    run.reading?.abort();
    const stop = new AbortController();
    run.reading = stop;
    const { sb, ms } = run;
    const here = () => this.run === run && run.reading === stop;
    const idle = () => (sb.updating ? new Promise((r) => sb.addEventListener('updateend', r, { once: true })) : null);
    const end = () => { const b = sb.buffered; return b.length ? b.end(b.length - 1) : 0; };
    const drop = async (a, b) => {
      await idle();
      if (here() && b > a && ms.readyState !== 'closed') { sb.remove(a, b); await idle(); }
    };
    const append = async (data) => {
      for (let tries = 0; here(); tries++) {
        await idle();
        if (!here()) return;
        try {
          sb.appendBuffer(data);
          await idle();
          return;
        } catch (e) {
          if (e.name !== 'QuotaExceededError' || tries > 60) throw e;
          await drop(0, this.el.currentTime - 15);
          await sleep(1000);
        }
      }
    };

    try {
      if (sb.buffered.length) {
        if (sb.updating) sb.abort();
        await drop(0, Infinity);
      }
      for (let failures = 0; here();) {
        const res = await fetch(`/api/stream/${run.id}?t=${from.toFixed(2)}`, { signal: stop.signal });
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          throw new AudioError(e.error ?? `เปิดเสียงไม่ได้ (${res.status})`, e.code);
        }
        const reader = res.body.getReader();
        const boxes = new Boxes();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done || !here()) break;
            for (const part of boxes.push(value)) {
              if (part.init) this.format = part;
              else this.keep(part);
              await append(part.data);
              if (!here()) break;
              if (this.live && !run.started && sb.buffered.length) {
                run.started = true;
                this.el.currentTime = sb.buffered.start(0) + 0.05;
              }
              // too slow for the station: go on where the bot still has it
              const b = sb.buffered;
              if (this.live && b.length > 1 && this.el.readyState < 3 && this.el.currentTime < b.start(b.length - 1)) this.el.currentTime = b.start(b.length - 1) + 0.05;
              while (here() && end() - this.el.currentTime > AHEAD) await sleep(700);
            }
          }
          if (!here()) return;
          failures = 0;
        } catch (e) {
          if (!here()) return;
          if (e.name !== 'TypeError' || ++failures > 4) throw e; // TypeError = the connection broke
          await sleep(800 * failures);
          from = end();
          continue;
        }
        if (this.live) { from = 0; await sleep(500); continue; }
        break;
      }
      await idle();
      if (here() && ms.readyState === 'open') ms.endOfStream();
    } catch (e) {
      if (here() && e.name !== 'AbortError') this.tell('fail', e);
    }
  }

  // ---------------------------------------------------------------- what the music looks like right now
  keep(part) {
    this.wave.push({ from: part.time, to: part.time + part.length, part, pcm: null });
    if (this.wave.length > 900) this.wave.shift();
  }

  /** fills `out` (0..1, low to high notes); false = nothing audible or not decoded yet */
  spectrum(out) {
    if (this.el.paused || !this.wave.length) return false;
    const now = this.el.currentTime;
    let current = null;
    for (const w of this.wave) {
      if (w.to < now - 1 || w.from > now + 3) { w.pcm = null; w.asked = false; continue; }
      if (!w.asked) {
        w.asked = true;
        this.decoder ??= new OfflineAudioContext(1, 1, PCM_RATE);
        this.decoder.decodeAudioData(w.part.adts(this.format)).then((b) => { if (w.asked) w.pcm = b.getChannelData(0); }, () => {});
      }
      if (now >= w.from && now < w.to) current = w;
    }
    if (!current?.pcm) return false;
    const at = Math.max(0, Math.min(current.pcm.length - FFT, Math.floor((now - current.from) * PCM_RATE)));
    const re = new Float32Array(FFT);
    const im = new Float32Array(FFT);
    for (let i = 0; i < FFT; i++) re[i] = (current.pcm[at + i] ?? 0) * this.window[i];
    fft(re, im);
    const n = out.length;
    for (let i = 0; i < n; i++) {
      const lo = 45 * 200 ** (i / n);
      const hi = 45 * 200 ** ((i + 1) / n);
      const a = Math.max(1, Math.floor((lo / PCM_RATE) * FFT));
      const b = Math.max(a + 1, Math.ceil((hi / PCM_RATE) * FFT));
      let peak = 0;
      for (let k = a; k < b; k++) peak = Math.max(peak, re[k] * re[k] + im[k] * im[k]);
      const db = 10 * Math.log10(peak / (FFT * FFT * 0.0625) + 1e-9) + (i / n) * 16; // high notes are quieter by nature
      out[i] = Math.max(0, Math.min(1, (db + 52) / 50));
    }
    return true;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** cuts the byte stream into the header and whole fragments (moof + mdat) */
class Boxes {
  constructor() { this.rest = new Uint8Array(0); this.rate = 48000; }

  push(chunk) {
    let b = chunk;
    if (this.rest.length) {
      b = new Uint8Array(this.rest.length + chunk.length);
      b.set(this.rest);
      b.set(chunk, this.rest.length);
    }
    const out = [];
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let at = 0;
    while (at + 8 <= b.length) {
      const one = v.getUint32(at);
      if (at + one + 8 > b.length) break;
      const size = one + v.getUint32(at + one);
      if (at + size > b.length) break;
      const data = b.slice(at, at + size);
      const init = data[4] === 0x66; // "f" of ftyp
      out.push(init ? this.header(data) : this.fragment(data));
      at += size;
    }
    this.rest = b.slice(at);
    return out;
  }

  header(data) {
    const v = new DataView(data.buffer);
    this.rate = v.getUint32(find(data, 'mdhd') + 16);
    let i = find(data, 'esds') + 8;
    while (i < data.length && !(data[i] === 5 && data[i + 1] === 2)) i++; // the decoder settings: tag 5, two bytes
    const config = v.getUint16(i + 2);
    return { init: true, data, type: config >> 11, rateIndex: (config >> 7) & 15, channels: (config >> 3) & 15 };
  }

  fragment(data) {
    const v = new DataView(data.buffer);
    const tfdt = find(data, 'tfdt') + 8;
    const time = (v.getUint32(tfdt) * 2 ** 32 + v.getUint32(tfdt + 4)) / this.rate;
    const trun = find(data, 'trun') + 8;
    const count = v.getUint32(trun);
    const start = v.getUint32(trun + 4);
    return {
      data, time, length: (count * 1024) / this.rate,
      /** the same frames as a small .aac file, which decodeAudioData understands everywhere */
      adts(f) {
        const sizes = Array.from({ length: count }, (_, i) => v.getUint32(trun + 8 + i * 4));
        const out = new Uint8Array(data.length - start + count * 7);
        let from = start;
        let to = 0;
        for (const size of sizes) {
          const n = size + 7;
          out.set([0xff, 0xf1, ((f.type - 1) << 6) | (f.rateIndex << 2) | (f.channels >> 2), ((f.channels & 3) << 6) | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 31, 0xfc], to);
          out.set(data.subarray(from, from + size), to + 7);
          from += size;
          to += n;
        }
        return out.buffer;
      },
    };
  }
}

function find(data, name) {
  const [a, b, c, d] = [...name].map((x) => x.charCodeAt(0));
  for (let i = 4; i < data.length - 4; i++) if (data[i] === a && data[i + 1] === b && data[i + 2] === c && data[i + 3] === d) return i;
  return -1;
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [re[i], re[j]] = [re[j], re[i]];
  }
  for (let len = 2; len <= n; len <<= 1) {
    const step = (-2 * Math.PI) / len;
    for (let k = 0; k < len / 2; k++) {
      const wr = Math.cos(step * k);
      const wi = Math.sin(step * k);
      for (let i = k; i < n; i += len) {
        const j = i + len / 2;
        const xr = re[j] * wr - im[j] * wi;
        const xi = re[j] * wi + im[j] * wr;
        re[j] = re[i] - xr;
        im[j] = im[i] - xi;
        re[i] += xr;
        im[i] += xi;
      }
    }
  }
}
