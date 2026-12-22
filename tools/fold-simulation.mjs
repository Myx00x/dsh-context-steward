#!/usr/bin/env node
/**
 * 折叠流程模拟器（2026-12-23）
 *
 * 目标：不经过真实代理/上游，直接用 lib/proxy-fold.js 的 foldBody 跑「完整折叠流程」，
 * 覆盖轮龄、思考、工具结果/入参、轮记回填与 33% 预算、提醒折叠、请求注入、
 * 多轮缓存前缀稳定性，以及各种边界/异常输入。结果写到
 *   记忆/资源归档/折叠模拟-20261223/{report.md,report.json}
 *
 * 用法：node tools/fold-simulation.mjs [--out <dir>] [--verbose]
 * 说明：只读/内存模拟，不写生产 round-notes/context-stats，不修改插件代码。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  foldBody, FOLD_DEFAULT, resetNoteSeal, resetTrace,
  measureComposition, trimRoundNotesByBudget, takeFoldStats,
} from '../lib/proxy-fold.js';
import { askKey, orderStoredNotes, storedNoteIndex } from '../lib/round-notes.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const OUT = (() => {
  const i = process.argv.indexOf('--out');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : join(ROOT, '记忆', '资源归档', '折叠模拟-20261223');
})();
const RUN = Date.now().toString(36);
let SEQ = 0;
const sidOf = (label) => `sim-${RUN}-${label}-${++SEQ}`;
const clone = (x) => JSON.parse(JSON.stringify(x));
const utf8 = (s) => Buffer.byteLength(String(s ?? ''), 'utf8');
const ANCHORS_BY_SID = new Map();

function system(sid, extra = '') {
  return {
    role: 'system',
    content: `你是测试用的折叠模拟助手。\n<!-- dhc-sid:${sid} -->\n${extra}`,
  };
}
function user(text, id) {
  return { role: 'user', content: text, ...(id ? { id } : {}) };
}
function assistant(text, opts = {}) {
  const m = { role: 'assistant', content: text };
  if (opts.reasoning !== undefined) m.reasoning_content = opts.reasoning;
  if (opts.calls) {
    m.tool_calls = opts.calls.map((c) => ({
      id: c.id || `call-${c.name}-${Math.random().toString(36).slice(2, 8)}`,
      type: 'function',
      function: { name: c.name, arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args ?? {}) },
    }));
  }
  return m;
}
function tool(id, content) {
  return { role: 'tool', tool_call_id: id, content };
}
function plainRound(n, o = {}) {
  const userId = o.userId || `u-${n}`;
  const callId = `call-${n}-read`;
  const userText = o.userText || `第 ${n} 轮：请检查模块 M${n} 的边界条件并记录结论。需求编号 R${n}，补充说明：${'请结合现有实现与真实返回结果核对。'.repeat(2)}`;
  const toolText = o.toolText || (`file: src/mod${n}.js\n` + `第 ${n} 轮工具输出：` + '结果内容。'.repeat(Math.ceil((o.toolLen ?? 700) / 5)));
  const finalText = o.finalText || (`第 ${n} 轮结论：已核对模块 M${n}。` + '这里保留足够长的助手正文，用来验证第 9 轮正文折叠。'.repeat(8));
  const think = o.think ?? (`第 ${n} 轮思考：先读需求，再查证据，最后给结论。` + '推理过程。'.repeat(Math.ceil((o.thinkLen ?? 180) / 5)));
  const callName = o.callName || 'read';
  const callArgs = o.callArgs || { path: `src/mod${n}.js`, part: n };
  return {
    n, userId, userText, callId,
    messages: [
      user(userText, userId),
      assistant(o.callText ?? `第 ${n} 轮先读取模块文件。`, {
        reasoning: think,
        calls: [{ id: callId, name: callName, args: callArgs }],
      }),
      tool(callId, toolText),
      assistant(finalText, { reasoning: `${think}（收束）` }),
    ],
  };
}
function bodyOf(sid, rounds, extra = {}) {
  const anchors = rounds.map((r, i) => {
    const hostTurn = Number(r.hostTurn ?? r.n ?? (i + 1));
    const t = String(r.userText ?? r.messages?.find((m) => m?.role === 'user')?.content ?? '');
    return { hostTurn, askKey: askKey(t), messageId: r.userId ?? '' };
  }).filter((a) => Number.isInteger(a.hostTurn) && a.hostTurn > 0 && a.askKey !== '');
  const latestHostTurn = anchors.length > 0 ? Math.max(...anchors.map((a) => a.hostTurn)) : 0;
  // 生产里是插件按会话保存锚点（最新在前）；模拟器同样按 sid 保存，
  // 这样对 fold 后的请求再折（幂等测试）仍拿到同一套锚。
  ANCHORS_BY_SID.set(sid, { anchors: anchors.slice().reverse(), latestHostTurn });
  return {
    model: 'sim-model',
    messages: [system(sid), ...extra.before || [], ...rounds.flatMap((r) => r.messages), ...extra.after || []],
    tools: extra.tools ?? [
      { type: 'function', function: { name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
    ],
  };
}
function buildNotes(rounds, noteLen = 300, overrides = {}) {
  const stored = {};
  rounds.forEach((r, i) => {
    const idx = r.n ?? i + 1;
    const hostTurn = Number(r.hostTurn ?? idx);
    const done = overrides.done?.(r, idx) ?? (`第 ${idx} 轮已完成：` + '已核对需求、检查实现并记录关键结论。'.repeat(3)).slice(0, noteLen);
    const userText = overrides.user?.(r, idx) ?? r.userText;
    const key = overrides.key?.(r, idx) ?? askKey(userText);
    stored[key] = { user: userText, done, ask: userText, turn: idx, hostTurn, at: 1700000000000 + idx * 1000 };
  });
  return stored;
}
function notesOptions(storedAll) {
  return {
    notesFor: (sidHint) => (storedAll[sidHint] ? storedNoteIndex(storedAll, sidHint) : undefined),
    roundNotesBlockFor: (sidHint) => {
      const s = storedAll[sidHint];
      if (!s) return [];
      return orderStoredNotes(s).slice(0, 240).map((r) => ({
        key: r.key, user: r.user, done: r.done, ask: r.ask,
        turn: r.turn, hostTurn: r.hostTurn,
      }));
    },
  };
}
function fold(body, routeName = 'deepseek', options = {}) {
  const out = clone(body);
  const sidHint = (() => {
    const sys = out.messages?.find((m) => m?.role === 'system');
    const m = /<!--\s*dhc-sid:([^\s>]+)\s*-->/.exec(String(sys?.content ?? ''));
    return m?.[1] ?? '';
  })();
  const res = foldBody(out, routeName, {
    ...FOLD_DEFAULT,
    store: () => '记忆/未折叠原件/sim/orig.txt',
    roundAnchorsFor: () => ANCHORS_BY_SID.get(sidHint) ?? { anchors: [], latestHostTurn: 0 },
    ...options,
  });
  const stats = takeFoldStats();
  return { body: out, res, stats };
}
function msgText(m) {
  if (typeof m?.content === 'string') return m.content;
  if (Array.isArray(m?.content)) return m.content.map((p) => (p?.type === 'text' && typeof p.text === 'string' ? p.text : '')).join('\n');
  return '';
}
function msgBytes(m) { return utf8(JSON.stringify(m)); }
function totalMsgBytes(msgs) { return msgs.reduce((n, m) => n + msgBytes(m), 0); }
function diffIndex(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return i;
  return a.length === b.length ? -1 : n;
}

const REPORT = [];
function runScenario(id, title, fn) {
  resetNoteSeal();
  resetTrace();
  const t0 = Date.now();
  const checks = [];
  const observations = [];
  const check = (name, ok, detail = '') => checks.push({ name, ok: !!ok, detail: String(detail) });
  const obs = (name, detail = '') => observations.push({ name, detail: String(detail) });
  let error = '';
  try { fn({ check, obs, sidOf, fold }); } catch (e) { error = e?.stack || String(e); }
  const ok = !error && checks.every((c) => c.ok);
  REPORT.push({ id, title, ok, error, ms: Date.now() - t0, checks, observations });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`[${mark}] ${id} — ${title} (${Date.now() - t0}ms)`);
  for (const c of checks) {
    if (!c.ok) console.log(`   ✗ ${c.name}${c.detail ? ' — ' + c.detail : ''}`);
  }
  if (error) console.log('   ERROR ' + error.split('\n')[0]);
  return REPORT[REPORT.length - 1];
}

// ---------- 场景 1：轮龄/各档位 ----------
runScenario('age-policy', '轮龄保护与各档位（1/2/3/9/10轮）', ({ check, obs, sidOf }) => {
  const sid = sidOf('age');
  const rounds = [];
  for (let i = 1; i <= 12; i++) rounds.push(plainRound(i));
  // 让第 9 轮的助手正文足够长、便于观测
  const b = bodyOf(sid, rounds);
  const { body, res, stats } = fold(b);
  const msgs = body.messages;
  const byRound = (n) => {
    const start = 1 + (n - 1) * 4;
    return msgs.slice(start, start + 4);
  };
  const origByRound = (n) => b.messages.slice(1 + (n - 1) * 4, 1 + (n - 1) * 4 + 4);
  check('当前轮（第12轮）一字不动', JSON.stringify(byRound(12)) === JSON.stringify(origByRound(12)));
  check('currentRoundFolded 恒 0', res.currentRoundFolded === 0);
  const m11 = byRound(11);
  check('上一轮（a=2）工具结果变固定占位〔已折叠〕', m11[2].content === '〔已折叠〕', m11[2].content.slice(0, 30));
  check('上一轮（a=2）工具入参合法JSON占位', /^\{"__folded":/.test(m11[1].tool_calls[0].function.arguments), m11[1].tool_calls[0].function.arguments.slice(0, 40));
  check('上一轮思考保留', typeof m11[1].reasoning_content === 'string' && m11[1].reasoning_content.length > 0);
  check('第3轮（a=10）工具结果清空', byRound(3)[2].content === '');
  check('第3轮（a=10）用户正文整轮清空', byRound(3)[0].content === '');
  check('第3轮（a=10）思考三键清空', !byRound(3)[1].reasoning_content && !byRound(3)[3].reasoning_content);
  check('第3轮（a=10）工具入参为 {}', byRound(3)[1].tool_calls[0].function.arguments === '{}');
  const m4 = byRound(4); // a=9
  check('第4轮（a=9）用户原话保留', m4[0].content === origByRound(4)[0].content);
  check('第4轮（a=9）助手正文折为折叠行', m4[3].content.startsWith('〔已折叠：AI 回复'), m4[3].content.slice(0, 40));
  check('第4轮（a=9）思考仍保留', m4[3].reasoning_content.length > 0);
  obs('折叠统计', `folded=${stats?.folded ?? 0} saved=${stats?.saved ?? 0} notesBlock=${res.notesBlockInjected}`);
  obs('体量变化', `原始 ${utf8(JSON.stringify(b))}B → ${utf8(JSON.stringify(body))}B`);
});

// ---------- 场景 2：工具结果分层 + 错误/噪声保护 ----------
runScenario('tool-tiers', '工具结果分层：噪声/报错/计划类/普通', ({ check, obs, sidOf }) => {
  const sid = sidOf('tool');
  // 构造：让 a=2 这一轮里有正常/噪声/报错/plan 四种结果
  const base = [];
  for (let n = 1; n <= 5; n++) base.push(plainRound(n));
  const old = plainRound(6);
  old.messages = [user(old.userText, old.userId)];
  const calls = [
    { id: 'c-normal', name: 'read', args: { path: 'a' } },
    { id: 'c-noise', name: 'grep', args: { pattern: 'x' } },
    { id: 'c-error', name: 'read', args: { path: 'missing' } },
    { id: 'c-full', name: 'subagent', args: { prompt: 'x' } },
  ];
  old.messages.push(assistant('这一轮有四个工具调用。', { reasoning: '先并行查四样。', calls }));
  old.messages.push(tool('c-normal', '正常结果内容。'.repeat(100)));
  old.messages.push(tool('c-noise', 'No matches found for pattern xyz in repo'));
  old.messages.push(tool('c-error', 'Error: ENOENT no such file or directory, open src/missing.js'));
  old.messages.push(tool('c-full', '子代理结论：' + '保留这段结论。'.repeat(50)));
  const rounds2 = [old, ...base]; // old 是 a=6? 共6轮，old n=6 a=1? 不，最后是base 5轮，old 是最老 a=6
  const b = bodyOf(sid, rounds2);
  const { body, res } = fold(b);
  const start = 1; // old 是第0轮? body 从 1 开始；old 为最早轮，a=6
  const oldRound = body.messages.slice(1, 1 + old.messages.length);
  // a=6 工具结果应清空；这里只是验证旧轮
  check('a=6 的普通工具结果清空', oldRound[2].content === '', oldRound[2].content.slice(0, 30));
  check('a=6 的报错工具结果也清空', oldRound[4].content === '' || oldRound[4].content === '〔已折叠〕', oldRound[4].content.slice(0, 30));
  // 单独构造 a=2 的混合轮：6 轮中第二个
  const h = [];
  for (let n = 1; n <= 5; n++) h.push(plainRound(n));
  const r6 = plainRound(6);
  r6.messages = [user(r6.userText, r6.userId),
    assistant('这轮有四种结果', { reasoning: '查', calls }),
    tool('c-normal', '正常结果内容。'.repeat(100)),
    tool('c-noise', 'No matches found for pattern xyz in repo'),
    tool('c-error', 'Error: ENOENT no such file or directory, open src/missing.js'),
    tool('c-full', '子代理结论：' + '保留这段结论。'.repeat(50)),
  ];
  const hmix = [h[0], h[1], h[2], h[3], h[4], r6]; // 6轮：r6 a=1? 不是，加一轮7作为当前
  const cur = plainRound(7);
  const bb = bodyOf(sid, [...hmix, cur]);
  const { body: b2 } = fold(bb);
  const mixStart = 1 + 5 * 4;
  const mix = b2.messages.slice(mixStart, mixStart + r6.messages.length); // r6 是 a=2
  check('a=2 正常工具结果变占位', mix[2].content === '〔已折叠〕', mix[2].content.slice(0, 30));
  check('a=2 噪声工具结果清空', mix[3].content === '', mix[3].content.slice(0, 30));
  check('a=2 报错工具结果保留', mix[4].content.startsWith('Error:'), mix[4].content.slice(0, 30));
  check('a=2 计划/子代理结果全额保留', mix[5].content.startsWith('子代理结论：') && mix[5].content.length > 200, `len=${mix[5].content.length}`);
});

// ---------- 场景 3：低价值思考与占比 ----------
runScenario('think-rules', '思考：普通保 9 轮、低价值保 2 轮、轮首 30% 上限、轮内冻结', ({ check, obs, sidOf }) => {
  const sid = sidOf('think');
  const rounds = [];
  for (let n = 1; n <= 11; n++) rounds.push(plainRound(n, { thinkLen: 200, finalText: `第${n}轮结论：` + '正文内容'.repeat(60) }));
  // 第 4 轮（最终 a=8）的第二次助手前插一条闸门tool，使其思考属于低价值（前面 tool 命中闸门）
  const r = rounds[3]; // n=4
  r.messages = [
    user(r.userText, r.userId),
    assistant('先调用工具。', { reasoning: '正常思考第4轮：保留。' + '思考。'.repeat(30), calls: [{ id: 'gate-call', name: 'dsh_hard_constraints', args: {} }] }),
    tool('gate-call', '请补写轮记：调用 round_note_write 记录本轮结论。'),
    assistant('补写完毕。', { reasoning: '低价值思考第4轮：我要先补写轮记。' + '待办。'.repeat(30) }),
  ];
  // 再在后面加一轮当前
  rounds.push(plainRound(12));
  const b = bodyOf(sid, rounds);
  const { body } = fold(b);
  // 找含 '低价值思考第4轮' 的 assistant
  const low = body.messages.find((m) => typeof m.reasoning_content === 'string' && m.reasoning_content.includes('低价值思考第4轮'));
  const normal4 = body.messages.find((m) => typeof m.reasoning_content === 'string' && m.reasoning_content.includes('正常思考第4轮'));
  check('闸门后的低价值思考在 a=8 被清空', !low || low.reasoning_content === '', low ? low.reasoning_content.slice(0, 20) : '无该消息');
  check('同轮正常思考 a=8 仍保留', normal4 && normal4.reasoning_content.length > 0);
  // 30% 上限：另起一轮，大量历史思考，当前轮只有 user
  const sid2 = sidOf('thinkcap');
  const many = [];
  for (let n = 1; n <= 12; n++) {
    const rr = plainRound(n, { thinkLen: n === 12 ? 50 : 1500, finalText: `第${n}轮结论：` + '正文'.repeat(100), toolLen: 6000 });
    many.push(rr);
  }
  const b30 = bodyOf(sid2, [...many, { n: 13, userText: '第 13 轮：开始新任务。', messages: [user('第 13 轮：开始新任务。', 'u-13')] }]);
  // 当前轮 user 在末尾，messages 中最后一条是 user；rounds 里最后一项只有 user
  const { body: out30, res: res30 } = fold(b30);
  const comp = measureComposition(out30);
  check('轮首 30% 校准真的降了思考占比', comp.thinkShare <= 30.0 || comp.thinkBytes === 0, `thinkShare=${comp.thinkShare}% body=${comp.bodyBytes}B`);
  check('轮首校准后仍有当前轮外思考被清（不是全空）', comp.thinkBytes > 0, `think=${comp.thinkBytes}`);
  obs('30%校准结果', `thinkShare=${comp.thinkShare}% think=${comp.thinkBytes}B note=${res30.thinkCapNote || '(空)'}`);
  // 轮内冻结：追加当前轮 assistant/tool，再折一次，确认不能把历史思考再清一遍
  const bStep = clone(b30);
  bStep.messages.push(assistant('第 11 轮第一段工作。', { reasoning: '当前轮自己的长思考。'.repeat(500) }));
  bStep.messages.push(tool('当前轮工具调用', '当前轮结果'));
  // 需要匹配 tool id：加一条 assistant tool_calls 更真实，略，这里只观察历史思考是否被再动
  const { body: outStep2 } = fold(bStep);
  const histAssistants1 = out30.messages.filter((m) => m.role === 'assistant').map((m) => m.reasoning_content ?? '');
  const histAssistants2 = outStep2.messages.filter((m) => m.role === 'assistant').slice(0, histAssistants1.length).map((m) => m.reasoning_content ?? '');
  check('轮内重折不改写历史思考（前缀稳定）', JSON.stringify(histAssistants1) === JSON.stringify(histAssistants2), 'history diff');
});

// ---------- 场景 4：轮记回填/预算/封存 ----------
runScenario('notes-budget', '轮记：checkpoint 回填 + 33% 预算 + 整轮封存', ({ check, obs, sidOf }) => {
  const sid = sidOf('notes');
  const oldCount = 40;
  const oldRounds = [];
  for (let i = 1; i <= oldCount; i++) oldRounds.push({ n: i, userText: `历史任务 ${i}：请分析旧模块 ${i} 并给出结论（历史问答编号 H${i}）。` });
  const active = [];
  for (let i = oldCount + 1; i <= oldCount + 5; i++) active.push(plainRound(i, { toolLen: 120, thinkLen: 80, finalText: `当前活跃轮${i}结论：` + '已处理。'.repeat(30) }));
  const stored = buildNotes([...oldRounds, ...active.map((r) => ({ n: r.n, userText: r.userText }))], 600);
  const storedAll = { [sid]: stored };
  const cpText = 'This is an automatically generated checkpoint condensing the conversation so far.\n\nSummary:\n' + '先前对话摘要。'.repeat(500);
  const cp = { role: 'user', id: 'compact-1', source: { kind: 'compact-checkpoint' }, content: cpText };
  const b = bodyOf(sid, active, { before: [cp] });
  const opts = notesOptions(storedAll);
  const r1 = fold(b, 'deepseek', opts);
  const noteCountIn = (body) => body.messages.reduce((n, m) => n + (msgText(m).match(/【轮记】/g) || []).length, 0);
  const n1 = noteCountIn(r1.body);
  check('checkpoint 注入了历史轮记块', msgText(r1.body.messages.find((m) => m.id === 'compact-1')).includes('【历史轮记 · 压缩前轮次'), `count=${n1}`);
  check('活跃轮也有轮记（挂回 assistant）', r1.body.messages.slice(1).some((m) => m.role === 'assistant' && msgText(m).includes('【轮记】')));
  check('33% 预算确实裁了（40+条大轮记）', r1.res.noteTrim.dropped > 0, JSON.stringify(r1.res.noteTrim));
  check('裁剪后轮记 token ≤ 预算', r1.res.noteTrim.keptTokens <= Math.ceil(r1.res.noteTrim.budget) + 2, `kept=${r1.res.noteTrim.keptTokens} budget=${Math.round(r1.res.noteTrim.budget)}`);
  const outComp = measureComposition(r1.body);
  obs('轮记预算', `dropped=${r1.res.noteTrim.dropped} kept=${r1.res.noteTrim.keptTokens} budget=${Math.round(r1.res.noteTrim.budget)} injected=${r1.res.notesBlockInjected} noteShareOfBody=${outComp.shares.note}%`);
  // 同轮再追加两步：同 sid，不 reset seal；观察封存
  const b2 = clone(b);
  b2.messages.push(assistant('活跃当前轮第1步。', { reasoning: '当前轮思考。'.repeat(10), calls: [{ id: 'step-1', name: 'read', args: { path: 'x' } }] }));
  b2.messages.push(tool('step-1', '当前轮新结果。'.repeat(20)));
  const r2 = fold(b2, 'deepseek', opts);
  check('轮内第二步 dropped 与轮首一致（封存）', r2.res.noteTrim.dropped === r1.res.noteTrim.dropped && r2.res.noteTrim.sealed === true, `r2=${JSON.stringify(r2.res.noteTrim)}`);
  const pre1 = JSON.stringify(r1.body.messages);
  const pre2 = JSON.stringify(r2.body.messages.slice(0, r1.body.messages.length));
  check('轮内第二步旧消息前缀逐字节稳定', pre1 === pre2, `diffAt=${diffIndex(r1.body.messages, r2.body.messages)}`);
  // 幂等：对折后结果再折
  const r3 = fold(r1.body, 'deepseek', opts);
  check('对折后结果再折幂等（无新改写）', JSON.stringify(r3.body.messages) === JSON.stringify(r1.body.messages), `diffAt=${diffIndex(r1.body.messages, r3.body.messages)}`);
  obs('预算口径', `noteTrim.promptTokens=${Math.round(r1.res.noteTrim.promptTokens)}（裁剪前）；输出实测 noteShare=${outComp.shares.note}%`);
});

// ---------- 场景 4b：无 checkpoint 时，活跃轮无 assistant 的轮记会丢失 ----------
runScenario('notes-no-anchor', '轮记：活跃轮没有 assistant 消息时（无 checkpoint）轮记是否还能进上下文', ({ check, obs, sidOf }) => {
  const sid = sidOf('anchor');
  const rounds = [
    plainRound(1),
    plainRound(2),
    { n: 3, userText: '第 3 轮：只有用户消息，没有回答（例如被中断/在跑）。', messages: [user('第 3 轮：只有用户消息，没有回答（例如被中断/在跑）。', 'u-3')] },
    { n: 4, userText: '第 4 轮：当前轮。', messages: [user('第 4 轮：当前轮。', 'u-4')] },
  ];
  const stored = buildNotes(rounds.slice(0, 3).map((r) => ({ n: r.n, userText: r.userText })), 300);
  const b = bodyOf(sid, rounds);
  const r = fold(b, 'deepseek', notesOptions({ [sid]: stored }));
  const injected = r.res.notesBlockInjected ?? 0;
  check('活跃轮 2 的轮记挂回 assistant', r.body.messages.some((m) => m.role === 'assistant' && msgText(m).includes('【轮记】')));
  check('无 assistant 的已完成轮 3 轮记至少被某个位置接住', (msgText(r.body.messages.find((m) => m.id === 'u-3')) || '').includes('【轮记】') || injected >= 3, `notesBlockInjected=${injected}`);
  obs('无锚点轮', `notesBlockInjected=${injected}；第3轮只有 user，没有 checkpoint 可挂`);
});

// ---------- 场景 4c：同一会话重复 ask 的活跃轮记错挂 ----------
runScenario('notes-active-same-ask', '轮记：活跃轮里重复的用户原话（"继续"）是否会被错挂成同一条轮记', ({ check, obs, sidOf }) => {
  const sid = sidOf('sameask');
  const rounds = [];
  for (let i = 1; i <= 4; i++) {
    if (i < 4) rounds.push(plainRound(i, { userText: '继续' }));
    else rounds.push({ n: 4, userText: '继续', messages: [user('继续', 'u-4')] });
  }
  const stored = {};
  for (let i = 0; i < 4; i++) {
    const key = askKey('继续') + '+' + i;
    stored[key] = { user: '继续', done: `第 ${i + 1} 轮对应的独立结论：` + `内容${i}`.repeat(20), ask: '继续', turn: i + 1, at: 1700000000000 + i };
  }
  const b = bodyOf(sid, rounds);
  const r = fold(b, 'deepseek', notesOptions({ [sid]: stored }));
  const allText = JSON.stringify(r.body.messages);
  const distinct = (allText.match(/对应的独立结论/g) || []).length;
  check('不同轮次的"继续"各自保留独立轮记（不被 ask 索引覆盖）', distinct >= 3, `正文里只认出 ${distinct} 份独立轮记`);
  obs('重复ask活跃轮', `notesBlockInjected=${r.res.notesBlockInjected}；stored key 为 ask:hash+i，但 storedNoteIndex 的 byAsk 仅留最后一条`);
});

// ---------- 场景 4d：宿主把时间提醒追加到同一条用户消息，轮内封存键漂移 ----------
runScenario('notes-seal-time-reminder', '轮记封存：宿主给最后一条用户消息追加时间提醒导致轮内 cut 漂移', ({ check, obs, sidOf }) => {
  const sid = sidOf('timekey');
  const oldCount = 100;
  const active = [];
  for (let i = 1; i <= 4; i++) active.push(plainRound(i, { toolLen: 100, finalText: `第${i}轮结论：` + '正文'.repeat(40) }));
  const stored = {};
  for (let i = 1; i <= oldCount; i++) {
    const u = `历史长任务 ${i}：请核对模块 ${i} 的所有边界条件并写出结论。`;
    stored[askKey(u) + '+' + i] = { user: u, done: `历史轮 ${i} 完成：` + '很长的记录。'.repeat(90), ask: u, turn: i, at: 1700000000000 + i };
  }
  for (const r of active) stored[askKey(r.userText)] = { user: r.userText, done: `第${r.n}轮结论：` + '记录。'.repeat(20), ask: r.userText, turn: r.n + 100, at: 1700000100000 + r.n };
  const cp = { role: 'user', id: 'compact-time', source: { kind: 'compact-checkpoint' }, content: 'This is an automatically generated checkpoint condensing the conversation so far.' };
  const mkBody = (stepText) => {
    const curText = `第 5 轮：开始本轮任务。\n<system-reminder>\nTime sampled while preparing turn 5, step ${stepText}.\n</system-reminder>`;
    const last = active[3] = { n: 5, userText: curText, messages: [user(curText, 'u-5')] };
    return bodyOf(sid, [...active.slice(0, 3), last], { before: [cp] });
  };
  const opts = notesOptions({ [sid]: stored });
  const r1 = fold(mkBody('1'), 'deepseek', opts);
  // 同轮下一步：宿主把时间行更新了（长度变化），并在后面追加了工作消息
  const b2 = mkBody('10');
  b2.messages.push(assistant('当前轮第 2 步。', { reasoning: '继续分析当前任务并核对所有细节。'.repeat(50), calls: [{ id: 'time-call', name: 'read', args: { path: 'x' } }] }));
  b2.messages.push(tool('time-call', '当前轮工具结果。'.repeat(200)));
  const r2 = fold(b2, 'deepseek', opts);
  check('轮首确实触发了轮记裁剪', r1.res.noteTrim.dropped > 0, JSON.stringify(r1.res.noteTrim));
  check('轮内时间提醒变化后仍沿用轮首批次（sealed）', r2.res.noteTrim.sealed === true && r2.res.noteTrim.dropped === r1.res.noteTrim.dropped, `r1=${JSON.stringify(r1.res.noteTrim)} r2=${JSON.stringify(r2.res.noteTrim)}`);
  // 宿主改了最后一条 user 原文，所以比较最后一条之前的历史前缀（尤其是 checkpoint 里的裁剪结果）
  const prefixSame = JSON.stringify(r1.body.messages.slice(0, -1)) === JSON.stringify(r2.body.messages.slice(0, r1.body.messages.length - 1));
  check('轮内旧消息前缀逐字节稳定', prefixSame, `diffAt=${diffIndex(r1.body.messages, r2.body.messages)}`);
  obs('封存键', `r1.dropped=${r1.res.noteTrim.dropped} r2.dropped=${r2.res.noteTrim.dropped} r1.sealed=${r1.res.noteTrim.sealed} r2.sealed=${r2.res.noteTrim.sealed}`);
});

// ---------- 场景 5：重复 ask / 重复轮记文本 / 当前轮判定 ----------
runScenario('notes-dup-ask', '轮记：重复用户原话("继续")与重复轮记文本', ({ check, obs, sidOf }) => {
  const sid = sidOf('dup');
  const active = [plainRound(1), plainRound(2), plainRound(3), plainRound(4, { userText: '继续' }), { n: 5, userText: '继续', messages: [user('继续', 'u-5')] }];
  const old = [];
  for (let i = 0; i < 20; i++) old.push({ n: i, userText: '继续' });
  const stored = {};
  for (let i = 0; i < 20; i++) {
    stored[askKey('继续') + '+' + i] = { user: '继续', done: `旧轮完成为第${i}项：` + '完成内容。'.repeat(3), ask: '继续', turn: i + 1, at: 1700000000000 + i };
  }
  for (let i = 1; i <= 4; i++) {
    const r = active[i - 1];
    stored[askKey(r.userText) + '+' + i] = { user: r.userText, done: `第${i}轮完成：` + '记录。'.repeat(6), ask: r.userText, turn: i, at: 1700000001000 + i };
  }
  const storedAll = { [sid]: stored };
  const cp = { role: 'user', id: 'compact-1', source: { kind: 'compact-checkpoint' }, content: 'This is an automatically generated checkpoint condensing the conversation so far.' };
  const b = bodyOf(sid, active, { before: [cp] });
  const { body, res } = fold(b, 'deepseek', notesOptions(storedAll));
  const cpOut = msgText(body.messages.find((m) => m.id === 'compact-1'));
  const noteLines = (cpOut.match(/【轮记】/g) || []).length;
  check('重复 ask 的历史轮记未被当前"继续"整批排除', noteLines >= 5, `checkpoint 里只有 ${noteLines} 条轮记（共20条旧轮记 + 4条活跃）`);
  obs('重复ask结果', `injected=${res.notesBlockInjected} checkpointNotes=${noteLines}`);

  // 重复 done 文本
  const sid2 = sidOf('dup2');
  const stored2 = {};
  const rounds2 = [plainRound(1), plainRound(2), plainRound(3)];
  for (let i = 0; i < 8; i++) {
    const uText = `旧问题 ${i}：请确认这一项。`;
    stored2[askKey(uText)] = { user: uText, done: '已完成。', ask: uText, turn: i + 1, at: 1700000000000 + i };
  }
  for (const r of rounds2) stored2[askKey(r.userText)] = { user: r.userText, done: `第${r.n}轮结论：` + '记录。'.repeat(10), ask: r.userText, turn: r.n + 20, at: 1700000005000 + r.n };
  const cp2 = { role: 'user', id: 'compact-2', source: { kind: 'compact-checkpoint' }, content: 'This is an automatically generated checkpoint condensing the conversation so far.' };
  const b2 = bodyOf(sid2, rounds2, { before: [cp2] });
  const r2 = fold(b2, 'deepseek', notesOptions({ [sid2]: stored2 }));
  const cpOut2 = msgText(r2.body.messages.find((m) => m.id === 'compact-2'));
  const n2 = (cpOut2.match(/【轮记】/g) || []).length;
  check('相同文本的不同轮记不会被去重成一条', n2 >= 8, `checkpoint 注入 ${n2} 条（应为 8 条旧轮记 + 活跃轮的轮记）`);
  obs('重复文本结果', `injected=${r2.res.notesBlockInjected} checkpointNotes=${n2}`);
});

// ---------- 场景 6：跨会话封存碰撞 ----------
runScenario('notes-seal-collision', '轮记封存表：两个会话同轮数/同尾句时共享 cut', ({ check, obs, sidOf }) => {
  const make = (label, bigNotes) => {
    const sid = sidOf(label);
    const rounds = [plainRound(1), plainRound(2), plainRound(3)];
    rounds.push({ n: 4, userText: '继续', messages: [user('继续', 'u-4')] });
    const stored = {};
    for (let i = 0; i < 4; i++) {
      stored[askKey(rounds[i].userText) + '+' + i] = { user: rounds[i].userText, done: `第${i + 1}轮记录` + '内容。'.repeat(3), ask: rounds[i].userText, turn: i + 1, at: 1700000000000 + i };
    }
    if (bigNotes) {
      for (let i = 0; i < 80; i++) {
        const t = `历史问题 ${i}：请分析这项。`;
        stored[askKey(t) + '+' + i] = { user: t, done: `历史轮完成 ${i}：` + '很长的轮记内容。'.repeat(80), ask: t, turn: i + 10, at: 1700000001000 + i };
      }
    }
    const cp = { role: 'user', id: `compact-${label}`, source: { kind: 'compact-checkpoint' }, content: 'This is an automatically generated checkpoint condensing the conversation so far.' };
    return { sid, b: bodyOf(sid, rounds, { before: [cp] }), opts: notesOptions({ [sid]: stored }) };
  };
  const A = make('sealA', false);
  const B = make('sealB', true);
  const a = fold(A.b, 'deepseek', A.opts);
  const b = fold(B.b, 'deepseek', B.opts);
  check('A（小）不触发裁剪', a.res.noteTrim.dropped === 0, JSON.stringify(a.res.noteTrim));
  check('B（大）应触发裁剪', b.res.noteTrim.dropped > 0, JSON.stringify(b.res.noteTrim));
  obs('跨会话B', `dropped=${b.res.noteTrim.dropped} kept=${b.res.noteTrim.keptTokens} budget=${Math.round(b.res.noteTrim.budget)} sealed=${b.res.noteTrim.sealed}`);
});

// ---------- 场景 7：孤儿 tool 结果 / camelCase wire / 图片结果 ----------
runScenario('wire-edge', 'wire 边界：孤儿tool、camelCase、tool图片数组、非法参数', ({ check, obs, sidOf }) => {
  const sid = sidOf('wire');
  const rounds = [plainRound(1), plainRound(2), plainRound(3)];
  // 当前轮
  rounds.push({ n: 4, userText: '第 4 轮：检查 wire 边界。', messages: [user('第 4 轮：检查 wire 边界。', 'u-4')] });
  // 在 round 2 (a=3? with rounds total 4: n1 a4, n2 a3, n3 a2, n4 a1) 加孤儿 + 图片 + camelCase
  const r2 = rounds[1]; // n2 a=3
  const big = 'X'.repeat(40000);
  r2.messages.push({ role: 'tool', tool_call_id: 'missing-call-id', content: big });
  r2.messages.push({ role: 'tool', tool_call_id: r2.callId + '-img', content: [
    { type: 'text', text: 'screenshot taken' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'B'.repeat(20000) } },
  ] });
  r2.messages.push(assistant('', { reasoning: '检查 camelCase', calls: [] }));
  r2.messages[r2.messages.length - 1].toolCalls = [{ id: 'cam-1', type: 'function', fn: { name: 'read', arguments: JSON.stringify({ path: 'camel' }) } }];
  r2.messages.push({ role: 'tool_result', toolCallId: 'cam-1', content: 'camelCase 结果'.repeat(100) });
  // 再给当前轮加空/非法参数
  const cur = rounds[3].messages[0];
  const acur = assistant('第4轮调用', { reasoning: '测试参数', calls: [{ id: 'bad-arg', name: 'read', args: '{bad json' }] });
  rounds[3].messages = [cur, acur, tool('bad-arg', 'ok')];
  // 非法参数需要手动放（calls builder 会 JSON.stringify 字符串）
  acur.tool_calls[0].function.arguments = '{bad json';
  const b = bodyOf(sid, rounds);
  const { body } = fold(b);
  const flat = body.messages;
  const orphan = flat.find((m) => m.role === 'tool' && m.tool_call_id === 'missing-call-id');
  check('孤儿 tool 结果（无匹配 assistant call）也被折掉', orphan && orphan.content !== big, orphan ? `len=${String(orphan.content).length}` : '消息丢失');
  const imgTool = flat.find((m) => m.role === 'tool' && Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'));
  const hasBigImg = JSON.stringify(flat).includes('B'.repeat(5000));
  check('tool 结果数组里的 image_url 大图被折掉', !hasBigImg, hasBigImg ? '仍保留 40KB 图片 base64' : '已移除');
  const camelAsst = flat.find((m) => Array.isArray(m.toolCalls));
  check('camelCase toolCalls 参数被折', camelAsst && /^\{"__folded":/.test(camelAsst.toolCalls[0].fn.arguments), camelAsst?.toolCalls?.[0]?.fn?.arguments?.slice(0, 30));
  const camelTool = flat.find((m) => m.role === 'tool_result');
  check('camelCase toolCallId 的结果被折', camelTool && camelTool.content === '', String(camelTool?.content).slice(0, 30));
  const badArg = flat.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((c) => c.id === 'bad-arg'));
  check('当前轮非法 arguments 被补成合法 JSON（{}）', badArg && (() => { try { const o = JSON.parse(badArg.tool_calls[0].function.arguments); return o !== null && typeof o === 'object'; } catch { return false; } })(), badArg?.tool_calls?.[0]?.function?.arguments);
  obs('wire统计', `outBytes=${utf8(JSON.stringify(body))} orig=${utf8(JSON.stringify(b))}`);
});

// ---------- 场景 8：当前轮超长兜底 ----------
runScenario('current-round-huge', '当前轮超长：按设计不折（记录体量风险）', ({ check, obs, sidOf }) => {
  const sid = sidOf('huge');
  const rounds = [plainRound(1), plainRound(2, { toolLen: 120000, thinkLen: 80000, finalText: ('当前轮答复：' + '正文内容。'.repeat(200000)) })];
  const b = bodyOf(sid, rounds);
  const { body, res } = fold(b);
  const cur = body.messages.slice(1 + 4);
  const origCur = b.messages.slice(1 + 4);
  check('当前轮（包括 120KB 工具结果/80KB 思考/长正文）一字不动', JSON.stringify(cur) === JSON.stringify(origCur));
  check('currentRoundFolded 为 0（无病态兜底）', res.currentRoundFolded === 0);
  const curBytes = totalMsgBytes(cur);
  obs('当前轮体量', `当前轮 ${curBytes}B（未折）; 全文 ${utf8(JSON.stringify(body))}B；若长轮无封顶只能靠宿主压缩/用户新轮`);
});

// ---------- 场景 9：重复提醒 + 注入 + 非真人消息 ----------
runScenario('injected-and-reminders', '提醒折叠、请求注入、非真人 user 不占轮', ({ check, obs, sidOf }) => {
  const sid = sidOf('rem');
  const rounds = [plainRound(1), plainRound(2), plainRound(3)];
  // 老轮里放重复提醒（【硬约束 · 交付后自查】长模板）
  const rem = '【硬约束 · 交付后自查】' + '请确认本轮记录已完成。'.repeat(20);
  rounds[0].messages.splice(1, 0, user(rem, 'r-old-1'), user(rem, 'r-old-2'));
  // 当前轮里放同一条提醒（应保留）
  rounds[2].messages.push(user(rem, 'r-cur'));
  // 非真人 user 注入：time-context, schedule, image relay, DHC envelope
  const inj = [
    user('<system-reminder>\nTime sampled while preparing turn 1, step 4: 2026-12-23 03:00\n</system-reminder>', 'inj-time'),
    user('[SCHEDULE REMINDER]\nThis is a scheduled message', 'inj-sched'),
    user('Attached image(s) from tool result:\n', 'inj-img'),
    user('<<<DHC:BEGIN v1 kind=notice>>>\n（本条无需回应）xxx\n<<<DHC:END>>>', 'inj-dhc'),
  ];
  rounds[2].messages.push(...inj);
  const b = bodyOf(sid, rounds);
  // 注入当前轮一条提醒
  const opts = {
    ...notesOptions({}),
    injectionFor: () => [{ kind: 'reminder', text: '【本轮提醒】请按计划收尾。', position: 'head' }],
  };
  const { body, res } = fold(b, 'deepseek', opts);
  const allText = JSON.stringify(body.messages);
  check('旧重复提醒被折叠（只剩一份原文）', (allText.match(/【硬约束 · 交付后自查】/g) || []).length <= 2, `count=${(allText.match(/【硬约束 · 交付后自查】/g) || []).length}`);
  check('当前轮提醒保留', body.messages.some((m) => m.role === 'user' && m.id === 'r-cur'));
  // 非真人 user 若被当成新轮，当前轮前面的工具结果会变成 a=2 被折成占位符
  const curTool = body.messages.find((m) => m.role === 'tool' && String(m.content).includes('第 3 轮工具输出'));
  check('非真人 user（time/schedule/image relay/DHC）不被计成新轮', !!curTool, curTool ? '当前轮工具结果仍原样' : '当前轮工具结果被当成旧轮折掉了');
  check('当前轮请求注入确实生效', res.injected >= 1, `injected=${res.injected}`);
  obs('注入结果', `injected=${res.injected} injectedChars=${res.injectedChars} injSrc=${res.injSrc} reminders=${res.reminders}`);
});

// ---------- 场景 10：多步前缀稳定性 ----------
runScenario('prefix-stability', '同轮多步：旧前缀不变（缓存友好）', ({ check, obs, sidOf }) => {
  const sid = sidOf('prefix');
  const rounds = [];
  for (let i = 1; i <= 8; i++) rounds.push(plainRound(i, { toolLen: 500, thinkLen: 150 }));
  // 当前轮先只有 user
  const current = { n: 9, userText: '第 9 轮：开始多步任务。', messages: [user('第 9 轮：开始多步任务。', 'u-9')] };
  const host = bodyOf(sid, [...rounds, current]);
  const stored = buildNotes([...rounds, current].map((r) => ({ n: r.n, userText: r.userText })), 400);
  const opts = notesOptions({ [sid]: stored });
  let prevOut = null;
  let prevLen = 0;
  let stepErr = '';
  for (let step = 0; step < 4; step++) {
    const { body } = fold(host, 'deepseek', opts);
    if (prevOut !== null) {
      const same = JSON.stringify(prevOut) === JSON.stringify(body.messages.slice(0, prevLen));
      if (!same) { stepErr = `step${step} diffAt=${diffIndex(prevOut, body.messages)} prevLen=${prevLen}`; break; }
    }
    // 记录下一次之前已折出的前缀，并在宿主原消息上追加本步新消息（模拟工具调用）
    prevOut = clone(body.messages);
    prevLen = prevOut.length;
    host.messages.push(assistant(`第 9 轮第 ${step + 1} 步。`, {
      reasoning: `第 9 轮第 ${step + 1} 步思考。`.repeat(30),
      calls: [{ id: `s-${step}`, name: 'read', args: { path: `step${step}` } }],
    }));
    host.messages.push(tool(`s-${step}`, `第 9 轮第 ${step + 1} 步工具结果。`.repeat(30)));
  }
  check('同轮追加 4 步后已发前缀逐字节不变', stepErr === '', stepErr);
  obs('前缀稳定性', stepErr ? stepErr : `4 步均保持前缀，最终 ${prevLen} 条消息`);
});

// ---------- 场景 11：OCG 泄露 + 畸形/空消息容错 ----------
runScenario('robustness', '健壮性：OCG 思考泄露、null/畸形消息、空 messages', ({ check, obs, sidOf }) => {
  const sid = sidOf('rob');
  const b = bodyOf(sid, [plainRound(1), plainRound(2)]);
  // 在最后加一条 assistant 泄露正文（以 </think> 收尾）
  b.messages.push(assistant('这是泄露出来的思考内容，应该被挪到 reasoning_content，而不是当正文统计或折叠。'.repeat(4) + '</think>'));
  const out = clone(b);
  const res = foldBody(out, 'opencode-go', { ...FOLD_DEFAULT, store: () => 'x' });
  const last = out.messages[out.messages.length - 1];
  check('OCG 泄露正文被归一为 reasoning_content（content=null）', res.leakFixed === 1 && last.content === null && typeof last.reasoning_content === 'string' && last.reasoning_content.length > 0, `leakFixed=${res.leakFixed} content=${String(last.content).slice(0, 20)}`);
  // 畸形请求不抛
  let threw = false;
  try {
    foldBody({ messages: [null, 1, 'x', { role: 'user', content: null }, { role: 'assistant', tool_calls: [null, { id: 1 }] }] }, 'deepseek', { ...FOLD_DEFAULT, store: () => 'x' });
    foldBody({ messages: [] }, 'deepseek', { ...FOLD_DEFAULT, store: () => 'x' });
    foldBody({}, 'deepseek', { ...FOLD_DEFAULT, store: () => 'x' });
  } catch (e) { threw = true; obs('异常', e.message); }
  check('畸形/空 body 不抛异常', !threw);
  obs('容错', 'null/数字/缺字段消息与空 messages 已跑过');
});

// ---------- 场景 12：轮记裁剪的纯函数边界 ----------
runScenario('trim-boundary', 'trimRoundNotesByBudget：最新3条保护、空/极小预算、指针', ({ check, obs }) => {
  const mkMsgs = (n) => {
    const msgs = [];
    for (let i = 0; i < n; i++) {
      msgs.push({ role: 'user', content: `问题 ${i} ` + '甲'.repeat(400) });
      msgs.push({ role: 'assistant', content: `【轮记】第${i}条：` + '乙'.repeat(200) });
    }
    return msgs;
  };
  const msgs = mkMsgs(5);
  // 极小预算：必须至少留下最新 3 条轮记
  const r = trimRoundNotesByBudget(msgs, 0.01);
  const remain = msgs.flatMap((m) => (typeof m.content === 'string' ? m.content.match(/【轮记】/g) || [] : [])).length;
  check('极小预算仍保最新 3 条轮记', remain >= 3, `remain=${remain} dropped=${r.dropped}`);
  check('被移走的轮记留下指针', JSON.stringify(msgs).includes('更早轮记已移出上下文'), JSON.stringify(msgs).includes('更早轮记已移出上下文'));
  const empty = trimRoundNotesByBudget([], 0.33);
  check('空 messages 返回 dropped=0 不抛', empty.dropped === 0);
  const noNote = trimRoundNotesByBudget([{ role: 'user', content: '没有轮记' }], 0.33);
  check('无轮记返回 dropped=0', noNote.dropped === 0);
  obs('trim结果', `dropped=${r.dropped} keptTokens=${r.keptTokens} promptTokens=${r.promptTokens} budget=${Math.round(r.budget)} markAt=${r.markAt}`);
});

// ---------- 场景 13：失败轮 + 重复原话时宿主轮号锚对齐 ----------
runScenario('anchor-failed-turn', '稳定锚：重复原话夹着失败轮（无轮记）时各轮轮记仍精确挂接', ({ check, obs, sidOf }) => {
  const sid = sidOf('anchorfail');
  const r1 = plainRound(1, { userText: '继续' }); r1.hostTurn = 10;
  const r2 = { n: 2, hostTurn: 11, userText: '继续', messages: [user('继续', 'u-2')] }; // 失败轮：没有 assistant/轮记
  const r3 = plainRound(3, { userText: '继续' }); r3.hostTurn = 12;
  const r4 = { n: 4, hostTurn: 13, userText: '继续', messages: [user('继续', 'u-4')] }; // 当前轮
  const b = bodyOf(sid, [r1, r2, r3, r4]);
  const stored = {};
  for (const [ht, tag] of [[10, '第10轮独立结论'], [12, '第12轮独立结论']]) {
    stored[`${askKey('继续')}+turn:${ht}`] = {
      user: '继续', done: `${tag}：` + '内容。'.repeat(20), ask: '继续',
      turn: ht - 2, hostTurn: ht, at: 1700000000000 + ht,
    };
  }
  const r = fold(b, 'deepseek', notesOptions({ [sid]: stored }));
  const all = JSON.stringify(r.body.messages);
  check('失败轮存在时，第10轮与第12轮的轮记各自出现', all.includes('第10轮独立结论') && all.includes('第12轮独立结论'));
  check('失败轮本身没有被伪造轮记', !all.includes('第11轮独立结论'));
  obs('稳定锚', `notesBlockInjected=${r.res.notesBlockInjected}；中间第11轮无轮记、靠宿主轮号对齐`);
});

// ---------- 输出 ----------
const failed = REPORT.filter((r) => !r.ok);
const lines = [];
lines.push('# 折叠流程模拟报告');
lines.push('');
lines.push(`- 运行时间：${new Date().toISOString()}`);
lines.push(`- 脚本：tools/fold-simulation.mjs（直接调用 lib/proxy-fold.js 的 foldBody，不经过网络/不改生产数据）`);
lines.push(`- 场景：${REPORT.length} 个，通过 ${REPORT.length - failed.length}，异常 ${failed.length}`);
lines.push(`- 异常清单：${failed.map((r) => r.id).join(', ') || '无'}`);
lines.push('');
lines.push('## 汇总');
lines.push('');
lines.push('| 场景 | 结果 | 耗时 | 说明 |');
lines.push('|---|---|---:|---|');
for (const r of REPORT) lines.push(`| ${r.id} | ${r.ok ? '✅' : '❌'} | ${r.ms}ms | ${r.title} |`);
lines.push('');
for (const r of REPORT) {
  lines.push(`## ${r.id} — ${r.title}`);
  lines.push('');
  lines.push(`结果：${r.ok ? '✅ 全部通过' : '❌ 有异常/未达预期'}（${r.ms}ms）`);
  if (r.error) lines.push(`- ERROR: ${r.error.split('\n')[0]}`);
  for (const c of r.checks) lines.push(`- ${c.ok ? '✅' : '❌'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
  for (const o of r.observations) lines.push(`- ℹ️ ${o.name}${o.detail ? ` — ${o.detail}` : ''}`);
  lines.push('');
}
const md = lines.join('\n');
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'report.md'), md, 'utf8');
writeFileSync(join(OUT, 'report.json'), JSON.stringify({ at: new Date().toISOString(), report: REPORT }, null, 2), 'utf8');
console.log(`\nDONE scenarios=${REPORT.length} pass=${REPORT.length - failed.length} fail=${failed.length}`);
if (failed.length) console.log('FAILED: ' + failed.map((r) => r.id).join(', '));
console.log(`report: ${join(OUT, 'report.md')}`);
console.log(`json:   ${join(OUT, 'report.json')}`);
process.exitCode = failed.length ? 2 : 0;
