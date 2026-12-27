/**
 * The light behind the page: a ribbon of fine glowing threads that twists slowly and flares with the music, over a
 * dark red haze with a little dust in it. Low notes move its left end, high notes its right one.
 * Plain WebGL2, no library. Threads are thin triangle strips with soft edges, added on top of each other.
 */
const THREADS = 84;
const STEPS = 150;
const DUST = 110;
const NOTES = 24;

const HEAD = `#version 300 es
precision highp float;
uniform vec2 uSize;
uniform float uTime, uFull, uLoud, uKick, uDpr;
uniform float uNote[${NOTES}];
`;

// where the ribbon runs: x and y from -1 to 1, s = 0..1 across its threads
const PATH = `
float note(float x) {
  float i = clamp((x * 0.5 + 0.5) * ${NOTES - 1}.0, 0.0, ${NOTES - 1}.0);
  int a = int(i);
  int b = min(a + 1, ${NOTES - 1});
  float f = fract(i);
  return mix(uNote[a], uNote[b], f * f * (3.0 - 2.0 * f));
}
float middle(float x) {
  float t = uTime;
  float k = clamp(uSize.x / uSize.y, 0.5, 2.0);
  float bend = 0.62 * sin(x * 1.25 * k + t * 0.42) + 0.30 * sin(x * 2.3 * k - t * 0.31 + 1.7) + 0.12 * sin(x * 4.1 * k + t * 0.6);
  return mix(0.66, mix(-0.13, 0.08, smoothstep(0.7, 1.2, k)), uFull)   // on a phone it runs between cover and title
     + bend * mix(0.15, 0.30, uFull);
}
`;

