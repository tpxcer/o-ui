// 首页双像素小宠物（Clawd 暖橘小螃蟹 + Cat 鸢尾紫小猫 + 昼夜像素小摆件）。
// 像素语法对齐 tpxcer/obsidian-prism（PX = 3 块状像素、零黑描边、1x2 竖瞳、暗部色 's'、离散 100ms 动画节拍）。
import './prism-mascots.css';
import { t } from './i18n.ts';
import type { PrismVisualMode } from './prism-prefs.ts';

export type MascotMood = 'running' | 'stopped' | 'error' | 'demo' | 'unknown';

export interface PrismMascotsController {
  setActive(active: boolean): void;
  setVisualMode(mode: PrismVisualMode): void;
  setMood(mood: MascotMood): void;
  attachTo(target: HTMLElement): void;
  refreshTheme(): void;
  dispose(): void;
}

export interface MountMascotsOptions {
  onPulse?: (clientX: number, clientY: number, strength?: number) => void;
  visualMode?: PrismVisualMode;
}

const PX = 3;
const TICK_MS = 110;

// 精灵画布网格（单只宠物 22×20 格 = 66×60 CSS px；叠叠乐合体 22×29 格）
const PET_GRID_W = 22;
const PET_GRID_H = 20;
const PET_BASE_X = 3;
const PET_BASE_Y = 9;

const HAB_GRID_W = 10;
const HAB_GRID_H = 11;

interface PixelLayer {
  ox: number;
  oy: number;
  rows: string[];
}

const CLAWD_PAL: Record<string, string> = {
  '#': '#d97757',
  's': '#bf684c',
  'o': '#141413',
  'y': '#fbbc04',
  'r': '#ef5350',
  'k': '#9c958c',
  'h': 'rgba(20, 20, 19, 0.24)',
};

const CAT_PAL: Record<string, string> = {
  '#': '#947fd6',
  's': '#735eb5',
  'o': '#141413',
  'y': '#fbbc04',
  'r': '#ef5350',
  'k': '#a89fc4',
  'h': 'rgba(20, 20, 19, 0.24)',
};

const HAB_PAL: Record<string, string> = {
  'E': '#d6e8ff',
  'A': '#5cc6fc',
  'K': '#9b72cb',
  'C': '#3186ff',
  'z': '#756f69',
  'Z': '#2c2f3a',
  'm': 'rgba(140, 148, 168, 0.55)',
  'w': '#fbf8f1',
  'n': '#8b5e3c',
  'c': '#ecdfc6',
  'g': '#a8a194',
  'h': 'rgba(20, 20, 19, 0.22)',
};

// Clawd 像素部件（16×10 经典结构）
const CLAWD = {
  shadow: { ox: 2, oy: 10, rows: ['hhhhhhhhhhhh'] },
  body: {
    stand: { ox: 2, oy: 0, rows: Array(8).fill('############') },
    tall: { ox: 2, oy: -1, rows: Array(9).fill('############') },
    squash: { ox: 1, oy: 2, rows: ['.ssssssssssss.', ...Array(6).fill('##############')] },
  },
  eyes: {
    open: { ox: 4, oy: 2, rows: ['o......o', 'o......o'] },
    left: { ox: 3, oy: 2, rows: ['o......o', 'o......o'] },
    right: { ox: 5, oy: 2, rows: ['o......o', 'o......o'] },
    half: { ox: 4, oy: 3, rows: ['o......o'] },
    shut: { ox: 3, oy: 3, rows: ['oo......oo'] },
    happy: { ox: 3, oy: 2, rows: ['.o......o.', 'o.o....o.o'] },
    wide: { ox: 3, oy: 2, rows: ['oo......oo', 'oo......oo'] },
  },
  legs: {
    stand: { ox: 2, oy: 8, rows: ['.#.#....#.#.', '.#.#....#.#.'] },
    walkA: { ox: 2, oy: 8, rows: ['.#.s....#.s.', '.#......#...'] },
    walkB: { ox: 2, oy: 8, rows: ['.s.#....s.#.', '...#......#.'] },
    tuck: { ox: 2, oy: 8, rows: ['..#.#..#.#..', '..#.#..#.#..'] },
  },
  clawL: {
    stub: { ox: 0, oy: 5, rows: ['##', '##'] },
    up: { ox: 0, oy: -2, rows: ['##', '##', '#.'] },
  },
  clawR: {
    stub: { ox: 14, oy: 5, rows: ['##', '##'] },
    up: { ox: 14, oy: -2, rows: ['##', '##', '.#'] },
    wave: { ox: 14, oy: -1, rows: ['.##', '.##', '#..'] },
  },
  crown: { ox: 7, oy: -1, rows: ['yy'] },
};

