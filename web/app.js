import { Listener, Meter, Mixer, PLAIN, Player } from '/audio.js';
import { Scene } from '/scene.js';
import { Tuner } from '/tune.js';

const $ = (id) => document.getElementById(id);
const store = {
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(`aw:${k}`)) ?? fallback; } catch { return fallback; } },
  set(k, v) { try { localStorage.setItem(`aw:${k}`, JSON.stringify(v)); } catch { /* private window */ } },
};
const all = (selector) => document.querySelectorAll(selector);
const clock = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
  return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
};

async function api(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AnyaWave': '1' }, body: JSON.stringify(body) } : undefined);
  } catch {
    throw Object.assign(new Error('เชื่อมต่อบอทไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วลองใหม่'), { code: 'offline' });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `เซิร์ฟเวอร์ตอบกลับ ${res.status}`), { code: data.code });
  return data;
}

/** every message comes out of the island; the hidden #toast tells it to screen readers */
function toast(text, icon) {
  $('toast').textContent = '';
  $('toast').textContent = text;
  island.say(text, icon ?? 'check');
}
const attempt = async (job) => {
  try { return await job(); } catch (e) { toast(e.message, 'alert'); return undefined; }
};

// ------------------------------------------------------------------ playing in this browser
let uid = 0;
class Here {
  constructor(changed) {
    this.changed = changed;
    this.queue = [];
    this.history = [];
    this.current = null;
    this.loop = 'off';
    this.loading = false;
    this.failures = 0;
    this.mix = new Mixer();
    this.players = [new Player(this.mix), new Player(this.mix)]; // two, so that songs can overlap
    this.p = this.players[0];
    this.sound = { ...structuredClone(PLAIN), ...store.get('sound', {}) };
    this.crossfade = store.get('crossfade', 0);
    this.mix.fades = this.crossfade > 0;
    this.mix.volume = store.get('volume', 100) / 100;
    this.mix.tune(this.sound);
    // only the player that has the word is listened to: the other one is fading out
    const on = (type, fn) => { for (const p of this.players) p.addEventListener(type, (e) => { if (p === this.p) fn(e); }); };
    on('playing', () => { this.loading = false; this.failures = 0; this.handover?.(); changed(); });
    on('waiting', () => { this.loading = true; changed(); });
    on('play', changed);
    on('pause', changed);
    on('blocked', () => { this.loading = false; changed(); });
    on('ended', () => (this.loop === 'track' ? this.start(this.current) : this.next(true)));
    on('timeupdate', () => this.prepare());
    on('fail', (e) => {
      this.loading = false;
      toast(e.detail.message, 'alert');
      // carry on with the next song, but do not run through a whole broken queue
      if (e.detail.code === 'audio' && this.queue.length && ++this.failures < 3) {
        this.current = null; // not worth going back to
        void this.next(true);
      }
      else { this.cut(); this.p.halt(); this.dead = true; changed(); }
    });
  }

  get paused() { return this.p.paused; }
  get position() { return this.p.time; }
  get length() { return this.current?.length ? this.current.length / 1000 : Number.isFinite(this.p.el.duration) ? this.p.el.duration : 0; }
  get volume() { return Math.round(this.mix.volume * 100); }
  get muted() { return this.mix.muted || this.volume === 0; }

  /** a skip by hand overlaps only briefly */
  get brief() { return Math.min(1.5, this.crossfade); }

  /** the end of an overlap that is still going on */
  cut() {
    this.handover = null;
    for (const p of this.players) if (p !== this.p && p.run) p.halt();
  }

  start(track, overlap = 0) {
    this.current = track;
    this.loading = true;
    this.dead = false;
    this.warmed = null;
    this.cut();
    const old = this.p;
    if (this.crossfade) for (const p of this.players) p.unlock();
    if (overlap > 0 && old.run && !old.paused) {
      const next = this.p = this.players.find((p) => p !== old);
      next.load(track.id, track, 0);
      // the old song keeps its volume until the new one can really be heard
      this.handover = () => {
        this.handover = null;
        void next.fadeTo(1, overlap);
        void old.fadeTo(0, overlap).then(() => { if (this.p !== old) old.halt(); });
      };
    } else old.load(track.id, track);
    this.changed();
    if (track.live) return;
    remember(track.author);
    if (!track.length) {
      // the charts do not say how long a song is
      api(`song?${new URLSearchParams({ id: track.id })}`).then(({ length }) => {
        track.length = length;
        if (this.current !== track) return;
        this.p.know(length);
        this.changed();
      }, () => {});
    }
  }

  /**
   * how: 'now' | 'next' | 'end'. `album` = the songs belong together: they wait behind everything that was queued by
   * hand, and leave again when another album is started.
   */
  async play(tracks, how, album = false) {
    tracks = tracks.map((t) => ({ ...t, uid: ++uid, album }));
    if (how === 'now' || !this.current) {
      if (this.current) this.history.push(this.current);
      const [first, ...rest] = tracks;
      if (album) this.queue = [...this.queue.filter((t) => !t.album), ...rest];
      else this.queue.unshift(...rest);
      this.start(first, this.brief);
      return 0;
    }
    if (how === 'next') this.queue.unshift(...tracks);
    else this.queue.push(...tracks);
    this.changed();
    return how === 'next' ? 1 : this.queue.length - tracks.length + 1;
  }

  async next(ended = false, overlap = ended ? 0 : this.brief) {
    if (this.current) {
      this.history.push(this.current);
      if (this.loop === 'queue') this.queue.push(this.current);
    }
    const track = this.queue.shift();
    if (track) return this.start(track, overlap);
    if (ended) {
      this.history.pop();
      this.dead = true; // the last song stays on screen and can be played again
    }
    this.changed();
  }

  async previous() {
    if (this.position > 4 || !this.history.length) return this.dead ? this.start(this.current) : this.p.seek(0);
    if (this.current) this.queue.unshift(this.current);
    this.start(this.history.pop(), this.brief);
  }

  async toggle() {
    if (this.dead || (this.current.live && this.p.paused)) this.start(this.current); // radio goes on without us
    else if (this.p.paused) this.p.play();
    else this.hold();
  }

  hold() { this.cut(); if (this.p.fade < 1) { this.p.settle(); this.p.fade = 1; this.p.show(); } this.p.pause(); }

  async seek(s) { this.p.seek(s); }
  async setVolume(v) { this.mix.muted = false; this.mix.volume = v / 100; store.set('volume', v); this.changed(); }
  async mute() {
    if (this.volume === 0) return this.setVolume(60);
    this.mix.muted = !this.mix.muted;
    this.changed();
  }
  async setSound(sound) {
    this.sound = sound;
    this.mix.tune(sound);
    store.set('sound', sound);
    this.changed();
  }
  async setCrossfade(seconds) {
    this.crossfade = seconds;
    this.mix.fades = seconds > 0;
    if (seconds) for (const p of this.players) p.unlock();
    this.mix.refresh();
    store.set('crossfade', seconds);
    this.changed();
  }
  async setLoop(mode) { this.loop = mode; this.changed(); }
  async shuffle() {
    const q = this.queue;
    for (let i = q.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [q[i], q[j]] = [q[j], q[i]]; }
    this.changed();
  }
  async jump(track) { this.history.push(this.current); this.queue.splice(0, this.queue.indexOf(track) + 1); this.start(track, this.brief); }
  async remove(track) { this.queue = this.queue.filter((t) => t !== track); this.changed(); }

