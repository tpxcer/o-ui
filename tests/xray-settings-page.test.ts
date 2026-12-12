import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { defaultSettings } from '../src/xray-settings-model.ts';

const hooks = registerHooks({ load(url, context, next) {
  return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
} });
const { initXraySettings } = await import('../src/xray-settings.ts');
hooks.deregister();

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
// 只模拟页面用到的根节点事件与查询，不作为真实DOM或浏览器验收。
class Node {
  innerHTML = ''; hidden = false; textContent = ''; disabled = false; open = false; className = '';
  elements = new Map<string, Node>();
  onConfirm?: () => boolean;
  handlers = new Map<string, (event: any) => void>();
  addEventListener(name: string, handler: (event: any) => void) { this.handlers.set(name, handler); }
  classList = { add() {}, remove() {} };
  insertAdjacentHTML() {}
  querySelector(selector: string): Node | null {
    if (!this.className) return null;
    if (!this.elements.has(selector)) {
      const node = new Node();
      if (selector === 'form') node.className = 'form';
      this.elements.set(selector, node);
    }
    return this.elements.get(selector)!;
  }
  querySelectorAll() { return []; }
  contains() { return false; }
  focus() {}
  setAttribute() {}
  remove() {}
  showModal() { this.open = true; if (this.className === 'confirm-dialog') queueMicrotask(() => this.querySelector(this.onConfirm?.() ? '[data-confirm-accept]' : '[data-confirm-cancel]')!.handlers.get('click')!({})); }
  close() { this.open = false; }
}
function page(fetcher: (url: string, options?: RequestInit) => Promise<Response>, confirmation = { answer: true, count: 0 }) {
  const root = new Node(), dialogs: Node[] = [];
  const values = {
    FormData: class { get() { return dialogs[0].innerHTML.match(/<textarea name="json"[^>]*>([\s\S]*?)<\/textarea>/)?.[1].replaceAll('&quot;', '"'); } },
    fetch: fetcher, location: { protocol: 'http:' }, CSS: { escape: (value: string) => value },
    window: { setInterval() {}, addEventListener() {}, removeEventListener() {} },
    document: { createElement: () => { const node = new Node(); dialogs.push(node); node.onConfirm = () => { confirmation.count++; return confirmation.answer; }; return node; }, body: { append() {} }, hidden: false, activeElement: null },
  };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const restore = () => { for (const [key, descriptor] of Object.entries(previous)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } };
  const settings = initXraySettings(root as unknown as HTMLElement, () => {}, true);
  const click = (id: string) => { const button = { id, dataset: {}, closest: (selector: string) => selector === 'button' ? button : null }; root.handlers.get('click')!({ target: button }); };
  const change = (name: string, value: string) => root.handlers.get('change')!({ target: { name, value, type: 'text', dataset: {}, hasAttribute: () => false, closest: () => null } });
  const action = (op: string, index = 0) => { const button = { dataset: { op, index: String(index) }, closest: (selector: string) => selector === 'button' ? button : null }; root.handlers.get('click')!({ target: button }); };
  const tab = (settingsTab: string) => { const button = { dataset: { settingsTab }, closest: (selector: string) => selector === 'button' ? button : null }; root.handlers.get('click')!({ target: button }); };
  return { root, dialogs, settings, click, change, action, tab, restore, confirmation };
}

test('Xray设置：刷新前确认，取消不丢未保存修改，确认后换成最新修订', async () => {
  let reads = 0; const writes: any[] = [];
  const view = page(async (url, options) => {
    if (options?.method === 'PUT') { writes.push(JSON.parse(String(options.body))); return Response.json({ revision: 10, applied: true }); }
    if (url.endsWith('/workspace')) return Response.json({ revision: 1, data: null });
    reads++; return Response.json({ revision: reads === 1 ? 1 : 9, data: { ...defaultSettings(), probeURL: reads === 1 ? 'https://first.test/' : 'https://latest.test/' } });
  });
  try {
    view.settings.render(); await settle();
    assert.match(view.root.innerHTML, /id="xray-reload"/); assert.match(view.root.innerHTML, /重启 Xray/);
    view.change('probeURL', 'https://unsaved.test/');
    assert.match(view.root.innerHTML, /unsaved\.test/);
    view.confirmation.answer = false; view.click('xray-reload'); await settle();
    assert.equal(reads, 1); assert.match(view.root.innerHTML, /unsaved\.test/);
    view.confirmation.answer = true; view.click('xray-reload'); await settle();
    assert.equal(reads, 2); assert.match(view.root.innerHTML, /latest\.test/);
    view.change('logLevel', 'info'); view.click('xray-save'); await settle();
    assert.equal(writes.length, 1); assert.equal(writes[0].revision, 9); assert.equal(writes[0].data.logLevel, 'info'); assert.equal(writes[0].data.probeURL, 'https://latest.test/');
    assert.match(view.root.innerHTML, /已保存并生效/);
  } finally { view.restore(); }
});

