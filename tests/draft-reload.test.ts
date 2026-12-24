import { defaultSettings } from '../src/xray-settings-model.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { seedWorkspace } from '../src/workspace.ts';

const hooks = registerHooks({ load(url, context, next) {
  if (url.includes('/node_modules/sortablejs/')) return { format: 'module', source: 'export default { create() { return { destroy() {} }; } };', shortCircuit: true };
  return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
} });
const { initManagement } = await import('../src/management.ts');
hooks.deregister();

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
function workspaceFixture() {
  const state = seedWorkspace();
  for (const inbound of state.inbounds) inbound.port = Math.max(1024, inbound.port);
  for (const client of state.clients) { client.ipLimit = 0; client.usedGB = 0; }
  return state;
}
class Control {
  value = ''; type = ''; name = ''; checked = false; disabled = false; hidden = false; textContent = '';
  isConnected = true; open = false; id = ''; className = ''; dataset: Record<string, string> = {};
  elements: Control[] = [];
  controls = new Map<string, Control>();
  groups = new Map<string, Control[]>();
  handlers = new Map<string, (event: any) => void>();
  html = '';
  get innerHTML() { return this.html; }
  set innerHTML(value: string) { this.html = value; this.controls.clear(); }
  addEventListener(name: string, handler: (event: any) => void) { this.handlers.set(name, handler); }
  setAttribute() {}
  removeAttribute() {}
  append(...items: Control[]) { this.elements.push(...items); }
  focus() {}
  getClientRects() { return [1]; }
  onConfirm?: () => boolean;
  showModal() { this.open = true; if (this.className === 'confirm-dialog') queueMicrotask(() => this.querySelector(this.onConfirm?.() ? '[data-confirm-accept]' : '[data-confirm-cancel]').fire()); }
  close() { this.open = false; this.handlers.get('close')?.({}); }
  remove() {}
  contains() { return false; }
  closest() { return this; }
  hasAttribute(name: string) { return name in this.dataset; }
  querySelector(selector: string): Control {
    if (!this.controls.has(selector)) {
      const item = new Control();
      if (selector === '#xray-settings-form' && this.html.includes('name="probeURL"')) item.controls.set('[name]', this.querySelector('[name="probeURL"]'));
      if (selector === '[name="probeURL"]') { item.name = 'probeURL'; item.value = this.html.match(/name="probeURL"[^>]*value="([^"]*)"/)?.[1] ?? ''; }
      this.controls.set(selector, item);
    }
    return this.controls.get(selector)!;
  }
  querySelectorAll(selector: string): Control[] {
    if (this.groups.has(selector)) return this.groups.get(selector)!;
    if (selector === '[name]' && this.controls.has('[name]')) return [this.controls.get('[name]')!];
    return [];
  }
  fire(name = 'click', event: any = {}) { this.handlers.get(name)?.({ preventDefault() {}, ...event }); }
}
async function withPage(fetcher: typeof fetch, run: (root: Control, dialogs: Control[], confirmation: { answer: boolean; count: number }, timers: { delay: number; callback: () => void }[]) => Promise<void>, firewallFetcher?: typeof fetch, settingsFetcher?: typeof fetch) {
  const root = new Control(), dialogs: Control[] = [], confirmation = { answer: true, count: 0 };
  const timers: { delay: number; callback: () => void }[] = [];
  root.hidden = true;
  const values = {
    fetch: ((url, options) => String(url).endsWith('/api/settings') ? settingsFetcher ? settingsFetcher(url, options) : Promise.resolve(Response.json({ data: null })) : String(url).includes('/api/panel/list-order/') ? Promise.resolve(Response.json({ revision: 0, data: [] })) : String(url).endsWith('/api/runtime/firewall') ? firewallFetcher ? firewallFetcher(url, options) : Promise.resolve(Response.json({ data: null })) : fetcher(url, options)) as typeof fetch, location: { protocol: 'http:' }, HTMLInputElement: Control, HTMLButtonElement: Control, matchMedia() { return { matches: false }; }, setTimeout() { return 0; }, clearTimeout() {},
    window: { setInterval(callback: () => void, delay: number) { timers.push({ delay, callback }); }, addEventListener() {}, removeEventListener() {} },
    document: { createElement: (tag: string) => { const item = new Control(); item.onConfirm = () => { confirmation.count++; return confirmation.answer; }; if (tag === 'dialog') dialogs.push(item); return item; }, body: new Control(), activeElement: null, hidden: false, addEventListener() {}, querySelector() { return null; } },
  };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  try { await run(root, dialogs, confirmation, timers); }
  finally { for (const [key, descriptor] of Object.entries(previous)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } }
}

function clickWorkspace(root: Control, attribute: string, operation?: string, id?: string) {
  const button = new Control(); button.dataset[attribute] = ''; if (operation) button.dataset.op = operation; if (id) button.dataset.id = id;
  root.fire('click', { target: button });
}

test('旧端口告警保留详情：不自动撤销，取消不请求，失败保留，单项成功后才撤下', async () => {
  const state = workspaceFixture();
  let cleanups = 0;
  const report = { workspaceRevision: 1, endpoints: {
    '51514/tcp': { state: 'failed', message: '<b>旧失败原因</b>', checkedAt: '2026-10-24T01:00:00Z', operation: 'delete' },
    '60890/udp': { state: 'failed', message: 'Port hopping update failed: legacy', checkedAt: '', operation: 'redirect-delete' },
  } as Record<string, any> };
  await withPage(async (url, options) => {
    if (String(url).endsWith('/api/workspace')) return Response.json({ revision: 1, data: state });
    if (String(url).endsWith('/api/runtime/firewall/cleanup')) {
      cleanups++;
      assert.deepEqual(JSON.parse(String(options?.body)), { endpoint: '51514/tcp' });
      if (cleanups === 1) return Response.json({ error: '仍然失败' }, { status: 500 });
      delete report.endpoints['51514/tcp'];
      return Response.json(report);
    }
    return Response.json({ totals: {}, clients: [], data: { enabled: false } });
  }, async (root, _dialogs, confirmation) => {
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients'); await settle();
    const maintenance = root.querySelector('#firewall-maintenance');
    assert.equal(maintenance.hidden, false);
    assert.equal(root.querySelector('#firewall-read-error').hidden, true);
    assert.match(maintenance.innerHTML, /<details><summary>旧端口防火墙待处理/);
    assert.match(maintenance.innerHTML, /&lt;b&gt;旧失败原因&lt;\/b&gt;/);
    assert.match(maintenance.innerHTML, /data-firewall-cleanup="51514\/tcp"/);
    assert.doesNotMatch(maintenance.innerHTML, /data-firewall-cleanup="60890\/udp"/);
    assert.equal(cleanups, 0);
    const retry = () => { const button = new Control(); button.dataset.firewallCleanup = '51514/tcp'; root.fire('click', { target: button }); };
    confirmation.answer = false; retry(); await settle(); assert.equal(cleanups, 0);
    confirmation.answer = true; retry(); await settle(); assert.equal(cleanups, 1);
    assert.match(maintenance.innerHTML, /51514\/tcp/);
    retry(); await settle(); assert.equal(cleanups, 2);
    assert.doesNotMatch(maintenance.innerHTML, /51514\/tcp/);
    assert.match(maintenance.innerHTML, /60890\/udp/);
  }, async () => Response.json({ data: report }));
});

test('四预设一键创建直接保存并显示自动防火墙结果，无需另点重试', async t => {
  for (const preset of ['reality', 'xhttp-reality', 'xhttp-tls', 'hy2'] as const) {
    for (const applied of [true, false]) await t.test(`${preset} applied=${applied}`, async () => {
      const state = workspaceFixture(), requests: string[] = [];
      let writes = 0;
      await withPage(async (url, options) => {
        const path = String(url); requests.push(path);
        if (path.endsWith('/api/workspace')) {
          if (options?.method === 'PUT') {
            writes++;
            const sent = JSON.parse(String(options.body));
            assert.equal(sent.revision, 1);
            const inbound = sent.data.inbounds.at(-1);
            assert.equal(inbound.preset, preset);
            assert.equal(inbound.port, 58443);
            assert.equal(inbound.listen, '0.0.0.0');
            assert.match(inbound.name, /^(Reality|XHTTP-Reality|XHTTP-TLS|HY2)-\d{4}\.\d{2}\.\d{2}$/);
            assert.equal(inbound.portHopping, preset === 'hy2' ? '48000-48199' : undefined);
            if (preset === 'hy2' || preset === 'xhttp-tls') assert.equal(inbound.connection.usePanelCertificate, true);
            return Response.json({ revision: 2, data: sent.data, applied, applyError: applied ? '' : '测试预检失败', firewall: '测试自动放行结果' });
          }
          return Response.json({ revision: 1, data: state });
        }
        if (path.includes('/api/system/free-port?')) return Response.json({ port: 58443, ...(preset === 'hy2' ? { portHopping: '48000-48199' } : {}) });
        if (path.endsWith('/api/panel/tls')) return Response.json({ active: true, serverNames: ['panel.example.com'] });
        if (path.endsWith('/api/system/public')) return Response.json({ ipv4: { ip: '203.0.113.10', country: 'US' } });
        return Response.json({ totals: {}, clients: [], data: { enabled: false } });
      }, async root => {
        initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('inbounds');
        await settle();
        const button = new Control(); button.dataset.quickPreset = preset;
        root.fire('click', { target: button }); await settle();
        assert.equal(writes, 1);
        assert.ok(requests.some(path => path.endsWith(`/api/system/free-port?transport=${preset === 'hy2' ? 'udp&hop=1' : 'tcp'}`)));
        assert.ok(!requests.some(path => path.includes('/firewall/retry')));
        const notice = (document.body as unknown as Control).elements.find(item => item.className === 'save-notice')!;
        assert.match(notice.textContent, /防火墙：测试自动放行结果/);
      });
    });
  }
});