  /** let the bot load the next song a little early, so it starts at once */
  prepare() {
    const next = this.queue[0];
    // time to let the songs overlap? (half a second more, for the new one to arrive)
    const left = (this.length - this.position) / (this.current.live ? 1 : this.sound.speed);
    if (this.crossfade && next && this.length > this.crossfade * 2.5 && this.loop !== 'track' && !this.handover && !this.p.paused && left > 0.3 && left < this.crossfade + 0.5) {
      return void this.next(true, Math.min(this.crossfade, left));
    }
    if (!next || next.live || this.warmed === next.id || !this.length || this.length - this.position > 25) return;
    this.warmed = next.id;
    api(`warm/${next.id}`, {}).catch(() => {});
  }
}

// ------------------------------------------------------------------ playing in the voice channel
class Discord {
  constructor(changed) {
    this.changed = changed;
    this.s = null;
    this.at = 0;
    this.since = 0;
  }

  open() {
    if (this.events) return;
    this.events = new EventSource('/api/discord/events');
    this.events.onmessage = (e) => {
      const s = JSON.parse(e.data);
      this.error = s.error ?? null;
      if (!s.error) {
        this.s = s;
        this.at = s.position / 1000;
        this.since = performance.now();
      }
      this.changed();
    };
  }

  close() { this.events?.close(); this.events = null; }

  get current() { return this.s?.current ?? null; }
  get queue() { return this.s?.queue ?? []; }
  get paused() { return !this.current || this.s.paused; }
  get loop() { return this.s?.loop ?? 'off'; }
  get sound() { return this.wish('sound') ?? this.s?.sound ?? PLAIN; }
  get crossfade() { return this.wish('crossfade') ?? this.s?.sound?.crossfade ?? 0; }
  wishes = {};
  wish(type) {
    const w = this.wishes[type];
    return w && (w.sending || performance.now() < w.until) ? w.value : undefined;
  }
  /** the last value of a control that is being moved; shown at once, sent one at a time */
  async ask(type, value) {
    const w = this.wishes[type] ??= {};
    w.value = value;
    this.changed();
    if (w.sending) return;
    w.sending = true;
    try {
      for (let sent; sent !== w.value;) {
        sent = w.value;
        await this.act(type, { value: sent });
        await new Promise((r) => setTimeout(r, 180));
      }
      w.until = performance.now() + 1500; // the next report of the bot has it
    } catch (e) {
      w.until = 0;
      throw e;
    } finally { w.sending = false; }
  }
  setSound(sound) { return this.ask('sound', sound); }
  setCrossfade(seconds) { return this.ask('crossfade', seconds); }

  /** what was just asked for counts until the bot reports the same: otherwise the slider jumps back under the finger */
  get volume() {
    const real = Math.min(100, this.s?.volume ?? 100);
    if (this.asked && (performance.now() > this.asked.until || this.asked.value === real)) this.asked = null;
    return this.asked?.value ?? real;
  }
  get muted() { return this.volume === 0; }
  get length() { return (this.current?.length ?? 0) / 1000; }
  get position() { return Math.min(this.at + (this.paused ? 0 : ((performance.now() - this.since) / 1000) * (this.s?.rate ?? 1)), this.length || Infinity); }

  async play(tracks, how) {
    this.loading = true;
    this.changed();
    try {
      const r = await api('discord/play', { ids: tracks.map((t) => t.id), now: how === 'now', next: how === 'next' });
      this.following = r.following ?? 0;
      return r.position;
    } finally {
      this.loading = false;
      this.changed();
    }
  }

  act(type, more) {
    if (type === 'crossfade') more = { value: more.value * 1000 };
    return api('discord/action', { type, ...more });
  }
  toggle() {
    const { paused } = this;
    this.at = this.position;
    this.since = performance.now();
    this.s.paused = !paused; // shown at once; the bot's next report has the last word
    this.changed();
    return this.act(paused ? 'resume' : 'pause');
  }
  next() { return this.act('skip'); }
  previous() { return this.act('previous'); }
  seek(s) { this.at = s; this.since = performance.now(); return this.act('seek', { value: Math.round(s * 1000) }); }
  /** while the slider moves, one message at a time, and always the last value */
  async setVolume(value) {
    this.asked = { value, until: performance.now() + 5000 };
    this.changed();
    if (this.sending) return;
    this.sending = true;
    try {
      for (let sent = null; this.asked && sent !== this.asked.value;) {
        sent = this.asked.value;
        await this.act('volume', { value: sent });
        await new Promise((r) => setTimeout(r, 120));
      }
    } finally { this.sending = false; }
  }
  mute() {
    if (this.volume === 0) return this.setVolume(this.before ?? 60);
    this.before = this.volume;
    return this.setVolume(0);
  }
  setLoop(value) { return this.act('loop', { value }); }
  shuffle() { return this.act('shuffle'); }
  jump(track) { return this.act('jump', { uid: track.uid }); }
  remove(track) { return this.act('remove', { uid: track.uid }); }
}

// ------------------------------------------------------------------ state
let me = { signedIn: false, canListen: false, sources: [] };
const here = new Here(() => out === here && draw());
const discord = new Discord(() => out === discord && draw());
let out = here;
let route = { name: 'home', id: null };
let dragging = false; // a finger is on the position slider
let found = { q: '', songs: null, albums: null, title: null, note: '', albumNote: '' };
let filter = 'all';
let feed = { nodes: [], next: '', heard: null }; // the start page as far as it was scrolled
let discover = null; // the search page before anything is typed
const mixes = new Map(); // id -> { title, tracks }
const albums = new Map(); // id -> { id, title, tracks } once opened
let saved = store.get('saved', []);
let recent = store.get('recent', []);

const still = matchMedia('(prefers-reduced-motion: reduce)');
const meter = new Meter();
let delay = store.get('delay', 150); // ms between the bot sending the sound and the room hearing it
const ear = new Listener();
/**
 * Looks at the music that is heard right now: the finished mix of this browser, or in Discord mode the same song at
 * the position the bot reports. Fills `notes`; false = nothing to be heard, and then nothing moves.
 */
function hear(notes) {
  const c = out.current;
  if (!c || out.paused) return false;
  if (out === here) {
    const mix = here.mix.samples();
    const pcm = mix ?? here.p.samples();
    if (!pcm) return false;
    meter.look(pcm, mix ? here.mix.rate : ear.rate, notes);
    return true;
  }
  if (still.matches) return false;
  const pcm = ear.samples(c, discord.position - delay / 1000);
  if (!pcm) return false;
  meter.look(pcm, ear.rate, notes, discord.sound.eq);
  return true;
}

const scene = (() => {
  try {
    const s = new Scene($('waves'), hear);
    if (!s.gl) $('waves').classList.add('off');
    s.onframe = pulse;
    return s;
  } catch (e) {
    console.error(e);
    $('waves').classList.add('off');
    return null;
  }
})();

const bars = document.getElementsByClassName('eq');
let beat = 0;
/** what moves with every frame of the music: the little bars and the cover of the big player */
function pulse(heard, notes, loud, kick) {
  if (!heard) meter.rest();
  for (const eq of bars) {
    if (eq.classList.contains('live') !== heard) {
      eq.classList.toggle('live', heard);
      if (!heard) for (const i of eq.children) i.style.scale = '';
    }
    if (heard) for (let i = 0; i < eq.children.length; i++) eq.children[i].style.scale = `1 ${(0.13 + 0.87 * meter.bars[i]).toFixed(3)}`;
  }
  tuner?.paint(heard, notes);
  const b = heard ? Math.max(kick, loud * 0.8) : 0;
  beat += (b - beat) * (b > beat ? 0.6 : 0.16);
  if (!$('full').hidden) $('stage').style.setProperty('--beat', beat.toFixed(3));
}

