// 2026-12-19：规划段不只叫模型「多并行」，还要把**什么能并、什么必须等**
// 写清楚，并和 DSH 当前真正支持的两种通道对齐：
//   原生工具：同一条助手回复里可以发多个工具调用；
//   run_code（PTC）：只读/并行安全的调用才可用 Promise.all，写入由框架串行。
// 旧稿只有「互不依赖就并批」一句抽象话，没给可识别场景、依赖反例、CUA 例外或通道边界。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildThinkPlan, registerThinkPlan, THINK_PLAN_REVISION,
  applyBatchHintSchema, BATCH_HINT,
} from '../lib/think-plan.js';

let pass = 0; const fails = [];
const check = (name, fn) => { try { fn(); console.log('  ok  ' + name); pass++; } catch (e) { console.log('  FAIL ' + name + ' — ' + e.message); fails.push(name); } };

const t = buildThinkPlan({ withWorker: true });
const noWorker = buildThinkPlan({ withWorker: false });

check('给出能照做的原生并批方式：同一条助手回复 + 多个只读调用，且举 read/文件搜索实例', () => {
  assert.match(t, /同一条[^\n]*(助手|回复|消息)[^\n]*多个工具调用|多个工具调用[^\n]*同一条/, '没写原生通道怎么并批');
  assert.match(t, /\bread\b/, '没有真实 DSH 工具 read 的实例');
  assert.match(t, /quick_ref_read\(\{\s*scope:\s*"files"\s*\}\)/, '没有真实 DSH 文件搜索 quick_ref_read(scope:"files") 的实例');
  assert.ok(!/\bgrep\b/.test(t), '竟然还残留已隐藏的原生 grep 字样');
});

check('学 MiniMax：按「阶段」成批发、先发最高信号独立检查、别每读一个就停下来想', () => {
  assert.match(t, /这一阶段[^\n]*独立读取[^\n]*一次列齐/, '没写按阶段列齐独立检查');
  assert.match(t, /别每读一个就停下来想一下/, '没约束「每读一个就停一下」的碎步');
  assert.match(t, /先发信号最强的独立检查/, '没写先发最高信号的独立检查');
  assert.match(t, /再按结果决定要不要扩展/, '没写按结果再扩展');
});