test('Xray设置：保存冲突或响应丢失后保留修改，不重复写旧修订', async t => {
  for (const network of [false, true]) await t.test(network ? '网络响应丢失' : '修订冲突', async () => {
    let writes = 0;
    const view = page(async (url, options) => {
      if (options?.method === 'PUT') { writes++; if (network) throw new Error('lost'); return Response.json({ error: '修订冲突' }, { status: 409 }); }
      if (url.endsWith('/workspace')) return Response.json({ revision: 1, data: null });
      return Response.json({ revision: 1, data: defaultSettings() });
    });
    try {
      view.settings.render(); await settle();
      view.change('probeURL', 'https://keep.test/'); view.click('xray-save'); await settle();
      assert.equal(writes, 1); assert.match(view.root.innerHTML, /keep\.test/); assert.match(view.root.innerHTML, /请先刷新|refresh before/);
      view.click('xray-save'); await settle(); assert.equal(writes, 1);
    } finally { view.restore(); }
  });
});

test('Xray设置：读取在途不保存、不并发读取；校验失败可修正后重试', async () => {
  let reads = 0, writes = 0, release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const view = page(async (url, options) => {
    if (options?.method === 'PUT') { writes++; return writes === 1 ? Response.json({ error: '测试URL无效' }, { status: 400 }) : Response.json({ revision: 2, applied: true }); }
    if (url.endsWith('/workspace')) return Response.json({ revision: 1, data: null });
    reads++; await pending; return Response.json({ revision: 1, data: defaultSettings() });
  });
  try {
    view.settings.render(); view.click('xray-reload'); view.click('xray-save'); await settle();
    assert.equal(reads, 1); assert.equal(writes, 0);
    release(); await settle();
    view.change('probeURL', 'https://retry.test/'); view.click('xray-save'); await settle();
    assert.equal(writes, 1); assert.match(view.root.innerHTML, /测试URL无效/);
    view.click('xray-save'); await settle();
    assert.equal(writes, 2, '明确校验失败不锁成需刷新');
  } finally { view.restore(); }
});

test('Xray设置：保存时连接中断或浏览器重发得到冲突，但服务器已保存本次内容时视为成功', async t => {
  for (const mode of ['network', 'retried'] as const) await t.test(mode === 'network' ? '连接中断' : '重发冲突', async () => {
    let stored = { revision: 1, data: defaultSettings() as any }, writes = 0;
    const view = page(async (url, options) => {
      if (options?.method === 'PUT') {
        writes++;
        const body = JSON.parse(String(options.body));
        stored = { revision: stored.revision + 1, data: body.data };
        if (mode === 'network') throw new Error('lost');
        return Response.json({ error: '数据已被其他页面修改，请重新加载后重试' }, { status: 409 });
      }
      if (url.endsWith('/workspace')) return Response.json({ revision: 1, data: null });
      return Response.json(stored);
    });
    try {
      view.settings.render(); await settle();
      view.change('probeURL', 'https://saved.test/'); view.click('xray-save'); await settle(); await settle();
      assert.equal(writes, 1);
      assert.match(view.root.innerHTML, /连接曾中断/); assert.doesNotMatch(view.root.innerHTML, /请先刷新|refresh before/);
      view.change('logLevel', 'info'); view.click('xray-save'); await settle(); await settle();
      assert.equal(writes, 2, '确认后可继续用新修订保存');
    } finally { view.restore(); }
  });
});


