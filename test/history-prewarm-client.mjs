/**
 * 历史预加载 client.js 侧回归（2026-12-21）。
 *
 * 真跑 lib/client.js：用假 DOM 提供左侧栏 data-row-key 行、假定时器/时钟和 fetch。
 * 验证当前页稳定前不乱发、只上报匹配行、展开折叠/选中变化会重发、心跳不重载、
 * 用户输入只旁听并节流上报、按住的 duration 由 Host 管、网络失败能重试且不重装。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = readFileSync(join(root, 'lib', 'client.js'), 'utf8');
const BASE = '/dsh-context-steward-prewarm';
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };

function element(attrs, { hidden = false, layoutThrows = false } = {}) {
  return {
    attrs,
    hidden,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getClientRects() {
      if (layoutThrows) throw new Error('layout read must not happen during polling');
      return this.hidden ? [] : [{ width: 100, height: 24 }];
    },
    getBoundingClientRect() {
      if (layoutThrows) throw new Error('layout read must not happen during polling');
      return this.hidden ? { width: 0, height: 0 } : { width: 100, height: 24 };
    },
  };
}

function makeHarness({ layoutThrows = false, observe = false } = {}) {
  const clock = { now: 100000 };
  const RealDate = Date;
  function FakeDate(...args) { return new RealDate(...args); }
  FakeDate.now = () => clock.now;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  FakeDate.prototype = RealDate.prototype;

  const rows = [
    element({ 'data-row-key': 'workspace:w0', 'aria-expanded': 'true' }, { layoutThrows }),
    element({ 'data-row-key': 'session:session-aaaa1111', 'aria-selected': 'true' }, { layoutThrows }),
    element({ 'data-row-key': 'session:session-aaaa2222', 'aria-selected': 'false' }, { layoutThrows }),
    element({ 'data-row-key': 'workspace:w-hidden', 'aria-expanded': 'true' }, { hidden: true, layoutThrows }),
    element({ 'data-row-key': 'session:session-hidden-xx', 'aria-selected': 'false' }, { hidden: true, layoutThrows }),
    element({ 'data-row-key': 'workspace:w1', 'aria-expanded': 'false' }, { layoutThrows }),
    element({ 'data-row-key': 'workspace:w2', 'aria-expanded': 'true' }, { layoutThrows }),
    element({ 'data-row-key': 'session:session-bbbb1111', 'aria-selected': 'false' }, { layoutThrows }),
    element({ 'data-row-key': 'tool:not-a-session', 'aria-selected': 'true' }, { layoutThrows }),
  ];
  const container = {
    parentElement: null,
    contains(node) { return rows.includes(node); },
  };
  for (const row of rows) row.parentElement = container;
  let rowQueries = 0;
  let flowCount = 3;
  const listeners = {};
  const appended = [];
  const document = {
    readyState: 'complete',
    head: { appendChild(node) { appended.push(node); return node; } },
    createElement(tag) { return { tag, id: '', textContent: '' }; },
    getElementById(id) { return appended.find(n => n.id === id) ?? null; },
    querySelectorAll(selector) {
      if (selector === '[data-row-key]') { rowQueries += 1; return rows; }
      if (selector === '[data-row-key^="session:"]') {
        return rows.filter(row => String(row.attrs['data-row-key'] || '').startsWith('session:'));
      }
      if (selector === '[data-chat-flow-key]') return Array.from({ length: flowCount }, () => ({}));
      return [];
    },
    addEventListener(type, fn, options) { (listeners[type] ||= []).push({ fn, options }); },
    removeEventListener() {},
  };

  const timers = new Map();
  let nextTimer = 1;
  const intervals = [];
  const win = {
    __ModuleLoader__: { load(def) { win.__def = def; } },
    getComputedStyle(el) { return el.hidden ? { display: 'none', visibility: 'visible' } : { display: 'block', visibility: 'visible' }; },
    setTimeout(fn, ms) { const id = nextTimer++; timers.set(id, { at: clock.now + Math.max(0, ms || 0), fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval() {},
  };
  const observerInstances = [];
  if (observe) {
    function FakeMutationObserver(callback) {
      this.callback = callback;
      this.connected = false;
      this.root = null;
      this.options = null;
      observerInstances.push(this);
    }
    FakeMutationObserver.prototype.observe = function (root, options) {
      this.connected = true;
      this.root = root;
      this.options = options;
    };
    FakeMutationObserver.prototype.disconnect = function () { this.connected = false; };
    win.MutationObserver = FakeMutationObserver;
  }
  let failPlan = false;
  let statePayload = { ok: true, ready: true, ordered: [], states: {} };
  const fetches = [];
  const fakeFetch = (url, init) => {
    fetches.push({ url, init });
    if (url === '/dsh-context-steward-sound/last') return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, seq: 0, at: 0, askSeq: 0, askAt: 0 }) });
    if (url === BASE + '/plan' && failPlan) return Promise.reject(new Error('network down'));
    if (url === BASE + '/plan' || url === BASE + '/activity') return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    if (url === BASE + '/state') return Promise.resolve({ ok: true, status: 200, json: async () => statePayload });
    return Promise.reject(new Error('unexpected url ' + url));
  };
  const fn = new Function(
    'window', 'location', 'document', 'console', 'fetch', 'setTimeout', 'clearTimeout',
    'setInterval', 'clearInterval', 'require', 'AbortController', 'Audio', 'Date',
    bundle + '\nreturn 1;',
  );
  fn(win, { search: '' }, document, { info() {}, log() {}, warn() {}, error() {} }, fakeFetch,
    win.setTimeout, win.clearTimeout, win.setInterval, win.clearInterval,
    () => { throw new Error('react not installed in this unit harness'); }, AbortController, undefined, FakeDate);
  const exported = win.__def.factory(() => { throw new Error('unexpected require'); });
  async function advance(ms) {
    const target = clock.now + ms;
    for (let guard = 0; guard < 10000; guard += 1) {
      let pick = null;
      for (const [id, timer] of timers) {
        if (timer.at > target) continue;
        if (pick === null || timer.at < pick.at || (timer.at === pick.at && id < pick.id)) pick = { id, ...timer };
      }
      if (pick === null) break;
      timers.delete(pick.id);
      clock.now = Math.max(clock.now, pick.at);
      pick.fn();
      await flush();
    }
    clock.now = Math.max(clock.now, target);
    await flush();
  }
  return {
    exported, rows, listeners, fetches, timers, intervals, clock, advance,
    container, observerInstances,
    get rowQueries() { return rowQueries; },
    fireMutation() { for (const instance of observerInstances) if (instance.connected) instance.callback(); },
    setFlow(count) { flowCount = count; },
    setFailPlan(value) { failPlan = value; },
    setState(value) { statePayload = value; },
  };
}

test('当前页稳定前不上报；稳定后按真实 DOM 顺序上报并选中当前', async () => {
  const h = makeHarness();
  h.setFlow(0);
  h.exported.apply({});
  await flush();
  assert.equal(h.win?.installed, undefined);
  assert.equal(h.fetches.filter(f => f.url.startsWith(BASE)).length, 0, '还未到第一拍');
  assert.equal(h.intervals[0].ms, 1000, '原有提示音轮询不受影响');
  // 空白页没有 flow：至少等 3.5 秒且安静 900ms；提前不允许预加载。
  await h.advance(3000);
  assert.equal(h.fetches.filter(f => f.url === BASE + '/plan').length, 0);
  h.setFlow(3); // 当前大页第一把 React 行出现
  await h.advance(250);
  assert.equal(h.fetches.filter(f => f.url === BASE + '/plan').length, 0, '刚出现还在稳定窗口');
  h.setFlow(4); // 又挂载出新批，窗口必须重计
  await h.advance(750);
  assert.equal(h.fetches.filter(f => f.url === BASE + '/plan').length, 0);
  await h.advance(500);
  const plans = h.fetches.filter(f => f.url === BASE + '/plan');
  assert.equal(plans.length, 1);
  assert.equal(plans[0].init.method, 'POST');
  assert.equal(plans[0].init.cache, 'no-store');
  assert.equal(plans[0].init.keepalive, true);
  const body = JSON.parse(plans[0].init.body);
  assert.equal(body.pageReady, true);
  assert.equal(body.currentSid, 'session-aaaa1111');
  assert.deepEqual(body.rows, [
    { kind: 'workspace', key: 'w0', expanded: true },
    { kind: 'session', id: 'session-aaaa1111' },
    { kind: 'session', id: 'session-aaaa2222' },
    { kind: 'workspace', key: 'w1', expanded: false },
    { kind: 'workspace', key: 'w2', expanded: true },
    { kind: 'session', id: 'session-bbbb1111' },
  ]);
  // 二次 apply 不重装定时器/手势监听。
  const timersBefore = h.timers.size;
  const listenersBefore = h.listeners.pointerdown?.length;
  h.exported.apply({});
  await flush();
  assert.equal(h.timers.size, timersBefore);
  assert.equal(h.listeners.pointerdown.length, listenersBefore);
});

test('展开/折叠立即重发；稳定后每 5 秒心跳同一计划；失败可重试', async () => {
  const h = makeHarness();
  h.exported.apply({});
  await h.advance(1250);
  const planCalls = () => h.fetches.filter(f => f.url === BASE + '/plan');
  assert.equal(planCalls().length, 1);
  const w1 = h.rows.find(r => r.attrs['data-row-key'] === 'workspace:w1');
  w1.setAttribute('aria-expanded', 'true');
  await h.advance(300);
  assert.equal(planCalls().length, 2);
  assert.equal(JSON.parse(planCalls()[1].init.body).rows.find(r => r.key === 'w1').expanded, true);
  const lastBody = planCalls()[1].init.body;
  await h.advance(5100);
  const heartbeats = planCalls().slice(2);
  assert.equal(heartbeats.length, 1);
  assert.equal(heartbeats[0].init.body, lastBody);
  // 网络失败：不把失败计划标成已发；约 1 秒后重试同一计划，成功后不再刷。
  h.setFailPlan(true);
  w1.setAttribute('aria-expanded', 'false');
  const beforeFail = planCalls().length;
  await h.advance(300);
  assert.equal(planCalls().length, beforeFail + 1);
  h.setFailPlan(false);
  await h.advance(1300);
  const afterRetry = planCalls().slice(beforeFail);
  assert.ok(afterRetry.length >= 2, '失败后必须重试');
  assert.equal(afterRetry.at(-1).init.body, afterRetry[0].init.body);
  const settled = planCalls().length;
  await h.advance(2000);
  assert.equal(planCalls().length, settled, '同一失败计划成功一次后不再刷');
});

test('用户手势只旁听并节流上报；不调用 preventDefault/stopPropagation', async () => {
  const h = makeHarness();
  h.exported.apply({});
  await h.advance(1250);
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    assert.equal(h.listeners[type].length, 1);
    assert.equal(h.listeners[type][0].options.capture, true);
    assert.equal(h.listeners[type][0].options.passive, true);
  }
  let prevented = 0;
  let stopped = 0;
  const evt = { preventDefault() { prevented += 1; }, stopPropagation() { stopped += 1; } };
  const activity = () => h.fetches.filter(f => f.url === BASE + '/activity');
  h.listeners.pointerdown[0].fn(evt);
  await flush();
  assert.equal(activity().length, 1);
  assert.deepEqual(JSON.parse(activity()[0].init.body), { at: h.clock.now });
  assert.equal(prevented, 0);
  assert.equal(stopped, 0);
  await h.advance(50);
  h.listeners.keydown[0].fn(evt);
  await flush();
  assert.equal(activity().length, 1, '120ms 内节流');
  await h.advance(100);
  h.listeners.wheel[0].fn(evt);
  await flush();
  assert.equal(activity().length, 2, '停止操作后的新一波手势会再续期');
  assert.equal(prevented, 0);
  assert.equal(stopped, 0);
});

test('侧栏快照不强制布局：getClientRects/getBoundingClientRect 抛错仍能上报', async () => {
  const h = makeHarness({ layoutThrows: true });
  h.exported.apply({});
  await h.advance(1250);
  const plans = h.fetches.filter(f => f.url === BASE + '/plan');
  assert.equal(plans.length, 1, '不能因为排版读取抛错而漏报预加载计划');
  const body = JSON.parse(plans[0].init.body);
  assert.equal(body.rows.some(row => row.key === 'w-hidden' || row.id === 'session-hidden-xx'), false);
  assert.deepEqual(body.rows.map(row => row.kind === 'workspace' ? 'w:' + row.key : 's:' + row.id), [
    'w:w0', 's:session-aaaa1111', 's:session-aaaa2222', 'w:w1', 'w:w2', 's:session-bbbb1111',
  ]);
});

test('选中切换先上报 pageReady:false 暂停，等新页稳定后才报新计划', async () => {
  const h = makeHarness();
  h.exported.apply({});
  await h.advance(1250);
  const plans = () => h.fetches.filter(f => f.url === BASE + '/plan');
  assert.equal(plans().length, 1);
  const original = JSON.parse(plans()[0].init.body);
  h.rows[1].setAttribute('aria-selected', 'false');
  h.rows[2].setAttribute('aria-selected', 'true');
  await h.advance(300);
  assert.equal(plans().length, 2, '选中改变后须先发暂停');
  const pause = JSON.parse(plans()[1].init.body);
  assert.equal(pause.pageReady, false);
  assert.equal(pause.currentSid, 'session-aaaa2222');
  assert.deepEqual(pause.rows, original.rows, '暂停时带上一份稳定行，避免宿主误清其它已热项');
  await h.advance(500);
  assert.equal(plans().length, 2, '新页未静默满 900ms 不得恢复');
  await h.advance(1000);
  const ready = plans().slice(2).map(call => JSON.parse(call.init.body));
  assert.ok(ready.length >= 1, '新页稳定后必须重发 ready 计划');
  assert.equal(ready.at(-1).pageReady, true);
  assert.equal(ready.at(-1).currentSid, 'session-aaaa2222');
});

test('MutationObserver 路径：只观察侧栏公共祖先，安静时不每拍扫 DOM，变更才重扫', async () => {
  const h = makeHarness({ observe: true });
  h.exported.apply({});
  await h.advance(1250);
  const plans = () => h.fetches.filter(f => f.url === BASE + '/plan');
  assert.equal(plans().length, 1);
  assert.ok(h.observerInstances.length >= 1);
  const active = h.observerInstances.at(-1);
  assert.equal(active.root, h.container, '只能盯侧栏容器，不能爬到 body/html');
  assert.equal(active.options.attributes, true);
  assert.equal(active.options.subtree, true);
  const scans = h.rowQueries;
  await h.advance(3000);
  assert.equal(h.rowQueries, scans, '没有侧栏变更、未到心跳扫描时不得反复查询 DOM');
  h.rows[1].setAttribute('aria-selected', 'false');
  h.rows[2].setAttribute('aria-selected', 'true');
  h.fireMutation();
  await h.advance(300);
  assert.ok(h.rowQueries > scans, '侧栏属性变更应触发重扫');
  assert.equal(JSON.parse(plans().at(-1).init.body).pageReady, false);
});

test('点击会话行即可切换：即使 aria-selected 短暂滞后，也立即暂停并上报新当前项', async () => {
  const h = makeHarness();
  h.exported.apply({});
  await h.advance(1250);
  const plans = () => h.fetches.filter(f => f.url === BASE + '/plan').map(f => JSON.parse(f.init.body));
  assert.equal(plans().length, 1);
  assert.equal(h.listeners.click?.length, 1, '必须监听行点击');
  const target = {
    closest(selector) {
      if (selector.includes('button')) return null;
      if (selector.includes('[data-row-key^="session:"]')) return h.rows[2];
      return null;
    },
  };
  let prevented = 0;
  h.listeners.click[0].fn({ target, preventDefault() { prevented += 1 } });
  await flush();
  assert.equal(prevented, 0, '只旁听点击，不能 preventDefault');
  const paused = plans().filter(body => body.pageReady === false);
  assert.equal(paused.length, 1);
  assert.equal(paused[0].currentSid, 'session-aaaa2222');
  // DOM 的 aria-selected 迟迟不追上（仍停在 aaaa1111）：pending 行必须继续被视为当前项。
  await h.advance(1300);
  const ready = plans().filter(body => body.pageReady === true);
  assert.equal(ready.at(-1).currentSid, 'session-aaaa2222');
  await h.advance(5200);
  assert.equal(plans().at(-1).currentSid, 'session-aaaa2222', '心跳不能掉回旧的 aria 值');
});

test('Host live 后 renderer 侧 retain 全部展开会话并保留 conversation facet；当前项跳过、切换后补上', async () => {
  const h = makeHarness();
  const refs = [];
  const effects = [];
  const listListeners = [];
  const sessions = {
    list: {
      subscribe(fn) { listListeners.push(fn); return () => {} },
      getSnapshot() {
        return {
          phase: 'ready',
          byId: {
            'session-aaaa1111': {}, 'session-aaaa2222': {}, 'session-bbbb1111': {},
          },
        };
      },
    },
    subagentAddress() { return undefined },
    retain(target, options) {
      const ref = {
        target, options, released: 0,
        ready: Promise.resolve(),
        release() { this.released += 1 },
      };
      refs.push(ref);
      return ref;
    },
  };
  const ctx = {
    inject(names, cb) {
      assert.deepEqual(names, ['sessions']);
      cb({
        get(name) { return name === 'sessions' ? sessions : undefined },
        effect(fn) { const dispose = fn(); effects.push(dispose); return () => {} },
      });
    },
  };
  const all = ['session-aaaa1111', 'session-aaaa2222', 'session-bbbb1111'];
  h.setState({
    ok: true, ready: true, ordered: all,
    states: {
      'session-aaaa1111': 'live', 'session-aaaa2222': 'live', 'session-bbbb1111': 'live',
    },
  });
  h.exported.apply(ctx);
  await h.advance(1300);
  assert.deepEqual(refs.map(r => r.target), ['session-aaaa2222'], '当前会话跳过，其余 live 会话按序开始 retain');
  await h.advance(600);
  assert.deepEqual(refs.map(r => r.target).sort(), ['session-aaaa2222', 'session-bbbb1111'], '一次只开一个，成功后继续下一个');
  assert.equal(refs[0].options.source, 'historyPrewarm');
  assert.deepEqual(refs[0].options.facets, { conversation: true });
  assert.match(h.fetches.filter(f => f.url === BASE + '/activity').map(f => f.init.body).join('\n'), /"phase":"service-ready"/);
  await h.advance(600);
  assert.deepEqual(refs.map(r => r.target).sort(), ['session-aaaa2222', 'session-bbbb1111'], '已驻留的不重复打开');
  // 用户切走后，原当前会话不再被跳过，下一次轮询应把它也留住（离开主视图后仍常驻）。
  h.rows[1].setAttribute('aria-selected', 'false');
  h.rows[2].setAttribute('aria-selected', 'true');
  h.setState({
    ok: true, ready: true, ordered: all,
    states: {
      'session-aaaa1111': 'live', 'session-aaaa2222': 'live', 'session-bbbb1111': 'live',
    },
  });
  await h.advance(3500);
  assert.deepEqual(refs.map(r => r.target).sort(), ['session-aaaa1111', 'session-aaaa2222', 'session-bbbb1111']);
  // 卸载 effect：释放全部我们自己持有的 reference。
  assert.equal(effects.length, 1);
  effects[0]();
  assert.equal(refs.every(r => r.released === 1), true);
});