test('删除客户端确认框说明是否连带入站，取消不写，确认只保存一次完整删除结果', async t => {
  for (const shared of [false, true]) await t.test(shared ? '共享入站保留' : '最后客户端连带入站', async () => {
    const state = workspaceFixture(), first = state.clients[0];
    if (shared) state.clients.push({ ...first, id: 'shared-client', name: '共享客户端' });
    let writes = 0;
    await withPage(async (url, options) => {
      if (String(url).endsWith('/api/workspace') && options?.method === 'PUT') {
        writes++;
        const sent = JSON.parse(String(options.body));
        assert.equal(sent.revision, 1);
        assert.equal(sent.data.clients.some((item: any) => item.id === first.id), false);
        assert.equal(sent.data.inbounds.some((item: any) => item.id === first.inboundId), shared);
        assert.equal(sent.data.clients.length, state.clients.length - 1);
        return Response.json({ revision: 2, data: sent.data, applied: true });
      }
      return Response.json({ revision: 1, data: state });
    }, async (root, dialogs) => {
      initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients'); await settle();
      clickWorkspace(root, 'data-op', 'delete-client', first.id);
      const dialog = dialogs.find(item => item.id === 'edit-dialog')!;
      assert.match(dialog.innerHTML, shared ? /仍有其他客户端，入站保留/ : /同步删除不再有客户端的/);
      if (!shared) assert.ok(dialog.innerHTML.includes(state.inbounds.find(item => item.id === first.inboundId)!.name));
      assert.equal(writes, 0);
      dialog.close(); await settle(); assert.equal(writes, 0);
      clickWorkspace(root, 'data-op', 'delete-client', first.id);
      dialog.querySelector('form').fire('submit'); await settle();
      assert.equal(writes, 1);
      assert.equal(dialog.open, false);
    });
  });
});

test('批量客户端删除在同一修订中同步删除空入站，冲突后保留列表并阻止重复写', async () => {
  const state = workspaceFixture(); let writes = 0;
  await withPage(async (url, options) => {
    if (String(url).endsWith('/api/workspace') && options?.method === 'PUT') {
      writes++;
      const sent = JSON.parse(String(options.body));
      assert.equal(sent.data.clients.length, 2);
      assert.equal(sent.data.inbounds.length, 2);
      return Response.json({ error: '测试修订冲突' }, { status: 409 });
    }
    return Response.json({ revision: 1, data: state });
  }, async (root, dialogs) => {
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients'); await settle();
    for (const client of state.clients.slice(0, 2)) {
      const box = new Control(); box.dataset.select = client.id; box.checked = true; root.fire('change', { target: box });
    }
    clickWorkspace(root, 'data-delete-selected');
    const dialog = dialogs.find(item => item.id === 'edit-dialog')!;
    assert.match(dialog.innerHTML, /2 个客户端/);
    assert.match(dialog.innerHTML, /2 个入站/);
    dialog.querySelector('form').fire('submit'); await settle();
    assert.equal(writes, 1);
    assert.match(dialog.querySelector('.form-error').textContent, /输入已保留/);
    assert.equal(dialog.querySelector('form').querySelector('[type="submit"]').disabled, true);
    dialog.querySelector('form').fire('submit'); await settle(); assert.equal(writes, 1);
    for (const client of state.clients) assert.ok(root.querySelector('#list-content').innerHTML.includes(client.name));
  });
});

test('客户端启用与最近上线分列，在线有效采样显示速度，离线与未知不显示速度行', async () => {
  const state = workspaceFixture();
  state.clients.forEach(client => { client.enabled = true; client.expiresAt = null; client.quotaGB = 0; });
  state.inbounds.forEach(inbound => { inbound.enabled = true; });
  const id = state.clients[0].id;
  let samples = 0, mode = 'online';
  const start = Date.now();
  await withPage(async url => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) return Response.json({ revision: 1, data: state });
    if (path.endsWith('/api/runtime/traffic')) {
      samples++;
      const sampledAt = new Date(start + samples * 2000).toISOString();
      return Response.json({ serverTime: sampledAt, totals: { [id]: { uplink: String(samples * 2000), downlink: String(samples * 4000) } }, lastOnline: { [id]: new Date(mode === 'online' ? start : start - 33 * 60000).toISOString() }, sampledAt, collecting: mode !== 'stopped', intervalSeconds: 2, issue: '', incomplete: false });
    }
    if (path.endsWith('/api/runtime/iplimit')) {
      const nowISO = new Date(start + samples * 2000).toISOString();
      return Response.json({ enforced: true, issue: '', revision: 1, workspaceRevision: 1, serverTime: nowISO, clients: mode === 'online' ? { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [], exempt: [] } } : {} });
    }
    if (path.endsWith('/api/panel/subscription')) return Response.json({ data: { enabled: false } });
    return Response.json({ clients: [], botEnabled: false });
  }, async (root, _dialogs, _confirmation, timers) => {
    root.hidden = false;
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients');
    await settle();
    let html = root.querySelector('#list-content').innerHTML;
    assert.doesNotMatch(html, /<th scope="col">启用<\/th>/);
    assert.match(html, /class="client-identity"><label class="switch"[\s\S]*?data-toggle-client=[\s\S]*?class="client-identity-text"><div class="client-name-line"><strong class="record-name">/);
    assert.doesNotMatch(html, /speed-pair|speed-up|speed-down/);
    assert.doesNotMatch(html.match(/<td data-label="启用">[\s\S]*?<\/td>/)?.[0] ?? '', /is-online/);
    assert.match(html, /data-client-last><span class="status-badge is-online"/);
    const poll = timers.find(timer => timer.delay === 5000)!;
    poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /class="speed-up"[^>]*>↑ 1 KB\/s/);
    assert.match(html, /class="speed-down"[^>]*>↓ 2 KB\/s/);
    // 速度跟在“在线”标记下，流量列只放用量；TG通知是铃铛按钮而不是第二个开关。
    assert.match(html, /data-client-last><span class="status-badge is-online"><b><\/b>在线<\/span><small class="table-secondary speed-pair">/);
    assert.doesNotMatch(html.match(/data-client-traffic>[\s\S]*?<\/td>/)![0], /speed-pair/);
    assert.match(html, /<button type="button" class="icon-button notify-toggle" data-toggle-notify="[^"]+" aria-pressed="false"/);
    assert.doesNotMatch(html, /<input type="checkbox" data-toggle-notify/);
    mode = 'offline'; poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /33 分钟前上线过/);
    assert.doesNotMatch(html, /is-online|>离线</);
    assert.doesNotMatch(html, /speed-pair|speed-up|speed-down/);
    mode = 'stopped'; poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.doesNotMatch(html, /speed-pair|speed-up|speed-down/);
  });
});
test('入站客户端显式重读可取消，失败保留旧列表，再成功后使用新修订', async () => {
  const initial = workspaceFixture(), next = structuredClone(initial); next.clients[0].name = 'latest-client';
  let reads = 0; const writes: any[] = [];
  await withPage(async (_, options) => {
    if (options?.method === 'PUT') { const value = JSON.parse(String(options.body)); writes.push(value); return Response.json({ revision: 10, data: value.data }); }
    reads++; if (reads === 2) throw new Error('offline');
    return Response.json({ revision: reads === 1 ? 1 : 9, data: reads === 1 ? initial : next });
  }, async (root, dialogs, confirmation) => {
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients'); await settle();
    assert.match(root.innerHTML, /data-reload/);
    confirmation.answer = false; clickWorkspace(root, 'data-reload'); await settle(); assert.equal(reads, 1);
    confirmation.answer = true; clickWorkspace(root, 'data-reload'); await settle();
    assert.equal(reads, 2); assert.doesNotMatch(root.querySelector('#list-content').innerHTML, /latest-client/);
    clickWorkspace(root, 'data-reload'); await settle();
    assert.match(root.querySelector('#list-content').innerHTML, /latest-client/);
    clickWorkspace(root, 'data-op', 'toggle-client', next.clients[0].id);
    dialogs.find(item => item.id === 'edit-dialog')!.querySelector('form').fire('submit'); await settle();
    assert.equal(writes[0].revision, 9);
  });
});

test('客户端保存冲突后不重复写，确认重读失败时保留弹窗，成功后方可保存新修订', async () => {
  const initial = workspaceFixture(), latest = structuredClone(initial); latest.clients[0].name = 'newer-client';
  let reads = 0, writes = 0;
  await withPage(async (_, options) => {
    if (options?.method === 'PUT') {
      const value = JSON.parse(String(options.body));
      if (++writes === 1) return Response.json({ error: '修订冲突' }, { status: 409 });
      assert.equal(value.revision, 9); assert.equal(value.data.clients[0].name, 'newer-client');
      return Response.json({ revision: 10, data: value.data });
    }
    // 第2次读取是冲突后的确认读取（服务器上是别处改过的修订9，与本次提交不同）；第3次重读失败。
    if (++reads === 3) throw new Error('offline');
    return Response.json({ revision: reads === 1 ? 1 : 9, data: reads === 1 ? initial : latest });
  }, async (root, dialogs, confirmation) => {
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients'); await settle();
    clickWorkspace(root, 'data-op', 'toggle-client', initial.clients[0].id);
    const dialog = dialogs.at(-1)!, form = dialog.querySelector('form');
    form.fire('submit'); await settle();
    assert.equal(reads, 2, '冲突后先向服务器确认是否其实已保存');
    assert.match(dialog.querySelector('.form-error').textContent, /输入已保留/);
    assert.equal(form.querySelector('[type="submit"]').disabled, true);
    form.fire('submit'); await settle(); assert.equal(writes, 1);
    confirmation.answer = false; dialog.querySelector('[data-reload]').fire(); await settle(); assert.equal(reads, 2); assert.equal(dialog.open, true);
    confirmation.answer = true; dialog.querySelector('[data-reload]').fire(); await settle();
    assert.equal(dialog.open, true); assert.match(dialog.querySelector('.form-error').textContent, /原输入仍保留/);
    assert.equal(form.querySelector('[type="submit"]').disabled, true);
    dialog.querySelector('[data-reload]').fire(); await settle();
    assert.equal(dialog.open, false); assert.match(root.querySelector('#list-content').innerHTML, /newer-client/);
    clickWorkspace(root, 'data-op', 'toggle-client', initial.clients[0].id);
    dialog.querySelector('form').fire('submit'); await settle(); assert.equal(writes, 2);
  });
});

test('入站重读在途阻止重复读取、修改和应用，失败保留弹窗内输入', async () => {
  let complete!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { complete = resolve; });
  let reads = 0, writes = 0, applied = 0;
  const initial = workspaceFixture();
  await withPage(async (_, options) => {
    if (options?.method === 'PUT') { writes++; return Response.json({ revision: 2 }); }
    return ++reads === 1 ? Response.json({ revision: 1, data: initial }) : pending;
  }, async (root, dialogs) => {
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true, () => { applied++; }).render('inbounds'); await settle();
    clickWorkspace(root, 'data-op', 'toggle-inbound', initial.inbounds[0].id);
    const dialog = dialogs.at(-1)!, form = dialog.querySelector('form');
    const input = new Control(); input.value = '本地未提交内容'; form.controls.set('[name="local"]', input);
    dialog.querySelector('[data-reload]').fire(); await settle();
    dialog.querySelector('[data-reload]').fire(); form.fire('submit'); clickWorkspace(root, 'data-apply'); await settle();
    assert.equal(reads, 2); assert.equal(writes, 0); assert.equal(applied, 0);
    complete(Response.json({ error: '读取失败' }, { status: 500 })); await settle();
    assert.equal(dialog.open, true); assert.equal(form.querySelector('[name="local"]').value, '本地未提交内容');
    assert.match(dialog.querySelector('.form-error').textContent, /原输入仍保留/);
  });
});

