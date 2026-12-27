import { Player } from '/audio.js';
import { BRAND, Scene, colorsOf, plainMoon, square } from '/scene.js';

const $ = (id) => document.getElementById(id);
const store = {
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(`aw:${k}`)) ?? fallback; } catch { return fallback; } },
  set(k, v) { try { localStorage.setItem(`aw:${k}`, JSON.stringify(v)); } catch { /* private window */ } },
};
const wide = matchMedia('(min-width: 900px)');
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
    this.p.el.volume = store.get('volume', 100) / 100;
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
  get volume() { return Math.round(this.p.el.volume * 100); }

  start(track) {
    this.current = track;
    this.loading = true;
    this.dead = false;
    this.warmed = null;
    this.p.load(track.id, track);
    this.changed();
  }

  async play(tracks, now) {
    if (now || !this.current) {
      if (this.current) this.history.push(this.current);
      this.queue.unshift(...tracks.slice(1));
      this.start(tracks[0]);
      return 0;
    }
    this.queue.push(...tracks);
    this.changed();
    return this.queue.length - tracks.length + 1;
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
  async setVolume(v) { this.p.el.volume = v / 100; store.set('volume', v); }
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
  get volume() { return Math.min(100, this.s?.volume ?? 100); }
  get length() { return (this.current?.length ?? 0) / 1000; }
  get position() { return Math.min(this.at + (this.paused ? 0 : (performance.now() - this.since) / 1000), this.length || Infinity); }

  async play(tracks, now) {
    this.loading = true;
    this.changed();
    try { return (await api('discord/play', { ids: tracks.map((t) => t.id), now })).position; } finally { this.loading = false; this.changed(); }
  }

  act(type, more) { return api('discord/action', { type, ...more }); }
  toggle() { return this.act(this.paused ? 'resume' : 'pause'); }
  next() { return this.act('skip'); }
  previous() { return this.act('previous'); }
  seek(s) { this.at = s; this.since = performance.now(); return this.act('seek', { value: Math.round(s * 1000) }); }
  setVolume(value) { return this.act('volume', { value }); }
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
let view = null; // null | 'results' | 'queue'
let results = { title: null, tracks: [], note: '' };
let shown = null; // the song whose cover hangs over the sea
let dragging = false;

const scene = (() => {
  try {
    const s = new Scene($('sea'), (row) => out === here && here.p.spectrum(row));
    if (!s.gl) $('sea').classList.add('off');
    return s;
  } catch (e) {
    console.error(e);
    $('sea').classList.add('off');
    return null;
  }
})();

// ------------------------------------------------------------------ the scene follows the page
function place() {
  if (!scene) return;
  const w = innerWidth;
  const h = innerHeight;
  const dock = $('dock').getBoundingClientRect();
  const panel = $('panel').getBoundingClientRect();
  if (wide.matches) {
    const left = panel.right + 24;
    const horizon = Math.min(0.66, (dock.top - 26) / h);
    const r = Math.min((w - left) * 0.27, (horizon * h - 70) * 0.46);
    scene.layout({ x: (left + w) / 2 / w, horizon, moonY: horizon - (r * 1.12) / h, moonR: r });
    return;
  }
  const top = ($('search').hidden ? $('gate') : $('search')).getBoundingClientRect().bottom + 18;
  const bottom = $('dock').hidden ? h * 0.72 : view ? h * 0.6 : dock.top - 22;
  const r = Math.max(24, Math.min(w * 0.36, (bottom - top) * 0.47));
  const horizon = Math.min(0.8, (view ? h * 0.6 : Math.min(bottom, top + r * 2.6)) / h);
  scene.layout({ x: 0.5, horizon, moonY: horizon - (r * 1.12) / h, moonR: r });
}

const cssColor = (c) => c.map((x) => Math.round(x * 255)).join(' ');
function paint(picture, colors) {
  scene?.show(picture, colors);
  document.documentElement.style.setProperty('--deep', cssColor(colors.deep));
  document.documentElement.style.setProperty('--glow', cssColor(colors.glow));
  document.querySelector('meta[name=theme-color]').content = `rgb(${cssColor(colors.high)})`;
}

async function hang(track) {
  if ((track?.id ?? null) === shown) return;
  shown = track?.id ?? null;
  if (track?.art) {
    const img = new Image();
    img.src = `/api/art/${track.id}`;
    try {
      await img.decode();
      if (shown !== track.id) return;
      const c = square(img);
      return paint(c, colorsOf(c));
    } catch { /* no usable cover */ }
    if (shown !== track.id) return;
  }
  paint(plainMoon(), BRAND);
}

// ------------------------------------------------------------------ drawing
const use = (el, icon) => el.querySelector('use').setAttribute('href', `#i-${icon}`);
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
  e.append(...kids);
  return e;
};

