import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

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
  assert.match(mascotsTs, /prefers-reduced-motion:\s*reduce/);
  assert.match(mascotsTs, /visibilitychange/);
  assert.match(mascotsTs, /#d97757/i);
  assert.match(mascotsTs, /#947fd6/i);
  assert.match(mascotsTs, /'unknown'/);
  assert.match(mascotsCss, /prefers-reduced-motion:\s*reduce/);
});

test('首页保留原有五个主导航入口与卡片结构，并在会话过期时释放视觉控制器', async () => {
  const mainTs = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  for (const nav of ["'home'", "'inbounds'", "'clients'", "'settings'", "'xray'"]) {
    assert.ok(mainTs.includes(nav), `应保留导航 ${nav}`);
  }
  assert.match(mainTs, /prism-mascot-slot/);
  assert.match(mainTs, /mountPrismRipple/);
  assert.match(mainTs, /mountPrismMascots/);
  assert.match(mainTs, /disposePrism\(\)/);
});