test('入站客户端列表应显示应用状态入口，而非仅指向首页', async () => {
  await withPage(async () => Response.json({ revision: 3, data: workspaceFixture() }), async root => {
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    management.render('inbounds'); await settle();
    assert.match(root.innerHTML, /id="workspace-application-status"[^>]*role="status"/);
    assert.match(root.querySelector('#list-content').innerHTML, /已启用/);
    assert.doesNotMatch(root.querySelector('#list-content').innerHTML, /待应用/);
    management.render('clients');
    assert.match(root.innerHTML, /id="workspace-application-status"[^>]*role="status"/);
    assert.doesNotMatch(root.innerHTML, /生效状态见首页/);
  });
});

test('保存入站客户端后核对生效状态，状态更新或切页不重绘表单、不追加请求', async () => {
  const initial = workspaceFixture(); let reads = 0, writes = 0;
  let complete!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { complete = resolve; });
  await withPage(async (_, options) => {
    if (options?.method === 'PUT') { writes++; return pending; }
    reads++; return Response.json({ revision: 3, data: initial });
  }, async (root, dialogs) => {
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    management.render('clients'); await settle();
    assert.match(root.querySelector('#workspace-application-status').textContent, /未连接.*无法确认/);
    const current = { running: true, version: '26.7.28', workspaceRevision: 3, settingsRevision: 1, inbounds: 1 };
    management.setRuntime(current, Date.now());
    assert.match(root.querySelector('#workspace-application-status').textContent, /修订3当前已应用/);
    clickWorkspace(root, 'data-op', 'toggle-client', initial.clients[0].id);
    const dialog = dialogs.at(-1)!, form = dialog.querySelector('form');
    const input = new Control(); input.value = '尚未提交的本地输入'; form.controls.set('[name="local"]', input);
    const pageHTML = root.innerHTML, modalHTML = dialog.innerHTML;
    management.setRuntime({ ...current, running: false }, Date.now());
    assert.match(root.querySelector('#workspace-application-status').textContent, /核心已停止/);
    assert.equal(root.innerHTML, pageHTML); assert.equal(dialog.innerHTML, modalHTML); assert.equal(form.querySelector('[name="local"]'), input);
    management.setRuntime(current, Date.now());
    form.fire('submit'); await settle();
    assert.match(root.querySelector('#workspace-application-status').textContent, /正在保存并应用/);
    const next = structuredClone(initial); next.clients[0].enabled = false;
    complete(Response.json({ revision: 4, data: next })); await settle();
    assert.equal(dialog.open, false); assert.equal(writes, 1);
    assert.match(root.querySelector('#workspace-application-status').textContent, /修订4待应用.*修订3/);
    management.setRuntime({ ...current, workspaceRevision: 4 }, Date.now());
    assert.match(root.querySelector('#workspace-application-status').textContent, /修订4当前已应用/);
    management.render('inbounds');
    assert.match(root.querySelector('#workspace-application-status').textContent, /修订4当前已应用/);
    assert.equal(reads, 1, '状态更新和已加载的切页不重读或保存草稿');
  });
});

test('状态定时撤下过期结论、失联撤值；隐藏页不轮询且不修改表单', async t => {
  let clock = 1800000000000; t.mock.method(Date, 'now', () => clock);
  let reads = 0;
  await withPage(async () => { reads++; return Response.json({ revision: 3, data: workspaceFixture() }); }, async (root, _, __, timers) => {
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    management.render('inbounds'); await settle(); root.hidden = false;
    const current = { running: true, workspaceRevision: 3, settingsRevision: 1, inbounds: 1 };
    management.setRuntime(current, clock);
    const html = root.innerHTML, status = root.querySelector('#workspace-application-status');
    clock += 10001;
    timers.find(timer => timer.delay === 1000)!.callback();
    assert.match(status.textContent, /状态已过期.*无法确认/); assert.equal(root.innerHTML, html); assert.equal(reads, 1);
    management.setRuntime(null, clock); assert.match(status.textContent, /未连接.*无法确认/);
    management.setRuntime(current, clock); assert.match(status.textContent, /当前已应用/);
    root.hidden = true; clock += 20000;
    timers.find(timer => timer.delay === 1000)!.callback(); assert.match(status.textContent, /当前已应用/);
    root.hidden = false; timers.find(timer => timer.delay === 1000)!.callback(); assert.match(status.textContent, /已过期/);
    assert.equal(reads, 1);
  });
});

test('保存结果不确定时不再肯定旧修订已应用，确认重读后才能重新核对', async () => {
  const initial = workspaceFixture(); let reads = 0;
  await withPage(async (_, options) => {
    if (options?.method === 'PUT') throw new Error('response lost');
    return Response.json({ revision: ++reads === 1 ? 3 : 4, data: initial });
  }, async (root, dialogs) => {
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    management.render('clients'); await settle();
    const current = { running: true, workspaceRevision: 3, settingsRevision: 1, inbounds: 1 };
    management.setRuntime(current, Date.now());
    clickWorkspace(root, 'data-op', 'toggle-client', initial.clients[0].id);
    const dialog = dialogs.at(-1)!;
    dialog.querySelector('form').fire('submit'); await settle();
    assert.match(root.querySelector('#workspace-application-status').textContent, /结果未确认.*重新读取/);
    management.setRuntime(current, Date.now());
    assert.doesNotMatch(root.querySelector('#workspace-application-status').textContent, /当前已应用/);
    dialog.querySelector('[data-reload]').fire(); await settle();
    assert.match(root.querySelector('#workspace-application-status').textContent, /修订4待应用/);
    management.setRuntime({ ...current, workspaceRevision: 5 }, Date.now());
    assert.match(root.querySelector('#workspace-application-status').textContent, /页面.*已落后.*重新读取/);
  });
});

test('草稿校验失败仍可修正，重读失败则撤下旧修订已应用结论', async () => {
  const initial = workspaceFixture(); let reads = 0, writes = 0;
  await withPage(async (_, options) => {
    if (options?.method === 'PUT') { writes++; return Response.json({ error: '草稿校验失败' }, { status: 400 }); }
    if (++reads > 1) throw new Error('offline');
    return Response.json({ revision: 3, data: initial });
  }, async (root, dialogs) => {
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    const current = { running: true, workspaceRevision: 3, settingsRevision: 1, inbounds: 1 };
    management.setRuntime(current, Date.now());
    management.render('clients'); await settle();
    clickWorkspace(root, 'data-op', 'toggle-client', initial.clients[0].id);
    const dialog = dialogs.at(-1)!, form = dialog.querySelector('form');
    form.fire('submit'); await settle();
    assert.match(root.querySelector('#workspace-application-status').textContent, /修订3当前已应用/);
    assert.equal(form.querySelector('[type="submit"]').disabled, false);
    form.fire('submit'); await settle(); assert.equal(writes, 2);
    dialog.querySelector('[data-reload]').fire(); await settle();
    management.setRuntime(current, Date.now());
    assert.match(root.querySelector('#workspace-application-status').textContent, /重新读取.*暂不判断/);
    assert.doesNotMatch(root.querySelector('#workspace-application-status').textContent, /当前已应用/);
    assert.equal(dialog.querySelector('[type="submit"]').disabled, true);
    assert.equal(dialog.open, true);
  });
});

test('入站客户端慢保存锁定所有编辑控件，失败恢复原禁用状态且不丢输入', async t => {
  for (const outcome of ['success', 'validation', 'uncertain']) await t.test(outcome, async () => {
    const initial = workspaceFixture(); let writes = 0, reads = 0;
    let finish!: (value: Response) => void, fail!: (reason: Error) => void;
    const pending = new Promise<Response>((resolve, reject) => { finish = resolve; fail = reject; });
    await withPage(async (_, options) => {
      if (options?.method === 'PUT') { writes++; return pending; }
      reads++; return Response.json({ revision: 3, data: initial });
    }, async (root, dialogs) => {
      initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients'); await settle();
      clickWorkspace(root, 'data-op', 'toggle-client', initial.clients[0].id);
      const dialog = dialogs.at(-1)!, form = dialog.querySelector('form');
      const name = new Control(), disabledInput = new Control(), select = new Control(), textarea = new Control();
      const save = form.querySelector('[type="submit"]'), cancel = new Control(), disabledButton = new Control();
      name.value = '原输入'; textarea.value = '原排除规则'; disabledInput.disabled = disabledButton.disabled = true;
      const controls = [name, disabledInput, select, textarea, save, cancel, disabledButton];
      const disabled = controls.map(control => control.disabled);
      form.groups.set('input,button,select,textarea', controls);
      form.groups.set('button', [save, cancel, disabledButton]);
      dialog.controls.set('[type="submit"]', save);
      form.fire('submit'); await settle();
      try {
        assert.ok(controls.every(control => control.disabled), '提交期间输入、选择、文本域和按钮全部锁定');
        assert.equal(save.textContent, '正在保存并生效…');
        assert.equal(dialog.open, true); assert.equal(name.value, '原输入'); assert.equal(textarea.value, '原排除规则');
        let prevented = false; dialog.fire('cancel', { preventDefault() { prevented = true; } }); assert.equal(prevented, true);
        form.fire('submit'); dialog.querySelector('[data-reload]').fire(); await settle();
        assert.equal(writes, 1); assert.equal(reads, 1);
      } finally {
        if (outcome === 'uncertain') fail(new Error('response lost'));
        else finish(outcome === 'validation' ? Response.json({ error: '输入校验失败' }, { status: 400 }) : Response.json({ revision: 4, data: initial }));
        await settle();
      }
      if (outcome === 'success') assert.equal(dialog.open, false);
      else {
        assert.equal(dialog.open, true); assert.equal(name.value, '原输入'); assert.equal(textarea.value, '原排除规则');
        controls.forEach((control, index) => assert.equal(control.disabled, control === save && outcome === 'uncertain' || disabled[index]));
        assert.equal(save.textContent, initial.clients[0].enabled ? '确认停用' : '确认启用');
        assert.match(dialog.querySelector('.form-error').textContent, outcome === 'validation' ? /输入校验失败/ : /输入已保留.*重新读取/);
      }
    });
  });
});