// Cat 像素部件（16×10 经典结构：尖耳 + 小身 + 摇尾巴）
const CAT = {
  shadow: { ox: 2, oy: 10, rows: ['hhhhhhhhhhhh'] },
  ears: {
    stand: { ox: 2, oy: -1, rows: ['#..........#', '##........##'] },
    twitchL: { ox: 2, oy: -1, rows: ['...........#', '##........##'] },
    twitchR: { ox: 2, oy: -1, rows: ['#...........', '##........##'] },
    loaf: { ox: 2, oy: 2, rows: ['#..........#', '##........##'] },
  },
  body: {
    stand: { ox: 2, oy: 1, rows: Array(7).fill('############') },
    loaf: { ox: 1, oy: 4, rows: ['.ssssssssssss.', ...Array(5).fill('##############')] },
  },
  eyes: {
    open: { ox: 4, oy: 3, rows: ['o......o', 'o......o'] },
    left: { ox: 3, oy: 3, rows: ['o......o', 'o......o'] },
    right: { ox: 5, oy: 3, rows: ['o......o', 'o......o'] },
    half: { ox: 4, oy: 4, rows: ['o......o'] },
    shut: { ox: 3, oy: 4, rows: ['oo......oo'] },
    loafShut: { ox: 3, oy: 6, rows: ['oo......oo'] },
    happy: { ox: 3, oy: 3, rows: ['.o......o.', 'o.o....o.o'] },
    wide: { ox: 3, oy: 3, rows: ['oo......oo', 'oo......oo'] },
  },
  legs: {
    stand: { ox: 2, oy: 8, rows: ['.#.#....#.#.', '.#.#....#.#.'] },
    walkA: { ox: 2, oy: 8, rows: ['.#.s....#.s.', '.#......#...'] },
    walkB: { ox: 2, oy: 8, rows: ['.s.#....s.#.', '...#......#.'] },
  },
  paws: {
    cheer: { ox: 0, oy: 2, rows: ['#..............#', '#..............#'] },
  },
  tail: {
    up: { ox: 14, oy: 3, rows: ['.s', '.#', '.#', '##'] },
    sway: { ox: 14, oy: 3, rows: ['.#', '.#', 's#', '#.'] },
    curl: { ox: 14, oy: 4, rows: ['##', '.#', 's#'] },
    loaf: { ox: 14, oy: 6, rows: ['.#', '.#', 's#'] },
    puff: { ox: 14, oy: 2, rows: ['.#', '##', '##', 's#', '#.'] },
  },
};

const SYMS: Record<string, PixelLayer> = {
  heart: { ox: 5, oy: -7, rows: ['.r.r.', 'rrrrr', '.rrr.', '..r..'] },
  spark: { ox: 5, oy: -8, rows: ['..y..', '..y..', 'yyyyy', '..y..', '..y..'] },
  bang: { ox: 6, oy: -8, rows: ['.r.', '.r.', '.r.', '...', '.r.'] },
  z1: { ox: 11, oy: -6, rows: ['kkkk', '..k.', '.k..', 'kkkk'] },
  z2: { ox: 12, oy: -8, rows: ['kkk', '.k.', 'kkk'] },
};

// 夜间微光棱镜水晶 & 白昼热咖啡杯摆件
const HAB_CRYSTAL: PixelLayer = {
  ox: 1,
  oy: 1,
  rows: [
    '....E...',
    '...EAK..',
    '..E.EAK.',
    '.AKAAK.E',
    '.AKCAKAK',
    '.CKCCKKC',
    '.zZZZKKz',
    'ZZZzZZZZ',
    '.ZZZZZZ.',
  ],
};

const HAB_COFFEE_A: PixelLayer = {
  ox: 1,
  oy: 2,
  rows: [
    '..m.m...',
    '...m.m..',
    '..m.m...',
    '.wnnnw..',
    '.wccwcww',
    '.wccwc.w',
    '.wccwcww',
    '.gwwwwg.',
  ],
};

