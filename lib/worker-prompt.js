/**
 * 派活链路的**提示词层**（L5）：静态口径 + 汇报待办。
 *
 * 为什么单独一层：
 *   - 静态口径（怎么派、派什么、别派什么）不该塞在工具描述里——工具描述给的是"参数说明"，
 *     而"什么时候该派"是**行为规范**，属于提示段；两者混在一起，改了措辞要重新发版才生效。
 *   - 汇报待办是**动态**的：worker 交完结论，要在父会话下一次装配提示时露一行，
 *     露完就清（不搬正文、不污染历史、不破前缀缓存）。
 *
 * 两个段位：
 *   - `WORKER_GUIDE_ORDER` 6450：静态口径（可关）
 *   - `WORKER_NOTICE_ORDER` 6400：动态待办（有才出现）
 * 排 6000（主段）之后、9300（末尾区）之前，用户看提示时"中间段"，不抢主段的位。
 *
 * @module dsh-context-steward/worker-prompt
 */

/** 动态待办段位。 */
export const WORKER_NOTICE_ORDER = 6400;
/** 静态口径段位。 */
export const WORKER_GUIDE_ORDER = 6450;

/** 每个父会话的待投递指针（只在内存里，重启即空——待办本来就没必要跨重启）。 */
const queues = new Map();
/** 上限：一个会话最多攒这么多行，防止 worker 交量的极端情况把提示撑爆。 */
const MAX_LINES = 10;

/**
 * 从装配 scope 里取"这是哪个会话"。
 * 口径与仓库其它地方一致：`agent.session.id ?? agent.id`（见 apply.js 的 stateOf）。
 * @param {any} scope - 提示段装配时收到的上下文（带 agent）
 * @returns {string|null}
 */
export function parentKeyOf(scope) {
  const agent = scope?.agent ?? scope;
  const key = agent?.session?.id ?? agent?.id;
  return typeof key === 'string' && key !== '' ? key : null;
}

/**
 * 排一行指针给父会话。
 * @param {string|null} parentKey
 * @param {string} line
 * @returns {boolean} 排上了没有（拿不到父会话 id 就是没排上，调用方据此决定要不要在摘要里提一句）
 */
export function pushWorkerNotice(parentKey, line) {
  if (typeof parentKey !== 'string' || parentKey === '') return false;
  const text = String(line ?? '').trim();
  if (text === '') return false;
  const list = queues.get(parentKey) ?? [];
  list.push(text);
  // 只留最近 MAX_LINES 行：更老的指针已经在"更早的提示"里给过了，重复给没有收益。
  while (list.length > MAX_LINES) list.shift();
  queues.set(parentKey, list);
  return true;
}

/**
 * 取走并清空（取走即清：同一条提醒不会在两轮提示里重复出现）。
 * @param {string|null} parentKey
 * @returns {string[]}
 */
export function drainWorkerNotices(parentKey) {
  if (typeof parentKey !== 'string' || parentKey === '') return [];
  const list = queues.get(parentKey) ?? [];
  queues.delete(parentKey);
  return list;
}

/** 仅供测试/诊断：清空全部队列。 */
export function resetWorkerNotices() {
  queues.clear();
}

/** 仅供测试/诊断：看某个会话攒了几行（不取走）。 */
export function pendingWorkerNotices(parentKey) {
  return [...(queues.get(parentKey) ?? [])];
}

/**
 * 静态口径正文。写死在这里而不是散在工具描述里，改一句话不用动工具 schema。
 * @param {{ model?: string, effort?: string }} routeHint
 * @returns {string}
 */