test('IP管理点击后再确认，携带显示时修订，失败禁重试并允许刷新', async () => {
  const state = workspaceFixture(), id = state.clients[0].id;
  const view = { enforced: true, issue: '', revision: 4, workspaceRevision: 1, serverTime: new Date().toISOString(), clients: { [id]: { online: [{ ip: '203.0.113.7', lastSeen: new Date().toISOString() }], banned: [], exempt: [] } } };
  let writes = 0;
  await withPage(async (url, options) => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) return Response.json({ revision: 1, data: state });
    if (path.endsWith('/api/runtime/iplimit')) return Response.json(view);
    if (path.endsWith('/api/runtime/iplimit/ban')) {
      writes++;
      assert.deepEqual(JSON.parse(String(options?.body)), { clientId: id, ip: '203.0.113.7', minutes: 60, confirm: true, revision: 4, workspaceRevision: 1 });
      return Response.json({ error: 'IP状态已变化' }, { status: 409 });
    }
    return Response.json({ totals: {}, clients: [], data: { enabled: false } });
  }, async (root, dialogs) => {
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients'); await settle();
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const modal = dialogs.find(item => item.id === 'edit-dialog')!, button = new Control(); button.dataset.ip = '203.0.113.7';
    modal.groups.set('[data-ip]', [button]); modal.querySelector('[data-ip-refresh]').fire(); await settle();
    assert.match(modal.innerHTML, /未设置 IP 上限，可点击/); assert.match(modal.innerHTML, /ip-online/);
    button.fire(); await settle(); assert.equal(writes, 0);
    assert.match(modal.innerHTML, /共享这些入站的其他客户端/); assert.match(modal.innerHTML, /永久，手动解封/);
    const duration = modal.querySelector('[data-ip-duration]'); duration.value = '60'; duration.fire('change', { target: duration });
    modal.querySelector('[data-ip-ban]').fire(); await settle(); assert.equal(writes, 1);
    assert.match(modal.innerHTML, /IP状态已变化/); assert.match(modal.innerHTML, /请刷新状态后再操作/);
    modal.querySelector('[data-ip-ban]').fire(); await settle(); assert.equal(writes, 1);
  });
});

test('IP弹窗保存上限只改当前客户端，保留输入并阻止重复提交', async () => {
  const initial = workspaceFixture(), id = initial.clients[0].id;
  let state = structuredClone(initial), revision = 2, writes = 0, saved = 0;
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  await withPage(async (url, options) => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) {
      if (options?.method === 'PUT') {
        writes++;
        const request = JSON.parse(String(options.body));
        const expected = structuredClone(initial); expected.clients[0].ipLimit = 3;
        assert.deepEqual(request, { revision: 2, data: expected });
        state = request.data; revision = 3; return pending;
      }
      return Response.json({ revision, data: state });
    }
    if (path.endsWith('/api/runtime/iplimit')) return Response.json({ enforced: false, issue: '助手未安装', revision: 0, workspaceRevision: revision, serverTime: new Date().toISOString(), clients: {} });
    return Response.json({ totals: {}, clients: [], data: { enabled: false } });
  }, async (root, dialogs) => {
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true, () => { saved++; }).render('clients'); await settle();
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const modal = dialogs.find(item => item.id === 'edit-dialog')!;
    const input = modal.querySelector('[data-ip-limit]'); input.value = '3'; input.fire('input', { target: input });
    modal.querySelector('[data-ip-refresh]').fire(); await settle();
    assert.match(modal.innerHTML, /value="3"/);
    assert.doesNotMatch(modal.innerHTML, /data-ip-save disabled/); // 无助手仍能保存配置
    modal.querySelector('[data-ip-save]').fire(); await settle();
    modal.querySelector('[data-ip-save]').fire(); modal.querySelector('form').fire('submit'); await settle();
    assert.equal(writes, 1); assert.match(modal.innerHTML, /data-ip-limit[^>]*disabled/);
    let prevented = false; modal.fire('cancel', { preventDefault() { prevented = true; } }); assert.equal(prevented, true);
    finish(Response.json({ revision, data: state, applied: true })); await settle();
    assert.equal(saved, 1); assert.equal(modal.open, true); assert.match(modal.innerHTML, /IP 上限已保存并生效/);
    assert.match(modal.innerHTML, /IP 上限 3/); assert.match(modal.innerHTML, /value="3"/);
    assert.equal(state.clients[1].ipLimit, initial.clients[1].ipLimit);
  });
});

test('IP上限拒绝空值、负数、小数、超范围，未保存输入可继续修改', async () => {
  const state = workspaceFixture(); let writes = 0;
  await withPage(async (url, options) => {
    if (options?.method === 'PUT') { writes++; return Response.json({ error: '无效' }, { status: 400 }); }
    if (String(url).endsWith('/api/workspace')) return Response.json({ revision: 1, data: state });
    if (String(url).endsWith('/api/runtime/iplimit')) return Response.json({ enforced: true, revision: 0, workspaceRevision: 1, clients: {} });
    return Response.json({ totals: {}, clients: [], data: { enabled: false } });
  }, async (root, dialogs) => {
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients'); await settle();
    clickWorkspace(root, 'op', 'iplimit', state.clients[0].id); await settle();
    const modal = dialogs.find(item => item.id === 'edit-dialog')!;
    for (const value of ['', '-1', '1.5', '10001', 'NaN']) {
      const input = modal.querySelector('[data-ip-limit]'); input.value = value; input.fire('input', { target: input });
      modal.querySelector('[data-ip-save]').fire(); await settle();
      assert.match(modal.innerHTML, /须为 0～10000 的整数/); assert.equal(writes, 0);
    }
    for (const value of ['0', '10000']) {
      const input = modal.querySelector('[data-ip-limit]'); input.value = value; input.fire('input', { target: input });
      modal.querySelector('[data-ip-save]').fire(); await settle();
    }
    assert.equal(writes, 2);
  });
});

test('IP上限冲突或不确定保存保留输入并锁定，断线确认成功更新修订', async t => {
  for (const outcome of ['conflict', 'uncertain', 'confirmed']) await t.test(outcome, async () => {
    const initial = workspaceFixture(); let state = initial, revision = 1, writes = 0;
    await withPage(async (url, options) => {
      if (String(url).endsWith('/api/workspace')) {
        if (options?.method === 'PUT') {
          writes++;
          if (outcome === 'conflict') return Response.json({ error: '修订冲突' }, { status: 409 });
          if (outcome === 'confirmed') { state = JSON.parse(String(options.body)).data; revision++; }
          throw new Error('response lost');
        }
        return Response.json({ revision, data: state });
      }
      if (String(url).endsWith('/api/runtime/iplimit')) return Response.json({ enforced: true, revision: 0, workspaceRevision: revision, clients: {} });
      return Response.json({ totals: {}, clients: [], data: { enabled: false } });
    }, async (root, dialogs) => {
      initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients'); await settle();
      clickWorkspace(root, 'op', 'iplimit', state.clients[0].id); await settle();
      const modal = dialogs.find(item => item.id === 'edit-dialog')!, input = modal.querySelector('[data-ip-limit]');
      input.value = '2'; input.fire('input', { target: input });
      modal.querySelector('[data-ip-save]').fire(); await settle();
      assert.equal(writes, 1); assert.match(modal.innerHTML, /value="2"/);
      if (outcome === 'confirmed') {
        assert.match(modal.innerHTML, /IP 上限已保存.*连接曾中断/); assert.equal(state.clients[0].ipLimit, 2);
      } else {
        assert.match(modal.innerHTML, /输入已保留.*重新读取列表/);
        modal.querySelector('[data-ip-save]').fire(); await settle(); assert.equal(writes, 1);
      }
    });
  });
});


test('客户端名后显示链式代理按钮，点击传递匹配出站位置', async () => {
  const state = workspaceFixture(), client = state.clients[0];
  const settings = { ...defaultSettings(), rules: JSON.stringify([{ type: 'field', user: [`client-${client.id}`], outboundTag: 'fixture-proxy' }]), outbounds: JSON.stringify([{ tag: 'direct', protocol: 'freedom' }, { tag: 'fixture-proxy', protocol: 'http' }]) };
  await withPage(async url => String(url).endsWith('/api/workspace') ? Response.json({ revision: 1, data: state }) : Response.json({ totals: {}, clients: [], data: { enabled: false } }), async root => {
    let targets: string[] = [];
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true, () => {}, tags => { targets = tags; }).render('clients'); await settle();
    const html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /client-name-line/); assert.match(html, /class="client-chain"/); assert.match(html, /data-lucide="link"/); assert.match(html, /链式代理/);
    assert.equal((html.match(/class="client-chain"/g) ?? []).length, 1);
    clickWorkspace(root, 'data-op', 'client-chain', client.id); assert.deepEqual(targets, ['fixture-proxy']);
  }, undefined, async () => Response.json({ revision: 1, data: settings }));
});

