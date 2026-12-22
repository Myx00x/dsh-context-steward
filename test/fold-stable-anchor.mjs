/**
 * 回归：折叠轮记的稳定锚（2026-12-23）
 *
 * 覆盖模拟器发现的四类 bug：
 *   1. 封存键有 sid，跨会话不再互串 cut；
 *   2. 封存键用剥注入后的全文哈希，同轮追加时间提醒不再让 cut 漂移；
 *   3. 同一句“继续”的多个活跃轮按 DSH 宿主轮号各归各轮；
 *   4. 不同轮次相同正文的轮记不再被文本去重合并；
 * 另测：宿主轮号锚在 apply 的 session/event 里真的落盘（不是只写纯函数）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { foldBody, trimRoundNotesByBudget, resetNoteSeal } from '../lib/proxy-fold.js';
import { askKey, anchorKeyOfText, storedNoteIndex, isRealUser } from '../lib/round-notes.js';

const ok = (name) => console.log('  ok  ' + name);
const sys = (sid) => ({ role: 'system', content: `sim system\n<!-- dhc-sid:${sid} -->\n` });
const ask = (text) => ({ role: 'user', content: text });

// ① anchorKeyOfText：追加时间提醒/时区行不影响键
{
  const a = anchorKeyOfText('继续');
  const b = anchorKeyOfText('继续\n<system-reminder>\nTime sampled while preparing turn 9, step 10.\n</system-reminder>\nBrowser time zone for this request: Asia/Shanghai');
  assert.equal(a, b);
  assert.equal(isRealUser({ role: 'user', content: '继续\n<system-reminder>\nTime sampled while preparing turn 9, step 10.\n</system-reminder>' }), true,
    '短消息 + 追加时间提醒仍必须算真人');
  ok('锚内容键剥掉时间提醒与 system-reminder');
}

// ② 同轮追加时间提醒：封存 cut 不漂移，历史前缀不变
{
  resetNoteSeal();
  const sid = 'time-drift-test';
  const oldNotes = [];
  for (let i = 0; i < 80; i++) oldNotes.push({ role: 'assistant', content: `【轮记】旧轮 ${i}：${'记录'.repeat(120)}` });
  const mk = (step) => [
    sys(sid),
    { role: 'user', content: 'This is an automatically generated checkpoint condensing the conversation so far.' },
    ...oldNotes.map((m) => ({ ...m })),
    { role: 'user', content: `当前任务\n<system-reminder>\nTime sampled while preparing turn 9, step ${step}.\n</system-reminder>` },
  ];
  const m1 = mk(1);
  const r1 = trimRoundNotesByBudget(m1, 0.33);
  assert.ok(r1.dropped > 0, `应触发裁剪，实际 dropped=${r1.dropped}`);
  const m2 = mk(10);
  m2.push({ role: 'assistant', content: '同轮新步骤' });
  m2.push({ role: 'tool', tool_call_id: 'x', content: '同轮工具结果'.repeat(100) });
  const r2 = trimRoundNotesByBudget(m2, 0.33);
  assert.equal(r2.sealed, true, '第二步必须沿用轮首封存');
  assert.equal(r2.dropped, r1.dropped, '同轮 added 消息后 cut 不应漂移');
  assert.ok(JSON.stringify(m1.slice(0, -1)) === JSON.stringify(m2.slice(0, m1.length - 1)));
  ok('时间提醒变化不破坏轮内封存与前缀');
}

// ③ 跨会话同轮数/同尾句：封存表不能共享 cut
{
  resetNoteSeal();
  const mk = (sid, count) => {
    const m = [sys(sid), { role: 'user', content: 'This is an automatically generated checkpoint condensing the conversation so far.' }];
    for (let i = 0; i < count; i++) m.push({ role: 'assistant', content: `【轮记】${'长记录。'.repeat(200)}` });
    m.push(ask('继续'));
    return m;
  };
  const a = mk('seal-A', 2);
  const b = mk('seal-B', 80);
  const ra = trimRoundNotesByBudget(a, 0.33);
  const rb = trimRoundNotesByBudget(b, 0.33);
  assert.equal(ra.dropped, 0);
  assert.ok(rb.dropped > 0, `B 大轮记应被裁，实际 sealed=${rb.sealed} dropped=${rb.dropped}`);
  ok('封存键带 sid，跨会话不串 cut');
}

// ④ 稳定锚：重复“继续” + 中间失败轮 + 当前轮只排除自己；同文轮记各留各的
{
  resetNoteSeal();
  const sid = 'anchors-same-ask';
  const text = '继续';
  const mkRound = (id) => [ask(text), { role: 'assistant', content: 'assistant ' + id }];
  const messages = [
    sys(sid),
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: 'This is an automatically generated checkpoint condensing the conversation so far.' },
    ...mkRound('old1'),
    ...mkRound('fail'), // 失败轮：只有 user，没有 assistant/轮记
    ...mkRound('old3'),
    ask(text), // 当前轮
  ];
  const stored = {};
  stored[`${askKey(text)}+turn:1`] = { user: text, done: '完全相同。', ask: text, turn: 1, hostTurn: 1 };
  stored[`${askKey(text)}+turn:2`] = { user: text, done: '完全相同。', ask: text, turn: 2, hostTurn: 2 };
  for (const [ht, done] of [[10, '第10轮独立结论'], [12, '第12轮独立结论'], [13, '第13轮当前轮（不应进上下文）']]) {
    stored[`${askKey(text)}+turn:${ht}`] = { user: text, done, ask: text, turn: ht - 2, hostTurn: ht };
  }
  const idx = storedNoteIndex({ [sid]: stored }, sid);
  assert.ok(idx.has('hostTurn:10') && idx.get('hostTurn:10').hostTurn === 10);
  const anchors = {
    anchors: [
      { hostTurn: 13, askKey: askKey(text) },
      { hostTurn: 12, askKey: askKey(text) },
      { hostTurn: 11, askKey: askKey(text) },
      { hostTurn: 10, askKey: askKey(text) },
    ],
    latestHostTurn: 13,
  };
  const out = JSON.parse(JSON.stringify({ messages }));
  const res = foldBody(out, 'deepseek', {
    store: false,
    noteBudgetRatio: 0,
    notesFor: () => idx,
    roundNotesBlockFor: () => Object.entries(stored).map(([key, v]) => ({ key, ...v })),
    roundAnchorsFor: () => anchors,
  });
  const flat = JSON.stringify(out.messages);
  assert.ok(flat.includes('第10轮独立结论') && flat.includes('第12轮独立结论'), '两个活跃轮的轮记要各自保留');
  assert.ok(flat.includes('第13轮当前轮（不应进上下文）') === false, '当前轮自己的轮记不能被当历史注入');
  const cp = out.messages[1].content;
  const dup = (cp.match(/【轮记】完全相同。/g) || []).length;
  assert.equal(dup, 2, `checkpoint 应保留两条同文但不同轮的轮记，实际 ${dup}`);
  ok('稳定锚精确挂接重复 ask（含失败轮）且同文轮记不合并');
}

// ⑤ apply 接线：session/event 的 turn/start + user/message 真的写出锚文件
{
  const DIR = mkdtempSync(join(tmpdir(), 'dhc-anchor-'));
  process.env.DSH_HC_BOOT_LOG = join(DIR, 'boot.log');
  const { apply, setModesDir } = await import('../lib/apply.js');
  setModesDir(DIR);
  const listeners = [];
  apply({
    systemPrompt: { section: () => {} },
    tools: { guard: () => {}, register: () => {} },
    on: (name, fn) => listeners.push([name, fn]),
    logger: () => ({ info() {}, warn() {} }),
  }, { archiveRoots: [DIR], contextFold: { enabled: false } });
  const sid = 'cccccccc-3333-4333-8333-333333333333';
  const session = { id: `session-${sid}` };
  const events = listeners.filter(([n]) => n === 'session/event').map(([, fn]) => fn);
  const fire = async (type, data) => { for (const fn of events) await fn(session, { type, data }); };
  await fire('turn/start', { turn: 42 });
  await fire('user/message', { role: 'user', id: 'u1', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } });
  await fire('turn/start', { turn: 43 });
  await fire('user/message', { role: 'user', id: 'u2', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } });
  // 插件自己的提醒不是真人，不能占锚
  await fire('user/message', { role: 'user', id: 'u3', content: [{ type: 'text', text: '（本条无需回应）硬约束提醒 xxx' }], source: { kind: 'plugin:dsh-context-steward', form: 'notice' } });
  const raw = JSON.parse(readFileSync(join(DIR, 'round-anchors.json'), 'utf8'));
  const rows = raw[sid] ?? [];
  assert.equal(rows.length, 2, `应只记两条真人锚，实际 ${rows.length}`);
  assert.deepEqual(rows.map((r) => r.hostTurn), [42, 43]);
  assert.ok(rows.every((r) => r.askKey === askKey('继续')));
  ok('apply session/event 把宿主轮号锚落盘（通知类不入锚）');
  rmSync(DIR, { recursive: true, force: true });
}

console.log('\n✓ fold-stable-anchor 全部通过');
process.exit(0);
