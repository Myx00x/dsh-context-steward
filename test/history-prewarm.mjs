import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import {
  deriveHistoryPrewarmPlan,
  createCpuPressureSampler,
  createHistoryPrewarmController,
  registerHistoryPrewarmRoutes,
  HISTORY_PREWARM_ROUTE,
} from '../lib/history-prewarm.js';

const sid = {
  a1: 'session-aaaa1111', a2: 'session-aaaa2222',
  b1: 'session-bbbb1111', b2: 'session-bbbb2222',
  c1: 'session-cccc1111', c2: 'session-cccc2222',
  current: 'session-current-0000', closed: 'session-closed-0000',
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function observation(name, count = 10) {
  const box = { name, disposed: 0, events: Array.from({ length: count }, (_, i) => ({ seq: i })) };
  box[Symbol.dispose] = () => { box.disposed += 1; };
  return box;
}

function makeClock() {
  let now = 1_000_000;
  let next = 1;
  const timers = new Map();
  const flush = async () => { for (let i = 0; i < 24; i += 1) await Promise.resolve(); };
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = next;
      next += 1;
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    pending: () => timers.size,
    async advance(ms) {
      const target = now + ms;
      for (let guard = 0; guard < 10000; guard += 1) {
        let chosen = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (chosen === null || timer.at < chosen.at || (timer.at === chosen.at && id < chosen.id)) {
            chosen = { id, ...timer };
          }
        }
        if (chosen === null) break;
        timers.delete(chosen.id);
        now = Math.max(now, chosen.at);
        chosen.fn();
        await flush();
      }
      now = target;
      await flush();
    },
    flush,
  };
}

function examplePayload() {
  return {
    pageReady: true,
    currentSid: sid.current,
    rows: [
      { kind: 'workspace', key: 'w0', expanded: true },
      { kind: 'session', id: sid.a1 },
      { kind: 'session', id: sid.a2 },
      { kind: 'workspace', key: 'w1', expanded: false },
      { kind: 'session', id: sid.closed },
      { kind: 'workspace', key: 'w2', expanded: true },
      { kind: 'session', id: sid.b1 },
      { kind: 'workspace', key: 'w3', expanded: true },
      { kind: 'session', id: sid.current },
      { kind: 'session', id: sid.b2 },
      { kind: 'workspace', key: 'w4', expanded: true },
      { kind: 'session', id: sid.c1 },
    ],
  };
}

function harness(overrides = {}) {
  const clock = makeClock();
  const logs = [];
  const calls = [];
  const disposed = [];
  const busy = { value: 10 };
  const opts = {
    measure: async id => ({ sizeBytes: 1000, eventCount: 1 }),
    prefetch: async (id) => {
      calls.push(id);
      const obs = observation(id, 7);
      disposed.push(obs);
      return obs;
    },
    sampler: { sample: () => ({ busyPct: busy.value, idleCores: busy.value <= 50 ? 12 : 0, logicalCpus: 12 }) },
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    log: line => logs.push(line),
    tickMs: 250,
    queueDelayMs: 25,
    userHoldMs: 1000,
    failedCooldownMs: 30000,
    memory: () => 100 * 1048576,
    ...overrides,
  };
  const controller = createHistoryPrewarmController(opts);
  controller.start();
  return { clock, logs, calls, disposed, busy, controller };
}

test('顺序：展开区首条全优先，再补其余；折叠区/当前项占位规则正确', () => {
  const derived = deriveHistoryPrewarmPlan(examplePayload());
  assert.deepEqual(derived.ordered, [sid.a1, sid.b1, sid.current, sid.c1, sid.a2, sid.b2]);
  assert.equal(derived.expandedGroups, 4);
  assert.equal(derived.visibleSessions, 7);
  assert.deepEqual(deriveHistoryPrewarmPlan({ rows: [{ kind: 'session', id: sid.a1 }] }).ordered, []);
  assert.deepEqual(deriveHistoryPrewarmPlan({ rows: [
    { kind: 'workspace', expanded: true }, { kind: 'session', id: 'not a session' },
    { kind: 'session', id: sid.a1 }, { kind: 'session', id: sid.a1 }, { kind: 'session', id: sid.a2 },
  ] }).ordered, [sid.a1, sid.a2]);
  assert.deepEqual(deriveHistoryPrewarmPlan(null).ordered, []);
  // workspace-tree 形态：每个 header 归属它上方最近的 workspace；未展开的内层不贡献会话。
  assert.deepEqual(deriveHistoryPrewarmPlan({ rows: [
    { kind: 'workspace', key: 'outer', expanded: true }, { kind: 'session', id: sid.a1 },
    { kind: 'workspace', key: 'inner', expanded: false }, { kind: 'session', id: sid.closed },
    { kind: 'workspace', key: 'inner2', expanded: true }, { kind: 'session', id: sid.b1 },
  ] }).ordered, [sid.a1, sid.b1]);
});