test('在线状态与活跃未封禁 IP 关联：无活跃 IP、停机、失败或全端口封禁时不显示在线，入站页同步心跳点', async () => {
  const state = workspaceFixture();
  state.clients.forEach(client => { client.enabled = true; client.expiresAt = null; client.quotaGB = 0; });
  state.inbounds.forEach(inbound => { inbound.enabled = true; });
  const client = state.clients[0], id = client.id, inbound = state.inbounds.find(item => item.id === client.inboundId)!;
  const inboundId = inbound.id, port = inbound.port, protocol = inbound.preset === 'hy2' ? 'udp' : 'tcp';
  let samples = 0;
  let ipScenario: 'none-recent' | 'active-old' | 'banned-only' | 'error' | 'stopped-with-ip' | 'failed' | 'stale' | 'pending' | 'shared' = 'none-recent';
  const start = Date.now();
  await withPage(async url => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) return Response.json({ revision: 1, data: state });
    if (path.endsWith('/api/runtime/traffic')) {
      samples++;
      const sampledAt = new Date(start + samples * 2000).toISOString();
      const lastOnlineAt = ipScenario === 'active-old' ? new Date(start - 33 * 60000).toISOString() : sampledAt;
      return Response.json({ serverTime: sampledAt, totals: { [id]: { uplink: String(samples * 2000), downlink: String(samples * 4000) } }, lastOnline: { [id]: lastOnlineAt }, sampledAt, collecting: ipScenario !== 'stopped-with-ip', intervalSeconds: 2, issue: '', incomplete: false });
    }
    if (path.endsWith('/api/runtime/iplimit')) {
      if (ipScenario === 'error') throw new Error('iplimit failed');
      const nowISO = new Date(start + samples * 2000).toISOString();
      const until = new Date(start + 10 * 60000).toISOString();
      if (ipScenario === 'failed' || ipScenario === 'stale' || ipScenario === 'pending') {
        return Response.json({ enforced: true, issue: '', revision: 1, workspaceRevision: 1, serverTime: nowISO, clients: {}, sampleState: ipScenario });
      }
      if (ipScenario === 'shared') {
        const endpoints = [{ port, protocol }, { port: port + 1, protocol }];
        return Response.json({ enforced: true, issue: '', revision: 1, workspaceRevision: 1, serverTime: nowISO, sampleState: 'ready', sampledAt: nowISO, clients: { [id]: { online: [{ ip: '192.0.2.1', lastSeen: nowISO }], banned: [], exempt: [], endpoints } } });
      }
      const clients = ipScenario === 'none-recent' ? {}
        : (ipScenario === 'active-old' || ipScenario === 'stopped-with-ip') ? { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [], exempt: [] } }
        : { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [{ ip: '203.0.113.7', until, port, protocol }], exempt: [] } };
      return Response.json({ enforced: false, issue: '助手未安装', revision: 1, workspaceRevision: 1, serverTime: nowISO, clients });
    }
    if (path.endsWith('/api/panel/subscription')) return Response.json({ data: { enabled: false } });
    return Response.json({ clients: [], botEnabled: false });
  }, async (root, dialogs, _confirmation, timers) => {
    root.hidden = false;
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    management.render('clients');
    await settle();
    const poll = timers.find(timer => timer.delay === 5000)!;
    // 场景 1：最近刚有流量（lastOnline = 当前）但活跃 IP 为 0，不显示在线与速度行。
    let html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /刚刚上线过/);
    assert.match(html, /0 \/ ∞ 在线 IP/);
    assert.doesNotMatch(html, /status-badge is-online|speed-pair/);
    // 场景 2：即使 33 分钟前才有流量记录且无防火墙助手，只要有未封禁活跃 IP 即显示在线。
    ipScenario = 'active-old';
    poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /1 \/ ∞ 在线 IP/);
    assert.match(html, /data-client-last><span class="status-badge is-online"/);
    assert.match(html, /speed-pair/);
    // 场景 3：online 里只剩全端口已封禁 IP 时，在线 IP 计为 0 且不显示在线。
    ipScenario = 'banned-only';
    poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /0 \/ ∞ 在线 IP/);
    assert.match(html, /已封禁 1/);
    assert.doesNotMatch(html, /status-badge is-online|speed-pair/);
    // 场景 4：核心停止即使 iplimit 仍返回停机前旧 IP，也必须显示 0 / ∞ 在线 IP 且弹窗不显示在线 IP。
    ipScenario = 'stopped-with-ip';
    poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /0 \/ ∞ 在线 IP/);
    assert.doesNotMatch(html, /status-badge is-online|speed-pair/);
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const stoppedModal = dialogs.at(-1)!;
    assert.match(stoppedModal.innerHTML, /在线 <small>0<\/small>/);
    stoppedModal.close(); await settle();
    // 场景 5：先恢复活跃 IP，再模拟已打开弹窗期间后台轮询失败，列表显示 — / ∞、弹窗同步清零并提示读取失败。
    ipScenario = 'active-old';
    poll.callback(); await settle();
    assert.match(root.querySelector('#list-content').innerHTML, /status-badge is-online/);
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const liveModal = dialogs.at(-1)!;
    assert.match(liveModal.innerHTML, /在线 <small>1<\/small>/);
    ipScenario = 'error';
    poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /— \/ ∞ 在线 IP/);
    assert.doesNotMatch(html, /status-badge is-online|speed-pair/);
    assert.match(liveModal.innerHTML, /在线 <small>—<\/small>/);
    assert.match(liveModal.innerHTML, /在线 IP 状态读取失败/);
    for (const scenario of ['failed', 'stale', 'pending'] as const) {
      ipScenario = scenario;
      poll.callback(); await settle();
      html = root.querySelector('#list-content').innerHTML;
      assert.match(html, /— \/ ∞ 在线 IP/);
      assert.match(html, scenario === 'pending' ? /等待采集/ : /采集异常/);
      assert.match(liveModal.innerHTML, /在线 <small>—<\/small>/);
      assert.doesNotMatch(liveModal.innerHTML, /当前没有未封禁的在线 IP/);
    }
    liveModal.close(); await settle();
    // 场景 6：切到入站页后同样轮询 runtime/iplimit 并驱动心跳点。
    ipScenario = 'active-old';
    const dot = new Control() as Control & { outerHTML?: string };
    dot.dataset.inboundDot = inboundId;
    root.groups.set('[data-inbound-dot]', [dot]);
    management.render('inbounds'); await settle();
    assert.match(dot.outerHTML ?? '', new RegExp(`class="inbound-dot is-online" data-inbound-dot="${inboundId}"`));
    ipScenario = 'shared';
    poll.callback(); await settle();
    assert.doesNotMatch(dot.outerHTML ?? '', /is-online/);
    assert.match(dot.outerHTML ?? '', /实际接入的入站未知/);
    ipScenario = 'none-recent';
    poll.callback(); await settle();
    assert.match(dot.outerHTML ?? '', new RegExp(`class="inbound-dot is-on" data-inbound-dot="${inboundId}"`));
  });
});

test('IP 超限只按未封禁的不同地址和生效上限标红，轮询恢复原按钮并区分封禁来源', async () => {
  const state = workspaceFixture();
  const client = { ...state.clients[0], enabled: true, expiresAt: null, ipLimit: 2 };
  state.clients = [client];
  const id = client.id, now = new Date().toISOString();
  const online = ['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.3'].map(ip => ({ ip, lastSeen: now }));
  const endpoint = { port: 8443, protocol: 'tcp' };
  const ban = { ...endpoint, clientId: id, ip: online[0].ip, until: new Date(Date.now() + 600_000).toISOString() };
  const view = { online, endpoints: [endpoint], banned: [] as (typeof ban & { manual?: boolean })[], limit: 2, graceUntil: undefined as string | undefined };
  const sample = { sampleState: 'ready', serverTime: now, sampledAt: now, endpointsKnown: true, clients: { [id]: view } };
  const traffic = { serverTime: now, sampledAt: now, collecting: true, totals: {}, issue: '' };
  await withPage(async url => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) return Response.json({ revision: 1, data: state });
    if (path.endsWith('/api/runtime/traffic')) return Response.json(traffic);
    if (path.endsWith('/api/runtime/iplimit')) return Response.json(sample);
    if (path.endsWith('/api/panel/subscription')) return Response.json({ data: { enabled: false } });
    return Response.json({ clients: [], botEnabled: true });
  }, async (root, _dialogs, _confirmation, timers) => {
    root.hidden = false;
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    management.render('clients');
    await settle();
    const poll = async () => { timers.find(timer => timer.delay === 5000)!.callback(); await settle(); };
    const html = () => root.querySelector('#list-content').innerHTML;
    assert.match(html(), /class="text-button is-over-limit" data-op="iplimit"[^>]*>3 \/ 2 在线 IP/);
    view.graceUntil = new Date(Date.now() + 30_000).toISOString();
    await poll();
    assert.match(html(), /is-ip-grace[^>]*>3 \/ 2 宽限中/);
    assert.doesNotMatch(html(), /is-over-limit|超限已封禁/);
    view.graceUntil = undefined;
    view.banned = [ban];
    await poll();
    assert.match(html(), /2 \/ 2 在线 IP/);
    assert.match(html(), /超限已封禁 1/);
    assert.doesNotMatch(html(), /is-over-limit/);
    view.banned.push({ ...ban, ip: online[1].ip, manual: true });
    await poll();
    assert.match(html(), /已封禁 2（超限 1）/);
    for (const other of [{ ...ban, manual: true }, { ...ban, clientId: 'other' }, { ...ban, until: now }]) {
      view.banned = [other];
      await poll();
      assert.match(html(), /已封禁 1/);
      assert.doesNotMatch(html(), /超限|is-over-limit/);
    }
    const row = new Control();
    row.dataset.clientRow = id;
    root.groups.set('[data-client-row]', [row]);
    const button = row.querySelector('[data-client-ip]').querySelector('[data-op="iplimit"]');
    view.banned = [];
    await poll();
    assert.equal(button.className, 'text-button is-over-limit');
    assert.equal(button.textContent, '3 / 2 在线 IP');
    for (const limit of [0, 3]) {
      view.limit = limit;
      await poll();
      assert.equal(button.className, 'text-button');
      assert.equal(button.textContent, `3 / ${limit || '∞'} 在线 IP`);
    }
    view.limit = 2;
    await poll();
    assert.match(button.className, /is-over-limit/);
    sample.sampleState = 'stale';
    await poll();
    assert.equal(button.className, 'text-button');
    assert.equal(button.textContent, '— / 2 在线 IP');
    sample.sampleState = 'ready';
    traffic.sampledAt = new Date(Date.now() - 60_000).toISOString();
    await poll();
    assert.equal(button.className, 'text-button');
    traffic.sampledAt = now;
    traffic.collecting = false;
    await poll();
    assert.equal(button.className, 'text-button');
    assert.equal(button.textContent, '0 / 2 在线 IP');
  });
});

