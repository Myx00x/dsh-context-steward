/**
 * 2026-12-23 回归：DSH 压缩后只剩 5 轮，轮记也必须进入上下文；
 * 已完成轮挂回该轮 assistant 消息，更早轮记挂到最近 checkpoint 摘要（稳定落点），
 * 不再把整块历史轮记放在请求尾部（那会每步重付 22 万字符缓存）。
 */
import assert from 'node:assert/strict';
import { foldBody, measureComposition } from '../lib/proxy-fold.js';
import { askKey } from '../lib/round-notes.js';

const SID = 'sess-note-context';
let pass = 0;
const ok = (name, fn) => { fn(); pass += 1; console.log('  ok  ' + name); };

const ACTIVE_TEXTS = [];
const body = {
  messages: [
    { role: 'user', content: 'This is an automatically generated checkpoint condensing an earlier span of the conversation. ' + '旧会话摘要'.repeat(100) },
  ],
};
for (let i = 1; i <= 5; i += 1) {
  const text = `第 ${i} 轮用户消息：继续处理当前问题`;
  ACTIVE_TEXTS.push(text);
  body.messages.push({ role: 'user', content: text });
  body.messages.push({ role: 'assistant', content: `第 ${i} 轮回答，` + '正文'.repeat(1500) });
}
body.messages.push({ role: 'user', content: '当前正在问的这一轮' });
body.messages.push({ role: 'assistant', content: '当前轮助手回复' });

// 新→旧：NOTE-000 是当前轮（应排除）；NOTE-001..005 是仍在上下文里的 5 轮；
// NOTE-006..059 是已被 DSH 压缩掉、只能靠 checkpoint 摘要带回的历史轮记。
const notes = [];
for (let i = 0; i < 60; i += 1) {
  const activeIdx = i >= 1 && i <= 5 ? i - 1 : -1;
  const ask = i === 0 ? '当前正在问的这一轮'
    : (activeIdx >= 0 ? ACTIVE_TEXTS[activeIdx] : `较早的第 ${i} 轮用户要求`);
  notes.push({
    key: askKey(ask),
    user: activeIdx >= 0 ? `第 ${activeIdx + 1} 轮用户要求` : `较早的第 ${i} 轮用户要求`,
    ask,
    done: `NOTE-${String(i).padStart(3, '0')} ` + '轮记结论内容'.repeat(10),
  });
}
const notesFor = () => {
  const m = new Map();
  for (let i = 1; i <= 5; i += 1) m.set(askKey(ACTIVE_TEXTS[i - 1]), { user: notes[i].user, done: notes[i].done, ask: notes[i].ask });
  return m;
};
const allText = (b) => b.messages.map((m) => {
  const c = m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => p?.text ?? '').join('\n');
  return '';
}).join('\n');

ok('5 轮压缩场景：已完成轮挂回 assistant，更早轮记挂进 checkpoint 摘要', () => {
  const b1 = JSON.parse(JSON.stringify(body));
  const r = foldBody(b1, 'probe', {
    store: false,
    notesFor: notesFor(),
    roundNotesBlockFor: () => notes,
    noteBudgetRatio: 0.33,
  });
  const text = allText(b1);
  assert.ok(r.notesBlockInjected >= 10, `只注入了 ${r.notesBlockInjected} 条，历史轮记没进来`);
  assert.ok(text.includes('【轮记】NOTE-001'), '最近一轮轮记没有挂到该轮 assistant 上');
  assert.ok(text.includes('【轮记】NOTE-005'), '最早可见轮的轮记没挂上');
  assert.ok(text.includes('【轮记】NOTE-020'), '更早的轮记应通过 checkpoint 块进入上下文');
  assert.ok(!text.includes('NOTE-000'), '当前轮轮记被提前注入了（会破坏轮内稳定）');
  // 轮记必须挂在 checkpoint 文本里，而不是在消息数组末尾新增一条 user 大块
  const tail = b1.messages[b1.messages.length - 1];
  assert.equal(tail.role, 'assistant', '不应在末尾追加轮记块消息');
  const cp = b1.messages[0].content;
  assert.ok(String(cp).includes('【历史轮记 · 压缩前轮次'), '旧轮记没挂到 checkpoint 摘要');
});

ok('轮记计入 note 分项，而不是用户/正文', () => {
  const b1 = JSON.parse(JSON.stringify(body));
  foldBody(b1, 'probe', { store: false, notesFor: notesFor(), roundNotesBlockFor: () => notes, noteBudgetRatio: 0.33 });
  const c = measureComposition(b1);
  assert.ok(c.bytes.note > 1000, `note=${c.bytes.note}，轮记没被量到`);
  assert.ok(c.bytes.note < c.textBytes * 0.5, 'note 超过正文一半说明预算没生效');
});

ok('33% 预算裁掉最老的轮记，最新轮记仍在；预算真通电', () => {
  const b2 = JSON.parse(JSON.stringify(body));
  // 模拟新一轮：当前用户换一句话，避免命中上一轮封存
  b2.messages[b2.messages.length - 2].content = '预算测试的新一轮';
  const notes2 = notes.map((n, i) => (i === 0 ? { ...n, ask: '预算测试的新一轮', key: askKey('预算测试的新一轮') } : n));
  const r = foldBody(b2, 'probe', {
    store: false,
    notesFor: notesFor(),
    roundNotesBlockFor: () => notes2,
    noteBudgetRatio: 0.03,
  });
  assert.ok(r.noteTrim.dropped > 0, '预算没有裁掉任何轮记');
  assert.ok(r.noteTrim.keptTokens > 0, '裁完一条都不剩');
  const text = allText(b2);
  assert.ok(text.includes('NOTE-001'), '最新轮记被预算裁掉了（违反 keepNewest）');
  assert.ok(!text.includes('NOTE-059'), '最老轮记应被移出上下文');
  assert.ok(text.includes('更早轮记已移出上下文'), '移走处应留回查指针');
});

ok('turn:N 回退必须内容对得上，压缩后局部 turn 不能错挂旧轮记', () => {
  const wrong = new Map([['turn:1', { user: '旧会话结论XYZ', done: '旧会话结论XYZ', ask: '完全无关的旧会话原话' }]]);
  const b3 = JSON.parse(JSON.stringify(body));
  b3.messages[b3.messages.length - 2].content = '错配测试的新一轮';
  foldBody(b3, 'probe', { store: false, notesFor: () => wrong, noteBudgetRatio: 0.33 });
  assert.ok(!allText(b3).includes('旧会话结论XYZ'), '压缩后局部 turn 错挂了旧轮记');
});

ok('同轮追加工具消息后，已发前缀逐字节不变（轮记不挂尾巴）', () => {
  const b1 = JSON.parse(JSON.stringify(body));
  foldBody(b1, 'probe', { store: false, notesFor: notesFor(), roundNotesBlockFor: () => notes, noteBudgetRatio: 0.33 });
  const b2 = JSON.parse(JSON.stringify(body));
  b2.messages.push(
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'pwsh', arguments: '{"command":"echo x"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'x' },
  );
  foldBody(b2, 'probe', { store: false, notesFor: notesFor(), roundNotesBlockFor: () => notes, noteBudgetRatio: 0.33 });
  assert.equal(b2.messages.length, b1.messages.length + 2, '不应在尾部注入额外消息');
  for (let i = 0; i < b1.messages.length; i += 1) {
    assert.equal(JSON.stringify(b2.messages[i]), JSON.stringify(b1.messages[i]), `第 ${i} 条前缀被改写了`);
  }
});

console.log('\n✓ 轮记进入上下文回归通过（' + pass + ' 组）');