test('CPU：首拍建基线，区分 12% / 50% / 90%，计数归零不吐假值', () => {
  const cumulative = Array.from({ length: 12 }, () => ({ user: 0, idle: 0 }));
  let times;
  const materialize = () => cumulative.map(core => ({ times: { user: core.user, nice: 0, sys: 0, irq: 0, idle: core.idle } }));
  const add = (pick) => {
    for (let i = 0; i < 12; i += 1) {
      const delta = pick(i);
      cumulative[i].user += delta.busy;
      cumulative[i].idle += delta.idle;
    }
    times = materialize();
    return times;
  };
  add(() => ({ busy: 10, idle: 90 }));
  const sampler = createCpuPressureSampler({ cpus: () => times });
  assert.equal(sampler.sample(), null);
  add(() => ({ busy: 12, idle: 88 }));
  let got = sampler.sample();
  assert.equal(got.busyPct, 12);
  assert.equal(got.idleCores, 12);
  assert.equal(got.logicalCpus, 12);
  add(() => ({ busy: 50, idle: 50 }));
  got = sampler.sample();
  assert.equal(got.busyPct, 50);
  assert.equal(got.idleCores, 12);
  add(() => ({ busy: 90, idle: 10 }));
  got = sampler.sample();
  assert.equal(got.busyPct, 90);
  assert.equal(got.idleCores, 0);
  // 单核很忙、其余 11 核空闲：总体 12 核只有约 12.1%，应允许使用空闲容量。
  add(i => i === 0 ? { busy: 900, idle: 100 } : { busy: 50, idle: 950 });
  got = sampler.sample();
  assert.ok(got.busyPct > 12 && got.busyPct < 13);
  assert.equal(got.idleCores, 11);
  assert.equal(sampler.sample(), null, '无时间增量的重复采样不能吐出 0% 误导调度');
});

test('按序串行预热并钉住 lease；当前/live/折叠外的候选不碰', async () => {
  // 真实宿主里当前会话一直是 live；用固定桩也要模拟这一点，切换当前后旧当前不被当冷会话预热。
  const h = harness({ isLive: id => id === sid.b2 || id === sid.current });
  const payload = examplePayload();
  assert.equal(h.controller.setPlan(payload), true);
  await h.clock.advance(1000);
  assert.deepEqual(h.calls, [sid.a1, sid.b1, sid.c1, sid.a2]);
  let st = h.controller.getState();
  await h.clock.advance(300);
  st = h.controller.getState();
  assert.equal(st.totalWarmed, 4);
  assert.equal(st.held.length, 4);
  assert.equal(st.heldEvents, 28);
  assert.equal(st.states[sid.current], 'current');
  assert.equal(st.states[sid.closed], undefined);
  assert.equal(st.pause, 'complete-or-limited');
  assert.equal(h.disposed.filter(o => o.disposed > 0).length, 0);
  // 同签名心跳不重来、不重复加载。
  const seq = st.planSeq;
  assert.equal(h.controller.setPlan(payload), true);
  assert.equal(h.controller.getState().planSeq, seq);
  await h.clock.advance(1000);
  assert.equal(h.calls.length, 4);
  // 选中 a1 后它成为当前会话：旧 prepared lease 应立即归还，其他四项仍在。
  payload.currentSid = sid.a1;
  assert.equal(h.controller.setPlan(payload), true);
  await h.clock.advance(50);
  st = h.controller.getState();
  assert.equal(h.disposed[0].disposed, 1);
  assert.equal(st.totalReleased, 1);
  assert.ok(st.states[sid.a1] === 'current');
  assert.equal(st.held.length, 3);
  // 折叠 W2：它唯一的 b1 要释放，且不自动补位去加载 c2（它 live，本来就不在计划）。
  payload.rows = payload.rows.map(r => r.kind === 'workspace' && r.key === 'w2' ? { ...r, expanded: false } : r);
  h.controller.setPlan(payload);
  await h.clock.advance(50);
  st = h.controller.getState();
  assert.equal(st.held.length, 2);
  assert.ok(!st.desired.includes(sid.b1));
  h.controller.stop();
  assert.ok(h.disposed.every(o => o.disposed === 1));
});

