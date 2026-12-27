/**
 * The waves behind the page: a few folds of red cloth that lie still while nothing plays and swell with the music.
 * One full-screen triangle in WebGL2, drawn at a low resolution (the picture is soft anyway), so phones stay cool.
 */
const BANDS = 8;
const FOLDS = 7;

const VERT = `#version 300 es
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
uniform vec2 uSize;
uniform float uTime, uFull, uLoud;
uniform float uBand[${BANDS}];
out vec4 o;

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }

void main() {
  vec2 p = gl_FragCoord.xy / uSize;            // 0,0 = bottom left
  float wide = clamp(uSize.x / uSize.y, 0.45, 2.2);
  float x = p.x * wide;
  float y = 1.0 - p.y;                         // from the top
  vec3 base = vec3(0.118, 0.012, 0.027);
  vec3 c = mix(vec3(0.46, 0.020, 0.075), vec3(0.20, 0.012, 0.040), smoothstep(0.0, 0.75, y));

  float reach = mix(0.46, 1.0, uFull);         // the page shows the waves at its top, the player everywhere
  for (int i = 0; i < ${FOLDS}; i++) {
    float f = float(i) / ${FOLDS - 1}.0;
    float b = uBand[i];
    float t = uTime * (0.10 + 0.05 * f);
    float bend = sin(x * (1.5 + f * 1.1) + t * 2.3 + f * 5.1) * 0.55
               + sin(x * (2.9 - f * 0.8) - t * 3.1 + f * 9.7) * 0.28
               + sin(x * 5.3 + t * 4.2 + f * 3.0) * 0.10 * (0.3 + b);
    float line = reach * (0.10 + 0.86 * f) + bend * reach * (0.11 + 0.20 * b);
    float d = y - line;                        // > 0: under this fold's edge
    float soft = 1.5 / uSize.y + 0.0015;
    float under = smoothstep(-soft, soft, d);
    float slope = cos(x * (1.5 + f * 1.1) + t * 2.3 + f * 5.1);
    // each fold is lit along its edge and falls into shadow below it
    vec3 cloth = mix(vec3(0.95, 0.09, 0.17), vec3(0.42, 0.012, 0.065), f);
    cloth *= 0.62 + 0.30 * slope;
    float fall = exp(-max(d, 0.0) / (reach * (0.16 + 0.10 * b)));
    vec3 lit = mix(vec3(0.25, 0.012, 0.042), cloth, fall);
    lit += vec3(1.0, 0.34, 0.33) * exp(-max(d, 0.0) * 190.0 / (1.0 + 2.0 * b)) * (0.16 + 0.75 * b);
    c = mix(c, lit, under * 0.94);
    c *= 1.0 - 0.32 * exp(-max(-d, 0.0) * 34.0) * (1.0 - under);   // shadow on the fold behind
  }
  c *= 0.86 + 0.28 * uLoud;
  c = mix(c, base, smoothstep(0.45, 1.05, y) * mix(0.85, 0.60, uFull));
  o = vec4(c + (hash(gl_FragCoord.xy + fract(uTime)) - 0.5) / 110.0, 1.0);
}`;

const mix = (a, b, t) => a + (b - a) * t;

export class Scene {
  constructor(canvas, spectrum) {
    this.canvas = canvas;
    this.spectrum = spectrum; // fills a Float32Array with 0..1, low to high notes; false when nothing is audible
    this.gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'low-power' });
    this.still = matchMedia('(prefers-reduced-motion: reduce)');
    this.row = new Float32Array(32);
    this.bands = new Float32Array(BANDS);
    this.time = 40;
    this.loud = 0;
    this.pace = 0;
    this.full = 0;
    this.wantFull = 0;
    this.quality = 0.75;
    this.slow = 0;
    if (!this.gl) return;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.p = null; });
    canvas.addEventListener('webglcontextrestored', () => this.setup());
    this.setup();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    let last = performance.now();
    const loop = (now) => {
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000)); // the first frame can carry an older time
      last = now;
      if (this.p) this.frame(dt);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  setup() {
    const gl = this.gl;
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    this.u = Object.fromEntries(['uSize', 'uTime', 'uFull', 'uLoud', 'uBand'].map((n) => [n, gl.getUniformLocation(p, n)]));
    gl.bindVertexArray(gl.createVertexArray());
    gl.useProgram(p);
    this.p = p;
  }

  /** true while the big player is open */
  set open(on) { this.wantFull = on ? 1 : 0; }

  resize() {
    const w = Math.max(1, Math.round(this.canvas.clientWidth * this.quality));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * this.quality));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
  }

  frame(dt) {
    const gl = this.gl;
    const calm = this.still.matches;
    this.slow = mix(this.slow, dt > 0.024 ? 1 : 0, 0.02);
    if (this.slow > 0.6 && this.quality > 0.3) { this.quality *= 0.8; this.slow = 0; this.resize(); }

    const heard = !calm && this.spectrum(this.row);
    let sum = 0;
    for (let i = 0; i < BANDS; i++) {
      const v = heard ? (this.row[i * 3] + this.row[i * 3 + 1] + this.row[i * 3 + 2]) / 3 : 0;
      this.bands[i] = mix(this.bands[i], v * v, 1 - Math.exp(-dt * (v * v > this.bands[i] ? 16 : 4)));
      sum += this.bands[i];
    }
    this.loud = mix(this.loud, sum / BANDS, 1 - Math.exp(-dt * 6));
    this.pace = mix(this.pace, heard ? 1.5 : 0.45, 1 - Math.exp(-dt * 1.5));
    this.time += dt * (calm ? 0 : this.pace + this.loud);
    this.full = calm ? this.wantFull : mix(this.full, this.wantFull, 1 - Math.exp(-dt * 5));

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.uniform2f(this.u.uSize, this.canvas.width, this.canvas.height);
    gl.uniform1f(this.u.uTime, this.time);
    gl.uniform1f(this.u.uFull, this.full);
    gl.uniform1f(this.u.uLoud, this.loud);
    gl.uniform1fv(this.u.uBand, this.bands);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
