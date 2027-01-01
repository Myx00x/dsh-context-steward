// 2027-01-01（用户要求）：规划段里加「固定基础流程」——
// 想用户的话 → 并行安排调用 → quick_ref_read 搜记忆（多关键词）→ detail 读最关键的 1~2 条 →
// 结合记忆再想 → 定步骤 → 动手。依据 Anthropic《The components of agent memory》：
// 被提示「先读记忆再回答」的旧模型成绩几乎翻倍。
// 约束：
//   1) 流程顺序必须对（搜记忆在规划步骤之前、detail 在搜之后）；
//   2) 必须要求「多个关键词、别只搜一次、挑最相关 1~2 条 detail」，不是泛泛说"查记忆"；
//   3) 速查前置=off 时（quick_ref_read 不在常驻工具里）不许再提这个工具名；
//   4) apply 两处 builder 都要把 quickRef 档位传进去（统一段 + 独立段）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildThinkPlan, registerThinkPlan } from '../lib/think-plan.js';

let pass = 0; const fails = [];
const check = (name, fn) => { try { fn(); console.log('  ok  ' + name); pass++; } catch (e) { console.log('  FAIL ' + name + ' — ' + e.message); fails.push(name); } };

const t = buildThinkPlan({ withWorker: true });
const noSearch = buildThinkPlan({ withWorker: true, withMemorySearch: false });

check('流程顺序：读题 → 先搜记忆（quick_ref_read）→ detail 读正文 → 结合记忆再想 → 再写规划', () => {
  const iRead = t.indexOf('读用户的话');
  const iSearch = t.indexOf('先搜记忆');
  const iDetail = t.indexOf('`detail`');
  const iThink = t.indexOf('结合读到的记忆再想');
  const iPlan = t.indexOf('了解情况之后、动手之前');
  assert.ok(iRead >= 0 && iSearch > iRead, '没按「读题→搜记忆」的顺序写');
  assert.ok(iDetail > iSearch, 'detail 读正文应排在搜记忆之后');
  assert.ok(iThink > iDetail, '「结合记忆再想」应排在读正文之后');
  assert.ok(iPlan > iThink, '规划（写下步骤）应排在「结合记忆再想」之后');
});

check('搜记忆 must be 可执行：点名 quick_ref_read＋多关键词并行＋别只搜一次＋别只看上一轮', () => {
  assert.match(t, /quick_ref_read/, '没有点名搜索工具');
  assert.match(t, /并行[^\n]*2~3[^\n]*关键词|2~3[^\n]*关键词/, '没要求多关键词并行');
  assert.match(t, /别只搜一次/, '没禁止只搜一次');
  assert.match(t, /别只看上一轮/, '没点出只会读上一轮的问题');
});

check('读正文 must be 限量：挑最相关的 1~2 条 detail（防命中一大堆全读）', () => {
  assert.match(t, /最相关[^\n]*1~2\s*条[^\n]*detail|1~2\s*条[^\n]*detail/, '没要求只挑 1~2 条读正文');
});

check('不再强制所有任务走流程：有「跳过搜索」的出口，且搜到「够了就停」', () => {
  assert.ok(!t.includes('所有任务都走'), '旧的强制流程句还在');
  assert.ok(!t.includes('别跳步'), '旧的「别跳步」还在');
  assert.match(t, /跳过搜索/, '没有「能确定就直接跳过搜索」的出口');
  assert.match(t, /够了就停/, '没有「够用就停」的出口');
});

check('withMemorySearch=false → 整段不提 quick_ref_read / 搜记忆，但规划本体还在', () => {
  assert.ok(!noSearch.includes('quick_ref_read'), '速查关闭时仍在提 quick_ref_read');
  assert.ok(!noSearch.includes('先搜记忆'), '速查关闭时仍在说先搜记忆');
  assert.match(noSearch, /动手之前/, '去掉记忆流程后规划本体不该消失');
  assert.match(noSearch, /调用安排/, '去掉记忆流程后调用安排不该消失');
});

check('registerThinkPlan 支持 withMemorySearch 传函数（按会话现算）', () => {
  const sections = [];
  const ctx = { systemPrompt: { section: (s) => sections.push(s) } };
  registerThinkPlan(ctx, { enabled: true, withWorker: true, withMemorySearch: (scope) => scope?.quickRefOff !== true });
  assert.equal(sections.length, 1);
  const on = sections[0].text({});
  const off = sections[0].text({ quickRefOff: true });
  assert.ok(on.includes('quick_ref_read'), '开着的会话应含 quick_ref_read');
  assert.ok(!off.includes('quick_ref_read'), '速查关闭的会话不该含 quick_ref_read');
});

check('apply 接线：统一段 buildThinkPlan 与独立段 registerThinkPlan 都传了 withMemorySearch', () => {
  const src = readFileSync(new URL('../lib/apply.js', import.meta.url), 'utf8');
  assert.match(src, /buildThinkPlan\(\{\s*withWorker:[^\n]*withMemorySearch:\s*memSearchOn\s*\}\)/, '统一段没把 memSearchOn 传给 buildThinkPlan');
  assert.match(src, /withMemorySearch:\s*\(scope\)\s*=>/, 'registerThinkPlan 没传 withMemorySearch 函数');
  assert.match(src, /runtime\.quickRefLevelOf\?\.\(agentScope\)\s*!==\s*'off'/, '统一段没按 quickRef 档位算 memSearchOn');
});

console.log('\n  结果：通过 ' + pass + ' 条，失败 ' + fails.length + ' 条');
if (fails.length) { fails.forEach((f) => console.log('   ✗ ' + f)); process.exit(1); }