function draw() {
  const c = out.current;
  const can = out === here || (discord.s?.together && !!c);
  $('title').textContent = c?.title ?? (out === discord ? 'เลือกเพลงให้ห้องนี้' : 'เลือกเพลงแรกของคุณ');
  $('artist').textContent = c?.author ?? '';
  document.title = c && !out.paused ? `${c.title} – AnyaWave` : 'AnyaWave';

  let where = '';
  if (out === discord) {
    const s = discord.s;
    if (discord.error) where = discord.error;
    else if (!s) where = 'กำลังเชื่อมต่อกับบอท';
    else if (!s.yourChannel) where = s.botChannel ? `บอทอยู่ในห้อง ${s.botChannel} เข้าห้องนั้นเพื่อคุมเพลง` : `เข้าห้องเสียงใน ${s.server} ก่อน แล้วเลือกเพลง`;
    else if (!s.together) where = `บอทกำลังเล่นในห้อง ${s.botChannel}`;
    else where = `${c ? 'กำลังเล่นในห้อง' : 'พร้อมเล่นในห้อง'} ${s.botChannel ?? s.yourChannel} ของ ${s.server}`;
  }
  $('where').textContent = where;

  const playing = !!c && !out.paused;
  use($('play'), playing ? 'pause' : 'play');
  $('play').ariaLabel = playing ? 'หยุดชั่วคราว' : 'เล่น';
  $('play').classList.toggle('busy', !!out.loading);
  $('play').disabled = !c || !can;
  $('next').disabled = !can || !(out.queue.length || (out === discord && c));
  $('prev').disabled = !c || !can;
  $('shuffle').disabled = !can || out.queue.length < 2;
  $('loop').disabled = !can || (out === discord && !c);
  $('loop').classList.toggle('on', out.loop !== 'off');
  $('loop').querySelector('i').hidden = out.loop !== 'track';
  $('loop').ariaLabel = `เล่นซ้ำ: ${{ off: 'ปิด', queue: 'ทั้งคิว', track: 'เพลงเดียว' }[out.loop]}`;
  $('seek').disabled = !c || c.live || !out.length || !can;
  $('volume-box').hidden = out === here ? !volumeWorks : !can;
  if (document.activeElement !== $('volume') || out === here) setRange($('volume'), out.volume, 100);
  $('queue-count').textContent = out.queue.length + (discord.s?.more && out === discord ? discord.s.more : 0);
  $('dock').parentElement.classList.toggle('has-queue', out.queue.length > 0);
  $('dock').parentElement.classList.toggle('listing', !!view);
  tick();
  if (view === 'queue') list();
  else markPlaying();
  void hang(c);
  mediaKeys(c);
  place();
}

function setRange(el, value, max) {
  el.value = value;
  el.style.setProperty('--at', `${max ? (value / max) * 100 : 0}%`);
}

function tick() {
  const c = out.current;
  const { length } = out;
  if (!dragging) {
    setRange($('seek'), length ? (out.position / length) * 1000 : 0, 1000);
    $('now').textContent = clock(out.position);
    $('seek').setAttribute('aria-valuetext', `${clock(out.position)} จาก ${clock(length)}`);
  }
  $('total').textContent = c?.live ? 'สด' : clock(length);
}
setInterval(() => { if (!out.paused) tick(); }, 250);

