import { Player } from '/audio.js';
import { Scene } from '/scene.js';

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

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 4500);
}
const attempt = async (job) => {
  try { return await job(); } catch (e) { toast(e.message); return undefined; }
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
    this.p = new Player();
    this.p.volume = store.get('volume', 100) / 100;
    const on = (type, fn) => this.p.addEventListener(type, fn);
    on('playing', () => { this.loading = false; this.failures = 0; changed(); });
    on('waiting', () => { this.loading = true; changed(); });
    on('play', changed);
    on('pause', changed);
    on('blocked', () => { this.loading = false; changed(); });
    on('ended', () => (this.loop === 'track' ? this.start(this.current) : this.next(true)));
    on('timeupdate', () => this.prepare());
    on('fail', (e) => {
      this.loading = false;
      toast(e.detail.message);
      // carry on with the next song, but do not run through a whole broken queue
      if (e.detail.code === 'audio' && this.queue.length && ++this.failures < 3) {
        this.current = null; // not worth going back to
        void this.next(true);
      }
      else { this.p.halt(); this.dead = true; changed(); }
    });
  }

  get paused() { return this.p.paused; }
  get position() { return this.p.time; }
  get length() { return this.current?.length ? this.current.length / 1000 : Number.isFinite(this.p.el.duration) ? this.p.el.duration : 0; }
  get volume() { return Math.round(this.p.volume * 100); }
  get muted() { return this.p.muted || this.volume === 0; }

  start(track) {
    this.current = track;
    this.loading = true;
    this.dead = false;
    this.warmed = null;
    this.p.load(track.id, track);
    this.changed();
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
      this.start(first);
      return 0;
    }
    if (how === 'next') this.queue.unshift(...tracks);
    else this.queue.push(...tracks);
    this.changed();
    return how === 'next' ? 1 : this.queue.length - tracks.length + 1;
  }

  async next(ended = false) {
    if (this.current) {
      this.history.push(this.current);
      if (this.loop === 'queue') this.queue.push(this.current);
    }
    const track = this.queue.shift();
    if (track) return this.start(track);
    if (ended) {
      this.history.pop();
      this.dead = true; // the last song stays on screen and can be played again
    }
    this.changed();
  }

  async previous() {
    if (this.position > 4 || !this.history.length) return this.dead ? this.start(this.current) : this.p.seek(0);
    if (this.current) this.queue.unshift(this.current);
    this.start(this.history.pop());
  }

  async toggle() {
    if (this.dead || (this.current.live && this.p.paused)) this.start(this.current); // radio goes on without us
    else if (this.p.paused) this.p.play();
    else this.p.pause();
  }

  async seek(s) { this.p.seek(s); }
  async setVolume(v) { this.p.muted = false; this.p.volume = v / 100; store.set('volume', v); this.changed(); }
  async mute() {
    if (this.volume === 0) return this.setVolume(60);
    this.p.muted = !this.p.muted;
    this.changed();
  }
  async setLoop(mode) { this.loop = mode; this.changed(); }
  async shuffle() {
    const q = this.queue;
    for (let i = q.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [q[i], q[j]] = [q[j], q[i]]; }
    this.changed();
  }
  async jump(track) { this.history.push(this.current); this.queue.splice(0, this.queue.indexOf(track) + 1); this.start(track); }
  async remove(track) { this.queue = this.queue.filter((t) => t !== track); this.changed(); }

  /** let the bot load the next song a little early, so it starts at once */
  prepare() {
    const next = this.queue[0];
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
  /** what was just asked for counts until the bot reports the same: otherwise the slider jumps back under the finger */
  get volume() {
    const real = Math.min(100, this.s?.volume ?? 100);
    if (this.asked && (performance.now() > this.asked.until || this.asked.value === real)) this.asked = null;
    return this.asked?.value ?? real;
  }
  get muted() { return this.volume === 0; }
  get length() { return (this.current?.length ?? 0) / 1000; }
  get position() { return Math.min(this.at + (this.paused ? 0 : (performance.now() - this.since) / 1000), this.length || Infinity); }

  async play(tracks, how) {
    this.loading = true;
    this.changed();
    try {
      return (await api('discord/play', { ids: tracks.map((t) => t.id), now: how === 'now', next: how === 'next' })).position;
    } finally {
      this.loading = false;
      this.changed();
    }
  }

  act(type, more) { return api('discord/action', { type, ...more }); }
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
let shelves = null;
const albums = new Map(); // id -> { id, title, tracks } once opened
let saved = store.get('saved', []);
let recent = store.get('recent', []);

const scene = (() => {
  try {
    const s = new Scene($('waves'), (row) => out === here && here.p.spectrum(row));
    if (!s.gl) $('waves').classList.add('off');
    return s;
  } catch (e) {
    console.error(e);
    $('waves').classList.add('off');
    return null;
  }
})();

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

function fillCover(box, src) {
  if (box.dataset.src === String(src)) return;
  box.dataset.src = String(src);
  box.replaceChildren(icon('disc'));
  if (!src) return;
  const img = node('img', { src, alt: '', decoding: 'async' });
  img.onerror = () => img.remove();
  box.append(img);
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

/** a list of songs. `album` = numbers instead of covers, and a song goes on with the ones after it */
function rows(tracks, { album = false, queue = false } = {}) {
  return node('ol', { className: album ? 'rows numbered' : 'rows' }, ...tracks.map((t, i) => {
    const pick = node('button', { className: 'pick' },
      album ? node('i', { textContent: i + 1 }) : cover(artOf(t)),
      node('span', {}, node('b', { textContent: t.title }), node('small', { textContent: t.author })),
      node('time', { textContent: t.live ? 'สด' : t.length ? clock(t.length / 1000) : '' }));
    pick.onclick = () => {
      if (queue) return attempt(() => out.jump(t));
      // the queue in Discord belongs to everybody: there one tap adds one song, not the rest of the album
      return start((album && out === here ? tracks.slice(i) : [t]).map((x) => ({ ...x, from: route.id })), 'now', album);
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
  if (position > 0) toast(tracks.length > 1 ? `เพิ่ม ${tracks.length} เพลงเข้าคิวแล้ว` : how === 'next' ? 'จะเล่นเป็นเพลงถัดไป' : `ต่อคิวลำดับที่ ${position}`);
  return true;
}

// ------------------------------------------------------------------ pages
function headOf({ title, art, tracks, id }) {
  const artists = [...new Set(tracks.map((t) => t.author))];
  const info = known.get(id);
  const artist = info?.artist || (artists.length === 1 ? artists[0] : 'ศิลปินหลายคน');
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
      toast(had ? 'เอาออกจากคลังแล้ว' : 'เก็บไว้ในคลังแล้ว');
      show();
      drawSaved();
    };
  }
  const play = node('button', { className: 'play', ariaLabel: 'เล่นทั้งหมด' }, icon('play'));
  if (id) play.dataset.from = id;
  play.onclick = () => (id && out === here && here.current?.from === id ? attempt(() => here.toggle()) : start(tracks.map((t) => ({ ...t, from: id })), 'now', true));
  const mixed = node('button', { className: 'icon', ariaLabel: 'สุ่มเล่นทั้งหมด' }, icon('shuffle'));
  mixed.onclick = () => start(shuffled(tracks).map((t) => ({ ...t, from: id })), 'now', true);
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

const pages = {
  home() {
    const parts = [];
    if (recent.length) {
      parts.push(block('เปิดล่าสุด', node('div', { className: 'quick' }, ...recent.slice(0, 6).map((a) => node('a', { href: `#/album/${a.id}`, onclick: () => { known.set(a.id, a); } }, cover(a.art), node('b', { textContent: a.title }))))));
    }
    if (!shelves) {
      parts.push(note('กำลังโหลดอัลบั้มฮิต'));
      api('home').then((r) => { shelves = r.shelves; }, () => { shelves = []; }).then(() => route.name === 'home' && show());
    } else if (!shelves.length) parts.push(block('เริ่มจากค้นหา', note('พิมพ์ชื่อเพลง ศิลปิน หรืออัลบั้มในช่องค้นหา หรือวางลิงก์จาก Spotify, Apple Music, YouTube และอื่น ๆ')));
    else for (const s of shelves) parts.push(block(s.title, node('div', { className: 'shelf' }, ...s.albums.map(albumCard))));
    return parts;
  },

  search() {
    if (!found.q) return [block('ค้นหา', note('พิมพ์ชื่อเพลง ศิลปิน หรืออัลบั้ม หรือวางลิงก์เพลง อัลบั้ม และเพลย์ลิสต์'))];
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
        .then((e) => { if (route.name === 'album' && route.id === id) show(e instanceof Error ? e.message : ''); });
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
  document.body.dataset.view = route.name;
  for (const a of all('.tabs a')) {
    if (a.dataset.tab === route.name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  $('view').replaceChildren(...(problem ? [note(problem), node('button', { className: 'text', textContent: 'ลองใหม่', onclick: () => show() })] : pages[route.name]()));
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
  for (const li of all('#view .row')) li.classList.toggle('on', li.dataset.id === out.current?.id);
}
function drawSaved() {
  $('saved').replaceChildren(...(saved.length
    ? saved.map((a) => node('a', { href: `#/album/${a.id}`, onclick: () => { known.set(a.id, a); } }, cover(a.art), node('span', {}, node('b', { textContent: a.title }), node('small', { textContent: a.artist }))))
    : [node('p', { textContent: 'อัลบั้มที่กดหัวใจจะอยู่ตรงนี้' })]));
}

function go() {
  if (location.hash.startsWith('#login=')) return void boot();
  const [, name = '', id = null] = location.hash.split('/');
  const to = { name: name in pages && (name !== 'album' || /^[\w-]+$/.test(id ?? '')) ? name : 'home', id };
  openFull(false);
  closeMenu();
  route = to;
  show();
  $('main').scrollTop = 0;
  if (to.name === 'search' && !found.q && matchMedia('(hover: hover)').matches) $('q').focus();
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
  found = { q, songs: null, albums: link ? [] : null, title: null, note: link ? 'กำลังเปิดลิงก์' : 'กำลังค้นหาเพลง', albumNote: '' };
  if (link) filter = 'all';
  const update = () => { if (turn === searching && route.name === 'search') show(); };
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
  toast('กำลังหาอัลบั้มของเพลงนี้');
  const { id } = await api(`album-of?${new URLSearchParams({ track: t.id })}`);
  $('toast').classList.remove('show');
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
  ]);
}

// ------------------------------------------------------------------ the player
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
  for (const e of all('[data-title]')) e.textContent = c?.title ?? 'ยังไม่ได้เลือกเพลง';
  for (const e of all('[data-artist]')) e.textContent = out === discord && !discord.s?.together ? where() : c?.author ?? '';
  for (const e of all('[data-cover]')) fillCover(e, artOf(c));
  const act = (name, fn) => { for (const b of all(`[data-act="${name}"]`)) fn(b); };
  act('play', (b) => {
    use(b, playing ? 'pause' : 'play');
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
  if (!c) openFull(false);
  tick();
  if (route.name === 'queue' && shown !== queueKey()) show();
  else mark();
  mediaKeys(c);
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

const actions = {
  play: () => out.toggle(),
  next: () => out.next(),
  prev: () => out.previous(),
  shuffle: () => out.shuffle(),
  loop: () => out.setLoop({ off: 'queue', queue: 'track', track: 'off' }[out.loop]),
  mute: () => out.mute(),
  album: () => openAlbumOf(out.current),
  more: (b) => songMenu(out.current, b, false),
  device: (b) => deviceMenu(b),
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

function openFull(on) {
  if ($('full').hidden !== on) return;
  $('full').hidden = !on;
  document.body.classList.toggle('opened', on);
  if (scene) scene.open = on;
  (on ? $('collapse') : $('expand')).focus({ preventScroll: true });
}
$('expand').onclick = () => openFull(true);
$('collapse').onclick = () => openFull(false);
$('to-queue').onclick = () => { openFull(false); location.hash = '#/queue'; };
let pullFrom = null;
$('full').addEventListener('touchstart', (e) => { pullFrom = e.target.closest('input, button') ? null : e.touches[0].clientY; }, { passive: true });
$('full').addEventListener('touchend', (e) => { if (pullFrom !== null && e.changedTouches[0].clientY - pullFrom > 90) openFull(false); });

addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('menu').hidden) closeMenu();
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
  if (ms.metadata?.title !== c?.title || !c) ms.metadata = c ? new MediaMetadata({ title: c.title, artist: c.author, album: 'AnyaWave', artwork: c.art ? [{ src: `${location.origin}/api/art/${c.id}`, sizes: '512x512' }] : [] }) : null;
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
  if (out === discord) { here.p.pause(); discord.open(); } else discord.close();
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
  if (problem && me.canListen) toast(problem);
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
