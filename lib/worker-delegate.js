/**
 * 多模型协同（子智能体）—— P1 骨架
 *
 * 设计见 `记忆/功能详解/07-架构与增强/30-多模型协同-架构设计.md`。
 * 本文件只做**最小可验证切片**：能起一个 worker、能把模型指过去、能拿到它的名字。
 * 真正的"派活 / 收结果 / 超限退回"在 P2，别在这里堆。
 *
 * 分层（严格单向，谁都不许反向依赖）：
 *   L3 策略 `resolveWorkerRoute()` —— 纯函数，决定 provider/model/effort/maxDepth，可单测
 *   L2 执行 `startWorker()`       —— 只跟 `subagents` 服务打交道
 *   L4 接口 `registerWorkerProbeTool()` —— 只做参数校验与结果渲染
 *
 * 为什么不直接用 DSH 自带的 subagent 工具（2026-11-26 实测）：
 *   自带工具不传 maxDepth ⇒ 走全局配置；用户把自带子智能体关掉后全局 maxDepth=0
 *   ⇒ 报 "Delegation depth ... maximum 0" 直接拒绝。
 *   而 `resolveMaxDepth(1)` 传数字**原样返回、不夹全局**（已读源码 + 探针双证），
 *   所以我们显式传 1 就能起 worker。这是本功能成立的地基。
 *
 * ⚠️ 工具必须用 `defineTool()` 包一层（2026-11-26 真机踩到）：
 *   裸对象直接 `registerToolSafe(ctx, {...})` 会**绕过归一化**，`required: true` / `type:'json'`
 *   原样送进 `assertObjectJsonSchema` ⇒ 抛 `JsonSchemaError`，整个工具注册失败。
 *   `defineTool` 会把它们改成标准 JSON Schema（`required: ['x']`、`type:'json'` → `{}`）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { registerToolSafe } from './our-tool.js';

/**
 * 默认路由（profile 配置可覆盖）。
 *
 * ⚠️ **两个 "provider" 不是一回事**（2026-11-26 真机踩到，写错一次就白跑一轮）：
 * - `backend`  = **子代理后端**：`spawn`（零父上下文，干活用这个）／`fork`（继承父对话）
 * - `llmProvider` = **模型供应商**：`ocg` / `deepseek` / `anthropic` …
 * 我第一次把后端写成 `ocg`，工具直接报"没有名为 ocg 的 provider"。
 */
const DEFAULT_ROUTE = Object.freeze({
  backend: 'spawn',
  // 空字符串 = 继承父会话的路由。真实供应商 id 由宿主目录查，不在这里猜（F15）。
  llmProvider: '',
  model: '',
  reasoningEffort: undefined,
});

/**
 * L3 策略：算出这次派活该用哪条路由。**纯函数**（不碰 ctx、不读环境），便于单测。
 *
 * ⚠️ 2026-11-26 实证（F10）：`resolveChildAgentOptions` 里一旦 `routeChanged` 而
 * `reasoningEffort` 是 undefined，就会把继承来的挡位 **delete** 掉。
 * 我们本来就是"换模型"，所以 routeChanged 恒为真 ⇒ **必须显式带挡位**，
 * 否则子代理按供应商默认跑，轻则答得差，重则 400。
 *
 * @param {object} input
 * @param {object} input.config  插件配置（worker* 系列键）
 * @param {object} [input.args]  本次调用的显式覆盖（后端 / 模型 / 挡位）
 * @param {Array<{provider:string,id:string,efforts?:string[]}>} [input.catalog]
 *        宿主的模型目录（由调用方注入，**本函数不自己读磁盘**）。有它就能自动补挡位。
 * @returns {{backend: string, llmProvider: string, model: string, reasoningEffort: string|undefined, maxDepth: number, note: string}}
 */
