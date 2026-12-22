import { measureComposition } from '../lib/proxy-fold.js';

// 2026-12-23 口径更新（用户反馈"轮记太少了/用户太多了"后定案）：
// ① 轮记只统计**真正进入上下文的 `【轮记】` 行**；round_note_write / memory /
//    quick_ref_read 的入参属于工具调用，归 toolArgs，不能冒充"轮记占用"。
// ② 分项互斥且和等于总量。
// ③ role=user 必须拆成真人 / 压缩摘要 / 宿主上下文 / 插件提醒四类。

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n    ' + e.message); }
}

const NOTE_TEXT = '【轮记】' + '轮'.repeat(4000);

function body(sub) {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '用户' },
    {
      role: 'assistant',
      content: '写一笔',
      tool_calls: [{
        id: 'c1', type: 'function',
        function: { name: 'round_note_write', arguments: JSON.stringify({ user: 'u', done: 'd', project: NOTE_TEXT }) },
      }],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ...(sub ? [{
      role: 'assistant',
      content: '跑命令',
      tool_calls: [{
        id: 'c2', type: 'function',
        function: { name: 'pwsh', arguments: JSON.stringify({ command: 'x'.repeat(2000) }) },
      }],
    }, { role: 'tool', tool_call_id: 'c2', content: 'done' }] : []),
  ];
  return { messages };
}

check('round_note_write 入参归 toolArgs，不再冒充上下文里的轮记', () => {
  const c = measureComposition(body(false));
  if (c.bytes.note !== 0) throw new Error('note=' + c.bytes.note + '，工具入参不应算轮记');
  if (!(c.bytes.toolArgs > 3000)) throw new Error('toolArgs=' + c.bytes.toolArgs + '，round_note_write 入参没归位');
});

check('普通工具入参仍归 toolArgs', () => {
  const c = measureComposition(body(true));
  if (!(c.bytes.toolArgs > 5000)) throw new Error('toolArgs=' + c.bytes.toolArgs + '，普通入参没归位');
});

check('真正写进正文的【轮记】行才计入 note，并与正文互斥', () => {
  const c = measureComposition({
    messages: [
      { role: 'user', content: '普通用户话' },
      { role: 'assistant', content: '正文内容\n【轮记】第 1 轮结论\n【轮记】第 2 轮结论' },
    ],
  });
  if (!(c.bytes.note > 0)) throw new Error('note 没量到正文里的【轮记】行');
  if (c.bytes.assistant <= 0) throw new Error('assistant 正文被 note 吃光了');
  const sum = Object.values(c.bytes).reduce((a, b) => a + b, 0);
  if (sum !== c.textBytes) throw new Error(`分项和 ${sum} ≠ 正文总量 ${c.textBytes}`);
});

check('reminder 块里的【轮记】行也能被单独量出来', () => {
  const c = measureComposition({
    messages: [{
      role: 'user',
      content: '<<<DHC:BEGIN v1 kind=round-notes>>>\n【历史轮记（系统注入）】\n【轮记】第 3 轮结论\n<<<DHC:END v1>>>',
    }],
  });
  if (!(c.bytes.note > 0)) throw new Error('note 没量到轮记块');
  if (!(c.bytes.reminder > 0)) throw new Error('信封头没归 reminder');
});

check('十项分项互斥且和等于总量', () => {
  const c = measureComposition(body(true));
  const sum = Object.values(c.bytes).reduce((a, b) => a + b, 0);
  if (sum !== c.textBytes) throw new Error(`分项和 ${sum} ≠ 正文总量 ${c.textBytes}`);
});

console.log('');
console.log('结果：通过 ' + pass + ' 条，失败 ' + fail + ' 条');
process.exit(fail === 0 ? 0 : 1);
