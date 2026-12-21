/**
 * 派活链路的**设置持久化**（L3 旁路）。
 *
 * 为什么单独一份 JSON 而不是只靠插件 config：
 *   - 插件 config 由宿主按 schema 装配，**改它要重启**；用户在设置页选个模型不该重启一次 DSH。
 *   - 所以：设置页写这份 JSON → 同时原地改 `config`（本进程立刻生效）→ 下次启动再读回。
 *   - 文件坏掉/不存在都**不能挡路**：读失败就退回默认值，绝不让插件起不来。
 *
 * @module dsh-context-steward/worker-settings
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const WORKER_SETTINGS_PATH = join(
  homedir(), '.dsh', 'plugin-data', 'hard-constraints', 'worker-settings.json',
);

/** 设置页能改的字段与默认值。 */
export const WORKER_DEFAULTS = Object.freeze({
  enabled: true,
  guide: true,
  llmProvider: '',
  model: '',
  reasoningEffort: '',
  reportCap: 1500,
  // 压缩提示词增强（2026-12-03）：默认**关**。
  // 它只影响「上下文压缩时怎么写摘要」，不影响日常对话；开才生效，关＝与原生一致。
  promptOpt: false,
});

const CAP_MIN = 200;
const CAP_MAX = 8000;

/**
 * 把任意输入洗成合法设置（不让设置页传来一个 0 或 "abc" 把闸门关死）。
 * @param {any} raw
 * @returns {{enabled:boolean,guide:boolean,llmProvider:string,model:string,reasoningEffort:string,reportCap:number}}
 */
export function sanitizeWorkerSettings(raw) {
  const src = raw !== null && typeof raw === 'object' ? raw : {};
  const cap = Number(src.reportCap);
  return {
    enabled: src.enabled !== false,
    guide: src.guide !== false,
    llmProvider: typeof src.llmProvider === 'string' ? src.llmProvider.trim() : '',
    model: typeof src.model === 'string' ? src.model.trim() : '',
    reasoningEffort: typeof src.reasoningEffort === 'string' ? src.reasoningEffort.trim() : '',
    reportCap: Number.isFinite(cap) ? Math.min(CAP_MAX, Math.max(CAP_MIN, Math.floor(cap))) : WORKER_DEFAULTS.reportCap,
    // 只认真正的 `true`：缺字段、写错类型、旧文件没有这一项 → 一律当"关"。
    promptOpt: src.promptOpt === true,
  };
}

/**
 * 读**整份存储**（defaults + 各会话覆盖）。**永不抛错**。
 *
 * 2026-11-28：从"一份扁平全局设置"改成"defaults + sessions"两层，
 * 因为用户要求**所有设置按对话独立**。旧文件（扁平 `{enabled,...}`）
 * 原样当成 `defaults` 读进来，用户已存的设置一个字都不丢。
 *
 * @param {string} [path]
 * @returns {{version:number,defaults:object,sessions:Record<string,object>,updatedAt?:string,error?:string}}
 */