export function buildWorkerGuide(routeHint = {}) {
  // 允许传函数：设置页改了模型，下一轮提示就要跟着变（传对象等于启动快照，会一直是旧值）。
  const hint = typeof routeHint === 'function' ? routeHint() ?? {} : routeHint ?? {};
  const target = [hint.llmProvider, hint.model].filter(Boolean).join('/');
  const effort = typeof hint.reasoningEffort === 'string' && hint.reasoningEffort !== '' ? hint.reasoningEffort : '';
  const routeLine = target === ''
    ? '- 工具：dsh_worker_run（当前未指定模型，按宿主默认跑；可在设置页固定）'
    : '- 工具：dsh_worker_run（当前默认 `' + target + (effort === '' ? '' : ' · ' + effort) + '`；可在设置页改）';

  // 2026-11-27 用户要求（第二轮）：不能只是"分类说明"，要能在**规划那一刻**当规程照着走。
  // 所以按"时机 → 判定 → 切刀 → 任务书 → 用法 → 红线"六段排列，判定项一律写成可答是/否的问句；
  // 每一段都对应一个真实失败教训（时机太晚＝白等、任务书写不全＝重派、误信结论＝返工）。
  return [
    '【派活（子智能体）· 规划期判定表】',
    routeLine,
    '',
    '▍何时过这张表：**弄清现状、准备规划接下来怎么做、制定方案之前**先过一遍；',
    '  并在制定方案时就把「哪一部分派给子智能体、哪一部分不派（不符合要求就不派）」一并定下来。',
    '  举例（**只是举例，不只限于此**）：读完速查、详解之后弄清现状时；读完素材、看完日志、摸完代码之后同样要过。',
    '  太早（还没弄清现状）任务写不清；太晚（自己已卡住）等于白等一轮。',
    '',
    '▍第 1 步 · 该不该派（四条全满足才派，缺一条自己干）',
    '  1. 做错了会不会直接影响成果？　不直接 → 可派',
    '  2. 量大／重复／耗时吗？　是 → 可派',
    '  3. 需要本会话的记忆、或本项目经验吗？　不需要 → 可派',
    '  4. 只需"找出位置、列出清单"，不需判断取舍？　是 → 可派',
    '  ⇒ 重要、量小、要经验、要判断的活，**必须自己干，不可以派**。',
    '',
    // 2026-11-27 用户第三条口径：纯机械的跑腿活是上面的**例外**。
    // 他的原话大意：下载这类事，"自己卡在那里等半天"比"派出去、期间干别的"更亏。
    // 但三个前提一个都不能少：交代到能照做、派完不干等、回来自己验证。
    '▍第 1 步之例外 · 纯机械的执行活（2026-11-27 加，**即使它做错会直接影响成果也可派**）',
    '  典型：下载、解压、转格式、批量改名、按给定命令跑一遍、机械填表。',
    '  同时满足三条才派：',
    '  ① **机械**：步骤确定，不需要判断取舍（要判断的哪怕很短，也回第 1 步）；',
    '  ② **交代到能照做**：参数原样给全——链接／命令／保存路径／期望的文件名与大小；',
    '     让它自己补参数＝它多半补错，你还得重派一次，比自己做更慢；',
    '  ③ **有别的活能同时干**：派出去这段你推进别的事。',
    '  ⇒ 做法：派它跑 → 你同时干别的 → **回来自己验证**（文件在不在、大小／校验对不对、是不是那个东西）。',
    '    它说"完成了"只算**申报**，不构成证据。',
    '  ⇒ 反例：手里没有别的活、就只剩这一个下载任务 ⇒ **自己来**——',
    '    派出去＋等回来＋验证三步，比自己做一遍更慢。',
    '',
    '▍第 2 步 · 切一刀：把这件活分成「找位置」和「定方案」两半。',
    '  切得出前一半就先派；切不出，自己干。',
    '',
    '▍第 3 步 · 任务书五项（缺一项别派——它看不到本会话任何历史，问不回来，你只能重派）',
    '  ① 路径：具体到文件／目录',
    '  ② 干什么：一句话，动词开头',
    '  ③ 判定标准：什么样算找到、算合格',
    '  ④ 输出格式：清单？`路径:行号`？不要散文',
    '  ⑤ 边界：不许改文件、不许下结论、找不到就说找不到',
    '',
    '▍第 4 步 · 结果怎么用',
    '  - 结论进**汇报库**，取用调 dsh_report_list；正文不会自动回到这里。',
    '  - 它只指方向，**不一定准确**：选择类任务＝让它先把范围缩小，真假与取舍由你亲自复核；',
    '    排查类它说"没问题"只代表**降低优先级**，不等于真没问题。',
    '',
    '▍红线',
    '  - 系统提示写着子智能体深度 0／禁止派活 ⇒ 本口径作废，别硬派（启动即死，白等一场）。',
    '  - 一次最多 3 个并发，超了抛 ACTIVATION_LIMIT_REACHED，要自己分批。',
  ].join('\n');
}

