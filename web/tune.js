/** The panel "ปรับเสียง": a ten-band equalizer to draw with a finger, effects and crossfade. */
import { BANDS, PLAIN } from '/audio.js';

const MAX = 12; // dB
const EQS = [
  ['ปกติ', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  ['เบสหนัก', [6, 5, 4, 2, 0, 0, 0, 0, 0, 0]],
  ['เบสสุดพลัง', [10, 9, 6, 3, 0, -1, -1, 0, 1, 1]],
  ['เสียงร้องชัด', [-2, -2, -1, -1, 1, 3, 4, 3, 1, 0]],
  ['ใสกิ๊ง', [-1, -1, 0, 0, 0, 1, 2, 3, 4, 5]],
  ['อุ่นนุ่ม', [3, 3, 3, 2, 1, 0, -1, -2, -2, -3]],
  ['ร็อก', [5, 4, 3, 1, -1, -1, 1, 3, 4, 4]],
  ['EDM', [6, 6, 3, 0, -2, 1, 1, 2, 4, 5]],
  ['ฟังเบา ๆ', [6, 4, 1, 0, -1, -1, 0, 2, 5, 6]],
];
const { eq: _eq, ...NONE } = PLAIN;
const STYLES = [
  ['ไม่ใส่', NONE],
  ['Nightcore', { ...NONE, speed: 1.2 }],
  ['Slowed + Reverb', { ...NONE, speed: 0.85, reverb: 0.35 }],
  ['8D', { ...NONE, spin: 0.5, reverb: 0.15 }],
  ['คอนเสิร์ต', { ...NONE, reverb: 0.5, echo: 0.1 }],
  ['คาราโอเกะ', { ...NONE, karaoke: true }],
];
const $ = (id) => document.getElementById(id);
const near = (a, b) => Math.abs(a - b) < 0.011;
const sameEq = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 0.06);
const sameStyle = (a, b) => Object.keys(NONE).every((k) => (k === 'follow' ? a.speed === 1 || a.follow === b.follow : typeof b[k] === 'number' ? near(a[k], b[k]) : a[k] === b[k]));

export class Tuner {
  /**
   * host.state() -> { sound, crossfade, where, can, other, delay (or null), warn }
   * host.sound(s) / host.crossfade(seconds) / host.delay(ms)
   */
  constructor(host, store) {
    this.host = host;
    this.store = store;
    this.mine = store.get('eqs', []);
    this.held = null; // the band under the finger
    this.focus = -1;
    this.canvas = $('eq');
    this.build();
  }

  get open() { return !$('tune').hidden; }

  build() {
    const c = this.canvas;
    const bandAt = (e) => {
      const r = c.getBoundingClientRect();
      const i = Math.round(((e.clientX - r.left) / r.width * this.w - this.x(0)) / (this.x(1) - this.x(0)));
      return Math.max(0, Math.min(BANDS.length - 1, i));
    };
    const drag = (e) => {
      const r = c.getBoundingClientRect();
      let g = ((this.h / 2 - 9) - (e.clientY - r.top)) / ((this.h / 2 - 9) - 16) * MAX;
      g = Math.max(-MAX, Math.min(MAX, Math.round(g * 2) / 2));
      this.band(this.held, Math.abs(g) < 0.8 ? 0 : g);
    };
    c.addEventListener('pointerdown', (e) => {
      if (!this.host.state().can) return;
      c.setPointerCapture(e.pointerId);
      this.held = bandAt(e);
      drag(e);
    });
    c.addEventListener('pointermove', (e) => { if (this.held !== null) drag(e); });
    for (const t of ['pointerup', 'pointercancel']) c.addEventListener(t, () => { this.held = null; });
    c.addEventListener('dblclick', (e) => this.band(bandAt(e), 0));
    // the same bands for the keyboard and for screen readers
    $('eq-keys').replaceChildren(...BANDS.map((f, i) => {
      const r = Object.assign(document.createElement('input'), { type: 'range', min: -MAX, max: MAX, step: 0.5, ariaLabel: `${f >= 1000 ? `${f / 1000} กิโลเฮิรตซ์` : `${f} เฮิรตซ์`}` });
      r.oninput = () => this.band(i, Number(r.value));
      r.onfocus = () => { this.focus = r.matches(':focus-visible') ? i : -1; };
      r.onblur = () => { this.focus = -1; };
      return r;
    }));

    const change = (part) => this.host.sound({ ...this.host.state().sound, ...part });
    const slide = (id, fn) => { $(id).oninput = () => fn(Number($(id).value)); };
    slide('t-speed', (v) => change({ speed: (Math.abs(v - 100) < 3 ? 100 : v) / 100 }));
    slide('t-reverb', (v) => change({ reverb: v / 100 }));
    slide('t-echo', (v) => change({ echo: v / 100 }));
    slide('t-spin', (v) => change({ spin: v / 100 }));
    slide('t-cross', (v) => this.host.crossfade(v));
    slide('t-delay', (v) => { this.host.delay(v); this.draw(); });
    $('t-follow').onclick = () => change({ follow: !this.host.state().sound.follow });
    $('t-karaoke').onclick = () => change({ karaoke: !this.host.state().sound.karaoke });
    $('t-reset').onclick = () => { this.host.sound(structuredClone(PLAIN)); this.host.crossfade(0); };
    $('t-save').onsubmit = (e) => {
      e.preventDefault();
      const name = $('t-name').value.trim().slice(0, 24);
      if (!name) return $('t-name').focus();
      this.mine = [...this.mine.filter((m) => m.name !== name), { name, eq: this.host.state().sound.eq }].slice(-12);
      this.store.set('eqs', this.mine);
      $('t-name').value = '';
      $('t-name').blur();
      this.draw();
    };
    $('t-forget').onclick = () => {
      const { eq } = this.host.state().sound;
      this.mine = this.mine.filter((m) => !sameEq(m.eq, eq));
      this.store.set('eqs', this.mine);
      this.draw();
    };
    $('tune-close').onclick = () => this.toggle(false);
    new ResizeObserver(() => this.size()).observe(c);
    this.chips();
  }

