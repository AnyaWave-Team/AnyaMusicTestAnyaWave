/**
 * Plays /api/stream/<id> (AAC in fragmented MP4) through Media Source Extensions, so a song starts after the first
 * second has arrived. What the page draws comes from the sound itself: from the finished mix when it runs through Web
 * Audio (equalizer, effects), otherwise from a decoded copy of the same data at the same position. The plain <audio>
 * element is left alone as long as nothing needs Web Audio, because that would silence iPhones when the screen locks.
 */
const Source = globalThis.ManagedMediaSource ?? globalThis.MediaSource;
const MIME = 'audio/mp4; codecs="mp4a.40.2"';
const AHEAD = 90; // seconds to keep buffered
const PCM_RATE = 22050;

export class AudioError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

// ------------------------------------------------------------------ settings and the mixing desk
export const BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const PLAIN = { eq: BANDS.map(() => 0), speed: 1, follow: true, reverb: 0, echo: 0, spin: 0, karaoke: false };
const touched = (s) => s.eq.some(Boolean) || s.reverb > 0 || s.echo > 0 || s.spin > 0 || s.karaoke;

/** what an equalizer does to the note `f`, in dB (between the bands: a straight line over the octaves) */
export function eqAt(eq, f) {
  const x = Math.max(0, Math.min(BANDS.length - 1, Math.log2(f / BANDS[0]) * ((BANDS.length - 1) / Math.log2(BANDS.at(-1) / BANDS[0]))));
  const i = Math.min(BANDS.length - 2, Math.floor(x));
  return eq[i] + (eq[i + 1] - eq[i]) * (x - i);
}

/**
 * Volume, equalizer and effects for all players of the page:
 * players -> bass room -> 10 bands -> karaoke -> 8D -> echo -> reverb -> volume -> limiter
 */