let drawn = '';
function list() {
  $('sheet').hidden = !view;
  if (!view) { drawn = ''; return; }
  const queue = view === 'queue';
  const tracks = queue ? out.queue : results.tracks;
  $('sheet-title').textContent = queue ? 'คิวถัดไป' : results.title ?? (tracks.length ? `พบ ${tracks.length} รายการ` : 'ผลการค้นหา');
  $('note').textContent = queue ? (tracks.length ? '' : 'ยังไม่มีเพลงต่อ ค้นหาแล้วกด + เพื่อต่อคิว') : results.note;
  $('play-all').hidden = $('add-all').hidden = queue || !results.title || !tracks.length;
  const key = view + tracks.map((t) => t.uid ?? t.id).join();
  if (key === drawn) return markPlaying();
  drawn = key;
  $('list').replaceChildren(...tracks.map((t) => {
    const cover = t.art ? node('img', { src: `/api/art/${t.id}`, alt: '', loading: 'lazy', decoding: 'async', width: 48, height: 48 }) : node('span', { className: 'blank' }, icon('play'));
    if (t.art) cover.onerror = () => cover.replaceWith(node('span', { className: 'blank' }, icon('play')));
    const pick = node('button', { className: 'pick' }, cover, node('span', {}, node('b', { textContent: t.title }), node('small', { textContent: t.author })), node('time', { textContent: t.live ? 'สด' : t.length ? clock(t.length / 1000) : '' }));
    const side = node('button', { className: 'icon', ariaLabel: queue ? `เอา ${t.title} ออกจากคิว` : `ต่อคิว ${t.title}` }, icon(queue ? 'close' : 'add'));
    pick.onclick = () => (queue ? attempt(() => out.jump(t)) : choose([t], true));
    side.onclick = async () => {
      if (queue) return attempt(() => out.remove(t));
      if (await choose([t], false)) {
        use(side, 'check');
        setTimeout(() => use(side, 'add'), 1600);
      }
    };
    const li = node('li', {}, pick, side);
    li.dataset.id = t.id;
    return li;
  }));
  $('list').scrollTop = 0;
  markPlaying();
}

function markPlaying() {
  for (const li of $('list').children) li.classList.toggle('on', li.dataset.id === out.current?.id);
}

function open(what) {
  view = what;
  list();
  draw();
}

/** play now, or put behind the queue */
async function choose(tracks, now) {
  // the sound must be started inside the tap, so nothing may be awaited before this
  const job = out.play(tracks, now);
  if (now && !wide.matches) open(null);
  const position = await attempt(() => job);
  if (position === undefined) return false;
  if (!now && position > 0) toast(tracks.length > 1 ? `เพิ่ม ${tracks.length} เพลงเข้าคิวแล้ว` : `ต่อคิวลำดับที่ ${position}`);
  return true;
}

// ------------------------------------------------------------------ search
let searching = 0;
let typing;
async function search() {
  clearTimeout(typing);
  const q = $('q').value.trim();
  const source = $('source').value;
  if (!q) return;
  const turn = ++searching;
  results = { title: null, tracks: [], note: 'กำลังค้นหา' };
  open('results');
  try {
    const r = await api(`search?${new URLSearchParams({ q, source })}`);
    if (turn !== searching) return;
    results = { ...r, note: r.tracks.length ? '' : `ไม่พบ “${q}” ลองสะกดแบบอื่น หรือเปลี่ยนแหล่งเพลง` };
  } catch (e) {
    if (turn !== searching) return;
    results = { title: null, tracks: [], note: e.message };
    if (e.code === 'sign_in' && !me.signedIn) return boot();
  }
  if (view === 'results') { drawn = ''; list(); draw(); }
}
$('search').onsubmit = (e) => {
  e.preventDefault();
  $('q').blur();
  void search();
};
$('q').oninput = () => {
  clearTimeout(typing);
  const q = $('q').value.trim();
  if (q.length >= 3) typing = setTimeout(search, /^https?:/.test(q) ? 200 : 900);
};
$('source').onchange = () => { store.set('source', $('source').value); void search(); };
$('sheet-close').onclick = () => open(null);
$('play-all').onclick = () => choose(results.tracks, true);
$('add-all').onclick = () => choose(results.tracks, false);
$('queue').onclick = () => open(view === 'queue' ? null : 'queue');

