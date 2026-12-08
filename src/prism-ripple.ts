// 页面等宽字符波背景（参考 tpxcer/obsidian-prism 的径向变速 2D 同心水纹与棱镜色散风格，独立轻量实现）。
// 支持 full / static / off 本机视觉偏好；标签页隐藏时自动停帧休眠；遵循 prefers-reduced-motion 静态降级。
import './prism-ripple.css';
import type { PrismVisualMode } from './prism-prefs.ts';

const DIGITS = '0123456789';
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const GLYPHS = DIGITS + LETTERS;
const CELL_W = 8;
const CELL_H = 16;
const FONT_SIZE = 10;
const TAU = Math.PI * 2;

// 严格对齐原版物理参数：近场高速炸开、向外指数减速形成清晰同心水纹，1/600 细步长满足 CFL 数值稳定。
const WAVE_STEP = 1 / 600;
const MAX_ADVANCE = 0.05;
const REST_HEIGHT = 0.003;
const SPEED_NEAR = 1100;
const SPEED_FAR = 80;
const SPEED_FALLOFF = 240;
const BASE_DAMPING = 1.0;
const BORDER_CELLS = 6;
const TURBULENCE = 0.45;
const TURBULENCE_SCALE = 180;
const SOURCE_FREQ = 6.0;
const SOURCE_RADIUS = 36;
const SOURCE_AMPLITUDE = 1.4;
const HEIGHT_KNEE = 0.9;
const HEIGHT_CAP = 1.6;
const WAVE_GAIN = 3.5;
const GLOW_DECAY = 0.65;

type RGB = [number, number, number];

const SPECTRUM_DARK: RGB[] = [
  [66, 133, 244],  // Cobalt
  [155, 114, 203], // Iris
  [234, 67, 53],   // Coral
  [251, 188, 4],   // Amber
];

const SPECTRUM_LIGHT: RGB[] = [
  [37, 99, 235],   // Royal Cobalt
  [124, 58, 237],  // Iris
  [234, 67, 53],   // Coral
  [217, 119, 6],   // Amber
];

export interface PrismRippleController {
  setActive(active: boolean): void;
  setVisualMode(mode: PrismVisualMode): void;
  refreshTheme(): void;
  pulseAt(clientX: number, clientY: number, strength?: number): void;
  dispose(): void;
}

export function parseCssColorToRgb(raw: string): RGB | null {
  const s = raw.trim();
  if (!s) return null;
  if (s[0] === '#') {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
      ];
    }
  }
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
  if (m) return [Math.round(+m[1]), Math.round(+m[2]), Math.round(+m[3])];
  return null;
}