export function resolveWorkerRoute({ config, args = {}, catalog }) {
  const backend = nonEmpty(args.backend) ?? nonEmpty(config?.workerBackend) ?? DEFAULT_ROUTE.backend;
  // ⚠️ 2026-11-26 真机教训：**不要猜供应商 id**。我拿 'ocg'（自己的简称）当供应商发下去，
  // 子代理起来就秒死、还没有任何可读原因（真实 id 是 'opencode-go'）。
  // 所以默认''＝**继承父会话的路由**（不传 agentOptions），只有明确选了才覆盖。
  let llmProvider = nonEmpty(args.llmProvider) ?? nonEmpty(config?.workerLlmProvider) ?? '';
  const model = nonEmpty(args.model) ?? nonEmpty(config?.workerModel) ?? '';
  // 只给了模型名、没给供应商 ⇒ 从宿主目录里**查**它的供应商（不猜）。
  if (llmProvider === '' && model !== '') {
    llmProvider = providerOfModel(catalog, model) ?? '';
  }
  // 挡位：显式 > 配置里的档位表 > 宿主模型目录里的第一个可用档
  let explicit = nonEmpty(args.reasoningEffort) ?? nonEmpty(config?.workerReasoningEffort);
  const fallback = model === '' ? undefined : (firstEffortOf(config?.workerEfforts, llmProvider, model)
    ?? firstEffortInCatalog(catalog, llmProvider, model));
  // ⚠️ 2026-11-27 真机（F15）：**显式挡位也要校验**。
  // 设置里存的是上一款模型的挡位（如 deepseek 的 'low'），换成 hy4-flash-free
  // （只有 off/high）后这个 low 就不合法，子代理起来即静默秒死：零报错、零汇报，
  // 看着像"免费线路坏了"，实际是我们发了个上游不认的挡位。
  // 目录能查到该模型的合法挡位就纠正并说明；查不到（无目录）则不动，不瞎猜。
  let effortNote = '';
  const allowed = allowedEfforts(catalog, llmProvider, model);
  if (explicit !== undefined && allowed.length > 0 && !allowed.includes(explicit)) {
    const corrected = pickEffort(allowed);
    if (corrected !== undefined) {
      effortNote = `挡位「${explicit}」模型 ${llmProvider}/${model} 不支持（可选 ${allowed.join('/')}），已改用「${corrected}」。`;
      explicit = corrected;
    }
  }
  const reasoningEffort = explicit ?? fallback;

  // 深度固定 1：worker 是叶子，不许它再往下派（省钱也防递归）
  const maxDepth = 1;

  if (model === '') {
    // 没选模型 = 沿用本会话的模型。这是**安全默认**：一定存在、一定可用，不会像猜 id 那样静默失败。
    // 所以这里不拦启动，只是如实告诉调用方"这次没省钱"。
    return {
      backend, llmProvider, model, reasoningEffort, maxDepth, inherit: true,
      note: '没配置 worker 模型：本次 worker 沿用本会话的模型（不省钱）。到设置页给它选个便宜模型即可。',
    };
  }
  if (llmProvider === '') {
    // 模型名给了、但目录里查不到它的供应商 ⇒ 不能瞎猜，直接说清楚。
    return {
      backend, llmProvider, model, reasoningEffort, maxDepth, unusable: true,
      note: `模型「${model}」在宿主目录里找不到对应供应商，请同时指定 llmProvider。${describeCatalog(catalog)}`,
    };
  }
  // 交付要求：让 worker 用我们自己的闸交结论（P2）。
  const reportEnabled = config?.registerWorkerReportTools !== false;
  const reportCap = Number.isFinite(config?.workerReportCap) && config.workerReportCap > 0
    ? Math.floor(config.workerReportCap)
    : 1500;

  if (reasoningEffort === undefined) {
    return {
      backend, llmProvider, model, reasoningEffort, maxDepth, reportEnabled, reportCap,
      note: effortNote === '' ? `模型 ${llmProvider}/${model} 没有可选挡位：将按供应商默认挡位运行。` : effortNote,
    };
  }
  return { backend, llmProvider, model, reasoningEffort, maxDepth, reportEnabled, reportCap, note: effortNote };
}

