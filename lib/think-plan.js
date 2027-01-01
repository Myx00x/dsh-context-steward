/**
 * 「动手前的规划」提示段（L5 · 常驻）。
 *
 * 为什么要有这一段（用户 2026-11-27 的原话大意）：
 *   本项目此前没有**任何**一句提示要求模型"先想清楚再动手"——
 *   于是模型没有这一步，自然也就不会在规划时想到"这半截要不要派子智能体"，
 *   派活口径写得再好也轮不到登场。
 *
 * 两个设计取舍：
 *   1. **位置放最末尾**（order 12000，大于我们所有既有段 6000/10300/10400/10500）：
 *      系统提示里越靠后越贴近"马上要动手"的时刻，也最显眼。
 *   2. **「要不要派子智能体」这半点跟着子代理设置走**：
 *      子代理功能关着还劝人派活，等于指着不存在的工具让人用。
 *      传函数时现算，改设置立刻变（不吃启动快照）。
 *
 * @module dsh-context-steward/think-plan
 */

/**
 * 段位：**排在所有既有段之后**，作为系统提示最末尾、最贴近动手的那一段。
 * 参照官方中心表：TOOLS_SDK 5000 → DELIVERABLE 9000 → STRUCTURED_OUTPUT 9900
 * → HARNESS_SOURCE 10000 → WEB_SURFACE 10100 → PERSONA_SUFFIX 10200；
 * 本项目自有段在 10300~10500，所以取 12000 收尾。
 */
export const THINK_PLAN_ORDER = 12000;

/** 改写版本：启动日志用它确认活进程确实加载了新稿（不必靠猜提示词内容）。 */
export const THINK_PLAN_REVISION = '2027-01-01-conditional-flow-batching';

/** 派活工具名（2026-12-27 新子代理系统；改名时同步）。 */
const WORKER_TOOL = 'dsh_subagent_run';

/**
 * 出站工具描述里追加的「批处理」提示（2027-01-01 学 MiniMax Code）：
 * 其 run_code 描述里把调度规则和例子**随每次请求重发**（`run-code-description.ts` 注释原话：
 * "the tool description is resent with every request, while the first-message reminder fades
 * in long turns"），模型半途只发一个调用时，最近读到的工具说明里仍带着「独立调用可并行」。
 * 这里只往 read / quick_ref_read 的描述追加；提示段（think-plan）仍保留同一口径的完整版。
 */
export const BATCH_HINT = '批处理：若接下来还要读别的文件或搜别的内容，把多个互不依赖的 read / quick_ref_read 调用放在同一条助手回复里一起发；只有下一步参数依赖本次结果时才串行。';
const BATCH_HINT_MARK = '批处理：';
const BATCH_HINT_TOOLS = new Set(['read', 'quick_ref_read']);

/** 段名（boot.log 与排障时用这个认）。 */
export const THINK_PLAN_SECTION = 'hard-constraints:think-plan';

/**
 * 规划段正文。
 * @param {{ withWorker?: boolean, withMemorySearch?: boolean }} [opts]
 *   - withWorker=false 时整条去掉"派子智能体"；
 *   - withMemorySearch=false 时去掉"先搜记忆"那一步（速查前置=off ⇒ quick_ref_read 不在常驻工具里，
 *     指路会指向看不见的工具）。
 * @returns {string}
 */