export function hash2(a: number, b: number): number {
  let h = (a * 374761393 + b * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise(x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const top = hash2(x0, y0) + (hash2(x0 + 1, y0) - hash2(x0, y0)) * sx;
  const bot = hash2(x0, y0 + 1) + (hash2(x0 + 1, y0 + 1) - hash2(x0, y0 + 1)) * sx;
  return top + (bot - top) * sy;
}

function fractalNoise(x: number, y: number): number {
  return (
    valueNoise(x, y) * 4 +
    valueNoise(x * 2.1 + 7, y * 2.1 + 3) * 2 +
    valueNoise(x * 4.3 + 13, y * 4.3 + 11)
  ) / 7;
}

function smoothstep(v: number): number {
  const c = Math.max(0, Math.min(1, v));
  return c * c * (3 - 2 * c);
}

function sampleSpectrum(t: number, dark: boolean, out: RGB): RGB {
  const stops = dark ? SPECTRUM_DARK : SPECTRUM_LIGHT;
  let f = (t - Math.floor(t)) * 4;
  const i = Math.min(3, Math.floor(f));
  f -= i;
  const a = stops[i];
  const b = stops[(i + 1) & 3];
  out[0] = a[0] + (b[0] - a[0]) * f;
  out[1] = a[1] + (b[1] - a[1]) * f;
  out[2] = a[2] + (b[2] - a[2]) * f;
  return out;
}

interface WaveSource {
  col: number;
  row: number;
  time: number;
  delay: number;
  duration: number;
  radius: number;
  amp: number;
  freq: number;
  skimmer: boolean;
}

export class WaveField {
  readonly cols: number;
  readonly rows: number;
  readonly height: Float32Array;
  private readonly velocity: Float32Array;
  private readonly speedSquared: Float32Array;
  private readonly speedFactor: Float32Array;
  private readonly damping: Float32Array;
  private readonly sources: WaveSource[] = [];
  private behind = 0;
  private moving = false;
  private load = 0;
  private wakeLoad = 0;
  private baseSpeedPrimed = false;
  private actC0: number;
  private actC1 = -1;
  private actR0: number;
  private actR1 = -1;
  private rExp = new Float64Array(32);
  private cExp = new Float64Array(64);

  constructor(cols: number, rows: number) {
    this.cols = Math.max(0, Math.floor(cols));
    this.rows = Math.max(0, Math.floor(rows));
    this.actC0 = this.cols;
    this.actR0 = this.rows;
    const n = this.cols * this.rows;
    this.height = new Float32Array(n);
    this.velocity = new Float32Array(n);
    this.speedSquared = new Float32Array(n);
    this.speedFactor = new Float32Array(n);
    this.damping = new Float32Array(n);
    const seed = 137.5;
    for (let r = 0; r < this.rows; r++) {
      const ny = (r * CELL_H) / TURBULENCE_SCALE + seed;
      const base = r * this.cols;
      for (let c = 0; c < this.cols; c++) {
        const idx = base + c;
        const noise = fractalNoise((c * CELL_W) / TURBULENCE_SCALE + seed, ny);
        this.speedFactor[idx] = Math.min(1.4, Math.max(0.3, 1 + TURBULENCE * (noise - 0.5) * 3.2));
        const edge = Math.min(c, r, this.cols - 1 - c, this.rows - 1 - r);
        const border = Math.max(0, 1 - edge / BORDER_CELLS);
        this.damping[idx] = BASE_DAMPING + border * border * 12;
      }
    }
  }

  active(): boolean {
    return this.moving;
  }

  private primeFarBaseline(): void {
    if (this.baseSpeedPrimed) return;
    const len = this.speedSquared.length;
    for (let i = 0; i < len; i++) {
      const s = SPEED_FAR * this.speedFactor[i];
      const sq = s * s;
      if (sq > this.speedSquared[i]) this.speedSquared[i] = sq;
    }
    this.baseSpeedPrimed = true;
  }

  private boostSpeeds(col: number, row: number, reachPx: number, boost: number, falloff: number): void {
    this.primeFarBaseline();
    const maxSq = reachPx * reachPx;
    const rC = Math.ceil(reachPx / CELL_W);
    const rR = Math.ceil(reachPx / CELL_H);
    const r0 = Math.max(0, row - rR);
    const r1 = Math.min(this.rows - 1, row + rR);
    const c0 = Math.max(0, col - rC);
    const c1 = Math.min(this.cols - 1, col + rC);
    for (let r = r0; r <= r1; r++) {
      const dy = (r - row) * CELL_H;
      const dy2 = dy * dy;
      const rowBase = r * this.cols;
      for (let c = c0; c <= c1; c++) {
        const dx = (c - col) * CELL_W;
        const d2 = dx * dx + dy2;
        if (d2 > maxSq) continue;
        const idx = rowBase + c;
        const sp = (SPEED_FAR + boost * Math.exp(-Math.sqrt(d2) / falloff)) * this.speedFactor[idx];
        const sq = sp * sp;
        if (sq > this.speedSquared[idx]) this.speedSquared[idx] = sq;
      }
    }
  }

  private softGain(k: number, ld: number): number {
    const n = 1 + ld;
    return Math.tanh(k * n) / (Math.tanh(k) * n);
  }

  disturb(col: number, row: number, amp = 1.0, radius = SOURCE_RADIUS, duration = 2 / SOURCE_FREQ, freq = SOURCE_FREQ, delay = 0): void {
    if (this.cols <= 0 || this.rows <= 0) return;
    if (!Number.isFinite(col) || !Number.isFinite(row)) return;
    const c = Math.max(0, Math.min(this.cols - 1, Math.floor(col)));
    const r = Math.max(0, Math.min(this.rows - 1, Math.floor(row)));
    this.boostSpeeds(c, r, SPEED_FALLOFF * 4.6, SPEED_NEAR - SPEED_FAR, SPEED_FALLOFF);
    if (this.sources.length >= 20) this.sources.shift();
    const scaledAmp = amp * this.softGain(0.8, this.load);
    this.sources.push({ col: c, row: r, time: 0, delay, duration, radius, amp: scaledAmp, freq, skimmer: false });
    this.load += 1;
    this.moving = true;
  }

  skimmer(col: number, row: number, speedNorm = 0.5): void {
    if (this.cols <= 0 || this.rows <= 0) return;
    if (!Number.isFinite(col) || !Number.isFinite(row)) return;
    const c = Math.max(0, Math.min(this.cols - 1, Math.floor(col)));
    const r = Math.max(0, Math.min(this.rows - 1, Math.floor(row)));
    const s = Math.max(0, Math.min(1, speedNorm));
    this.boostSpeeds(c, r, SPEED_FALLOFF * 0.65, (SPEED_NEAR - SPEED_FAR) * (0.14 + 0.14 * s), SPEED_FALLOFF * 0.55);
    const amp = (0.048 + 0.088 * s) * this.softGain(0.85, this.wakeLoad);
    const last = this.sources.length > 0 ? this.sources[this.sources.length - 1] : null;
    if (last && last.skimmer && Math.abs(last.col - c) <= 2 && Math.abs(last.row - r) <= 2 && last.time < 0.036) {
      last.col = c;
      last.row = r;
      last.amp = Math.min(0.145, Math.max(last.amp, amp));
      this.moving = true;
      return;
    }
    if (this.sources.length >= 24) {
      const drop = this.sources.findIndex(src => src.skimmer);
      if (drop >= 0) this.sources.splice(drop, 1);
    }
    this.sources.push({
      col: c,
      row: r,
      time: 0,
      delay: 0,
      duration: 0.16,
      radius: 22,
      amp,
      freq: SOURCE_FREQ * 1.1,
      skimmer: true,
    });
    this.wakeLoad += 0.25;
    this.moving = true;
  }

  advance(dtSec: number): void {
    if (!this.moving || this.cols <= 0 || this.rows <= 0) return;
    this.behind = Math.min(this.behind + Math.min(Math.max(0, dtSec), MAX_ADVANCE), MAX_ADVANCE * 1.5);
    const invW2 = 1 / (CELL_W * CELL_W);
    const invH2 = 1 / (CELL_H * CELL_H);
    const loadDecay = Math.exp(-WAVE_STEP / 0.9);
    const wakeLoadDecay = Math.exp(-WAVE_STEP / 0.2);
    let steps = 0;
    while (this.behind >= WAVE_STEP && steps < 30) {
      this.stepOnce(invW2, invH2, loadDecay, wakeLoadDecay);
      this.behind -= WAVE_STEP;
      steps += 1;
      if (!this.moving) {
        this.behind = 0;
        break;
      }
    }
  }

  private drive(): void {
    const { cols, rows, height } = this;
    const span = HEIGHT_CAP - HEIGHT_KNEE;
    let keep = 0;
    for (let s = 0; s < this.sources.length; s++) {
      const src = this.sources[s];
      if (src.delay > 0) {
        src.delay -= WAVE_STEP;
        this.sources[keep++] = src;
        continue;
      }
      const env = Math.sin((Math.PI * src.time) / src.duration);
      const rate = Math.cos(TAU * src.freq * src.time) * TAU * SOURCE_FREQ;
      const gain = SOURCE_AMPLITUDE * src.amp * env * rate * WAVE_STEP;
      const inv2r2 = 1 / (2 * src.radius * src.radius);
      const rc = Math.ceil((src.radius * 3) / CELL_W);
      const rr = Math.ceil((src.radius * 3) / CELL_H);
      const r0 = Math.max(0, src.row - rr);
      const r1 = Math.min(rows - 1, src.row + rr);
      const c0 = Math.max(0, src.col - rc);
      const c1 = Math.min(cols - 1, src.col + rc);
      if (r0 < this.actR0) this.actR0 = r0;
      if (r1 > this.actR1) this.actR1 = r1;
      if (c0 < this.actC0) this.actC0 = c0;
      if (c1 > this.actC1) this.actC1 = c1;
      const rL = r1 - r0 + 1;
      const cL = c1 - c0 + 1;
      if (rL > this.rExp.length) this.rExp = new Float64Array(rL);
      if (cL > this.cExp.length) this.cExp = new Float64Array(cL);
      for (let r = r0; r <= r1; r++) {
        const dy = (r - src.row) * CELL_H;
        this.rExp[r - r0] = Math.exp(-(dy * dy) * inv2r2);
      }
      for (let c = c0; c <= c1; c++) {
        const dx = (c - src.col) * CELL_W;
        this.cExp[c - c0] = Math.exp(-(dx * dx) * inv2r2);
      }
      for (let r = r0; r <= r1; r++) {
        const rG = gain * this.rExp[r - r0];
        const base = r * cols;
        for (let c = c0; c <= c1; c++) {
          const idx = base + c;
          let v = height[idx] + rG * this.cExp[c - c0];
          const av = v < 0 ? -v : v;
          if (av > HEIGHT_KNEE) v = (v < 0 ? -1 : 1) * (HEIGHT_KNEE + span * Math.tanh((av - HEIGHT_KNEE) / span));
          height[idx] = v;
        }
      }
      src.time += WAVE_STEP;
      if (src.time < src.duration) this.sources[keep++] = src;
    }
    this.sources.length = keep;
  }

  private stepOnce(invW2: number, invH2: number, loadDecay: number, wakeLoadDecay: number): void {
    const { cols, rows, height, velocity, speedSquared, damping } = this;
    let peak = 0;
    if (this.actC0 <= this.actC1 && this.actR0 <= this.actR1) {
      const rStart = Math.max(0, this.actR0 - 1);
      const rEnd = Math.min(rows - 1, this.actR1 + 1);
      const cStart = Math.max(0, this.actC0 - 1);
      const cEnd = Math.min(cols - 1, this.actC1 + 1);
      const decayMul = 1 - 0.35 * WAVE_STEP;
      for (let r = rStart; r <= rEnd; r++) {
        const base = r * cols;
        const hasUp = r > 0;
        const hasDn = r < rows - 1;
        for (let c = cStart; c <= cEnd; c++) {
          const idx = base + c;
          const h = height[idx];
          const l = c > 0 ? height[idx - 1] : h;
          const ri = c < cols - 1 ? height[idx + 1] : h;
          const u = hasUp ? height[idx - cols] : h;
          const d = hasDn ? height[idx + cols] : h;
          const lap = (l + ri - 2 * h) * invW2 + (u + d - 2 * h) * invH2;
          velocity[idx] += (speedSquared[idx] * lap - damping[idx] * velocity[idx]) * WAVE_STEP;
        }
      }
      let nC0 = cols;
      let nC1 = -1;
      let nR0 = rows;
      let nR1 = -1;
      for (let r = rStart; r <= rEnd; r++) {
        const base = r * cols;
        for (let c = cStart; c <= cEnd; c++) {
          const idx = base + c;
          const vel = velocity[idx];
          const h = (height[idx] + vel * WAVE_STEP) * decayMul;
          const ah = h < 0 ? -h : h;
          const av = vel < 0 ? -vel : vel;
          if (ah > peak) peak = ah;
          if (ah > 1e-5 || av > 5e-5) {
            height[idx] = h;
            if (c < nC0) nC0 = c;
            if (c > nC1) nC1 = c;
            if (r < nR0) nR0 = r;
            if (r > nR1) nR1 = r;
          } else if (h !== 0 || vel !== 0) {
            height[idx] = 0;
            velocity[idx] = 0;
          }
        }
      }
      this.actC0 = nC0;
      this.actC1 = nC1;
      this.actR0 = nR0;
      this.actR1 = nR1;
    }

    this.drive();
    if (peak === 0 && this.actC0 <= this.actC1) {
      for (let r = this.actR0; r <= this.actR1; r++) {
        const base = r * cols;
        for (let c = this.actC0; c <= this.actC1; c++) {
          const ah = Math.abs(height[base + c]);
          if (ah > peak) peak = ah;
        }
      }
    }

    this.load *= loadDecay;
    this.wakeLoad *= wakeLoadDecay;
    this.moving = this.sources.length > 0 || peak > REST_HEIGHT;
    if (!this.moving) {
      if (this.actC0 <= this.actC1 && this.actR0 <= this.actR1) {
        for (let r = this.actR0; r <= this.actR1; r++) {
          const s = r * cols + this.actC0;
          const e = r * cols + this.actC1 + 1;
          height.fill(0, s, e);
          velocity.fill(0, s, e);
        }
      } else {
        height.fill(0);
        velocity.fill(0);
      }
      speedSquared.fill(0);
      this.load = 0;
      this.wakeLoad = 0;
      this.baseSpeedPrimed = false;
      this.actC0 = cols;
      this.actC1 = -1;
      this.actR0 = rows;
      this.actR1 = -1;
    }
  }
}

interface NebulaLobe {
  x: number;
  y: number;
  radius: number;
  strength: number;
  hue: number;
}

const NEBULA_PHASES = [0.35, 2.45, 4.55];
const NEBULA_ANGLES = [2.85, 0.52, 4.62];
const NEBULA_HUES = [0.04, 0.54, 0.80];
const NEBULA_PERIODS = [8.4, 10.8, 12.8];

function updateNebula(seconds: number, width: number, height: number, still: boolean, out: NebulaLobe[]): void {
  const t = still ? 2.4 : seconds;
  const diag = Math.hypot(width, height);
  for (let i = 0; i < 3; i++) {
    const raw = 0.5 + 0.5 * Math.sin((TAU * t) / NEBULA_PERIODS[i] + NEBULA_PHASES[i]);
    const env = raw * raw * (3 - 2 * raw);
    const strength = still ? 0.34 : 0.08 + 0.92 * Math.pow(env, 1.25);
    const dir = i === 1 ? -1 : 1;
    const ang = NEBULA_ANGLES[i] + 0.52 * Math.sin(t * (0.13 + i * 0.023) + i * 1.7) + dir * t * (0.045 + i * 0.006);
    const ringR = 0.34 + 0.045 * Math.cos(t * (0.11 + i * 0.019) + i * 1.1);
    const lobe = out[i];
    lobe.x = (0.5 + ringR * 1.06 * Math.cos(ang)) * width;
    lobe.y = (0.5 + ringR * 0.92 * Math.sin(ang)) * height;
    lobe.radius = diag * (0.29 + 0.06 * strength);
    lobe.strength = strength;
    const hue = NEBULA_HUES[i] + 0.14 * Math.sin(t * 0.09 + i * 2.1);
    lobe.hue = hue - Math.floor(hue);
  }
}

function glyphChar(col: number, row: number, tick: number): string {
  const isDigit = hash2(col * 7 + tick * 13, row * 11 + tick * 3) < 0.3;
  const pick = hash2(col * 131 + tick, row * 197 + tick * 7);
  const idx = isDigit ? Math.floor(pick * DIGITS.length) : DIGITS.length + Math.floor(pick * LETTERS.length);
  return GLYPHS[idx] ?? '0';
}

const MAX_GLYPH_PIXELS = 4_000_000;
const MAX_GLYPH_SIDE = 3200;

export function clampCanvasDpr(cssW: number, cssH: number, rawDpr: number): number {
  const safeDpr = Math.min(Math.max(rawDpr || 1, 1), 2);
  if (cssW <= 0 || cssH <= 0) return safeDpr;
  const bySide = Math.min(MAX_GLYPH_SIDE / cssW, MAX_GLYPH_SIDE / cssH);
  const byArea = Math.sqrt(MAX_GLYPH_PIXELS / (cssW * cssH));
  return Math.max(0.1, Math.min(safeDpr, bySide, byArea));
}

export interface MountRippleOptions {
  fullscreen?: boolean;
  visualMode?: PrismVisualMode;
}

export function mountPrismRipple(container: HTMLElement = document.body, options: MountRippleOptions = {}): PrismRippleController {
  const host = document.createElement('div');
  host.className = options.fullscreen ? 'prism-backdrop is-fullscreen' : 'prism-backdrop';
  host.setAttribute('aria-hidden', 'true');
  const glyphCanvas = document.createElement('canvas');
  glyphCanvas.className = 'prism-glyph-canvas';
  host.append(glyphCanvas);
  container.prepend(host);

  const glyphCtx = glyphCanvas.getContext('2d');
  if (!glyphCtx) {
    let fallbackActive = false;
    let fallbackMode: PrismVisualMode = options.visualMode ?? 'full';
    const syncFallback = () => {
      const enabled = fallbackActive && fallbackMode !== 'off';
      host.classList.toggle('is-active', enabled);
      document.body.classList.toggle('has-prism-backdrop', enabled);
    };
    return {
      setActive(next: boolean) { fallbackActive = next; syncFallback(); },
      setVisualMode(mode: PrismVisualMode) { fallbackMode = mode; syncFallback(); },
      refreshTheme() {},
      pulseAt() {},
      dispose() { host.remove(); document.body.classList.remove('has-prism-backdrop'); },
    };
  }

  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  let active = false;
  let visualMode: PrismVisualMode = options.visualMode ?? 'full';
  let disposed = false;
  let rafId = 0;
  let width = 0;
  let height = 0;
  let cols = 0;
  let rows = 0;
  let dpr = 1;
  let dark = true;
  let inkRgb: RGB = [146, 148, 156];
  let waveRgb: RGB = [214, 218, 228];

  let waves = new WaveField(0, 0);
  let patch = new Float32Array(0);
  let edge = new Float32Array(0);
  let breathPhase = new Float32Array(0);
  let glowTrail = new Float32Array(0);
  let hasGlow = false;
  let lastFrameMs = 0;
  let lastMoveMs = 0;
  let lastMoveX = -9999;
  let lastMoveY = -9999;
  let moveCarry = 0;
  let pointerX = -9999;
  let pointerY = -9999;
  let pointerStrength = 0;
  let pointerActive = false;
  let startMs = performance.now();
  const lobes: NebulaLobe[] = [
    { x: 0, y: 0, radius: 1, strength: 0, hue: 0 },
    { x: 0, y: 0, radius: 1, strength: 0, hue: 0 },
    { x: 0, y: 0, radius: 1, strength: 0, hue: 0 },
  ];
  const scratchRgb2: RGB = [0, 0, 0];

  function isEnabled(): boolean {
    return active && visualMode !== 'off';
  }

  function isStill(): boolean {
    return visualMode === 'static' || Boolean(reducedMotion?.matches);
  }

  function readThemeTokens(): void {
    dark = document.documentElement.dataset.theme !== 'light';
    const cs = getComputedStyle(document.documentElement);
    inkRgb = parseCssColorToRgb(cs.getPropertyValue('--ripple-ink')) ?? (dark ? [146, 148, 156] : [85, 102, 130]);
    waveRgb = parseCssColorToRgb(cs.getPropertyValue('--ripple-wave')) ?? (dark ? [214, 218, 228] : [37, 99, 235]);
  }

  let resizeTimer = 0;

  function releaseBuffers(): void {
    glyphCanvas.width = 0;
    glyphCanvas.height = 0;
    width = 0;
    height = 0;
    cols = 0;
    rows = 0;
    waves = new WaveField(0, 0);
    patch = new Float32Array(0);
    edge = new Float32Array(0);
    breathPhase = new Float32Array(0);
    glowTrail = new Float32Array(0);
    hasGlow = false;
  }

  function layout(): void {
    try {
      const rect = host.getBoundingClientRect();
      const nextW = Math.max(0, Math.round(rect.width));
      const nextH = Math.max(0, Math.round(rect.height));
      if (nextW === 0 || nextH === 0) return;
      const nextDpr = clampCanvasDpr(nextW, nextH, window.devicePixelRatio || 1);
      if (nextW === width && nextH === height && Math.abs(nextDpr - dpr) < 0.01) return;
      width = nextW;
      height = nextH;
      dpr = nextDpr;
      cols = Math.ceil(width / CELL_W);
      rows = Math.ceil(height / CELL_H);

      glyphCanvas.width = Math.max(1, Math.round(width * dpr));
      glyphCanvas.height = Math.max(1, Math.round(height * dpr));

      const n = cols * rows;
      waves = new WaveField(cols, rows);
      patch = new Float32Array(n);
      edge = new Float32Array(n);
      breathPhase = new Float32Array(n);
      glowTrail = new Float32Array(n);
      hasGlow = false;

      const fCols = Math.max(1, cols * 0.05);
      const fRows = Math.max(1, rows * 0.05);
      for (let r = 0; r < rows; r++) {
        const y = r * CELL_H + CELL_H * 0.5;
        const ey = smoothstep((Math.min(r, rows - 1 - r) + 0.5) / fRows);
        const base = r * cols;
        for (let c = 0; c < cols; c++) {
          const x = c * CELL_W + CELL_W * 0.5;
          const ex = smoothstep((Math.min(c, cols - 1 - c) + 0.5) / fCols);
          const idx = base + c;
          edge[idx] = ex * ey;
          const pn = fractalNoise(x / 60 + 31, y / 60 + 17);
          patch[idx] = 0.32 + 0.68 * smoothstep((pn - 0.35) / 0.3);
          breathPhase[idx] = fractalNoise(x / 280 + 53, y / 280 + 71) * TAU * 1.7;
        }
      }
      triggerIntroRipple();
    } catch {
      releaseBuffers();
      stop();
    }
  }

  function triggerIntroRipple(): void {
    if (cols <= 0 || rows <= 0 || isStill()) return;
    const baseRow = Math.max(0, rows - 2 - Math.min(3, Math.floor(rows * 0.08)));
    waves.disturb(Math.round(cols * 0.5), baseRow, 0.72, 36, 0.32, SOURCE_FREQ, 0);
  }

  function drawGlyphs(nowMs: number, dtSec: number): void {
    const ctx = glyphCtx!;
    const still = isStill();
    const seconds = (nowMs - startMs) / 1000;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (cols <= 0 || rows <= 0) return;

    if (!still) waves.advance(dtSec);
    updateNebula(seconds, width, height, still, lobes);

    const tick = still ? 0 : Math.floor(seconds * 2);
    const driftPx = still ? 0 : seconds * 8;
    const breathW = still ? 0 : (TAU * seconds) / 10.5;
    const idleBase = dark ? 0.145 : 0.165;
    const trailDecay = still ? 0 : Math.exp(-dtSec / GLOW_DECAY);
    const waveHeights = waves.height;
    const hasWave = !still && waves.active();
    const inv2W = 1 / (2 * CELL_W);
    const inv2H = 1 / (2 * CELL_H);
    const bandScale = 3 / TAU;

    ctx.font = `500 ${FONT_SIZE}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const auraRadius = 210;
    const auraR2 = auraRadius * auraRadius;
    const useAura = !still && pointerStrength > 0.01;
    let peakGlow = 0;

    for (let r = 0; r < rows; r++) {
      const cy = r * CELL_H + CELL_H * 0.5;
      const rowBase = r * cols;
      const hasUp = r > 0;
      const hasDn = r < rows - 1;
      for (let c = 0; c < cols; c++) {
        const idx = rowBase + c;
        const ed = edge[idx];
        if (ed <= 0.01) continue;
        const cx = c * CELL_W + CELL_W * 0.5;

        const here = hasWave ? waveHeights[idx] : 0;
        const strength = here === 0 ? 0 : Math.tanh(WAVE_GAIN * (here < 0 ? -here : here));

        let gt = glowTrail[idx] * trailDecay;
        if (strength > gt) gt = strength;
        if (gt < 0.012) gt = 0;
        glowTrail[idx] = gt;
        if (gt > peakGlow) peakGlow = gt;

        const cNoise = fractalNoise((cx + driftPx) / 105, cy / 105);
        const cloud = 0.24 + 0.76 * smoothstep((cNoise - 0.48) / 0.24);
        const breath = 1 - 0.22 * (0.5 + 0.5 * Math.sin(breathW + breathPhase[idx]));

        let alpha = idleBase * patch[idx] * cloud * breath;
        let wMix = 0;
        let prismAmt = 0;
        let prismHue = 0;

        // 3-lobe 柔和星云光晕
        let nebW = 0;
        let nebHue = 0;
        for (let i = 0; i < 3; i++) {
          const lb = lobes[i];
          const dx = cx - lb.x;
          const dy = cy - lb.y;
          const d2 = dx * dx + dy * dy;
          const lr2 = lb.radius * lb.radius;
          if (d2 < lr2) {
            const u = 1 - Math.sqrt(d2) / lb.radius;
            const s = u * u * (3 - 2 * u) * lb.strength;
            if (s > nebW) {
              nebW = s;
              nebHue = lb.hue;
            }
          }
        }
        if (nebW > 0.01) {
          alpha += nebW * (dark ? 0.12 : 0.10);
          prismAmt = Math.max(prismAmt, nebW * 0.36);
          prismHue = nebHue;
        }

        // 鼠标柔和光环
        if (useAura) {
          const dx = cx - pointerX;
          const dy = cy - pointerY;
          const d2 = dx * dx + dy * dy;
          if (d2 < auraR2) {
            const rn = Math.sqrt(d2) / auraRadius;
            const u = 1 - rn;
            const s = u * u * (3 - 2 * u) * pointerStrength;
            alpha += s * (dark ? 0.18 : 0.14);
            wMix = Math.max(wMix, s * 0.45);
            if (s * 0.55 > prismAmt) {
              prismAmt = s * 0.55;
              prismHue = Math.atan2(dy, dx) / TAU + 0.5 - rn * 0.4 + seconds * 0.12;
            }
          }
        }

        // 同心水纹波峰/波谷与径向波前棱镜色散（锐利突出环状波前，不把波谷糊平）
        if (strength > 0.01 || gt > 0.01) {
          const waveCap = dark ? 0.78 : 0.68;
          const rawRatio = (patch[idx] * (gt * 0.18 + strength * 0.92)) / waveCap;
          alpha += waveCap * Math.tanh(rawRatio);
          wMix = Math.max(wMix, Math.min(1, Math.max(strength * 1.15, gt * 0.28)));

          const hl = c > 0 ? waveHeights[idx - 1] : here;
          const hr = c < cols - 1 ? waveHeights[idx + 1] : here;
          const hu = hasUp ? waveHeights[idx - cols] : here;
          const hd = hasDn ? waveHeights[idx + cols] : here;
          const gx = (hr - hl) * inv2W;
          const gy = (hd - hu) * inv2H;
          const slope = Math.hypot(gx, gy) * 60;
          const crest = Math.max(strength * 0.85, slope);
          if (crest > 0.18) {
            const wavePrism = smoothstep((crest - 0.18) / 0.82) * 0.82;
            if (wavePrism > prismAmt) {
              prismAmt = wavePrism;
              prismHue = Math.atan2(gy, gx + 1e-6) * bandScale + Math.tanh(here * 2.4) * 0.3;
            }
          }
        }

        alpha *= ed;
        if (alpha < 0.022) continue;

        let cr = inkRgb[0] + (waveRgb[0] - inkRgb[0]) * wMix;
        let cg = inkRgb[1] + (waveRgb[1] - inkRgb[1]) * wMix;
        let cb = inkRgb[2] + (waveRgb[2] - inkRgb[2]) * wMix;
        if (prismAmt > 0.04) {
          sampleSpectrum(prismHue, dark, scratchRgb2);
          const mix = Math.min(0.82, prismAmt);
          cr += (scratchRgb2[0] - cr) * mix;
          cg += (scratchRgb2[1] - cg) * mix;
          cb += (scratchRgb2[2] - cb) * mix;
        }

        ctx.fillStyle = `rgba(${Math.round(cr)},${Math.round(cg)},${Math.round(cb)},${alpha.toFixed(3)})`;
        ctx.fillText(glyphChar(c, r, tick), cx, cy);
      }
    }
    hasGlow = peakGlow > 0.012;
  }

  function renderFrame(nowMs: number): void {
    rafId = 0;
    if (disposed || !isEnabled() || document.hidden || width <= 0 || height <= 0) return;
    const still = isStill();
    const rippling = waves.active() || hasGlow;
    // 水纹展开期满帧渲染保证丝滑；仅有鼠标光环时约 30fps，静止星云呼吸约 16fps 省电。
    const minGap = rippling ? 0 : pointerStrength > 0.05 ? 32 : 64;
    if (lastFrameMs > 0 && minGap > 0 && nowMs - lastFrameMs < minGap && !still) {
      rafId = requestAnimationFrame(renderFrame);
      return;
    }
    const dtSec = lastFrameMs > 0 ? Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000)) : 0.016;
    lastFrameMs = nowMs;

    if (pointerActive && !still) {
      pointerStrength = Math.min(1, pointerStrength + dtSec * 5);
    } else if (pointerStrength > 0) {
      pointerStrength = Math.max(0, pointerStrength - dtSec * 2.2);
    }

    try {
      drawGlyphs(nowMs, dtSec);
    } catch {
      releaseBuffers();
      stop();
      return;
    }

    if (!still) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function schedule(): void {
    if (disposed || !isEnabled() || document.hidden || width <= 0 || height <= 0) return;
    if (!rafId) {
      lastFrameMs = 0;
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function stop(): void {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function syncActiveState(): void {
    const enabled = isEnabled();
    host.classList.toggle('is-active', enabled);
    document.body.classList.toggle('has-prism-backdrop', enabled);
    if (enabled) {
      readThemeTokens();
      layout();
      if (isStill()) {
        stop();
        try { drawGlyphs(performance.now(), 0); } catch { releaseBuffers(); }
      } else {
        schedule();
      }
    } else {
      if (resizeTimer) { clearTimeout(resizeTimer); resizeTimer = 0; }
      stop();
      releaseBuffers();
    }
  }

  function localPoint(clientX: number, clientY: number): [number, number] | null {
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return null;
    return [x, y];
  }

  const onPointerMove = (event: PointerEvent) => {
    if (!isEnabled() || isStill()) return;
    const pt = localPoint(event.clientX, event.clientY);
    if (!pt) {
      pointerActive = false;
      lastMoveX = -9999;
      lastMoveY = -9999;
      moveCarry = 0;
      return;
    }
    pointerX = pt[0];
    pointerY = pt[1];
    pointerActive = true;
    const now = performance.now();
    if (lastMoveX > -9000) {
      const dist = Math.hypot(pt[0] - lastMoveX, pt[1] - lastMoveY);
      const dt = Math.max(0.008, (now - lastMoveMs) / 1000);
      const speed = dist / dt;
      if (speed >= 260) {
        moveCarry += dist;
        if (moveCarry >= 44) {
          moveCarry = Math.min(20, moveCarry - 44);
          waves.skimmer(pt[0] / CELL_W, pt[1] / CELL_H, Math.min(1, Math.max(0.08, (speed - 260) / 1800)));
        }
      } else {
        moveCarry *= 0.85;
      }
    }
    lastMoveX = pt[0];
    lastMoveY = pt[1];
    lastMoveMs = now;
    schedule();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || !isEnabled() || isStill()) return;
    if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea, label, summary, dialog, .sidebar, .mobile-header')) return;
    const pt = localPoint(event.clientX, event.clientY);
    if (!pt) return;
    waves.disturb(pt[0] / CELL_W, pt[1] / CELL_H, 1.15, SOURCE_RADIUS, 2 / SOURCE_FREQ, SOURCE_FREQ, 0);
    schedule();
  };

  const onPointerLeave = () => {
    pointerActive = false;
    lastMoveX = -9999;
    lastMoveY = -9999;
    moveCarry = 0;
  };

  const onVisibility = () => {
    if (document.hidden) stop();
    else if (isEnabled()) {
      if (isStill()) {
        try { drawGlyphs(performance.now(), 0); } catch { releaseBuffers(); }
      } else {
        schedule();
      }
    }
  };

  const onMotionChange = () => {
    stop();
    if (isEnabled()) {
      if (isStill()) {
        try { drawGlyphs(performance.now(), 0); } catch { releaseBuffers(); }
      } else {
        schedule();
      }
    }
  };

  const onResize = () => {
    if (!isEnabled() || disposed) return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeTimer = 0;
      if (!isEnabled() || disposed) return;
      layout();
      if (isStill()) {
        try { drawGlyphs(performance.now(), 0); } catch { releaseBuffers(); }
      } else {
        schedule();
      }
    }, 120);
  };
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
  ro?.observe(host);

  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerdown', onPointerDown, { passive: true });
  window.addEventListener('pointerleave', onPointerLeave, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  reducedMotion?.addEventListener?.('change', onMotionChange);

  readThemeTokens();

  return {
    setActive(next: boolean) {
      if (disposed || active === next) return;
      active = next;
      syncActiveState();
    },
    setVisualMode(mode: PrismVisualMode) {
      if (disposed || visualMode === mode) return;
      visualMode = mode;
      syncActiveState();
    },
    refreshTheme() {
      if (disposed) return;
      readThemeTokens();
      if (isEnabled()) {
        if (width === 0 || height === 0) layout();
        if (isStill()) {
          try { drawGlyphs(performance.now(), 0); } catch { releaseBuffers(); }
        } else {
          schedule();
        }
      }
    },
    pulseAt(clientX: number, clientY: number, strength = 1.25) {
      if (disposed || !isEnabled() || isStill()) return;
      const pt = localPoint(clientX, clientY);
      if (!pt) return;
      waves.disturb(pt[0] / CELL_W, pt[1] / CELL_H, strength, SOURCE_RADIUS, 2 / SOURCE_FREQ, SOURCE_FREQ, 0);
      schedule();
    },
    dispose() {
      disposed = true;
      if (resizeTimer) { clearTimeout(resizeTimer); resizeTimer = 0; }
      stop();
      releaseBuffers();
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerleave', onPointerLeave);
      document.removeEventListener('visibilitychange', onVisibility);
      reducedMotion?.removeEventListener?.('change', onMotionChange);
      document.body.classList.remove('has-prism-backdrop');
      host.remove();
    },
  };
}