const HAB_COFFEE_B: PixelLayer = {
  ox: 1,
  oy: 2,
  rows: [
    '...m.m..',
    '..m.m...',
    '...m.m..',
    '.wnnnw..',
    '.wccwcww',
    '.wccwc.w',
    '.wccwcww',
    '.gwwwwg.',
  ],
};

const RAINBOW_STOPS: [number, number, number][] = [
  [255, 84, 112],
  [255, 166, 64],
  [253, 224, 71],
  [74, 222, 128],
  [56, 189, 248],
  [129, 140, 248],
  [192, 132, 252],
];

export function rainbowColorAt(x: number, y: number, phase: number): string {
  const t = ((x * 0.08 + y * 0.09 - phase * 0.14) % 1 + 1) % 1;
  const f = t * RAINBOW_STOPS.length;
  const i = Math.floor(f) % RAINBOW_STOPS.length;
  const j = (i + 1) % RAINBOW_STOPS.length;
  const k = f - Math.floor(f);
  const a = RAINBOW_STOPS[i];
  const b = RAINBOW_STOPS[j];
  const r = Math.round(a[0] + (b[0] - a[0]) * k);
  const g = Math.round(a[1] + (b[1] - a[1]) * k);
  const bl = Math.round(a[2] + (b[2] - a[2]) * k);
  return `rgb(${r},${g},${bl})`;
}

function drawLayers(
  ctx: CanvasRenderingContext2D,
  layers: (PixelLayer | null)[],
  palette: Record<string, string>,
  baseX: number,
  baseY: number,
  rainbowPhase = -1,
): void {
  for (const layer of layers) {
    if (!layer) continue;
    for (let r = 0; r < layer.rows.length; r++) {
      const row = layer.rows[r];
      for (let c = 0; c < row.length; c++) {
        const ch = row[c];
        if (ch === '.' || ch === ' ') continue;
        const gx = baseX + layer.ox + c;
        const gy = baseY + layer.oy + r;
        let color = palette[ch];
        if (!color) continue;
        if (rainbowPhase >= 0 && (ch === '#' || ch === 's')) {
          color = rainbowColorAt(gx, gy, rainbowPhase);
        }
        ctx.fillStyle = color;
        ctx.fillRect(gx * PX, gy * PX, PX, PX);
      }
    }
  }
}

