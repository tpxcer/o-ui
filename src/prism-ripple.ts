// 首页字符波与底部地平线光晕（参考 tpxcer/obsidian-prism 的深空黑曜 / 白昼冷晶光学风格，独立轻量实现）。
// 仅在首页激活，离开首页或标签页隐藏时自动停帧休眠；遵循 prefers-reduced-motion 静态降级。
import './prism-ripple.css';

const DIGITS = '0123456789';
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const GLYPHS = DIGITS + LETTERS;
const CELL_W = 8;
const CELL_H = 16;
const FONT_SIZE = 10;
const TAU = Math.PI * 2;
const WAVE_STEP = 1 / 240;
const MAX_ADVANCE = 0.04;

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
}

export class WaveField {
  readonly cols: number;
  readonly rows: number;
  readonly height: Float32Array;
  private readonly velocity: Float32Array;
  private readonly damping: Float32Array;
  private readonly sources: WaveSource[] = [];
  private behind = 0;
  private moving = false;

  constructor(cols: number, rows: number) {
    this.cols = Math.max(0, Math.floor(cols));
    this.rows = Math.max(0, Math.floor(rows));
    const n = this.cols * this.rows;
    this.height = new Float32Array(n);
    this.velocity = new Float32Array(n);
    this.damping = new Float32Array(n);
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const edge = Math.min(c, r, this.cols - 1 - c, this.rows - 1 - r);
        const border = Math.max(0, 1 - edge / 5);
        this.damping[r * this.cols + c] = 1.65 + border * border * 10;
      }
    }
  }

  active(): boolean {
    return this.moving;
  }

  disturb(col: number, row: number, amp = 1.15, radius = 38, duration = 0.42, freq = 5.4, delay = 0): void {
    if (this.cols <= 0 || this.rows <= 0) return;
    const c = Math.max(0, Math.min(this.cols - 1, Math.floor(col)));
    const r = Math.max(0, Math.min(this.rows - 1, Math.floor(row)));
    if (this.sources.length >= 18) this.sources.shift();
    this.sources.push({ col: c, row: r, time: 0, delay, duration, radius, amp, freq });
    this.moving = true;
  }

  advance(dtSec: number): void {
    if (!this.moving || this.cols <= 0 || this.rows <= 0) return;
    this.behind = Math.min(this.behind + Math.min(dtSec, MAX_ADVANCE), MAX_ADVANCE * 1.5);
    const invW2 = 1 / (CELL_W * CELL_W);
    const invH2 = 1 / (CELL_H * CELL_H);
    const speedSq = 280 * 280;
    let steps = 0;
    while (this.behind >= WAVE_STEP && steps < 10) {
      this.stepOnce(invW2, invH2, speedSq);
      this.behind -= WAVE_STEP;
      steps += 1;
    }
  }

  private stepOnce(invW2: number, invH2: number, speedSq: number): void {
    const { cols, rows, height, velocity, damping } = this;
    const decay = 1 - 0.5 * WAVE_STEP;
    for (let r = 0; r < rows; r++) {
      const base = r * cols;
      const hasUp = r > 0;
      const hasDn = r < rows - 1;
      for (let c = 0; c < cols; c++) {
        const idx = base + c;
        const h = height[idx];
        const l = c > 0 ? height[idx - 1] : h;
        const ri = c < cols - 1 ? height[idx + 1] : h;
        const u = hasUp ? height[idx - cols] : h;
        const d = hasDn ? height[idx + cols] : h;
        const lap = (l + ri - 2 * h) * invW2 + (u + d - 2 * h) * invH2;
        velocity[idx] += (speedSq * lap - damping[idx] * velocity[idx]) * WAVE_STEP;
      }
    }
    let peak = 0;
    for (let i = 0; i < height.length; i++) {
      const v = velocity[i];
      const h = (height[i] + v * WAVE_STEP) * decay;
      const ah = Math.abs(h);
      if (ah > peak) peak = ah;
      if (ah > 1e-4 || Math.abs(v) > 5e-4) {
        height[i] = h;
      } else {
        height[i] = 0;
        velocity[i] = 0;
      }
    }
    let keep = 0;
    for (let s = 0; s < this.sources.length; s++) {
      const src = this.sources[s];
      if (src.delay > 0) {
        src.delay -= WAVE_STEP;
        this.sources[keep++] = src;
        continue;
      }
      const env = Math.sin((Math.PI * src.time) / src.duration);
      const rate = Math.cos(TAU * src.freq * src.time) * TAU * src.freq;
      const gain = src.amp * env * rate * WAVE_STEP * 0.65;
      const inv2r2 = 1 / (2 * src.radius * src.radius);
      const rc = Math.ceil((src.radius * 2.5) / CELL_W);
      const rr = Math.ceil((src.radius * 2.5) / CELL_H);
      const r0 = Math.max(0, src.row - rr);
      const r1 = Math.min(rows - 1, src.row + rr);
      const c0 = Math.max(0, src.col - rc);
      const c1 = Math.min(cols - 1, src.col + rc);
      for (let r = r0; r <= r1; r++) {
        const dy = (r - src.row) * CELL_H;
        const ry = Math.exp(-(dy * dy) * inv2r2);
        const base = r * cols;
        for (let c = c0; c <= c1; c++) {
          const dx = (c - src.col) * CELL_W;
          const idx = base + c;
          const next = height[idx] + gain * ry * Math.exp(-(dx * dx) * inv2r2);
          height[idx] = Math.max(-1.4, Math.min(1.4, next));
          const an = Math.abs(height[idx]);
          if (an > peak) peak = an;
        }
      }
      src.time += WAVE_STEP;
      if (src.time < src.duration) this.sources[keep++] = src;
    }
    this.sources.length = keep;
    this.moving = this.sources.length > 0 || peak > 0.004;
    if (!this.moving) {
      height.fill(0);
      velocity.fill(0);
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

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x11223344]).buffer)[0] === 0x44;