/**
 * L5：注册两个提示段。
 *
 * `consumeNotices !== false` = 由**外部的 complete 段**负责 drain。
 * 2026-12-04 真机教训：宿主 `assemble()` 是先把段表里**每一个** text 函数求值一遍、
 * 再只保留 `complete: true` 那一条（`sectionDefinitions.map(...)` 早于 complete 过滤）。
 * 所以 complete 打开时，这两个独立段的 text() **照样会跑**，只是结果被丢弃 ——
 * 而 drainWorkerNotices 是**消费式**的（读完即清空），谁先跑谁拿到、另一个拿到空。
 * 于是待办提醒会随机消失，且日志上看不出来（一次注入成功、一次"0 行"，都像正常）。
 * 干脆让它只留一个消费者：complete 开着 ⇒ 这里返回空，由 composeUnifiedPrompt 取。
 *
 * @param {any} ctx - 已 scoped 到 systemPrompt 的上下文
 * @param {{ log?: (level: string, msg: string) => void, guide?: boolean, routeHint?: object, consumeNotices?: boolean }} opts
 */
export function registerWorkerPrompt(ctx, { log, guide = true, routeHint = {}, consumeNotices = true, guideText } = {}) {
  ctx.systemPrompt.section({
    name: 'hard-constraints:worker-notices',
    order: WORKER_NOTICE_ORDER,
    text: (scope) => {
      // 整段 fail-open：取 scope 属性就有可能抛（宿主的装配上下文不是普通对象），
      // 提示段抛异常会连累整次请求装配——宁可这一条不出现。
      try {
        // 有更早的消费者（unified 的 complete 段）时，绝不在这里 drain —— 见函数头注释。
        if (consumeNotices === false) return '';
        const key = parentKeyOf(scope);
        if (key === null) return '';
        const lines = drainWorkerNotices(key);
        if (lines.length === 0) return '';
        // 只在**真的注入了**的时候记一行：这样 boot.log 里出现即证明"提醒确实进了提示"，
        // 而不是只证明"排进队列了"（后者证明不了消费端没问题）。
        log?.('info', `[worker-notice] 注入 ${lines.length} 行给 ${key.slice(0, 8)}`);
        return ['【子智能体汇报待办】', ...lines].join('\n');
      } catch {
        return '';
      }
    },
  });

  // `guide` 允许是布尔，也允许是 `(sessionId) => 布尔`：
  // 2026-11-28 设置按会话后，不能再用注册时那一个值定死整段的开关。
  if (guide !== false) {
    ctx.systemPrompt.section({
      name: 'hard-constraints:worker-guide',
      order: WORKER_GUIDE_ORDER,
      text: (scope) => {
        try {
          const sid = parentKeyOf(scope) ?? '';
          const on = typeof guide === 'function' ? guide(sid) === true : guide === true;
          if (!on) return '';
          const hint = typeof routeHint === 'function' ? routeHint(sid) : routeHint;
          // 2026-12-27：新子代理系统可以注入自己的两档派活口径（apply 传 guideText），
          // 旧默认 buildWorkerGuide 保留给旧测试/兼容调用。
          return typeof guideText === 'function' ? guideText(hint) : buildWorkerGuide(hint);
        } catch {
          return '';
        }
      },
    });
  }
}
