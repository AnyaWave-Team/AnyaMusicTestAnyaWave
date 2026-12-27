/**
 * The scene: the cover of the current song hangs over a sea like a moon, and the sea is the song. Every 1/40 s the
 * spectrum of what is audible right now becomes a new row of water at the viewer's feet and rolls out to the horizon.
 * Plain WebGL2, no library.
 */
const BINS = 64;
const ROWS = 256;
const ROWS_PER_SECOND = 40;

const COMMON = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform vec2 uSize;      // canvas, px
uniform vec2 uEye;       // screen point straight ahead on the horizon, px from the top left
uniform float uFocal;    // px
uniform float uTime;
uniform float uHead;     // newest spectrum row (fractional)
uniform float uLoud;
uniform sampler2D uSpec;
uniform sampler2D uCoverA, uCoverB;
uniform vec3 uMoonA, uMoonB;   // height over the horizon, radius, visibility
uniform vec3 uLow, uMid, uHigh, uDeep, uGlow;
const float CAM = 1.15;
`;

// height of the water at a point (x to the right, z away from the viewer)
const WATER = `
float spec(vec2 p) {
  float half_ = p.y * uSize.x / uFocal * 0.5 + 0.35;
  float u = clamp(abs(p.x) / half_, 0.0, 1.0);
  float age = (p.y - 1.0) * 7.0;                       // rows since it was played
  float v = (uHead - 1.0 - age) / ${ROWS}.0;
  float x = u * ${(BINS - 1) / BINS} + ${0.5 / BINS};
  float s = 0.5 * texture(uSpec, vec2(x, v)).r + 0.25 * (texture(uSpec, vec2(x - ${1.2 / BINS}, v)).r + texture(uSpec, vec2(x + ${1.2 / BINS}, v)).r);
  return s * s * (1.0 - smoothstep(60.0, ${ROWS - 20}.0, age)) * (1.0 - 0.45 * u);
}
float swell(vec2 p) {
  float t = uTime;
  float h = 0.055 * sin(dot(p, vec2(0.35, 0.9)) * 1.3 + t * 0.9);
  h += 0.035 * sin(dot(p, vec2(-0.8, 0.6)) * 2.1 + t * 1.25);
  h += 0.018 * sin(dot(p, vec2(0.9, 0.5)) * 4.3 - t * 1.7);
  h += 0.009 * sin(dot(p, vec2(-0.3, 1.0)) * 8.7 + t * 2.6);
  return h;
}
float height(vec2 p) { return swell(p) + 0.42 * spec(p); }
`;

const SKY = `
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }

vec4 moon(vec2 d, vec3 m, sampler2D cover, float soft) {
  vec2 q = (d - vec2(0.0, m.x)) / m.y;
  float r = length(q);
  float edge = max(fwidth(r) * 1.5, soft);
  float inside = 1.0 - smoothstep(1.0 - edge, 1.0 + edge * 0.5, r);
  vec3 c = textureLod(cover, clamp(q * vec2(0.5, -0.5) + 0.5, 0.0, 1.0), soft > 0.0 ? 4.2 : 0.0).rgb;
  c *= 1.0 - 0.10 * smoothstep(0.80, 1.0, r);          // a little rounder at the rim
  c += uGlow * 0.18 * smoothstep(0.93, 1.0, r);
  return vec4(c, inside * m.z);
}

vec3 halo(vec2 d, vec3 m) {
  float r = max(length(d - vec2(0.0, m.x)) - m.y, 0.0) / m.y;
  return uGlow * m.z * (0.5 * exp(-r * 5.0) + 0.24 * exp(-r * 1.4)) * (0.75 + 0.6 * uLoud);
}