// without WebGL there is no scene that calls pulse()
if (!scene?.ready) {
  const row = new Float32Array(24);
  const loop = () => { const heard = hear(row) && !still.matches; pulse(heard, row, 0.2, heard ? meter.bars[0] : 0); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
}

const tuner = new Tuner({
  state() {
    const inRoom = out === discord;
    return {
      sound: out.sound,
      crossfade: out.crossfade,
      can: !inRoom || !!(discord.s?.together && discord.current),
      where: !inRoom ? 'มีผลเฉพาะเครื่องนี้' : !discord.s?.together ? where() : discord.current ? `ทุกคนในห้อง ${discord.s.botChannel} จะได้ยินเหมือนกัน` : 'เปิดเพลงในห้องก่อน แล้วค่อยปรับ',
      other: inRoom ? discord.s?.sound?.other : [],
      delay: inRoom ? delay : null,
      warn: !inRoom && here.mix.phone ? 'บน iPhone ถ้าเปิด EQ ฟิลเตอร์ หรือครอสเฟดแล้วล็อกจอ เสียงอาจหยุด' : '',
    };
  },
  sound(s) { void attempt(() => out.setSound(s)); tuner.draw(); },
  crossfade(v) { void attempt(() => out.setCrossfade(v)); tuner.draw(); },
  delay(v) { delay = v; store.set('delay', v); },
}, store);
$('tune-shade').onclick = () => tuner.toggle(false);

// ------------------------------------------------------------------ the island
const island = {
  open: false,
  note: null,
  song: null,
  say(text, name, ms = 2600 + text.length * 25) {
    const n = $('island-note');
    n.children[0].hidden = name !== 'song';
    n.children[1].style.display = name === 'song' ? 'none' : '';
    if (name !== 'song') use(n.children[1], name);
    n.children[2].textContent = text;
    this.note = { w: Math.max(128, n.offsetWidth), h: Math.max(38, n.offsetHeight) };
    this.open = false;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.hush(), ms);
    this.draw();
  },
  hush() { this.note = null; this.draw(); },
  set(open) {
    if (open === this.open) return;
    this.open = open;
    this.note = null;
    this.draw();
    if (open) this.wake();
    else clearTimeout(this.sleep);
  },
  /** left alone it closes by itself */
  wake() {
    clearTimeout(this.sleep);
    this.sleep = setTimeout(() => this.set(false), 7000);
  },
  draw() {
    const el = $('island');
    const c = out.current;
    const state = this.note ? 'note' : !c || !$('full').hidden || !me.canListen ? 'off' : this.open ? 'open' : 'mini';
    if (state === 'off') this.open = false;
    if (state === 'note') { el.style.setProperty('--w', `${this.note.w}px`); el.style.setProperty('--h', `${this.note.h}px`); } else { el.style.removeProperty('--w'); el.style.removeProperty('--h'); }
    el.dataset.state = state;
    $('island-body').inert = state !== 'open';
    $('island-open').inert = state !== 'mini';
    $('island-open').setAttribute('aria-expanded', String(state === 'open'));
    document.body.classList.toggle('playing', !!c);
    // a new song introduces itself
    const id = c && !out.paused && !out.loading ? c.uid ?? c.id : this.song;
    if (id !== this.song) {
      const first = this.song === null;
      this.song = id;
      if (!first && $('full').hidden && !this.open && !this.note) this.say(c.title, 'song', 2600);
    }
  },
};
$('island-open').onclick = () => island.set(true);
$('island-full').onclick = () => openFull(true, $('island-full').querySelector('.cover'));
$('island').addEventListener('pointermove', () => island.open && island.wake());
$('island').addEventListener('click', () => { if (island.open) island.wake(); else if (island.note && out.current) island.set(true); });
document.addEventListener('pointerdown', (e) => { if (island.open && !e.target.closest('#island')) island.set(false); });

// ------------------------------------------------------------------ small building blocks
const use = (el, name) => el.querySelector('use').setAttribute('href', `#i-${name}`);
const icon = (name) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#i-${name}`);
  s.append(u);
  s.setAttribute('aria-hidden', 'true');
  return s;
};
const node = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined));
  return e;
};
const artOf = (x) => (typeof x?.art === 'string' ? x.art : x?.art ? `/api/art/${x.id}` : null);

let direction = 1; // 1 = to the next song, -1 = back
function fillCover(box, src) {
  if (box.dataset.src === String(src)) return;
  const first = box.dataset.src === undefined;
  box.dataset.src = String(src);
  const old = [...box.querySelectorAll('img')];
  if (!box.querySelector('svg')) box.prepend(icon('disc'));
  const big = !!box.closest('.stage') && box.className === 'cover';
  const way = direction;
  const leave = () => old.forEach((o) => {
    if (still.matches || first) return o.remove();
    o.animate(big ? [{}, { translate: `${way * -34}% 0`, scale: 0.82, opacity: 0 }] : [{}, { opacity: 0, scale: 0.9 }], { duration: big ? 380 : 240, easing: 'cubic-bezier(.5,0,.8,.4)', fill: 'forwards' }).finished.then(() => o.remove(), () => o.remove());
  });
  if (!src) return leave();
  const img = node('img', { src, alt: '', decoding: 'async' });
  img.onerror = () => { img.remove(); leave(); };
  img.decode().then(() => {
    if (box.dataset.src !== String(src)) return;
    leave();
    box.append(img);
    if (!still.matches && !first) img.animate(big ? [{ translate: `${way * 70}% 0`, scale: 0.86 }, {}] : [{ opacity: 0, scale: 1.12 }, {}], { duration: big ? 620 : 320, easing: 'cubic-bezier(.2,.9,.25,1)' });
  }, () => leave());
}
function cover(src) {
  const box = node('span', { className: 'cover' }, icon('disc'));
  if (src) {
    const img = node('img', { src, alt: '', loading: 'lazy', decoding: 'async' });
    img.onerror = () => img.remove();
    box.append(img);
  }
  return box;
}

const albumCard = (a) => node('a', { className: 'album', href: `#/album/${a.id}`, onclick: () => { known.set(a.id, a); } },
  cover(a.art), node('b', { textContent: a.title }), node('small', { textContent: a.single ? `${a.artist} (ซิงเกิล)` : a.artist }));
const block = (title, ...kids) => node('section', { className: 'block' }, title && node('h2', { textContent: title }), ...kids);
const note = (text) => node('p', { className: 'note', textContent: text });
const known = new Map(); // what a card already told about an album that is not open yet

/** the album or list that is open, so its play button knows that it is playing */
const source = () => (route.name === 'mix' ? `mix-${route.id}` : route.id);

/** a list of songs. `album` = numbers instead of covers; `chain` = a song goes on with the ones after it */
function rows(tracks, { album = false, queue = false, chain = album, strip = false } = {}) {
  return node('ol', { className: `rows${album ? ' numbered' : ''}${strip ? ' strip' : ''}` }, ...tracks.map((t, i) => {
    const pick = node('button', { className: 'pick' },
      album ? node('i', { textContent: i + 1 }) : cover(artOf(t)),
      node('span', {}, node('b', { textContent: t.title }), node('small', { textContent: t.author })),
      node('time', { textContent: t.live ? 'สด' : t.length ? clock(t.length / 1000) : '' }));
    pick.onclick = () => {
      if (queue) return attempt(() => out.jump(t));
      // the queue in Discord belongs to everybody: there one tap adds one song, not the rest of the album
      return start((chain && out === here ? tracks.slice(i) : [t]).map((x) => ({ ...x, from: source() })), 'now', chain);
    };
    const side = node('button', { className: 'icon', ariaLabel: queue ? `เอา ${t.title} ออกจากคิว` : `ต่อคิว ${t.title}` }, icon(queue ? 'close' : 'add'));
    side.onclick = async () => {
      if (queue) return attempt(() => out.remove(t));
      if (await start([t], 'end')) {
        use(side, 'check');
        setTimeout(() => use(side, 'add'), 1600);
      }
    };
    const more = queue ? null : node('button', { className: 'icon', ariaLabel: `ตัวเลือกของ ${t.title}`, ariaHasPopup: 'menu' }, icon('more'));
    if (more) more.onclick = () => songMenu(t, more, album);
    const li = node('li', { className: 'row' }, pick, side, more);
    li.dataset.id = t.id;
    return li;
  }));
}

