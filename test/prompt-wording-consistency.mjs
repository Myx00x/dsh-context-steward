// 2027-01-01：提示词口径统一回归（用户要求把「新旧口径矛盾」全部收口）。
// 锁定 6 处已修矛盾：强制流程、只派粗活 vs 两档、workflow 残留、grep 残留、
// 读前必读 vs 可直接改、编号断档；以及 CORE 3000 字预算。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { UNIFIED_PROMPT_CORE } from '../lib/unified-prompt.js';
import { buildThinkPlan } from '../lib/think-plan.js';
import { memorySectioningLines } from '../lib/apply.js';

let pass = 0;
const fails = [];
const check = (name, fn) => {
  try { fn(); console.log('  ok  ' + name); pass += 1; }
  catch (e) { console.log('  FAIL ' + name + ' — ' + e.message); fails.push(name); }
};

const plan = buildThinkPlan({ withWorker: true });
const applySrc = readFileSync(new URL('../lib/apply.js', import.meta.url), 'utf8');

check('统一提示 CORE：派活段按新子代理两档口径写，不再有旧「只派粗活」「workflow 脚本」', () => {
  assert.ok(UNIFIED_PROMPT_CORE.includes('dsh_subagent_run'), '没提新派活工具 dsh_subagent_run');
  assert.ok(UNIFIED_PROMPT_CORE.includes('capable'), '没写 capable 档');
  assert.ok(UNIFIED_PROMPT_CORE.includes('grunt'), '没写 grunt 档');
  assert.ok(!UNIFIED_PROMPT_CORE.includes('只派粗活'), '旧「只派粗活」还在');
  assert.ok(!UNIFIED_PROMPT_CORE.includes('workflow 脚本'), '旧「workflow 脚本」说法还在');
  assert.ok(UNIFIED_PROMPT_CORE.includes('已停用'), '没说明宿主原生 subagent/workflow 已停用');
});

check('think-plan：流程改成条件式（有跳过出口/够了就停），不再有强制「所有任务都走」和 grep 残留', () => {
  assert.ok(!plan.includes('所有任务都走'), '旧强制流程还在');
  assert.ok(!plan.includes('别跳步'), '旧「别跳步」还在');
  assert.ok(plan.includes('跳过搜索直接做'), '没有跳过搜索的出口');
  assert.ok(plan.includes('够了就停'), '没有够用就停的出口');
  assert.ok(plan.includes('别每读一个就停下来想一下'), '缺少按阶段成批、别碎步的提示');
  assert.ok(!/\bgrep\b/.test(plan), 'think-plan 还残留已隐藏的原生 grep 字样');
  assert.ok(plan.includes('quick_ref_read({ scope: "files" })'), '搜索例子没改成 quick_ref_read(scope:"files")');
});

check('改前必读口径一致：CORE 与上下文卫生都允许「确定原文还在时可直接改」，且不再有 grep -l 残留', () => {
  assert.ok(UNIFIED_PROMPT_CORE.includes('先读到那一行（或确定原文还在）'), 'CORE 改前必读的口径没统一');
  assert.ok(applySrc.includes('本轮刚读过、确定 `old_string` 与磁盘一致时可直接改'), '上下文卫生第 2 条没同步');
  assert.ok(!applySrc.includes('已确定 `old_string` 与磁盘一致时也可直接改'), '旧的「也可直接改」还在');
  assert.ok(!applySrc.includes('grep -l'), '上下文卫生还残留 grep -l');
  assert.ok(applySrc.includes('quick_ref_read({ scope: "files" })` 缩小范围再读'), '上下文卫生没改指路');
});

check('编号断档修掉：铁律处标明第 6 条另发；记忆分节规范 1..10 连续，不再跳号', () => {
  assert.ok(applySrc.includes('第 6 条「不确定必须标注」在快出结果时单独提醒'), '铁律标题没标注第 6 条去向');
  const cfg = { memoryFiles: { quick: '速查记忆.md', mistakes: '专属错题本.md', commonSense: '常识记忆本.md', ironRules: '铁律记录本.md' } };
  const sec = memorySectioningLines(cfg);
  for (let i = 1; i <= 10; i += 1) {
    assert.ok(new RegExp(`(^|\\n)${i}\\. `).test(sec), `记忆分节规范缺第 ${i} 条`);
  }
  assert.ok(!/\n11\. /.test(sec), '记忆分节规范还残留第 11 条');
});

check('CORE 仍在 3000 字预算内（<3000）', () => {
  assert.ok(UNIFIED_PROMPT_CORE.length < 3000, 'CORE 超预算：' + UNIFIED_PROMPT_CORE.length);
});

console.log('\n通过 ' + pass + ' 条，失败 ' + fails.length + ' 条');
if (fails.length) process.exit(1);