  chips() {
    const chip = (text, run) => Object.assign(document.createElement('button'), { type: 'button', textContent: text, onclick: run });
    const { sound } = this.host.state();
    $('t-eqs').replaceChildren(...[...EQS, ...this.mine.map((m) => [m.name, m.eq])].map(([name, eq]) => {
      const b = chip(name, () => this.host.sound({ ...this.host.state().sound, eq: [...eq] }));
      b.setAttribute('aria-pressed', String(sameEq(sound.eq, eq)));
      return b;
    }));
    $('t-styles').replaceChildren(...STYLES.map(([name, style]) => {
      const b = chip(name, () => this.host.sound({ ...style, eq: this.host.state().sound.eq }));
      b.setAttribute('aria-pressed', String(sameStyle(sound, style)));
      return b;
    }));
    this.drawn = this.key();
  }
  key() { return JSON.stringify([this.host.state().sound, this.mine]); }

  toggle(on) {
    if (on === this.open) return;
    const p = $('tune');
    this.from = on ? document.activeElement : this.from;
    p.hidden = $('tune-shade').hidden = !on;
    if (on) { this.size(); this.draw(); p.scrollTop = 0; p.focus({ preventScroll: true }); } else this.from?.focus?.({ preventScroll: true });
  }

  band(i, gain) {
    const { sound, can } = this.host.state();
    if (!can || sound.eq[i] === gain) return;
    this.host.sound({ ...sound, eq: sound.eq.map((g, k) => (k === i ? gain : g)) });
  }

  /** puts every control where the settings are */
  draw() {
    if (!this.open) return;
    const s = this.host.state();
    const set = (id, v, text) => {
      const r = $(id);
      r.value = v;
      r.style.setProperty('--at', `${((r.value - r.min) / (r.max - r.min)) * 100}%`);
      $(`${id}-v`).textContent = text;
    };
    const percent = (v) => (v ? `${Math.round(v * 100)}%` : 'ปิด');
    $('t-where').textContent = s.where;
    set('t-speed', Math.round(s.sound.speed * 100), `${s.sound.speed.toFixed(2).replace(/0$/, '')}x`);
    set('t-reverb', Math.round(s.sound.reverb * 100), percent(s.sound.reverb));
    set('t-echo', Math.round(s.sound.echo * 100), percent(s.sound.echo));
    set('t-spin', Math.round(s.sound.spin * 100), percent(s.sound.spin));
    set('t-cross', s.crossfade, s.crossfade ? `${s.crossfade} วินาที` : 'ปิด');
    $('t-sync').hidden = s.delay === null;
    if (s.delay !== null) set('t-delay', s.delay, `${s.delay > 0 ? '+' : ''}${s.delay} มิลลิวินาที`);
    $('t-follow').setAttribute('aria-checked', String(s.sound.follow));
    $('t-karaoke').setAttribute('aria-checked', String(s.sound.karaoke));
    $('t-note').textContent = !s.can ? s.where : s.other?.length ? `มีฟิลเตอร์จากคำสั่ง /filters อยู่ (${s.other.join(', ')}) ถ้าปรับจากหน้านี้จะแทนที่ของเดิม` : s.warn ?? '';
    $('t-body').inert = !s.can;
    [...$('eq-keys').children].forEach((r, i) => { r.value = s.sound.eq[i]; r.setAttribute('aria-valuetext', `${s.sound.eq[i]} เดซิเบล`); });
    const known = [...EQS.map((x) => x[1])].some((eq) => sameEq(s.sound.eq, eq));
    const saved = this.mine.some((m) => sameEq(m.eq, s.sound.eq));
    $('t-save').hidden = known || saved;
    $('t-forget').hidden = !saved;
    if (this.drawn !== this.key()) this.chips();
  }