check('PTC 写法与当前 DSH 契约一致：仅在 run_code 下用 Promise.all(tools.*)，且限定独立只读/并行安全', () => {
  assert.match(t, /run_code/, '没指明这是 run_code 通道的写法，可能叫原生通道误用');
  assert.match(t, /Promise\.all\s*\(\s*\[/, '没给合法的 Promise.all([...]) 写法');
  assert.match(t, /tools\.read\s*\(/, 'SDK 绑定名不是当前 DSH 的 tools.read(...)');
  assert.match(t, /只读|并行安全/, '没限定并发资格');
});

check('依赖反例具体：参数来自前一步结果 + 先定位再读/先读再改', () => {
  assert.match(t, /依赖[^\n]*前一步|前一步[^\n]*依赖/, '没写结果依赖');
  assert.match(t, /先[^\n]{0,12}再[^\n]{0,12}读|先定位再读|先查[^\n]*再读|先读[^\n]*再改/, '缺少读-读/读-改的时序例子');
});

check('写入、副作用及冲突不许并批，明确不能用 Promise.all 抢跑', () => {
  assert.match(t, /写(入|同一)|冲突/, '没写写入/冲突边界');
  assert.match(t, /副作用/, '没写外部副作用');
  assert.match(t, /必须等|串行|用 await/, '没写这些调用要等');
});

check('CUA 看画面再决定的操作被单列为不可预并批', () => {
  assert.match(t, /CUA|截图|操控电脑/, '没点名 CUA/截图');
  assert.match(t, /(看|观测)[^\n]*(截图|画面)[^\n]*(点|操作|下一步)|CUA[^\n]*(一次|串行|不.*并)/, '没说明自适应 UI 操作为什么要串行');
});

check('按当前工具清单与实际通道能力选写法，禁止猜参数/虚构工具', () => {
  assert.match(t, /(当前|真实)[^\n]*(工具清单|可用)|可用[^\n]*工具/, '没提醒工具可用性');
  assert.match(t, /猜参数|编造工具|虚构工具|不猜/, '没禁止猜参数/编造工具');
});

check('删去旧稿的大段劝说道理，保留可执行内容；有子代理开关只影响第 4 条', () => {
  assert.ok(!t.includes('判断力最锐利'), '旧稿的抽象劝说句仍在');
  assert.ok(!t.includes('最贵的浪费'), '旧稿重复论证仍在');
  // 2027-01-01：流程改成条件式＋按 MiniMax 写法补了「按阶段成批／别碎步」两句，
  // 从 900 提到 1100；仍有上限，防以后再往里无限堆。
  assert.ok(t.length <= 1100, '新稿太长，挤占常驻提示预算：' + t.length);
  assert.match(t, /子智能体/, '开子代理时缺第 4 条');
  assert.doesNotMatch(noWorker, /子智能体|子代理/, '关子代理后仍提子代理');
  assert.match(noWorker, /Promise\.all/, '关子代理不应连并行调度一起删掉');
});

check('注册日志带新稿修订号：重启后能凭活进程日志确认加载的是这次改写', () => {
  const logs = [];
  const ctx = { systemPrompt: { section: () => {} } };
  registerThinkPlan(ctx, { enabled: true, withWorker: true, log: (level, msg) => logs.push(level + ':' + msg) });
  assert.ok(logs.some((x) => x.includes('registered order=12000') && x.includes('rev=' + THINK_PLAN_REVISION)), '注册日志缺少修订号：' + logs.join(' | '));
});

check('工具描述里的批处理提示：只加 read / quick_ref_read，幂等，两种形状都认', () => {
  const body = {
    tools: [
      { type: 'function', function: { name: 'read', description: 'Read a file' } },
      { type: 'function', function: { name: 'quick_ref_read', description: 'Search memory' } },
      { type: 'function', function: { name: 'edit', description: 'Edit a file' } },
      { name: 'read', description: 'Anthropic shape read' },
      { type: 'function', function: { name: 'edit', description: 'no hint please' } },
    ],
  };
  assert.equal(applyBatchHintSchema(body), 3, '应只给 3 个 read/quick_ref_read 形状补提示');
  assert.ok(body.tools[0].function.description.includes(BATCH_HINT), 'OpenAI 形状 read 没补上');
  assert.ok(body.tools[1].function.description.includes(BATCH_HINT), 'quick_ref_read 没补上');
  assert.ok(!body.tools[2].function.description.includes('批处理：'), 'edit 不该被改');
  assert.ok(body.tools[3].description.includes(BATCH_HINT), 'Anthropic 形状 read 没补上');
  assert.equal(applyBatchHintSchema(body), 0, '第二次应为幂等（0）');
  assert.equal(applyBatchHintSchema(null), 0);
  assert.equal(applyBatchHintSchema({ tools: [{ type: 'function', function: { name: 'read' } }] }), 0, '无 description 应跳过不炸');
});

check('接线锁：proxy-fold 调 applyBatchHintSchema，并在补了提示后重新序列化', () => {
  const src = readFileSync(new URL('../lib/proxy-fold.js', import.meta.url), 'utf8');
  assert.match(src, /applyBatchHintSchema\(parsed\)/, 'handle 里没调 applyBatchHintSchema(parsed)');
  assert.match(src, /batchHintPatched\s*>\s*0/, '重新序列化的条件里没算 batchHintPatched');
});

console.log('\n  结果：通过 ' + pass + ' 条，失败 ' + fails.length + ' 条');
if (fails.length) { fails.forEach((f) => console.log('   ✗ ' + f)); process.exit(1); }