export function readWorkerStore(path = WORKER_SETTINGS_PATH) {
  const empty = { version: 2, defaults: { ...WORKER_DEFAULTS }, sessions: {} };
  try {
    if (!existsSync(path)) return empty;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object') return empty;

    // 旧格式：扁平的一份设置。整体当 defaults。
    const isNested = parsed.defaults !== null && typeof parsed.defaults === 'object';
    if (!isNested) {
      return { ...empty, defaults: sanitizeWorkerSettings({ ...WORKER_DEFAULTS, ...parsed }) };
    }

    const sessions = {};
    const srcSessions = parsed.sessions !== null && typeof parsed.sessions === 'object' ? parsed.sessions : {};
    for (const [sid, value] of Object.entries(srcSessions)) {
      if (sid === '') continue;
      // 会话里只存**覆盖字段**，不预先摊平米 defaults，否则改 defaults 不会影响它。
      sessions[sid] = value !== null && typeof value === 'object' ? { ...value } : {};
    }
    return {
      version: 2,
      defaults: sanitizeWorkerSettings({ ...WORKER_DEFAULTS, ...parsed.defaults }),
      sessions,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    };
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 读**某个会话**生效的设置：defaults 叠上该会话的覆盖字段。
 *
 * @param {string} [path]
 * @param {string} [sessionId] 空串/未给 ⇒ 只读 defaults
 * @returns {{enabled:boolean,guide:boolean,llmProvider:string,model:string,reasoningEffort:string,reportCap:number,error?:string}}
 */
export function readWorkerSettings(path = WORKER_SETTINGS_PATH, sessionId = '') {
  const store = readWorkerStore(path);
  const override = sessionId !== '' && store.sessions[sessionId] !== undefined
    ? store.sessions[sessionId]
    : {};
  const merged = sanitizeWorkerSettings({ ...store.defaults, ...override });
  return store.error === undefined ? merged : { ...merged, error: store.error };
}

/**
 * 合并写一份设置（只覆盖传入的字段）。
 *
 * `sessionId` 为空 ⇒ 改 **defaults**（影响所有没单独设过的会话）；
 * 否则只改该会话的覆盖层 —— **不污染 defaults**，也不影响别的会话。
 *
 * @param {object} patch
 * @param {string} [path]
 * @param {string} [sessionId]
 * @returns {{ok:boolean, settings?:object, error?:string}}
 */
export function writeWorkerSettings(patch, path = WORKER_SETTINGS_PATH, sessionId = '') {
  try {
    const store = readWorkerStore(path);
    const safePatch = patch !== null && typeof patch === 'object' ? patch : {};

    if (sessionId === '') {
      store.defaults = sanitizeWorkerSettings({ ...store.defaults, ...safePatch });
    } else {
      const current = store.sessions[sessionId] ?? {};
      store.sessions[sessionId] = { ...current, ...safePatch };
      // 洗一遍，避免存进非法值（否则读的时候被 sanitize 掉、看着像"存了没生效"）。
      const validated = sanitizeWorkerSettings({ ...store.defaults, ...store.sessions[sessionId] });
      const diff = {};
      for (const key of Object.keys(WORKER_DEFAULTS)) {
        if (validated[key] !== store.defaults[key]) diff[key] = validated[key];
        else delete diff[key];
      }
      store.sessions[sessionId] = diff;
    }

    const out = {
      version: 2,
      defaults: store.defaults,
      sessions: store.sessions,
      updatedAt: new Date().toISOString(),
    };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
    return { ok: true, settings: readWorkerSettings(path, sessionId) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 把设置摊到插件 config 上（**原地改**，让本进程立刻用上新值）。
 * @param {any} config
 * @param {object} settings
 * @returns {any} 同一个 config
 */
export function applyWorkerSettings(config, settings) {
  if (config === null || typeof config !== 'object') return config;
  const s = sanitizeWorkerSettings(settings);
  config.workerRunEnabled = s.enabled;
  config.workerGuide = s.guide;
  config.workerLlmProvider = s.llmProvider;
  config.workerModel = s.model;
  config.workerReasoningEffort = s.reasoningEffort;
  config.workerReportCap = s.reportCap;
  return config;
}

/**
 * 保存前的**合法性校验**（2026-11-27 F16 真机事故）。
 *
 * 事故经过：设置里存了 `opencode-go/hy4-flash-free + low`，而 hy4 合法挡位只有
 * `off/high`。派活时上游拒绝 → 子代理静默秒死、零报错、零汇报，看着像"免费线路坏了"。
 * 追根：保存接口对 **provider / model / effort 三件套一个都不校验**，什么值都能落盘。
 * 这不是 hy4 的问题——全部 16 个模型都中，只是别的模型挡位表恰好包含 low 才没暴露。
 *
 * 判定口径：
 *   1. `provider` 是**子代理后端**、`llmProvider` 才是模型供应商，这里校验的是后者。
 *   2. 只有"目标状态"能定位到具体模型时才校验挡位；provider/model 留空＝继承父会话，
 *      此时不知道目标模型，挡位一律放行。
 *   3. 该模型在目录里**没有挡位表**（如 glm-5.3/kimi-k3/hungerg-free）→ 放行，
 *      因为"不知道"不等于"不合法"，凭空拒绝会把本来能用的模型挡死。
 *   4. 目录为空（适配器还没注册完）→ **fail-open 放行**，绝不因为查不到就误伤。
 *   5. 报错必须列出**合法挡位**，否则用户只知道失败、不知道怎么办。
 *
 * @param {object} current 当前已保存的设置
 * @param {object} patch 本次要改的字段
 * @param {Array<{provider:string,id:string,efforts?:string[]}>} catalog 扁平化模型目录
 * @returns {{ok:true}|{ok:false,error:string}}
 */
export function validateWorkerPatch(current, patch, catalog) {
  const src = patch !== null && typeof patch === 'object' ? patch : {};
  const touched = ['llmProvider', 'model', 'reasoningEffort'].some((k) => k in src);
  if (!touched) return { ok: true };
  if (!Array.isArray(catalog) || catalog.length === 0) return { ok: true };

  const target = sanitizeWorkerSettings({ ...(current ?? {}), ...src });
  if (target.llmProvider === '' || target.model === '') return { ok: true };

  const rows = catalog.filter((r) => r !== null && typeof r === 'object' && typeof r.id === 'string');
  const hit = rows.find((r) => r.id === target.model && (r.provider ?? '') === target.llmProvider);
  if (hit === undefined) {
    const sameModel = rows.filter((r) => r.id === target.model).map((r) => r.provider);
    const detail = sameModel.length > 0
      ? `模型「${target.model}」只挂在 ${sameModel.join('/')} 下`
      : '模型目录里没有这个模型名';
    return { ok: false, error: `供应商「${target.llmProvider}」下没有模型「${target.model}」：${detail}。` };
  }

  const legal = Array.isArray(hit.efforts)
    ? hit.efforts.filter((v) => typeof v === 'string' && v !== '')
    : [];
  if (legal.length === 0) return { ok: true };
  if (target.reasoningEffort === '' || legal.includes(target.reasoningEffort)) return { ok: true };
  return {
    ok: false,
    error: `挡位「${target.reasoningEffort}」模型 ${target.llmProvider}/${target.model} 不支持，`
      + `可选：${legal.join(' / ')}。`,
  };
}