test('CPU>50% 一个也不启动；加载中升压立即 abort；回落后按原优先序重启', async () => {
  const starts = [];
  const signals = [];
  const pending = [];
  const h = harness({
    measure: async () => ({ sizeBytes: 1024 }),
    prefetch: (id, { signal }) => {
      starts.push(id);
      signals.push(signal);
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        pending.push({ id, resolve });
      });
    },
  });
  h.busy.value = 80;
  h.controller.setPlan(examplePayload());
  await h.clock.advance(1500);
  assert.equal(starts.length, 0);
  assert.equal(h.controller.getState().pause, 'cpu-busy');
  h.busy.value = 10;
  await h.clock.advance(1100);
  assert.deepEqual(starts, [sid.a1]);
  assert.equal(signals[0].aborted, false);
  h.busy.value = 75;
  await h.clock.advance(300);
  assert.equal(signals[0].aborted, true);
  const afterAbort = h.controller.getState();
  assert.equal(afterAbort.active, null);
  assert.equal(afterAbort.pause, 'cpu-busy');
  assert.equal(afterAbort.totalWarmed, 0);
  await h.clock.advance(1000);
  assert.deepEqual(starts, [sid.a1]);
  h.busy.value = 50; // 恰好 50 不算「超过 50%」
  await h.clock.advance(1000);
  assert.deepEqual(starts.slice(0, 2), [sid.a1, sid.a1]);
  let st = h.controller.getState();
  assert.equal(st.active.sid, sid.a1);
  assert.equal(st.held.length, 0, '第一页完成之前不能并行开第二份');
  pending[1].resolve(observation(sid.a1));
  await h.clock.advance(30);
  st = h.controller.getState();
  assert.equal(st.totalWarmed, 1);
  assert.equal(st.totalFailed, 0);
  assert.match(h.logs.join('\n'), /cancelled .*reason=cpu-busy/);
  h.controller.stop();
});

test('用户操作期间暂停；停止操作满 hold 后继续', async () => {
  const h = harness();
  h.controller.noteUserActivity(h.clock.now());
  h.controller.setPlan(examplePayload());
  await h.clock.advance(800);
  assert.equal(h.calls.length, 0);
  assert.equal(h.controller.getState().pause, 'user-active');
  await h.clock.advance(600);
  assert.ok(h.calls.length >= 1);
  h.controller.stop();
});

test('源字节预算/条数上限：先到先得，超预算跳过且不挤掉已热条目', async () => {
  const sizes = new Map([[sid.a1, 600], [sid.b1, 700], [sid.c1, 100], [sid.a2, 100]]);
  const h = harness({
    maxSourceBytes: 1000,
    maxEntries: 2,
    measure: async id => ({ sizeBytes: sizes.get(id) || 0 }),
  });
  const payload = { pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
    { kind: 'workspace', key: 'w1', expanded: true }, { kind: 'session', id: sid.b1 },
    { kind: 'workspace', key: 'w2', expanded: true }, { kind: 'session', id: sid.c1 },
    { kind: 'workspace', key: 'w3', expanded: true }, { kind: 'session', id: sid.a2 },
  ] };
  h.controller.setPlan(payload);
  await h.clock.advance(2000);
  let st = h.controller.getState();
  assert.deepEqual(h.calls, [sid.a1, sid.c1]);
  assert.equal(st.states[sid.a1], 'warmed');
  assert.equal(st.states[sid.b1], 'skipped:source-budget');
  assert.equal(st.states[sid.c1], 'warmed');
  assert.equal(st.states[sid.a2], 'queued');
  assert.equal(st.pause, 'capacity');
  assert.equal(st.heldBytes, 700);
  // 已热会话变成当前：释放它；刚腾出的预算先让原优先级更高的 b1 重试，不让后面的小项插队。
  h.controller.setPlan({ ...payload, currentSid: sid.a1 });
  await h.clock.advance(2500);
  st = h.controller.getState();
  assert.equal(h.disposed[0].disposed, 1);
  assert.deepEqual(h.calls, [sid.a1, sid.c1, sid.b1]);
  assert.equal(st.states[sid.b1], 'warmed');
  assert.equal(st.states[sid.c1], 'warmed');
  assert.equal(st.states[sid.a2], 'queued');
  assert.equal(st.pause, 'capacity');
  h.controller.stop();
});

