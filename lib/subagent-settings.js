/**
 * 新子代理系统的设置（2026-12-27）。
 *
 * 两档独立：
 *   capable＝能干活：可接有点难度的任务（独立分析、取舍、推进）
 *   grunt  ＝纯苦力：说什么做什么，只能接简单、固定、机械的活
 *
 * 与旧 `worker-settings.js` 刻意分开：旧文件是单模型/单开关的探针期格式，
 * 直接被旧测试与旧路由依赖；新系统用独立文件，两者互不污染。
 * 存储形状 `{ version, defaults, sessions }`：sessions 存的是**相对 defaults 的覆盖**，
 * 未动过的字段跟着 defaults 走，与项目其它按会话设置同口径。
 *
 * @module dsh-context-steward/subagent-settings
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { validateWorkerPatch } from './worker-settings.js'

export const SUBAGENT_SETTINGS_PATH = join(
  homedir(), '.dsh', 'plugin-data', 'hard-constraints', 'subagent-settings.json',
)

export const TIER_IDS = Object.freeze(['capable', 'grunt'])
export const TIER_LABELS = Object.freeze({ capable: '能干活', grunt: '纯苦力' })

export const SUBAGENT_DEFAULTS = Object.freeze({
  guide: true,
  reportCap: 1500,
  promptOpt: false,
  tiers: Object.freeze({
    capable: Object.freeze({ enabled: true, llmProvider: '', model: '', reasoningEffort: '' }),
    grunt: Object.freeze({ enabled: true, llmProvider: '', model: '', reasoningEffort: '' }),
  }),
})

const CAP_MIN = 200
const CAP_MAX = 8000

function trimString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 宿主不同层可能带 `session-` 前缀（props.sessionId）或裸 uuid（session.id）；统一成裸 id。 */
export function canonicalSubagentSid(value) {
  const sid = trimString(value)
  return sid.startsWith('session-') ? sid.slice('session-'.length) : sid
}

export function sanitizeTier(raw) {
  const src = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    // 只认真正的 false 为关闭；缺字段/坏数据一律回到默认开启（新系统默认可用）
    enabled: src.enabled !== false,
    llmProvider: trimString(src.llmProvider),
    model: trimString(src.model),
    reasoningEffort: trimString(src.reasoningEffort),
  }
}

export function sanitizeSubagentSettings(raw) {
  const src = raw !== null && typeof raw === 'object' ? raw : {}
  const rawTiers = src.tiers !== null && typeof src.tiers === 'object' ? src.tiers : {}
  const cap = Number(src.reportCap)
  const tiers = {}
  for (const id of TIER_IDS) tiers[id] = sanitizeTier(rawTiers[id])
  return {
    guide: src.guide !== false,
    reportCap: Number.isFinite(cap) ? Math.min(CAP_MAX, Math.max(CAP_MIN, Math.floor(cap))) : SUBAGENT_DEFAULTS.reportCap,
    promptOpt: src.promptOpt === true,
    tiers,
  }
}

export function readSubagentStore(path = SUBAGENT_SETTINGS_PATH) {
  const empty = {
    version: 1,
    defaults: sanitizeSubagentSettings(SUBAGENT_DEFAULTS),
    sessions: {},
  }
  try {
    if (!existsSync(path)) return empty
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return empty
    const defaultsRaw = parsed.defaults !== null && typeof parsed.defaults === 'object' ? parsed.defaults : parsed
    const defaults = sanitizeSubagentSettings({ ...SUBAGENT_DEFAULTS, ...defaultsRaw })
    const sessions = {}
    const srcSessions = parsed.sessions !== null && typeof parsed.sessions === 'object' ? parsed.sessions : {}
    for (const [sid, value] of Object.entries(srcSessions)) {
      if (sid === '' || value === null || typeof value !== 'object') continue
      sessions[sid] = value
    }
    return {
      version: 1,
      defaults,
      sessions,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    }
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) }
  }
}