const eqBars = () => node('span', { className: 'eq', ariaHidden: 'true' }, node('i'), node('i'), node('i'), node('i'));

const shuffled = (list) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

async function start(tracks, how, album = false) {
  // the sound must be started inside the tap, so nothing may be awaited before this
  const job = out.play(tracks, how, album);
  const position = await attempt(() => job);
  if (position === undefined) return false;
  if (out === discord && discord.following) toast(`เพลงแรกมาแล้ว อีก ${discord.following} เพลงจะทยอยเข้าคิวให้`);
  else if (position > 0) toast(tracks.length > 1 ? `เพิ่ม ${tracks.length} เพลงเข้าคิวแล้ว` : how === 'next' ? 'จะเล่นเป็นเพลงถัดไป' : `ต่อคิวลำดับที่ ${position}`);
  return true;
}

// ------------------------------------------------------------------ pages
function headOf({ title, art, tracks, id, from = id }) {
  const artists = [...new Set(tracks.map((t) => t.author))];
  const info = known.get(id);
  const artist = info?.artist || (artists.length === 1 ? artists[0] : artists.length > 6 && !id ? artists.slice(0, 4).join(', ') + ' และอื่น ๆ' : 'ศิลปินหลายคน');
  const minutes = Math.round(tracks.reduce((s, t) => s + t.length, 0) / 60000);
  const time = minutes >= 60 ? `${Math.floor(minutes / 60)} ชม. ${minutes % 60} นาที` : `${minutes} นาที`;
  const me_ = { id, title, artist, art };
  const heart = id && node('button', { className: 'icon heart', ariaLabel: 'เก็บอัลบั้มไว้ในคลัง' }, icon('heart'));
  if (heart) {
    const show = () => heart.setAttribute('aria-pressed', String(saved.some((a) => a.id === id)));
    show();
    heart.onclick = () => {
      const had = saved.some((a) => a.id === id);
      saved = had ? saved.filter((a) => a.id !== id) : [me_, ...saved].slice(0, 200);
      store.set('saved', saved);
      toast(had ? 'เอาออกจากคลังแล้ว' : 'เก็บไว้ในคลังแล้ว', 'heart');
      heart.firstChild.animate([{ scale: 0.5 }, { scale: 1.45, offset: 0.4 }, { scale: 1 }], { duration: 520, easing: 'ease-out' });
      show();
      drawSaved();
    };
  }
  const play = node('button', { className: 'play', ariaLabel: 'เล่นทั้งหมด' }, icon('play'));
  if (from) play.dataset.from = from;
  play.onclick = () => (from && out === here && here.current?.from === from ? attempt(() => here.toggle()) : start(tracks.map((t) => ({ ...t, from })), 'now', true));
  const mixed = node('button', { className: 'icon', ariaLabel: 'สุ่มเล่นทั้งหมด' }, icon('shuffle'));
  mixed.onclick = () => start(shuffled(tracks).map((t) => ({ ...t, from })), 'now', true);
  const add = node('button', { className: 'text' }, icon('add'), 'ต่อคิวทั้งหมด');
  add.onclick = () => start(tracks, 'end');
  if (id) {
    recent = [me_, ...recent.filter((a) => a.id !== id)].slice(0, 12);
    store.set('recent', recent);
  }
  return [
    node('div', { className: 'head' }, cover(art), node('div', {}, node('h1', { textContent: title }), node('p', { textContent: artist }), node('p', { textContent: `${tracks.length} เพลง ${minutes ? time : ''}${info?.year ? ` ปี ${info.year}` : ''}` }))),
    node('div', { className: 'tools' }, play, mixed, heart, add),
  ];
}

/** one piece of the start page */
function feedBlock(b) {
  if (b.type === 'albums') return block(b.title, node('div', { className: 'shelf' }, ...b.albums.map(albumCard)));
  const e = block('', node('a', { className: 'title', href: `#/mix/${b.mix}` }, node('h2', { textContent: b.title }), node('span', { textContent: 'ดูทั้งหมด' })), rows(b.songs, { chain: true, strip: true }));
  return e;
}

/**
 * The end of a page that goes on: loads the next piece a good while before it comes into view.
 * load() gives { fresh: elements, more: is there anything after them, into: where they go (default: before the end) }
 */