test('新计划把更高优先项插到加载中的项之前：中止旧任务并先做新项', async () => {
  const pending = [];
  const h = harness({
    prefetch: (id, { signal }) => {
      const d = deferred();
      pending.push({ id, signal, d });
      signal.addEventListener('abort', () => d.reject(new Error('aborted')), { once: true });
      return d.promise;
    },
  });
  const first = { pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
    { kind: 'workspace', key: 'w1', expanded: true }, { kind: 'session', id: sid.b1 },
  ] };
  h.controller.setPlan(first);
  await h.clock.advance(300);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, sid.a1);
  const second = { pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'new', expanded: true }, { kind: 'session', id: sid.c1 },
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
    { kind: 'workspace', key: 'w1', expanded: true }, { kind: 'session', id: sid.b1 },
  ] };
  h.controller.setPlan(second);
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[0].signal.reason, 'reprioritized');
  await h.clock.flush();
  await h.clock.advance(300);
  assert.deepEqual(pending.map(p => p.id), [sid.a1, sid.c1]);
  pending[1].d.resolve(observation(sid.c1));
  await h.clock.flush();
  await h.clock.advance(300);
  // a1 已中止过；现在轮到时允许重试并排在新项之后、b1 之前。
  assert.deepEqual(pending.map(p => p.id), [sid.a1, sid.c1, sid.a1]);
  pending[2].d.resolve(observation(sid.a1));
  await h.clock.flush();
  await h.clock.advance(300);
  assert.equal(pending[3].id, sid.b1);
  pending[3].d.resolve(observation(sid.b1));
  await h.clock.flush();
  await h.clock.advance(300);
  const st = h.controller.getState();
  assert.equal(st.held.length, 3);
  assert.match(h.logs.join('\n'), /cancelled .*reason=reprioritized/);
  h.controller.stop();
});

test('某项失败只影响它自己：记账、冷却后可重试；损坏/失败不拖垮后续', async () => {
  let attempts = 0;
  const h = harness({
    prefetch: async id => {
      attempts += 1;
      if (id === sid.a1 && attempts === 1) {
        const error = new Error('zstd checksum broken');
        error.code = 'SESSION_QUERY_CORRUPT_SESSION';
        throw error;
      }
      return observation(id, 2);
    },
  });
  h.controller.setPlan({ pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
    { kind: 'workspace', key: 'w1', expanded: true }, { kind: 'session', id: sid.b1 },
  ] });
  await h.clock.advance(600);
  let st = h.controller.getState();
  assert.equal(st.states[sid.a1], 'failed:SESSION_QUERY_CORRUPT_SESSION');
  assert.equal(st.states[sid.b1], 'warmed');
  assert.equal(st.totalFailed, 1);
  assert.match(h.logs.join('\n'), /failed .*code=SESSION_QUERY_CORRUPT_SESSION/);
  await h.clock.advance(31000);
  st = h.controller.getState();
  assert.equal(st.states[sid.a1], 'warmed');
  assert.equal(st.totalFailed, 1);
  assert.equal(st.totalWarmed, 2);
  h.controller.stop();
});