/** 派活时随任务一起塞给 worker 的交付要求（它看不到父会话，必须明说）。 */
export function buildReportInstruction({ reportCap, reportEnabled }) {
  if (reportEnabled === false) return '';
  const cap = Number.isFinite(reportCap) && reportCap > 0 ? Math.floor(reportCap) : 1500;
  return `\n\n【交付要求】干完后必须调用工具 dsh_report_result 汇报结论：正文不超过 ${cap} 字，`
    + '先给结论再给要点，不要写推理过程与客套话。超长会被退回，让你压缩后重报。';
}
/** 只给模型名时，从宿主目录里查出它的供应商 id（同一个模型可能挂在多家，取第一家）。 */
function providerOfModel(catalog, model) {
  if (!Array.isArray(catalog)) return undefined;
  const hit = catalog.find((m) => m?.id === model && typeof m?.provider === 'string' && m.provider !== '');
  return hit?.provider;
}

/** 从宿主模型目录里找该模型的挡位（目录项形如 {provider,id,efforts:['low','high']} 或 efforts:{off:'none',high:'high'}）。 */
function firstEffortInCatalog(catalog, llmProvider, model) {
  if (!Array.isArray(catalog) || model === '') return undefined;
  const hit = catalog.find((m) => m?.id === model && (m?.provider ?? '') === llmProvider);
  return pickEffort(hit?.efforts);
}

/**
 * 选出**能省则省**又**一定合法**的那个挡位。
 *
 * ⚠️ 2026-11-26 真机：OCG 的挡位在配置里是**映射**而不是数组，形如
 * `hy4-flash-free: {"off":"none","high":"high"}` —— 键是界面名、值是发给上游的真值。
 * 早期只认数组 ⇒ 自动挡位永远取不到 ⇒ `agentOptions` 不带 effort ⇒ 上游 400
 * （F10：换模型必须显式带挡位）。
 *
 * ⚠️ 2026-11-27 改：**off/none 只作最后手段**，优先"有推理的最省档"。
 * 以前数组取第一个，而目录里 off 常排第一（hy4 就是 off/high），结果子代理零推理、
 * 答歪了主会话得返工 —— 省下的推理量还不够补返工的。
 * 现在的顺序：minimal → low → 其他非 off → off/none。
 */
function pickEffort(efforts) {
  if (Array.isArray(efforts)) {
    const usable = efforts.filter((v) => typeof v === 'string' && v !== '');
    return usable.find((v) => v !== 'off' && v !== 'none') ?? usable[0];
  }
  if (efforts === null || typeof efforts !== 'object') return undefined;
  for (const key of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const hit = efforts[key];
    if (typeof hit === 'string' && hit !== '') return hit;
  }
  const values = Object.values(efforts).filter((v) => typeof v === 'string' && v !== '');
  return values.find((v) => v !== 'none' && v !== 'off') ?? values[0];
}

/**
 * 该模型在宿主目录里的**合法挡位值**列表。
 * 返回 `[]` 表示"目录里查不到该模型"（＝不知道，不是"没有挡位"），调用方据此决定要不要纠正。
 */
function allowedEfforts(catalog, llmProvider, model) {
  if (!Array.isArray(catalog) || model === '') return [];
  const hit = catalog.find((m) => m?.id === model && (m?.provider ?? '') === llmProvider);
  if (hit === undefined) return [];
  const efforts = hit.efforts;
  if (Array.isArray(efforts)) return efforts.filter((v) => typeof v === 'string' && v !== '');
  if (efforts !== null && typeof efforts === 'object') {
    return Object.values(efforts).filter((v) => typeof v === 'string' && v !== '');
  }
  return [];
}