export class Mixer {
  constructor() {
    this.players = [];
    this.level = 1;
    this.sound = structuredClone(PLAIN);
    this.fades = false; // songs overlap: two volumes are needed
    this.context = null;
    // iPhones ignore el.volume (some report the new value for a moment first), so there the sound needs a detour
    this.phone = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
    this.own = !this.phone;
    const probe = new Audio();
    probe.volume = 0.5;
    setTimeout(() => { if (probe.volume !== 0.5) { this.own = false; this.apply(); } }, 50);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.context?.resume(); });
  }

  /** 0..1 as the ear hears it: loudness is not linear, and a plain slider does nothing until its last quarter */
  get volume() { return this.level; }
  set volume(v) { this.level = v; this.refresh(); }

  get muted() { return this.players[0].el.muted; }
  set muted(m) { for (const p of this.players) p.el.muted = m; }

  tune(sound) { this.sound = sound; this.refresh(); }

  /** a setting changed while something may be playing (the finger is still on the control) */
  refresh() {
    if (this.players.some((p) => p.run)) this.wake();
    else this.apply();
  }

  /** call this inside a tap: only then may a page open its sound output */
  wake() {
    if (!this.context && (touched(this.sound) || (!this.own && (this.level < 1 || this.fades)))) this.build();
    if (this.context) {
      for (const p of this.players) this.connect(p);
      void this.context.resume();
    }
    this.apply();
  }

  connect(p) {
    if (p.node) return;
    p.node = this.context.createGain();
    p.node.gain.value = p.fade;
    this.context.createMediaElementSource(p.el).connect(p.node).connect(this.nodes.input);
  }

  build() {
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* older iOS */ }
    const c = this.context = new (window.AudioContext ?? window.webkitAudioContext)({ latencyHint: 'playback' });
    const gain = (v = 1) => { const g = c.createGain(); g.gain.value = v; return g; };
    const n = this.nodes = { input: gain() };
    let end = n.input;
    const then = (x) => { end.connect(x); end = x; };
    n.eq = BANDS.map((f) => {
      const b = c.createBiquadFilter();
      b.type = 'peaking';
      b.frequency.value = Math.min(f, c.sampleRate / 2.2);
      b.Q.value = 1.41;
      then(b);
      return b;
    });
    // karaoke: what both sides share (mostly the voice) is taken out above the bass
    n.dry = gain();
    n.voiceless = gain(0);
    const split = c.createChannelSplitter(2);
    const merge = c.createChannelMerger(2);
    const [l, r, il, ir] = [gain(), gain(), gain(-1), gain(-1)];
    const bass = c.createBiquadFilter();
    bass.type = 'lowpass';
    bass.frequency.value = 160;
    end.connect(split);
    split.connect(l, 0); split.connect(il, 0); split.connect(r, 1); split.connect(ir, 1);
    l.connect(merge, 0, 0); ir.connect(merge, 0, 0); r.connect(merge, 0, 1); il.connect(merge, 0, 1);
    merge.connect(n.voiceless);
    end.connect(bass).connect(n.voiceless);
    end.connect(n.dry);
    const mixed = gain();
    n.dry.connect(mixed);
    n.voiceless.connect(mixed);
    end = mixed;
    // 8D: the sound walks around the head
    if (c.createStereoPanner) {
      const pan = c.createStereoPanner();
      n.turn = c.createOscillator();
      n.wide = gain(0);
      n.turn.connect(n.wide).connect(pan.pan);
      n.turn.start();
      then(pan);
    }
    const sum = gain();
    end.connect(sum);
    n.echoIn = gain(0);
    const delay = c.createDelay(1);
    delay.delayTime.value = 0.32;
    n.again = gain(0);
    end.connect(n.echoIn).connect(delay).connect(sum);
    delay.connect(n.again).connect(delay);
    n.hallIn = gain(0);
    n.hall = c.createConvolver();
    sum.connect(n.hallIn).connect(n.hall);
    end = gain();
    sum.connect(end);
    n.hall.connect(end);
    // the drawings look at the sound when it is heard, not when it is sent (Bluetooth is late by a quarter second)
    n.late = c.createDelay(1);
    n.eye = c.createAnalyser();
    n.eye.fftSize = 2048;
    end.connect(n.late).connect(n.eye);
    n.master = gain(this.level ** 2);
    then(n.master);
    n.limit = c.createDynamicsCompressor();
    n.limit.threshold.value = -2;
    n.limit.knee.value = 0;
    n.limit.ratio.value = 20;
    n.limit.attack.value = 0.002;
    n.limit.release.value = 0.12;
    then(n.limit);
    end.connect(c.destination);
  }

  /** two seconds of a hall: noise that dies away */
  room() {
    const c = this.context;
    const b = c.createBuffer(2, c.sampleRate * 2.2, c.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = b.getChannelData(ch);
      let low = 0;
      for (let i = 0; i < d.length; i++) {
        const t = i / d.length;
        low += (Math.random() * 2 - 1 - low) * (0.75 - 0.6 * t); // the high notes die first
        d[i] = low * (1 - t) ** 3.2;
      }
    }
    return b;
  }

  apply() {
    const s = this.sound;
    for (const p of this.players) {
      p.el.preservesPitch = p.el.webkitPreservesPitch = p.el.mozPreservesPitch = !s.follow;
      p.el.defaultPlaybackRate = p.live ? 1 : s.speed; // load() goes back to this one
      if (p.el.playbackRate !== p.el.defaultPlaybackRate) p.el.playbackRate = p.el.defaultPlaybackRate;
      p.show();
    }
    const n = this.nodes;
    if (!n) return;
    const now = this.context.currentTime;
    const to = (param, v) => param.setTargetAtTime(v, now, 0.025);
    to(n.master.gain, this.level ** 2);
    to(n.input.gain, 10 ** (-Math.max(0, ...s.eq) / 40)); // half of the biggest boost, the same as in Discord
    s.eq.forEach((g, i) => to(n.eq[i].gain, g));
    to(n.dry.gain, s.karaoke ? 0 : 1);
    to(n.voiceless.gain, s.karaoke ? 1 : 0);
    if (n.turn) {
      to(n.wide.gain, s.spin ? 0.85 : 0);
      to(n.turn.frequency, 0.05 + 0.25 * s.spin);
    }
    to(n.echoIn.gain, 0.5 * s.echo);
    to(n.again.gain, s.echo ? 0.2 + 0.35 * s.echo : 0);
    if (s.reverb && !n.hall.buffer) n.hall.buffer = this.room();
    to(n.hallIn.gain, s.reverb * 0.9);
    const late = Math.min(0.9, this.context.outputLatency || 0);
    if (Math.abs(n.late.delayTime.value - late) > 0.01) to(n.late.delayTime, late);
  }

  /** the last 43 ms of the finished mix, or null while it does not run through here */
  samples() {
    if (this.context?.state !== 'running') return null;
    this.pcm ??= new Float32Array(2048);
    this.nodes.eye.getFloatTimeDomainData(this.pcm);
    return this.pcm;
  }
  get rate() { return this.context.sampleRate; }
}