test('measure 报缺失不调用 prefetch；not-ready 清空计划并释放；stop 归还全部 lease', async () => {
  let measured = [];
  const h = harness({ measure: async id => { measured.push(id); return { missing: true }; } });
  h.controller.setPlan({ pageReady: true, rows: [{ kind: 'workspace', expanded: true }, { kind: 'session', id: sid.a1 }] });
  await h.clock.advance(500);
  assert.deepEqual(measured, [sid.a1]);
  assert.equal(h.calls.length, 0);
  assert.match(h.logs.join('\n'), /failed .*code=MISSING/);
  assert.equal(h.controller.setPlan({ pageReady: false, rows: [] }), true, '合法 pageReady:false 是页面暂停');
  assert.equal(h.controller.getState().ready, false);
  assert.equal(h.controller.getState().held.length, 0);
  assert.equal(h.controller.setPlan({}), false, '缺 rows/pageReady 的坏包才拒绝');
  h.controller.stop();
});

function fakeRouteServer() {
  const routes = [];
  return {
    routes,
    webServer: { register(entry) { routes.push(entry); return () => {}; } },
  };
}

async function invokeRoute(route, method, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(body)]);
  req.method = method;
  const out = { status: null, headers: null, body: '' };
  const res = {
    writeHead(status, headers) { out.status = status; out.headers = headers; },
    end(chunk) { if (chunk !== undefined) out.body += chunk.toString(); },
  };
  await route.handler(req, res);
  let json = null;
  try { json = JSON.parse(out.body); } catch { /* HEAD 无正文 */ }
  return { ...out, json };
}

test('本机路由：plan/activity/state 正常；坏输入、超限、错方法有明确 4xx', async () => {
  const plans = [];
  const activities = [];
  const state = { ok: true, ready: true, planSeq: 7, desired: [1, 2], pause: 'idle' };
  const controller = {
    setPlan(body) { plans.push(body); return body && body.pageReady === true; },
    noteUserActivity(at) { activities.push(at); return Number.isFinite(at) && at > 0; },
    getState() { return state; },
  };
  const server = fakeRouteServer();
  const logs = [];
  const hints = [];
  const disposers = registerHistoryPrewarmRoutes(server.webServer, {
    controller, log: line => logs.push(line),
    onHint: (id) => { hints.push(id); return true; },
  });
  assert.equal(disposers.length, 4);
  assert.deepEqual(server.routes.map(r => r.path), [
    HISTORY_PREWARM_ROUTE + '/plan', HISTORY_PREWARM_ROUTE + '/activity',
    HISTORY_PREWARM_ROUTE + '/hint', HISTORY_PREWARM_ROUTE + '/state',
  ]);
  assert.match(logs[0], /routes registered \/dsh-context-steward-prewarm\/plan\|activity\|hint\|state/);
  const [plan, activity, hint, getState] = server.routes;
  const body = { pageReady: true, currentSid: sid.a1, rows: [{ kind: 'workspace', expanded: true }] };
  let r = await invokeRoute(plan, 'POST', JSON.stringify(body));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, ready: true, planSeq: 7, wanted: 2 });
  assert.deepEqual(plans[0], body);
  assert.equal(r.headers['cache-control'], 'no-store');
  r = await invokeRoute(plan, 'GET');
  assert.equal(r.status, 405);
  r = await invokeRoute(plan, 'POST', '{broken');
  assert.equal(r.status, 400);
  r = await invokeRoute(plan, 'POST', 'x'.repeat(128 * 1024 + 10));
  assert.equal(r.status, 413);
  r = await invokeRoute(activity, 'POST', JSON.stringify({ at: 123456 }));
  assert.equal(r.status, 200);
  assert.deepEqual(activities, [123456]);
  r = await invokeRoute(activity, 'POST', '{}');
  assert.equal(r.status, 400);
  // 2026-12-30 悬停预热：POST {sid} → onHint，永远 200（旁路，失败不影响页面）；
  // 非法 id 不当成命中；GET 405。
  r = await invokeRoute(hint, 'POST', JSON.stringify({ sid: sid.a2 }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, accepted: true });
  assert.deepEqual(hints, [sid.a2]);
  r = await invokeRoute(hint, 'POST', JSON.stringify({ sid: 'not-a-session' }));
  assert.equal(r.status, 200);
  assert.equal(r.json.accepted, false);
  assert.equal(hints.length, 1, '非法 id 不该调 onHint');
  r = await invokeRoute(hint, 'GET');
  assert.equal(r.status, 405);
  r = await invokeRoute(getState, 'GET');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, state);
  r = await invokeRoute(getState, 'HEAD');
  assert.equal(r.status, 200);
  assert.equal(r.body, '');
  assert.equal(r.headers['content-length'], String(Buffer.byteLength(JSON.stringify(state))));
  r = await invokeRoute(getState, 'POST', '{}');
  assert.equal(r.status, 405);
  // 控制器抛错也不能掀翻宿主路由。
  controller.getState = () => { throw new Error('boom'); };
  r = await invokeRoute(getState, 'GET');
  assert.equal(r.status, 500);
  assert.equal(r.json.ok, false);
  assert.match(r.json.error, /boom/);
});

