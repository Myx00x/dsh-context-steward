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
export const THINK_PLAN_REVISION = '2026-12-19-scheduling';

/** 派活工具名（改名时同步；全仓目前都是字面量，没有集中常量）。 */
const WORKER_TOOL = 'dsh_worker_run';

/** 段名（boot.log 与排障时用这个认）。 */
export const THINK_PLAN_SECTION = 'hard-constraints:think-plan';

/**
 * 规划段正文。
 * @param {{ withWorker?: boolean }} [opts] - withWorker=false 时整条去掉"派子智能体"
 * @returns {string}
 */
export function buildThinkPlan({ withWorker = true } = {}) {
  const lines = [
    '【动手前先规划（不是可选项）】',
    '在**了解情况之后、动手之前**，先写下要做什么、按什么顺序、怎么验证，再开始做。',
    '此刻上下文还短、试错还少；先想清路径，比边做边想、做一步想一步省往返。',
    '中途出了问题、失败或发现假设错了：重新了解现状，回到这里重规划，别沿旧计划硬走。',
    '要写下（心里过一遍不算）：',
    '  1. 目标与边界：完成标准是什么、哪些不做。',
    '  2. 步骤、分支与验证：按顺序列到能直接执行，写清每步怎么实施、做完怎么验证；最可能出岔子的一两处先想好：如果<情况>就<做法>；否则<备选>。',
    // 2026-12-19 用户要求学习 MiniMax 的写法：不只写"要并行"的口号，
    // 给出具体到工具名/通道的例子 + 依赖与副作用的反例。写法可照做，才比劝说更省 token。
    // DSH 适配（读 asar 的 dsh-tool-registry-ptc/README.zh.md 核对）：
    //   原生工具可由助手在同一步并列发出；PTC 的 tools.* 是程序内绑定，只读/并行安全调用才可 Promise.all，
    //   写入由框架串行。不能把 MiniMax 的英文/工具名整段抄来，也不能叫模型对写操作 Promise.all。
    '  3. 把工具调用一起规划掉（减少往返）：',
    '     - 原生通道：同一条助手回复里可以并行发出多个工具调用。互不依赖的读取、搜索、查询（如已知路径的两个 read、两个独立 grep）同一步一起发。',
    "     - run_code 通道：独立只读或框架声明并行安全的调用才并发，如 await Promise.all([tools.read({ file_path: 'a' }), tools.read({ file_path: 'b' })])。",
    '     - 必须等：参数依赖前一步结果（先定位再读、先读再改）、修改同一文件或会冲突的写入、依赖上一步成功的外部副作用与随后验证；这些不并批，原生分步发、PTC 用 await。看截图或画面后再决定下一步的 CUA 操控也串行，先观测再操作。',
    '     - 只调用当前工具清单里真实可用的工具；并行范围按当前通道实际能力。不猜参数、不编造工具，也不为凑并行硬拆有依赖的步骤。',
  ];

  // 子代理那半句按设置决定出不出：关着还提，等于指着不存在的工具让人用。
  // 编号必须是 4：2026-12-19 把原来的步骤 1～3 压进"目标/步骤/调度"三条，派活顺延为 4。
  if (withWorker) {
    lines.push('  4. 要不要派子智能体：能拆出来、且不依赖本轮记忆与判断的粗活，优先派出去并行（判定口径见 ' + WORKER_TOOL + ' 的描述）。');
  }

  lines.push(
    '想清楚就执行；现状变了，回到这里重规划。',
  );

  return lines.join('\n');
}

/**
 * 把规划段注册进系统提示。
 * @param {any} ctx - 已 scoped 到 systemPrompt 的上下文
 * @param {{ log?: (level: string, msg: string) => void, enabled?: boolean|((scope: any) => boolean), withWorker?: boolean|(() => boolean) }} opts
 * @returns {boolean} 注册了没有
 */
export function registerThinkPlan(ctx, { log, enabled = true, withWorker = true } = {}) {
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
        return buildThinkPlan({ withWorker: w });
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