function mergeForSession(defaults, override) {
  const ov = override !== null && typeof override === 'object' ? override : {}
  const merged = {
    guide: ov.guide !== undefined ? ov.guide : defaults.guide,
    reportCap: ov.reportCap !== undefined ? ov.reportCap : defaults.reportCap,
    promptOpt: ov.promptOpt !== undefined ? ov.promptOpt : defaults.promptOpt,
    tiers: {},
  }
  for (const id of TIER_IDS) {
    const base = defaults.tiers?.[id] ?? {}
    const part = ov.tiers !== null && typeof ov.tiers === 'object' && ov.tiers[id] !== null && typeof ov.tiers[id] === 'object'
      ? ov.tiers[id]
      : {}
    merged.tiers[id] = { ...base, ...part }
  }
  return sanitizeSubagentSettings(merged)
}

export function readSubagentSettings(path = SUBAGENT_SETTINGS_PATH, sessionId = '') {
  const store = readSubagentStore(path)
  const sid = canonicalSubagentSid(sessionId)
  const override = sid !== '' && store.sessions[sid] !== undefined
    ? store.sessions[sid]
    : {}
  const merged = mergeForSession(store.defaults, override)
  return store.error === undefined ? merged : { ...merged, error: store.error }
}

function diffAgainstDefaults(effective, defaults) {
  const diff = {}
  for (const key of ['guide', 'reportCap', 'promptOpt']) {
    if (effective[key] !== defaults[key]) diff[key] = effective[key]
  }
  const tierDiff = {}
  for (const id of TIER_IDS) {
    const part = {}
    for (const key of ['enabled', 'llmProvider', 'model', 'reasoningEffort']) {
      if (effective.tiers[id][key] !== defaults.tiers[id][key]) part[key] = effective.tiers[id][key]
    }
    if (Object.keys(part).length > 0) tierDiff[id] = part
  }
  if (Object.keys(tierDiff).length > 0) diff.tiers = tierDiff
  return diff
}

export function writeSubagentSettings(patch, path = SUBAGENT_SETTINGS_PATH, sessionId = '') {
  try {
    const store = readSubagentStore(path)
    const baseDefaults = sanitizeSubagentSettings(store.defaults)
    const safePatch = patch !== null && typeof patch === 'object' ? patch : {}
    const sid = canonicalSubagentSid(sessionId)
    if (sid === '') {
      const merged = mergeForSession(baseDefaults, safePatch)
      store.defaults = sanitizeSubagentSettings(merged)
    } else {
      const current = mergeForSession(baseDefaults, store.sessions[sid] ?? {})
      const merged = mergeForSession(current, safePatch)
      store.sessions[sid] = diffAgainstDefaults(merged, baseDefaults)
    }
    const out = {
      version: 1,
      defaults: store.defaults,
      sessions: store.sessions,
      updatedAt: new Date().toISOString(),
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
    return { ok: true, settings: readSubagentSettings(path, sessionId) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 保存前校验：只校验 patch 里改到的档位（provider/model/effort 三件套）。
 * 目录为空或模型没选（继承父会话）均 fail-open，与旧 worker 校验同口径。
 */
export function validateSubagentPatch(current, patch, catalog) {
  const src = patch !== null && typeof patch === 'object' ? patch : {}
  if (src.tiers === null || typeof src.tiers !== 'object') return { ok: true }
  for (const id of TIER_IDS) {
    const tierPatch = src.tiers[id]
    if (tierPatch === null || typeof tierPatch !== 'object') continue
    const currentTier = current?.tiers?.[id] ?? SUBAGENT_DEFAULTS.tiers[id]
    const verdict = validateWorkerPatch(currentTier, tierPatch, catalog)
    if (verdict.ok !== true) {
      return { ok: false, error: `「${TIER_LABELS[id]}」${verdict.error ?? '模型配置不合法'}` }
    }
  }
  return { ok: true }
}

export function tierEnabled(settings, tier) {
  if (!TIER_IDS.includes(tier)) return false
  return settings?.tiers?.[tier]?.enabled !== false
}

export function isSubagentTier(tier) {
  return typeof tier === 'string' && TIER_IDS.includes(tier)
}