test('无计划与全部完成后不常驻轮询采样', async () => {
  let samples = 0;
  const h = harness({
    sampler: { sample: () => { samples += 1; return { busyPct: 10, idleCores: 12, logicalCpus: 12 }; } },
  });
  await h.clock.advance(10000);
  assert.equal(samples, 0, '没有页面计划时不应醒着采样 CPU');
  h.controller.setPlan(examplePayload());
  await h.clock.advance(1200);
  assert.ok(samples > 0 && samples <= 12, `加载期允许 250ms 采样保中止，实际 ${samples}`);
  const settled = samples;
  await h.clock.advance(10000);
  assert.ok(samples - settled <= 2, `全部预热完成或限额后应停表，实际又采了 ${samples - settled} 次`);
  h.controller.stop();
});

test('页面切换暂停：中止正在加载，保留计划内已热缓存；恢复 ready 后按序续上', async () => {
  const pending = [];
  const started = [];
  const h = harness({
    prefetch: (id, { signal }) => {
      started.push(id);
      if (id === sid.b1) {
        const d = deferred();
        pending.push({ id, signal, d });
        signal.addEventListener('abort', () => d.reject(new Error('aborted')), { once: true });
        return d.promise;
      }
      return Promise.resolve(observation(id, 7));
    },
  });
  const readyPlan = examplePayload();
  h.controller.setPlan(readyPlan);
  await h.clock.advance(300);
  assert.deepEqual(started, [sid.a1, sid.b1]);
  assert.equal(h.controller.getState().held.length, 1);
  const paused = { ...readyPlan, pageReady: false, currentSid: sid.a2 };
  assert.equal(h.controller.setPlan(paused), true, '合法 pageReady:false 是暂停，不是非法请求');
  await h.clock.flush();
  let st = h.controller.getState();
  assert.equal(st.ready, false);
  assert.equal(st.pause, 'page-not-ready');
  assert.equal(st.held.length, 1, '暂停不应把仍在计划里的已热项清掉');
  assert.equal(st.held[0].sid, sid.a1);
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[0].signal.reason, 'page-not-ready');
  await h.clock.advance(2000);
  assert.deepEqual(started, [sid.a1, sid.b1], '暂停期间不得新开加载');
  assert.equal(h.controller.getState().pause, 'page-not-ready', '中止任务收尾不能让暂停状态被改成 idle');
  assert.equal(h.controller.setPlan({ ...readyPlan, pageReady: true, currentSid: sid.a2 }), true);
  await h.clock.advance(300);
  assert.deepEqual(started, [sid.a1, sid.b1, sid.b1]);
  assert.ok(pending.length >= 2);
  pending.at(-1).d.resolve(observation(sid.b1, 7));
  await h.clock.advance(500);
  st = h.controller.getState();
  assert.equal(st.states[sid.a1], 'warmed');
  assert.equal(st.states[sid.b1], 'warmed');
  assert.equal(st.states[sid.a2], 'current');
  h.controller.stop();
});