test('出站测试发送页面草稿，就地显示结果且不保存或应用', async () => {
  const probes: any[] = []; let writes = 0;
  const view = page(async (url, options) => {
    if (url.endsWith('/xray/outbound-test')) { probes.push(JSON.parse(String(options?.body))); return probes.length === 1 ? Response.json({ latencyMs: 42 }) : Response.json({ error: 'fixture failure' }, { status: 502 }); }
    if (options?.method) writes++;
    if (url.endsWith('/workspace')) return Response.json({ data: null });
    if (url.endsWith('/outbound-traffic')) return Response.json({ outbounds: {} });
    return Response.json({ revision: 1, data: defaultSettings() });
  });
  try {
    view.settings.render(); await settle();
    view.change('probeURL', 'https://unsaved.test/'); view.tab('outbounds'); await settle();
    assert.match(view.root.innerHTML, /aria-label="连接测试"/);
    view.action('outbound:test'); await settle();
    assert.equal(probes[0].data.probeURL, 'https://unsaved.test/'); assert.equal(probes[0].tag, 'direct');
    assert.match(view.root.innerHTML, /连接成功 · 42 ms/);
    view.action('outbound:test'); await settle(); assert.match(view.root.innerHTML, /fixture failure/);
    assert.equal(writes, 0);
  } finally { view.restore(); }
});

test('链式出站在列表测试、弹窗测试与保存时保留相同依赖，并保护上游出站', async () => {
  for (const chain of [{ proxySettings: { tag: 'mid' } }, { streamSettings: { sockopt: { dialerProxy: 'mid' } } }]) {
    const outbounds = [{ tag: 'end', protocol: 'freedom', settings: {}, ...chain }, { tag: 'mid', protocol: 'socks', settings: { servers: [{ address: 'proxy.example.test', port: 1080 }] } }];
    const sent: unknown[] = [];
    const view = page(async (url, options) => {
      if (url.endsWith('/xray/outbound-test') || options?.method === 'PUT') {
        sent.push(JSON.parse(JSON.parse(String(options?.body)).data.outbounds));
        return Response.json({ latencyMs: 20, revision: 2, applied: true });
      }
      if (url.endsWith('/workspace')) return Response.json({ data: null });
      return Response.json({ revision: 1, data: { ...defaultSettings(), outbounds: JSON.stringify(outbounds) } });
    });
    try {
      view.settings.render(); await settle();
      view.action('outbound:delete', 1); await settle();
      assert.equal(view.confirmation.count, 0);
      view.action('outbound:test'); await settle();
      view.action('outbound:edit');
      const dialog = view.dialogs[0], form = dialog.querySelector('form')!;
      assert.match(dialog.innerHTML, /<textarea name="json"/);
      form.querySelector('[data-outbound-test]')!.handlers.get('click')!({}); await settle();
      form.handlers.get('submit')!({ preventDefault() {} });
      view.click('xray-save'); await settle();
      assert.deepEqual(sent, [outbounds, outbounds, outbounds]);
    } finally { view.restore(); }
  }
});

test('修改测试配置时取消在途请求，不显示迟到的旧结果', async () => {
  let signal: AbortSignal | undefined, release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const view = page(async (url, options) => {
    if (url.endsWith('/xray/outbound-test')) { signal = options?.signal ?? undefined; await pending; return Response.json({ latencyMs: 999 }); }
    if (url.endsWith('/workspace')) return Response.json({ data: null });
    if (url.endsWith('/outbound-traffic')) return Response.json({ outbounds: {} });
    return Response.json({ revision: 1, data: defaultSettings() });
  });
  try {
    view.settings.render(); await settle(); view.tab('outbounds'); await settle();
    view.action('outbound:test'); await settle(); assert.match(view.root.innerHTML, /正在测试/);
    view.change('probeURL', 'https://changed.test/'); assert.equal(signal?.aborted, true);
    release(); await settle(); assert.doesNotMatch(view.root.innerHTML, /999 ms|正在测试/);
  } finally { release(); view.restore(); }
});


test('从客户端定位出站会读取最新设置，有草稿时保留未保存内容', async () => {
  let reads = 0;
  const view = page(async url => {
    if (url.endsWith('/workspace')) return Response.json({ data: null });
    if (url.endsWith('/outbound-traffic')) return Response.json({ outbounds: {} });
    reads++; return Response.json({ revision: reads, data: { ...defaultSettings(), outbounds: JSON.stringify([{ tag: `proxy-${reads}`, protocol: 'http' }]) } });
  });
  try {
    view.settings.render(); await settle();
    view.settings.showOutbounds(['proxy-2']); view.settings.render(); await settle();
    assert.match(view.root.innerHTML, /outbound-highlight/); assert.match(view.root.innerHTML, /data-outbound-tag="proxy-2"/); assert.equal(reads, 2);
    view.change('probeURL', 'https://keep.test/'); view.settings.showOutbounds(['proxy-2']); view.settings.render(); await settle();
    assert.equal(reads, 2); view.tab('basic'); assert.match(view.root.innerHTML, /keep.test/);
  } finally { view.restore(); }
});