/** 把可用模型摘一小段给人看（只在没配模型时用，避免模型看到一屏清单）。 */
function describeCatalog(catalog, limit = 6) {
  if (!Array.isArray(catalog) || catalog.length === 0) return '';
  const sample = catalog
    .filter((m) => typeof m?.id === 'string' && m.id !== '')
    .slice(0, limit)
    .map((m) => `${m.provider}/${m.id}`);
  if (sample.length === 0) return '';
  return `当前可选（前 ${sample.length} 个）：${sample.join('、')}。`;
}

/**
 * 从配置的档位表里取该模型的挡位（表形如 { 'ocg/deepseek-v4.1-flash': ['low','high','max'] }，
 * 也支持映射形如 { 'ocg/hy4-flash-free': {off:'none',high:'high'} }）。
 */
function firstEffortOf(table, llmProvider, model) {
  if (table === null || typeof table !== 'object') return undefined;
  const key = `${llmProvider}/${model}`;
  return pickEffort(table[key] ?? table[model]);
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * 把 route 变成**无损 JSON**：`undefined` 一律换 `null`。
 * 工具输出校验器不接受 `undefined`（会报 `value is not lossless JSON`）。
 */
function toLosslessRoute(route) {
  const out = {};
  for (const [key, value] of Object.entries(route ?? {})) {
    out[key] = value === undefined ? null : value;
  }
  return out;
}

/**
 * L2 执行：真的起一个 worker。
 *
 * 语义与 DSH 自带工具一致 —— **异步**：这里只负责"点着火"，worker 跑完后由宿主把结果
 * 投递回本会话（`delivery: 'parent'`）。服务接口里没有"等结果"的同步方法（已读
 * `dsh-subagent` 的类型定义确认），硬等要靠轮询，P2 再说。
 *
 * @returns {Promise<{ok: true, name: string, route: object} | {ok: false, reason: string}>}
 */
export async function startWorker({ service, parent, task, route, signal, log, label = 'worker', name }) {
  if (service === undefined) {
    return { ok: false, reason: '拿不到 subagents 服务（ctx.get 返回空）⇒ 本功能不可用' };
  }
  if (!parent) {
    return { ok: false, reason: '本次调用没有归属智能体（exec.agent 为空）⇒ 无法确定 worker 的父级' };
  }
  const text = typeof task === 'string' ? task.trim() : '';
  if (text === '') return { ok: false, reason: 'task 不能为空' };

  // 后端自愈：配置写错（例如把模型供应商名当成后端名）不该让人白跑一轮。
  // 先按配置取，取不到就退回 spawn，再取不到就列出现有的让用户看着改。
  const wanted = route.backend;
  const backendName = pickBackend(service, wanted);
  if (backendName === undefined) {
    return { ok: false, reason: `没有可用的子代理后端（配的是「${wanted}」；spawn 也取不到）⇒ 本功能不可用` };
  }

  // 显式传数字：不做全局夹取（全局此时可能是 0）
  const maxDepth = service.resolveMaxDepth(route.maxDepth);
  // 没选模型 ⇒ **不传 agentOptions**，让 worker 继承父会话的路由。
  // 传 `{provider: ''}` 只会把"没配"变成"配了个空的"，那就成了猜 id 的翻版。
  let agentOptions;
  if (route.model !== '') {
    agentOptions = { provider: route.llmProvider, model: route.model };
    if (route.reasoningEffort !== undefined) agentOptions.reasoningEffort = route.reasoningEffort;
  }

  try {
    const spec = {
      provider: backendName,
      label,
      prompt: [{ type: 'text', text: text + buildReportInstruction(route) }],
      parent,
      ...(agentOptions === undefined ? {} : { agentOptions }),
      ...(maxDepth === undefined ? {} : { maxDepth }),
      ...(signal === undefined ? {} : { signal }),
      delivery: 'parent',
    };
    if (typeof name === 'string' && name.trim() !== '') spec.name = name.trim();
    const started = await service.startActivation(spec);
    log?.('info', `[worker] 已启动 name=${started?.name ?? '(无)'} backend=${backendName} llm=${route.model === '' ? '(继承父会话)' : `${route.llmProvider}/${route.model}`} effort=${route.reasoningEffort ?? '(无)'} maxDepth=${maxDepth}`);
    return { ok: true, name: String(started?.name ?? '(无)'), backend: backendName, route };
  } catch (error) {
    const reason = describeError(error);
    log?.('warn', `[worker] 启动失败 backend=${backendName} llm=${route.llmProvider}/${route.model || '(默认)'} : ${reason}`);
    return { ok: false, reason: `启动 worker 失败：${reason}` };
  }
}

/**
 * 挑一个真能用的子代理后端。返回 undefined 表示一个都没有。
 * 顺序：配置想要的 → `spawn` → 任意一个已注册的。
 */
function pickBackend(service, wanted) {
  const has = (name) => {
    if (typeof name !== 'string' || name === '') return false;
    try {
      return service.getProvider(name) !== undefined;
    } catch {
      return false;
    }
  };
  if (has(wanted)) return wanted;
  if (has('spawn')) return 'spawn';
  const known = service?.providers;
  if (known instanceof Map) {
    const first = [...known.keys()][0];
    if (typeof first === 'string') return first;
  }
  return undefined;
}

function describeError(error) {
  if (error === undefined || error === null) return '(空错误)';
  const code = typeof error.code === 'string' ? `[${error.code}] ` : '';
  const message = typeof error.message === 'string' ? error.message : String(error);
  return `${code}${message}`.slice(0, 300);
}

/**
 * 探针工具的**参数**与**输出 schema**（抽成常量，为了能离线用宿主真实的
 * `assertObjectJsonSchema` 校验一遍 —— 2026-11-26 就是靠这招发现 `boolean` 不能带 `required`）。
 *
 * ⚠️ 已知雷区（真机踩过）：
 * - `required: true` **不能**用在 `boolean` 上，会抛
 *   `JsonSchemaError: … schema.properties.ok.required is not supported on type "boolean"`，
 *   整个工具注册失败，boot.log 里只剩一行 `worker-tool FAILED`。
 * - 支持的关键字很少：`type/oneOf/properties/required/additionalProperties/items/enum/const` + 注解，
 *   所以别指望 `maxLength` 之类。
 */
export const PROBE_PARAMS = {
  task: { type: 'string', required: true, description: '交代给 worker 的任务（自包含：它看不到本会话上下文）。' },
  model: { type: 'string', description: 'worker 用的模型名；不给则用设置页里配的那个。' },
  llmProvider: { type: 'string', description: '模型供应商（ocg/deepseek/…）；不给则用设置页里配的那个。' },
  backend: { type: 'string', description: '子代理后端 spawn／fork；默认 spawn（零上下文，干活用）。' },
  reasoningEffort: { type: 'string', description: '推理挡位（low/medium/high…）；不给则用该模型第一个可用挡位。' },
};

export const PROBE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string', required: true },
    name: { type: 'string' },
    route: { type: 'json' },
  },
};