let watcher = null;
function endless(load, more) {
  const end = node('div', { className: 'end' });
  if (!more) return end;
  end.append(node('span', { className: 'dots', ariaLabel: 'กำลังโหลดเพิ่ม' }, node('i'), node('i'), node('i')));
  watcher?.disconnect();
  let busy = false;
  const w = watcher = new IntersectionObserver(async ([x]) => {
    if (!x.isIntersecting || busy) return;
    busy = true;
    try {
      const { fresh, more: on, into } = await load();
      await moving;
      if (end.isConnected) {
        if (into) into.append(...fresh); else end.before(...fresh);
        mark();
        reveal(fresh);
      }
      if (!on) { w.disconnect(); end.replaceChildren(); }
    } catch (e) {
      w.disconnect();
      if (end.isConnected) end.replaceChildren(note(e.message), node('button', { className: 'text', textContent: 'โหลดต่อ', onclick: () => { end.replaceWith(endless(load, true)); } }));
      return;
    }
    busy = false;
    if (end.isConnected && watcher === w) { w.unobserve(end); w.observe(end); } // still in view? then go on
  }, { root: $('main'), rootMargin: '0px 0px 1400px' });
  w.observe(end);
  return end;
}
function reveal(elements) {
  if (still.matches) return;
  elements.forEach((e, i) => e.animate([{ opacity: 0, translate: '0 26px' }, {}], { duration: 460, delay: Math.min(i, 8) * 45, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' }));
}

/** the search page before anything is typed: what this server plays, what it may like, and every genre */
function discoverPage() {
  const parts = [];
  const words = store.get('searches', []);
  if (words.length) {
    parts.push(block('ค้นหาล่าสุด', node('div', { className: 'chips wrap' }, ...words.map((q) => node('button', { textContent: q, onclick: () => { $('q').value = q; search(); } })))));
  }
  if (!discover || Date.now() - discover.at > 180_000) {
    const old = discover;
    discover = { at: Date.now(), data: old?.data ?? null, nodes: [], next: 0, personal: false };
    const mine = discover;
    api('discover').then((r) => { mine.data = r; }, (e) => { mine.data ??= { server: me.server, often: [], genres: [] }; mine.at = 0; if (!old) toast(e.message, 'alert'); })
      .then(async () => { await moving; if (route.name === 'search' && !found.q && discover === mine) { show(); if (!old) enter(); } });
  }
  const d = discover;
  if (!d.data) return [...parts, note('กำลังหาเพลงแนะนำ')];
  const { server, often, genres } = d.data;
  if (often.length) parts.push(block(`เล่นบ่อยใน ${server ?? 'เซิร์ฟเวอร์นี้'}`, rows(often, { chain: true, strip: true })));
  if (genres.length) {
    parts.push(block('เลือกตามแนวเพลง', node('div', { className: 'tiles' }, ...genres.map((g) => node('a', { className: 'tile', href: `#/mix/${g.id}` }, node('b', { textContent: g.title }), cover(g.art))))));
  }
  const list = node('ol', { className: 'rows' }, ...d.nodes);
  const why = note('');
  const explain = () => { why.textContent = d.personal ? 'เลือกจากเพลงที่เซิร์ฟเวอร์นี้เปิดบ่อย' : server ? 'ตอนนี้เป็นเพลงฮิตก่อน ยิ่งเปิดเพลงใน Discord รายการนี้จะยิ่งตรงใจเซิร์ฟเวอร์' : 'เพลงฮิตตอนนี้'; };
  if (d.nodes.length) explain();
  const section = block(server ? `แนะนำสำหรับ ${server}` : 'แนะนำสำหรับคุณ', why, list);
  return [...parts, section, endless(() => (d.busy ??= (async () => {
    const r = await api(`picks?at=${d.next}`);
    d.next = r.next;
    if (!d.nodes.length) { d.personal = r.personal; explain(); }
    const have = new Set(d.nodes.map((n) => n.dataset.id));
    const fresh = [...rows(r.songs.filter((s) => !have.has(s.id)), { chain: true }).children];
    d.nodes.push(...fresh);
    return { fresh, more: r.next !== null, into: list };
  })().finally(() => { d.busy = null; })), d.next !== null)];
}

/** the artists heard in this browser, for "because you listen to ..." */
function remember(author) {
  const name = author?.split(/\s*(?:,|&|\/| feat\.? )/i)[0].trim();
  if (name) store.set('heard', [name, ...store.get('heard', []).filter((x) => x !== name)].slice(0, 6));
}

const pages = {
  home() {
    const parts = [];
    if (recent.length) {
      parts.push(block('เปิดล่าสุด', node('div', { className: 'quick' }, ...recent.slice(0, 6).map((a) => node('a', { href: `#/album/${a.id}`, onclick: () => { known.set(a.id, a); } }, cover(a.art), node('b', { textContent: a.title }))))));
    }
    feed.heard ??= store.get('heard', []).join('|');
    // `busy`: the page may be left and opened again while a piece is on its way
    return [...parts, ...feed.nodes, endless(() => (feed.busy ??= (async () => {
      const r = await api(`feed?${new URLSearchParams({ at: feed.next, heard: feed.heard })}`);
      feed.next = r.next;
      const fresh = r.blocks.map(feedBlock);
      feed.nodes.push(...fresh);
      return { fresh, more: !!r.next };
    })().finally(() => { feed.busy = null; })), feed.next !== null)];
  },

  mix() {
    const { id } = route;
    const m = mixes.get(id);
    if (m) return [...headOf({ title: m.title, art: artOf(m.tracks[0]), tracks: m.tracks, id: null, from: `mix-${id}` }), rows(m.tracks, { chain: true })];
    api(`mix?${new URLSearchParams({ id })}`).then((r) => { mixes.set(id, r); }, (e) => e).then(async (e) => {
      await moving;
      if (route.name !== 'mix' || route.id !== id) return;
      show(e instanceof Error ? e.message : '');
      enter();
    });
    return [note('กำลังรวมเพลง')];
  },

  search() {
    if (!found.q) return discoverPage();
    if (found.title && found.songs) return [...headOf({ title: found.title, art: artOf(found.songs[0]), tracks: found.songs, id: null }), rows(found.songs, { album: true })];
    const chip = (name, text) => node('button', { textContent: text, ariaPressed: String(filter === name), onclick: () => { filter = name; show(); } });
    const parts = [node('div', { className: 'chips' }, chip('all', 'ทั้งหมด'), chip('albums', 'อัลบั้ม'), chip('songs', 'เพลง'))];
    if (filter !== 'songs') {
      const list = found.albums;
      if (list?.length) parts.push(block('อัลบั้ม', node('div', { className: filter === 'albums' ? 'grid' : 'shelf' }, ...list.map(albumCard))));
      else if (filter === 'albums' || !list) parts.push(block('อัลบั้ม', note(list ? found.albumNote || `ไม่พบอัลบั้มที่ตรงกับ “${found.q}”` : 'กำลังค้นหาอัลบั้ม')));
    }
    if (filter !== 'albums') parts.push(block('เพลง', found.songs?.length ? rows(found.songs) : note(found.note)));
    return parts;
  },

  album() {
    const { id } = route;
    const a = albums.get(id);
    if (a?.tracks) return [...headOf({ ...a, art: known.get(id)?.art ?? artOf(a.tracks[0]) }), rows(a.tracks, { album: true })];
    const info = known.get(id) ?? [...saved, ...recent].find((x) => x.id === id);
    if (info) known.set(id, info);
    if (!a) {
      albums.set(id, {});
      api(`album?${new URLSearchParams({ id })}`).then((r) => albums.set(id, r), (e) => { albums.delete(id); return e; })
        .then(async (e) => {
          await moving; // let the cover land first
          if (route.name !== 'album' || route.id !== id) return;
          show(e instanceof Error ? e.message : '');
          enter();
        });
    }
    return [node('div', { className: 'head' }, cover(info?.art), node('div', {}, node('h1', { textContent: info?.title ?? 'อัลบั้ม' }), node('p', { textContent: info?.artist ?? '' }))), note('กำลังดึงเพลงทั้งอัลบั้ม')];
  },

  library() {
    return [block('อัลบั้มที่เก็บไว้', saved.length ? node('div', { className: 'grid' }, ...saved.map(albumCard)) : note('กดรูปหัวใจในหน้าอัลบั้มเพื่อเก็บไว้ที่นี่ รายการอยู่ในเบราว์เซอร์นี้เท่านั้น'))];
  },

  queue() {
    const parts = [];
    if (out.current) parts.push(block('กำลังเล่น', rows([out.current], { queue: true })));
    parts[0]?.querySelectorAll('.pick, .icon').forEach((b) => { if (b.className === 'icon') b.remove(); else b.onclick = () => openFull(true); });
    parts.push(block('ถัดไป', out.queue.length ? rows(out.queue, { queue: true }) : note('ยังไม่มีเพลงต่อ กด + ที่เพลงไหนก็ได้เพื่อต่อคิว')));
    if (discord.s?.more && out === discord) parts.push(note(`และอีก ${discord.s.more} เพลง`));
    return parts;
  },
};

let shown = '';
function show(problem = '') {
  document.body.dataset.view = route.name === 'mix' ? 'album' : route.name; // both are a head and a list
  for (const a of all('.tabs a')) {
    if (a.dataset.tab === route.name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const landed = document.querySelector('#view .head .cover');
  $('view').replaceChildren(...(problem ? [note(problem), node('button', { className: 'text', textContent: 'ลองใหม่', onclick: () => show() })] : pages[route.name]()));
  const fresh = document.querySelector('#view .head .cover');
  if (landed && fresh?.querySelector('img') && fresh.querySelector('img').src === landed.querySelector('img')?.src) fresh.replaceWith(landed);
  shown = queueKey();
  mark();
}
const queueKey = () => (route.name === 'queue' ? [out.current, ...out.queue].map((t) => t?.uid ?? '').join() : '');
function mark() {
  for (const b of all('#view .play[data-from]')) {
    const on = out === here && here.current?.from === b.dataset.from && !here.paused;
    use(b, on ? 'pause' : 'play');
    b.ariaLabel = on ? 'หยุดชั่วคราว' : 'เล่นทั้งหมด';
  }
  for (const li of all('#view .row')) {
    const on = li.dataset.id === out.current?.id;
    li.classList.toggle('on', on);
    const number = li.querySelector('.pick > i, .pick > .eq');
    if (!number) continue;
    const sounding = on && !out.paused;
    if (sounding === number.classList.contains('eq')) continue;
    if (sounding) number.replaceWith(Object.assign(eqBars(), { number }));
    else number.replaceWith(number.number ?? number);
  }
}
function drawSaved() {
  $('saved').replaceChildren(...(saved.length
    ? saved.map((a) => node('a', { href: `#/album/${a.id}`, onclick: () => { known.set(a.id, a); } }, cover(a.art), node('span', {}, node('b', { textContent: a.title }), node('small', { textContent: a.artist }))))
    : [node('p', { textContent: 'อัลบั้มที่กดหัวใจจะอยู่ตรงนี้' })]));
}

/** opens a page. The cover both pages share (card and album head) flies from one to the other. */
let moving = Promise.resolve();
function go() {
  if (location.hash.startsWith('#login=')) return void boot();
  const [, name = '', id = null] = location.hash.split('/');
  const to = { name: name in pages && ((name !== 'album' && name !== 'mix') || /^[\w-]+$/.test(id ?? '')) ? name : 'home', id };
  const from = route;
  openFull(false);
  closeMenu();
  const card = (x) => [...all(`#view a[href="#/album/${x}"] .cover`)].find((e) => { const r = e.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth; });
  const headCover = () => document.querySelector('#view .head .cover');
  const change = () => {
    places.set(`${from.name}/${from.id}`, $('main').scrollTop);
    route = to;
    show();
    $('main').scrollTop = goingBack ? places.get(`${to.name}/${to.id}`) ?? 0 : 0;
    goingBack = false;
  };
  if (!document.startViewTransition || still.matches || !arrived) {
    arrived = true;
    change();
    enter();
  } else {
    const before = to.name === 'album' ? card(to.id) : from.name === 'album' ? headCover() : null;
    if (before) before.style.viewTransitionName = 'art';
    const t = document.startViewTransition(() => {
      if (before) before.style.viewTransitionName = '';
      change();
      const after = before && (to.name === 'album' ? headCover() : card(from.id));
      if (after) after.style.viewTransitionName = 'art';
      if (!before || to.name === 'album') enter();
    });
    moving = t.finished.catch(() => {}).then(() => { for (const e of all('#view .cover')) e.style.viewTransitionName = ''; });
  }
  if (to.name === 'search' && !found.q && matchMedia('(hover: hover)').matches) $('q').focus();
}
let arrived = false;
let goingBack = false;
const places = new Map(); // where each page was scrolled to
addEventListener('popstate', () => { goingBack = true; });
document.addEventListener('click', (e) => { if (e.target.closest('a[href^="#"]')) setTimeout(() => { goingBack = false; }); }, true);
let entering;
/** the covers and songs of a freshly opened page come in one after the other */
function enter() {
  const v = $('view');
  for (const group of v.querySelectorAll('.shelf, .grid, .quick, .rows')) [...group.children].slice(0, 14).forEach((e, i) => e.style.setProperty('--i', i));
  v.classList.remove('enter');
  void v.offsetWidth;
  v.classList.add('enter');
  clearTimeout(entering);
  entering = setTimeout(() => v.classList.remove('enter'), 1500);
}
addEventListener('hashchange', go);
$('main').addEventListener('scroll', () => document.querySelector('header').classList.toggle('solid', $('main').scrollTop > 40), { passive: true });
$('back').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/'));

// ------------------------------------------------------------------ search
let searching = 0;
let typing;
function search() {
  clearTimeout(typing);
  const q = $('q').value.trim();
  if (!q) return;
  const turn = ++searching;
  const link = /^[a-z]+:\S/i.test(q);
  if (!link) store.set('searches', [q, ...store.get('searches', []).filter((x) => x !== q && !q.startsWith(x))].slice(0, 8));
  found = { q, songs: null, albums: link ? [] : null, title: null, note: link ? 'กำลังเปิดลิงก์' : 'กำลังค้นหาเพลง', albumNote: '' };
  if (link) filter = 'all';
  const update = () => { if (turn === searching && route.name === 'search') { show(); enter(); } };
  if (route.name === 'search') { show(); $('main').scrollTop = 0; } else location.hash = '#/search';
  api(`search?${new URLSearchParams({ q, source: $('source').value })}`).then((r) => {
    if (turn !== searching) return;
    found.songs = r.tracks;
    found.title = r.title;
    found.note = `ไม่พบเพลงที่ตรงกับ “${q}” ลองสะกดแบบอื่น หรือเปลี่ยนแหล่งเพลง`;
  }, (e) => {
    if (turn !== searching) return;
    found.songs = [];
    found.note = e.message;
    if (e.code === 'sign_in' && !me.signedIn) void boot();
  }).then(update);
  if (!link) {
    api(`albums?${new URLSearchParams({ q })}`).then((r) => { if (turn === searching) found.albums = r.albums; },
      (e) => { if (turn === searching) { found.albums = []; found.albumNote = e.message; } }).then(update);
  }
}
$('search').onsubmit = (e) => { e.preventDefault(); $('q').blur(); search(); };
$('q').oninput = () => {
  clearTimeout(typing);
  const q = $('q').value.trim();
  if (!q && found.q) {
    searching++;
    found = { q: '', songs: null, albums: null, title: null, note: '', albumNote: '' };
    if (route.name === 'search') { show(); enter(); }
  }
  if (q.length >= 3 && q !== found.q) typing = setTimeout(search, /^https?:/.test(q) ? 200 : 900);
};
$('source').onchange = () => { store.set('source', $('source').value); search(); };

// ------------------------------------------------------------------ menus
let menuFrom = null;
function openMenu(from, items, heading) {
  menuFrom = from;
  const m = $('menu');
  m.replaceChildren(...(heading ? [node('p', { textContent: heading })] : []), ...items.map((i) => {
    const b = node('button', { onclick: () => { closeMenu(); void attempt(i.run); } }, icon(i.icon), node('span', {}, i.text, i.small && node('small', { textContent: i.small })));
    b.setAttribute('role', i.checked === undefined ? 'menuitem' : 'menuitemradio');
    if (i.checked !== undefined) b.setAttribute('aria-checked', String(i.checked));
    return b;
  }));
  m.hidden = $('shade').hidden = false;
  const r = from.getBoundingClientRect();
  m.style.left = `${Math.max(8, Math.min(innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth))}px`;
  m.style.top = `${r.bottom + 6 + m.offsetHeight > innerHeight - 8 ? Math.max(8, r.top - m.offsetHeight - 6) : r.bottom + 6}px`;
  m.style.setProperty('--from', innerWidth < 860 ? '50% 100%' : `100% ${r.bottom + 6 + m.offsetHeight > innerHeight - 8 ? '100%' : '0'}`);
  m.style.animation = 'none';
  void m.offsetWidth;
  m.style.animation = '';
  m.querySelector('button').focus({ preventScroll: true });
}
function closeMenu() {
  if ($('menu').hidden) return;
  $('menu').hidden = $('shade').hidden = true;
  menuFrom?.focus({ preventScroll: true });
}
$('shade').onclick = closeMenu;
$('menu').onkeydown = (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  const b = [...$('menu').querySelectorAll('button')];
  b[(b.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1) + b.length) % b.length].focus();
};

async function openAlbumOf(t) {
  if (typeof t.album === 'string') {
    openFull(false);
    location.hash = `#/album/${t.album}`;
    return;
  }
  toast('กำลังหาอัลบั้มของเพลงนี้', 'disc');
  const { id } = await api(`album-of?${new URLSearchParams({ track: t.id })}`);
  island.hush();
  openFull(false);
  location.hash = `#/album/${id}`;
}
function songMenu(t, from, inAlbum) {
  openMenu(from, [
    { icon: 'playnext', text: 'เล่นเป็นเพลงถัดไป', run: () => start([t], 'next') },
    { icon: 'queue', text: 'ต่อท้ายคิว', run: () => start([t], 'end') },
    ...(inAlbum && route.name === 'album' || t.live ? [] : [{ icon: 'disc', text: 'ดูทั้งอัลบั้ม', run: () => openAlbumOf(t) }]),
    ...(t.author && !t.live ? [{ icon: 'artist', text: `ค้นหา ${t.author}`, run: () => { openFull(false); $('q').value = t.author; search(); } }] : []),
  ], t.title);
}
function deviceMenu(from) {
  const s = discord.s;
  openMenu(from, [
    { icon: 'here', text: 'ฟังที่นี่', small: 'เสียงออกที่เครื่องนี้', checked: out === here, run: () => setOutput('here') },
    { icon: 'room', text: 'ห้องเสียง Discord', small: s ? where() : me.server ?? '', checked: out === discord, run: () => setOutput('discord') },
    { icon: 'tune', text: 'ปรับเสียง', small: 'EQ ฟิลเตอร์ ครอสเฟด', run: () => tuner.toggle(true) },
  ]);
}

// ------------------------------------------------------------------ the player
/** a name that is too long for its line runs to its end and back, instead of being cut off */
const fits = new ResizeObserver((list) => list.forEach((x) => fit(x.target.matches('.runner') ? x.target.parentElement : x.target)));
function fit(e) {
  const over = e.firstElementChild ? e.firstElementChild.offsetWidth - e.clientWidth : 0;
  e.classList.toggle('run', over > 2);
  if (over <= 2) return;
  e.style.setProperty('--over', `${-over}px`);
  e.style.setProperty('--time', `${Math.max(5, over / 24 + 3.5).toFixed(1)}s`);
}
function runText(e, text) {
  let s = e.firstElementChild;
  if (!s) {
    s = node('span', { className: 'runner' });
    e.replaceChildren(s);
    fits.observe(e);
    fits.observe(s);
  }
  if (s.textContent === text) return;
  s.textContent = text;
  s.style.animation = 'none'; // from the beginning again
  void s.offsetWidth;
  s.style.animation = '';
  fit(e);
}

function where() {
  const s = discord.s;
  if (discord.error) return discord.error;
  if (!s) return 'กำลังเชื่อมต่อกับบอท';
  if (!s.yourChannel) return s.botChannel ? `บอทอยู่ในห้อง ${s.botChannel} เข้าห้องนั้นเพื่อคุมเพลง` : `เข้าห้องเสียงใน ${s.server} ก่อน แล้วเลือกเพลง`;
  if (!s.together) return `บอทกำลังเล่นในห้อง ${s.botChannel}`;
  return `${s.botChannel ?? s.yourChannel} ใน ${s.server}`;
}

function setRange(el, value, max) {
  el.value = value;
  el.style.setProperty('--at', `${max ? (value / max) * 100 : 0}%`);
}

function draw() {
  const c = out.current;
  const can = out === here || (!!discord.s?.together && !!c);
  const playing = !!c && !out.paused;
  document.title = playing ? `${c.title} – AnyaWave` : 'AnyaWave';
  for (const e of all('[data-title]')) {
    const text = c?.title ?? 'ยังไม่ได้เลือกเพลง';
    if (e.textContent === text) continue;
    runText(e, text);
    if (e.tagName === 'H1' && !still.matches) e.animate([{ opacity: 0, translate: `${direction * 40}px 0`, filter: 'blur(6px)' }, {}], { duration: 420, easing: 'cubic-bezier(.2,.9,.25,1)' });
  }
  for (const e of all('[data-artist]')) runText(e, out === discord && !discord.s?.together ? where() : c?.author ?? '');
  for (const e of all('[data-cover]')) fillCover(e, artOf(c));
  const act = (name, fn) => { for (const b of all(`[data-act="${name}"]`)) fn(b); };
  act('play', (b) => {
    const was = b.dataset.on;
    b.dataset.on = String(playing);
    use(b, playing ? 'pause' : 'play');
    if (was && was !== b.dataset.on && !still.matches) b.querySelector('svg').animate([{ scale: 0.3, rotate: playing ? '-60deg' : '60deg', opacity: 0 }, { scale: 1.12, opacity: 1, offset: 0.6 }, { scale: 1, rotate: '0deg' }], { duration: 340, easing: 'ease-out' });
    b.ariaLabel = playing ? 'หยุดชั่วคราว' : 'เล่น';
    b.classList.toggle('busy', !!out.loading);
    b.disabled = !c || !can;
  });
  act('next', (b) => { b.disabled = !can || !(out.queue.length || (out === discord && c)); });
  act('prev', (b) => { b.disabled = !c || !can; });
  act('shuffle', (b) => { b.disabled = !can || out.queue.length < 2; });
  act('loop', (b) => {
    b.disabled = !can;
    b.classList.toggle('on', out.loop !== 'off');
    b.querySelector('i').hidden = out.loop !== 'track';
    b.ariaLabel = `เล่นซ้ำ: ${{ off: 'ปิด', queue: 'ทั้งคิว', track: 'เพลงเดียว' }[out.loop]}`;
  });
  act('album', (b) => { b.disabled = !c || c.live; });
  act('more', (b) => { b.disabled = !c; });
  act('mute', (b) => {
    use(b, out.muted ? 'mute' : 'volume');
    b.ariaLabel = out.muted ? 'เปิดเสียง' : 'ปิดเสียง';
    b.disabled = !can;
  });
  act('device', (b) => {
    use(b, out === here ? 'here' : 'room');
    b.lastElementChild.textContent = out === here ? 'ฟังที่นี่' : discord.s?.botChannel ?? discord.s?.yourChannel ?? 'Discord';
    b.ariaLabel = `เล่นที่: ${b.lastElementChild.textContent}`;
  });
  for (const r of all('[data-range="seek"]')) r.disabled = !c || c.live || !out.length || !can;
  drawVolume();
  for (const r of all('[data-range="volume"]')) r.disabled = !can;
  const n = out.queue.length + (out === discord ? discord.s?.more ?? 0 : 0);
  $('queue-count').textContent = n;
  $('queue-count').hidden = !n;
  $('expand').disabled = !c;
  $('full').classList.toggle('paused', !playing && !out.loading);
  island.draw();
  if (!c) openFull(false);
  tick();
  if (route.name === 'queue' && shown !== queueKey()) show();
  else mark();
  mediaKeys(c);
  tuner.draw();
}

function drawVolume() {
  const v = out.muted ? 0 : out.volume;
  for (const r of all('[data-range="volume"]')) setRange(r, v, 100);
  for (const o of all('[data-volume]')) o.textContent = v;
}

function tick() {
  const c = out.current;
  const { length } = out;
  if (!dragging) {
    const at = Math.min(out.position, length || Infinity);
    for (const r of all('[data-range="seek"]')) {
      setRange(r, length ? (at / length) * 1000 : 0, 1000);
      r.setAttribute('aria-valuetext', `${clock(at)} จาก ${clock(length)}`);
    }
    for (const e of all('[data-now]')) e.textContent = clock(at);
    $('bar').style.setProperty('--at', `${length ? (at / length) * 100 : 0}%`);
  }
  for (const e of all('[data-total]')) e.textContent = c?.live ? 'สด' : clock(length);
}
setInterval(() => { if (!out.paused) tick(); }, 250);

const nudge = (b, x) => { if (!still.matches) b.querySelector('svg').animate([{}, { translate: `${x}px 0`, offset: 0.35 }, {}], { duration: 360, easing: 'ease-out' }); };
const actions = {
  play: () => out.toggle(),
  next: (b) => { direction = 1; nudge(b, 7); return out.next(); },
  prev: (b) => { direction = -1; nudge(b, -7); return out.previous(); },
  shuffle: () => out.shuffle(),
  loop: () => out.setLoop({ off: 'queue', queue: 'track', track: 'off' }[out.loop]),
  mute: () => out.mute(),
  album: () => openAlbumOf(out.current),
  more: (b) => songMenu(out.current, b, false),
  device: (b) => deviceMenu(b),
  tune: () => tuner.toggle(!tuner.open),
};
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (b && !b.disabled) void attempt(() => actions[b.dataset.act](b));
});
for (const r of all('[data-range="seek"]')) {
  r.oninput = () => {
    dragging = true;
    setRange(r, r.value, 1000);
    for (const e of all('[data-now]')) e.textContent = clock((r.value / 1000) * out.length);
  };
  r.onchange = () => { dragging = false; void attempt(() => out.seek((r.value / 1000) * out.length)); };
}
for (const r of all('[data-range="volume"]')) {
  r.oninput = () => void attempt(() => out.setVolume(Number(r.value)));
  r.parentElement.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!r.disabled) void attempt(() => out.setVolume(Math.max(0, Math.min(100, Math.round(out.volume / 5) * 5 - Math.sign(e.deltaY) * 5))));
  }, { passive: false });
}