// ------------------------------------------------------------------ measuring
const EDGES = [35, 110, 280, 900, 3200, 11000]; // the five bars: kick and bass, body, voice, attack, air

/** turns sound into what the page draws */
export class Meter {
  constructor() {
    this.bars = new Float32Array(EDGES.length - 1);
    this.top = new Float32Array(EDGES.length - 1).fill(-40);
    this.at = 0;
  }

  /**
   * `notes`: gets 0..1 from low to high. this.bars: 0..1 per band, measured against the loudest that band was in the
   * last seconds, so every beat is visible in a quiet song as well as in a loud one.
   */
  look(pcm, rate, notes, eq) {
    const N = pcm.length;
    if (this.re?.length !== N) {
      this.re = new Float32Array(N);
      this.im = new Float32Array(N);
      this.window = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
    }
    const { re, im } = this;
    for (let i = 0; i < N; i++) re[i] = pcm[i] * this.window[i];
    im.fill(0);
    fft(re, im);
    const full = N * N * 0.0625; // a sine at full scale = 1
    const power = (k) => (re[k] * re[k] + im[k] * im[k]) / full;
    const now = performance.now();
    const dt = Math.min(0.2, (now - this.at) / 1000);
    this.at = now;

    const n = notes.length;
    for (let i = 0; i < n; i++) {
      const lo = 45 * 200 ** (i / n);
      const hi = 45 * 200 ** ((i + 1) / n);
      const a = Math.max(1, Math.floor((lo / rate) * N));
      const b = Math.min(N / 2, Math.max(a + 1, Math.ceil((hi / rate) * N)));
      let peak = 0;
      for (let k = a; k < b; k++) peak = Math.max(peak, power(k));
      const db = 10 * Math.log10(peak + 1e-9) + (i / n) * 16 + (eq ? eqAt(eq, Math.sqrt(lo * hi)) : 0); // high notes are quieter by nature
      notes[i] = Math.max(0, Math.min(1, (db + 52) / 50));
    }

    for (let i = 0; i < this.bars.length; i++) {
      const a = Math.max(1, Math.round((EDGES[i] / rate) * N));
      const b = Math.min(N / 2, Math.max(a + 1, Math.round((EDGES[i + 1] / rate) * N)));
      let sum = 0;
      for (let k = a; k < b; k++) sum += power(k);
      const db = 10 * Math.log10(sum + 1e-9) + (eq ? eqAt(eq, Math.sqrt(EDGES[i] * EDGES[i + 1])) : 0);
      this.top[i] = db > this.top[i] ? db : Math.max(-46, this.top[i] - 2.2 * dt);
      const v = Math.max(0, Math.min(1, 1 + (db - this.top[i]) / 20)) ** 1.35;
      const old = this.bars[i];
      this.bars[i] = v > old ? old + (v - old) * (1 - Math.exp(-dt * 60)) : old + (v - old) * (1 - Math.exp(-dt * 16));
    }
  }

  rest() { this.bars.fill(0); this.top.fill(-40); }
}

/** a stretch of a song as it arrived, decoded piece by piece where it is looked at */
class Wave {
  constructor() { this.clear(); }
  clear() { this.parts = []; this.format = null; }
  get end() { return this.parts.at(-1)?.to ?? 0; }

  keep(part) {
    if (part.init) { this.format = part; return; }
    this.parts.push({ from: part.time, to: part.time + part.length, part, before: this.parts.at(-1)?.part, pcm: null, asked: false });
    if (this.parts.length > 900) this.parts.shift();
  }

  decode(w) {
    w.asked = true;
    this.decoder ??= new OfflineAudioContext(1, 1, PCM_RATE);
    // an AAC frame needs the one before it: decode a few frames more and take the end, or every seam would be a hole
    const lead = w.before && Math.abs(w.before.time + w.before.length - w.from) < 0.01 ? w.before : null;
    this.decoder.decodeAudioData(w.part.adts(this.format, lead)).then((b) => {
      if (!w.asked) return;
      const both = b.getChannelData(0);
      const n = Math.min(both.length, Math.round((w.to - w.from) * b.sampleRate));
      const pcm = both.slice(both.length - n);
      if (b.numberOfChannels > 1) {
        const right = b.getChannelData(1).subarray(both.length - n);
        for (let i = 0; i < n; i++) pcm[i] = (pcm[i] + right[i]) / 2;
      }
      w.pcm = pcm;
    }, () => {});
  }

