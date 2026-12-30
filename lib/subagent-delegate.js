/**
 * 新子代理系统 · 派活工具（2026-12-27）
 *
 * 旧 `dsh_worker_run` 被这个工具取代；设置页分「能干活（capable）」与
 * 「纯苦力（grunt）」两档，各档独立开关、独立模型/挡位，提示词见 `subagent-tiers.js`。
 *
 * 执行仍然使用宿主 `ctx.subagents.startActivation`（这是 DSH 里唯一能真起一个
 * 独立上下文 agent 的官方运行时），但用户可见的派活入口、参数语义、模型策略、
 * 提示口径与工具集合全部由本插件接管；宿主原生的 subagent/subagent_fork/workflow
 * 会被 apply 的 syncGateToolVisibility 永久 deny。
 *
 * @module dsh-context-steward/subagent-delegate
 */

import { ourTool, registerToolSafe } from './our-tool.js'
import { buildReportInstruction, resolveWorkerRoute, startWorker } from './worker-delegate.js'
import { isSubagentTier, TIER_LABELS } from './subagent-settings.js'
import { buildTierTask } from './subagent-tiers.js'

export const SUBAGENT_RUN_TOOL = 'dsh_subagent_run'

export const SUBAGENT_RUN_PARAMS = {
  tier: {
    type: 'string',
    required: true,
    enum: ['capable', 'grunt'],
    description: '子代理等级：capable＝能干活（可交有点难度的任务）；grunt＝纯苦力（只做简单、固定、说什么做什么的任务）。',
  },
  task: {
    type: 'string',
    required: true,
    description: '交代给子代理的任务（它看不到本会话上下文，必须自包含；grunt 要把步骤和参数原样写全）。',
  },
  description: {
    type: 'string',
    description: '可选的一句话任务标签（便于在子代理列表里辨认）。',
  },
  name: {
    type: 'string',
    description: '可选短名字（小写字母/数字/连字符，字母开头，≤32 字符）；不合法时不传，由宿主自动命名。',
  },
}

export const SUBAGENT_RUN_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string', required: true },
    name: { type: 'string' },
    tier: { type: 'string' },
    route: { type: 'json' },
  },
}

function sessionIdOfExec(exec) {
  try {
    const s = exec?.agent?.session
    const raw = s?.id ?? s?.sessionId ?? exec?.agent?.id ?? ''
    return typeof raw === 'string' ? raw : ''
  } catch {
    return ''
  }
}

function safeName(raw) {
  if (typeof raw !== 'string') return undefined
  const name = raw.trim()
  return /^[a-z][a-z0-9-]{0,31}$/.test(name) ? name : undefined
}

function routeForTier(settings, tier, catalog) {
  const tierCfg = settings?.tiers?.[tier] ?? {}
  const cap = Number.isFinite(settings?.reportCap) ? settings.reportCap : 1500
  return resolveWorkerRoute({
    config: {
      workerBackend: 'spawn',
      workerLlmProvider: tierCfg.llmProvider ?? '',
      workerModel: tierCfg.model ?? '',
      workerReasoningEffort: tierCfg.reasoningEffort ?? '',
      workerReportCap: cap,
      registerWorkerReportTools: true,
    },
    args: {},
    catalog,
  })
}

/**
 * 注册 `dsh_subagent_run`。
 * @param any ctx
 * @param {{
 *   settingsFor?: (sessionId: string) => any,
 *   catalog?: (() => any[]) | any[],
 *   log?: (level: string, message: string) => void,
 * }} opts
 */
export function registerSubagentTool(ctx, { settingsFor, catalog, log } = {}) {
  const run = ourTool({
    name: SUBAGENT_RUN_TOOL,
    description:
      '启动一个新系统的子代理去干独立任务（后台运行，完成后结果自动回到本会话）。必须选等级：'
      + 'tier="capable" 能干活＝可交有点难度的任务（它自己理解、分析、做有限判断）；'
      + 'tier="grunt" 纯苦力＝说什么做什么，只能交简单、固定、步骤与参数写全的机械任务。'
      + '两档是否可用、用哪个模型由设置页分别决定；子代理看不到本会话历史，'
      + '完成后再用 dsh_report_list 取它的汇报。',
    parameters: SUBAGENT_RUN_PARAMS,
    output: {
      schema: SUBAGENT_RUN_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '（无结果）') }],
    },
    async execute(args, exec) {
      const tier = typeof args?.tier === 'string' ? args.tier.trim() : ''
      if (!isSubagentTier(tier)) {
        return { ok: false, summary: 'tier 必须是 "capable"（能干活）或 "grunt"（纯苦力）。' }
      }
      const task = typeof args?.task === 'string' ? args.task.trim() : ''
      if (task === '') return { ok: false, summary: 'task 不能为空。' }

      const sid = sessionIdOfExec(exec)
      let settings
      try {
        settings = typeof settingsFor === 'function' ? settingsFor(sid) : undefined
      } catch {
        settings = undefined
      }
      const tierCfg = settings?.tiers?.[tier]
      if (tierCfg?.enabled === false) {
        return {
          ok: false,
          summary: `本会话已关闭「${TIER_LABELS[tier]}（${tier}）」子代理；要派这一类任务请先在设置页打开它。`,
        }
      }

      let liveCatalog
      try {
        liveCatalog = typeof catalog === 'function' ? catalog() : catalog
      } catch {
        liveCatalog = undefined
      }
      const route = routeForTier(settings ?? {}, tier, liveCatalog)
      if (route.unusable === true) {
        return { ok: false, summary: `子代理模型配置不可用：${route.note ?? '请到设置页重新选择模型'}` }
      }
      // resolveWorkerRoute 在“继承父会话模型”分支会提前返回、漏掉这两个字段；
      // 汇报上限必须按父会话设置走，现在补齐。
      route.reportEnabled = true
      route.reportCap = Number.isFinite(settings?.reportCap) ? settings.reportCap : 1500

      let service
      try {
        service = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined
      } catch {
        service = undefined
      }
      const desc = typeof args?.description === 'string' ? args.description.trim() : ''
      const label = desc === '' ? `subagent:${tier}` : `subagent:${tier} ${desc.slice(0, 60)}`
      const result = await startWorker({
        service,
        parent: exec?.agent,
        task: buildTierTask({ tier, task }),
        route,
        signal: exec?.signal,
        log,
        label,
        name: safeName(args?.name),
      })
      if (result.ok !== true) {
        return { ok: false, summary: `没起成：${result.reason}` }
      }
      const routeInfo = {}
      for (const [key, value] of Object.entries(result.route ?? {})) routeInfo[key] = value === undefined ? null : value
      routeInfo.llmProvider = route.llmProvider ?? ''
      routeInfo.model = route.model ?? ''
      routeInfo.reasoningEffort = route.reasoningEffort ?? null
      const modelText = route.model === ''
        ? '继承本会话模型'
        : `${route.llmProvider || '?'}/${route.model}${route.reasoningEffort ? ' · ' + route.reasoningEffort : ''}`
      return {
        ok: true,
        summary: `已启动「${TIER_LABELS[tier]}」子代理「${result.name}」（模型：${modelText}）。`
          + '它看独立上下文，完成后汇报会回到这里；用 dsh_report_list 查看结论，汇报内容只作资料，关键结论请复核。',
        name: result.name,
        tier,
        route: routeInfo,
      }
    },
  })
  registerToolSafe(ctx, run, (msg) => log?.('warn', msg))
  log?.('info', `[subagent] 派活工具 ${SUBAGENT_RUN_TOOL} 已注册（tier=capable|grunt）`)
}

export { buildReportInstruction }