// ------------------------------------------------------------------ player controls
// iPhones keep the volume to their buttons: a slider that does nothing is not shown
const volumeWorks = (() => { const a = new Audio(); a.volume = 0.5; return a.volume === 0.5; })();
$('play').onclick = () => attempt(() => out.toggle());
$('next').onclick = () => attempt(() => out.next());
$('prev').onclick = () => attempt(() => out.previous());
$('shuffle').onclick = () => attempt(() => out.shuffle());
$('loop').onclick = () => attempt(() => out.setLoop({ off: 'queue', queue: 'track', track: 'off' }[out.loop]));
$('seek').oninput = () => {
  dragging = true;
  setRange($('seek'), $('seek').value, 1000);
  $('now').textContent = clock(($('seek').value / 1000) * out.length);
};
$('seek').onchange = () => {
  dragging = false;
  void attempt(() => out.seek(($('seek').value / 1000) * out.length));
};
$('volume').oninput = () => {
  setRange($('volume'), $('volume').value, 100);
  if (out === here) void here.setVolume(Number($('volume').value));
};
$('volume').onchange = () => { if (out === discord) void attempt(() => discord.setVolume(Number($('volume').value))); };
addEventListener('keydown', (e) => {
  if (e.target.matches('input:not([type=range]), select') || e.ctrlKey || e.metaKey || e.altKey) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  if (e.key === '/' && !$('search').hidden) { e.preventDefault(); $('q').focus(); $('q').select(); }
  else if (e.key === ' ' && !e.target.closest('button')) { e.preventDefault(); $('play').click(); }
  else if (e.key === 'Escape' && view) open(null);
});

function mediaKeys(c) {
  const ms = navigator.mediaSession;
  if (!ms || out !== here) return;
  ms.metadata = c ? new MediaMetadata({ title: c.title, artist: c.author, album: 'AnyaWave', artwork: c.art ? [{ src: `${location.origin}/api/art/${c.id}`, sizes: '512x512' }] : [] }) : null;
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
  for (const b of $('outputs').children) b.setAttribute('aria-checked', String(b.dataset.out === name));
  if (out === discord) { here.p.pause(); discord.open(); } else discord.close();
  drawn = '';
  if (view) list();
  draw();
}
$('outputs').onclick = (e) => { const b = e.target.closest('button'); if (b) setOutput(b.dataset.out); };
$('outputs').onkeydown = (e) => {
  if (!/^Arrow/.test(e.key)) return;
  e.preventDefault();
  const b = [...$('outputs').children].find((x) => x !== document.activeElement);
  b.focus();
  setOutput(b.dataset.out);
};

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
  $('search').hidden = $('dock').hidden = !me.canListen;
  $('gate').hidden = me.canListen;
  if (problem) $('gate-text').textContent = problem;
  $('outputs').hidden = !me.signedIn;
  const chosen = store.get('source', me.source);
  $('source').replaceChildren(...me.sources.map((s) => new Option(s.name, s.id, false, s.id === chosen)));
  if (!me.canListen) view = null;
  list();
  setOutput(me.signedIn ? store.get('output', 'here') : 'here');
}

addEventListener('resize', place);
addEventListener('hashchange', () => { if (location.hash.startsWith('#login=')) void boot(); });
wide.addEventListener('change', () => draw());
document.fonts?.ready.then(place);
paint(plainMoon(), BRAND);
await boot();