  /** 46 ms around second `t`, or null when that is not here (yet) */
  samples(t) {
    this.out ??= new Float32Array(1024);
    let found = false;
    const start = t - 512 / PCM_RATE;
    this.out.fill(0);
    for (const w of this.parts) {
      if (w.to < t - 1.5 || w.from > t + 3) { if (w.asked) { w.pcm = null; w.asked = false; } continue; }
      if (!w.asked) this.decode(w);
      if (!w.pcm || w.to <= start || w.from >= start + 1024 / PCM_RATE) continue;
      const first = Math.round((start - w.from) * PCM_RATE);
      for (let i = Math.max(0, -first); i < 1024 && first + i < w.pcm.length; i++) this.out[i] = w.pcm[first + i];
      if (t >= w.from && t < w.to) found = true;
    }
    return found ? this.out : null;
  }
}

/**
 * Reads the song that plays in Discord along, without a sound: the page only looks at it. The bot says where the song
 * is, so what is drawn here is what the room hears.
 */
export class Listener {
  constructor() { this.wave = new Wave(); this.id = null; this.rate = PCM_RATE; }

  /** the sound at second `t` of the song, or null while it is on its way */
  samples(song, t) {
    const now = performance.now();
    if (song.live && this.id === song.id && this.start) t = this.start.at + (now - this.start.now) / 1000;
    this.now = t;
    const missing = this.id !== song.id || (!song.live && this.wave.parts.length && (t < this.wave.parts[0].from - 1.5 || (t > this.wave.end + 8)));
    if (missing || (this.broken && now - this.broken > 12_000)) {
      if (now - (this.opened ?? -1e9) < 1200 && this.id === song.id) return null;
      this.open(song, t);
    }
    // the small format (HE-AAC, half the sampling rate) starts with 0.15 s of silence that the room does not hear
    return this.wave.samples(this.wave.format?.rateIndex >= 6 ? t + 0.15 : t);
  }

  stop() {
    this.stopper?.abort();
    this.id = null;
    this.wave.clear();
  }

  open(song, t) {
    this.stop();
    const stop = this.stopper = new AbortController();
    this.id = song.id;
    this.opened = performance.now();
    this.broken = 0;
    this.start = null;
    this.now = t;
    void (async () => {
      try {
        const res = await fetch(`/api/stream/${song.id}?small&t=${Math.max(0, song.live ? 0 : t - 1.5).toFixed(2)}`, { signal: stop.signal });
        if (!res.ok) throw new Error(String(res.status));
        const reader = res.body.getReader();
        const boxes = new Boxes();
        for (;;) {
          const { value, done } = await reader.read();
          if (done || stop.signal.aborted) return;
          for (const part of boxes.push(value)) {
            this.wave.keep(part);
            if (song.live && !part.init) this.start ??= { at: part.time + 0.3, now: performance.now() };
          }
          while (!stop.signal.aborted && this.wave.end - this.now > 30) await sleep(500);
        }
      } catch {
        if (!stop.signal.aborted) this.broken = performance.now(); // tried again a little later
      }
    })();
  }
}

// ------------------------------------------------------------------ one song
export class Player extends EventTarget {
  constructor(mixer) {
    super();
    this.mixer = mixer;
    this.el = new Audio();
    this.el.preload = 'auto';
    this.el.disableRemotePlayback = true; // ManagedMediaSource asks for this
    this.run = null;
    this.live = false;
    this.fade = 1; // 0..1 while songs overlap
    this.node = null; // its own volume in the mixer, once the sound runs through Web Audio
    this.wave = new Wave();
    mixer.players.push(this);
    for (const e of ['play', 'pause', 'playing', 'waiting', 'timeupdate', 'ended']) this.el.addEventListener(e, () => this.tell(e));
    this.el.addEventListener('error', () => {
      if (this.el.error && this.el.src) this.tell('fail', new AudioError('เบราว์เซอร์นี้เล่นเสียงเพลงนี้ไม่ได้', 'decode'));
    });
  }