/**
 * L4 接口：注册探针工具。
 *
 * ⚠️ 工具名带 `_probe` 后缀，是**故意**的：P1 阶段只验证链路，别让模型以为它是正式能力。
 * P2 会把正式工具（派活 / 收结果）注册成正式名字，届时这个探针或删或降级。
 */
export function registerWorkerProbeTool(ctx, { config, log, catalog, settingsFor }) {
  /**
   * 2026-11-28：派活设置**按会话**。
   *
   * 为什么在这里取而不是在 L3 `resolveWorkerRoute()` 里读文件：
   * L3 是纯函数层（要能单测），碰文件就破功。所以由 L4 把
   * 「这个会话的设置」算好，摊成一个 **config 形状的替身**往下传，
   * L3 一行都不用改，`config.workerXxx` 的读取点自然就按会话了。
   *
   * 拿不到 sessionId（老宿主/异常）⇒ 退回原 config，保持全局行为，不炸。
   */
  const configForSession = (exec) => {
    if (typeof settingsFor !== 'function') return config;
    let sessionId = '';
    try {
      sessionId = String(exec?.agent?.session?.sessionId ?? '');
    } catch {
      sessionId = '';
    }
    if (sessionId === '') return config;
    let s;
    try {
      s = settingsFor(sessionId);
    } catch {
      return config;
    }
    if (s === null || typeof s !== 'object') return config;
    return {
      ...config,
      workerRunEnabled: s.enabled,
      workerGuide: s.guide,
      workerLlmProvider: s.llmProvider,
      workerModel: s.model,
      workerReasoningEffort: s.reasoningEffort,
      workerReportCap: s.reportCap,
    };
  };

  const service = () => {
    try {
      return ctx.get('subagents');
    } catch {
      return undefined;
    }
  };

  registerToolSafe(ctx, defineTool({
    name: 'dsh_worker_run',
    description:
      '起一个子智能体（worker）去干一件独立的小活，用指定的便宜模型跑；它交的结论会写进汇报库，并提醒本会话去取。'
      + '派活口径（用户定的，别违反）：**只派粗活**——大范围扫查、简单但重复、只需尽快找到大致位置的活；'
      + '需要真正判断力、需要本项目上下文知识的活，主智能体自己干，不要外派。'
      + '不确定就别用它做正式工作。',
    parameters: PROBE_PARAMS,
    output: {
      schema: PROBE_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '（无结果）') }],
    },
    execute(args, exec) {
      // 设置按会话：先把"这个会话的设置"算出来，后面所有 config 读取都走它。
      const sessionConfig = configForSession(exec);
      // 模型目录由调用方注入（apply.js 的 readModelsFromProfiles）：拿不到也能跑，只是不自动补挡位。
      let liveCatalog;
      try {
        liveCatalog = typeof catalog === 'function' ? catalog() : catalog;
      } catch {
        liveCatalog = undefined;
      }
      const route = resolveWorkerRoute({ config: sessionConfig, args, catalog: liveCatalog });

      // 2026-11-28：`enabled` 这个勾以前**只被赋值、从没人读**（真·死开关）。
      // 现在按会话生效：本会话关掉就明确拒绝，而不是"勾了没反应"。
      // 放在 resolveWorkerRoute 之后：即便关了，模型仍能先看到"为什么不让我派"的清楚理由。
      if (sessionConfig?.workerRunEnabled === false) {
        return Promise.resolve({
          ok: false,
          summary: '本会话已关闭「子智能体派活」（设置页 → 子智能体 → 启用）。'
            + '要派活请先在**这个会话**的设置里打开；其它会话不受影响。',
        });
      }

      return startWorker({
        service: service(),
        parent: exec.agent,
        task: args?.task,
        route,
        signal: exec.signal,
        log,
      }).then((result) => {
        if (result.ok === true) {
          const detail = `worker「${result.name}」已启动（后端 ${result.backend}，模型 ${result.route.llmProvider}/${result.route.model || '(默认)'}，`
            + `挡位 ${result.route.reasoningEffort ?? '(供应商默认)'}）。它跑完的结果会作为消息回到本会话。`
            + (result.route.note === '' ? '' : `\n注意：${result.route.note}`);
          // ⚠️ 2026-11-26 真机：这里原样回 `route`，而 route 里 `reasoningEffort` 可能是 `undefined`，
          // 工具输出校验直接报 `value is not lossless JSON`（undefined 不是合法 JSON）——
          // 于是"worker 起来了、却告诉你工具出错"。必须把 undefined 归一成 null。
          return { ok: true, summary: detail, name: result.name, route: toLosslessRoute(result.route) };
        }
        return { ok: false, summary: `没起成：${result.reason}` };
      });
    },
  }));
  log?.('info', '[worker] 派活工具 dsh_worker_run 已注册');
}