test('弹窗手动封禁唯一在线 IP 后，客户端列表立即取消在线标记', async () => {
  const state = workspaceFixture();
  state.clients.forEach(client => { client.enabled = true; client.expiresAt = null; client.quotaGB = 0; });
  state.inbounds.forEach(inbound => { inbound.enabled = true; });
  const client = state.clients[0], id = client.id, inbound = state.inbounds.find(item => item.id === client.inboundId)!;
  const port = inbound.port, protocol = inbound.preset === 'hy2' ? 'udp' : 'tcp';
  const nowISO = new Date().toISOString();
  const onlineView = { enforced: true, issue: '', revision: 4, workspaceRevision: 1, serverTime: nowISO, clients: { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [], exempt: [] } } };
  const bannedView = { enforced: true, issue: '', revision: 5, workspaceRevision: 1, serverTime: nowISO, clients: { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [{ ip: '203.0.113.7', until: new Date(Date.now() + 60 * 60000).toISOString(), manual: true, port, protocol }], exempt: [] } } };
  let banned = false;
  await withPage(async url => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) return Response.json({ revision: 1, data: state });
    if (path.endsWith('/api/runtime/traffic')) return Response.json({ serverTime: nowISO, totals: { [id]: { uplink: '2000', downlink: '4000' } }, lastOnline: { [id]: nowISO }, sampledAt: nowISO, collecting: true, intervalSeconds: 2, issue: '', incomplete: false });
    if (path.endsWith('/api/runtime/iplimit')) return Response.json(banned ? bannedView : onlineView);
    if (path.endsWith('/api/runtime/iplimit/ban')) { banned = true; return Response.json(bannedView); }
    if (path.endsWith('/api/panel/subscription')) return Response.json({ data: { enabled: false } });
    return Response.json({ clients: [], botEnabled: false });
  }, async (root, dialogs) => {
    root.hidden = false;
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients');
    await settle();
    assert.match(root.querySelector('#list-content').innerHTML, /status-badge is-online/);
    assert.match(root.querySelector('#list-content').innerHTML, /1 \/ ∞ 在线 IP/);
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const modal = dialogs.find(item => item.id === 'edit-dialog')!, button = new Control();
    button.dataset.ip = '203.0.113.7'; modal.groups.set('[data-ip]', [button]);
    modal.querySelector('[data-ip-refresh]').fire(); await settle();
    button.fire(); await settle();
    modal.querySelector('[data-ip-ban]').fire(); await settle();
    const html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /0 \/ ∞ 在线 IP/);
    assert.match(html, /已封禁 1/);
    assert.doesNotMatch(html, /status-badge is-online|speed-pair/);
  });
});

test('迟到 IP 响应不覆盖更新后的封禁或失败状态', async () => {
  const state = workspaceFixture();
  state.clients.forEach(client => { client.enabled = true; client.expiresAt = null; client.quotaGB = 0; client.ipLimit = 2; });
  state.inbounds.forEach(inbound => { inbound.enabled = true; });
  const client = state.clients[0], id = client.id, inbound = state.inbounds.find(item => item.id === client.inboundId)!;
  const port = inbound.port, protocol = inbound.preset === 'hy2' ? 'udp' : 'tcp';
  const nowISO = new Date().toISOString();
  const onlineView = (rev = 1) => ({ enforced: true, issue: '', revision: 4, workspaceRevision: rev, serverTime: nowISO, clients: { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [], exempt: [] } } });
  const bannedView = { enforced: true, issue: '', revision: 5, workspaceRevision: 2, serverTime: nowISO, clients: { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [{ ip: '203.0.113.7', until: new Date(Date.now() + 60 * 60000).toISOString(), manual: true, port, protocol }], exempt: [] } } };
  let wsRev = 1, banned = false;
  let holdNextIP: ((res: Response) => void) | null = null, failNextIP = false, holdOnce = false;
  await withPage(async (url, options) => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) {
      if (options?.method === 'PUT') {
        wsRev = 2;
        const sent = JSON.parse(String(options.body));
        return Response.json({ revision: wsRev, data: sent.data, applied: true });
      }
      return Response.json({ revision: wsRev, data: state });
    }
    if (path.endsWith('/api/runtime/traffic')) return Response.json({ serverTime: nowISO, totals: { [id]: { uplink: '2000', downlink: '4000' } }, lastOnline: { [id]: nowISO }, sampledAt: nowISO, collecting: true, intervalSeconds: 2, issue: '', incomplete: false });
    if (path.endsWith('/api/runtime/iplimit/ban')) { banned = true; return Response.json(bannedView); }
    if (path.endsWith('/api/runtime/iplimit')) {
      if (failNextIP) { failNextIP = false; return Response.json({ error: 'refresh failed' }, { status: 500 }); }
      if (holdOnce) { holdOnce = false; return await new Promise<Response>(resolve => { holdNextIP = resolve; }); }
      return Response.json(banned ? bannedView : onlineView(wsRev));
    }
    if (path.endsWith('/api/panel/subscription')) return Response.json({ data: { enabled: false } });
    return Response.json({ clients: [], botEnabled: false });
  }, async (root, dialogs, _confirmation, timers) => {
    root.hidden = false;
    initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true).render('clients');
    await settle();
    const poll = timers.find(timer => timer.delay === 5000)!;
    // 1. 后台轮询早于弹窗 refresh 失败发出，旧响应晚到后不得覆盖 ipError 或恢复在线。
    holdOnce = true;
    poll.callback();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(holdNextIP);
    failNextIP = true;
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const errModal = dialogs.at(-1)!;
    assert.match(errModal.innerHTML, /refresh failed/);
    assert.match(root.querySelector('#list-content').innerHTML, /— \/ 2 在线 IP/);
    assert.doesNotMatch(root.querySelector('#list-content').innerHTML, /status-badge is-online/);
    holdNextIP!(Response.json(onlineView(wsRev))); holdNextIP = null; await settle();
    assert.doesNotMatch(root.querySelector('#list-content').innerHTML, /status-badge is-online/);
    assert.match(errModal.innerHTML, /在线 <small>—<\/small>/);
    errModal.close(); await settle();
    // 2. 保存上限后的补读挂起，关窗重开手动封禁成功后补读才返回，不得覆盖为 1 / 2 在线。
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const modal = dialogs.at(-1)!;
    const input = modal.querySelector('[data-ip-limit]');
    input.value = '2'; input.fire('input', { target: input });
    holdOnce = true;
    modal.querySelector('[data-ip-save]').fire(); await settle();
    assert.ok(holdNextIP);
    const finishSaveRead = holdNextIP as (res: Response) => void;
    holdNextIP = null;
    modal.close(); await settle();
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const banModal = dialogs.at(-1)!, button = new Control();
    button.dataset.ip = '203.0.113.7'; banModal.groups.set('[data-ip]', [button]);
    banModal.querySelector('[data-ip-refresh]').fire(); await settle();
    button.fire(); await settle();
    banModal.querySelector('[data-ip-ban]').fire(); await settle();
    assert.match(root.querySelector('#list-content').innerHTML, /0 \/ 2 在线 IP/);
    assert.doesNotMatch(root.querySelector('#list-content').innerHTML, /status-badge is-online/);
    finishSaveRead(Response.json(onlineView(wsRev))); await settle();
    assert.match(root.querySelector('#list-content').innerHTML, /0 \/ 2 在线 IP/);
    assert.doesNotMatch(root.querySelector('#list-content').innerHTML, /status-badge is-online/);
  });
});

test('核心停机重启、封禁期间后台轮询与弹窗首次失败后后台恢复保持严格一致', async () => {
  const state = workspaceFixture();
  state.clients.forEach(client => { client.enabled = true; client.expiresAt = null; client.quotaGB = 0; });
  state.inbounds.forEach(inbound => { inbound.enabled = true; });
  const client = state.clients[0], id = client.id, inbound = state.inbounds.find(item => item.id === client.inboundId)!;
  const port = inbound.port, protocol = inbound.preset === 'hy2' ? 'udp' : 'tcp';
  const nowISO = new Date().toISOString();
  const onlineView = { enforced: true, issue: '', revision: 4, workspaceRevision: 1, serverTime: nowISO, clients: { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [], exempt: [] } } };
  const bannedView = { enforced: true, issue: '', revision: 5, workspaceRevision: 1, serverTime: nowISO, clients: { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [{ ip: '203.0.113.7', until: new Date(Date.now() + 60 * 60000).toISOString(), manual: true, port, protocol }], exempt: [] } } };
  let getTraffic: () => Promise<Response> | Response = () => Response.json({ serverTime: nowISO, totals: { [id]: { uplink: '2000', downlink: '4000' } }, lastOnline: { [id]: nowISO }, sampledAt: nowISO, collecting: true, intervalSeconds: 2, issue: '', incomplete: false });
  let getIP: () => Promise<Response> | Response = () => Response.json(onlineView);
  let doBan: () => Promise<Response> | Response = () => Response.json(bannedView);
  await withPage(async url => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) return Response.json({ revision: 1, data: state });
    if (path.endsWith('/api/runtime/traffic')) return getTraffic();
    if (path.endsWith('/api/runtime/iplimit')) return getIP();
    if (path.endsWith('/api/runtime/iplimit/ban')) return doBan();
    if (path.endsWith('/api/panel/subscription')) return Response.json({ data: { enabled: false } });
    return Response.json({ clients: [], botEnabled: false });
  }, async (root, dialogs, _confirmation, timers) => {
    root.hidden = false;
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    management.render('clients');
    await settle();
    const poll = timers.find(timer => timer.delay === 5000)!;
    const html = () => root.querySelector('#list-content').innerHTML;

    // 1. 弹窗选中 IP 后，晚到的停机状态必须立即把弹窗同步更新为在线 0。
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const stopModal = dialogs.at(-1)!;
    const selBtn = new Control(); selBtn.dataset.ip = '203.0.113.7';
    stopModal.groups.set('[data-ip]', [selBtn]);
    stopModal.querySelector('[data-ip-refresh]').fire(); await settle();
    selBtn.fire();
    assert.match(stopModal.innerHTML, /在线 <small>1<\/small>/);
    assert.match(stopModal.innerHTML, /id="ip-action-panel"/);
    let finishTraffic!: (res: Response) => void;
    getTraffic = () => new Promise(resolve => { finishTraffic = resolve; });
    poll.callback(); await new Promise(resolve => setImmediate(resolve));
    finishTraffic(Response.json({ serverTime: nowISO, totals: { [id]: { uplink: '2000', downlink: '4000' } }, lastOnline: { [id]: nowISO }, sampledAt: nowISO, collecting: false, intervalSeconds: 2, issue: '', incomplete: false }));
    await settle();
    assert.match(html(), /0 \/ ∞ 在线 IP/);
    assert.match(stopModal.innerHTML, /在线 <small>0<\/small>/);
    stopModal.close(); await settle();

    // 2. 重启重新开始采集时，在收到新一代 IP 快照前绝不用停机前旧 IP 恢复在线标记。
    let finishRestartIP!: (res: Response) => void;
    getTraffic = () => Response.json({ serverTime: nowISO, totals: { [id]: { uplink: '2000', downlink: '4000' } }, lastOnline: { [id]: nowISO }, sampledAt: nowISO, collecting: true, intervalSeconds: 2, issue: '', incomplete: false });
    getIP = () => new Promise(resolve => { finishRestartIP = resolve; });
    poll.callback(); await settle();
    assert.match(html(), /— \/ ∞ 在线 IP/);
    assert.doesNotMatch(html(), /status-badge is-online/);
    finishRestartIP(Response.json(onlineView)); await settle();
    assert.match(html(), /1 \/ ∞ 在线 IP/);
    assert.match(html(), /status-badge is-online/);

    // 3. 弹窗首次读取失败且焦点在 IP 上限输入框时，后台轮询恢复成功应解锁“保存上限”并同步弹窗在线数。
    getIP = () => Response.json({ error: 'first read failed' }, { status: 500 });
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const recoverModal = dialogs.at(-1)!;
    assert.match(recoverModal.innerHTML, /first read failed/);
    assert.match(recoverModal.innerHTML, /在线 <small>—<\/small>/);
    const limitFocus = recoverModal.querySelector('[data-ip-limit]');
    limitFocus.dataset.ipLimit = '';
    recoverModal.contains = ((el: unknown) => el === limitFocus) as unknown as () => boolean;
    (document as unknown as { activeElement: unknown }).activeElement = limitFocus;
    getIP = () => Response.json(onlineView);
    poll.callback(); await settle();
    assert.match(html(), /1 \/ ∞ 在线 IP/);
    assert.match(recoverModal.innerHTML, /在线 <small>1<\/small>/);
    assert.doesNotMatch(recoverModal.innerHTML, /first read failed/);
    assert.doesNotMatch(recoverModal.innerHTML, /data-ip-save[^>]*disabled/);
    (document as unknown as { activeElement: unknown }).activeElement = null;

    // 4. 封禁进行期间触发停机流量轮询与旧轮询，封禁成功后仍必须写入封禁记录、显示已封禁 1，且停机后再重启保持一致。
    const button = new Control();
    button.dataset.ip = '203.0.113.7'; recoverModal.groups.set('[data-ip]', [button]);
    recoverModal.querySelector('[data-ip-refresh]').fire(); await settle();
    button.fire(); await settle();
    let finishBan!: (res: Response) => void;
    doBan = () => new Promise(resolve => { finishBan = resolve; });
    recoverModal.querySelector('[data-ip-ban]').fire(); await settle();
    getTraffic = () => Response.json({ serverTime: nowISO, totals: { [id]: { uplink: '2000', downlink: '4000' } }, lastOnline: { [id]: nowISO }, sampledAt: nowISO, collecting: false, intervalSeconds: 2, issue: '', incomplete: false });
    poll.callback(); await settle();
    finishBan(Response.json(bannedView)); await settle();
    assert.match(html(), /0 \/ ∞ 在线 IP/);
    assert.match(html(), /已封禁 1/);
    assert.doesNotMatch(html(), /status-badge is-online/);
    assert.match(recoverModal.innerHTML, /封禁已生效/);
    assert.match(recoverModal.innerHTML, /已封禁 <small>1<\/small>/);
    recoverModal.close(); await settle();

    // 5. 运行状态暂失联（setRuntime(null)）后同修订核心带着新 startedAt 重启，收到新 IP 快照前屏蔽旧在线。
    getTraffic = () => Response.json({ serverTime: nowISO, totals: { [id]: { uplink: '2000', downlink: '4000' } }, lastOnline: { [id]: nowISO }, sampledAt: nowISO, collecting: true, intervalSeconds: 2, issue: '', incomplete: false });
    getIP = () => Response.json(onlineView);
    poll.callback(); await settle();
    assert.match(html(), /status-badge is-online/);
    management.setRuntime({ running: true, version: '26.7.28', workspaceRevision: 1, settingsRevision: 1, inbounds: 1, startedAt: '2026-12-09T01:00:00Z' }, Date.now());
    management.setRuntime(null, Date.now());
    let finishNewGen!: (res: Response) => void;
    getIP = () => new Promise(resolve => { finishNewGen = resolve; });
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const restartModal = dialogs.at(-1)!;
    // 先等首次 refresh 返回后，再模拟同修订新 startedAt 重启。
    finishNewGen(Response.json(onlineView)); await settle();
    assert.match(restartModal.innerHTML, /在线 <small>1<\/small>/);
    getIP = () => new Promise(resolve => { finishNewGen = resolve; });
    management.setRuntime({ running: true, version: '26.7.28', workspaceRevision: 1, settingsRevision: 1, inbounds: 1, startedAt: '2026-12-09T01:05:00Z' }, Date.now());
    assert.match(html(), /— \/ ∞ 在线 IP/);
    assert.doesNotMatch(html(), /status-badge is-online/);
    assert.match(restartModal.innerHTML, /在线 <small>—<\/small>/);
    finishNewGen(Response.json(onlineView)); await settle();
    assert.match(html(), /1 \/ ∞ 在线 IP/);
    assert.match(restartModal.innerHTML, /在线 <small>1<\/small>/);
    restartModal.close(); await settle();
  });
});

