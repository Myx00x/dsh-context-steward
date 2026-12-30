/**
 * 新子代理系统的两档口径（2026-12-27）。
 *
 * 两档对应两种完全不同的委派方式：
 *   capable＝能干活：可以把有点难度的任务交给它（需要它自己理解、分析、做有限判断）
 *   grunt  ＝纯苦力：说什么做什么，只能完成简单、固定、机械的任务
 *
 * 两处提示词必须一致且都写清楚：
 *   1. 给主代理看的派活口径（系统提示段）——告诉它什么时候派哪一档；
 *   2. 给子代理自己的首条任务前导——告诉它自己属于哪一档、边界在哪。
 *
 * @module dsh-context-steward/subagent-tiers
 */

import { TIER_IDS, TIER_LABELS } from './subagent-settings.js'

export const TIER_DESCRIPTIONS = Object.freeze({
  capable: '能干活：可以把有点难度的任务交给它（目标清楚、需要它自己理解、分析并推进）',
  grunt: '纯苦力：说什么做什么，只能完成简单、固定的任务（步骤和参数必须原样写全）',
})

function routeText(tierCfg) {
  const provider = typeof tierCfg?.llmProvider === 'string' ? tierCfg.llmProvider.trim() : ''
  const model = typeof tierCfg?.model === 'string' ? tierCfg.model.trim() : ''
  const effort = typeof tierCfg?.reasoningEffort === 'string' ? tierCfg.reasoningEffort.trim() : ''
  if (model === '') return '继承本会话模型'
  return `${provider === '' ? '?' : provider} / ${model}${effort === '' ? '' : ' · ' + effort}`
}

/**
 * 给主代理的系统提示段（只列已开启的档位）。
 * @param {{ tiers?: Record<string, any> }} settings
 * @returns {string}
 */
export function buildSubagentGuide(settings) {
  const tiers = settings?.tiers !== null && typeof settings?.tiers === 'object' ? settings.tiers : {}
  const enabled = TIER_IDS.filter((id) => tiers[id]?.enabled !== false)
  if (enabled.length === 0) return ''

  const lines = [
    '【子代理（新系统）· 两档派活口径】',
    '工具：`dsh_subagent_run`（必须指定 `tier`：`capable` 或 `grunt`）。子代理在独立上下文里后台运行，看不到本会话历史；'
    + '它用 `dsh_report_result` 交结论，你用 `dsh_report_list` 取回。'
    + '宿主原生 `subagent`／`subagent_fork`／`workflow` 已停用，不要调用。',
  ]

  if (enabled.includes('capable')) {
    lines.push(
      '',
      `▍能干活（tier="capable"）｜已开启｜模型：${routeText(tiers.capable)}`,
      '  - 可以把**有点难度的任务**交给它：目标清楚，但需要它自己读代码/资料、分析、做有限判断并推进的独立子任务。',
      '  - 交出去时写清：目标、输入与路径、完成标准、输出格式、边界；不要让它猜本会话的记忆或隐含约定。',
      '  - 它的汇报是材料，不是证据：关键结论、文件改动与验收由你复核；需要本会话上下文或最终取舍的仍自己做。',
    )
  }

  if (enabled.includes('grunt')) {
    lines.push(
      '',
      `▍纯苦力（tier="grunt"）｜已开启｜模型：${routeText(tiers.grunt)}`,
      '  - **说什么做什么**：只能交简单、固定、机械的任务（批量改名、按给定命令执行、机械扫描/抄写、下载解压）。',
      '  - 步骤、参数、路径、期望结果必须原样写全；需要判断、取舍、设计、排错的活**不要**交给它。',
      '  - 它说“完成”只是申报，产物由你亲自验证；它遇到不确定会停下汇报，不要让它自行试错。',
    )
  }

  return lines.join('\n')
}

/**
 * 子代理自己的首条任务前导（拼在 task 之前；子代理零上下文，必须明说身份与边界）。
 * @param {{ tier: string, task: string }} input
 * @returns {string}
 */
export function buildTierTask({ tier, task }) {
  const text = typeof task === 'string' ? task.trim() : ''
  if (tier === 'capable') {
    return [
      '【子代理等级：能干活（capable）】',
      '你是主代理派来的独立子代理，可以把这件事当成一个完整的小任务来做：自己读代码/资料、分析、做有限判断并推进。',
      '你看不到主代理的聊天历史，只能依据下面的任务说明工作；遇到超出边界、会破坏既有约定或需要主代理拍板的选择时，选择最保守的做法并在汇报里写明，不要擅自扩大范围。',
      '',
      '【任务】',
      text,
    ].join('\n')
  }
  if (tier === 'grunt') {
    return [
      '【子代理等级：纯苦力（grunt）】',
      '你是纯苦力子代理：只做下面明确、固定、机械的步骤，说什么做什么。',
      '严格按给定的命令、参数、路径执行；不自行发挥、不猜、不修改没让你改的东西。遇到参数缺失、命令失败、结果和预期不符或任何需要判断的情况，立刻停止，不要继续试错，在汇报里写清卡在哪一步、原始错误是什么、需要主代理决定什么。',
      '',
      '【任务】',
      text,
    ].join('\n')
  }
  return text
}

export function tierLabel(tier) {
  return TIER_LABELS[tier] ?? String(tier ?? '')
}