// d = direction as (x, y) on a screen one unit away
vec3 sky(vec2 d, float soft) {
  float y = max(d.y, 0.0);
  vec3 c = mix(uLow, uMid, smoothstep(0.0, 0.42, y + d.x * 0.06));
  c = mix(c, uHigh, smoothstep(0.3, 1.15, y - d.x * 0.10));
  c += halo(d, uMoonA) + halo(d, uMoonB);
  vec4 a = moon(d, uMoonA, uCoverA, soft);
  c = mix(c, a.rgb, a.a);
  vec4 b = moon(d, uMoonB, uCoverB, soft);
  return mix(c, b.rgb, b.a);
}
`;

const SKY_VERT = `#version 300 es
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2.0 - 1.0, 0.999, 1.0); }`;

const SKY_FRAG = `${COMMON}${SKY}
out vec4 o;
void main() {
  vec2 px = vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y);
  vec2 d = vec2(px.x - uEye.x, uEye.y - px.y) / uFocal;
  vec3 c = sky(d, 0.0);
  // stars, only high up and never in front of the moon
  vec2 cell = floor(px / 3.0);
  float s = hash(cell);
  float up = smoothstep(0.35, 1.1, d.y);
  float clear = smoothstep(1.02, 1.5, length(d - vec2(0.0, uMoonB.x)) / uMoonB.y) ;
  c += step(0.9985, s) * up * clear * (0.35 + 0.35 * sin(uTime * (1.0 + s * 3.0) + s * 900.0));
  c += (hash(px + fract(uTime)) - 0.5) / 160.0;        // breaks up colour banding
  o = vec4(c, 1.0);
}`;

const SEA_VERT = `${COMMON}${WATER}
in vec2 aGrid;                                         // x: -1..1, y: 0 (near) .. 1 (horizon)
out vec2 vPos;
void main() {
  float z = 0.75 * pow(140.0, aGrid.y);
  float side = max(uEye.x, uSize.x - uEye.x) / uFocal;
  vec2 p = vec2(aGrid.x * (z * side * 1.08 + 0.3), z);
  float h = height(p) * (1.0 - smoothstep(12.0, 60.0, z));
  vPos = p;
  vec2 s = uEye + vec2(p.x, CAM - h) / z * uFocal;
  if (aGrid.y > 0.999) s.y = uEye.y - 1.0;
  gl_Position = vec4(s.x / uSize.x * 2.0 - 1.0, 1.0 - s.y / uSize.y * 2.0, aGrid.y * 0.99, 1.0);
}`;

const SEA_FRAG = `${COMMON}${WATER}${SKY}
in vec2 vPos;
out vec4 o;
void main() {
  float z = vPos.y;
  float e = 0.012 + 0.006 * z;
  float h0 = height(vPos);
  float far = exp(-z * 0.045);
  vec2 g = vec2(height(vPos + vec2(e, 0.0)) - h0, height(vPos + vec2(0.0, e)) - h0) / e;
  g.x *= 0.55;
  g *= mix(0.12, 0.9, far) / (1.0 + 1.3 * length(g));     // steep music would shatter the mirror image
  vec3 n = normalize(vec3(-g.x, 1.0, -g.y));           // y up, z away
  vec3 v = normalize(vec3(vPos.x, h0 - CAM, z));
  vec3 r = reflect(v, n);
  r.y = abs(r.y) + 0.002;
  r.z = max(r.z, 0.08);
  vec3 mirror = sky(r.xy / r.z, 0.42);
  float fresnel = 0.10 + 0.90 * pow(1.0 - max(dot(-v, n), 0.0), 3.2);
  vec3 c = mix(uDeep, mirror, clamp(fresnel, 0.0, 1.0));
  // light inside the crests the music raises
  float s = spec(vPos);
  c += uGlow * s * (0.22 + 0.9 * smoothstep(0.2, 0.75, s)) * mix(0.5, 1.0, far);
  // calmer and darker at the viewer's feet, where the controls are
  c = mix(c, uDeep, 0.86 * (1.0 - smoothstep(1.2, 6.0, z)));
  c = mix(c, uLow, smoothstep(18.0, 90.0, z) * 0.55);
  o = vec4(c + (hash(gl_FragCoord.xy + fract(uTime)) - 0.5) / 160.0, 1.0);
}`;

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
/** the colours of the AnyaWave logo */
export const BRAND = { low: hex('#e8369f'), mid: hex('#7c1fe6'), high: hex('#1c22c9'), deep: hex('#0b0a3f'), glow: hex('#ff8fd8') };

const mix = (a, b, t) => a + (b - a) * t;
const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

export class Scene {
  constructor(canvas, spectrum) {
    this.canvas = canvas;
    this.spectrum = spectrum; // fills a Float32Array(BINS) with 0..1; false when nothing is audible
    this.still = matchMedia('(prefers-reduced-motion: reduce)');
    this.gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance' });
    this.ok = false;
    this.quality = Math.min(devicePixelRatio || 1, 1.6);
    this.view = { x: 0.5, horizon: 0.6, moonY: 0.3, moonR: 0.2 };
    this.colors = structuredClone(BRAND);
    this.wanted = BRAND;
    this.row = new Float32Array(BINS);
    this.level = new Float32Array(BINS);
    this.bytes = new Uint8Array(BINS);
    this.head = 0;
    this.time = 0;
    this.loud = 0;
    this.rise = 1;
    this.slow = 0;
    if (!this.gl) return;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.ok = false; });
    canvas.addEventListener('webglcontextrestored', () => { this.setup(); this.resize(); });
    this.setup();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    let last = performance.now();
    const loop = (now) => {
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000)); // the first frame can carry an older time
      last = now;
      if (this.ok) this.frame(dt);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  setup() {
    const gl = this.gl;
    const program = (vs, fs) => {
      const p = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
        gl.attachShader(p, s);
      }
      gl.bindAttribLocation(p, 0, 'aGrid');
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p));
      const u = {};
      for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
        const { name } = gl.getActiveUniform(p, i);
        u[name] = gl.getUniformLocation(p, name);
      }
      return { p, u };
    };
    this.skyP = program(SKY_VERT, SKY_FRAG);
    this.seaP = program(SEA_VERT, SEA_FRAG);

    const nx = 150;
    const ny = 220;
    const grid = new Float32Array((nx + 1) * (ny + 1) * 2);
    const index = new Uint16Array(nx * ny * 6);
    for (let j = 0, k = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) { grid[k++] = (i / nx) * 2 - 1; grid[k++] = j / ny; }
    for (let j = 0, k = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const a = j * (nx + 1) + i;
        index.set([a, a + 1, a + nx + 1, a + 1, a + nx + 2, a + nx + 1], k);
        k += 6;
      }
    }
    this.count = index.length;
    this.seaVao = gl.createVertexArray();
    gl.bindVertexArray(this.seaVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, grid, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW);
    this.skyVao = gl.createVertexArray();

    this.specTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.specTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, BINS, ROWS, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(BINS * ROWS));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);

    this.covers = [gl.createTexture(), gl.createTexture()];
    if (this.picture) for (const t of this.covers) this.upload(t, this.picture);
    gl.enable(gl.DEPTH_TEST);
    this.ok = true;
  }

  upload(tex, picture) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, picture);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** a new moon: the old one sets behind the sea while this one rises */
  show(picture, colors) {
    this.wanted = colors;
    this.picture = picture;
    if (!this.ok) return;
    this.covers.reverse();
    this.upload(this.covers[1], picture);
    this.rise = this.first ? 0 : 1;
    this.first = true;
  }

  /** x / horizon / moonY as a part of the page, moonR in CSS px */
  layout(view) {
    this.view = view;
  }

  resize() {
    const w = Math.max(1, Math.round(this.canvas.clientWidth * this.quality));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * this.quality));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  frame(dt) {
    const gl = this.gl;
    const calm = this.still.matches;
    // a slow phone gets fewer pixels instead of fewer frames
    this.slow = mix(this.slow, dt > 0.024 ? 1 : 0, 0.02);
    if (this.slow > 0.6 && this.quality > 0.6) {
      this.quality *= 0.85;
      this.slow = 0;
      this.resize();
    }
    this.time += dt * (calm ? 0.25 : 1);

    const heard = !calm && this.spectrum(this.row);
    let sum = 0;
    for (let i = 0; i < BINS; i++) {
      const v = heard ? this.row[i] : 0;
      this.level[i] = v > this.level[i] ? mix(this.level[i], v, 1 - Math.exp(-dt * 38)) : mix(this.level[i], v, 1 - Math.exp(-dt * 9));
      sum += i < 20 ? this.level[i] : 0;
    }
    this.loud = mix(this.loud, sum / 20, 1 - Math.exp(-dt * 10));
    const before = Math.floor(this.head);
    this.head += dt * ROWS_PER_SECOND;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.specTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    for (let i = 0; i < BINS; i++) this.bytes[i] = Math.min(255, this.level[i] * 255);
    for (let r = before + 1; r <= Math.floor(this.head) + 1; r++) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r % ROWS, BINS, 1, gl.RED, gl.UNSIGNED_BYTE, this.bytes);
    }
    if (this.head > ROWS * 4096) this.head -= ROWS * 4096;

    for (const k of Object.keys(this.colors)) for (let i = 0; i < 3; i++) this.colors[k][i] = mix(this.colors[k][i], this.wanted[k][i], 1 - Math.exp(-dt * 1.8));
    this.rise = calm ? 1 : Math.min(1, this.rise + dt / 2.4);

    const { width: w, height: h } = this.canvas;
    const q = w / Math.max(1, this.canvas.clientWidth);
    const v = this.view;
    const focal = Math.max(h * 0.62, w * 0.42);
    const radius = (v.moonR * q) / focal;
    const top = ((v.horizon - v.moonY) * h) / focal + Math.sin(this.time * 0.35) * 0.006;
    const under = -radius * 1.6;
    const down = ease(Math.min(1, this.rise * 2));
    const up = ease(Math.max(0, this.rise * 1.7 - 0.7));

    gl.viewport(0, 0, w, h);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    for (const [prog, vao, draw] of [
      [this.skyP, this.skyVao, () => gl.drawArrays(gl.TRIANGLES, 0, 3)],
      [this.seaP, this.seaVao, () => gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0)],
    ]) {
      const u = prog.u;
      gl.useProgram(prog.p);
      gl.uniform2f(u.uSize, w, h);
      gl.uniform2f(u.uEye, v.x * w, v.horizon * h);
      gl.uniform1f(u.uFocal, focal);
      gl.uniform1f(u.uTime, this.time % 3600);
      gl.uniform1f(u.uHead, this.head);
      gl.uniform1f(u.uLoud, this.loud);
      gl.uniform3f(u.uMoonA, mix(top, under, down), radius, this.rise < 1 ? 1 : 0);
      gl.uniform3f(u.uMoonB, mix(under, top, up), radius * (1 + this.loud * 0.035), 1);
      gl.uniform3fv(u.uLow, this.colors.low);
      gl.uniform3fv(u.uMid, this.colors.mid);
      gl.uniform3fv(u.uHigh, this.colors.high);
      gl.uniform3fv(u.uDeep, this.colors.deep);
      gl.uniform3fv(u.uGlow, this.colors.glow);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.specTex);
      gl.uniform1i(u.uSpec, 0);
      for (const [i, name] of [[0, 'uCoverA'], [1, 'uCoverB']]) {
        gl.activeTexture(gl.TEXTURE1 + i);
        gl.bindTexture(gl.TEXTURE_2D, this.covers[i]);
        gl.uniform1i(u[name], 1 + i);
      }
      gl.bindVertexArray(vao);
      draw();
    }
  }
}

// ------------------------------------------------------------------ pictures and their colours
const MARK = 'M40 981 516 318Q534 294 562 294H762Q786 294 791 318L909 754H680Q645 754 612 764L382 829Q372 832 367 841L283 960Q268 981 245 981ZM624 462 465 687H685ZM449 934 610 831Q643 810 680 810H925L971 981H727L717 940Q715 934 706 934Z';

/** the moon while nothing plays (or a song has no cover): white, with the AnyaWave mark */
export function plainMoon() {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, 512, 512);
  const fill = g.createLinearGradient(60, 640, 960, 700);
  fill.addColorStop(0, '#ea33a3');
  fill.addColorStop(0.5, '#7a1bf0');
  fill.addColorStop(1, '#1b3bf5');
  g.fillStyle = fill; // in the coordinates of the mark
  g.translate(124, 64);
  g.scale(0.27, 0.27);
  g.fill(new Path2D(MARK), 'evenodd');
  return c;
}

/** cut to a square that fits a texture */
export function square(img, size = 512) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const s = Math.min(img.naturalWidth, img.naturalHeight);
  c.getContext('2d').drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, size, size);
  return c;
}

function toHsl([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function fromHsl(h, s, l) {
  const f = (n) => {
    const k = (n + h * 12) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

/** sky and sea in the colours of the cover, dark enough for white text on top */
export function colorsOf(canvas) {
  const s = document.createElement('canvas');
  s.width = s.height = 24;
  const g = s.getContext('2d', { willReadFrequently: true });
  g.drawImage(canvas, 0, 0, 24, 24);
  const d = g.getImageData(0, 0, 24, 24).data;
  const hues = new Float32Array(24);
  let gray = 0;
  for (let i = 0; i < d.length; i += 4) {
    const [h, sat, l] = toHsl([d[i] / 255, d[i + 1] / 255, d[i + 2] / 255]);
    const w = sat * (1 - Math.abs(2 * l - 1));
    hues[Math.floor(h * 24) % 24] += w;
    gray += w;
  }
  const best = (free) => {
    let at = -1;
    for (let i = 0; i < 24; i++) if (free(i) && (at < 0 || hues[i] > hues[at])) at = i;
    return at;
  };
  const a = best(() => true);
  const apart = (i, j) => Math.min(Math.abs(i - j), 24 - Math.abs(i - j));
  let b = best((i) => apart(i, a) >= 3);
  if (hues[b] < hues[a] * 0.12) b = (a + 21) % 24;
  // dark yellow and olive are mud, not a sky: such covers get the evening side of their main colour instead
  if (b >= 2 && b <= 6) b = a >= 2 && a <= 8 ? 21 : (a + 20) % 24;
  const sat = Math.min(0.85, 0.15 + (gray / 576) * 2.4); // a black-and-white cover gives a quiet sky
  const [ha, hb] = [(a + 0.5) / 24, (b + 0.5) / 24];
  return {
    low: fromHsl(ha, sat, 0.5),
    mid: fromHsl(hb, sat * 0.9, 0.34),
    high: fromHsl(hb, sat * 0.85, 0.19),
    deep: fromHsl(hb, sat * 0.7, 0.085),
    glow: fromHsl(ha, Math.min(1, sat + 0.1), 0.74),
  };
}