  tell(type, detail) { if (!this.quiet) this.dispatchEvent(new CustomEvent(type, { detail })); }

  get time() { return this.live ? 0 : this.el.currentTime; }
  get paused() { return this.el.paused; }

  /** the volume of this song alone, as it is right now */
  show() {
    if (this.node) {
      this.el.volume = 1;
      if (!this.fading) this.node.gain.setTargetAtTime(this.fade, this.mixer.context.currentTime, 0.01);
    } else if (this.mixer.own) this.el.volume = this.fade * this.mixer.level ** 2;
  }

  /** in: 0 -> 1, out: 1 -> 0, so that both together stay equally loud. Resolves when it is over */
  fadeTo(to, seconds) {
    clearInterval(this.fading);
    const from = this.fade;
    const began = performance.now();
    const at = (k) => (to > from ? from + (to - from) * Math.sin(k * Math.PI / 2) : to + (from - to) * Math.cos(k * Math.PI / 2));
    if (this.node) {
      // planned ahead, because timers sleep while the page is in the background
      const g = this.node.gain;
      g.cancelScheduledValues(0);
      g.setValueCurveAtTime(Float32Array.from({ length: 48 }, (_, i) => at(i / 47)), this.mixer.context.currentTime, seconds);
    }
    return new Promise((done) => {
      this.fading = setInterval(() => {
        const k = Math.min(1, (performance.now() - began) / 1000 / seconds);
        this.fade = at(k);
        if (!this.node) this.show();
        if (k < 1) return;
        this.settle();
        done();
      }, 40);
    });
  }

  settle() {
    clearInterval(this.fading);
    this.fading = 0;
    if (this.node) this.node.gain.cancelScheduledValues(0);
  }

  /** phones let a page start only those players that a finger started before: play a moment of silence on this one */
  unlock() {
    if (this.unlocked || this.run) return;
    this.unlocked = true;
    const wav = new Uint8Array(44 + 800);
    const v = new DataView(wav.buffer);
    [[0, 0x52494646], [8, 0x57415645], [12, 0x666d7420], [36, 0x64617461]].forEach(([i, x]) => v.setUint32(i, x));
    [[4, 836], [16, 16], [24, 8000], [28, 8000], [40, 800]].forEach(([i, x]) => v.setUint32(i, x, true));
    [[20, 1], [22, 1], [32, 1], [34, 8]].forEach(([i, x]) => v.setUint16(i, x, true));
    wav.fill(128, 44);
    const url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
    this.quiet = true; // nobody needs to hear about this one
    this.el.src = url;
    this.el.play().catch(() => { this.unlocked = false; }).then(() => {
      URL.revokeObjectURL(url);
      this.quiet = false;
      if (!this.run) { this.el.pause(); this.el.removeAttribute('src'); }
    });
  }

  /** call this inside the tap: phones only allow sound that a finger asked for */
  load(id, { live = false, length = 0 } = {}, fade = 1) {
    this.halt();
    this.settle();
    this.fade = fade;
    const run = { id, stop: new AbortController(), length: length / 1000, sb: null, ms: null, reading: null };
    this.run = run;
    this.live = live;
    this.quiet = false;
    this.wave.clear();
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
    this.unlocked = true;
    this.mixer.wake();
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
              this.wave.keep(part);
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

  /** the sound at the moment, before equalizer and effects; null = not decoded yet */
  samples() { return this.wave.samples(this.el.currentTime); }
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
      frames: Array.from({ length: count }, (_, i) => v.getUint32(trun + 8 + i * 4)),
      start,
      /** the same frames as a small .aac file, which decodeAudioData understands everywhere; `lead` = the part before */
      adts(f, lead) {
        const list = [];
        const add = (p, skip) => {
          let from = p.start;
          p.frames.forEach((size, i) => { if (i >= skip) list.push(p.data.subarray(from, from + size)); from += size; });
        };
        if (lead) add(lead, lead.frames.length - 4);
        add(this, 0);
        const out = new Uint8Array(list.reduce((n, x) => n + x.length + 7, 0));
        let to = 0;
        for (const x of list) {
          const n = x.length + 7;
          out.set([0xff, 0xf1, ((f.type - 1) << 6) | (f.rateIndex << 2) | (f.channels >> 2), ((f.channels & 3) << 6) | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 31, 0xfc], to);
          out.set(x, to + 7);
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
