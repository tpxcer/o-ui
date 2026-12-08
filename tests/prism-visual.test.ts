import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { formatSidebarClock, normalizePrismVisualMode } from '../src/prism-prefs.ts';

// 仅测试纯计算与样式契约（避免 Node 环境导入 .css 文件）。
test('style.css 同时定义了深色与浅色模式下的 Obsidian Prism 令牌', async () => {
  const css = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');
  assert.match(css, /--background:\s*#0b0b0e;/i);
  assert.match(css, /:root\[data-theme="light"\][\s\S]*--background:\s*#f4f7fb;/i);
  assert.match(css, /--prism-cobalt:/);
  assert.match(css, /--prism-iris:/);
  assert.match(css, /--prism-coral:/);
  assert.match(css, /--prism-amber:/);
  assert.match(css, /--ripple-ink:/);
  assert.match(css, /--ripple-wave:/);
});

test('prism-ripple 与 prism-mascots 遵循减少动态效果与可见性停帧要求', async () => {
  const rippleTs = await readFile(new URL('../src/prism-ripple.ts', import.meta.url), 'utf8');
  const mascotsTs = await readFile(new URL('../src/prism-mascots.ts', import.meta.url), 'utf8');
  const mascotsCss = await readFile(new URL('../src/prism-mascots.css', import.meta.url), 'utf8');

  assert.match(rippleTs, /prefers-reduced-motion:\s*reduce/);
  assert.match(rippleTs, /visibilitychange/);
  assert.match(rippleTs, /cancelAnimationFrame/);
  assert.match(rippleTs, /event\.target instanceof Element/);
  assert.match(rippleTs, /MAX_GLYPH_PIXELS/);
  assert.match(rippleTs, /releaseBuffers/);
  assert.doesNotMatch(rippleTs, /prism-horizon-canvas|drawHorizon/);
  assert.match(mascotsTs, /prefers-reduced-motion:\s*reduce/);
  assert.match(mascotsTs, /visibilitychange/);
  assert.match(mascotsTs, /#d97757/i);
  assert.match(mascotsTs, /#947fd6/i);
  assert.match(mascotsTs, /'unknown'/);
  assert.match(mascotsCss, /prefers-reduced-motion:\s*reduce/);
});

test('首页与其余页面保留原有五个主导航入口，全页支持字符波与宠物停靠，并在会话过期时释放控制器', async () => {
  const mainTs = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  for (const nav of ["'home'", "'inbounds'", "'clients'", "'settings'", "'xray'"]) {
    assert.ok(mainTs.includes(nav), `应保留导航 ${nav}`);
  }
  assert.match(mainTs, /prism-mascot-slot/);
  assert.match(mainTs, /prism-mascot-dock/);
  assert.match(mainTs, /mountPrismRipple/);
  assert.match(mainTs, /mountPrismMascots/);
  assert.match(mainTs, /attachTo\(/);
  assert.match(mainTs, /disposePrism\(\)/);
});

test('登录页启用全屏字符波与双宠物并在登录完成后释放', async () => {
  const authTs = await readFile(new URL('../src/auth.ts', import.meta.url), 'utf8');
  assert.match(authTs, /mountPrismRipple\(root,\s*\{\s*fullscreen:\s*true,\s*visualMode\s*\}\)/);
  assert.match(authTs, /mountPrismMascots\(/);
  assert.match(authTs, /stopVisuals\(\)/);
  assert.match(authTs, /independent-panel-theme/);
});

test('水纹物理引擎采用径向变速波场、1/600 细步长与脏矩形裁剪，且侧栏时钟和视觉偏好格式化正确', async () => {
  const rippleTs = await readFile(new URL('../src/prism-ripple.ts', import.meta.url), 'utf8');
  const mainTs = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  const styleCss = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');

  assert.match(rippleTs, /WAVE_STEP\s*=\s*1\s*\/\s*600/);
  assert.match(rippleTs, /SPEED_NEAR\s*=\s*1100/);
  assert.match(rippleTs, /SPEED_FAR\s*=\s*80/);
  assert.match(rippleTs, /boostSpeeds/);
  assert.match(rippleTs, /skimmer\(/);
  assert.match(mainTs, /sidebar-clock/);
  assert.match(styleCss, /\.sidebar-clock\b/);

  assert.equal(normalizePrismVisualMode('full'), 'full');
  assert.equal(normalizePrismVisualMode('static'), 'static');
  assert.equal(normalizePrismVisualMode('off'), 'off');
  assert.equal(normalizePrismVisualMode('invalid'), 'full');
  assert.equal(normalizePrismVisualMode(null), 'full');

  const sample = new Date(2026, 11, 8, 7, 5, 9);
  const zh = formatSidebarClock(sample, 'zh-CN');
  assert.equal(zh.time, '07:05:09');
  assert.equal(zh.date, '2026/12/08 · 周二');
  const en = formatSidebarClock(sample, 'en-US');
  assert.equal(en.time, '07:05:09');
  assert.equal(en.date, 'Dec 8, 2026 · Tue');
});