const BACK_VERT = `#version 300 es
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;

const BACK_FRAG = `${HEAD}${PATH}
out vec4 o;
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
void main() {
  vec2 p = gl_FragCoord.xy / uSize * 2.0 - 1.0;
  float d = p.y - middle(p.x);
  float w = mix(0.34, 0.62, uFull);
  vec3 c = vec3(0.105, 0.008, 0.024);
  c += vec3(0.36, 0.014, 0.055) * exp(-d * d / (w * w)) * (0.85 + 0.5 * uLoud);
  // two slow clouds of light, so the red is never flat
  vec2 a = p - vec2(0.75 * sin(uTime * 0.11), 0.55 + 0.35 * cos(uTime * 0.09));
  vec2 b = p - vec2(-0.8 * cos(uTime * 0.08), -0.35 + 0.4 * sin(uTime * 0.12));
  c += vec3(0.30, 0.030, 0.020) * exp(-dot(a, a) * 1.5);
  c += vec3(0.20, 0.004, 0.075) * exp(-dot(b, b) * 1.3) * mix(0.4, 1.0, uFull);
  c *= 1.0 - 0.28 * dot(p, p) * 0.5;
  o = vec4(c + (hash(gl_FragCoord.xy) - 0.5) / 120.0, 1.0);
}`;

const THREAD_VERT = `${HEAD}${PATH}
in vec3 aAt;                       // along 0..1, thread 0..1, side -1..1
out float vSide, vLight, vWarm;
vec2 place(float x, float s) {
  float t = uTime;
  float k = clamp(uSize.x / uSize.y, 0.5, 2.0);
  float turn = x * 1.7 * k + t * 0.36;
  float n = note(x);
  float spread = (0.13 + 0.20 * sin(turn * 0.7 + 0.8) * sin(turn * 0.7 + 0.8) + 0.50 * n) * mix(0.72, 1.25, uFull);
  float y = middle(x) + (s - 0.5) * 2.0 * spread * cos(turn + (s - 0.5) * 0.9);
  y += 0.045 * sin(x * 3.6 * k + s * 5.0 + t * 0.9);                                 // every thread has its own way
  y += n * 0.05 * sin(x * 15.0 * k + s * 9.0 - t * 5.0);                             // and trembles with its note
  return vec2(x, y);
}
void main() {
  float x = mix(-1.08, 1.08, aAt.x);
  float s = aAt.y;
  vec2 p = place(x, s);
  vec2 q = place(x + 0.012, s);
  vec2 dir = normalize((q - p) * uSize);
  float k = clamp(uSize.x / uSize.y, 0.5, 2.0);
  float deep = 0.5 + 0.5 * sin(x * 1.7 * k + uTime * 0.36 + (s - 0.5) * 3.4 + 1.57);   // 1 = the side that faces us
  float n = note(x);
  float w = (0.9 + 0.8 * deep * deep + 0.8 * n) * uDpr;
  p += vec2(-dir.y, dir.x) * aAt.z * w / uSize * 2.0;
  vSide = aAt.z;
  float edge = smoothstep(0.0, 0.10, s) * smoothstep(1.0, 0.90, s);
  vLight = (0.10 + 0.36 * pow(deep, 3.0)) * (0.45 + 0.55 * edge) * (0.62 + 1.25 * n + 0.45 * uKick);
  vWarm = pow(deep, 4.0) * (0.35 + 0.65 * n + 0.3 * uKick) + 0.10 * s;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const THREAD_FRAG = `${HEAD}
in float vSide, vLight, vWarm;
out vec4 o;
void main() {
  float a = 1.0 - abs(vSide);
  vec3 c = mix(vec3(0.95, 0.03, 0.13), vec3(1.0, 0.56, 0.46), clamp(vWarm, 0.0, 1.0));
  o = vec4(c * vLight * a * a * (3.0 - 2.0 * a), 1.0);
}`;

const DUST_VERT = `${HEAD}${PATH}
in vec4 aSeed;
out float vLight;
void main() {
  float t = uTime * (0.012 + 0.03 * aSeed.z);
  float x = fract(aSeed.x + t + 0.02 * sin(uTime * 0.3 + aSeed.w * 6.3)) * 2.2 - 1.1;
  float y = middle(x) + (aSeed.y - 0.5) * mix(0.75, 1.7, uFull) + 0.05 * sin(uTime * 0.5 + aSeed.w * 40.0);
  gl_Position = vec4(x, y, 0.0, 1.0);
  gl_PointSize = (1.6 + 4.6 * aSeed.z * aSeed.z) * uDpr * (1.0 + 0.6 * uKick);
  vLight = (0.10 + 0.40 * aSeed.w) * (0.5 + 0.5 * sin(uTime * (0.6 + aSeed.y) + aSeed.x * 60.0)) * (0.7 + 1.4 * uLoud);
}`;

const DUST_FRAG = `${HEAD}
in float vLight;
out vec4 o;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  o = vec4(vec3(1.0, 0.52, 0.45) * vLight * pow(max(1.0 - r, 0.0), 2.0), 1.0);
}`;

const mix = (a, b, t) => a + (b - a) * t;

export class Scene {
  constructor(canvas, spectrum) {
    this.canvas = canvas;
    this.spectrum = spectrum; // fills a Float32Array with 0..1, low to high notes; false when nothing is audible
    this.onframe = null;      // (heard, notes, loud, kick) after every frame
    this.gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false });
    this.still = matchMedia('(prefers-reduced-motion: reduce)');
    this.row = new Float32Array(NOTES);
    this.notes = new Float32Array(NOTES);
    this.time = 30;
    this.loud = 0;
    this.kick = 0;
    this.bass = 0;
    this.pace = 0.6;
    this.full = 0;
    this.wantFull = 0;
    this.quality = Math.min(devicePixelRatio || 1, 2);
    this.slow = 0;
    if (!this.gl) return;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.ready = false; });
    canvas.addEventListener('webglcontextrestored', () => this.setup());
    this.setup();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    let last = performance.now();
    const loop = (now) => {
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000)); // the first frame can carry an older time
      last = now;
      if (this.ready) this.frame(dt);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  setup() {
    const gl = this.gl;
    const names = ['uSize', 'uTime', 'uFull', 'uLoud', 'uKick', 'uDpr', 'uNote'];
    const program = (vs, fs, attribute) => {
      const p = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
        gl.attachShader(p, s);
      }
      if (attribute) gl.bindAttribLocation(p, 0, attribute);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p));
      return { p, u: Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(p, n)])) };
    };
    const buffer = (data, size, index) => {
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, size, gl.FLOAT, false, 0, 0);
      if (index) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW);
      }
      return vao;
    };
    const at = new Float32Array(THREADS * (STEPS + 1) * 6);
    const index = new Uint16Array(THREADS * STEPS * 6);
    for (let s = 0, k = 0, n = 0; s < THREADS; s++) {
      for (let i = 0; i <= STEPS; i++) {
        const v = k / 3;
        at.set([i / STEPS, s / (THREADS - 1), -1, i / STEPS, s / (THREADS - 1), 1], k);
        k += 6;
        if (i < STEPS) { index.set([v, v + 1, v + 2, v + 1, v + 3, v + 2], n); n += 6; }
      }
    }
    this.layers = [
      { ...program(BACK_VERT, BACK_FRAG), vao: gl.createVertexArray(), draw: () => gl.drawArrays(gl.TRIANGLES, 0, 3) },
      { ...program(THREAD_VERT, THREAD_FRAG, 'aAt'), vao: buffer(at, 3, index), draw: () => gl.drawElements(gl.TRIANGLES, index.length, gl.UNSIGNED_SHORT, 0) },
      { ...program(DUST_VERT, DUST_FRAG, 'aSeed'), vao: buffer(Float32Array.from({ length: DUST * 4 }, Math.random), 4), draw: () => gl.drawArrays(gl.POINTS, 0, DUST) },
    ];
    gl.blendFunc(gl.ONE, gl.ONE);
    this.ready = true;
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
    // a slow phone gets fewer pixels instead of fewer frames
    this.slow = mix(this.slow, dt > 0.024 ? 1 : 0, 0.02);
    if (this.slow > 0.6 && this.quality > 0.6) { this.quality *= 0.8; this.slow = 0; this.resize(); }

    const heard = this.spectrum(this.row);
    let sum = 0;
    for (let i = 0; i < NOTES; i++) {
      const v = heard ? this.row[i] ** 2 : 0;
      this.notes[i] = mix(this.notes[i], v, 1 - Math.exp(-dt * (v > this.notes[i] ? 22 : 5)));
      sum += this.notes[i];
    }
    this.loud = mix(this.loud, sum / NOTES, 1 - Math.exp(-dt * 6));
    // a drum = the bass is suddenly louder than it has been
    const bass = heard ? (this.row[1] + this.row[2] + this.row[3]) / 3 : 0;
    this.kick = Math.max(this.kick * Math.exp(-dt * 6.5), Math.min(1, Math.max(0, bass - this.bass) * 3.2));
    this.bass = mix(this.bass, bass, 1 - Math.exp(-dt * 5));
    this.pace = mix(this.pace, heard ? 1.15 : 0.55, 1 - Math.exp(-dt * 1.5));
    this.time += dt * (calm ? 0 : this.pace + this.loud * 1.2);
    this.full = calm ? this.wantFull : mix(this.full, this.wantFull, 1 - Math.exp(-dt * 4.5));

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    for (const [i, l] of this.layers.entries()) {
      gl.useProgram(l.p);
      gl.bindVertexArray(l.vao);
      gl.uniform2f(l.u.uSize, this.canvas.width, this.canvas.height);
      gl.uniform1f(l.u.uTime, this.time);
      gl.uniform1f(l.u.uFull, this.full);
      gl.uniform1f(l.u.uLoud, calm ? 0 : this.loud);
      gl.uniform1f(l.u.uKick, calm ? 0 : this.kick);
      gl.uniform1f(l.u.uDpr, this.quality);
      gl.uniform1fv(l.u.uNote, calm ? new Float32Array(NOTES) : this.notes);
      if (i) gl.enable(gl.BLEND);
      else gl.disable(gl.BLEND);
      l.draw();
    }
    this.onframe?.(heard && !calm, this.notes, this.loud, this.kick);
  }
}