export function mountPrismMascots(slot: HTMLElement, options: MountMascotsOptions = {}): PrismMascotsController {
  const stage = document.createElement('div');
  stage.className = 'prism-mascot-stage';

  // 昼夜迷你像素摆件
  const habWrap = document.createElement('span');
  habWrap.className = 'prism-habitat';
  habWrap.setAttribute('aria-hidden', 'true');
  const habCanvas = document.createElement('canvas');
  habCanvas.className = 'prism-habitat-canvas';
  habWrap.appendChild(habCanvas);

  // 小螃蟹 Clawd 按钮
  const clawdBtn = document.createElement('button');
  clawdBtn.type = 'button';
  clawdBtn.className = 'prism-mascot-btn';
  const clawdLabel = t('暖橘小螃蟹 Clawd：点击打招呼，双击触发叠叠乐', 'Clawd the crab: click to say hi, double-click to stack');
  clawdBtn.setAttribute('aria-label', clawdLabel);
  clawdBtn.title = clawdLabel;
  const clawdCanvas = document.createElement('canvas');
  clawdCanvas.className = 'prism-mascot-canvas';
  clawdBtn.appendChild(clawdCanvas);

  // 小紫猫 Cat 按钮
  const catBtn = document.createElement('button');
  catBtn.type = 'button';
  catBtn.className = 'prism-mascot-btn';
  const catLabel = t('鸢尾紫小猫 Cat：点击互动，连点 3 次解锁彩虹极光', 'Cat companion: click to play, tap 3 times for rainbow aura');
  catBtn.setAttribute('aria-label', catLabel);
  catBtn.title = catLabel;
  const catCanvas = document.createElement('canvas');
  catCanvas.className = 'prism-mascot-canvas';
  catBtn.appendChild(catCanvas);

  const habCtx = habCanvas.getContext('2d');
  const clawdCtx = clawdCanvas.getContext('2d');
  const catCtx = catCanvas.getContext('2d');
  if (!habCtx || !clawdCtx || !catCtx) {
    slot.replaceChildren();
    return { setActive() {}, setVisualMode() {}, setMood() {}, attachTo() {}, refreshTheme() {}, dispose() {} };
  }

  stage.append(habWrap, clawdBtn, catBtn);
  slot.replaceChildren(stage);

  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  let active = true;
  let visualMode: PrismVisualMode = options.visualMode ?? 'full';
  let disposed = false;
  let mood: MascotMood = 'demo';
  let timer = 0;
  let tick = 0;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  // 互动状态
  let clawdHappyUntil = 0;
  let catHappyUntil = 0;
  let rainbowUntil = 0;
  let stackUntil = 0;
  let catClicks: number[] = [];
  let lookDir: -1 | 0 | 1 = 0;
  let pointerSeenAt = 0;

  function configureCanvas(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D | null, gw: number, gh: number): void {
    const cssW = gw * PX;
    const cssH = gh * PX;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = false;
    }
  }

  function resizeAll(): void {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    configureCanvas(habCanvas, habCtx, HAB_GRID_W, HAB_GRID_H);
    configureCanvas(clawdCanvas, clawdCtx, PET_GRID_W, PET_GRID_H + 9);
    configureCanvas(catCanvas, catCtx, PET_GRID_W, PET_GRID_H);
  }

  function isDark(): boolean {
    return document.documentElement.dataset.theme !== 'light';
  }

  function emitPulse(el: HTMLElement, strength = 1.35): void {
    if (!options.onPulse) return;
    const rect = el.getBoundingClientRect();
    options.onPulse(rect.left + rect.width * 0.5, rect.top + rect.height * 0.72, strength);
  }

  function render(): void {
    if (disposed || !habCtx || !clawdCtx || !catCtx) return;
    const now = performance.now();
    const still = isStill();
    const dark = isDark();
    const shadowAlpha = dark ? 'rgba(0, 0, 0, 0.42)' : 'rgba(15, 23, 42, 0.18)';
    CLAWD_PAL.h = shadowAlpha;
    CAT_PAL.h = shadowAlpha;
    HAB_PAL.h = shadowAlpha;

    const isStacked = !still && now < stackUntil;
    const isRainbow = !still && now < rainbowUntil;
    const clawdHappy = !still && now < clawdHappyUntil;
    const catHappy = !still && now < catHappyUntil;
    const lookFresh = !still && now - pointerSeenAt < 3200;
    const dir = lookFresh ? lookDir : 0;

    catBtn.classList.toggle('is-rainbow', isRainbow && !isStacked);
    clawdBtn.classList.toggle('is-rainbow', isRainbow && isStacked);

    // 1. 绘制昼夜摆件（深色显示棱镜水晶，浅色显示热咖啡杯）
    habCtx.clearRect(0, 0, HAB_GRID_W * PX, HAB_GRID_H * PX);
    const habLayer = dark ? HAB_CRYSTAL : (!still && Math.floor(tick / 6) % 2 === 1 ? HAB_COFFEE_B : HAB_COFFEE_A);
    drawLayers(habCtx, [habLayer], HAB_PAL, 0, 0);

    // 2. 绘制 Clawd（若处于叠叠乐模式，把 Cat 画在 Clawd 头顶！）
    const clawdH = PET_GRID_H + 9;
    clawdCtx.clearRect(0, 0, PET_GRID_W * PX, clawdH * PX);
    const cBaseY = PET_BASE_Y + 9;
    const cBlink = !still && (tick % 38 === 0 || tick % 38 === 1);
    const cBounce = clawdHappy ? (tick % 2 === 0 ? -1 : 0) : 0;
    const cSleeping = !still && !clawdHappy && !isStacked && mood === 'stopped';
    const cError = !still && !clawdHappy && mood === 'error';
    const cWave = !still && !cSleeping && !cError && !clawdHappy && (tick % 46 >= 40);
    const cStep = !still && !cSleeping && !isStacked && (tick % 64 >= 58);

    const cBody = clawdHappy
      ? CLAWD.body.tall
      : cSleeping
      ? CLAWD.body.squash
      : (!still && tick % 24 === 12 ? CLAWD.body.tall : CLAWD.body.stand);
    const cEyes = clawdHappy
      ? CLAWD.eyes.happy
      : cError
      ? CLAWD.eyes.wide
      : cSleeping
      ? CLAWD.eyes.shut
      : cBlink
      ? CLAWD.eyes.half
      : dir < 0
      ? CLAWD.eyes.left
      : dir > 0
      ? CLAWD.eyes.right
      : CLAWD.eyes.open;
    const cLegs = cStep
      ? (tick % 2 === 0 ? CLAWD.legs.walkA : CLAWD.legs.walkB)
      : clawdHappy
      ? CLAWD.legs.tuck
      : CLAWD.legs.stand;
    const cClawL = clawdHappy ? CLAWD.clawL.up : CLAWD.clawL.stub;
    const cClawR = clawdHappy ? CLAWD.clawR.up : cWave ? CLAWD.clawR.wave : CLAWD.clawR.stub;
    const cSym = clawdHappy
      ? SYMS.heart
      : cError
      ? (tick % 6 < 4 ? SYMS.bang : null)
      : cSleeping
      ? (tick % 14 < 7 ? SYMS.z1 : SYMS.z2)
      : null;

    drawLayers(
      clawdCtx,
      [
        CLAWD.shadow,
        cBody,
        cLegs,
        cClawL,
        cClawR,
        cEyes,
        !isStacked ? CLAWD.crown : null,
        !isStacked ? cSym : null,
      ],
      CLAWD_PAL,
      PET_BASE_X,
      cBaseY + cBounce,
    );

    // 3. 绘制 Cat（正常站立在右侧；叠叠乐时跳到 Clawd 头顶）
    catCtx.clearRect(0, 0, PET_GRID_W * PX, PET_GRID_H * PX);
    const kBlink = !still && ((tick + 17) % 41 === 0 || (tick + 17) % 41 === 1);
    const kSleeping = !still && !catHappy && !isRainbow && !isStacked && mood === 'stopped';
    const kError = !still && !catHappy && mood === 'error';
    const kBounce = catHappy || isRainbow ? (tick % 2 === 0 ? -1 : 0) : 0;
    const kEars = kSleeping
      ? CAT.ears.loaf
      : !still && tick % 29 === 0
      ? CAT.ears.twitchL
      : !still && tick % 29 === 15
      ? CAT.ears.twitchR
      : CAT.ears.stand;
    const kBody = kSleeping ? CAT.body.loaf : CAT.body.stand;
    const kEyes = catHappy || isRainbow
      ? CAT.eyes.happy
      : kError
      ? CAT.eyes.wide
      : kSleeping
      ? CAT.eyes.loafShut
      : kBlink
      ? CAT.eyes.half
      : dir < 0
      ? CAT.eyes.left
      : dir > 0
      ? CAT.eyes.right
      : CAT.eyes.open;
    const kTail = isRainbow || catHappy
      ? CAT.tail.puff
      : kSleeping
      ? CAT.tail.loaf
      : !still && tick % 12 < 4
      ? CAT.tail.sway
      : !still && tick % 12 < 8
      ? CAT.tail.up
      : CAT.tail.curl;
    const kLegs = kSleeping
      ? null
      : isStacked
      ? (tick % 4 < 2 ? CAT.legs.walkA : CAT.legs.walkB)
      : CAT.legs.stand;
    const kPaws = catHappy || isRainbow ? CAT.paws.cheer : null;
    const kSym = isRainbow || isStacked
      ? SYMS.spark
      : catHappy
      ? SYMS.heart
      : kError
      ? (tick % 6 < 4 ? SYMS.bang : null)
      : kSleeping
      ? (tick % 16 < 8 ? SYMS.z1 : SYMS.z2)
      : null;

    const rainbowPhase = isRainbow ? tick : -1;
    const catLayers = [
      !isStacked ? CAT.shadow : null,
      kTail,
      kEars,
      kBody,
      kLegs,
      kPaws,
      kEyes,
      kSym,
    ];

    if (isStacked) {
      drawLayers(clawdCtx, catLayers, CAT_PAL, PET_BASE_X, cBaseY - 9 + cBounce, rainbowPhase);
      if (isRainbow) drawRainbowSparkles(clawdCtx, PET_BASE_X, cBaseY - 9 + cBounce, tick);
    } else {
      drawLayers(catCtx, catLayers, CAT_PAL, PET_BASE_X, PET_BASE_Y + kBounce, rainbowPhase);
      if (isRainbow) drawRainbowSparkles(catCtx, PET_BASE_X, PET_BASE_Y + kBounce, tick);
    }
  }

  function drawRainbowSparkles(ctx: CanvasRenderingContext2D, bx: number, by: number, tVal: number): void {
    const pts: [number, number][] = [
      [0, 1],
      [16, 2],
      [2, 8],
      [15, 7],
    ];
    for (let i = 0; i < pts.length; i++) {
      if ((tVal + i) % 3 === 0) continue;
      const [ox, oy] = pts[i];
      const jitter = ((tVal + i * 2) % 2) === 0 ? 0 : -1;
      ctx.fillStyle = rainbowColorAt(ox * 2, oy * 2, tVal + i * 3);
      ctx.fillRect((bx + ox) * PX, (by + oy + jitter) * PX, PX, PX);
    }
  }

  function isStill(): boolean {
    return visualMode === 'static' || Boolean(reducedMotion?.matches);
  }

  function startTimer(): void {
    if (disposed || !active || visualMode === 'off' || document.hidden || isStill()) return;
    if (!timer) {
      timer = window.setInterval(() => {
        tick += 1;
        render();
      }, TICK_MS);
    }
  }

  function stopTimer(): void {
    if (timer) {
      clearInterval(timer);
      timer = 0;
    }
  }

  function syncVisibility(): void {
    const visible = active && visualMode !== 'off';
    stage.hidden = !visible;
    stage.classList.toggle('is-static', isStill());
    if (!visible) {
      stopTimer();
      return;
    }
    if (isStill()) {
      stopTimer();
      clawdHappyUntil = 0;
      catHappyUntil = 0;
      rainbowUntil = 0;
      stackUntil = 0;
      lookDir = 0;
      render();
      return;
    }
    render();
    startTimer();
  }

  const onPointerMove = (event: PointerEvent) => {
    if (!active || disposed || visualMode === 'off' || isStill()) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    const cx = rect.left + rect.width * 0.5;
    const dx = event.clientX - cx;
    lookDir = dx < -36 ? -1 : dx > 36 ? 1 : 0;
    pointerSeenAt = performance.now();
  };

  clawdBtn.addEventListener('click', () => {
    if (isStill()) return;
    clawdHappyUntil = performance.now() + 2400;
    emitPulse(clawdBtn, 1.35);
    render();
  });

  clawdBtn.addEventListener('dblclick', () => {
    if (isStill()) return;
    const now = performance.now();
    stackUntil = now + 5500;
    clawdHappyUntil = now + 1800;
    catHappyUntil = now + 2200;
    emitPulse(clawdBtn, 1.55);
    render();
  });

  catBtn.addEventListener('click', () => {
    if (isStill()) return;
    const now = performance.now();
    catHappyUntil = now + 2400;
    catClicks = catClicks.filter(ts => now - ts < 1600);
    catClicks.push(now);
    if (catClicks.length >= 3) {
      rainbowUntil = now + 8000;
      catClicks = [];
      emitPulse(catBtn, 1.6);
    } else {
      emitPulse(catBtn, 1.25);
    }
    render();
  });

  catBtn.addEventListener('dblclick', () => {
    if (isStill()) return;
    const now = performance.now();
    stackUntil = now + 5500;
    rainbowUntil = now + 6000;
    emitPulse(catBtn, 1.6);
    render();
  });

  const onVisibility = () => {
    if (document.hidden) stopTimer();
    else if (active) {
      render();
      startTimer();
    }
  };

  const onMotionChange = () => {
    syncVisibility();
  };

  const onResize = () => {
    if (disposed) return;
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    if (nextDpr !== dpr) {
      resizeAll();
      render();
    }
  };

  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  reducedMotion?.addEventListener?.('change', onMotionChange);

  resizeAll();
  syncVisibility();

  return {
    setActive(next: boolean) {
      if (disposed || active === next) return;
      active = next;
      if (active) {
        const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
        if (nextDpr !== dpr) resizeAll();
      }
      syncVisibility();
    },
    setVisualMode(next: PrismVisualMode) {
      if (disposed || visualMode === next) return;
      visualMode = next;
      syncVisibility();
    },
    setMood(next: MascotMood) {
      if (disposed || mood === next) return;
      mood = next;
      if (active && visualMode !== 'off') render();
    },
    attachTo(target: HTMLElement) {
      if (disposed || stage.parentElement === target) return;
      target.replaceChildren(stage);
      if (active && visualMode !== 'off') render();
    },
    refreshTheme() {
      if (disposed) return;
      if (visualMode !== 'off') render();
    },
    dispose() {
      disposed = true;
      stopTimer();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('visibilitychange', onVisibility);
      reducedMotion?.removeEventListener?.('change', onMotionChange);
      stage.remove();
    },
  };
}