const MAX_GLYPH_PIXELS = 4_000_000;
const MAX_GLYPH_SIDE = 3200;

export function clampCanvasDpr(cssW: number, cssH: number, rawDpr: number): number {
  const safeDpr = Math.min(Math.max(rawDpr || 1, 1), 2);
  if (cssW <= 0 || cssH <= 0) return safeDpr;
  const bySide = Math.min(MAX_GLYPH_SIDE / cssW, MAX_GLYPH_SIDE / cssH);
  const byArea = Math.sqrt(MAX_GLYPH_PIXELS / (cssW * cssH));
  return Math.max(0.5, Math.min(safeDpr, bySide, byArea));
}

export interface MountRippleOptions {
  fullscreen?: boolean;
}

export function mountPrismRipple(container: HTMLElement = document.body, options: MountRippleOptions = {}): PrismRippleController {
  const host = document.createElement('div');
  host.className = options.fullscreen ? 'prism-backdrop is-fullscreen' : 'prism-backdrop';
  host.setAttribute('aria-hidden', 'true');
  const horizonCanvas = document.createElement('canvas');
  horizonCanvas.className = 'prism-horizon-canvas';
  const glyphCanvas = document.createElement('canvas');
  glyphCanvas.className = 'prism-glyph-canvas';
  host.append(horizonCanvas, glyphCanvas);
  container.prepend(host);

  const horizonCtx = horizonCanvas.getContext('2d');
  const glyphCtx = glyphCanvas.getContext('2d');
  if (!horizonCtx || !glyphCtx) {
    return {
      setActive(active: boolean) {
        host.classList.toggle('is-active', active);
        document.body.classList.toggle('has-prism-backdrop', active);
      },
      refreshTheme() {},
      pulseAt() {},
      dispose() { host.remove(); document.body.classList.remove('has-prism-backdrop'); },
    };
  }

  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  let active = false;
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
  let horizonImg: ImageData | null = null;
  let horizonPixels: Uint32Array | null = null;
  let lastFrameMs = 0;
  let lastHorizonMs = 0;
  let lastMoveMs = 0;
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
  const scratchRgb: RGB = [0, 0, 0];
  const scratchRgb2: RGB = [0, 0, 0];

  function isStill(): boolean {
    return Boolean(reducedMotion?.matches);
  }

  function readThemeTokens(): void {
    dark = document.documentElement.dataset.theme !== 'light';
    const cs = getComputedStyle(document.documentElement);
    inkRgb = parseCssColorToRgb(cs.getPropertyValue('--ripple-ink')) ?? (dark ? [146, 148, 156] : [85, 102, 130]);
    waveRgb = parseCssColorToRgb(cs.getPropertyValue('--ripple-wave')) ?? (dark ? [214, 218, 228] : [37, 99, 235]);
  }

  let resizeTimer = 0;

  function releaseBuffers(): void {
    horizonCanvas.width = 0;
    horizonCanvas.height = 0;
    glyphCanvas.width = 0;
    glyphCanvas.height = 0;
    horizonImg = null;
    horizonPixels = null;
    width = 0;
    height = 0;
    cols = 0;
    rows = 0;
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

      // 底部地平线光晕按适中像素分辨率绘制后平滑放大，保证柔滑且低开销。
      const hScale = Math.min(0.55, 560 / Math.max(width, 1));
      const hw = Math.max(120, Math.min(560, Math.round(width * hScale)));
      const hh = Math.max(80, Math.min(360, Math.round(height * hScale)));
      horizonCanvas.width = hw;
      horizonCanvas.height = hh;
      horizonImg = horizonCtx!.createImageData(hw, hh);
      horizonPixels = new Uint32Array(horizonImg.data.buffer);

      const n = cols * rows;
      waves = new WaveField(cols, rows);
      patch = new Float32Array(n);
      edge = new Float32Array(n);
      breathPhase = new Float32Array(n);
      glowTrail = new Float32Array(n);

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
      triggerTideSwell();
    } catch {
      // 画布分配异常时静默退回纯 CSS 底色，绝不阻断页面导航。
      releaseBuffers();
      stop();
    }
  }

  function triggerTideSwell(): void {
    if (cols <= 0 || rows <= 0 || isStill()) return;
    const baseRow = Math.max(0, rows - 2 - Math.min(3, Math.floor(rows * 0.08)));
    waves.disturb(Math.round(cols * 0.5), baseRow, 0.9, 44, 0.55, 3.2, 0);
    waves.disturb(Math.round(cols * 0.22), baseRow, 0.72, 36, 0.52, 3.0, 0.08);
    waves.disturb(Math.round(cols * 0.78), baseRow, 0.72, 36, 0.52, 3.0, 0.14);
  }

  function drawHorizon(timeSec: number): void {
    if (!horizonImg || !horizonPixels) return;
    const w = horizonImg.width;
    const h = horizonImg.height;
    horizonPixels.fill(0);
    const reach = 0.48;
    for (let py = 0; py < h; py++) {
      const uvY = 1 - py / h;
      const yNorm = uvY / reach;
      if (yNorm > 1.48) continue;
      const persp = 1 / (0.55 + uvY);
      const gyBase = height * Math.log(0.55 + uvY);
      const rowOff = py * w;
      for (let px = 0; px < w; px++) {
        const uvX = px / w;
        const cssX = uvX * width;
        const waveA = Math.sin(uvX * 5.2 - timeSec * 0.68);
        const waveB = Math.sin(uvX * 8.6 + timeSec * 0.46 + 1.4);
        const curtain = 0.5 + 0.32 * waveA + 0.18 * waveB;
        const jut = (valueNoise(cssX / 220 + timeSec * 0.18, timeSec * 0.11) - 0.5) * 0.68 + (waveA * 0.65 + waveB * 0.35) * 0.24;
        const hJut = Math.max(0, yNorm + 0.24 * jut);
        const edgeFade = uvX < 0.28 ? 0.36 + 0.64 * smoothstep(uvX / 0.28) : uvX > 0.72 ? 0.36 + 0.64 * smoothstep((1 - uvX) / 0.28) : 1;
        const gVal = Math.exp(-hJut * hJut * 4) * (0.78 + 0.42 * curtain) * edgeFade;
        const field = Math.min(1, gVal * 1.12);
        if (field < 0.01) continue;

        const mixSky = 0.5 + 0.5 * Math.sin(uvX * 3.2 + timeSec * 0.48);
        const pPhase = uvX * 1.15 - timeSec * 0.16 + 0.14 * yNorm;
        sampleSpectrum(pPhase, dark, scratchRgb);

        // 透视点阵波浪（与 hero-dark.webp / hero-light.webp 底部一致）
        const gx = (cssX - width * 0.5) * persp;
        const gy = gyBase + 10 * Math.sin(gx * 0.007 + timeSec * 0.42) - timeSec * 1.4;
        const cx = gx / 7 - Math.floor(gx / 7) - 0.5;
        const cy = gy / 7 - Math.floor(gy / 7) - 0.5;
        const dist = Math.hypot(cx, cy);
        const band = smoothstep((field - 0.22) / 0.26) * (1 - smoothstep((field - 0.74) / 0.26));

        let R: number, G: number, B: number, A: number;
        if (dark) {
          let baseR = 49 + 43 * mixSky;
          let baseG = 134 + 64 * mixSky;
          let baseB = 255 - 3 * mixSky;
          const wP = 0.24 * smoothstep((field - 0.06) / 0.36);
          baseR += (scratchRgb[0] - baseR) * wP;
          baseG += (scratchRgb[1] - baseG) * wP;
          baseB += (scratchRgb[2] - baseB) * wP;
          const dotA = dist < 0.27 ? (1 - smoothstep((dist - 0.12) / 0.15)) * band * 0.68 : 0;
          const fillA = field * 0.44;
          R = Math.min(255, Math.round(baseR + dotA * 76));
          G = Math.min(255, Math.round(baseG + dotA * 56));
          B = Math.min(255, Math.round(baseB + dotA * 24));
          A = Math.min(255, Math.round((fillA + dotA * (1 - fillA)) * 255));
        } else {
          const skyR = 37 + 19 * mixSky;
          const skyG = 110 + 79 * mixSky;
          const skyB = 242 + 6 * mixSky;
          const wP = 0.42 * smoothstep((field - 0.05) / 0.35);
          const baseR = skyR + (scratchRgb[0] - skyR) * wP;
          const baseG = skyG + (scratchRgb[1] - skyG) * wP;
          const baseB = skyB + (scratchRgb[2] - skyB) * wP;
          const fillA = Math.min(0.54, field * 0.46);
          const dotA = dist < 0.25 ? (1 - smoothstep((dist - 0.13) / 0.12)) * band * 0.56 : 0;
          R = Math.min(255, Math.round(baseR * 0.92));
          G = Math.min(255, Math.round(baseG * 0.92));
          B = Math.min(255, Math.round(baseB));
          A = Math.min(255, Math.round((fillA + dotA * (1 - fillA)) * 255));
        }
        if (A <= 1) continue;
        horizonPixels[rowOff + px] = LITTLE_ENDIAN
          ? ((A << 24) | (B << 16) | (G << 8) | R) >>> 0
          : ((R << 24) | (G << 16) | (B << 8) | A) >>> 0;
      }
    }
    horizonCtx!.putImageData(horizonImg, 0, 0);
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

    const tick = still ? 0 : Math.floor(seconds * 1.8);
    const driftPx = still ? 0 : seconds * 8;
    const breathW = still ? 0 : (TAU * seconds) / 10.5;
    const idleBase = dark ? 0.165 : 0.185;
    const trailDecay = Math.exp(-dtSec / 1.15);
    const waveHeights = waves.height;
    const hasWave = waves.active();

    ctx.font = `500 ${FONT_SIZE}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const auraRadius = 210;
    const auraR2 = auraRadius * auraRadius;
    const useAura = !still && pointerStrength > 0.01;

    for (let r = 0; r < rows; r++) {
      const cy = r * CELL_H + CELL_H * 0.5;
      const rowBase = r * cols;
      for (let c = 0; c < cols; c++) {
        const idx = rowBase + c;
        const cx = c * CELL_W + CELL_W * 0.5;
        const ed = edge[idx];
        if (ed <= 0.01) continue;

        let wh = 0;
        let slope = 0;
        if (hasWave) {
          wh = Math.min(1, Math.abs(waveHeights[idx]) * 3.2);
          const hl = c > 0 ? waveHeights[idx - 1] : waveHeights[idx];
          const hr = c < cols - 1 ? waveHeights[idx + 1] : waveHeights[idx];
          const hu = r > 0 ? waveHeights[idx - cols] : waveHeights[idx];
          const hd = r < rows - 1 ? waveHeights[idx + cols] : waveHeights[idx];
          slope = Math.min(1, Math.hypot(hr - hl, hd - hu) * 4.5);
        }

        let gt = glowTrail[idx] * trailDecay;
        if (wh > gt) gt = wh;
        glowTrail[idx] = gt > 0.008 ? gt : 0;

        const cNoise = fractalNoise((cx + driftPx) / 105, cy / 105);
        const cloud = 0.24 + 0.76 * smoothstep((cNoise - 0.48) / 0.24);
        const breath = 1 - 0.22 * (0.5 + 0.5 * Math.sin(breathW + breathPhase[idx]));

        let alpha = idleBase * patch[idx] * cloud * breath;
        let wMix = 0;
        let prismAmt = 0;
        let prismHue = 0;

        // 3-lobe 柔和星云光晕点亮字符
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
          alpha += nebW * (dark ? 0.14 : 0.12);
          prismAmt = Math.max(prismAmt, nebW * 0.42);
          prismHue = nebHue;
        }

        // 鼠标光环
        if (useAura) {
          const dx = cx - pointerX;
          const dy = cy - pointerY;
          const d2 = dx * dx + dy * dy;
          if (d2 < auraR2) {
            const rn = Math.sqrt(d2) / auraRadius;
            const u = 1 - rn;
            const s = u * u * (3 - 2 * u) * pointerStrength;
            alpha += s * (dark ? 0.24 : 0.18);
            wMix = Math.max(wMix, s * 0.55);
            if (s * 0.65 > prismAmt) {
              prismAmt = s * 0.65;
              prismHue = (Math.atan2(dy, dx) / TAU + 0.5 - rn * 0.4 + seconds * 0.12);
            }
          }
        }

        // 真实 2D 涟漪波浪与棱镜色散
        if (wh > 0.01 || gt > 0.01) {
          alpha = Math.min(dark ? 0.82 : 0.72, alpha + wh * 0.68 + gt * 0.22);
          wMix = Math.max(wMix, Math.min(1, wh * 1.15 + gt * 0.4));
          const wavePrism = Math.min(0.88, slope * 0.9 + wh * 0.5);
          if (wavePrism > prismAmt) {
            prismAmt = wavePrism;
            prismHue = (cx * 0.0022 + cy * 0.0014 - seconds * 0.18 + slope * 0.5);
          }
        }

        alpha *= ed;
        if (alpha < 0.025) continue;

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
  }

  function renderFrame(nowMs: number): void {
    rafId = 0;
    if (disposed || !active || document.hidden) return;
    const still = isStill();
    const busy = waves.active() || pointerStrength > 0.05;
    const minGap = busy ? 28 : 80;
    if (lastFrameMs > 0 && nowMs - lastFrameMs < minGap && !still) {
      rafId = requestAnimationFrame(renderFrame);
      return;
    }
    const dtSec = lastFrameMs > 0 ? Math.min(0.08, (nowMs - lastFrameMs) / 1000) : 0.016;
    lastFrameMs = nowMs;

    if (pointerActive) {
      pointerStrength = Math.min(1, pointerStrength + dtSec * 5);
    } else if (pointerStrength > 0) {
      pointerStrength = Math.max(0, pointerStrength - dtSec * 2.2);
    }

    const seconds = (nowMs - startMs) / 1000;
    const horizonGap = busy ? 55 : 110;
    try {
      if (still || nowMs - lastHorizonMs >= horizonGap) {
        drawHorizon(still ? 1.8 : seconds);
        lastHorizonMs = nowMs;
      }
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
    if (disposed || !active || document.hidden) return;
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

  function localPoint(clientX: number, clientY: number): [number, number] | null {
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return null;
    return [x, y];
  }

  const onPointerMove = (event: PointerEvent) => {
    if (!active || isStill()) return;
    const pt = localPoint(event.clientX, event.clientY);
    if (!pt) {
      pointerActive = false;
      return;
    }
    pointerX = pt[0];
    pointerY = pt[1];
    pointerActive = true;
    const now = performance.now();
    if (now - lastMoveMs > 90) {
      lastMoveMs = now;
      waves.disturb(pt[0] / CELL_W, pt[1] / CELL_H, 0.28, 22, 0.16, 6.2, 0);
    }
    schedule();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!active || isStill()) return;
    if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea, dialog, .sidebar, .mobile-header')) return;
    const pt = localPoint(event.clientX, event.clientY);
    if (!pt) return;
    waves.disturb(pt[0] / CELL_W, pt[1] / CELL_H, 1.25, 42, 0.45, 5.4, 0);
    schedule();
  };

  const onPointerLeave = () => {
    pointerActive = false;
  };

  const onVisibility = () => {
    if (document.hidden) stop();
    else if (active) {
      lastHorizonMs = 0;
      schedule();
    }
  };

  const onMotionChange = () => {
    stop();
    if (active) {
      lastHorizonMs = 0;
      schedule();
    }
  };

  const onResize = () => {
    if (!active || disposed) return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeTimer = 0;
      if (!active || disposed) return;
      layout();
      lastHorizonMs = 0;
      schedule();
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
      host.classList.toggle('is-active', active);
      document.body.classList.toggle('has-prism-backdrop', active);
      if (active) {
        readThemeTokens();
        layout();
        lastHorizonMs = 0;
        schedule();
      } else {
        if (resizeTimer) { clearTimeout(resizeTimer); resizeTimer = 0; }
        stop();
        releaseBuffers();
      }
    },
    refreshTheme() {
      if (disposed) return;
      readThemeTokens();
      lastHorizonMs = 0;
      if (active) {
        if (width === 0 || height === 0) layout();
        if (isStill()) {
          try {
            drawHorizon(1.8);
            drawGlyphs(performance.now(), 0);
          } catch { releaseBuffers(); }
        } else {
          schedule();
        }
      }
    },
    pulseAt(clientX: number, clientY: number, strength = 1.35) {
      if (disposed || !active || isStill()) return;
      const pt = localPoint(clientX, clientY);
      if (!pt) return;
      waves.disturb(pt[0] / CELL_W, pt[1] / CELL_H, strength, 46, 0.5, 5.2, 0);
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