test('预算释放后按原优先级重试先前超预算项', async () => {
  const sizes = new Map([[sid.a1, 600], [sid.b1, 700], [sid.c1, 100]]);
  const h = harness({
    maxSourceBytes: 1000,
    maxEntries: 3,
    measure: async id => ({ sizeBytes: sizes.get(id) || 0 }),
  });
  const payload = { pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
    { kind: 'workspace', key: 'w1', expanded: true }, { kind: 'session', id: sid.b1 },
    { kind: 'workspace', key: 'w2', expanded: true }, { kind: 'session', id: sid.c1 },
  ] };
  h.controller.setPlan(payload);
  await h.clock.advance(1000);
  assert.deepEqual(h.calls, [sid.a1, sid.c1]);
  assert.equal(h.controller.getState().states[sid.b1], 'skipped:source-budget');
  h.controller.setPlan({ ...payload, currentSid: sid.a1 });
  await h.clock.advance(500);
  assert.deepEqual(h.calls, [sid.a1, sid.c1, sid.b1], 'a1 释放出的预算应让更高优先的 b1 重新进入');
  h.controller.stop();
});

test('真实缓存复验：二次 observe 探针必须归还，复验异常不丢已热项', async () => {
  const probes = [];
  let verifyCalls = 0;
  const h = harness({
    verifyReuse: async id => {
      verifyCalls += 1;
      if (id === sid.b1) throw new Error('probe boom');
      const probe = observation(id, 3);
      probe.source = 'prepared';
      probes.push(probe);
      return probe;
    },
  });
  h.controller.setPlan({ pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
    { kind: 'workspace', key: 'w1', expanded: true }, { kind: 'session', id: sid.b1 },
  ] });
  await h.clock.advance(1000);
  assert.equal(verifyCalls, 2);
  assert.equal(probes.length, 1);
  assert.equal(probes[0].disposed, 1, '复验 lease 必须立即 dispose，不能额外钉一份');
  const st = h.controller.getState();
  assert.equal(st.states[sid.a1], 'warmed');
  assert.equal(st.states[sid.b1], 'warmed', '复验报错不能丢掉已经预热好的项');
  assert.match(h.logs.join('\n'), /verified .*sid=aaaa1111.*reusedSource=prepared/);
  assert.match(h.logs.join('\n'), /verify-warn .*sid=bbbb1111.*probe boom/);
  h.controller.stop();
});

test('“进入一次”激活：预算内把预热项晋升为 live 并释放 prepared lease；失败保留缓存', async () => {
  const live = new Set();
  const activated = [];
  const h = harness({
    isLive: id => live.has(id),
    activate: async id => {
      activated.push(id);
      live.add(id);
    },
    maxActivated: 2,
  });
  const payload = { pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
    { kind: 'workspace', key: 'w1', expanded: true }, { kind: 'session', id: sid.b1 },
    { kind: 'workspace', key: 'w2', expanded: true }, { kind: 'session', id: sid.c1 },
  ] };
  h.controller.setPlan(payload);
  await h.clock.advance(2000);
  assert.deepEqual(activated, [sid.a1, sid.b1], '按优先序激活且不超过次数预算');
  let st = h.controller.getState();
  assert.equal(st.states[sid.a1], 'live');
  assert.equal(st.states[sid.b1], 'live');
  assert.equal(st.states[sid.c1], 'warmed', '次数预算用完后仍保留 prepared 预热');
  assert.equal(st.totalActivated, 2);
  assert.equal(st.held.length, 1);
  assert.equal(st.held[0].sid, sid.c1);
  assert.equal(h.disposed.filter(o => o.name === sid.a1)[0].disposed, 1, 'live 后归还 prepared lease');
  assert.match(h.logs.join('\n'), /activated .*sid=aaaa1111/);
  assert.match(h.logs.join('\n'), /activate-skip .*sid=cccc1111/);
  // Agent 以后被释放（不再 live）：下一次同签名心跳必须让调度器重新接手预热。
  live.delete(sid.a1);
  assert.equal(h.controller.setPlan(payload), true);
  await h.clock.advance(500);
  st = h.controller.getState();
  assert.equal(st.states[sid.a1], 'warmed');
  h.controller.stop();

  const failing = harness({
    activate: async () => {
      const error = new Error('resume failed');
      error.code = 'ACTIVATE_FAILED';
      throw error;
    },
  });
  failing.controller.setPlan({ pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
  ] });
  await failing.clock.advance(700);
  assert.equal(failing.controller.getState().states[sid.a1], 'warmed');
  assert.equal(failing.controller.getState().held.length, 1);
  assert.equal(failing.disposed[0].disposed, 0, '激活失败后 prepared lease 仍须钉住');
  assert.match(failing.logs.join('\n'), /activate-warn .*resume failed/);
  failing.controller.stop();
});