test('多入站客户端按生效端口与待解封状态判定；原地更新不替换回焦按钮且正确插拔封禁徽标', async () => {
  const state = workspaceFixture();
  const in0 = state.inbounds[0], in1 = state.inbounds[1];
  in0.enabled = true; in1.enabled = true;
  const c0 = { ...state.clients[0], enabled: true, expiresAt: null, quotaGB: 0, inboundIds: [in0.id, in1.id] };
  state.clients = [c0];
  state.inbounds = [in0, in1];
  const nowISO = new Date().toISOString();
  const futureISO = new Date(Date.now() + 60 * 60000).toISOString();
  const pastISO = new Date(Date.now() - 60_000).toISOString();
  const port0 = in0.port, proto0 = in0.preset === 'hy2' ? 'udp' : 'tcp';
  const port1 = in1.port, proto1 = in1.preset === 'hy2' ? 'udp' : 'tcp';
  let stage: 'partial' | 'full' | 'unapplied-second' | 'endpoints-omitted' | 'expired-pending' | 'offline' = 'partial';
  await withPage(async url => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) return Response.json({ revision: 2, data: state });
    if (path.endsWith('/api/runtime/traffic')) return Response.json({ serverTime: nowISO, totals: { [c0.id]: { uplink: '2000', downlink: '4000' } }, lastOnline: { [c0.id]: nowISO }, sampledAt: nowISO, collecting: true, intervalSeconds: 2, issue: '', incomplete: false });
    if (path.endsWith('/api/runtime/iplimit')) {
      const bans = stage === 'partial' || stage === 'unapplied-second' || stage === 'endpoints-omitted'
        ? [{ ip: '203.0.113.7', until: futureISO, port: port0, protocol: proto0 }]
        : stage === 'expired-pending'
          ? [{ ip: '203.0.113.7', until: pastISO, port: port0, protocol: proto0 }, { ip: '203.0.113.7', until: pastISO, port: port1, protocol: proto1 }]
          : [{ ip: '203.0.113.7', until: futureISO, port: port0, protocol: proto0 }, { ip: '203.0.113.7', until: futureISO, port: port1, protocol: proto1 }];
      const endpoints = stage === 'unapplied-second'
        ? [{ port: port0, protocol: proto0 }]
        : stage === 'endpoints-omitted'
          ? undefined
          : [{ port: port0, protocol: proto0 }, { port: port1, protocol: proto1 }];
      const online = stage === 'offline' ? [] : [{ ip: '203.0.113.7', lastSeen: nowISO }];
      const clientView: Record<string, unknown> = { online, banned: stage === 'offline' ? [] : bans, exempt: [] };
      if (endpoints !== undefined) clientView.endpoints = endpoints;
      return Response.json({ enforced: true, endpointsKnown: stage !== 'endpoints-omitted', issue: '', revision: 1, workspaceRevision: 2, serverTime: nowISO, clients: { [c0.id]: clientView } });
    }
    if (path.endsWith('/api/panel/subscription')) return Response.json({ data: { enabled: false } });
    return Response.json({ clients: [], botEnabled: false });
  }, async (root, dialogs, _confirmation, timers) => {
    root.hidden = false;
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    management.setRuntime({ running: true, version: '26.7.28', workspaceRevision: 2, settingsRevision: 1, inbounds: 2 }, Date.now());
    management.render('clients');
    await settle();
    const poll = timers.find(timer => timer.delay === 5000)!;
    // 部分端口封禁：仍视为在线且弹窗展示在线 1。
    let html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /1 \/ ∞ 在线 IP/);
    assert.match(html, /已封禁 1/);
    assert.match(html, /status-badge is-online/);
    clickWorkspace(root, 'op', 'iplimit', c0.id); await settle();
    assert.match(dialogs.at(-1)!.innerHTML, /在线 <small>1<\/small>/);
    dialogs.at(-1)!.close(); await settle();
    // 全部关联端口都封禁：在线 IP 变为 0 且撤下在线状态。
    stage = 'full';
    poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /0 \/ ∞ 在线 IP/);
    assert.doesNotMatch(html, /status-badge is-online/);
    clickWorkspace(root, 'op', 'iplimit', c0.id); await settle();
    assert.match(dialogs.at(-1)!.innerHTML, /在线 <small>0<\/small>/);
    dialogs.at(-1)!.close(); await settle();
    // 第二入站仅保存为草稿、核心实际仍只生效第 1 端口时：唯一生效端口已封禁即算离线（0 / ∞）。
    stage = 'unapplied-second';
    poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /0 \/ ∞ 在线 IP/);
    assert.doesNotMatch(html, /status-badge is-online/);
    clickWorkspace(root, 'op', 'iplimit', c0.id); await settle();
    assert.match(dialogs.at(-1)!.innerHTML, /在线 <small>0<\/small>/);
    dialogs.at(-1)!.close(); await settle();
    // 生效端口未知（endpointsKnown: false）且 runtime 状态暂失联时，setRuntime(null) 立即触发保守判定，不依赖下次轮询。
    stage = 'endpoints-omitted';
    poll.callback(); await settle();
    management.setRuntime(null, Date.now());
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /0 \/ ∞ 在线 IP/);
    assert.doesNotMatch(html, /status-badge is-online/);
    clickWorkspace(root, 'op', 'iplimit', c0.id); await settle();
    assert.match(dialogs.at(-1)!.innerHTML, /在线 <small>0<\/small>/);
    dialogs.at(-1)!.close(); await settle();
    // 已到期但仍在 banned 列表待解封时，不得提前把该 IP 同时放到“在线”组。
    stage = 'expired-pending';
    poll.callback(); await settle();
    html = root.querySelector('#list-content').innerHTML;
    assert.match(html, /0 \/ ∞ 在线 IP/);
    assert.doesNotMatch(html, /status-badge is-online/);
    clickWorkspace(root, 'op', 'iplimit', c0.id); await settle();
    assert.match(dialogs.at(-1)!.innerHTML, /在线 <small>0<\/small>/);
    assert.match(dialogs.at(-1)!.innerHTML, /已封禁 <small>1<\/small>/);
    assert.match(dialogs.at(-1)!.innerHTML, /待解封/);
    dialogs.at(-1)!.close(); await settle();

    // 真实行局部更新分支：键盘打开弹窗后（焦点进入弹窗），首次查询不得重写 ipTarget.innerHTML 销毁回焦按钮，且正确插拔封禁徽标。
    stage = 'offline';
    poll.callback(); await settle();
    const row = new Control();
    row.dataset.clientRow = c0.id;
    const ipTarget = new Control() as Control & { insertBefore?: (node: Control, ref: Control | null) => void; attrs?: Map<string, string> };
    const opener = new Control();
    opener.textContent = '0 / ∞ 在线 IP';
    let focusReturned = 0;
    opener.focus = () => { focusReturned++; };
    const subEl = new Control();
    subEl.textContent = '订阅已停用（全局）';
    let bannedBadge: (Control & { attrs?: Map<string, string> }) | null = null;
    ipTarget.querySelector = ((selector: string) => {
      if (selector === '[data-op="iplimit"]') return opener;
      if (selector === '[data-ip-sub]') return subEl;
      if (selector === '[data-ip-banned]') return bannedBadge as unknown as Control;
      return null as unknown as Control;
    }) as (selector: string) => Control;
    ipTarget.insertBefore = (node: Control) => {
      const tagged = node as Control & { attrs?: Map<string, string> };
      if (tagged.attrs?.has('data-ip-banned')) {
        bannedBadge = tagged;
        bannedBadge.remove = () => { bannedBadge = null; };
      }
    };
    const getBanned = () => bannedBadge;
    const origCreate = document.createElement;
    document.createElement = ((tag: string) => {
      const el = origCreate(tag) as unknown as Control & { attrs?: Map<string, string> };
      el.attrs = new Map();
      (el as unknown as { setAttribute: (k: string, v: string) => void }).setAttribute = (k: string, v: string) => { el.attrs!.set(k, v); };
      return el as unknown as HTMLElement;
    }) as typeof document.createElement;
    const descriptor = Object.getOwnPropertyDescriptor(Control.prototype, 'innerHTML')!;
    Object.defineProperty(ipTarget, 'innerHTML', {
      set(value: string) { opener.isConnected = false; descriptor.set!.call(this, value); },
      get() { return descriptor.get!.call(this); },
    });
    row.controls.set('[data-client-ip]', ipTarget);
    root.groups.set('[data-client-row]', [row]);

    // 先将焦点放在 opener 上打开弹窗，随后 showModal 将焦点移入弹窗，后台转入 partial（插入封禁徽标）。
    (document as unknown as { activeElement: unknown }).activeElement = opener;
    stage = 'partial';
    const button = new Control(); button.dataset.op = 'iplimit'; button.dataset.id = c0.id;
    root.fire('click', { target: button });
    const activeModal = dialogs.at(-1)!;
    (document as unknown as { activeElement: unknown }).activeElement = activeModal.querySelector('[data-close]');
    await settle();
    assert.equal(opener.isConnected, true, '打开弹窗后首次刷新不得替换原按钮');
    assert.equal(opener.textContent, '1 / ∞ 在线 IP');
    assert.ok(getBanned(), '首次出现封禁时应就地插入封禁徽标');
    assert.equal(getBanned()!.textContent, '已封禁 1');
    // 关闭弹窗，验证焦点正确回到未断开的原 opener 按钮；随后恢复 offline 并移除封禁徽标。
    activeModal.close(); await settle();
    assert.equal(focusReturned, 1);
    stage = 'offline';
    poll.callback(); await settle();
    assert.equal(opener.textContent, '0 / ∞ 在线 IP');
    assert.equal(getBanned(), null, '封禁消除后应就地移除封禁徽标');
    assert.doesNotMatch(row.querySelector('[data-client-last]').innerHTML, /status-badge is-online/);
    document.createElement = origCreate;
  });
});