  // ---------------------------------------------------------------- the curve
  size() {
    const c = this.canvas;
    this.w = c.clientWidth;
    this.h = c.clientHeight;
    const d = Math.min(devicePixelRatio || 1, 2);
    c.width = Math.round(this.w * d);
    c.height = Math.round(this.h * d);
    this.g = c.getContext('2d');
    this.g.setTransform(d, 0, 0, d, 0, 0);
  }
  x(i) { return 20 + (i * (this.w - 40)) / (BANDS.length - 1); }
  y(db) { const mid = this.h / 2 - 9; return mid - (db / MAX) * (mid - 16); }

  /** once per frame while the panel is open: the music behind, the curve over it */
  paint(heard, notes) {
    const { g, w, h } = this;
    if (!this.open || !g || !w) return;
    const { sound, can } = this.host.state();
    g.clearRect(0, 0, w, h);
    const floor = h - 20;
    const at = (f) => this.x(Math.log2(f / BANDS[0]) * ((BANDS.length - 1) / Math.log2(BANDS.at(-1) / BANDS[0])));
    g.strokeStyle = 'rgb(255 190 190 / .13)';
    g.lineWidth = 1;
    for (const db of [-MAX, 0, MAX]) { g.beginPath(); g.moveTo(12, this.y(db)); g.lineTo(w - 12, this.y(db)); g.stroke(); }

    if (heard) {
      const n = notes.length;
      const points = Array.from(notes, (v, i) => [at(45 * 200 ** ((i + 0.5) / n)), floor - v ** 1.5 * (floor - 14)]);
      const fill = g.createLinearGradient(0, 14, 0, floor);
      fill.addColorStop(0, 'rgb(255 90 100 / .62)');
      fill.addColorStop(1, 'rgb(236 28 56 / .10)');
      g.beginPath();
      g.moveTo(points[0][0], floor);
      points.forEach(([x, y], i) => {
        const [px, py] = points[i - 1] ?? [x, floor];
        g.bezierCurveTo((px + x) / 2, py, (px + x) / 2, y, x, y);
      });
      g.lineTo(points.at(-1)[0], floor);
      g.closePath();
      g.fillStyle = fill;
      g.fill();
    }

    // what the ten filters do together (the formula of a peaking filter)
    g.beginPath();
    for (let px = 12; px <= w - 12; px += 3) {
      const f = BANDS[0] * 2 ** (((px - this.x(0)) / (this.x(9) - this.x(0))) * Math.log2(BANDS.at(-1) / BANDS[0]));
      let db = 0;
      sound.eq.forEach((gain, i) => {
        if (!gain) return;
        const A = 10 ** (gain / 40);
        const r = f / BANDS[i] - BANDS[i] / f;
        const q = 1 / 1.41;
        db += 10 * Math.log10((r * r + (q * A) ** 2) / (r * r + (q / A) ** 2));
      });
      const y = this.y(Math.max(-MAX * 1.15, Math.min(MAX * 1.15, db)));
      if (px === 12) g.moveTo(px, y); else g.lineTo(px, y);
    }
    g.strokeStyle = can ? '#fff7f6' : 'rgb(255 247 246 / .4)';
    g.lineWidth = 2.5;
    g.lineJoin = 'round';
    g.stroke();

    g.textAlign = 'center';
    g.font = '500 11.5px Anuphan, sans-serif';
    sound.eq.forEach((gain, i) => {
      const x = this.x(i);
      const y = this.y(gain);
      const on = this.held === i || this.focus === i;
      g.fillStyle = 'rgb(230 180 180)';
      g.fillText(BANDS[i] >= 1000 ? `${BANDS[i] / 1000}k` : BANDS[i], x, h - 4);
      g.strokeStyle = 'rgb(255 107 116 / .55)';
      g.lineWidth = 2;
      g.beginPath(); g.moveTo(x, this.y(0)); g.lineTo(x, y); g.stroke();
      // the slanted handle of the other sliders
      const [a, b, lean] = on ? [8, 13, 3.2] : [5.5, 9.5, 2.4];
      g.beginPath();
      g.moveTo(x - a + lean, y - b); g.lineTo(x + a + lean, y - b); g.lineTo(x + a - lean, y + b); g.lineTo(x - a - lean, y + b);
      g.closePath();
      g.fillStyle = on ? '#ec1c38' : '#fff';
      g.fill();
      if (on) {
        g.fillStyle = '#fff';
        g.font = '600 13px Anuphan, sans-serif';
        g.fillText(`${gain > 0 ? '+' : ''}${gain} dB`, Math.max(26, Math.min(w - 26, x)), y - 20 < 12 ? y + 30 : y - 20);
        g.font = '500 11.5px Anuphan, sans-serif';
      }
    });
  }
}