const spring = CSS.supports('transition-timing-function', 'linear(0, 1)') ? getComputedStyle(document.documentElement).getPropertyValue('--glide').trim() : 'cubic-bezier(.25, 1.1, .4, 1)';
let closing = null;
/** the way from the small cover `el` to the big one, as a transform of the big one */
function shrunk(el) {
  const a = el.getBoundingClientRect();
  const b = $('stage').getBoundingClientRect();
  return { translate: `${a.left + a.width / 2 - b.left - b.width / 2}px ${a.top + a.height / 2 - b.top - b.height / 2}px`, scale: a.width / b.width };
}
function openFull(on, from = $('expand').querySelector('.cover')) {
  const full = $('full');
  if (on ? !full.hidden && !closing : full.hidden || closing) return;
  if (scene) scene.open = on;
  if (on) {
    closing?.cancel();
    closing = null;
    island.note = null;
    full.classList.remove('leaving');
    full.hidden = false;
    full.style.translate = '';
    document.body.classList.add('opened');
    if (!still.matches && from.offsetWidth) $('stage').animate([shrunk(from), { translate: '0 0', scale: 1 }], { duration: 640, easing: spring });
    $('collapse').focus({ preventScroll: true });
  } else {
    document.body.classList.remove('opened');
    const end = () => {
      closing = null;
      full.hidden = true;
      full.classList.remove('leaving');
      full.style.translate = '';
      island.draw();
    };
    if (still.matches || !out.current) end();
    else {
      full.classList.add('leaving');
      closing = $('stage').animate([{}, shrunk($('expand').querySelector('.cover'))], { duration: 360, easing: 'cubic-bezier(.4, 0, .15, 1)', fill: 'forwards' });
      closing.finished.then(() => { closing?.cancel(); end(); }, () => {});
    }
    $('expand').focus({ preventScroll: true });
  }
  island.draw();
}
$('expand').onclick = () => openFull(true);
$('collapse').onclick = () => openFull(false);
$('to-queue').onclick = () => { openFull(false); location.hash = '#/queue'; };