export function buildThinkPlan({ withWorker = true, withMemorySearch = true } = {}) {
  const lines = [
    '【动手前先规划（不是可选项）】',
    withMemorySearch
      ? '先读用户的话＋上下文（他要什么、现在什么情况），再决定要不要先查记忆（不是每个任务都走一遍流程）：'
      : '先读用户的话＋上下文（他要什么、现在什么情况）：',
  ];
  if (withMemorySearch) {
    lines.push(
      '  · 涉旧东西、既有约定、踩过的坑 → 先搜记忆：用 `quick_ref_read` 并行搜 2~3 个不同关键词'
      + '（别只搜一次，搜不到换词；别只看上一轮刚写的），命中只是索引摘要，挑最相关的 1~2 条用 `detail` 读正文；'
      + '能从眼前代码或上下文直接确定 → 跳过搜索直接做，别为走流程硬搜；同一篇正文别反复读。',
    );
  }
  const batchExample = withMemorySearch
    ? '（例：同时 read 两个已知路径的文件、并行两个 `quick_ref_read({ scope: "files" })` 搜索）'
    : '（例：同时 read 两个已知路径的文件、同时查两处独立内容）';
  lines.push(
    (withMemorySearch ? '  · 结合读到的记忆再想：' : '  · 结合已知情况再想：')
    + '有现成做法就照做，和现状矛盾时以当前代码为准；定下具体步骤。',
    '  · 在**了解情况之后、动手之前**写下（心里过一遍不算）：'
    + '目标与边界（完成标准、哪些不做）；'
    + '步骤、分支与验证（按顺序列到能直接执行，每步怎么实施、做完怎么验证；'
    + '最可能出岔子的一两处：如果<情况>就<做法>，否则<备选>）；'
    + '调用安排见下' + (withWorker ? '、要不要派子智能体写在末条' : '') + '。',
    '  · 此刻上下文还短；别边做边想、做一步想一步。出了问题、失败或发现假设错了：回到开头重规划。',
    // 2026-12-19 用户要求学习 MiniMax 的写法：不只写"要并行"的口号，
    // 给出具体到工具名/通道的例子 + 依赖与副作用的反例。写法可照做，才比劝说更省 token。
    // DSH 适配（读 asar 的 dsh-tool-registry-ptc/README.zh.md 核对）：
    //   原生工具可由助手在同一步并列发出；PTC 的 tools.* 是程序内绑定，只读/并行安全调用才可 Promise.all，
    //   写入由框架串行。不能把 MiniMax 的英文/工具名整段抄来，也不能叫模型对写操作 Promise.all。
    // 2027-01-01：再学 MiniMax 一层——(a) 把「这一阶段要用的独立检查一次列齐同批发出、别每读一个就停下来想」
    // 写清楚（用户实测：开头会并行，任务中还是一条调用＋一小段思考）；(b) "先发信号最强的独立检查，
    // 再按结果决定要不要扩展"（MiniMax prompt-base-all.md Harness 第 7 行）；(c) 例子换成工作区搜索
    // quick_ref_read(scope:"files")（原生 grep 已隐藏）。
    '调用安排——原生通道：同一条助手回复可并行多个工具调用，把这一阶段要用的独立读取／搜索／查询一次列齐同批发出'
    + batchExample + '；'
    + '别每读一个就停下来想一下——一个阶段的独立检查连着发完，直到这一阶段结束或出现实质变化再说。'
    + "run_code 通道：只读/并行安全的才 await Promise.all([tools.read({ file_path: 'a' }), tools.read({ file_path: 'b' })]);"
    + ' 写入与有副作用的调用按顺序 await。'
    + '先发信号最强的独立检查，再按结果决定要不要扩展（够了就停）。'
    + '必须等：参数依赖前一步结果（先定位再读、先读再改）、写同一文件/冲突、外部副作用与随后验证——这些不并批、串行；'
    + '看截图或画面后再决定下一步的 CUA 操控也串行（先观测再操作）。'
    + '只调当前工具清单里真实可用的工具；不猜参数、不编造工具、不为凑并行硬拆依赖。',
  );

  // 子代理那句按设置决定出不出：关着还提，等于指着不存在的工具让人用。
  if (withWorker) {
    lines.push('  · 要不要派子智能体：能拆出的独立活按「能干活／纯苦力」两档分派（口径见 ' + WORKER_TOOL + ' 与两档派活段）。');
  }

  lines.push(
    '想清楚就执行；现状变了，回到这里重规划。',
  );

  return lines.join('\n');
}

/**
 * 把规划段注册进系统提示。
 * @param {any} ctx - 已 scoped 到 systemPrompt 的上下文
 * @param {{ log?: (level: string, msg: string) => void, enabled?: boolean|((scope: any) => boolean), withWorker?: boolean|(() => boolean), withMemorySearch?: boolean|((scope: any) => boolean) }} opts
 * @returns {boolean} 注册了没有
 */
export function registerThinkPlan(ctx, { log, enabled = true, withWorker = true, withMemorySearch = true } = {}) {
  // enabled 传布尔 false ＝ 整体关掉（不注册）；传函数 ＝ **按会话**逐次判（在 text 里现算）。
  if (enabled === false) return false;
  if (typeof ctx?.systemPrompt?.section !== 'function') return false;

  ctx.systemPrompt.section({
    name: THINK_PLAN_SECTION,
    order: THINK_PLAN_ORDER,
    text: (scope) => {
      // 整段 fail-open：提示段抛异常会连累整次请求装配，宁可退回不含子代理的版本。
      try {
        // 会话级开关：这个会话把它关了 → 该会话不注入（别的会话照常）。
        if (typeof enabled === 'function' && enabled(scope) === false) return '';
        const w = typeof withWorker === 'function' ? withWorker() === true : withWorker !== false;
        const m = typeof withMemorySearch === 'function' ? withMemorySearch(scope) !== false : withMemorySearch !== false;
        return buildThinkPlan({ withWorker: w, withMemorySearch: m });
      } catch {
        try {
          return buildThinkPlan({ withWorker: false });
        } catch {
          return '';
        }
      }
    },
  });

  log?.('info', '[think-plan] registered order=' + THINK_PLAN_ORDER + ' rev=' + THINK_PLAN_REVISION);
  return true;
}

/**
 * 给出站请求体 `tools` 里的 read / quick_ref_read 描述追加 BATCH_HINT（幂等）。
 * 两种形状都认：OpenAI 兼容（`{type:'function', function:{name, description}}`）
 * 与 Anthropic 风（`{name, description}`）。
 *
 * @param {object} body - 即将发往上游的请求体（原地改）
 * @returns {number} 这一趟追加了描述的工具数（0 = 没有这两种工具或已经带提示）
 */
export function applyBatchHintSchema(body) {
  if (body === null || typeof body !== 'object') return 0;
  const tools = Array.isArray(body.tools) ? body.tools : null;
  if (tools === null) return 0;
  let patched = 0;
  for (const t of tools) {
    if (t === null || typeof t !== 'object') continue;
    const isFunctionShape = t.function !== null && typeof t.function === 'object';
    const holder = isFunctionShape ? t.function : t;
    const name = String(holder?.name ?? t?.name ?? '');
    if (!BATCH_HINT_TOOLS.has(name)) continue;
    if (typeof holder.description !== 'string') continue;
    if (holder.description.includes(BATCH_HINT_MARK)) continue;
    holder.description = `${holder.description} ${BATCH_HINT}`;
    patched += 1;
  }
  return patched;
}