test('停机慢轮询恢复解锁、重开弹窗不丢慢封禁、换代清选中且无变化不重建时长下拉框', async () => {
  const state = workspaceFixture();
  state.clients.forEach(client => { client.enabled = true; client.expiresAt = null; client.quotaGB = 0; });
  state.inbounds.forEach(inbound => { inbound.enabled = true; });
  const client = state.clients[0], id = client.id, inbound = state.inbounds.find(item => item.id === client.inboundId)!;
  const port = inbound.port, protocol = inbound.preset === 'hy2' ? 'udp' : 'tcp';
  const nowISO = new Date().toISOString();
  const onlineView = { enforced: true, endpointsKnown: true, issue: '', revision: 4, workspaceRevision: 1, serverTime: nowISO, clients: { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [], exempt: [], endpoints: [{ port, protocol }] } } };
  const bannedView = { enforced: true, endpointsKnown: true, issue: '', revision: 5, workspaceRevision: 1, serverTime: nowISO, clients: { [id]: { online: [{ ip: '203.0.113.7', lastSeen: nowISO }], banned: [{ ip: '203.0.113.7', until: new Date(Date.now() + 60 * 60000).toISOString(), manual: true, port, protocol }], exempt: [], endpoints: [{ port, protocol }] } } };
  let collecting = false, banCalls = 0;
  let getIP: () => Promise<Response> | Response = () => Response.json(onlineView);
  let doBan: () => Promise<Response> | Response = () => { banCalls++; return Response.json(bannedView); };
  await withPage(async url => {
    const path = String(url);
    if (path.endsWith('/api/workspace')) return Response.json({ revision: 1, data: state });
    if (path.endsWith('/api/runtime/traffic')) return Response.json({ serverTime: nowISO, totals: { [id]: { uplink: '2000', downlink: '4000' } }, lastOnline: { [id]: nowISO }, sampledAt: nowISO, collecting, intervalSeconds: 2, issue: '', incomplete: false });
    if (path.endsWith('/api/runtime/iplimit')) return getIP();
    if (path.endsWith('/api/runtime/iplimit/ban')) return doBan();
    if (path.endsWith('/api/panel/subscription')) return Response.json({ data: { enabled: false } });
    return Response.json({ clients: [], botEnabled: false });
  }, async (root, dialogs, _confirmation, timers) => {
    root.hidden = false;
    const management = initManagement(root as unknown as HTMLElement, () => {}, () => {}, () => {}, true);
    management.setRuntime({ running: true, version: '26.7.28', workspaceRevision: 1, settingsRevision: 1, inbounds: 1, startedAt: '2026-12-09T01:00:00Z' }, Date.now());
    management.render('clients');
    await settle();
    const poll = timers.find(timer => timer.delay === 5000)!;
    const html = () => root.querySelector('#list-content').innerHTML;

    // 1. 停机态下首次读取失败且输入框聚焦：后续停机轮询即使 traffic 先返回，IP GET 恢复成功仍必须清除错误并解锁保存。
    getIP = () => Response.json({ error: 'first failed while stopped' }, { status: 500 });
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const stoppedModal = dialogs.at(-1)!;
    assert.match(stoppedModal.innerHTML, /first failed while stopped/);
    const limitFocus = stoppedModal.querySelector('[data-ip-limit]');
    limitFocus.dataset.ipLimit = '';
    stoppedModal.contains = ((el: unknown) => el === limitFocus) as unknown as () => boolean;
    (document as unknown as { activeElement: unknown }).activeElement = limitFocus;
    let finishSlowIP!: (res: Response) => void;
    getIP = () => new Promise(resolve => { finishSlowIP = resolve; });
    poll.callback(); await new Promise(resolve => setImmediate(resolve));
    finishSlowIP(Response.json(onlineView)); await settle();
    assert.doesNotMatch(stoppedModal.innerHTML, /first failed while stopped/);
    assert.doesNotMatch(stoppedModal.innerHTML, /data-ip-save[^>]*disabled/);
    (document as unknown as { activeElement: unknown }).activeElement = null;
    stoppedModal.close(); await settle();

    // 2. 在线恢复并选中 IP 时，无变化轮询不得重建 [data-ip-duration]；核心换代重启则撤下失效选中并阻止封禁 POST。
    collecting = true;
    getIP = () => Response.json(onlineView);
    poll.callback(); await settle();
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const activeModal = dialogs.at(-1)!;
    const ipBtn = new Control(); ipBtn.dataset.ip = '203.0.113.7';
    activeModal.groups.set('[data-ip]', [ipBtn]);
    activeModal.querySelector('[data-ip-refresh]').fire(); await settle();
    ipBtn.fire();
    const selectCtrl = activeModal.querySelector('[data-ip-duration]');
    selectCtrl.dataset.ipDuration = '';
    (document as unknown as { activeElement: unknown }).activeElement = selectCtrl;
    activeModal.contains = ((el: unknown) => el === selectCtrl) as unknown as () => boolean;
    poll.callback(); await settle();
    assert.equal(activeModal.querySelector('[data-ip-duration]'), selectCtrl, '弹窗内容无变化时不得重建时长下拉框');
    (document as unknown as { activeElement: unknown }).activeElement = null;
    getIP = () => new Promise(() => {});
    management.setRuntime({ running: true, version: '26.7.28', workspaceRevision: 1, settingsRevision: 1, inbounds: 1, startedAt: '2026-12-09T01:02:00Z' }, Date.now());
    assert.doesNotMatch(activeModal.innerHTML, /id="ip-action-panel"/);
    activeModal.querySelector('[data-ip-ban]')?.fire(); await settle();
    assert.equal(banCalls, 0);
    activeModal.close(); await settle();

    // 3. 封禁 POST 尚未返回时关闭并重开弹窗（新 refresh GET 读到封禁前状态），随后慢 POST 成功仍必须更新已封禁 1 并撤下在线。
    getIP = () => Response.json(onlineView);
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    const reopen1 = dialogs.at(-1)!;
    const ipBtn2 = new Control(); ipBtn2.dataset.ip = '203.0.113.7';
    reopen1.groups.set('[data-ip]', [ipBtn2]);
    reopen1.querySelector('[data-ip-refresh]').fire(); await settle();
    ipBtn2.fire();
    let finishSlowBan!: (res: Response) => void;
    doBan = () => { banCalls++; return new Promise(resolve => { finishSlowBan = resolve; }); };
    reopen1.querySelector('[data-ip-ban]').fire(); await settle();
    assert.equal(banCalls, 1);
    reopen1.close(); await settle();
    clickWorkspace(root, 'op', 'iplimit', id); await settle();
    finishSlowBan(Response.json(bannedView)); await settle();
    assert.match(html(), /0 \/ ∞ 在线 IP/);
    assert.match(html(), /已封禁 1/);
    assert.doesNotMatch(html(), /status-badge is-online/);
    assert.match(dialogs.at(-1)!.innerHTML, /已封禁 <small>1<\/small>/);
    dialogs.at(-1)!.close(); await settle();
  });
});