let pull = null;
$('full').addEventListener('touchstart', (e) => { pull = e.target.closest('input, button') ? null : { x: e.touches[0].clientX, y: e.touches[0].clientY, t: e.timeStamp, dx: 0, dy: 0 }; }, { passive: true });
$('full').addEventListener('touchmove', (e) => {
  if (!pull) return;
  pull.dx = e.touches[0].clientX - pull.x;
  pull.dy = e.touches[0].clientY - pull.y;
  pull.way ??= Math.hypot(pull.dx, pull.dy) < 8 ? undefined : Math.abs(pull.dx) > Math.abs(pull.dy) ? 'x' : 'y';
  $('full').classList.add('lift');
  if (pull.way === 'y') $('full').style.translate = `0 ${Math.max(0, pull.dy)}px`;
  if (pull.way === 'x') $('stage').style.translate = `${pull.dx * 0.55}px 0`;
}, { passive: true });
$('full').addEventListener('touchend', (e) => {
  if (!pull) return;
  const { way, dx, dy, t } = pull;
  const fast = 1000 / Math.max(1, e.timeStamp - t);
  pull = null;
  $('full').classList.remove('lift');
  if (way === 'y' && (dy > 130 || dy * fast > 500)) return openFull(false);
  $('full').style.translate = '';
  if (way !== 'x') return;
  $('stage').animate([{ translate: `${dx * 0.55}px 0` }, { translate: '0 0' }], { duration: 560, easing: spring });
  $('stage').style.translate = '';
  const b = document.querySelector(`#full [data-act="${dx < 0 ? 'next' : 'prev'}"]`);
  if ((Math.abs(dx) > 90 || Math.abs(dx) * fast > 450) && !b.disabled) b.click(); // a swipe over the cover changes the song
});
// with a mouse the cover leans towards the pointer
$('stage').addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse' || still.matches) return;
  const r = $('stage').getBoundingClientRect();
  $('stage').style.setProperty('--ry', `${((e.clientX - r.left) / r.width - 0.5) * 14}deg`);
  $('stage').style.setProperty('--rx', `${(0.5 - (e.clientY - r.top) / r.height) * 14}deg`);
});
$('stage').addEventListener('pointerleave', () => { $('stage').style.setProperty('--ry', '0deg'); $('stage').style.setProperty('--rx', '0deg'); });

addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('menu').hidden) closeMenu();
    else if (tuner.open) tuner.toggle(false);
    else if (island.open) island.set(false);
    else if (!$('full').hidden) openFull(false);
    else e.target.blur?.();
    return;
  }
  if (e.target.matches('input:not([type=range]), select') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); openFull(false); if (getComputedStyle($('search')).display === 'none') location.hash = '#/search'; $('q').focus(); $('q').select(); }
  else if (e.key === ' ' && !e.target.closest('button, a')) { e.preventDefault(); if (out.current) void attempt(() => out.toggle()); }
  else if (e.key === 'm') void attempt(() => out.mute());
});

function mediaKeys(c) {
  const ms = navigator.mediaSession;
  if (!ms || out !== here) return;
  if (ms.metadata?.title !== c?.title || !c) ms.metadata = c ? new MediaMetadata({ title: c.title, artist: c.author, album: 'AnyaWave', artwork: c.art ? [{ src: new URL(artOf(c), location.origin).href, sizes: '512x512' }] : [] }) : null;
  ms.playbackState = !c ? 'none' : here.paused ? 'paused' : 'playing';
  try {
    if (here.length && !c?.live) ms.setPositionState({ duration: here.length, position: Math.min(here.position, here.length), playbackRate: 1 });
  } catch { /* numbers that do not fit yet */ }
}
for (const [name, fn] of [['play', () => here.toggle()], ['pause', () => here.toggle()], ['nexttrack', () => here.next()], ['previoustrack', () => here.previous()], ['seekto', (d) => here.seek(d.seekTime)]]) {
  try { navigator.mediaSession?.setActionHandler(name, fn); } catch { /* unknown to this browser */ }
}

// ------------------------------------------------------------------ where to play
function setOutput(name) {
  out = name === 'discord' ? discord : here;
  store.set('output', name);
  if (out === discord) { here.hold(); discord.open(); } else { discord.close(); ear.stop(); }
  draw();
  if (route.name === 'queue') show();
}

// ------------------------------------------------------------------ start
async function boot() {
  const token = /^#login=([\w-]+)$/.exec(location.hash)?.[1];
  let problem = '';
  if (token) {
    history.replaceState(null, '', '/');
    try { await api('login', { token }); } catch (e) { problem = e.message; }
  }
  try { me = await api('me'); } catch (e) { problem = e.message; }
  if (problem && me.canListen) toast(problem, 'alert');
  $('gate').hidden = me.canListen;
  document.body.classList.toggle('gated', !me.canListen);
  if (scene) scene.open = !me.canListen;
  if (problem) $('gate-text').textContent = problem;
  for (const b of all('[data-act="device"]')) b.hidden = !me.signedIn;
  const chosen = store.get('source', me.source);
  $('source').replaceChildren(...me.sources.map((s) => new Option(s.name, s.id, false, s.id === chosen)));
  if (!me.canListen) return;
  drawSaved();
  setOutput(me.signedIn ? store.get('output', 'here') : 'here');
  go();
}
await boot();