test('默认激活预算覆盖 127MB 大会话：不再被旧 64MB 上限挡在 prepared', async () => {
  const live = new Set();
  const activated = [];
  const h = harness({
    measure: async () => ({ sizeBytes: 127 * 1024 * 1024, eventCount: 160747, revision: 'r1' }),
    isLive: id => live.has(id),
    activate: async id => { activated.push(id); live.add(id); },
  });
  h.controller.setPlan({ pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
  ] });
  await h.clock.advance(2000);
  assert.deepEqual(activated, [sid.a1]);
  assert.equal(h.controller.getState().states[sid.a1], 'live');
  assert.equal(h.controller.getState().held.length, 0, '晋升后不保留重复 prepared lease');
  assert.doesNotMatch(h.logs.join('\n'), /activate-skip .*source-size/);
  h.controller.stop();
});

test('心跳低频核对 revision：会话被别处写入后释放旧缓存并按原优先序重读', async () => {
  let revision = 'rev-1';
  const h = harness({ measure: async () => ({ sizeBytes: 1000, revision }) });
  const payload = { pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
  ] };
  h.controller.setPlan(payload);
  await h.clock.advance(300);
  assert.deepEqual(h.calls, [sid.a1]);
  await h.clock.advance(5000);
  h.controller.setPlan(payload);
  await h.clock.advance(100);
  assert.deepEqual(h.calls, [sid.a1], '30 秒内的心跳只保活不重读');
  revision = 'rev-2';
  await h.clock.advance(25000);
  h.controller.setPlan(payload);
  await h.clock.flush();
  await h.clock.advance(100);
  assert.deepEqual(h.calls, [sid.a1, sid.a1], 'revision 变了必须释放旧 prepared 并重读');
  assert.equal(h.controller.getState().states[sid.a1], 'warmed');
  assert.match(h.logs.join('\n'), /released .*sid=aaaa1111 reason=revision-changed/);
  h.controller.stop();
});

test('晋升失败不丢已热项，冷却到期后自动补做 live 激活', async () => {
  let attempts = 0;
  const live = new Set();
  const h = harness({
    isLive: id => live.has(id),
    activate: async id => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('temporarily busy');
        error.code = 'ACTIVATE_BUSY';
        throw error;
      }
      live.add(id);
    },
  });
  h.controller.setPlan({ pageReady: true, currentSid: sid.current, rows: [
    { kind: 'workspace', key: 'w0', expanded: true }, { kind: 'session', id: sid.a1 },
  ] });
  await h.clock.advance(800);
  assert.equal(attempts, 1);
  assert.equal(h.controller.getState().states[sid.a1], 'warmed');
  assert.equal(h.controller.getState().held.length, 1);
  await h.clock.advance(30000);
  assert.equal(attempts, 2, '冷却到期必须自动重试激活');
  assert.equal(h.controller.getState().states[sid.a1], 'live');
  assert.equal(h.controller.getState().held.length, 0);
  h.controller.stop();
});

test('静态接线：后台激活守卫在模块作用域（不能让 installListeners 里抛 ReferenceError）', () => {
  const source = readFileSync(new URL('../lib/apply.js', import.meta.url), 'utf8');
  assert.match(source, /^const PREWARM_ACTIVATION_SIDS = new Set\(\);$/m);
  assert.equal(/\bprewarmActivationSids\b/.test(source), false, '旧的 apply 作用域变量名不得残留');
  assert.match(source, /if \(PREWARM_ACTIVATION_SIDS\.has\(canon\)\) return/);
});

test('打包声明覆盖新增运行时模块', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  const covers = files.some(pattern =>
    pattern === 'lib'
    || pattern === 'lib/'
    || pattern === 'lib/*.js'
    || pattern === 'lib/history-prewarm.js'
    || pattern === '**/*.js');
  assert.ok(covers, 'package.json files 必须能带出 lib/history-prewarm.js（不能只靠本地 junction）');
});
