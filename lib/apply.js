/**
 * Cordis 装配层：配置 schema、提示段文本、闸门与监听器、自查工具。
 * 判定细节全部来自 ./core.js（纯函数，可独立测试）。
 *
 * 关键契约（都已按 DSH 0.2.0-rc.2 的实现核对过）：
 *   - `ctx.systemPrompt.section()` 在根上下文调用 = 全局提示段；
 *   - `ctx.tools.guard(fn)` 返回字符串即拒绝该次工具调用（同步、不可被 others 反超）；
 *   - Agent 的 scope key 就是 Agent 对象本身（agent-loop 里 `createScope(loopCtx, this)`），
 *     所以提示段装配时的 scope、以及 `exec.agent`，是同一个键，可以共用一张状态表。
 *
 * @module dsh-context-steward/apply
 */

import z from '@deepseek-ai/schemastery';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { ourTool, registerToolSafe } from './our-tool.js';
import {
  disclosureFor, dropDisclosureFor, installDisclosureFor, disclosureEnabledFor, ALWAYS_HIDDEN, unknownToolReason,
  gateCoreNames,
} from './tool-disclosure.js';
import { createHash } from 'node:crypto';
import {
  appendNoteToArchive, extractRoundNotes, mergeRoundNotes, readRoundNotes, roundNotesPath,
  writeRoundNote, writeModelRoundNotes, migrateFakeTurnKeys, needsRoundNote, weightedLen, textOf, normalizeStoredRoundKey,
  askKey, legacyAskKey, normalizeAskText, anchorKeyOfText, USER_RE, DONE_RE, isInjectedPromptText, isRealUser, storedNoteIndex,
  // 2026-12-13：轮记回查的排序搬进纯函数（原来在下面工具里按 turn 降序，ask: 键全沉底）。
  orderStoredNotes,
  roundNoteKeysForAsk, askKeyOfRoundWroteByPrefix,
  projectDefsPath, readProjectDef, readProjectDefEntry, writeProjectDef, clearProjectDef,
  projectDefGateAction,
} from './round-notes.js';
import { assertFitsSchema } from './tool-schema.js';
import { turnLedgerObserver, readTurnLedger, formatTurnLedgerRows } from './turn-ledger.js';
import { startCpuGovernor } from './cpu-governor.js';
import { startProcessKeeper } from './process-keeper.js';

// quick_ref_read 的返回字段**只此一份**：schema 与运行时断言共用同一张表，
// 免得“加了一个、漏了另一个”（2026-12-08 真机就是漏了 schema 这一侧，
// 静默通过全部测试、真机上一调用整个工具报错）。
const QUICKREF_OUT_PROPS = {
  ok: { type: 'boolean', required: true },
  file: { type: 'string', required: true },
  hits: { type: 'array', required: true },
  nearMisses: { type: 'array', required: true },
  map: { type: 'string', required: true },
  detailPath: { type: 'string', required: true },
  detailText: { type: 'string', required: true },
  gate: { type: 'string', required: true },
  truncated: { type: 'string', required: true },
  total: { type: 'number', required: true },
  // ── 语义两路（2026-12-12 合并入口）：任何 keyword 查询都词法+向量同跑，
  //    这两组是"词法条目"与"向量块"对齐后的结果，不再是独立工具 search_local 的产物。
  semanticDouble: { type: 'array', required: true },
  semanticOnly: { type: 'array', required: true },
  retrievalMode: { type: 'string', required: true },
  retrievalNote: { type: 'string', required: true },
  rootSource: { type: 'string', required: true },
  // ── scope=files（2026-12-29）：工作区文件搜索，取代 DSH 原生 grep ──
  //    词法命中行（带 tag: double|lexical）、语义块（仅模型命中）、说明、根目录。
  fileHits: { type: 'array', required: true },
  fileSemantic: { type: 'array', required: true },
  fileNote: { type: 'string', required: true },
  fileRoot: { type: 'string', required: true },
  scopeUsed: { type: 'string', required: true },
};
import { tmpdir, homedir, freemem } from 'node:os';
import { copyFileSync, existsSync, appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { createRequire } from 'node:module';
import * as nodePath from 'node:path';
import {
  backupMemory, backupNoticeText, isColdStoragePath, isSnapshotName,
  resolveLiveMemoryFile,
} from './memory-backup.js';
import {
  buildTree as buildMemoryTree, DETAIL_DIR_NAME,
  extractAliases, parseQuickSections, renderMap, searchMemory,
} from './memory-tree.js';
import {
  aliasTablePath, appendSource, checkLeafSections, checkMemoryHealth, ensureDir,
  findLeaf, newLeafFileName, parseAliasTable, putSection, renderLeaf,
  resolveMount, upsertAlias,
} from './memory-write.js';
import { registerWorkerProbeTool } from './worker-delegate.js';
import { registerSubagentTool, SUBAGENT_RUN_TOOL } from './subagent-delegate.js';
import { buildSubagentGuide } from './subagent-tiers.js';
import {
  readSubagentSettings, writeSubagentSettings, validateSubagentPatch, SUBAGENT_SETTINGS_PATH,
} from './subagent-settings.js';
import { registerWorkerPrompt, buildWorkerGuide, parentKeyOf, drainWorkerNotices } from './worker-prompt.js';
import { createTaskEndSoundTracker, registerTaskEndSoundRoutes, TASK_END_SOUND_ROUTE } from './task-end-sound.js';
import { createHistoryPrewarmController, registerHistoryPrewarmRoutes, HISTORY_PREWARM_ROUTE } from './history-prewarm.js';
import { createNativeSoundPlayer } from './native-sound.js';
import {
  createCompletionMailer, readNotifyEmail, writeNotifyEmail, maskEmail,
  createNotifySender, inspectNotifyDelivery, readNotifyRoute, writeNotifyRoute, normalizeNotifyRoute, cleanConversationTitle,
  normalizeSmtpAuthCode, writeNotifySmtpCredential, clearNotifySmtpCredential, smtpProfileFor,
  createMailBodyTracker, formatQuestionBody,
} from './task-end-mail.js';
import { createUserQuestionTap } from './user-question-alerts.js';
import { buildDigest } from './memory-digest.js';
import { registerThinkPlan, buildThinkPlan } from './think-plan.js';
// 重启判定（2026-12-10）：新进程启动时算好「上一轮重启成没成」，下一轮播报一次。
import { registerRestartVerdict, judgeAndStoreRestart } from './restart-verdict.js';
// 本地检索（2026-12-11）：search_local —— 词法 FTS5 ＋ 小向量模型（bge-small-zh-v1.5），
// 补"关键词精确匹配换说法就 0 命中"的短板。模型只作补充，两路同时跑。
// 2026-12-12 合并入口后，`search_local` 不再注册成独立工具（registerSearchTool 仅留作库函数）。
// 2026-12-12 合并入口后，语义检索不再是独立工具，改由这里提供「引擎」给 quick_ref_read。
import { createRetrievalService, resolveSessionRoot, mergeBilingual, looksLikeMemoryRoot, defaultDataDir, pluginRootOf } from './retrieval.js';
import { createFileSearchService } from './file-search.js';
import { applyWorkerSettings, readWorkerSettings, writeWorkerSettings, validateWorkerPatch, WORKER_SETTINGS_PATH } from './worker-settings.js';
import { isPromptOptEnabled, wrapCompactionInScope } from './compaction-prompt.js';
import { composeUnifiedPrompt, countCompleteSections, formatComposeTrace, composeTraceBlock, selectSectionsForSession, UNIFIED_SECTION_NAME, UNIFIED_SECTION_ORDER } from './unified-prompt.js';
import { summarizeAssembly, formatAssemblySummary } from './host-prompt-measure.js';
import { registerReportTools } from './worker-report.js';
import { buildWorkerCatalog, flattenWorkerCatalog } from './worker-catalog.js';
import { registerWorkerRoutes } from './worker-routes.js';
import {
  DEFAULT_MEMORY,
  DEFAULT_READ_TOOLS,
  DEFAULT_SHELL_TOOLS,
  DEFAULT_WRITE_TOOLS,
  MEMORY_ORDER,
  MEMORY_ROLE,
  MEMORY_SUBDIR,
  RECYCLE_HINTS,
  boundArchiveRoot,
  canonicalSessionId,
  collectArgumentPaths,
  detectAutoChannel,
  detectDestructiveDelete,
  explainProductionIntent,
  extractDeclaredArchiveRoots,
  growToExistingPath,
  trimToExistingPath,
  hasOptionList,
  hydrateMemoryPaths,
  inspectOutput,
  inspectScript,
  isQuickRef,
  joinPath,
  looksLikeMemoryRewrite,
  matchArchiveRoot,
  memoryCandidates,
  memoryPresence,
  mentionsFiles,
  messageText,
  needsOptions,
  normalizeConfig,
  normalizePath,
} from './core.js';
import { registerContextFold } from './context-fold.js';
import { registerOcgThinkFix } from './ocg-think-fix.js';
import { registerOcgModelDiscovery } from './ocg-model-discovery.js';
import { probeWorkerCapabilities } from './worker-capabilities.js';
import { extractDeletePaths } from './delete-autorecycle.js';
import { resolvePowerShellLiterals } from './delete-autorecycle-ps.js';
import { readPending, writePending, clearPending, launchRestart, wakePrompt, writeWakeRequest, readWakeRequest, clearWakeRequest, wakeRequestFresh, appendRestartLog, decideRestart, DISK_BEAT_MS, isStalePending } from './restart-dsh.js';
import { startProxy, proxyInfo, contextStats, sideCallStats, setFoldStoreDir } from './proxy-fold.js';
import { loadPhaseState, savePhaseState, getPhaseAnchor, setPhaseAnchor, clearPhaseAnchor } from './phase-anchor.js';
import { getOpenCodeGoUsage } from './opencode-go-usage.js';
import { ensureProviderRoutes, defaultPatchFile } from './auto-providers.js';
import {
  readStore, writeStore, effectiveFor, setForSession, promoteToDefaults, ITEMS,
  storeCached, mutateCached, setFallback, levelFor, inheritFromLastSession,
} from './session-modes.js';

/**
 * 装载插件：注册提示段、硬闸门、监听器与自查工具。
 *
 * @param ctx - 插件上下文（Loader 插在 profile 根上 → 全局作用域）。
 * @param rawConfig - Loader 校验过的配置（undefined / 非对象时走全默认）。
 */
/**
 * 谁已经注册过 `dsh_memory_map`（模块级单例，2026-11-03）。
 *
 * 理由同 `INSPECT_TOOL_OWNER`：工具注册表按名字去重，重复注册会让工具彻底不可见。
 */
let MEMORY_MAP_OWNER;
/**
 * 谁已经注册过 `memory`（记忆树增删改查工具，2026-12-07）。
 *
 * 同 `INSPECT_TOOL_OWNER` 的理由：宿主重载会换工具表，所以判据是"上次注册进去的那张表"
 * （见 `claimToolOwner` 与 17 号叶子），不是"这个 ctx 注册过没有"。
 */
let MEMORY_TOOL_OWNER;
/**
 * 谁已经注册过 `search_local`（本地语义检索，2026-12-11）。
 * 同 `INSPECT_TOOL_OWNER` 的理由：同名重复注册会让工具彻底不可见。
 */
let SEARCH_TOOL_OWNER;
/** 工具名（供提示词与测试引用，别再散落写死字符串）。 */
const MEMORY_TOOL_NAME = 'memory';
let WORKER_TOOL_OWNER;
let WORKER_REPORT_OWNER;
/** 宿主的 llm 服务（第一次 inject 到就记下，之后工具与设置页共用一份活注册表）。 */
let WORKER_LLM;
/** 压缩提示词增强是否已经包上（模块级单例：多实例只包一次）。 */
let COMPACTION_OPT_WRAPPED = false;
/** 已经试过压缩包装的 agent（每个 agent 只试一次，避免每个 step 重复尝试）。 */
const COMPACTION_TRIED = new WeakSet();
/** 活模型目录缓存：工具同步取用，过期就后台刷。 */
let WORKER_CATALOG = { groups: [], failures: [] };
let WORKER_CATALOG_AT = 0;

/**
 * 2026-12-27：宿主原生子代理/团队体系在本插件下全部停用，统一用新子代理系统
 * （`dsh_subagent_run` 两档）。`deny` 接受任意名字，不存在也不报错。
 */
export const LEGACY_DELEGATION_TOOLS = ALWAYS_HIDDEN;
let LEGACY_DELEGATION_DENIED_LOGGED = false;
/** 宿主原生子代理/工作流工具即使被 deny，它们的静态提示段仍可能留在装配结果里；一并剥掉。 */
const LEGACY_PROMPT_SECTIONS = new Set([
  'tool:subagent', 'tool:subagent_fork', 'tool:list_subagent_models', 'tool:workflow',
]);
let LEGACY_PROMPT_STRIPPED_LOGGED = false;

/**
 * 刷新模型目录（对齐宿主官方的 buildModelCatalog）。
 * 拿不到 llm 就返回空表，绝不让调用方炸掉。
 */
async function refreshWorkerCatalog() {
  try {
    const live = await buildWorkerCatalog(WORKER_LLM);
    WORKER_CATALOG = mergeConfiguredProviders(live, readModelsFromProfiles());
    WORKER_CATALOG_AT = Date.now();
  } catch {
    WORKER_CATALOG = { groups: [], failures: [] };
  }
  return WORKER_CATALOG;
}

/**
 * 把"只在配置里存在、还没有适配器"的 provider 并进目录。
 *
 * 2026-11-27：自带「子智能体」页能列出 DeepSeek 账号 / SSL 模拟保存 两组，
 * 而 `llm.listProviders()` 只返回**已接适配器**的那几个 —— 口径不同，
 * 用户看到的就是"你这儿选不全"。合并后标 `usable: false`：
 * 选得到、看得见，但一眼知道它现在跑不了（不谎称能用）。
 */
export function mergeConfiguredProviders(live, rows) {
  const base = live !== null && typeof live === 'object' && Array.isArray(live.groups)
    ? live
    : { groups: [], failures: [] };
  if (!Array.isArray(rows) || rows.length === 0) return base;

  const seen = new Set();
  for (const g of base.groups) {
    for (const m of g.models ?? []) seen.add(g.id + "|" + m.id);
  }

  const extra = new Map();
  for (const row of rows) {
    const provider = typeof row?.provider === 'string' ? row.provider : '';
    const id = typeof row?.id === 'string' ? row.id : '';
    if (provider === '' || id === '') continue;
    if (seen.has(provider + "|" + id)) continue;
    const list = extra.get(provider) ?? [];
    list.push({
      id,
      name: id,
      efforts: (Array.isArray(row.efforts) ? row.efforts : []).map((x) => ({ id: String(x), name: String(x) })),
      defaultEffort: '',
      usable: false,
    });
    extra.set(provider, list);
  }
  if (extra.size === 0) return base;

  const groups = [...base.groups];
  for (const [provider, models] of extra) {
    groups.push({ id: provider, name: provider + '（配置里有，未激活）', usable: false, models });
  }
  return { ...base, groups, configuredOnly: [...extra.keys()] };
}

function workerCatalogRows() {
  if (WORKER_LLM !== undefined && Date.now() - WORKER_CATALOG_AT > 10000) {
    fireAndForget('worker-catalog', refreshWorkerCatalog());
  }
  return flattenWorkerCatalog(WORKER_CATALOG);
}

/**
 * 谁已经注册过 `dsh_hard_constraints`（模块级单例）。
 *
 * 本插件在一个 Host 里会被 apply 多次（全局 bundle + 每个 preset），
 * 而工具注册表**按名字去重**：重复注册同名工具会让它彻底不可见。
 * 所以只让第一个 apply 注册，其余跳过。用模块作用域而非 ctx 存储，
 * 因为多次 apply 拿到的是不同的 ctx，但共享同一个模块实例。
 */
/**
 * 启动自检：确认宿主的自动压缩是关的。
 *
 * 为什么需要：`cordis.patch.yml` 归 DSH 管，升级或重装可能把它写回默认
 * （`auto: true` + 25% 阈值）。那会跟我们的请求层折叠叠在一起——
 * 同一份历史被两套机制各压一遍，行为不好预测。
 *
 * 只动 `compaction-basic` 的 `auto` 这一个字段（用 `compactionRetries` 定位，
 * 别处同名字段不碰），改前先备份。失败只记账，绝不影响插件启动。
 */
function ensureAutoCompactionOff() {
  try {
    const root = join(homedir(), '.dsh', 'profiles');
    if (!existsSync(root)) return;
    for (const name of readdirSync(root)) {
      const p = join(root, name, 'cordis.patch.yml');
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, 'utf8');
      // 只在 compaction-basic 的 config 里匹配：compactionRetries 后面紧跟的 auto
      // 不用 test()：带 g 的正则 test 会推进 lastIndex，影响后面的 match/replace
      const re = /(compactionRetries:[ \t]*\d+[ \t]*\r?\n[ \t]*auto:[ \t]*)true/g;
      const hits = raw.match(re);
      if (hits === null || hits.length === 0) continue;
      const hit = hits.length;
      const stamp = new Date().toISOString().replace(/[:.]/g, '');
      const bak = `${p}.bak-auto-${stamp}`;
      writeFileSync(bak, raw, 'utf8');
      writeFileSync(p, raw.replace(re, '$1false'), 'utf8');
      recordBoot('auto-compaction', `${name}: 关掉 ${hit} 处 auto（备份 ${bak.split(/[\\/]/).pop()}）`);
    }
  } catch (error) {
    recordBoot('auto-compaction', `自检失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 启动时纠正会话里指向**已删预设**的引用。
 *
 * 为什么需要：自建预设全删后，会话的 `record.rows.agentPreset.val` 还写着旧 id
 * （auto / producer-*），恢复时会报 `Unknown agent preset`。
 * 直接改文件**一次是不够的** —— DSH 运行时内存里仍是旧值，退出时又写回磁盘
 * （实测 16:09~16:10 被回写）。所以每次启动都扫一遍，成本低、幂等。
 *
 * 只改这一个字段、用正则就地替换（不 JSON.stringify 整份），避免破坏宿主格式。
 */
function repairSessionPresets() {
  const dir = join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions');
  if (!existsSync(dir)) return;
  // 这些 id 都是我们删掉的自建预设；standard 是 DSH 内置的合法预设。
  const DEAD = new Set(['auto', 'producer-auto', 'producer-standard', 'producer-ptc', 'producer-minimal', 'producer-cordis']);
  const re = /("agentPreset"\s*:\s*\{[^{}]*?"val"\s*:\s*")([A-Za-z0-9_-]+)(")/g;
  let fixed = 0;
  let backedUp = false;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const p = join(dir, name);
    try {
      const raw = readFileSync(p, 'utf8');
      let changed = false;
      const next = raw.replace(re, (whole, head, val, tail) => {
        if (!DEAD.has(val)) return whole;
        changed = true;
        return head + 'standard' + tail;
      });
      if (!changed) continue;
      if (!backedUp) {
        copyFileSync(p, `${p}.bak-preset-${Date.now()}`);
        backedUp = true;
      }
      writeFileSync(p, next, 'utf8');
      fixed += 1;
    } catch {
      /* 单个会话读不了就跳过，绝不影响启动 */
    }
  }
  if (fixed > 0) recordBoot('session-preset-repair', `纠正 ${fixed} 个会话的已删预设引用 → standard`);
}

let INSPECT_TOOL_OWNER;

/**
 * 让"只让第一个 ctx 注册"这条守卫**对称**：holder 被卸载时必须把位置让出来。
 *
 * 2026-12-06 真机事故：一次启动里 `apply()` 跑了两次（auto-route 改写 profile 补丁
 * → 宿主重载插件树），第二次拿到新 ctx，而所有 `X_OWNER === undefined` 守卫看到
 * "已有实例注册"，于是 10 个工具全部 skipped、旧作用域又已卸载 ——
 * 进程工具表里一个插件工具都没有（`round_note_write`/`delivery_declare`/`quick_ref_read`
 * 全变 unknown tool），而日志只写着 `registered (owner)` / `skipped`，看不出工具已消失。
 *
 * 语义不变：同一张注册表里重复注册同名工具会让它彻底不可见，所以仍然只有
 * **一个** ctx 能注册。这里补的是"那个 ctx 走了就把位置还回来"。
 *
 * 用 getter/setter 包一层 `let` 而不是写成普通赋值：12 个 owner 变量已经散落在
 * apply() 里，逐个加 dispose 监听容易漏；统一由 claim 负责，漏不掉。
 *
 * @param get - 读当前 owner
 * @param set - 写 owner
 * @param ctx - 本次 apply 的上下文
 * @param onRelease - 归还后要知道的（如 compaction 的 wrapped 标记）
 */
/** 已经挂过归还监听的 ctx：同 ctx 重复 apply 时不再堆叠孤儿监听。 */
const RELEASE_HOOKED = new WeakSet();

/**
 * 把 auto-route 本次采纳的路由**即时**补进代理正在用的那张表。
 *
 * 背景（2026-12-06 用户报「GPT 失败」，实测根因）：
 *   代理的路由表来自 `config.contextFold.providers`，在 `startProxy()` 那一刻定死；
 *   而 auto-route 只改写**宿主** profile 里的 baseURL。两者不同步时：
 *   宿主把 gpt 请求送进代理 → 代理查不到这条 → 404 `no proxy route`。
 *   实测对照：直连 `https://api.a6api.vip` 返回 200（密钥有效、模型可用），
 *   经代理 `http://127.0.0.1:18788/shenmigpt/...` 返回 404 —— 那个 provider 彻底不可用。
 *
 * `config` 是**按引用**传给 startProxy 的，`handle()` 每次请求都读它，
 * 所以就地补条目即可让本次运行立刻可用，不必等下次重启。
 *
 * @param cf - `config.contextFold`（与 startProxy 收到的是同一个对象）
 * @param port - 本代理端口
 * @param rep - ensureProviderRoutes 的返回值（含 add / rewrite）
 * @returns {string} 采纳了哪些（给日志）
 */
export function adoptRoutesIntoRuntime(cf, port, rep) {
  if (!cf || typeof cf !== 'object') return '';
  if (cf.providers === null || typeof cf.providers !== 'object') cf.providers = {};
  const done = [];
  // add：新登记的路由（target 是原地址）
  // ⚠️ 2026-12-08 真机事故：用户新增分组后报「API密钥无效」。
  // 取证：凭据库里有该密钥；直连上游是 403（免费分组时段未开放，即密钥本身有效）；
  // 但经代理 401「Invalid token」→ 代理压根没带这把密钥。
  // 根因：这里原来只解构 { id, target }，`{ target }` 把 apiKeyEnv 丢了 ——
  // 于是「文件里写对了」不等于「运行中的代理表里也对了」。
  // 既有测试只验文件（applyPlan），没验运行时（本函数），所以一直全绿。
  for (const { id, target, apiKeyEnv } of rep.add ?? []) {
    if (typeof id !== 'string' || typeof target !== 'string' || target === '') continue;
    if (cf.providers[id] !== undefined) continue;
    cf.providers[id] = typeof apiKeyEnv === 'string' && apiKeyEnv !== ''
      ? { target, apiKeyEnv }
      : { target };
    done.push(id);
  }
  // rewrite：早已指向代理但可能缺 target 的（从 from 还原原地址）
  // ⚠️ 这里新建条目时同样要把 apiKeyEnv 带上（否则端口漂移等场景会重演 401）。
  const keyOf = new Map((rep.keyFix ?? []).map((k) => [k.id, k.apiKeyEnv]));
  for (const { id, from } of rep.rewrite ?? []) {
    if (typeof id !== 'string' || typeof from !== 'string' || from === '') continue;
    if (cf.providers[id] !== undefined) continue;
    const k = keyOf.get(id);
    cf.providers[id] = typeof k === 'string' && k !== '' ? { target: from, apiKeyEnv: k } : { target: from };
    done.push(`${id}(还原)`);
  }
  // apiKeyEnv 缺失也补上：代理转发不带 key 会 401
  for (const { id, apiKeyEnv } of rep.keyFix ?? []) {
    if (typeof id !== 'string' || typeof apiKeyEnv !== 'string' || apiKeyEnv === '') continue;
    const e = cf.providers[id];
    if (!e || typeof e !== 'object' || e.apiKeyEnv === apiKeyEnv) continue;
    e.apiKeyEnv = apiKeyEnv;
    done.push(`${id}(key)`);
  }
  return done.join('；');
}

function ownerReleaser(get, set, onRelease) {
  return (ctx) => {
    if (typeof ctx?.on !== 'function') return;
    // 每个 ctx 只挂一份：同 ctx 重复 apply 时不再堆叠孤儿监听
    // （真机实测第二次 apply 会让监听翻倍，任一触发都把 owner 清空）。
    if (ctx !== null && typeof ctx === 'object') {
      if (RELEASE_HOOKED.has(ctx)) return;
      RELEASE_HOOKED.add(ctx);
    }
    try {
      // ⚠️ 2026-12-13 核对：cordis 3 不再 emit 'dispose'，两处清理全挂死代码。
      const releaseIfOwner = () => {
        // 只在自己仍是 owner 时才清：后注册者已顶替时不能把它的位置也抹掉。
        if (get() !== ctx) return;
        set(undefined);
        try { onRelease?.(); } catch { /* 归还失败不影响卸载 */ }
      };
      if (typeof ctx.effect === 'function') ctx.effect(() => releaseIfOwner);
      else ctx.on('dispose', releaseIfOwner);
    } catch { /* 老宿主没有 on：保持旧行为 */ }
  };
}

/**
 * 取"工具表身份"探针：`ctx.tools.register` 的函数引用。
 *
 * 宿主重建插件树时**复用同一个 ctx 对象**（真机证据见下），但会换掉工具注册表。
 * 拿 `tools.register` 的引用当身份，是当前唯一能分辨"表换了没换"的廉价信号。
 * 拿不到就返回 undefined，调用方退回 ctx 判据。
 */
function ctxToolsProbe(ctx) {
  if (typeof toolsProbeOverride === 'function') return toolsProbeOverride(ctx) || undefined;
  const fn = ctx?.tools?.register;
  return typeof fn === 'function' ? fn : undefined;
}

/** 仅供测试：替换探针，避免测试去造真的宿主对象。null 表示恢复默认。 */
let toolsProbeOverride;
export function setOwnerTargetProbeForTest(fn) {
  toolsProbeOverride = typeof fn === 'function' ? fn : null;
}

/**
 * 每个单例工具上次注册进的那张工具表的身份（`ctx.tools.register` 的函数引用）。
 *
 * 必须放模块级：`claimToolOwner` 的 state 是每次 apply 现造的临时对象，
 * 挂在它上面会在两次 apply 之间丢失（2026-12-06 实测：老回归因此变红）。
 */
const TOOL_TABLE_PROBES = new Map()

/** 仅供测试：直接调用 claimToolOwner（它本身不导出）。 */
export const claimToolOwnerForTest = (state, ctx) => claimToolOwner(state, ctx);

/**
 * 尝试让当前 ctx 成为某个"单例工具"的注册者。
 *
 * ⚠️ 2026-12-06 两次真机事故，判据改过两版，别退回旧版：
 *   ① 最早是"**有没有人注册过**"（`X_OWNER !== undefined` 就跳过）。宿主重组插件树时
 *      **不 dispose 旧 ctx**（证据：`context-fold-proxy skipped（已有实例在 18788）`，
 *      旧代理还活着），于是旧值永远非空，新树工具表一片空白。
 *   ② 改成"**是不是当前这棵树**"（比 ctx）。仍然不够：宿主重载时会**复用同一个 ctx
 *      却重建工具表**（证据：auto-route 改 profile 触发重载，第二次 apply 同一个 ctx
 *      让 10 个工具全跳，而同一轮里不走本判据的 unified-prompt/worker-prompt 又真的
 *      注册了一遍 ⇒ Agent 侧一个插件工具都看不见）。
 *   ③ 现在：比"**上次注册进去的那张表还在不在**"（`ctx.tools.register` 的引用）。
 *      同一张表 → 跳过（同名重复注册会让工具彻底不可见）；
 *      换了表 → 立刻重新注册。
 *
 * @param state - `{ get, set, name, register, label, lastTarget? }`
 *   `name` 是日志里的键；`register` 真要注册时做的事；`label` 失败文案。
 * @param ctx - 本次 apply 的上下文
 * @returns {boolean} 是否真的注册了（false ⇒ 跳过）
 */
function claimToolOwner(state, ctx) {
  const current = state.get();
  // 判据不能只看"是不是同一个 ctx"：真机实测宿主会**复用同一个 ctx 却重建工具表**
  // （2026-12-06 21:30 pid=18820：auto-route 改了 profile 触发重载，第二次 apply 同一个
  //  ctx 再来，10 个工具全被判"本作用域已注册"跳过，而宿主那边注册表是新的 ⇒ Agent
  //  一个插件工具都看不见。同一次里 unified-prompt / worker-prompt 不走这个判据，
  //  又真的注册了一遍 —— 正是"表被重建、ctx 没变"的直接证据）。
  //
  // 所以真正的判据是"**我上次注册进去的那张表还在不在**"：
  //   同一个 `ctx.tools.register` ⇒ 还是原来那张表，同名再注册会让工具彻底不可见 → 跳过；
  //   换了一个 ⇒ 表被重建过，必须重新注册，否则工具永久不可见。
  // 拿不到 `tools.register`（旧宿主 / 测试壳）时退回"是不是同一个 ctx"的老判据。
  const targetProbe = ctxToolsProbe(ctx);
  // ⚠️ 上一次注册进的工具表引用必须存在**模块级**：`claimToolOwner` 的 `state` 参数
  // 是每次 apply 现造的临时对象（`{ get, set, name, register }`），挂在它上面的话
  // 两次 apply 之间就丢了，判据会永远失效（等于退回"每次都注册"，同名冲突又回来）。
  const lastTarget = TOOL_TABLE_PROBES.get(state.name);
  if (current !== undefined && typeof targetProbe !== 'function' && current === ctx) {
    recordBoot(state.name, 'skipped（本作用域已注册）');
    return false;
  }
  if (current !== undefined && typeof targetProbe === 'function' && targetProbe === lastTarget) {
    recordBoot(state.name, 'skipped（本作用域已注册）');
    return false;
  }
  try {
    if (current !== undefined) {
      // 换了作用域、或工具表被重建：旧表已作废，照常注册进新表。
      recordBoot(
        state.name,
        typeof targetProbe !== 'function' || targetProbe === lastTarget
          ? 're-registered（作用域已更换）'
          : 're-registered（工具表已重建）'
      );
    }
    state.register();
    state.set(ctx);
    if (typeof targetProbe === 'function') TOOL_TABLE_PROBES.set(state.name, targetProbe);
    ownerReleaser(state.get, state.set)(ctx);
    if (current === undefined) recordBoot(state.name, 'registered (owner)');
    return true;
  } catch (error) {
    recordBoot(state.name, `FAILED: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    try {
      ctx.logger?.('hard-constraints')?.error?.(`${state.label}注册失败（%s）`,
        error instanceof Error ? error.message : String(error));
    } catch { /* 日志失败不影响任何功能 */ }
    return false;
  }
}


/**
 * 宿主轮号（`turn/start` 的 `data.turn`），键是会话 id。
 *
 * 面板上的 `turn:N` 用的是**宿主轮号**；代理层没法看到 `turn/start`，只能自己数
 * "第几条真用户消息"，数法一改就和面板错位（2026-11-23：代理数到 36、宿主只有 32，
 * 面板凭空多出 4 轮）。所以在 `session/event` 里记下权威轮号，写盘时按它对齐。
 *
 * ⚠️ 必须是**模块级**：`registerRoundNoteTool()` 是模块级函数，它拿到的 `runtime.hostTurnOf`
 * 要读这张表；放在 `apply()` 里时工具一调用就 `HOST_TURN_BY_SID is not defined`
 * （2026-11-23 实测报错），因为那个闭包不在它的作用域链上。
 */
const HOST_TURN_BY_SID = new Map();
/**
 * 会话 → 最近的真实用户消息锚（2026-12-23）。
 *
 * DSH 自己的 `session/event` 流里，`turn/start` 带权威轮号，`user/message` 带
 * 稳定消息 id 与正文；但代理层只拿得到发往上游的 OpenAI wire，而 DSH 的
 * `pi-ai` 序列化会把消息 id 丢掉。所以插件侧把「宿主轮号 + 用户原话内容哈希」
 * 一起记下来交给代理层做对齐：同一句“继续”出现多次也能按最新→最旧逐个归轮。
 * 只记录真实 user（`isRealUser`），失败轮也有锚（有用户消息、没写轮记不影响）。
 */
const ROUND_ANCHORS_BY_SID = new Map();
let ROUND_ANCHORS_LOADED_FILE = '';
const ROUND_ANCHORS_MAX_PER_SID = 512;

function roundAnchorsFilePath() {
  return join(MODES_DIR, 'round-anchors.json');
}

function loadRoundAnchors() {
  const file = roundAnchorsFilePath();
  if (ROUND_ANCHORS_LOADED_FILE === file) return;
  ROUND_ANCHORS_LOADED_FILE = file;
  ROUND_ANCHORS_BY_SID.clear();
  try {
    if (!existsSync(file)) return;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw === null || typeof raw !== 'object') return;
    for (const [sid, rows] of Object.entries(raw)) {
      if (!Array.isArray(rows)) continue;
      const clean = [];
      for (const r of rows) {
        const hostTurn = Number(r?.hostTurn);
        const askKeyValue = typeof r?.askKey === 'string' ? r.askKey : '';
        if (!Number.isInteger(hostTurn) || hostTurn <= 0 || askKeyValue === '') continue;
        clean.push({
          hostTurn,
          askKey: askKeyValue,
          messageId: typeof r?.messageId === 'string' ? r.messageId : '',
          at: Number(r?.at) > 0 ? Number(r.at) : 0,
        });
      }
      if (clean.length > 0) ROUND_ANCHORS_BY_SID.set(canonicalSessionId(sid), clean.slice(-ROUND_ANCHORS_MAX_PER_SID));
    }
  } catch {
    /* 锚文件坏了不影响折叠，退回内容匹配 */
  }
}

function persistRoundAnchors() {
  try {
    mkdirSync(MODES_DIR, { recursive: true });
    const out = {};
    for (const [sid, rows] of ROUND_ANCHORS_BY_SID) out[sid] = rows;
    writeFileSync(roundAnchorsFilePath(), JSON.stringify(out), 'utf8');
  } catch {
    /* 写不进去只在本次进程内用；不能影响对话 */
  }
}

function recordRoundAnchor(sidHint, hostTurn, rawText, messageId = '') {
  try {
    const sid = canonicalSessionId(sidHint);
    const ht = Number(hostTurn);
    if (sid === '' || !Number.isInteger(ht) || ht <= 0) return;
    const askKeyValue = anchorKeyOfText(rawText);
    if (askKeyValue === '') return;
    loadRoundAnchors();
    const rows = ROUND_ANCHORS_BY_SID.get(sid) ?? [];
    const mid = typeof messageId === 'string' ? messageId : '';
    if (mid !== '') {
      const same = rows.find((r) => r.messageId === mid);
      if (same !== undefined) {
        // 同一条 DSH user/message 只属于它第一次到达时的宿主轮；重启后
        // pre-step 再次看到历史消息时，绝不能拿新 hostTurn 覆盖它。
        if (same.hostTurn === ht && same.askKey === askKeyValue) return;
        if (same.hostTurn !== ht) return;
      }
    }
    const last = rows[rows.length - 1];
    if (last && last.hostTurn === ht && last.askKey === askKeyValue) return;
    rows.push({
      hostTurn: ht,
      askKey: askKeyValue,
      messageId: mid,
      at: Date.now(),
    });
    ROUND_ANCHORS_BY_SID.set(sid, rows.slice(-ROUND_ANCHORS_MAX_PER_SID));
    persistRoundAnchors();
    recordBoot('round-anchor', `sid=…${sid.slice(-8)} hostTurn=${ht} key=${askKeyValue}`);
  } catch {
    /* fail-open：锚定失败时折叠退回 ask 匹配 */
  }
}

function roundAnchorInfoFor(sidHint) {
  try {
    const hinted = typeof sidHint === 'string' ? canonicalSessionId(sidHint) : '';
    loadRoundAnchors();
    const sid = hinted !== '' ? hinted : canonicalSessionId(storeCached(MODES_DIR).lastActive ?? '');
    if (sid === '') return { anchors: [], latestHostTurn: 0 };
    const rows = ROUND_ANCHORS_BY_SID.get(sid) ?? [];
    return {
      anchors: rows.slice(-256).reverse().map((r) => ({
        hostTurn: r.hostTurn, askKey: r.askKey, messageId: r.messageId,
      })),
      latestHostTurn: HOST_TURN_BY_SID.get(sid) ?? 0,
    };
  } catch {
    return { anchors: [], latestHostTurn: 0 };
  }
}
/**
 * 会话 → 当轮**用户原话开头**（60 字）。
 *
 * 轮记写盘时一起存下来，页面靠它认轮：轮号有 off-by-one 的历史包袱，
 * 而"这一轮用户说了什么"是唯一的天然对齐键。由 `model-view` 预处理时更新。
 */
const ASK_BY_SID = new Map();
/**
 * 轮记"拦"档的去重表（`会话|轮号|note-ask`）。
 *
 * 为什么按轮：`turn-stopping` 在**流断一次、失败一次**都会再来一遍，
 * 不加去重就会重复 steer，模型收到同一句话好几遍。
 */
const ROUND_NOTE_ASKED = new Set();

/**
 * 同一把去重键**最多 steer 几次**（2026-11-25 用户实测后加）。
 *
 * 为什么需要：旧交付去重表的语义是"问过就放行"，原注释是
 * 「每任务只问一次……不是每次都卡你」。结果就是**模型忽略第一次 steer 后，
 * 回合照样结束**，用户看到的现象是"档位写着拦，我没做也没被拦"。
 *
 * 现在：第一次拦 → 模型继续 → 若仍未满足，turn-stopping 会带同一个键再来一遍，
 * 第二次还拦；第 `max` 次之后才放弃（并留痕）。**不能无限拦**，否则模型卡死收不了尾。
 * `max` 取 2：一次纠正 + 一次兜底，够用且不会把正常交付拖成反复拉扯。
 */
const ASK_COUNT = new Map();
function claimAsk(key, max = 2) {
  try {
    const n = (ASK_COUNT.get(key) ?? 0) + 1;
    if (ASK_COUNT.size > 512) ASK_COUNT.clear();
    if (n > max) return { ok: false, attempt: n };
    ASK_COUNT.set(key, n);
    return { ok: true, attempt: n };
  } catch {
    return { ok: true, attempt: 1 };
  }
}

/**
 * 轮记最近 20 次判定（只读诊断，`GET /roundnotes/debug` 回传）。
 *
 * 为什么要有：这一轮排查花了大量时间在"拦闸到底跑没跑、算出的键是什么"上，
 * 全靠翻 `boot.log` 猜。把判定结果留在内存里，一条请求就能回答"为什么没拦/没显示"。
 * 只存判定与长度，不存整段原话（原话截断 120 字，够定位就够）。
 */
const ROUND_NOTE_TRACE = [];
function traceRoundNote(entry) {
  try {
    ROUND_NOTE_TRACE.push({ at: new Date().toISOString(), ...entry });
    while (ROUND_NOTE_TRACE.length > 20) ROUND_NOTE_TRACE.shift();
  } catch {
    // 诊断代码不许反过来弄坏功能
  }
}

/** 注册过速查读取工具的上下文（幂等守卫，理由同 `INSPECT_TOOL_OWNER`）。 */
let QUICK_REF_TOOL_OWNER;
/**
 * 上一次记进 boot.log 的「宿主提示词段指纹」（`system-prompt/assemble` 钩子用）。
 *
 * 必须声明在模块层：钩子挂在 `ctx.on` 上，而 ctx 可能比 `createRuntime` 活得久；
 * 若声明成 `createRuntime` 里的局部变量，回调执行时作用域已失效 ——
 * 这正是本项目 2026-12-04 出过的 `hostCtx is not defined` 同一类错，
 * 而且会被 `neverThrow` 吞成一行 warn，把整个钩子静默截断。
 */
let lastHostPromptFingerprint = '';
/** 挑段结果变了才记一行（否则每个请求刷屏）。值形如 `on:1` / `off:34`。 */
let lastPickedStamp = '';
/** 注册过轮记写入工具的上下文（同上）。 */
let ROUND_NOTE_TOOL_OWNER;
/** 注册过轮记**读取**工具的上下文（同上）。2026-11-26：轮记按预算移出上下文后，模型靠它回查。 */
let ROUND_NOTE_READ_OWNER;
/**
 * 注册过「交付报备」工具的上下文（同上）。
 *
 * 2026-12-04 用户定：报备从"在正文里写【记录已完成】"改成"调工具声明"。
 * 理由是认字不稳 —— 模型在正文里**引用**这四个字也会被认成声明
 * （实证：一句"你说的【记录已完成】其实并不是真的开头"就被判成已声明）。
 * 工具调用是结构性事件，不会被正文里的引用污染。
 */
let DELIVERY_TOOL_OWNER;
/**
 * 回收站删除工具的注册者（只让第一个实例注册）。
 *
 * 为什么要有这个工具（2026-11-23 用户要求）：宿主**没有**任何删除类工具，
 * 唯一能删文件的是 `pwsh`，而闸门只能按文本匹配 —— 于是"写文档/写脚本时提到删除"
 * 也被一起拦（用户实测多次）。与其让模型绕，不如给它一条正当路径：
 * 一个**只能把东西移进回收站**的工具，参数是可恢复的语义，闸门不必再猜。
 */
let RECYCLE_TOOL_OWNER;

/** 最近记住的活跃会话；只在变化时写盘，避免每条消息都动文件。 */
let LAST_ACTIVE_SESSION = '';
// 后台预热晋升期间的会话事件不应改写 lastActive（installListeners 在独立函数作用域）。
const PREWARM_ACTIVATION_SIDS = new Set();

/**
 * 活动心跳：**模块级**，不是 apply 内的局部量（2026-12-13 真机教训）。
 *
 * 宿主 0.3.0 **不再 emit** `agent/status`（`dsh-agent/src` 里只有类型声明、没有 emit 点），
 * 所以 `ACTIVE_AGENTS` 永远是空集。只靠它判空闲 ⇒ tick 一看见 pending 就立刻关掉正在跑的那一轮。
 * 这里用**实测在工作**的 `session/event`（轮记那条链一直在记它）当心跳：任何会话事件到达
 * 就刷新时间戳，`restart-dsh` 的 `decideRestart` 会因此判忙。
 *
 * ⚠️ 为什么必须是模块级：这两行原来写在 apply 里「自动重启」那个配置块**内部**，
 * 而 `session/event` 的监听器在该块**外部**——块外调用直接 ReferenceError，
 * 实测 pid=9820 刷了 1235 行 `hook-error session/event（轮记收集）: noteActivity is not defined`。
 * 挪到 apply 顶层后又发现监听器所在作用域到底是不是 apply 也说不准，所以干脆提到模块级：
 * 心跳只跟"这个进程有没有活动"有关，本来就不该被某个实例的配置开关决定。
 */
let lastActivityAt = 0;
function noteActivity() { lastActivityAt = Date.now(); }

/**
 * ── 判忙的权威依据：宿主 turn 的**相位** ─────────────────────────────────────
 *
 * 2026-12-14 第三次改判忙。前两次都被真机证伪：
 *   · 第一版靠 `agent/status` 的 running 集合 —— 宿主 0.3.0 起**根本不 emit**，
 *     `ACTIVE_AGENTS` 恒空，于是"有对话在跑"也判成空闲，直接关窗打断对话。
 *   · 第二版靠"任意事件心跳 + 磁盘 mtime" —— 同样不行：`.dshw-turn.json` 在 turn
 *     **结束后**宿主还会写一次（实测 05:24:38，而那一轮 05:23:31 就收尾了），
 *     于是没人对话也被判忙，白等到窗口过期才动手（age=160016ms）。
 *
 * 教训：**mtime 只能证明"刚写过"，证明不了"正在跑"**。要回答"有没有一轮没收尾"，
 * 就得用宿主自己发出的一对事件：
 *   · `agent/pre-step`     每**步**开始（一轮里会触发多次）
 *   · `agent/turn-stopping` 这一轮要收尾了
 * 相位判据 `lastPreStepAt > lastTurnStopAt` ⇒ 有步在跑且还没收尾 ⇒ 忙。
 * 这两个事件今天都在实测触发（boot.log 里 turn-stopping 的钩子一直有执行痕迹）。
 * 悬空风险由 `TURN_STALL_MS`（180 秒）兜底：真的僵死时放行，不至于永远等不到。
 */
let lastPreStepAt = 0;
let lastTurnStopAt = 0;

/**
 * 按会话的 turn 相位：`sid → { preStepAt, turnStopAt }`（2026-12-14）。
 *
 * 为什么不能只有上面那两个全局数：多会话并发时它们互相覆盖——B 轮正在跑、
 * A 轮先收尾写 `lastTurnStopAt`，全局相位就变成"已收尾"⇒ 判忙认为空闲
 * ⇒ 关窗把 B 轮打断。反向也错：A 在跑、B 收尾 ⇒ 全局仍"在跑"⇒ 白等到 180 秒僵死。
 * 所以相位按会话记，聚合判据在 `decideRestart`：「**只要有一个会话
 * preStepAt > turnStopAt 且没僵死**」就算忙。全局那两个数保留，只作兜底。
 *
 * 上限 200 条：会话 id 来自宿主、理论上有限，但异常输入不能把内存撑爆。
 * 超了先丢**已收尾**的最旧条目（那些要么本来就该忘、要么早已过 stallMs）。
 */
const TURN_PHASES = new Map();
const TURN_PHASES_MAX = 200;
let nosidLogged = false;
const SUBAGENT_PHASE_LOGGED = new Set();

/**
 * 判忙只看**主对话**（用户 2026-12-15 定：整个 DSH 里的主对话都算；子代理/后台任务不算）。
 * 子代理的会话 header 带 `origin: 'subagent'`（或 `parentSession`），与 apply 里的
 * `isSubagent()` 同口径——这里放在模块级给 noteTurnPhase 用。
 */
function isSubagentForPhase(agent) {
  const h = agent?.session?.header ?? agent?.agent?.session?.header;
  if (h === null || typeof h !== 'object') return false;
  if (h.origin === 'subagent') return true;
  return h.parentSession !== undefined && h.parentSession !== null;
}

/**
 * 记一次相位。`agent` 可传 agent 本体（`session.id` 或 `id` 都认）。
 *
 * 拿不到 sid 时记到 `'*'`——**绝不静默跳过**：跳过等于让这个会话对判忙隐形，
 * 而那正是"判忙永远空闲、一登记就关窗"那一类 bug 的成因。
 */
function noteTurnPhase(agent, kind, at = Date.now()) {
  // 兼容两种形状：真 agent（`session.id` / `id`），以及作用域载体 `{ agent }`
  // （老宿主 turn-stopping 里 `this.scoped` 就是这种，不认它会全部落到 `'*'`）。
  const raw = agent?.session?.id ?? agent?.id
    ?? agent?.agent?.session?.id ?? agent?.agent?.id;
  const sid = typeof raw === 'string' && raw !== '' ? raw : '*';
  // 子代理不参与判忙：不进 TURN_PHASES、也不写进 turn-state.json（外部脚本据此判空闲）。
  // 主对话在跑时自有自己的 sid 行；子代理在后台跑不该把重启一直卡住（用户口径）。
  if (isSubagentForPhase(agent)) {
    if (!SUBAGENT_PHASE_LOGGED.has(sid) && SUBAGENT_PHASE_LOGGED.size < 64) {
      SUBAGENT_PHASE_LOGGED.add(sid);
      recordBoot('turn-phase', `skip=subagent sid=${sid.slice(-8)}（判忙只看主对话）`);
    }
    return;
  }
  if (sid === '*' && !nosidLogged) {
    nosidLogged = true;
    recordBoot('turn-phase-nosid', '拿不到 sessionId，相位记到 * 行（这是静默失败的前身，只在首次记）');
  }
  let row = TURN_PHASES.get(sid);
  if (row === undefined) {
    row = { preStepAt: 0, turnStopAt: 0 };
    TURN_PHASES.set(sid, row);
  }
  if (kind === 'stop') row.turnStopAt = at;
  else row.preStepAt = at;
  // 兜底相位同步：给"没有 sid 的老路径"与老测试用，语义与以前一致。
  if (kind === 'stop') lastTurnStopAt = at;
  else lastPreStepAt = at;
  if (TURN_PHASES.size > TURN_PHASES_MAX) {
    for (const [key, val] of TURN_PHASES) {
      if (val.preStepAt <= val.turnStopAt) {
        TURN_PHASES.delete(key);
        break;
      }
    }
  }
  writeTurnState(at);
}

/** 把相位表摊成 `decideRestart` 要的数组（tick 与测试共用）。 */
function collectTurnPhases() {
  const out = [];
  for (const [sid, val] of TURN_PHASES) {
    out.push({ sid, preStepAt: val.preStepAt, turnStopAt: val.turnStopAt });
  }
  return out;
}

/**
 * 相位落盘给**外部脚本**读：`turn-state.json`（2026-12-15 真机加）。
 *
 * 真机现场：安装脚本按固定 waitMs 到点就关 DSH —— 那一秒 goal 自动续跑的
 * 第 421 轮正在调工具，整轮被硬截断（session 修复补出 TOOL_OUTCOME_UNKNOWN）。
 * 内存里的相位只有插件自己看得见，外部的 PowerShell worker 读不到 ⇒ 每次相位
 * 变化就写这份小 JSON。判据与 `decideRestart` 同一口径：
 * `preStepAt > turnStopAt` 且距今 < 180000ms ⇒ 有轮在跑，等它收尾再关窗。
 */
function writeTurnState(at = Date.now()) {
  try {
    // 原子写：worker/安装脚本随时在读这份表，写到一半被读到会 JSON 解析失败 → 误判空闲。
    const file = join(MODES_DIR, 'turn-state.json');
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, at, phases: collectTurnPhases() }) + '\n', 'utf8');
    renameSync(tmp, file);
  } catch { /* 只影响外部脚本判空闲，不影响内存相位 */ }
}

/**
 * `agent/disposed` 的相位清理：**只删已经收尾的行**。
 *
 * 为什么不能无条件删（2026-12-14 真机抓到的判忙完全失效）：DSH 的 `agent/disposed`
 * 是**每一步**都触发的（每步重建 agent 作用域），不代表"这一轮收尾"。无条件删会让
 * `pre-step` 刚记下的"在跑"在同步结束时被自己抹掉 ⇒ tick 永远看到空表 ⇒ 中途关窗。
 * 未收尾的行留给 `stallMs` 兜底（最多 180 秒），比中途被打断便宜得多。
 */
function pruneTurnPhaseRow(sid) {
  const row = TURN_PHASES.get(sid);
  if (row === undefined || row.preStepAt > row.turnStopAt) return false;
  TURN_PHASES.delete(sid);
  writeTurnState();
  return true;
}

/**
 * 测试钩子（生产代码不调）：让 `test/turn-phase-dispose.mjs` 能复现
 * 「pre-step → agent/disposed → tick 判忙」这条真机序列，不必起宿主。
 * 复用的是生产函数本体（`noteTurnPhase`／`pruneTurnPhaseRow`／`collectTurnPhases`），
 * 不是另写一份影子实现——否则测的是影子、漏的是本体。
 */
export const __turnPhaseTest = {
  note: (sid, kind, at) => noteTurnPhase({ session: { id: sid } }, kind, at),
  // 加一个能传整个 agent 形状的入口：测试子代理相位必须被跳过（判忙只看主对话）
  noteAgent: (agent, kind, at) => noteTurnPhase(agent, kind, at),
  list: () => collectTurnPhases(),
  prune: (sid) => pruneTurnPhaseRow(sid),
  reset: () => {
    TURN_PHASES.clear();
    lastPreStepAt = 0;
    lastTurnStopAt = 0;
    nosidLogged = true;
    writeTurnState();
  },
};

/**
 * 本进程真正开始的时刻（用于判断"这条待办是不是**上一个进程**留下的"）。
 *
 * ⚠️ 2026-12-14 真机现场（误杀）：08:42:57 在**本进程内**登记了重启（`delaySeconds=60`），
 * 60 秒后 tick 却打出 `restart: 作废跨重启待办（登记 at=00:42:57.080Z 早于本进程启动）`
 * —— 登记明明晚于进程启动 40 秒。根因是基准取了**模块求值时刻**：模块一旦被二次求值
 * （宿主重建作用域 / 同一份代码被两个入口各自 import），`Date.now()` 就会取到"更晚"的值，
 * 于是"本进程启动"越来越晚，把本进程刚写下的待办判成旧进程遗留，直接作废掉 ——
 * 用户登记的重启就这样静默消失（`restart-pending.json` 不在了，也没有 fire）。
 *
 * 修法两条（任一条都能挡住，叠起来更安全）：
 *   ① 基准改用**进程真实启动时刻**：`now - process.uptime()`。uptime 由宿主维护，
 *      与"模块被求值几次"完全无关，是这台进程自己的事实。
 *   ② 冻结进 `globalThis`，同一进程内无论求值几次都取同一个值。
 */
const PROCESS_STARTED_AT = (() => {
  const frozen = globalThis.__DHC_PROCESS_STARTED_AT;
  if (typeof frozen === 'number' && Number.isFinite(frozen) && frozen > 0) return frozen;
  const uptimeMs = Math.round(Number(process.uptime?.() ?? 0) * 1000);
  const started = Date.now() - (Number.isFinite(uptimeMs) && uptimeMs > 0 ? uptimeMs : 0);
  try { globalThis.__DHC_PROCESS_STARTED_AT = started; } catch { /* 冻结失败就每进程各算一次 */ }
  return started;
})();

/**
 * 插件自己的数据目录：档位文件与 boot.log 同层。闸门与设置路由共用它。
 *
 * 用 `let` 是为了**可测**：档位换算会读这个目录下的 `session-modes.json`，
 * 如果测试跟着读用户真实配置，断言就会随用户开关漂移（今天就踩了：
 * 用户把 `language`/`memory` 关了，六条测试莫名其妙全红）。
 * 测试通过 `setModesDir(tmp)` 指向临时目录即可隔离。
 */
let MODES_DIR = join(homedir(), '.dsh', 'plugin-data', 'hard-constraints');

/** 仅供测试：改档位目录（传空则回默认）。 */
export function setModesDir(dir) {
  MODES_DIR = typeof dir === 'string' && dir !== ''
    ? dir
    : join(homedir(), '.dsh', 'plugin-data', 'hard-constraints');
}

/**
 * 磁盘侧「这个宿主还在活动」的证据 —— 内存心跳的**兜底**（2026-12-14 真机第二轮）。
 *
 * 为什么必须有第二路（用户口径：「重启还打断了上一轮对话」）：
 * 上一轮把判忙改成只看 `session/event` 的内存心跳，结果 `noteActivity` 写在块内作用域里、
 * 每调必抛 ⇒ `lastActivityAt` 恒为 0 ⇒ 判忙认为"这进程从没活动过" ⇒ 一登记就立刻关窗。
 * **安全阀的输入不能只有插件自己的内存状态**：插件自身出 bug 就等于把刹车拆了。
 *
 * 这里取的是几个与"有会话在跑"强相关、且不会被插件自己乱写的文件里最新的 mtime：
 *   ① `~/.dsh/.dshw-turn.json` —— **宿主自己写的**轮号文件，每轮刷新，纯外部证据；
 *   ② `cache-usage.jsonl` —— 本插件每步追加，有会话步就一定动；
 *   ③ `round-notes.json` —— 每轮写一次。
 * 故意**不含** boot.log（tick 自己就在写它，算进来等于永远判忙）。
 *
 * 性能：tick 每 2 秒跑一次，没必要每次都 stat 三个文件 —— 缓存 3 秒。
 *
 * @param {number} [now] 当前毫秒（测试可注入）。
 * @returns {number} 最近活动时刻（0＝全都读不到，此时退回纯内存心跳）
 */
function readDiskBeatAt(now = Date.now()) {
  if (diskBeatCacheAt !== 0 && now - diskBeatCacheAt < 3000) return diskBeatCacheValue;
  diskBeatCacheAt = now;
  let best = 0;
  const bump = (file) => {
    try {
      const st = statSync(file);
      if (st.mtimeMs > best) best = st.mtimeMs;
    } catch { /* 文件不存在：跳过这一路 */ }
  };
  try {
    const dshHome = join(homedir(), '.dsh');
    bump(join(dshHome, '.dshw-turn.json'));
    bump(join(MODES_DIR, 'cache-usage.jsonl'));
    bump(join(MODES_DIR, 'round-notes.json'));
  } catch { /* 全读不到就当没有证据：退回内存心跳 */ }
  diskBeatCacheValue = best;
  return best;
}
let diskBeatCacheAt = 0;
let diskBeatCacheValue = 0;

/**
 * 设置文件的实际路径。
 *
 * 生产：固定是 `~/.dsh/plugin-data/hard-constraints/worker-settings.json`。
 * 测试：用 `DHC_WORKER_SETTINGS` 指到别处（通常是**不存在的路径**→ 回落 schema 默认值）。
 *
 * 为什么需要这个口子（2026-11-27 真机教训）：`apply()` 开头就用**真实路径**读设置并写回
 * `rawConfig`，于是用户在设置页关掉子智能体后，`smoke`/`worker-routes` 里"七个提示段"
 * 的断言会因为**读了用户环境**而变红 —— 红的是环境，不是代码。测试必须能隔离掉它。
 * 走环境变量而不是 config 键，是因为 `normalizeConfig` 只认 schema 里的键、会把它过滤掉。
 */
function workerSettingsFile(rawConfig) {
  const fromConfig = isPlainObject(rawConfig) ? rawConfig.workerSettingsPath : undefined;
  if (typeof fromConfig === 'string' && fromConfig !== '') return fromConfig;
  const fromEnv = process.env.DHC_WORKER_SETTINGS;
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv;
  return WORKER_SETTINGS_PATH;
}

/** 新子代理系统（两档）的设置文件路径；测试用 DHC_SUBAGENT_SETTINGS 隔离。 */
function subagentSettingsFile(rawConfig) {
  const fromConfig = isPlainObject(rawConfig) ? rawConfig.subagentSettingsPath : undefined;
  if (typeof fromConfig === 'string' && fromConfig !== '') return fromConfig;
  const fromEnv = process.env.DHC_SUBAGENT_SETTINGS;
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv;
  return SUBAGENT_SETTINGS_PATH;
}

export function apply(ctx, rawConfig) {
  // 落盘的子智能体偏好优先于 schema 默认值（用户选过的模型，重启后不许丢）。
  try {
    applyWorkerSettings(rawConfig, readWorkerSettings(workerSettingsFile(rawConfig)));
  } catch (error) {
    recordBoot('worker-settings', '读设置失败（用默认值继续）：' + (error instanceof Error ? error.message : String(error)));
  }
  /**
   * 宿主轮号（`turn/start` 的 `data.turn`），键是会话 id。
   *
   * 面板上的 `turn:N` 用的是**宿主轮号**；代理层没法看到 `turn/start`，只能自己数
   * "第几条真用户消息"，数法一改就和面板错位（2026-11-23：代理数到 36、宿主只有 32，
   * 面板凭空多出 4 轮）。所以在 `session/event` 里记下权威轮号，写盘时按它对齐。
   */
  const config = normalizeConfig(isPlainObject(rawConfig) ? rawConfig : {});
  if (config.enabled === false) {
    ctx.logger?.('hard-constraints')?.info?.('插件已通过 config.enabled=false 关闭，未注册任何约束');
    return;
  }

  // 只有真正装载进宿主的运行时才可以继承并落盘；测试/探针默认不写用户数据。
  const runtime = createRuntime(config, { inheritModes: true });
  recordBoot('apply-start', `enabled=${config.enabled} registerInspectTool=${config.registerInspectTool}`);
  try {
    const governor = startCpuGovernor({ log: (line) => recordBoot('cpu-governor', line) });
    recordBoot('cpu-governor', governor.started
      ? `policy=${governor.reused ? 'reused' : 'started'} root=${process.ppid}`
      : `skipped reason=${governor.why}`);
  } catch (e) {
    recordBoot('cpu-governor', `skipped reason=exception ${String(e?.message ?? e).slice(0, 120)}`);
  }
  // 重启判定（2026-12-10 用户提出）：**在新进程启动这一下**就把「上一轮重启成没成」算出来写盘，
  // 下一轮由 `restart-verdict` 提示段播报一次。为什么必须在这里算：旧进程算的时候重启还没发生，
  // 它只能猜"应该成功了" —— 2026-12-09 就是这么把没重启报成「已自动重启」的。
  try {
    const verdict = judgeAndStoreRestart();
    if (verdict && verdict.headline) {
      recordBoot('restart-verdict', `${verdict.status} ${verdict.headline}`.slice(0, 300));
    }
  } catch (error) {
    recordBoot('restart-verdict', `FAILED: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
  }
  // 防托盘/后台降级：Chromium 隐藏窗口后会把 renderer 降为 Idle+EcoQoS，回来卡几秒。
  // 独立原生小进程只把 DSH 树里的低优先级/EcoQoS 还原，不动亲和性；失败一律放行。
  try {
    const keeper = startProcessKeeper({ log: (line) => recordBoot('process-keeper', line) });
    recordBoot('process-keeper', keeper.started
      ? `policy=${keeper.reused ? 'reused' : 'started'} root=${process.ppid}`
      : `skipped reason=${keeper.why}`);
  } catch (e) {
    recordBoot('process-keeper', `skipped reason=exception ${String(e?.message ?? e).slice(0, 120)}`);
  }

  // 任务结束提示音（2026-12-17 用户要求：从 dsh-whale-widget 只并入音效）：
  // 每次**主会话** turn/end 推一个 seq，客户端轮询到 seq 涨了就响；只对登记重启的那个会话不推
  // （whale 原来连「登记重启后那轮」也响，用户误以为任务已完成）。判定与竞态防线见 task-end-sound.js。
  // 对话完成邮件（2026-12-18）：与提示音共用同一次放行判定。收件邮箱是全局设置，
  // 留空不排队；发信失败只进 boot.log，不影响宿主事件。会话标题优先问宿主 title 服务，
  // 拿不到就用本轮 session/title 事件缓存，最后回退「未命名对话」。
  // 2026-12-21：声音不再靠后台页面的定时器。DSH Desktop 托盘隐藏/最小化会节流页面；
  // 宿主进程直接开隐藏的原生播放器，窗口不可见也照常出声。页面只收 audioOwner 更新基线。
  let nativeSound;
  try {
    nativeSound = createNativeSoundPlayer({ log: (line) => recordBoot('native-sound', line) });
    recordBoot('native-sound', `mode=${nativeSound.ownsPlayback ? 'host' : 'client'} backend=${nativeSound.backend}`);
  } catch (error) {
    nativeSound = { ownsPlayback: false, backend: 'unavailable', play: () => ({ accepted: false, reason: 'unavailable' }) };
    recordBoot('native-sound', `init failed, renderer fallback: ${error instanceof Error ? error.message : String(error)}`);
  }
  const completionTitles = new Map();
  // 2026-12-29：邮件正文。按会话旁听 session/event 记「最后一段正文」与「被闸门拦前那段」，
  // 完成邮件/询问邮件都把具体内容放进正文（提示句仍是主题，也是正文首行）。
  const completionBodies = createMailBodyTracker();
  const completionMailer = createCompletionMailer({
    readEmail: () => readNotifyEmail(MODES_DIR),
    // 默认只走自己的 QQ 邮箱授权码 SMTP 直发；缺码明确失败、不偷偷回退。FormSubmit 只有用户
    // 显式选了 formsubmit 才走，并始终是单次投递（回执不明不重发）。每次现读设置，无需重启。
    sendMail: createNotifySender({ dataDir: MODES_DIR }),
    log: (line) => recordBoot('task-end-mail', line),
  });
  const titleForSession = (session, sid) => {
    try {
      const svc = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined;
      const snap = svc && typeof svc.get === 'function' ? svc.get(session) : undefined;
      const fromService = typeof snap === 'string' ? snap : snap?.title;
      if (typeof fromService === 'string' && fromService.trim() !== '') {
        if (sid !== '') completionTitles.set(sid, fromService);
        return fromService;
      }
    } catch { /* 标题服务缺席/异常时退回事件缓存 */ }
    return (sid !== '' && completionTitles.get(sid)) || '';
  };
  const taskEndSound = createTaskEndSoundTracker({
    isRestartPending: () => {
      const pending = readPending();
      if (pending === null || typeof pending !== 'object') return false;
      const at = Number(pending.at);
      if (!Number.isFinite(at) || at <= 0) return false;
      return !isStalePending(pending, PROCESS_STARTED_AT);
    },
    log: (line) => recordBoot('task-end-sound', line),
    onComplete: ({ sid, session }) => {
      try {
        nativeSound.play('task-end', { sid });
      } catch (error) {
        recordBoot('native-sound', `play throw kind=task-end: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const title = titleForSession(session, sid);
        const body = completionBodies.bodyFor(sid);
        // 不 await：http 发信可能几秒+重试，绝不能拖住宿主 turn/end 分发。
        completionMailer.notify({ sid, title, body }).catch((error) => {
          recordBoot('task-end-mail', `notify failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      } catch (error) {
        recordBoot('task-end-mail', `enqueue failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });
  // 启动注册入口（restart_dsh 的 execute 里调用；单测若传精简 runtime，可选链会跳过）。
  runtime.noteRestartRegistered = (sid) => taskEndSound.noteRestartRegistered(sid);
  // 监听器自己兜底：neverThrow 在 installListeners 里才定义，apply 这层拿不到它；
  // 提示音是附加品，监听器抛错绝不能变成宿主 hook-error 甚至打断事件分发。
  const onTaskEndSoundEvent = (eventName, handle) => {
    try {
      ctx.on(eventName, (...args) => {
        try {
          handle(...args);
        } catch (error) {
          try { recordBoot('task-end-sound', `listener(${eventName}) error: ${error instanceof Error ? error.message : String(error)}`); } catch { /* 忽略 */ }
        }
      });
    } catch (error) {
      try { recordBoot('task-end-sound', `listener(${eventName}) register FAILED: ${error instanceof Error ? error.message : String(error)}`); } catch { /* 忽略 */ }
    }
  };
  onTaskEndSoundEvent('session/event', (session, event) => {
    const bodySid = canonicalSessionId(session?.id ?? session?.sessionId ?? session?.session?.id ?? '');
    if (bodySid !== '') completionBodies.noteEvent(bodySid, event);
    if (event?.type === 'session/title') {
      const sid = canonicalSessionId(session?.id ?? session?.sessionId ?? session?.session?.id ?? '');
      const title = typeof event.data?.title === 'string' ? event.data.title : '';
      if (sid !== '' && title.trim() !== '') {
        if (completionTitles.size >= 200 && !completionTitles.has(sid)) {
          completionTitles.delete(completionTitles.keys().next().value);
        }
        completionTitles.set(sid, title);
      }
    }
    taskEndSound.noteSessionEvent(session, event);
  });
  onTaskEndSoundEvent('subagent/start', (info) => taskEndSound.noteSubagent(info));
  onTaskEndSoundEvent('subagent/end', (info) => taskEndSound.noteSubagent(info));
  recordBoot('task-end-sound', 'listeners ok（无登记重启的主会话 turn/end 才响）');

  // 询问用户提醒（2026-12-20）：挂在宿主真正派发人工问题的 waterfall 最外层。
  // 只有下游回答仍在等待（不是同步/立即自动回答或失败）才推进 askSeq 并发邮件；
  // 原样返回下游 Promise/异常，提问流程不因提醒出任何偏差。
  const questionTap = createUserQuestionTap({
    log: (line) => recordBoot('user-question-alert', line),
    onAsk: (request) => {
      const session = request?.agent?.session;
      if (!session || typeof session !== 'object') return;
      const sid = canonicalSessionId(session.id ?? session.sessionId ?? '');
      const title = titleForSession(session, sid);
      const body = formatQuestionBody(request?.questions);
      const askSeq = taskEndSound.noteUserQuestion({ sid });
      try {
        nativeSound.play('question', { sid });
      } catch (error) {
        recordBoot('native-sound', `play throw kind=question: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const pending = completionMailer.notify({ kind: 'question', sid, title, body });
        if (pending && typeof pending.catch === 'function') {
          pending.catch((error) => recordBoot('task-end-mail', `question notify failed: ${error instanceof Error ? error.message : String(error)}`));
        }
      } catch (error) {
        recordBoot('task-end-mail', `question enqueue failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      recordBoot('user-question-alert', `armed askSeq=${askSeq} sid=${sid.slice(-8) || '(none)'} title=${JSON.stringify(cleanConversationTitle(title))}`);
    },
  });
  try {
    ctx.on('user-questions/request', questionTap, { prepend: true });
    recordBoot('user-question-alert', 'listener ok（等待人工回答才响铃/发邮件）');
  } catch (error) {
    recordBoot('user-question-alert', `listener register FAILED: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 旧历史空闲预加载（2026-12-21）：页面在「当前会话已经装好」之后才报告侧栏展开状态；
  // Host 用 DSH 自己的 sessionQuery.observeSession 预热整份 prepared 缓存并保留 lease。
  // 这是附加优化：没有可用服务、CPU 忙或任何一项失败都只是少一次预热，绝不碰活跃会话。
  // 观测钩子：只包一层计时/命中日志，不改 DSH 的 cache 或行为。用真正调用方的
  // observeSession 记录 source=prepared/live 与耗时，事后能区分“缓存没命中”与
  // “缓存命中但页面渲染慢”，也能看到预热后实际打开是否吃到了 prepared。
  let observeProbeInstalled = false;
  const ensureObserveProbe = (query) => {
    if (observeProbeInstalled || !query || typeof query.observeSession !== 'function') return;
    if (query.__dhcObserveProbeInstalled === true) { observeProbeInstalled = true; return; }
    try {
      const original = query.observeSession.bind(query);
      const wrapped = async (sid, options) => {
        const startedAt = Date.now();
        const tag = options && typeof options.__dhcTag === 'string' ? options.__dhcTag : 'caller';
        const mode = options && typeof options.projectionMode === 'string' ? options.projectionMode : 'all';
        // 点击与悬停预热撞车（2026-12-30）：先等在途的那次预热落进 prepared 缓存，
        // 再走原调用 —— 否则同一次打开会并发做两份整文件冷读。
        if (tag === 'caller') {
          const key = String(sid ?? '');
          const inflight = hintInflight.get(key) ?? hintInflight.get(key.replace(/^session-/, ''));
          if (inflight !== undefined) {
            try { await inflight; } catch { /* 预热失败照常走原路径 */ }
          }
        }
        try {
          const observation = await original(sid, options);
          let events = 0;
          try { events = observation && observation.events ? observation.events.length : 0 } catch { events = 0; }
          const elapsedMs = Math.max(0, Date.now() - startedAt);
          if (tag !== 'caller' || mode !== 'none' || elapsedMs >= 30) {
            recordBoot('history-observe', `${tag} sid=${String(sid).slice(-8)} source=${observation && observation.source ? observation.source : '?'} elapsedMs=${elapsedMs} mode=${mode} events=${events}`);
          }
          return observation;
        } catch (error) {
          recordBoot('history-observe', `ERROR ${tag} sid=${String(sid).slice(-8)} elapsedMs=${Math.max(0, Date.now() - startedAt)} code=${error && error.code ? error.code : '?'} message=${String(error && error.message ? error.message : error).slice(0, 140)}`);
          throw error;
        }
      };
      query.observeSession = wrapped;
      try { query.__dhcObserveProbeInstalled = true } catch { /* 冻结对象时下一项仍可走 */ }
      observeProbeInstalled = true;
      const restore = () => {
        try {
          if (query.observeSession === wrapped) query.observeSession = original;
          if (query.__dhcObserveProbeInstalled === true) query.__dhcObserveProbeInstalled = false;
        } catch { /* ignore */ }
      };
      if (typeof ctx.effect === 'function') {
        try { ctx.effect(() => restore); } catch { /* 没有 effect 时监听失败只影响清理 */ }
      }
    } catch (error) {
      recordBoot('history-observe', `probe install failed: ${String(error && error.message ? error.message : error).slice(0, 120)}`);
    }
  };

  const observeStoredSession = async (sid, { signal, tag }) => {
    const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
    if (!query || typeof query.observeSession !== 'function') {
      const error = new Error('sessionQuery unavailable');
      error.code = 'NO_SESSION_QUERY';
      throw error;
    }
    ensureObserveProbe(query);
    return query.observeSession(sid, { signal, projectionMode: 'all', __dhcTag: tag || 'caller' });
  };

  // ── 侧栏悬停预热（2026-12-30）──────────────────────────────────────
  // 用户反馈：预加载完成的会话切换是「瞬间进入」（history-observe caller source=live 0ms），
  // 但还没被预加载到的会话一点就弹「载入历史…」—— Host 要整份冷读（zstd 全文解码＋校验＋
  // 投影；123MB 会话离线实测 4s 上下），明明页面只要最近几轮。
  // 做法：指针停在侧栏某条会话上（哪怕只 80ms）就先替它预热，等真点下去时多半已经
  // prepared 命中（几毫秒）；点得比预热还快时，观察钩子会先等在途的这次预热落进缓存，
  // 避免同一会话并发冷读两份。
  const hintInflight = new Map();
  const hintWarmSession = (sidRaw) => {
    // 注意：DSH 的 Session id 本身就带 `session-` 前缀（session 事件 header 里
    // `"id":"session-821b..."`），不能像我们自己的 canonicalSessionId 那样剥掉。
    const sid = String(sidRaw ?? '');
    if (sid === '') return false;
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
    if (sessions && typeof sessions.get === 'function' && sessions.get(sid) !== undefined) return false;
    if (hintInflight.has(sid)) return true;
    const job = (async () => {
      try {
        const observation = await observeStoredSession(sid, { tag: 'hover' });
        try { if (observation && typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose](); } catch { /* 归还失败无碍 */ }
      } catch (error) {
        recordBoot('history-prewarm', `hint-warm失败 sid=${sid.slice(-8)} ${String(error?.message ?? error).slice(0, 120)}`);
      } finally {
        hintInflight.delete(sid);
      }
    })();
    hintInflight.set(sid, job);
    return true;
  };
  const historyPrewarm = createHistoryPrewarmController({
    measure: async (sid, { signal }) => {
      const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined;
      if (!persistence || typeof persistence.stat !== 'function') return {};
      const snapshot = await persistence.stat(sid, signal === undefined ? undefined : { signal });
      if (!snapshot) return { missing: true };
      return { sizeBytes: snapshot.sizeBytes, eventCount: snapshot.eventCount, revision: snapshot.revision };
    },
    prefetch: (sid, options) => observeStoredSession(sid, { ...options, tag: 'prefetch' }),
    // 每个刚预热好的会话再用同一公开入口取一次：日志里的 reusedSource=prepared 是缓存真的可复用的实机证据。
    verifyReuse: (sid, options) => observeStoredSession(sid, { ...options, tag: 'verify' }),
    // 复刻“进入一次”：页面打开冷会话时 Host 会把它晋升为 live Agent，之后再次进入无需再冷读。
    // 这里只晋升已预热成功且仍排在计划里的项，次数/字节预算在控制器里，失败保留 prepared 缓存。
    activate: process.env.DHC_PREWARM_ACTIVATE === 'off' ? undefined : async (sid, { signal }) => {
      if (signal && signal.aborted) return false;
      const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined;
      if (!controller || typeof controller.resolveAgent !== 'function') {
        const error = new Error('sessionController unavailable');
        error.code = 'NO_SESSION_CONTROLLER';
        throw error;
      }
      // 后台晋升可能让 32GB 机器在已有大对话常驻时吃紧：可用物理内存过低就跳过，
      // 已经钉住的 prepared 条目仍然保留，只少做“常驻 Agent”这一步。
      try {
        const freeBytes = Number(freemem());
        // 晋升大历史会短时占内存（但会比长期钉着 prepared 的重复事件数组更省）；
        // 留足系统余量，低于 1GiB 可用物理内存就先不升，保留 prepared 等冷却重试。
        if (Number.isFinite(freeBytes) && freeBytes < 1024 * 1024 * 1024) {
          const error = new Error(`free memory too low (${Math.round(freeBytes / 1048576)}MB)`);
          error.code = 'LOW_MEMORY';
          throw error;
        }
      } catch (error) {
        if (error && error.code === 'LOW_MEMORY') throw error;
      }
      PREWARM_ACTIVATION_SIDS.add(sid);
      let result;
      try {
        result = await controller.resolveAgent(sid);
      } finally {
        PREWARM_ACTIVATION_SIDS.delete(sid);
      }
      if (result && result.error) {
        const error = new Error(result.error.message || String(result.error));
        error.code = result.error.code || 'ACTIVATE_FAILED';
        throw error;
      }
      if (!result || !result.agent) {
        const error = new Error('resolveAgent returned no live agent');
        error.code = 'ACTIVATE_NO_AGENT';
        throw error;
      }
      return true;
    },
    isLive: (sid) => {
      const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
      return Boolean(sessions && typeof sessions.get === 'function' && sessions.get(sid) !== undefined);
    },
    log: (line) => recordBoot('history-prewarm', line),
  });
  runtime.historyPrewarm = historyPrewarm;

  // ── 事件驱动唤醒（2026-12-12 用户定）──
  //
  // 顺序：旧进程登记重启时把「唤醒请求单」写到磁盘 → worker 关旧起新 → **新进程就是这里**，
  // 读到那张单子就**立刻**排一条 5 秒后的唤醒，然后标记已消费。
  // 为什么这么改：原来唤醒是 tick 动手时排的固定闹钟（45 秒 = 关窗 20s + 启动 25s 预算），
  // 机械盘冷启动、杀软扫描、开机抢 CPU 时不够 —— 唤醒到点宿主还没起来，轻则晚到、重则静默消失。
  // 事件驱动把"排唤醒"这一步挪到"新进程真的跑起来了"之后，物理上不可能太早。
  //
  // 延后 3 秒排：apply 阶段拿 `schedule` 服务可能还没注册好（同下面 L0 探针的理由），
  // 直接排会拿到"拿不到服务"的假失败，那张单子就被白白消费掉了。
  try {
    const req = readWakeRequest();
    if (req && !req.consumed && wakeRequestFresh(req)) {
      const timer = setTimeout(() => {
        void (async () => {
          const sidRaw = String(req.sid ?? '')
          // 先把单子标记已消费再排：宁可这次排失败、兜底闹钟还在，也不要下次启动又排一遍。
          clearWakeRequest()
          if (sidRaw === '') {
            recordBoot('wake-event', '跳过：请求单里没有会话 id，兜底闹钟会接手')
            return
          }
          const sched = typeof ctx.get === 'function' ? ctx.get('schedule') : undefined
          if (!sched || typeof sched.create !== 'function') {
            recordBoot('wake-event', '跳过：拿不到 schedule 服务，兜底闹钟会接手')
            return
          }
          const candidates = [`session-${sidRaw}`, sidRaw].filter((v, i, a) => v && a.indexOf(v) === i)
          for (const candidate of candidates) {
            try {
              const task = await sched.create({
                title: 'DSH 已重启 · 继续本对话（事件驱动）',
                prompt: `${wakePrompt({ reason: req.reason, at: req.at })}\n（这条是事件驱动唤醒：新进程起来后自己排的，不是固定闹钟。）`,
                timing: { kind: 'after', after_seconds: 5 },
                target: { kind: 'session', sessionId: candidate },
              }, candidate)
              recordBoot('wake-event', `已排 5 秒唤醒 id=${String(task?.id ?? '')} sid=${candidate}`)
              // 事件唤醒排上了 → 把那条 120 秒兜底删掉，免得你收到两条"已到点"。
              // 删不掉也不致命（兜底那条自带"请忽略"文案），所以只记日志。
              const fbId = String(req.fallbackTaskId ?? '')
              const newId = String(task?.id ?? '')
              if (fbId !== '' && typeof sched.edit === 'function') {
                try {
                  // 第二个参数是 actorSessionId（Service 签名是 edit(request, actorSessionId, signal)）。
                  // 不传的话 queueNotification(current, undefined, 'deleted') 可能抛错——而 tasks.delete
                  // 已经执行了，于是日志会误报"没删掉"，实际已经删掉（排障时会看反）。
                  await sched.edit({ id: fbId, action: 'delete' }, candidate)
                  recordBoot('wake-event', `已删兜底闹钟 id=${fbId}`)
                } catch (e) {
                  recordBoot('wake-event', `兜底闹钟没删掉（不影响，它会自带忽略文案）id=${fbId}: ${String(e?.message ?? e).slice(0, 120)}`)
                }
              } else if (typeof sched.list === 'function') {
                // 自愈：旧版本登记时兜底还没 id，请求单里 fallbackTaskId 是空的——
                // 只认 id 就永远删不掉，于是你每次重启都会收到两条"已到点"（2026-12-12 实测）。
                // 这时主动扫一遍 active 任务，把「同会话 + 标题是本工具排的重启唤醒 + 不是刚排的这条」删掉。
                try {
                  const page = await sched.list({ active: true })
                  const items = Array.isArray(page?.items) ? page.items : []
                  const stale = items.filter((t) => {
                    const tid = String(t?.id ?? '')
                    if (tid === '' || tid === newId) return false
                    if (!String(t?.title ?? '').includes('DSH 已重启 · 继续本对话')) return false
                    if (String(t?.title ?? '').includes('事件驱动')) return false
                    const tsid = String(t?.target?.sessionId ?? '')
                    return tsid === '' || tsid === candidate
                  })
                  for (const t of stale) {
                    try {
                      await sched.edit({ id: String(t.id), action: 'delete' }, candidate)
                      recordBoot('wake-event', `自愈删除遗留兜底 id=${String(t.id)}`)
                    } catch (e) {
                      recordBoot('wake-event', `自愈删除失败 id=${String(t.id)}: ${String(e?.message ?? e).slice(0, 100)}`)
                    }
                  }
                  if (stale.length === 0) recordBoot('wake-event', '没有遗留兜底任务（正常）')
                } catch (e) {
                  recordBoot('wake-event', `自愈扫任务失败（不影响唤醒）: ${String(e?.message ?? e).slice(0, 120)}`)
                }
              }
              return
            } catch (e) {
              recordBoot('wake-event', `排失败 ${candidate}: ${String(e?.message ?? e).slice(0, 160)}`)
            }
          }
        })()
      }, 3000)
      timer?.unref?.()
    } else if (req && !req.consumed && !wakeRequestFresh(req)) {
      // 陈旧单子必须清掉：否则它会一直躺在那里，下次启动被误当成本次重启的意图。
      clearWakeRequest()
      recordBoot('wake-event', '清掉一张过期的唤醒请求单（超过 10 分钟）')
    }
  } catch (error) {
    recordBoot('wake-event', `读请求单失败（不影响启动）：${String(error?.message ?? error).slice(0, 200)}`)
  }

  // L0 探针（只读，设计见 lib/worker-capabilities.js 与 30 号叶子）：
  // 多模型协同整套功能都压在 `ctx.subagents` 上，而我们对它有 5 条推断。这里每次启动问一遍，
  // 结果进 boot.log。**不建子代理、不发模型请求、不改配置**。
  // 延后 2s：本插件挂在 profile 根，apply 早于 `subagents` 服务注册，立刻问会问出"拿不到"的假结论。
  try {
    const timer = setTimeout(() => {
      fireAndForget('P0 探针', probeWorkerCapabilities(ctx, recordBoot));
    }, 2000);
    timer?.unref?.();
  } catch {
    /* 探针本身失败绝不能影响插件装载 */
  }

  // ① 常驻提示段：紧跟在工具说明之后（order 6000），属于“行为前置约束”。
  //
  // ⚠️ 位置修正（2026-11-23）：这原来是 **700**，而宿主的工具说明是 1000–3000、
  // `TOOLS_SDK` 5000 —— 也就是它排在**所有工具说明之前**，离模型"正在动手"那一刻最远。
  // 铁律里最要紧的几条（归档、删除、记录）恰好是"动手时才用得上"的，放那么前等于放弃。
  // 现在挪到 6000：仍在 `DELIVERABLE_FILE_REFERENCES`(9000) 之前、工具说明之后，
  // 既跟着工具说明走，又不会被"交付文件清单"那类末尾段落挤掉。
  //
  // ⚠️ 这个 `text` 回调**每次请求装配都要跑**，而且是审计里发现的最后一处裸奔点：
  // 契约里没有任何“提示段组装失败会被隔离”的承诺 —— 这里抛出去，用户的整次请求就废了。
  // 所以降级为**静态**铁律（`IRON_RULES` 是模块常量，不可能抛），保住最要紧的约束。
  ctx.systemPrompt.section({
    name: 'hard-constraints:archival-iron-rules',
    order: 6000,
    text: (assembleContext) => {
      try {
        return buildPromptSection(config, runtime, assembleContext);
      } catch (error) {
        ctx.logger?.('hard-constraints')?.warn?.(
          '提示段组装失败，本次降级为静态铁律（%s）',
          error instanceof Error ? error.message : String(error),
        );
        return `${SECTION_TITLE}\n\n${ironRules(config)}\n\n（提示段组装出错，本次只给静态铁律；插件已记录该错误。）`;
      }
    },
  });

  // ①a.5 **会话指纹**（2026-11-24）。
  //
  // 代理层（`lib/proxy-fold.js`）只看得到 HTTP body，不知道这次请求属于哪个会话，
  // 早先只能按 `lastActive`——“最后活跃的那个”——去猜。用户一针见血：这么猜太差，
  // 多窗口或子代理并发，必然把别人的轮记、别人的手改喂进来。
  //
  // 解法：**让插件自己说**。组装系统提示时我们明明知道 `assembleContext.agent`，
  // 于是把确切的会话 id 写成一行 HTML 注释放进提示，代理从回来的 body 里读回去 ——
  // 归属从“猜”变成“读”，完全不需要宿主配合发身份头。
  //
  // 为什么是 HTML 注释：模型看得见但没有任何指令语义，不会被当成纪律注入，
  // 也不会干扰回答；正则只认 `dhc-sid:`，跟正文写法解耦（正文怎么改都不影响）。
  // order 9999：排在最后、每请求必在，落在近因区。
  ctx.systemPrompt.section({
    name: 'hard-constraints:session-tag',
    order: 10500,
    text: (assembleContext) => {
      try {
        // 直接从 agent 取：`agent.session.id ?? agent.id` 正是本仓库登记归属时用的同一口径
        // （见 `agent/created` 里的 ensureMainAgent），不再绕 runtime.stateOf ——
        // 那一层在桩环境里不存在，会让这段在测试中永远走空串分支、无法被验证。
        const agent = assembleContext?.agent ?? assembleContext?.scope;
        const sid = canonicalSessionId(agent?.session?.id ?? agent?.id ?? '');
        return sid === '' ? '' : `<!-- dhc-sid:${sid} -->`;
      } catch {
        // 取不到就返回空串（= 不注入指纹），代理那边退回旧的 lastActive，绝不抛。
        return '';
      }
    },
  });

  // ①b **置顶**在系统提示**末尾**的极短常驻条（2026-10-25 用户要求：“看速查老是不被注意到，
  // 能不能置顶注入”）。
  //
  // 事实（查了宿主源码 `@deepseek-ai/dsh-system-prompt`：`a.order - b.order` 升序）：
  // 工具说明是 1000–3000、`TOOLS_SDK` 5000、`DELIVERABLE_FILE_REFERENCES` 9000，
  // 而上面那块硬约束用 700 —— 意味着它**排在所有工具说明之前**，离模型动手时最近注意到的区域最远。
  // 所以这里单独注册一个 order **9500** 的短段：排在最后、每步都在、且只有几行，
  // 目的是“动手前最后一眼看到的就是它”。
  //
  // 为什么不把整块搬到最后：整块有几千字符，搬到末尾等于让它挤占“近因区”，
  // 反而把真正要紧的那句稀释掉。这里只放**判断要用的那一句**，其余留在原处。
  // 2026-11-23「统一设置」：**只看会话档位**。实例键 `quickRefGate` 已退役，
  // 但它仍表示“这个实例要不要挂速查相关段落”，所以这里保留注册判断（老 profile 传 off 就不挂）。
  if (config.quickRefGate !== 'off') {
    ctx.systemPrompt.section({
      name: 'hard-constraints:quickref-topline',
      order: 10400,
      text: (assembleContext) => {
        try {
          return quickRefTopLine(config, runtime, assembleContext);
        } catch {
          // 这一段的任何失败都只是“少一句提醒”，绝不能影响整次请求
          return '';
        }
      },
    });

    // 2026-12-03：项目定义常驻一句（用户要求"防止模型记忆混乱"）。
    // 只用一句话的篇幅、且**只在本会话写过时才出现**，没写过就完全不加负担。
    ctx.systemPrompt.section({
      name: 'hard-constraints:project-def',
      order: 10440,
      text: (assembleContext) => {
        try {
          return projectDefSection(assembleContext, runtime);
        } catch {
          // 同一口径：这一段失败只是"少一段说明"，绝不能影响请求。
          return '';
        }
      },
    });

    // 2026-11-28：折叠原文的位置**只能靠这里说**。
    // 实测依据：`记忆/未折叠原件/` 有 5914 个原文，而"只读一个文件的那一分钟"计数为 0
    // —— 从来没有哪一次是 AI 单独去翻原文的。既然折叠行里那句"原文在 xxx，需要时再调"
    // 没人读，就把它从每行删掉，改成这里**说一次**目录规则：
    // 省掉的是每轮几十个标记的重复承诺，留下的是一条能查到位置的常驻说明。
    //
    // 2026-11-29 同步更新：档位改了（报错只保两轮、噪声只保当轮、用户原话保九轮），
    // 而且这里必须**明说"内容消失不是异常"** —— 否则模型看到上一轮的报错整段不见，
    // 会判断成"工具出故障了/历史丢了"，然后重跑一遍命令，白烧一轮 token。
    ctx.systemPrompt.section({
      name: 'hard-constraints:fold-note',
      order: 10450,
      text: FOLD_NOTE_TEXT,
    });
  }

  // ①c 删除档位短条（2026-11-23 用户要求）：内容随「删除」档位变化，
  // 关掉时整段不出现、工具也从会话里消失。
  ctx.systemPrompt.section({
    name: 'hard-constraints:recycle-delete',
    order: 10300,
    text: (assembleContext) => {
      try {
        return recycleToolLine(config, runtime, assembleContext);
      } catch {
        // 这一段的失败只是"少一句提醒"，绝不能影响整次请求
        return '';
      }
    },
  });

  // ①d **统一系统提示词**（2026-12-03，用户要求「更高效的提示词、让 AI 集中注意力」）。
  //
  // 这条走的是官方的整段替换通道：`PromptSection.complete === true`。
  // 生效后宿主所有段（persona、20 个 `TOOL_*`、`harness:identity`）**连同上面 ①a–①c 那几段
  // 全部不出现**，最终提示词只有这一条 —— 所以核心之外必须把指纹、项目定义、速查一句话、
  // 折叠说明、删除条**在这里显式补回来**，否则功能静默消失。
  //
  // ⚠️ 唯一的高危点：`complete: true` 同时存在两个时，`assemble()` 直接抛错，
  //    而 `assemble()` 每轮每请求都要跑 —— 那等于全机所有会话开不了口。
  //    所以默认**关**；开启时也只注册一条，且开机自检会把段数记进 boot.log。
  if (config.unifiedPrompt === true) {
    ctx.systemPrompt.section({
      name: UNIFIED_SECTION_NAME,
      order: UNIFIED_SECTION_ORDER,
      // ⚠️ 2026-12-04 改：这里**不再**用 `complete: true`。
      //
      // 原因：`complete` 是注册期决定的，宿主 `assemble()` 一旦看到它就把最终段
      // 强制成 `[completeSection]`；而用户要的是**按对话**开关（设置页「对话设置」）。
      // 注册期写死 ⇒ 无法按会话变化 ⇒ 那个开关只能是个摆设。
      //
      // 改法：注册成普通段，把"到底用哪些段"搬到 `system-prompt/assemble` waterfall 里
      // 按会话挑（`selectSectionsForSession`）——效果与 complete 等价，但**每个请求都能变**。
      // 宿主顺序是「先逐段求值 → 过 waterfall → 才按 complete 过滤」，所以钩子拿得到全量。
      text: (assembleContext) => {
        try {
          const agent = assembleContext?.agent ?? assembleContext?.scope;
          const sid = canonicalSessionId(agent?.session?.id ?? agent?.id ?? '');
          // ⚠️ 2026-12-04：`complete: true` 是**唯一**的段，下面这三块原本是独立段，
          // 会被整段替换一起吃掉，必须在这里显式补回来（漏掉的后果是静默失效）。
          // 每一块都单独 try：一块拿不到不该连累其余，更不该让整次请求废掉。
          //
          // `off` 标志的用途：把"用户主动关掉"和"开着却拼不出内容"分开。
          // 少了它，两者在日志里都是 `guide=N`，等于把故障藏在正常配置背后。
          let guideOff = false;
          const workerGuide = safeText(() => {
            const s = readSubagentSettings(subagentSettingsFile(config), sid ?? '');
            if (s.guide !== true) { guideOff = true; return ''; }
            return buildSubagentGuide(s);
          });
          let planOff = false;
          const thinkPlan = safeText(() => {
            const agentScope = assembleContext?.agent ?? assembleContext?.scope;
            const off = (() => {
              try { return runtime.thinkPlanLevelOf?.(agentScope) === 'off'; } catch { return false; }
            })();
            if (off) { planOff = true; return ''; }
            // 2027-01-01：规划段里的「先搜记忆再动手」跟着「速查前置」设置走——
            // 速查前置=off 时 quick_ref_read 不在常驻工具里，流程里再指着它会指向看不见的工具。
            let memSearchOn = true;
            try { memSearchOn = runtime.quickRefLevelOf?.(agentScope) !== 'off'; } catch { memSearchOn = true; }
            return buildThinkPlan({ withWorker: WORKER_TOOL_OWNER !== undefined, withMemorySearch: memSearchOn });
          });
          // 汇报待办：**必须在这里 drain**，因为宿主会先把所有段的 text 函数求值一遍、
          // 再只留下 complete 那条（`sectionDefinitions.map(...)` 早于 complete 过滤）。
          // 也就是说独立段那个 text() 其实也跑过了 —— 谁先 drain 谁拿到，另一次拿到空。
          // 所以 drain 只能有**一个**消费者：complete 打开时由这里消费，独立段那边返回空。
          const noticesRes = safeTextResult(() => {
            const key = parentKeyOf(agent);
            if (key === null) return '';
            const lines = drainWorkerNotices(key);
            if (lines.length === 0) return '';
            return ['【子智能体汇报待办】', ...lines].join('\n');
          });
          const workerNotices = noticesRes.text;
          // 每块都算出"有没有、为什么没有"，交给 formatComposeTrace 记一行。
          // 目的见 unified-prompt.js 的注释：`guide=N` 可能是用户关掉的（正常），
          // 也可能是拼装失败（故障），两种 N 必须在日志里分得开。
          const ironRes = safeTextResult(() => ironRules(config));
          // 用 `projectDefSectionWithWhy` 而不是 `projectDefSection`：
          // 后者 5 处 `return ''` 在日志里全都长成 `pdef=unset`，
          // 而其中只有「没写过」和「开关关着」是正常的。真机就踩过一次。
          const pdefWhyRes = projectDefSectionWithWhy(assembleContext, runtime);
          const pdefRes = safeTextResult(() => pdefWhyRes.text);
          const quickRes = safeTextResult(() => quickRefTopLine(config, runtime, assembleContext));
          const recycleRes = safeTextResult(() => recycleToolLine(config, runtime, assembleContext));
          const ironText = ironRes.text;
          const pdefText = pdefRes.text;
          const quickText = quickRes.text;
          const recycleText = recycleRes.text;
          // 2026-12-30（用户报「轮记设置关了提示词仍在要求写轮记」）：
          // 统一提示词里的固定纪律句也要按本会话的设置档位裁（详见 unified-prompt.js）。
          let eff;
          try {
            eff = effectiveFor(storeCached(MODES_DIR), sid ?? '');
          } catch {
            eff = undefined;
          }
          const featureOn = (id) => (eff === undefined || eff.flags === undefined
            ? true
            : levelFor(eff, id) !== 'off');
          const features = {
            roundNote: featureOn('roundNote'),
            quickRef: featureOn('quickRef'),
            delete: featureOn('delete'),
            language: featureOn('language'),
          };
          // 整段替换还会顶掉 buildPromptSection 里那些随会话/配置变化的动态块
          // （记忆摘要、上下文卫生、工具通道、收尾报备、制作态声明与归档根……）——补回来。
          const extrasRes = safeTextResult(() => unifiedExtrasSection(config, runtime, assembleContext, eff));
          const extrasText = extrasRes.text;
          // 折叠说明跟着折叠开关走（与经典段同一判据：contextFold.fold.enabled === false 才算关）。
          const foldOn = !(config.contextFold && typeof config.contextFold === 'object'
            && config.contextFold.fold?.enabled === false);
          const foldNoteText = foldOn ? FOLD_NOTE_TEXT : '';
          recordBoot('unified-trace', formatComposeTrace([
            composeTraceBlock('iron', ironRes),
            // `pdef` 空＝**这个会话还没写项目定义**，正常；**抛错**才是故障（记 `empty`）。
            // 判据（`failed`）收在 `composeTraceBlock` 里，不在调用点重复一遍 ——
            // 这种"某个字段空着该怎么算"的规则散在十几处，迟早两处口径不一致。
            //
            // 但要分清"真的没写"和"取不出来"：`projectDefSection` 有 5 条静默返回空的路径，
            // 光看 `pdef=unset` 分辨不了。所以日志里额外带 `pdef-why=`（2026-12-04）。
            composeTraceBlock('pdef', pdefRes),
            composeTraceBlock('quickref', quickRes),
            { name: 'fold', text: foldNoteText },
            composeTraceBlock('recycle', recycleRes),
            composeTraceBlock('guide', { text: workerGuide, failed: false }, { off: guideOff }),
            composeTraceBlock('plan', { text: thinkPlan, failed: false }, { off: planOff }),
            // `notices` 空＝**队列里本来就没有待办**，正常。drain 完就空，不是漏了。
            composeTraceBlock('notices', noticesRes),
            composeTraceBlock('extras', extrasRes),
          ]) + ` ｜ pdef-why=${pdefWhyRes.why}`);
          return composeUnifiedPrompt({
            ironRules: ironText,
            projectDef: pdefText,
            quickRef: quickText,
            foldNote: foldNoteText,
            recycleLine: recycleText,
            extras: extrasText,
            features,
            workerGuide,
            thinkPlan,
            workerNotices,
            sessionTag: sid === '' ? '' : `<!-- dhc-sid:${sid} -->`,
          });
        } catch (error) {
          // 这一条是**唯一**的段：它抛出去，整次请求就废了。
          // 所以退回最小可用正文 —— 宁可这次没有项目定义与折叠说明，也不能让会话开不了口。
          ctx.logger?.('hard-constraints')?.warn?.(
            '统一提示词组装失败，本次退回核心正文（%s）',
            error instanceof Error ? error.message : String(error),
          );
          return composeUnifiedPrompt({});
        }
      },
    });
    recordBoot('unified-prompt', 'registered（complete=true，整段替换）');
    // ── 宿主提示词逐段测量（2026-12-04）────────────────────────────────
    // 为什么必须挂这个 waterfall：`complete: true` 会顶掉宿主全部段，
    // 而"到底顶掉了什么、多少字"读源码是量不准的（正文常是函数返回、模块常量、
    // 条件表达式；用正则抓模板字面量会把相邻源码吞进来，量出过 84,805 的假数）。
    //
    // 这个钩子的位置恰好是**宿主已逐段求值、尚未按 complete 过滤**的瞬间，
    // 所以 `assembly.sections` 就是被顶掉的原文全量。
    // 该顺序由 `test/host-prompt-measure.mjs` 的契约探针把守：DSH 哪天把求值挪到
    // 过滤之后，探针会红 —— 否则这里会"照样有数字、但数字全是假的"。
    //
    // 只在段集合或长度变化时记一行，不每轮刷屏。
    ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      try {
        const summary = summarizeAssembly(assembly);
        const fingerprint = summary.sections.map((s) => s.name + ':' + s.chars).join('|');
        if (fingerprint !== lastHostPromptFingerprint) {
          lastHostPromptFingerprint = fingerprint;
          recordBoot('host-prompt', formatAssemblySummary(summary, { limit: 40 }));
        }
      } catch (error) {
        // 测量失败绝不能影响提示词本身：这一趟照常往下走。
        recordBoot('host-prompt-error', error instanceof Error ? error.message : String(error));
      }
      // 用 `await` 再返回，不写 `return next()`：
      // 那条写法在 pre-step 上是错的（同一条监听器里 next() 被调两次，宿主会把整条
      // 钩子吞掉），而 `test/run.mjs` 有一条针对**全文件**的守卫 ——
      // 这里的 waterfall 虽然允许，但没必要让它成为例外，也免得以后被人照抄到错的场合。
      const out = await next();

      // ── 按会话挑段（2026-12-04）────────────────────────────────────
      // 用户的问法：「控制当前对话是否替换系统提示词，是不是漏了」——是漏了。
      // 原先只有 profile 级 `config.unifiedPrompt`，一开就是全局替换，
      // 想在某一个对话里回到宿主原生提示词没有任何入口。
      //
      // 挑段放在 waterfall 里（而不是注册期 `complete: true`）的原因：
      // 宿主是「逐段求值 → waterfall → 才按 complete 过滤」，所以这里能拿到全量段、
      // 并且**每个请求都能按会话重新决定**；`complete` 则在插件加载时就定死了。
      //
      // 这一趟出错必须原样放行：宁可这次用默认（统一版），也不能让整次请求废掉。
      try {
        const agentScope = _context?.agent ?? _context?.scope;
        const level = runtime.unifiedPromptLevelOf?.(agentScope);
        if (Array.isArray(out?.sections)) {
          // 2026-12-27：宿主原生子代理/工作流工具已在本插件停用；有些提示段
          // （如 tool:workflow）不随工具 deny 消失，会在装配结果里继续教模型调用旧体系。
          // 在按会话挑段之前统一剥掉（选择函数会另做拷贝，不修改入参引用）。
          const removedSections = out.sections.filter((s) => LEGACY_PROMPT_SECTIONS.has(s?.name)).map((s) => s.name);
          const kept = out.sections.filter((s) => !LEGACY_PROMPT_SECTIONS.has(s?.name));
          if (kept.length !== out.sections.length) {
            out.sections = kept;
            if (!LEGACY_PROMPT_STRIPPED_LOGGED) {
              LEGACY_PROMPT_STRIPPED_LOGGED = true;
              recordBoot('subagent-legacy', `prompt-sections stripped=${removedSections.join(',')}`);
            }
          }
          const picked = selectSectionsForSession(out.sections, level);
          if (picked !== out.sections) {
            out.sections = picked;
            const stamp = `${level ?? 'undefined'}:${picked.length}`;
            if (stamp !== lastPickedStamp) {
              lastPickedStamp = stamp;
              recordBoot('unified-pick', `档位=${level ?? '（读不到，按开）'} 段数=${picked.length}`);
            }
          }
        }
      } catch (error) {
        recordBoot('unified-pick-error', error instanceof Error ? error.message : String(error));
      }
      return out;
    });
    // 段数自检：宿主若已有别的 complete 段，assemble() 会抛错。
    // 拿不到别家段列表时（API 没暴露）这里只是不打印，不影响注册。
    try {
      const existing = typeof ctx.systemPrompt?.sections === 'function'
        ? ctx.systemPrompt.sections()
        : ctx.systemPrompt?.sections;
      const n = countCompleteSections(existing);
      if (n > 1) recordBoot('unified-prompt-conflict', `warn 已有 ${n} 个 complete 段，可能冲突`);
    } catch { /* 结构不同就当拿不到 */ }
  } else {
    recordBoot('unified-prompt', 'off（用宿主原生提示词 + 本插件分段注入）');
  }

  // ② 硬闸门：同步判定，不阻塞事件派发；返回字符串即拒绝该次工具调用。
  ctx.tools.guard((exec) => runtime.guard(exec));
  recordBoot('guard', 'ok');

  runtime.installListeners(ctx);
  recordBoot('listeners', 'ok');

  // ⑥b 启动自检：宿主升级可能把自动压缩写回 true，这里每次启动确认一次。
  ensureAutoCompactionOff();
  repairSessionPresets();

  // ⑦ 长任务加强：本地透传代理（自持，不依赖任何第三方插件）。
  //
  // 两条通道各管一段：
  //   · proxy-fold  —— DSH 的 provider baseURL 指到本机，我们在**线上格式**改请求体；
  //                    这条能改 messages，是折叠真正落地的地方。
  //   · context-fold —— 挂 llm/stream 只做观察与统计（宿主消息不可变，改不动）。
  //
  // ⚠️ 代理是模块级单例 + 异步 listen：apply 是同步的，这里 fire-and-forget，
  // 结果写 boot.log；起不来也只是"没代理"，九条闸门照常。
  /*
   * 代理 server 的关闭句柄。
   *
   * ⚠️ 这个必须挂到插件 dispose 上：早先 `startProxy` 起来的 HTTP server 从来没被关闭过，
   * 它一直监听端口，宿主就认为"还有任务在跑" —— 退出时弹"正在运行的任务会中断"，
   * 强退还可能把宿主一起带崩（2026-11-22 用户实测两次）。
   */
  let closeProxyServer = null;

  const cf = config.contextFold;
  if (cf && typeof cf === 'object' && cf.providers && Object.keys(cf.providers).length > 0) {
    const proxyLog = (level, msg) => {
      try {
        if (level === 'debug') return;
        if (level === 'warn') {
          ctx.logger?.('hard-constraints')?.warn?.(msg);
          recordBoot('proxy-warn', msg);
        } else {
          ctx.logger?.('hard-constraints')?.info?.(msg);
          // 折叠结果必须能在事后查到：宿主日志会滚动，boot.log 是唯一能翻的地方
          //
          // ⚠️ 2026-11-26 踩坑：这里只放行含「折了」「[采样]」的行，
          //    于是 `[轮记预算]` 的 info 行被**静默吞掉** —— 功能明明在跑，
          //    却拿不出任何运行期证据（正是"看起来没事、实际不可观测"那类缺陷）。
          //    新功能要在 boot.log 里自证时，必须把自己的标记加进这个白名单。
          if (msg.includes('折了') || msg.includes('[采样]') || msg.includes('[轮记预算]')
            || msg.includes('[跳过留痕]') || msg.includes('[团队诊断]')
            || msg.includes('[规模]') || msg.includes('[团队诊断·探针]')
            || msg.includes('[ocg-think-fix]') || msg.includes('[轮内折叠]')
            || msg.includes('[看一眼]') || msg.includes('[批处理]')) {
            recordBoot('proxy-fold', msg);
          }
        }
      } catch {
        /* 日志失败不影响代理 */
      }
    };
    // notesFor：把"用户手改过的轮记"交给折叠器。
    // 折叠发生在代理层（只看得到 HTTP body，不知道是哪个会话），所以由这边
    // 按当前活跃会话取一份索引表；取不到就返回 undefined，折叠器自动退回模型原文。
    // 指纹归属的留证（2026-11-24）：只在该会话**第一次**出现时记一行，
    // 免得每请求刷屏。`src=tag` = 精确命中；`src=lastActive` = 退回旧猜法。
    let lastSidBoot = '';
    const bootSid = (where, source, sid) => {
      try {
        const key = `${where}|${source}|${sid}`;
        if (lastSidBoot === key) return;
        lastSidBoot = key;
        recordBoot('fold-sid', `${where} src=${source}${sid === '' ? '' : ` sid=${sid}`}`);
      } catch {
        /* 留证失败不影响主流程 */
      }
    };
    const notesFor = (sidHint) => {
      try {
        const hinted = typeof sidHint === 'string' ? canonicalSessionId(sidHint) : '';
        const sid = hinted !== '' ? hinted : storeCached(MODES_DIR).lastActive;
        if (typeof sid !== 'string' || sid === '') return undefined;
        bootSid('notes', hinted !== '' ? 'tag' : 'lastActive', canonicalSessionId(sid));
        const list = roundNotesFor(sid);
        const raw = NOTE_CACHE.get(sid)?.stored;
        if (list.length === 0 && !(raw instanceof Map && raw.size > 0)) return undefined;
        const map = new Map();
        // 先铺「落盘的全部轮记」（含模型用 round_note_write 写的那份），再用手改版覆盖。
        // 少了这一步，折叠器只认 assistant 正文里的【轮记】行 —— 改用工具后就再也读不到。
        if (raw instanceof Map) {
          for (const [k, v] of raw) {
            map.set(k, { user: v.user, done: v.done, ask: v.ask ?? '', turn: v.turn ?? 0, hostTurn: v.hostTurn ?? 0 });
          }
        }
        for (const n of list) {
          map.set(n.key, { user: n.user, done: n.done, ask: n.ask ?? n.user ?? '', turn: n.turn ?? 0, hostTurn: n.hostTurn ?? 0 });
        }
        return map;
      } catch {
        return undefined;
      }
    };
    /**
     * 历史轮记块的数据源（2026-12-23）：按新→旧返回落盘轮记，供代理层独立
     * 注入上下文并按 33% 预算裁剪。不能只靠 `notesFor` 的 Map：Map 是折叠
     * 查单轮用的索引，带重复别名，也丢掉了落盘顺序。
     */
    const roundNotesBlockFor = (sidHint) => {
      try {
        const hinted = typeof sidHint === 'string' ? canonicalSessionId(sidHint) : '';
        const sid = hinted !== '' ? hinted : canonicalSessionId(storeCached(MODES_DIR).lastActive ?? '');
        if (sid === '') return [];
        const hit = NOTE_CACHE.get(sid) ?? NOTE_CACHE.get(`session-${sid}`);
        let rows = Array.isArray(hit?.ordered) ? hit.ordered : [];
        if (rows.length === 0) {
          const all = readRoundNotes(roundNotesPath(MODES_DIR));
          rows = orderStoredNotes(all[sid] ?? all[`session-${sid}`] ?? {});
        }
        return rows.slice(0, 240).map((r) => ({
          key: r.key, user: r.user, done: r.done, ask: r.ask ?? '',
          turn: r.turn ?? 0, hostTurn: r.hostTurn ?? 0,
        }));
      } catch {
        return [];
      }
    };
    // 代理层只看到 OpenAI wire（DSH 会剥掉消息 id），把插件侧从 DSH
    // session 事件记下的「宿主轮号 + 原话哈希」锚点交过去对齐。
    const roundAnchorsFor = (sidHint) => roundAnchorInfoFor(sidHint);
    /**
     * 把代理层算的轮号对齐到宿主轮号。
     *
     * 代理层数的是"第几条真用户消息"，宿主 `turn/start` 数的是"第几轮"——两者本该相等，
     * 但只要还有一条注入没被识别，就会差几位（2026-11-23：代理 36、宿主 32，差 4）。
     * 绝对号对不上没关系，**相对关系是对的**：代理层最大的那个 turn 就是"上一轮"。
     * 所以按 `hostTurn - 1` 平移，全部条目一起挪，轮与轮之间的间隔不动。
     */
    const alignToHostTurn = (sid, entries) => {
      try {
        const hostTurn = HOST_TURN_BY_SID.get(sid) ?? 0;
        const maxTurn = entries.reduce((m, e) => (Number.isInteger(e?.turn) ? Math.max(m, e.turn) : m), 0);
        if (hostTurn <= 1 || maxTurn <= 0) return entries;
        // ⚠️ off-by-one（2026-11-23 实证）：`turn/start` 给的轮号**比界面显示的轮号大 1**。
        // 现场证据：界面"preparing turn 51"时，boot.log 里 `hostTurn=52`。
        // 所以"刚说完的那一轮" = `hostTurn - 2`，不是 `hostTurn - 1`。
        // 以前按 -1 对齐，整批轮记普遍**往后挪一格**，用户看到的就是
        // "这一轮下面挂的是上一轮（甚至好几轮前）的轮记"。
        const shift = hostTurn - 2 - maxTurn;
        if (shift === 0) return entries;
        return entries.map((e) => ({ ...e, turn: Number.isInteger(e?.turn) ? e.turn + shift : e?.turn }));
      } catch {
        return entries;
      }
    };
    // noteSink：把代理层看到的「模型原文轮记」补进存盘。
    //
    // 这补的是整条采集链的**空洞**（2026-11-23 定案）：宿主从不广播 assistant 消息，
    // `session/event` 实测只有 system/user/tool 三种 role，`assistant/message`
    // 这个事件名不存在 ⇒ 插件侧永远采不到回复正文。代理层有完整 messages，
    // 是唯一能看到全文的地方，所以由它把轮记交回来，这里落到当前活跃会话名下。
    //
    // 会话归属仍按 `lastActive` 取（和 notesFor 同一口径）：单窗口下必中，
    // 多窗口可能落到最近活跃的那个 —— 但 `turn:N` 是全局轮号，写错也只是
    // 补到别的会话同一轮位上，不会污染用户手改过的条目（writeModelRoundNotes 跳过 edited）。
    const noteSink = (entries, sidHint) => {
      try {
        // ⚠️ 必须 canonical 化：`HOST_TURN_BY_SID` 的键是 `canonicalSessionId(session.id)`
        //（形如 `1aaff773-…`），而 `lastActive` 存的是带前缀的 `session-1aaff773-…`。
        // 2026-11-23 就是因为这两个键不同名，`alignToHostTurn` 查不到宿主轮号 ⇒ 平移量恒 0
        // ⇒ 代理层自算的 43/44/45 直接落了盘，面板上一轮都挂不上。
        const hinted = typeof sidHint === 'string' ? canonicalSessionId(sidHint) : '';
        const sid = hinted !== '' ? hinted : canonicalSessionId(storeCached(MODES_DIR).lastActive ?? '');
        bootSid('sink', hinted !== '' ? 'tag' : 'lastActive', sid);
        if (typeof sid !== 'string' || sid === '') {
          recordBoot('round-note', 'sink=no-session（代理采到轮记，但不知道写哪个会话）');
          return;
        }
        // 没有宿主轮号就**不写**：写进去只能是代理层自算的号（实测 43/44/45…），
        // 面板按宿主轮次挂格子，这些号一条都挂不上，还会和重建出来的同轮条目撞成两份。
        // 宁可这一轮不补，也不污染存盘。
        const hostTurn = HOST_TURN_BY_SID.get(sid) ?? 0;
        if (!Number.isInteger(hostTurn) || hostTurn <= 1) {
          recordBoot('round-note', `sink skip=no-hostTurn entries=${entries.length} sid=${sid.slice(0, 8)}`);
          return;
        }
        // ⛔️ **不再用正文里抽到的轮记写盘**（2026-11-23 最终定案）。
        //
        // 这条路的键来自"宿主轮号平移对齐"，而宿主轮号时而 +1、时而 +2，
        // 于是同一轮被反复写成 `turn:51` / `turn:52` 两条（用户实测：
        // 某一轮下面出现**两个**轮记框，重启后剩一个）。
        // 现在唯一写入方是 `round_note_write` 工具，键按「用户原话」定（`ask:<hash>`），
        // 同一轮写多少次都落到同一条。这里只留日志，方便排查模型到底写没写。
        const aligned = alignToHostTurn(sid, entries);
        const turnList = aligned.map((e) => e?.turn).filter((t) => Number.isInteger(t)).slice(-6).join(',');
        recordBoot('round-note', `sink(观测) entries=${entries.length} sid=${sid.slice(0, 8)} hostTurn=${hostTurn} turn=[${turnList}]`);
      } catch (error) {
        recordBoot('round-note', `sink=error ${String(error?.message ?? error).slice(0, 80)}`);
      }
    };
    /** 上一行 scan 签名：只在统计变了才记，避免每步都刷一条。 */
    let lastScan = '';
    const onScan = (scan) => {
      try {
        const sig = `${scan.turns}/${scan.withNote}/${scan.zeroTurn}/${scan.entries}`;
        if (sig === lastScan) return;
        lastScan = sig;
        recordBoot(
          'round-note',
          `fold turns=${scan.turns} withNote=${scan.withNote} zeroTurn=${scan.zeroTurn}`
            + ` entries=${scan.entries} assistantContent=${scan.shape}`,
        );
      } catch {
        /* 统计失败不影响转发 */
      }
    };
    /**
     * 「这个 sid 是不是主会话」—— 注入的唯一判据（2026-11-24）。
     *
     * ⚠️ 不能只判"有没有 sid"：**子代理也带自己的 sid**（实测主 `1aaff773-…`、
     * 子代理 `7b1f6e7d-…`）。只判有无，等于给子代理照样注纪律，把那轮刚修好的
     * 子智能体污染原路引回来。
     *
     * `mainAgents` 只登记主会话（`ensureMainAgent` 里 `isSubagent` 直接 return），
     * 所以"查得到 + 不是子代理"才放行；查不到一律不放行（fail-closed）。
     */
    const isMainSid = (sid) => INJECT_MAIN_SIDS.has(canonicalSessionId(sid));

    /**
     * 每请求注入。判据与内容都在 `buildProxyInjection` 里（纯函数，测得到）；
     * 这里只负责三件事：拿配置、算"是不是主会话"、留证。
     *
     * 内容刻意很短：它要抢近因区的注意力，长了反而 dilute。
     */
    const injectionFor = (sidHint) => {
      try {
        const sid = typeof sidHint === 'string' ? canonicalSessionId(sidHint) : '';
        const isMain = isMainSid(sid);
        const list = buildProxyInjection(config, sid, isMain);
        // 无条件留证（2026-11-24）：早先只在 sid 非空时记，结果"没指纹"这种情况
        // 一个字节都不留，真机上只能靠肉眼看污染有没有回来 —— 无法定位。
        bootSid('inject',
          list === null ? (isMain ? 'off' : 'skip-not-main') : `main@${list[0].position}`,
          sid === '' ? '(empty)' : sid);
        return list;
      } catch (error) {
        // 不许静默：早先这里 `catch { return null }`，于是抛错＝注入永不发生且无痕迹。
        recordBoot('inject-error', error instanceof Error ? error.message : String(error));
        return null;
      }
    };

    /**
     * 「推荐智能体团队」开关（按会话，跟设置页其他开关同一套存储）。
     *
     * 只决定一件事：代理要不要把 DSH 那段 `team:policy` 的第一句，
     * 从"仅用户明确要求才创建队友"换成"满足条件就主动派活"。
     * 换取区间很窄 —— 只动发给模型的这一份，磁盘上的宿主文件分毫未动。
     */
    const teamRecommendFor = (sidHint) => {
      try {
        const sid = typeof sidHint === 'string' ? canonicalSessionId(sidHint) : '';
        const store = storeCached(MODES_DIR);
        const target = sid !== '' ? sid : canonicalSessionId(store.lastActive);
        if (target === '') return false;
        return levelFor(effectiveFor(store, target), 'recommendTeam') === 'on';
      } catch (error) {
        // 不许静默：开关坏了要能看见，否则表现就是"开了没反应"，查无可查。
        recordBoot('team-policy-error', error instanceof Error ? error.message : String(error));
        return false;
      }
    };

    /**
     * 「开启新内容」分界锚（2026-12-28）：代理每请求按 sid 读一次 phase-anchor.json，
     * 锚之前（hostTurn ≤ 锚）的轮按最老档整轮折。读不到就 null（不启用）。
     */
    const phaseAnchorFor = (sidHint) => {
      try {
        const sid = canonicalSessionId(sidHint);
        if (sid === '') return null;
        return getPhaseAnchor(loadPhaseState(join(MODES_DIR, 'phase-anchor.json')), sid);
      } catch {
        return null;
      }
    };

    startProxy({
      ...cf,
      dataDir: MODES_DIR,
      // 2026-12-27 轮内工具折叠：阈值 3.33×、基线持久化跨重启；可由 cf.fold.inTurnFold=false 关掉。
      inTurnFold: {
        enabled: cf.fold?.inTurnFold !== false,
        factor: 3.33,
        stateFile: join(MODES_DIR, 'in-turn-fold-state.json'),
      },
      phaseAnchorFor,
      notesFor, roundNotesBlockFor, roundAnchorsFor, noteSink, onScan, injectionFor, teamRecommendFor,
    }, proxyLog)
      .then((r) => {
        // 交给 dispose 关；已经是别的实例起的（started=false）就只记日志，不去关别人的。
        if (r.started === true && typeof r.close === 'function') closeProxyServer = r.close;
        recordBoot('context-fold-proxy', r.started
          ? `listening 127.0.0.1:${r.port}（路由 ${Object.keys(cf.providers).join(', ')}）`
          : `skipped（已有实例在 ${r.port}）`);
        // 代理确实在监听了，才谈接管：否则把 baseURL 指过去就是把请求指向空气。
        // started=false 不接管（那个端口上是别的实例起的，它的 target 清单未必和本 profile 一致）。
        // ⚠️ 只在**真宿主**里接管，其它情况一律不碰真 profile。
        // 2026-12-01 真机事故根因：`test/inject-wiring.mjs` 用 18898 起了一个真实代理，
        // apply() 照常走到这里，ensureProviderRoutes 又不传 file → defaultPatchFile() →
        // 把**真 profile** 的 4 个 provider 全改写到 18898（测试端口）。
        // 下次正常启动回到 18788，这些入口就指向死端口 → 全部模型连接失败。
        // 判据**不能用 DSH_PROFILE_DIR**：它在测试里同样存在（2026-12-01 实测
        // `node -e` 子进程也有这个变量），守卫会失效 —— 这是第一次修没拦住的原因。
        // 真正可靠的判据是**本次运行的设置目录是不是临时目录**：
        //   测试都会 `setModesDir(tmpdir()/...)` 隔离，真宿主永远落在 ~/.dsh/plugin-data。
        // 临时目录 ⇒ 这是测试，绝不写真实 profile。
        const profileDir = typeof process.env.DSH_PROFILE_DIR === 'string' ? process.env.DSH_PROFILE_DIR : '';
        const inTemp = MODES_DIR.startsWith(tmpdir());
        const routeFile = typeof cf.autoRouteFile === 'string' && cf.autoRouteFile !== ''
          ? cf.autoRouteFile
          : !inTemp
            // 2026-12-01：DSH_PROFILE_DIR 往往只注入到 shell 子进程，主进程 env 里没有，
            // 旧逻辑只认它→主进程恒判 no-profile-env→auto-route 启动时永不触发（未来 provider 不接管）。
            // 改用 defaultPatchFile：DSH_PROFILE_DIR 优先，缺了按 DSH_HOME/homedir＋DSH_PROFILE 兜底。
            ? defaultPatchFile(process.env)
            : '';
        if (routeFile === '') {
          recordBoot('auto-route', `跳过（${inTemp ? 'test-mode-dir' : 'no-profile-env'}：`
            + '本次运行的设置目录在临时目录或没有 DSH_PROFILE_DIR，按设计不碰真 profile）');
        } else if (r.started === true && cf.autoRoute !== false) {
          try {
            // ⚠️ 必须用**配置里的固定端口**，不能用 r.port。
            // 2026-12-01 真机事故：某次启动端口被 Environment 里的占位值顶成 18898，
            // r.port 跟着变，于是把 18788 的入口全改写成 18898；下一次启动回落到 18788，
            // 这些 entry 就指向一个没人监听的死端口 → 全部模型连接失败。
            // 配置端口（contextFold.port）才是宿主要对齐的那个值。
            const wantPort = Number.isInteger(Number(cf.port)) && Number(cf.port) > 0
              ? Number(cf.port)
              : r.port;
            // 端口漂移必须在**运行时**就被发现并报错 —— 它是"下次启动必然全挂"的唯一预警。
            const loud = r.port !== wantPort;
            if (loud) {
              recordBoot('auto-route', `⚠️ 端口漂移：配置要 ${wantPort}，本次实际监听 ${r.port}。`
                + '按配置端口写入口（否则下次启动会指向死端口）；建议检查是否有环境变量顶掉了端口。');
            }
            const rep = ensureProviderRoutes({ port: wantPort, file: routeFile });
            if (rep.ok === false) {
              recordBoot('auto-route', `跳过（${rep.reason}${rep.detail ? '：' + rep.detail : ''}${rep.error ? '：' + rep.error : ''}）文件=${rep.file}`);
            } else if (rep.changed === true) {
              const rw = rep.rewrite.map(({ id, from, to, portDrift }) => `${id}(${from} → ${to}${portDrift ? ' [端口纠偏]' : ''})`).join('；');
              const ad = rep.add.map(({ id, target }) => `${id}=${target}`).join('；');
              const kf = (rep.keyFix ?? []).map(({ id, apiKeyEnv }) => `${id}←${apiKeyEnv}`).join('；');
              // ⚠️ 2026-12-06 真机事故（用户报「GPT 失败」）：
              // 上面那步只改了**宿主**那份 profile，代理自己的路由表（cf.providers）
              // 早在 startProxy 那一刻就定死了。于是宿主把请求送进代理，代理查不到这条
              // → 直接 404 `no proxy route for /shenmigpt/...`，该 provider 彻底不可用
              // （实测：直连上游 200、经代理 404；不是密钥、不是额度、不是模型）。
              // 修法：把本次采纳的路由**即时**补进代理正在用的那张表（config 是按引用传的，
              // handle() 每次请求都读它），本次运行立刻可用，不必等下次重启。
              const adopt = adoptRoutesIntoRuntime(cf, wantPort, rep);
              // 记下「改的是磁盘、宿主内存还没跟上」的那几个 provider：
              // 端口纠偏不算（baseURL 本来就在代理上，宿主不需要重读）。
              PENDING_HOST_RESTART = [
                ...rep.rewrite.filter((x) => !x.portDrift).map((x) => x.id),
                ...rep.add.map((x) => x.id),
              ];
              const pend = PENDING_HOST_RESTART.join(',') || '(无)';
              recordBoot('auto-route', `已接管 ${rep.rewrite.length} 个 provider：${rw || '(无)'}；登记 target：${ad || '(无)'}；补 apiKeyEnv：${kf || '(无)'}；代理侧即时采纳：${adopt || '(无)'}；备份=${String(rep.backup).split(/[\\/]/).pop()}；⚠️ 宿主侧仍需再启动一次才生效（待生效=${pend}）`);
            } else {
              recordBoot('auto-route', `无需改动（已全部接管；skip=${rep.skip.map(({ id, reason }) => id + ':' + reason).join(',') || '无'}）`);
            }
          } catch (error) {
            // 接管失败绝不能拖垮启动：配置写坏会让 DSH 起不来，代价远大于不折叠。
            recordBoot('auto-route', `FAILED: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      })
      .catch((error) => {
        recordBoot('context-fold-proxy', `FAILED: ${error instanceof Error ? error.message : String(error)}`);
      });
    // 启动即清一次旧口径的伪造轮号（幂等，正常情况返回 0 —— 见 migrateFakeTurnKeys）。
    // 放在启动而不是"等用户手动跑脚本"：重启就自愈，不用记住这一步。
    try {
      const swept = migrateFakeTurnKeys(roundNotesPath(MODES_DIR));
      if (swept > 0) recordBoot('round-note', `migrated=清掉 ${swept} 条伪造轮号（旧口径）`);
    } catch { /* 迁移失败不影响任何功能 */ }
    registerContextFold(ctx, { enabled: true, minChars: 2000, logEvery: 0 }, recordBoot);
  } else {
    recordBoot('context-fold-proxy', 'skipped（contextFold 未配置 providers）');
    registerContextFold(ctx, { enabled: false, minChars: 2000, logEvery: 0 }, recordBoot);
  }
  // 2026-12-16 opencode-go/deepseek-v4.1-flash 思考泄露纠正（独立于折叠开关）：
  // 响应流里以 ＜/think＞ 收尾的 text 块重分类为 reasoning，请求侧历史同步归一。
  try {
    registerOcgThinkFix(ctx, recordBoot);
  } catch (error) {
    try { recordBoot('ocg-think-fix', `FAILED: ${error instanceof Error ? error.message : String(error)}`); } catch { /* 不拖垮启动 */ }
  }
  // OpenCode Go 模型目录：DSH 设置页「获取可用模型」对内置 provider opencode-go
  // 会直接回内置 pi-ai 目录（不联网、会落后于官方上线）；改由官方实时目录接管，
  // 失败回退内置目录。详见 lib/ocg-model-discovery.js。
  try {
    registerOcgModelDiscovery(ctx, recordBoot);
  } catch (error) {
    try { recordBoot('ocg-discovery', `FAILED: ${error instanceof Error ? error.message : String(error)}`); } catch { /* 不拖垮启动 */ }
  }

  // ③ 自查工具：让模型（和用户）随时能问“我现在受什么约束、缺哪个本子”。
  //
  // ⚠️ 2026-10-23 加了**幂等守卫**：同一个 Host 里本插件会被 apply 多次
  // （全局 bundle 一次 + 每个 preset 各一次，实测本机 7 次），工具注册表按名字去重，
  // 重复注册同名工具会让它彻底不可见（不是“后注册获胜”）。
  // 所以只让**第一次** apply 注册，其余跳过；跨模块实例共享进程级 key。
  // 失败**不重抛**：工具没了不该连带打死整个插件的提示段与闸门。
  if (config.registerInspectTool) {
    claimToolOwner({
      get: () => INSPECT_TOOL_OWNER,
      set: (v) => { INSPECT_TOOL_OWNER = v; },
      name: 'inspect-tool',
      label: '自查工具',
      register: () => registerInspectTool(ctx, config, runtime),
    }, ctx);
  }

  // ③-b 速查读取工具（2026-11-23 用户拍板换思路）：
  //   "让 AI 自己 grep 速查"这条路有三处硬伤（原始行难判断、闸门靠行数猜、
  //   读法一变就认不出），所以改成专用工具：定位＋下钻＋**自己记账**一次完成。
  //   注册策略与上面两个工具一致：只让第一个实例注册，避免同名工具被去重成不可见。
  // ②-b 自动重启：登记了 pending 才动手。
  //   过期 10 分钟直接丢弃 —— 否则今天登记、明天开机会突然把宿主重启掉。
  //   注意：这里不用 claimToolOwner —— 监听器不是工具，重复注册会重复杀进程；
  //   apply() 每次进程启动只跑一次，安全。
  //
  //   2026-12-09 第五轮改：不再靠 `agent/status` 事件驱动，改成**每 2 秒轮询 pending 文件**。
  //   理由：`agent/status` 是 Scoped<Agent> 事件，在插件根 ctx 上到底要不要 `{global:true}`、
  //   我查了 asar 也没法确定（宿主自己用 global，但插件 ctx 未必同一套），
  //   而这类"监听器静默不触发"的失败**不抛异常、不留痕迹**，已经连续躲过四轮排查。
  //   轮询不依赖任何事件契约：到点就读文件、读到就干，失败也只有 Turns。
  //   代价是每 2 秒读一个几百字节的 json，可以忽略。
  if (config.registerRestartTool !== false) {
    const RESTART_WATCH_MS = 2000
    // 2026-12-09 第七轮（用户要求）：动手前必须确认“已经没有对话在进行”。
    // 用 agent/status 维护活跃集合：running 进来、非 running 出去。
    // 事件万一不触发，集合就是空的 —— 这时仍按 pending 的 delaySeconds 兜底，
    // 不会因为“没收到事件”就永远不重启。
    const ACTIVE_AGENTS = new Set()
    let lastRunningAt = 0
    try {
      // 2026-12-13 监听器安全审计（`tools/_audit-listener-safety.mjs`）查出的唯一一处：
      // 这个回调没包 neverThrow，而它上面的 try 只护住**注册**、护不住**执行**。
      // 回调体本身全是可选链和 Set 操作，唯一能抛的是解构：宿主若 emit 一个 `null`，
      // `({ agent, status } = {})` 会在解构 null 时抛「Cannot destructure property … of null」。
      // 概率极低，但代价是「重启前的活跃集合维护」整条链断在别人看不到的地方，所以显式兜住。
      ctx.on('agent/status', (payload) => {
        const { agent, status } = payload ?? {}
        const id = agent?.id
        if (!id) return
        if (status === 'running') { ACTIVE_AGENTS.add(id); lastRunningAt = Date.now(); noteActivity() }
        else ACTIVE_AGENTS.delete(id)
      }, { global: true })
    } catch (e) {
      try { recordBoot('restart-watch-fail', String(e?.message ?? e).slice(0, 200)) } catch { /* 忽略 */ }
    }
    // 唤醒任务必须在**动手那一刻**才排，不能在登记时排。
    // 2026-12-09 第七轮实测的自锁：登记时排了 60s 后的提醒，到点那一刻提醒先到、
    // 把 agent 叫回 running，于是 ACTIVE_AGENTS 永远非空、tick 永远等不到空闲窗口，
    // 而 agent 唯一空闲的那 30 秒又还没到 delaySeconds —— 两个条件互相排斥。
    const scheduleWake = async ({ sid, reason, at, afterSeconds, title, extraNote }) => {
      const sched = typeof ctx.get === 'function' ? ctx.get('schedule') : undefined
      if (!sched || typeof sched.create !== 'function') {
        return { scheduleId: '', wakeError: '拿不到 schedule 服务' }
      }      // SessionId 的写法在不同出口不一致（裸 uuid / session- 前缀）。
      const candidates = [`session-${sid}`, sid].filter((v, i, all) => v && all.indexOf(v) === i)
      const errors = []
      for (const candidate of candidates) {
        try {
          const task = await sched.create({
            title: title ?? 'DSH 已重启 · 继续本对话',
            prompt: extraNote ? `${wakePrompt({ reason, at })}\n${extraNote}` : wakePrompt({ reason, at }),
            timing: { kind: 'after', after_seconds: afterSeconds },
            target: { kind: 'session', sessionId: candidate },
          }, candidate)
          return { scheduleId: String(task?.id ?? ''), wakeError: '', wakeSid: candidate }
        } catch (error) {
          errors.push(`${candidate}: ${String(error?.message ?? error)}`)
        }
      }
      return { scheduleId: '', wakeError: errors.join(' | ') }
    }

    let RESTART_FIRING = false
    // 因忙而等的节流：只在第一次进入"busy"时写一行日志，
    // 之后每 5 分钟再报一次 —— 否则 tick 每 2 秒就会想写，boot.log 会被刷爆。
    let lastBusyLogAt = 0
    let lastBusyWhy = ''
    const RESTART_TICK = async () => {
      if (RESTART_FIRING) return
      try {
        const pending = readPending()
        const now = Date.now()
        // ⚠️ 跨重启作废（2026-12-14 真机现场：用户手动重启后待办还活着）。
        //
        // 现场：04:56:46 登记了 `delaySeconds=300`，用户 05:01:15 手动重启，
        // 新进程读到这份待办，`age=302002ms ≥ 300000` ⇒ 差一点就在"代码已经是最新的"
        // 情况下再关一次窗，纯粹白打断一轮对话。
        //
        // 判据：**待办比本进程启动还早** ⇒ 登记之后宿主已经重启过（不管是谁触发的）⇒
        // 这条待办的使命（"重载某段代码"）已经由那次重启达成了，剩下的只有副作用。
        // 自动重启自己的路径不受影响：fire 那一刻就 clearPending 了，新进程读不到。
        if (isStalePending(pending, PROCESS_STARTED_AT)) {
          clearPending()
          appendRestartLog(`restart: 作废跨重启待办（登记 at=${new Date(Number(pending.at)).toISOString()} 早于本进程启动，使命已由那次重启达成）`)
          recordBoot('restart-stale', `pendingAt=${pending.at} startedAt=${PROCESS_STARTED_AT} pid=${process.pid}`)
          return
        }
        const verdict = decideRestart({
          pending,
          now,
          activeCount: ACTIVE_AGENTS.size,
          lastRunningAt,
          lastActivityAt,
          // 第二路判忙证据（磁盘）。**只进日志对照**，不再参与判定：
          // 真机已证伪——turn 结束后宿主还会写一次 `.dshw-turn.json`，
          // 于是明明没人对话也被判忙，白等 90 秒（21:23:31 → 21:26:09，age=160016ms）。
          diskBeatAt: readDiskBeatAt(now),
          // 权威判据：宿主自己说"这一轮有没有收尾"。
          // 按会话的相位表优先（并发会话下 A 收尾不能掩盖 B 在跑）；
          // 单值两个只作兜底，`decideRestart` 在 turnPhases 为空时才用它们。
          lastPreStepAt,
          lastTurnStopAt,
          turnPhases: collectTurnPhases(),
        })
        if (verdict.action === 'none') return
        if (verdict.action === 'wait') {
          // 只在"开始等"和一个 5 分钟节拍上留痕，别的静默（tick 是 2 秒一次）。
          if (verdict.why !== lastBusyWhy || now - lastBusyLogAt > 5 * 60 * 1000) {
            lastBusyWhy = verdict.why
            lastBusyLogAt = now
            const diskBeat = readDiskBeatAt(now)
            recordBoot('restart-hold', `why=${verdict.why} age=${verdict.age}ms active=${ACTIVE_AGENTS.size} turn=${verdict.turnRunning ? `running(stepped ${Math.round((verdict.sincePreStep ?? 0) / 1000)}s ago)` : 'idle'} turns=${verdict.turnCount ?? 0}/${verdict.stalledCount ?? 0}${verdict.busySid ? ` busySid=${String(verdict.busySid).length > 8 ? '…' + String(verdict.busySid).slice(-8) : String(verdict.busySid)}` : ''} beat=${lastActivityAt === 0 ? 'none' : (now - lastActivityAt) + 'ms'} disk=${diskBeat === 0 ? 'none' : (now - diskBeat) + 'ms'}`)
          }
          return
        }
        if (verdict.action === 'renew') {
          // 长任务/goal 模式下永远等不到空闲：旧行为是 10 分钟后静默丢弃。
          // 现在续期（重算 delaySeconds），并留一行可查证据。
          const renew = { ...pending, at: now, renewCount: Number(pending.renewCount ?? 0) + 1 }
          try { writePending(renew) } catch { /* 写不进去就下次再说 */ }
          appendRestartLog(`restart: hold（等空闲已超 ${Math.round(verdict.age / 1000)}s，active=${ACTIVE_AGENTS.size}）→ 续期第 ${renew.renewCount} 次，仍在排队`)
          recordBoot('restart-renew', `age=${verdict.age}ms active=${ACTIVE_AGENTS.size} n=${renew.renewCount}`)
          lastBusyWhy = 'renewed'
          lastBusyLogAt = now
          return
        }
        const age = verdict.age ?? 0

        RESTART_FIRING = true
        // ── 唤醒的两条通道（2026-12-12 用户定：换成事件驱动，闹钟只作兜底）──
        //
        // 主通道：写「唤醒请求单」到磁盘。新进程启动那一刻自己读到它，**立刻**排一条
        //   5 秒后的唤醒。唤醒只在"新进程真的跑起来了"之后才排，物理上不可能到得太早，
        //   弱机器冷启动也失效不了。
        // 兜底：原来那条固定闹钟照旧排，但拉长到 120 秒（事件那条没生效时还能收尾）。
        //   拉长的理由：45 秒是「20s 关窗 + 25s 启动」的预算，机械盘冷启动/杀软扫描时不够。
        // 两条都排不上才放弃重启——宁可这次不重启，也不能关了之后没人叫醒。
        // 顺序很重要：**先排兜底**，拿到它的 task id，再写请求单把它带进去。
        // 新进程排上事件唤醒后会用这个 id 把兜底删掉——否则每次重启你会收到两条
        // "已到点"消息（120 秒那条还会附一句"你若已收到请忽略"，很吵）。
        const wake = await scheduleWake({
          sid: pending.sid,
          reason: pending.reason,
          at: Number(pending.at),
          afterSeconds: 120,
        })
        const wakeReqOk = writeWakeRequest({
          sid: pending.sid,
          reason: pending.reason,
          at: Number(pending.at),
          waitMs: Number(pending.waitMs ?? 1500),
          fallbackTaskId: wake.scheduleId || '',
        })
        if (!wake.scheduleId && !wakeReqOk) {
          RESTART_FIRING = false
          recordBoot('restart-nowake', `放弃本次重启（事件单与兜底闹钟都没成）：${wake.wakeError}`.slice(0, 400))
          clearPending()
          return
        }
        // 先删 pending 再 launch：worker 起不来时也不至于每次 tick 都重复关一遍
        clearPending()
        // 兼容调用：真正登记过重启的会话已由自己的 sid 标记压住，这里不再设全局静音宽限
        // （tick 判空闲看 turn-stopping，可能在 turn/end 到达前清 pending；标记按会话保留）。
        taskEndSound.noteRestartFired()
        recordBoot('restart-fire', `age=${age}ms sid=${pending.sid ?? ''} active=${ACTIVE_AGENTS.size} wake=${wake.scheduleId} event=${wakeReqOk}`)
        // cwd 必须传旧实例的工作目录，否则新实例落到 exe 所在目录、项目就变了
        launchRestart({
          waitMs: Number(pending.waitMs ?? 1500),
          closeGraceMs: Number(pending.closeGraceMs ?? 20000),
          workDir: pending.workDir || undefined,
          sid: pending.sid,
          // force＝不等空闲：worker 里的全 DSH 判忙等待也一并关掉（否则 force 会白等 15 分钟）
          idleWaitMs: pending.force === true ? 0 : undefined,
        })
      } catch (e) {
        RESTART_FIRING = false
        try { recordBoot('restart-tick-error', String(e?.message ?? e).slice(0, 200)) } catch { /* 日志失败也不管 */ }
      }
    }
    const wt = setInterval(RESTART_TICK, RESTART_WATCH_MS)
    if (typeof wt?.unref === 'function') wt.unref()
    // 启动时先跑一次：进程刚起来时 pending 可能已经到点了
    try { RESTART_TICK() } catch { /* 同上 */ }
  }
  if (config.registerRestartTool !== false) {
    claimToolOwner({
      get: () => RESTART_TOOL_OWNER,
      set: (v) => { RESTART_TOOL_OWNER = v; },
      name: 'restart-dsh',
      label: '自动重启',
      register: () => registerRestartTool(ctx, config, runtime),
    }, ctx);
  }
  if (config.registerQuickRefTool !== false) {
    claimToolOwner({
      get: () => QUICK_REF_TOOL_OWNER,
      set: (v) => { QUICK_REF_TOOL_OWNER = v; },
      name: 'quick-ref-tool',
      label: '速查读取工具',
      register: () => registerQuickRefTool(ctx, config, runtime),
    }, ctx);
  }

  // ③-d 回收站删除工具（2026-11-23 用户要求）：
  //   宿主没有删除类工具，模型只能写 `pwsh` 删 —— 而闸门按文本匹配，
  //   连"写文档时提到删除"都会被拦。给它一条专用路径，比让它绕更可靠。
  if (config.registerRecycleTool !== false) {
    claimToolOwner({
      get: () => RECYCLE_TOOL_OWNER,
      set: (v) => { RECYCLE_TOOL_OWNER = v; },
      name: 'recycle-tool',
      label: '回收站工具',
      register: () => registerRecycleTool(ctx, config, runtime),
    }, ctx);
  }

  // ③-c 轮记写入工具（2026-11-23）：替代"在回复末尾写【轮记】"的老做法 ——
  //   老写法只在归档 md 里留痕，面板（按宿主 turn 对齐）读不到。
  if (config.registerRoundNoteTool !== false) {
    claimToolOwner({
      get: () => ROUND_NOTE_TOOL_OWNER,
      set: (v) => { ROUND_NOTE_TOOL_OWNER = v; },
      name: 'round-note-tool',
      label: '轮记写入工具',
      register: () => registerRoundNoteTool(ctx, config, runtime),
    }, ctx);
    // ③-c₂ 轮记**读取**工具（2026-11-26）：轮记按预算移出上下文后
    //   （见 `proxy-fold.js` 的 `trimRoundNotesByBudget`），模型必须能自己回查，
    //   否则移出就等于丢失。用户口径："从上下文里去掉，但记录的地方都要存在，
    //   方便模型回去查"。
    claimToolOwner({
      get: () => ROUND_NOTE_READ_OWNER,
      set: (v) => { ROUND_NOTE_READ_OWNER = v; },
      name: 'round-note-read-tool',
      label: '轮记读取工具',
      register: () => registerRoundNoteReadTool(ctx, config, runtime),
    }, ctx);
  }

  // ③-d 交付报备工具（2026-12-04 用户定）：把"我在正文里写了【记录已完成】"
  //   换成"我调了 delivery_declare"。理由是认字不稳：模型**引用**这四个字也会被认成声明。
  //   注册条件与设置页「收尾 → 收尾报备」联动：关档时该工具在会话里被 deny（见 syncGateToolVisibility）。
  if (config.registerDeliveryTool !== false) {
    claimToolOwner({
      get: () => DELIVERY_TOOL_OWNER,
      set: (v) => { DELIVERY_TOOL_OWNER = v; },
      name: 'delivery-tool',
      label: '交付报备工具',
      register: () => registerDeliveryTool(ctx, runtime),
    }, ctx);
  }

  // ④ 手动切换通道的工具：自动判定冻结后的逃生门（DSH 0.2.1 起 `both` 已不可用，
  //    自动切换只能运行时二选一，所以必须给模型留一个自己切回去的口子）。
  if (config.autoChannel !== 'off' && config.registerChannelTool) {
    // 和上面两个工具一样：**只让第一个实例注册**。
    // 多实例 apply（实测 7 次）时同名工具重复注册会让它彻底不可见，
    // 而这是自动通道冻结后唯一的逃生门，不能丢。
    claimToolOwner({
      get: () => CHANNEL_TOOL_OWNER,
      set: (v) => { CHANNEL_TOOL_OWNER = v; },
      name: 'channel-tool',
      label: '通道切换工具',
      register: () => registerChannelTool(ctx, config, runtime),
    }, ctx);
  }

  // ④.4 工具按需披露的取回入口（2026-12-14）。
  //
  // `load_tools` 必须**无论披露开关如何都注册**：它在 CORE_FALLBACK 的强制常驻集里，
  // 一旦某个会话已经施加了白名单才发现这个工具不存在，模型就再也没有办法取回别的
  // 工具了（死锁）。注册在全局 scope，于是任何 agent 都继承得到，白名单能放行它。
  if (config.toolDisclosure !== 'off') {
    claimToolOwner({
      get: () => DISCLOSURE_TOOL_OWNER,
      set: (v) => { DISCLOSURE_TOOL_OWNER = v; },
      name: 'load-tools',
      label: '按需取回工具',
      register: () => registerLoadToolsTool(ctx, config, runtime),
    }, ctx);
  }

  // ④.5 记忆树工具（2026-12-07）：把"记录"这件事做成六个模式。
  //
  // 为什么不能只靠提示词（用户原话："简单方案不保险"）：
  //   · 提示词能让模型**知道**该记什么，但没法让它**做对**——体检实测：
  //     408 条索引行里只有 52 条（13%）写了别名，「牵连」一节只有 9% 的叶子有；
  //   · 靠自觉的规则在本项目反复退化（所以才有一整套闸门）。
  // 所以：结构进工具，措辞由人。
  if (config.registerMemoryTool !== false) {
    claimToolOwner({
      get: () => MEMORY_TOOL_OWNER,
      set: (v) => { MEMORY_TOOL_OWNER = v; },
      name: 'memory-tool',
      label: '记忆树工具',
      register: () => registerMemoryTool(ctx, config, runtime),
    }, ctx);
  }

  // ④.6 本地检索（2026-12-12 用户定：**不再单开工具**）。
  //   用户原话：「这个功能不应该是加到查询工具里，直接用来辅助吗，并不应该单开一个工具」。
  //   所以 `search_local` 不再注册；词法＋向量两路合并进 `quick_ref_read` 的 keyword 分支，
  //   任何查询都两路同跑、一起命中的排最前。
  //   开关语义随之改变：`registerSearchTool` 现在表示「要不要给 quick_ref_read 挂上语义这一路」，
  //   关掉仍可用纯关键词查（老用户不会因为升级就丢功能）。

  // ④.5 记忆引用图工具（2026-11-03）：回答「谁引用了谁、被谁引用、确切路径在哪」。
  // 和自查工具一样**只让第一个实例注册**（重复注册同名工具会让它彻底不可见）。
  if (config.registerMemoryMapTool) {
    claimToolOwner({
      get: () => MEMORY_MAP_OWNER,
      set: (v) => { MEMORY_MAP_OWNER = v; },
      name: 'memory-map-tool',
      label: '记忆引用图工具',
      register: () => registerMemoryMapTool(ctx, config, runtime),
    }, ctx);
  }

  // ④.5 派活链路的提示词层（2026-11-27）：静态口径 + 汇报待办。
  // 与工具分开注册：改措辞不用动工具 schema；关掉口径不影响工具本身。
  if (config.registerWorkerProbeTool !== false && typeof ctx?.systemPrompt?.section === 'function') {
    try {
      registerWorkerPrompt(ctx, {
        log: (level, message) => recordBoot('worker-notice', `${level}: ${message}`),
        // 2026-12-04：`complete: true` 开着时，队列由 unified 段消费（见 composeUnifiedPrompt）；
        // 这里必须让出，否则两个消费者抢同一份 drain，待办会随机消失。
        consumeNotices: config.unifiedPrompt !== true,
        // 2026-11-28：设置按对话独立 —— 这两个都传**函数**，按当前会话现取。
        // 2026-12-27：新子代理系统两档口径（能干活/纯苦力）按会话现读设置。
        guide: (sId) => readSubagentSettings(subagentSettingsFile(config), sId ?? '').guide === true,
        routeHint: (sId) => readSubagentSettings(subagentSettingsFile(config), sId ?? ''),
        guideText: (settings) => buildSubagentGuide(settings),
      });
      recordBoot('worker-prompt', 'registered (subagent tiers guide + notice)');
    } catch (error) {
      recordBoot('worker-prompt', `FAILED: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    }
  }

  // ④.4 设置页存的偏好（2026-11-27）：文件优先于 schema 默认值，且**永不挡路**。
  // 用户选过模型就不该因为升级/改 schema 被退回默认。
  //
  // ⚠️ 这里与开头的读取用**同一个** `workerSettingsFile()`：两处若有分歧，
  // 就会出现"开头读了 A、这里又读回 B"的自相矛盾（2026-11-27 踩过）。
  try {
    const stored = readWorkerSettings(workerSettingsFile(config));
    if (stored.error === undefined) applyWorkerSettings(config, stored);
    else recordBoot('worker-settings', `read failed（用默认值）: ${stored.error}`);
    // 2026-12-27：旧 worker-settings 里的 reportCap（历史 2333）不要污染新子代理系统的
    // 汇报上限；新系统报告闸的兜底值跟 subagent-settings 默认走。
    const subagentDefaults = readSubagentSettings(subagentSettingsFile(config), '');
    config.workerReportCap = subagentDefaults.reportCap;
  } catch (error) {
    recordBoot('worker-settings', `read failed（用默认值）: ${error instanceof Error ? error.message : String(error)}`);
  }

  // ④.5 拿宿主的活 LLM 注册表（2026-11-27：模型清单要"全"，必须用它，不能读 profile 文本）。
  // 拿不到不影响任何功能：目录为空时工具只是不自动补挡位、设置页列不出模型。
  if (WORKER_LLM === undefined) {
    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['llm'], (scoped) => {
          if (WORKER_LLM !== undefined) return;
          WORKER_LLM = scoped?.llm;
          if (WORKER_LLM === undefined) {
            recordBoot('worker-catalog', 'skipped（scoped 里没有 llm）');
            return;
          }
          recordBoot('worker-catalog', 'injected（已接上活注册表）');
          fireAndForget('worker-catalog', refreshWorkerCatalog().then((catalog) => {
            const groups = Array.isArray(catalog.groups) ? catalog.groups : [];
            const n = groups.reduce((sum, g) => sum + (Array.isArray(g.models) ? g.models.length : 0), 0);
            recordBoot('worker-catalog', '已装载 ' + groups.length + ' 个 provider / ' + n + ' 个模型');
    // 适配器是**异步**注册的：启动那一瞬 listProviders() 往往只有 1 个，
    // 合并进来的其它 provider 会被标成"配置里有、未激活"；适配器就绪后缓存不会自己变新，
    // 用户看到的就是一排错标签（2026-11-27 用户报）。补刷三次，覆盖常见的慢启动。
    for (const delay of [1500, 6000, 15000]) {
      const timer = setTimeout(() => { fireAndForget('worker-catalog', refreshWorkerCatalog()); }, delay);
      timer.unref?.();
    }
          }));
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordBoot('worker-catalog', message === 'NO_INJECT'
        ? 'skipped（本上下文没有 ctx.inject）'
        : 'FAILED: ' + message);
    }
  }
  // ④.55 压缩提示词增强（2026-12-03，来自 dsh-claude-preset 的四条）。
  //
  // 只包 `ctx.compaction` 的 `summarize()`，**不改 profile、不换引擎、不新增服务**：
  // 引擎内部 `regionDependencies()` 写的是 `summarize: (…) => this.summarize(…)`，
  // 也就是**动态派发**，实例上覆盖即可；关掉开关时整条走原生。
  //
  // 🩸 2026-12-03 修（第一版是死代码）：profile 根作用域里 `ctx.inject(['compaction'])`
  // 的回调**从来没触发过**（boot.log 里一条 compaction-opt 都没有），而真机上压缩确实在跑
  // —— 说明起作用的是 agent 预设里那台 isolated 引擎，根作用域压根没有 compaction 服务。
  // 于是改成**双路挂载**：
  //   路① 根作用域 `ctx.inject(['compaction'])`（万一将来 compaction 真注册在根上）；
  //   路② 每个 agent 创建时从 `agent.ctx` 里取——预设的 isolated 实例就在这里。
  // 两路都靠引擎自带的 `engine[WRAPPED]` 守卫防重复，所以不再用全局布尔短路
  // （否则第一个 agent 包装成功就把后来每个 agent 自己的引擎全挡掉了）。
  if (COMPACTION_OPT_WRAPPED === false && typeof ctx.inject === 'function') {
    recordBoot('compaction-opt', `diag: hasInject=true, rootCompaction=${ctx.get?.('compaction') === undefined ? '无' : '有'}`);
    try {
      ctx.inject(['compaction'], (scoped) => {
        tryWrapCompaction(scoped, 'root', ctx);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordBoot('compaction-opt', message === 'NO_INJECT'
        ? 'skipped（本上下文没有 ctx.inject）'
        : 'FAILED: ' + message);
    }
  }
  // ④.6 新子代理系统 · 派活工具（2026-12-27）：两档（capable 能干活 / grunt 纯苦力）。
  // 旧 `dsh_worker_run` 与宿主原生 subagent/subagent_fork/workflow 全部停用，
  // 用户只通过 `dsh_subagent_run` 派活。工具名去重：只让第一个实例注册。
  if (config.registerWorkerProbeTool !== false) {
    claimToolOwner({
      get: () => WORKER_TOOL_OWNER,
      set: (v) => { WORKER_TOOL_OWNER = v; },
      name: 'subagent-tool',
      label: '子代理派活工具',
      register: () => registerSubagentTool(ctx, {
        catalog: workerCatalogRows,
        log: (level, message) => recordBoot('subagent-tool', `${level}: ${message}`),
        // 派活按**发起派活的那个会话**取两档设置（开关 + 模型 + 挡位）。
        settingsFor: (sessionId) => readSubagentSettings(subagentSettingsFile(config), sessionId ?? ''),
      }),
    }, ctx);
  }

  // ④.6.5 动手前的规划段（2026-11-27）：补上"先想清楚再动手"这个此前完全缺失的环节。
  // 排在最末尾（order 12000），系统提示里最贴近"马上动手"的位置。
  // 「要不要派子智能体」那半句跟着**派活工具是否真的存在**走：
  // 工具没注册还劝人派活，等于指着不存在的工具让人用。
  if (typeof ctx?.systemPrompt?.section === 'function') {
    try {
      const registered = registerThinkPlan(ctx, {
        log: (level, message) => recordBoot('think-plan', `${level}: ${message}`),
        // 会话级开关：逐条细调里的「规划思考流程」，关掉则该会话不注入。
        // 必须按 scope 里的 agent 现算——注册时还不知道是哪个会话。
        enabled: (scope) => {
          try {
            const agent = scope?.agent ?? scope;
            return runtime.thinkPlanLevelOf?.(agent) !== 'off';
          } catch {
            return true;
          }
        },
        // 现算，不吃启动快照：工具被关掉（或注册失败）后，下一轮就不再提子智能体。
        withWorker: () => WORKER_TOOL_OWNER !== undefined,
        // 2027-01-01：「先搜记忆再动手」那一步跟着速查前置档位走（off ⇒ 不提 quick_ref_read）。
        withMemorySearch: (scope) => {
          try {
            const agent = scope?.agent ?? scope;
            return runtime.quickRefLevelOf?.(agent) !== 'off';
          } catch {
            return true;
          }
        },
      });
      if (!registered) recordBoot('think-plan', 'skipped（systemPrompt.section 不可用）');
    } catch (error) {
      recordBoot('think-plan', `FAILED: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    }
  }

  // ④.6.6 重启判定播报段（2026-12-10）：只在"刚重启过"的头一轮出现，**播一次自己就消失**。
  // 为什么不塞进规划段：那段是常驻的，而这条是一次性的；混在一起要么每轮都占预算，要么得在段内判空。
  if (typeof ctx?.systemPrompt?.section === 'function') {
    try {
      const verdictRegistered = registerRestartVerdict(ctx, {
        log: (level, message) => recordBoot('restart-verdict', `${level}: ${message}`),
      });
      if (!verdictRegistered) recordBoot('restart-verdict', 'skipped（systemPrompt.section 不可用）');
    } catch (error) {
      const msg = error instanceof Error ? error.name + ': ' + error.message : String(error);
      recordBoot('restart-verdict', `FAILED: ${msg}`);
    }
  }

  // ④.7 子智能体汇报闸（2026-11-26 P2）：worker 用它交结论，带字数上限与"超限退回重报"。
  // 这是跟宿主自带子代理**真正不同**的地方：自带的那套结论文本有多长就多长、直接灌进父会话。
  if (config.registerWorkerReportTools !== false) {
    claimToolOwner({
      get: () => WORKER_REPORT_OWNER,
      set: (v) => { WORKER_REPORT_OWNER = v; },
      name: 'worker-report',
      label: '子智能体汇报工具',
      register: () => registerReportTools(ctx, {
        config,
        dataDir: MODES_DIR,
        log: (level, message) => recordBoot('worker-report', `${level}: ${message}`),
        // 2026-11-28：汇报字数上限按**父会话**取。worker 是独立 session，
        // 拿不到父会话就退回全局默认（见 capForExec 的注释）。
        settingsFor: (sId) => readSubagentSettings(subagentSettingsFile(config), sId ?? ''),
      }),
    }, ctx);
  }

  // ⑤ `/quickref` 命令：给「强制读速查」开关一个**不依赖 UI** 的入口。
  //
  // 页面上的按钮（客户端那一半）最终也是发这条命令（`ctx.remote.commands.execute`），
  // 所以命令是开关的唯一真相来源，按钮只是它的遥控器。
  //
  // ⚠️ **2026-10-25 真机踩到**：直接写 `ctx.commands` 会被 Cordis 拦下 ——
  // `cannot get property "commands" without inject`（boot.log 里就有这条 FAILED）。
  // 但又**不能**把 `commands` 加进 `export const inject = [...]`：本插件挂在 agent preset 里，
  // 一旦声明的服务在那个上下文里不存在，整个 apply 会**永远 PENDING**——
  // 提示段和九条闸门全部消失，比没有命令严重得多。
  // 所以走动态形式 `ctx.inject([...], cb)`：服务到齐才回调，没到就安静地不注册。
  if (COMMAND_OWNER === undefined) {
    try {
      if (typeof ctx.inject !== 'function') throw new Error('NO_INJECT');
      ctx.inject(['commands'], (scoped) => {
        if (COMMAND_OWNER !== undefined) return;
        if (typeof scoped?.effect === 'function') {
          try {
            // cordis 3 只有 effect 会真触发（on('dispose') 永不 emit，见 claimToolOwner 那段注释）。
            scoped.effect(() => () => { if (COMMAND_OWNER === scoped) COMMAND_OWNER = undefined });
          } catch { /* 老宿主没有 effect */ }
        } else if (typeof scoped?.on === 'function') {
          try {
            scoped.on('dispose', () => {
              if (COMMAND_OWNER === scoped) COMMAND_OWNER = undefined;
            });
          } catch { /* 老宿主没有 on */ }
        }
        try {
          registerQuickRefCommand(scoped, config, runtime);
          COMMAND_OWNER = scoped;
          recordBoot('quickref-command', 'registered (owner)');
        } catch (error) {
          recordBoot('quickref-command', `FAILED: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
          ctx.logger?.('hard-constraints')?.warn?.('`/quickref` 命令注册失败（%s）', error instanceof Error ? error.message : String(error));
        }
      });
    } catch (error) {
      // **这不叫失败**（2026-10-25 找瑕疵）：preset 实例的上下文本来就没有 `commands`／`ctx.inject`，
      // 命令由 profile 根那个实例注册 —— 属于**预期**。原来一律记 `FAILED`，于是 boot.log 里
      // 堆了 116 行同因「FAILED: 当前上下文没有 ctx.inject」，看日志的人（包括我）会以为真坏了。
      const message = error instanceof Error ? error.message : String(error);
      recordBoot('quickref-command', message === 'NO_INJECT'
        ? 'skipped（本上下文没有 ctx.inject；按设计由另一个实例注册）'
        : `FAILED: ${message}`);
    }
  } else {
    recordBoot('quickref-command', 'skipped（已有实例注册，避免同名冲突）');
  }

  // ⑥ 页面按钮用的小路由：**纯 JSON，不往对话里写任何东西**。
  //
  // 为什么不用 ⑤ 那条命令：`ctx.remote.commands.execute` 会把调用当成一次命令**写进对话**
  //（用户截图里那几条 `quickref ·【状态】…`）。按钮要的是“点一下只变色”，所以给它自己的通道。
  if (QUICKREF_ROUTE_OWNER === undefined) {
    try {
      if (typeof ctx.inject !== 'function') throw new Error('NO_INJECT');
      ctx.inject(['webServer'], (scoped) => {
        if (QUICKREF_ROUTE_OWNER !== undefined) return;
        // 宿主重载会让这个 scoped 上下文作废（2026-12-06 与工具注册同一个教训），
        // 归还位置后新的 webServer 作用域才能再挂一次。
        if (typeof scoped?.effect === 'function') {
          try {
            scoped.effect(() => () => { if (QUICKREF_ROUTE_OWNER === scoped) QUICKREF_ROUTE_OWNER = undefined });
          } catch { /* 老宿主没有 effect */ }
        } else if (typeof scoped?.on === 'function') {
          try {
            scoped.on('dispose', () => {
              if (QUICKREF_ROUTE_OWNER === scoped) QUICKREF_ROUTE_OWNER = undefined;
            });
          } catch { /* 老宿主没有 on */ }
        }
        try {
          registerQuickRefRoutes(scoped, config, runtime);
          // 任务结束音的路由（2026-12-17）：/last 给客户端轮询 seq，/clip 下发音效字节。
          // 同一个 webServer 作用域、同样随作用域释放（成功/失败都独立记一行，免得静默）。
          try {
            const soundDisposers = registerTaskEndSoundRoutes(scoped, {
              tracker: taskEndSound,
              hostPlays: nativeSound.ownsPlayback,
              log: (line) => recordBoot('task-end-sound', line),
            });
            if (Array.isArray(soundDisposers) && typeof scoped.effect === 'function') {
              scoped.effect(() => () => {
                for (const dispose of soundDisposers) {
                  try { dispose(); } catch { /* 卸载失败不阻断 */ }
                }
              });
            }
            recordBoot('task-end-sound', `routes registered ${TASK_END_SOUND_ROUTE}/last|clip|ask-clip`);
          } catch (error) {
            recordBoot('task-end-sound', `routes FAILED: ${error instanceof Error ? error.message : String(error)}`);
          }
          // 历史预加载同样是纯附加服务：路由、计划与状态全走本机；失败只记 boot，不影响其它路由。
          try {
            const prewarmDisposers = registerHistoryPrewarmRoutes(scoped, {
              controller: historyPrewarm,
              log: (line) => recordBoot('history-prewarm', line),
              // 2026-12-30：侧栏悬停提示 → 立刻预热这一条（不等 plan 队列/CPU 闸门）。
              onHint: (sid) => hintWarmSession(sid),
            });
            historyPrewarm.start();
            if (Array.isArray(prewarmDisposers) && typeof scoped.effect === 'function') {
              scoped.effect(() => () => {
                for (const dispose of prewarmDisposers) {
                  try { dispose(); } catch { /* 卸载失败不阻断 */ }
                }
                historyPrewarm.stop();
              });
            }
          } catch (error) {
            historyPrewarm.stop();
            recordBoot('history-prewarm', `routes FAILED: ${error instanceof Error ? error.message : String(error)}`);
          }
          // 同一批 webServer 里挂载子智能体设置页的读写口（2026-11-27；2026-12-27 切两档）。
          try {
            const workerDisposers = registerWorkerRoutes(scoped, {
              base: MODES_ROUTE,
              // 2026-11-28：设置按对话独立 —— 读、写、校验都带上 sessionId。
              // 设置页不带 session 时 sId 为空串 ⇒ 只读写 defaults，不会串台。
              getSettings: (sId) => readSubagentSettings(subagentSettingsFile(config), sId ?? ''),
              setSettings: (patch, sId) => {
                const saved = writeSubagentSettings(patch, subagentSettingsFile(config), sId ?? '');
                return saved;
              },
              getCatalog: () => WORKER_CATALOG,
              refreshCatalog: () => refreshWorkerCatalog(),
              // 保存前校验两档各自的 provider/model/effort 三件套。
              // 用**刚刷新的**目录校验，避免拿旧缓存把刚生效的模型判成不存在。
              validatePatch: async (patch, sId) => {
                let rows = flattenWorkerCatalog(WORKER_CATALOG);
                try {
                  const fresh = await refreshWorkerCatalog();
                  const freshRows = flattenWorkerCatalog(fresh);
                  if (freshRows.length > 0) rows = freshRows;
                } catch {
                  // 刷不动就用缓存；缓存也没有就交给 validateWorkerPatch 的 fail-open。
                }
                return validateSubagentPatch(readSubagentSettings(subagentSettingsFile(config), sId ?? ''), patch, rows);
              },
              recordBoot,
            });
            if (Array.isArray(workerDisposers)) {
              for (const dispose of workerDisposers) {
                if (typeof dispose === 'function') WORKER_ROUTE_DISPOSERS.push(dispose);
              }
              if (typeof ctx.on === 'function') {
                // ⚠️ 2026-12-13 真机核对（tools/_host-contract-audit.mjs）：cordis 3 里
                // `on('dispose')` **永不触发** —— cordis/lib/index.js 中 'dispose' 字面量 0 次，
                // 官方 40+ 个插件里也没有一处 on('dispose')。真正的卸载通道是 `ctx.effect(() => cleanup)`。
                // 原来挂在 on('dispose') 上 ⇒ 清理代码是死代码 ⇒ 插件重载时旧 /worker 路由残留。
                const disposeAllWorkerRoutes = () => {
                  while (WORKER_ROUTE_DISPOSERS.length > 0) {
                    try { WORKER_ROUTE_DISPOSERS.pop()(); } catch { /* 卸载失败不阻断 */ }
                  }
                };
                if (typeof ctx.effect === 'function') ctx.effect(() => disposeAllWorkerRoutes);
                else if (typeof ctx.on === 'function') ctx.on('dispose', disposeAllWorkerRoutes);
              }
            }
            recordBoot('worker-routes', 'registered /worker');
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            recordBoot('worker-routes', 'FAILED: ' + message);
          }
          QUICKREF_ROUTE_OWNER = scoped;
          recordBoot('quickref-routes', `registered ${QUICKREF_ROUTE}/state|set`);
        } catch (error) {
          recordBoot('quickref-routes', `FAILED: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
          ctx.logger?.('hard-constraints')?.warn?.('速查开关路由注册失败（%s）', error instanceof Error ? error.message : String(error));
        }
      });
    } catch (error) {
      // 同 ⑤ 那条：没有 `ctx.inject` 是**预期**（preset 实例），不是失败。
      const message = error instanceof Error ? error.message : String(error);
      recordBoot('quickref-routes', message === 'NO_INJECT'
        ? 'skipped（本上下文没有 ctx.inject；按设计由另一个实例注册）'
        : `FAILED: ${message}`);
    }
  } else {
    recordBoot('quickref-routes', 'skipped（已有实例注册，避免路由冲突）');
  }

  ctx.logger?.('hard-constraints')?.info?.(
    '已装载：enforcement=%s taskDetection=%s archiveRoots=%s',
    config.enforcement,
    config.taskDetection,
    config.archiveRoots.length > 0 ? config.archiveRoots.join(' | ') : '(未配置，首次写入时按闸门提示处理)',
  );
  recordBoot('apply-done', `enforcement=${config.enforcement} inspect=${config.registerInspectTool}`);
}

/**
 * 读某个会话的轮记存盘，按（canonical）会话过滤，撞号条目丢弃。
 *
 * ⚠️ **必须是模块级**（2026-11-23 定案）：这个函数原先定义在路由闭包里，
 * 而「轮记 · 拦」闸门在 `installListeners` 闭包里调它 —— 两个闭包互不可见，
 * 于是闸门每次真正要拦的时候都抛 `storedNotesOf is not defined`，
 * 被自己的 try/catch 吞掉 ⇒ **看起来就是"没轮记也不拦"**（用户报了三次）。
 * 教训：跨闭包共用的工具函数一律放模块级，别靠"都写在同一个文件里"。
 */
function storedNotesOf(file, sid) {
  const all = readRoundNotes(file);
  if (all === null || typeof all !== 'object') return {};
  const want = canonicalSessionId(sid);
  // 2026-11-24：禁止"空 session ⇒ 合并所有会话"。早先这么干会把 A 会话的轮记
  // 显示到 B 会话（尤其空会话/临时会话），同 key 还会整条丢掉。调用方必须给会话。
  if (want === '') return {};
  const out = {};
  const from = new Map();
  for (const [k, v] of Object.entries(all)) {
    if (want !== '' && canonicalSessionId(k) !== want) continue;
    if (v === null || typeof v !== 'object') continue;
    for (const [rk, rv] of Object.entries(v)) {
      const ck = canonicalSessionId(k);
      const prev = from.get(rk);
      // 比较要用 **canonical**：同一会话可能同时存在 `session-<uuid>` 与裸 UUID
      // 两份档（历史遗留），那是同一个会话的两份，不能当成"两个会话撞号"丢掉。
      if (prev !== undefined && prev !== ck) {
        // 同一个 key（比如 `turn:43`）在两个会话里都存在 ⇒ **分不清是谁的**。
        // 撞号就整条丢掉——宁可少一条，也不能张冠李戴（"轮记串会话"）。
        out[rk] = undefined;
        from.set(rk, '');
        continue;
      }
      if (prev === '') continue;
      out[rk] = rv;
      from.set(rk, ck);
    }
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

/**
 * 装载自检：把关键步骤追加写入 `~/.dsh/plugin-data/hard-constraints/boot.log`。
 *
 * 为什么需要它：`ctx.logger` 的去向在本机不可观测，而“插件到底加载到哪一步”
 * 只能靠重启后的行为反推（代价极高）。这里把事实写进文件，一次重启即可定论。
 * **自身的任何失败都必须静默**——自检不能成为新的故障源。
 */
const BOOT_ROTATE_BYTES = 8 * 1024 * 1024;
const BOOT_KEEP_TAIL_LINES = 400;
const BOOT_KEEP_STARTS = 40;

/** 轮转阈值：`DSH_HC_BOOT_ROTATE_BYTES` 可覆盖（只给测试用，免得造 8MB 文件）。 */
function bootRotateBytes() {
  const override = Number(process.env.DSH_HC_BOOT_ROTATE_BYTES);
  return Number.isFinite(override) && override > 0 ? override : BOOT_ROTATE_BYTES;
}

/**
 * `boot.log` 自转（2026-12-14 新增）。
 *
 * 真机现状：190776 行 / 29.9 MB，**一辈子不清理**。而重启 worker 的启动验证要读它尾巴，
 * 每次统计/排障也都要扫全文件 —— 每多一行都是纯成本，且不断增长。
 *
 * 轮转的**唯一难点**是不能丢判据：`decideRestart`／重启判定要读「最近两个不同 pid 的
 * `apply-start`」。所以保留区必须是「所有 apply-start + 最后 N 行」，而不是单纯截尾。
 * 顺序也必须是「先备份完整文件 → 再原子替换」，中途崩了不至于既没备份又没日志。
 */
export function rotateBootLog(file) {
  try {
    if (!existsSync(file)) return;
    if (statSync(file).size < bootRotateBytes()) return;
    const lines = readFileSync(file, 'utf8').split('\n');
    const starts = lines.filter((line) => line.includes('\tapply-start\t')).slice(-BOOT_KEEP_STARTS);
    const tail = lines.slice(-BOOT_KEEP_TAIL_LINES);
    const seen = new Set();
    const keep = [];
    for (const line of [...starts, ...tail]) {
      if (line.trim() === '' || seen.has(line)) continue;
      seen.add(line);
      keep.push(line);
    }
    copyFileSync(file, `${file}.1`); // 完整备份（覆盖上一份，只留一代）
    const tmp = `${file}.rotating`;
    writeFileSync(tmp, `${keep.join('\n')}\n`, 'utf8');
    renameSync(tmp, file);
  } catch {
    /* 轮转失败绝不能影响启动，更不能让日志丢失 */
  }
}

/**
 * `hook-error` 的**限流**（2026-12-14）。
 *
 * 真机证据：8 小时内同一个 label+文案被写了 **1940 次**（`noteActivity is not defined`）。
 * 刷屏有两个坏处：① 30MB 日志里有用的行被淹掉；② 每次 append 都是一次 open/write/close。
 * 这里按「label + 文案前 80 字」去重：同一件事 10 分钟内只写一行，并附上"这段时间又发生几次"。
 * 注意：**只限流，不吞**——首次一定写，之后每个窗口写一行带计数的，出问题时证据仍在。
 */
const HOOK_ERROR_QUIET_MS = 10 * 60 * 1000;
const hookErrorSeen = new Map();

/**
 * 错误信息（只取一句话，避免把整个栈塞进提示）。
 *
 * ⚠️ **必须模块级**（2026-12-14 真机第三轮）：它原来声明在 `apply()` 内部，
 * 而新加的 `reportHookError` 在模块顶层调用它 ⇒ `describeError is not defined`
 * ⇒ 被自己那个 catch 吞掉 ⇒ **限流那一行一次都没写出去**（测试里表现为"文件是空的"）。
 * 这和 2026-11-23 的 `storedNotesOf is not defined`、今天的 `noteActivity` 是同一类错误：
 * **跨作用域共用的纯函数一律放模块级**，别再靠"都写在同一个文件里"。
 */
export function describeError(error) {
  if (error instanceof Error) return error.message;
  if (error === null || error === undefined) return String(error);
  if (typeof error === 'string') return error;
  // 不能直接 String(error)：普通对象会变成 `[object Object]`。
  // 真机 pid=9820 就留下过一条 `agent/pre-step（轮记采集）: [object Object]`，
  // 等于"报了错但什么都没说"，比不记还费解。优先取 message / code，再退 JSON。
  if (typeof error.message === 'string' && error.message !== '') return error.message;
  if (typeof error.code === 'string' && error.code !== '') return `${error.code}: ${String(error.message ?? '')}`.trim();
  try {
    const json = JSON.stringify(error);
    if (typeof json === 'string' && json !== '{}') return json.slice(0, 200);
  } catch {
    // 循环引用 / BigInt / 带 getter 的怪对象：继续往下退
  }
  return String(error);
}

export function reportHookError(label, error, now = Date.now()) {
  try {
    const message = describeError(error).slice(0, 120);
    const key = `${label}|${message.slice(0, 80)}`;
    const rec = hookErrorSeen.get(key);
    if (rec !== undefined && now - rec.lastAt < HOOK_ERROR_QUIET_MS) {
      rec.suppressed += 1;
      return;
    }
    const suppressed = rec?.suppressed ?? 0;
    hookErrorSeen.set(key, { lastAt: now, suppressed: 0 });
    // 上限只是防"未知 label 把内存撑大"，正常情况远到不了
    if (hookErrorSeen.size > 300) hookErrorSeen.clear();
    const repeat = suppressed > 0
      ? `（此前 10 分钟内又 ${suppressed} 次，已省略）`
      : '';
    recordBoot('hook-error', `${label}: ${message}${repeat}`);
  } catch {
    /* 记录失败不影响兜底 */
  }
}

function recordBoot(step, detail) {
  try {
    // `DSH_HC_BOOT_LOG` 可改到别处 —— 只给探针/自测用，免得测试往用户的真日志里灌行
    //（与 `DSH_HC_ROOT_STORE` 同一个套子）。
    const override = process.env.DSH_HC_BOOT_LOG;
    const file = typeof override === 'string' && override.trim() !== ''
      ? override
      : join(homedir(), '.dsh', 'plugin-data', 'hard-constraints', 'boot.log');
    mkdirSync(dirOf(file), { recursive: true });
    // 只在**进程启动那一条**检查体积：每写一行都 stat 是纯浪费，而启动时的增长才是主因。
    if (step === 'apply-start') rotateBootLog(file);
    appendFileSync(file, `${new Date().toISOString()}\tpid=${process.pid}\t${step}\t${detail}\n`);
  } catch {
    /* 自检失败不影响插件 */
  }
}

/**
 * 后台任务的**安全发射器**（2026-12-13，未处理 rejection 专项审计）。
 *
 * 为什么需要：`void someAsync()` 是"我不等你"的惯用写法，但它**没有 catch**。
 * 只要那个 promise 最终 reject，Node 就按 `unhandledRejection` 处理 ——
 * Node 24 的默认行为是**直接 exit(1)**，宿主把宿主进程退出当 fatal，弹崩溃窗。
 * 这不是假想：2026-12-12 就是 `void buildVectors()` 里一个 BigInt 抛错，
 * 整台 DSH 被关掉，用户看到"应用无法启动或意外停止"。
 *
 * 本函数把「发射」与「留痕」绑在一起：rejection 被吞掉，但一定进 boot.log。
 * `setTimeout` 回调里的 `void` 同样用它 —— 外层 try 只护同步部分，护不住异步 rejection。
 */
function fireAndForget(label, promise) {
  try {
    Promise.resolve(promise).catch((error) => {
      try { recordBoot(label, `后台任务失败：${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`.slice(0, 260)) } catch { /* 日志失败不管 */ }
    });
  } catch (error) {
    // promise 在创建时就同步抛出（例如函数不是 async 但直接 throw）
    try { recordBoot(label, `后台任务同步失败：${String(error)}`.slice(0, 260)) } catch { /* 同上 */ }
  }
}

/** 是否普通对象（schema 与运行时都要用）。 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Loader 配置 schema。
 * 每一项都有默认值：用户只写想改的那几项即可，其余走默认。
 */
export const Config = z.object({
  enabled: z.boolean().default(true),
  archiveRoots: z.array(z.string()).default([]),
  /**
   * 已绑定的归档根（持久化版，2026-10-23）：`<键>=<绝对路径>`。
   * `archiveRootBySession` 的键是会话 ID；`archiveRootByWorkspace` 的键是工作目录。
   * 会话里临时说的那句声明只活在内存里，重启即丢；写在这里的不丢。
   */
  archiveRootBySession: z.array(z.string()).default([]),
  archiveRootByWorkspace: z.array(z.string()).default([]),
  enforcement: z.union(['hard', 'soft']).default('hard'),
  taskDetection: z.union(['auto', 'always']).default('auto'),
  inspectFinalOutput: z.boolean().default(true),
  registerInspectTool: z.boolean().default(true),
  /** 注册 `quick_ref_read`（速查读取工具，替模型自动记账）。 */
  registerQuickRefTool: z.boolean().default(true),
  /** 注册 `round_note_write`（轮记写入工具，替代末尾写【轮记】）。 */
  registerRoundNoteTool: z.boolean().default(true),
  /**
   * 交付报备工具（2026-12-04）。默认开；关掉就等于回到"只靠正文里那四个字"的老做法。
   * 会话级开关在设置页「收尾 → 收尾报备」：关档时该工具被 deny（见 `syncGateToolVisibility`）。
   */
  registerDeliveryTool: z.boolean().default(true),
  /** 注册 `recycle_bin_delete`（把文件/目录移进回收站，替代 shell 删除）。 */
  registerRecycleTool: z.boolean().default(true),
  /** 是否注册 `dsh_memory_map` 记忆引用图工具（2026-11-03：双向查引用与确切路径）。 */
  registerMemoryMapTool: z.boolean().default(true),
  /** 是否注册 `switch_channel` 手动切换工具（自动判定冻结后的逃生门）。 */
  registerChannelTool: z.boolean().default(true),
  /**
   * 注册 `search_local`（本地语义检索，2026-12-11 用户定）。
   * 默认开；没有 `models/bge-small-zh-v1.5/` 或没装 `onnxruntime-node` 时自动降级成纯词法，不会报错。
   */
  registerSearchTool: z.boolean().default(true),
  /**
   * 多模型协同（子智能体）—— P1 骨架（2026-11-26）。
   * worker = 用便宜/合适的模型去干独立小活的子智能体；正式开关在设置页（P3 接）。
   *
   * ⚠️ 两个 "provider" 别混（2026-11-26 真机踩到）：
   * `workerBackend` 是**子代理后端**（spawn=零上下文 / fork=继承父对话）；
   * `workerLlmProvider` 才是**模型供应商**（opencode-go / deepseek-account / …）。
   */
  workerBackend: z.string().default('spawn'),
  /**
   * 模型供应商默认**留空 = 继承父会话**，不猜 id。
   * ⚠️ 这里曾经默认 'ocg'（我自己的简称，不是真 id）——settings.json 一旦缺失，
   * 派活就拿这个假 id 去开子代理，起来即秒死（2026-11-26 F14）。真 id 形如
   * `opencode-go` / `deepseek-account`，只有设置页里选过的才写进来。
   */
  workerLlmProvider: z.string().default(''),
  workerModel: z.string().default(''),
  workerReasoningEffort: z.string().default(''),
  /** 是否注册 `dsh_worker_run` 派活工具（P2 起的正式名）。 */
  registerWorkerProbeTool: z.boolean().default(true),
  /** 是否注册子智能体汇报闸 `dsh_report_result` / `dsh_report_list`（P2）。 */
  registerWorkerReportTools: z.boolean().default(true),
  /** 汇报正文的字数上限（超了会被退回让 worker 重报）。 */
  workerReportCap: z.number().default(1500),
  /** 制作类产出是否必须落在归档根（含会话工作目录）之下。 */
  requireArchiveRoot: z.boolean().default(true),
  /**
   * 制作类约束总开关（2026-10-12）：`false` = 只保留第 7 条删除兜底与第 9 条中文闸门。
   * profile 根上的全局实例设 `false`；生产模式预设里的实例保持默认 `true`。
   */
  productionConstraints: z.boolean().default(true),
  /** 系统临时目录（%TEMP%）是否算合规落点：只放过临时脚本／中间产物，产出仍须进归档根。 */
  allowTempDir: z.boolean().default(true),
  /**
   * 速查记忆前置闸门（**已由设置页档位接管，此键仅为兼容保留**）：
   * 2026-11-23 起闸门/提醒只认会话逐条档位 `quickRef`，本键不再参与判定。
   */
  quickRefGate: z.union(['off', 'notice', 'steer']).default('steer'),
  /**
   * **统一系统提示词**（2026-12-03，默认关）。
   *
   * 开 = 用本插件写的一份判据式提示词，通过官方 `PromptSection.complete = true` 通道
   * **整段替换**宿主的系统提示词（persona、20 个 `TOOL_*`、`harness:identity` 全不出现在上下文里）。
   *
   * 为什么默认关：这是全项目唯一一处"可能让所有会话开不了口"的开关 ——
   * 若同时存在第二个 `complete: true` 段，宿主的 `assemble()` 会直接抛错，
   * 而它每轮每请求都要跑。要开就确认别处没有第二份（开机日志 `unified-prompt` 那行会写清楚）。
   */
  unifiedPrompt: z.boolean().default(false),
  /**
   * 输入框左侧的「速查·强制」按钮（2026-11-23 用户定：**默认关掉**）。
   *
   * 关掉时：按钮不渲染、`/quickref/state` 报 `disabled`、`/quickref/set` 拒收 ——
   * 但**代码全留着**，要恢复只需在 profile 里把它设成 `true`。
   * 为什么停用：它同一个开关文件全局共享，页面只在挂载时问一次状态，
   * 于是"时亮时不亮、来回切两次才认"，而它想干的事（没读速查就拦）
   * 设置页的「速查前置」档位已经能表达，且是**按会话**的。
   */
  quickRefForceButton: z.boolean().default(false),
  /**
   * 上下文卫生（2026-10-22）：只给“什么时候可以折叠”的行为规范，
   * **不裁剪、不删除任何历史消息**，不改变宿主计费。
   * `off` = 不提；`notice` = 一段简短规则；`guide` = 规则 + 折叠时的写法要求。
   */
  contextHygiene: z.union(['off', 'notice', 'guide']).default('notice'),
  readWindowGate: z.union(['off', 'steer']).default('steer'),
  readWindowMaxBytes: z.natural().default(131072),
  readWindowTool: z.string().default('read'),
  readWindowMaxLines: z.natural().default(1200),
  outputBudgetGate: z.union(['off', 'steer']).default('steer'),
  outputBudgetChars: z.natural().default(1200000),
  /**
   * 自动工具通道（标准原生工具 vs PTC 程序化调用）：
   * `off` = 不管；`notice` = 只判定并提示；`enforce` = 判为 PTC 时拦掉非 `run_code` 的直接调用。
   */
  autoChannel: z.union(['off', 'notice', 'enforce']).default('off'),
  /** 目录实测文件数达到多少就算批量型。 */
  autoChannelMinFiles: z.number().default(5),
  /** 覆盖内置批量语义词（空数组 = 用 core 的 DEFAULT_BATCH_KEYWORDS）。 */
  autoChannelKeywords: z.array(z.string()).default([]),
  /** 追加“强制走 PTC”的正则。 */
  autoChannelPatterns: z.array(z.string()).default([]),
  /** 首次非只读工具调用后冻结通道判定（用户要求：“已经开始使用工具就不识别了”）。 */
  autoChannelFreezeAfterTools: z.boolean().default(true),
  /** 只在本轮消息出现“文件／目录”信号时才判定（用户要求：“选中文件时才进行识别”）。 */
  autoChannelRequireFileSignal: z.boolean().default(true),
  /**
   * PTC 通道的传输工具名（默认 run_code）。
   * 必须可配：拦截逻辑靠它放行“这条通道的那一个工具”，若 DSH 改了工具名而这里还是旧名，
   * 就会把**唯一的通道也拦掉** → 会话卡死。
   */
  autoChannelPtcTool: z.string().default('run_code'),
  /**
   * 工具按需披露（progressive tool disclosure）：
   * `off` = 全部工具照旧一次性可见；`core` = 只暴露核心工具，其余按需用 `load_tools` 取回。
   *
   * 为什么默认开：插件装得越多，每轮请求的 tool schema 越大，模型在几十个工具里
   * 挑一个的准确率也越低。白名单模式还有个副作用是**我们想要的**：别的插件后来
   * 注册的工具天然落在名单外，不必知道对方是谁、也不必维护名单。
   *
   * ⚠️ 与 PTC「强制程序通道」互斥：宿主不允许把 `run_code` 写进白名单
   * （`tools.restrict` 见 dsh-tools/lib/index.js:581），而白名单又会把它一并拦掉
   * （`:395` 的 `admits`）。所以判定走 ptc 时披露会自动让位，切回 native 再重装。
   */
  toolDisclosure: z.union(['off', 'core']).default('core'),
  /** 披露模式下额外常驻的工具名（内置核心之外，写错的名字会被忽略并记日志）。 */
  toolDisclosureCore: z.array(z.string()).default([]),
  notifyIntervalMs: z.number().default(1800000),
  extraIntentPatterns: z.array(z.string()).default([]),
  /** 追加“**不算**制作”的正则（优先级最高，可压过内置强词表）。 */
  extraExcludePatterns: z.array(z.string()).default([]),
  pathArgumentKeys: z.array(z.string()).default([
    'file_path',
    'path',
    'target',
    'file',
    'paths',
    'files',
    'directory',
    'dir',
  ]),
  memoryFiles: z.object({
    quick: z.string().default(DEFAULT_MEMORY.quick),
    mistakes: z.string().default(DEFAULT_MEMORY.mistakes),
    commonSense: z.string().default(DEFAULT_MEMORY.commonSense),
    ironRules: z.string().default(DEFAULT_MEMORY.ironRules),
  }),
  toolNames: z.object({
    // ⚠️ 必须与 core.js 的默认值**同源**：这里曾经写成 readOnly: []，
    // 而空数组不会被 pickList 当“没配”回退 → 真机上只读工具表是空的，
    // 连 read/grep 都会被落点闸门拦；单测绕过 schema，所以一直没暴露（2026-10-12 审计）。
    write: z.array(z.string()).default([...DEFAULT_WRITE_TOOLS]),
    shell: z.array(z.string()).default([...DEFAULT_SHELL_TOOLS]),
    readOnly: z.array(z.string()).default([...DEFAULT_READ_TOOLS]),
  }),
  memoryBackupMarker: z.string().default('未压缩完整档'),
  memoryBackupKeep: z.natural().min(1).default(2),
  /** 第 9 条（说中文）：off / notice / enforce，enforce 会主动插纠正消息并可在屡教不改时中断本轮。 */
  languageGate: z.union(['off', 'notice', 'enforce']).default('enforce'),
  /** 中文闸门的覆盖范围：main = 只管主会话；all = 连子代理一起管。 */
  languageScope: z.union(['main', 'all']).default('main'),
  /**
   * 全局纪律的注入范围：main = 只注入主会话；all = 连子代理一起注入。
   *
   * 2026-11-24 用户明确口径：「各种设置、要求写记忆、要求收尾的，不应该对子智能体生效，
   * 应该只对主智能体生效；包括各种提示词注入，子智能体只承担主智能体派给它的工作。」
   * 默认 main —— 子代理只该做被派的那一件活，收到「写轮记／收尾报备／速查定位」这类
   * 主对话规矩只会打乱它的任务（实测：子代理收尾时照着交付闸门格式回了「记录已完成」）。
   */
  injectScope: z.union(['main', 'all']).default('main'),
  languageCorrectionsPerTurn: z.number().default(1),
  languageHardStopAfter: z.number().default(2),
  languageMinWords: z.number().default(12),
  languageMaxHanRatio: z.number().default(0.15),
});

/**
 * 从某个作用域里取出压缩引擎并包装 `summarize()`（实现见 `lib/compaction-prompt.js`）。
 *
 * 必须是**模块级**函数，不能放进 `apply()` 里：`installListeners()` 里也要调它
 * （重启后老会话走 pre-step 补包那条路），而 `installListeners` 与 `apply` 不是同一个
 * 作用域。2026-12-03 就因为这个把 `tryWrapCompaction` 写进了 `apply()`，`agent/pre-step`
 * 回调里一调就 `ReferenceError`；`neverThrow` 把它吞成一条 warn ⇒ pre-step 被截断，
 * 「制作意图识别」整条静默失效（smoke 那条用例就是因此变红的）。
 *
 * 重复包装由引擎上的 `engine[WRAPPED]` Symbol 拦住（不是全局布尔）：
 * 每个 agent 可能各有自己的 isolated 引擎，必须逐个包。
 *
 * @param {object} scope 作用域上下文（根 ctx 或 `agent.ctx`）
 * @param {string} source 日志里用来区分是哪条路（`root` / `agent:<sid>`）
 * @param {object} [ownerCtx] 需要挂 dispose 清理的那个 ctx（只有根路径需要）
 * @param {boolean} [quietWhenMissing] 取不到时静默
 * @returns {boolean} 是否包装成功
 */
function tryWrapCompaction(scope, source, ownerCtx, quietWhenMissing, agent) {
  // 隔离组里的服务**不在 Context 上**：`agentPresets.serviceFor(agent, 'compaction')` 才是官方读法。
  // 2026-12-03 真机日志把这条路逼出来了 ——
  //   `skipped（agent:…：没有 compaction）` × 3
  // 证明 `agent.ctx.get('compaction')` 同样取不到，isolate 的服务必须走 serviceFor。
  //
  // ⚠️ 这里**必须用传进来的 ctx**，不能用 `hostCtx`：
  // 本函数是模块级的，`hostCtx` 是 `createRuntime` 内部的 `let` —— 直接引用会
  // `ReferenceError: hostCtx is not defined`，被 recordBoot 记成一行 ERROR 后**降级成 skipped**，
  // 表面现象是"A 一直装不上"，而不是"代码坏了"。上一轮就是这么炸的（真机日志 pid=19176）。
  const svcCtx = ownerCtx ?? scope;
  let isolated;
  if (agent !== undefined && agent !== null) {
    try {
      // `svcCtx.get` 取不到 agentPresets 时**要说出来**，否则又是一次"看起来在跑其实没跑"。
      const hasGet = typeof svcCtx?.get === 'function';
      const presets = hasGet ? svcCtx.get('agentPresets') : undefined;
      const hasServiceFor = typeof presets?.serviceFor === 'function';
      if (!hasGet || presets === undefined || presets === null || !hasServiceFor) {
        recordBoot('compaction-opt', `diag(serviceFor): hasGet=${hasGet}, agentPresets=${presets === undefined || presets === null ? '无' : '有'}, serviceFor=${hasServiceFor}`);
      } else {
        isolated = presets.serviceFor(agent, 'compaction');
        // 2026-12-03 真机教训：日志只写"有引擎"是不够的 —— 引擎包上、开关却是 false 时，
        // 压缩那一刻照样走原生，而日志看起来一切正常。把开关一起打出来。
        const sidOfAgent = agent?.session?.id ?? agent?.session?.sessionId ?? '';
        recordBoot('compaction-opt', `diag(serviceFor): 返回 ${isolated === undefined || isolated === null ? '空' : '有引擎'}, 开关=${isPromptOptEnabled(typeof sidOfAgent === 'string' ? sidOfAgent : '') ? '开' : '关'}`);
      }
    } catch (error) {
      recordBoot('compaction-opt', 'ERROR(serviceFor): ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  const handle = wrapCompactionInScope(scope, {
    source,
    engine: isolated,
    quietWhenMissing: quietWhenMissing === true,
    isEnabled: (sessionId) => isPromptOptEnabled(sessionId),
    onError: (error) => recordBoot('compaction-opt', 'ERROR: ' + (error instanceof Error ? error.message : String(error))),
    log: (message) => recordBoot('compaction-opt', message),
  });
  if (!handle.wrapped) return false;
  COMPACTION_OPT_WRAPPED = true;
  if (ownerCtx !== undefined && typeof ownerCtx.on === 'function') {
    // 同型第二处（见 /worker 路由那段的长注释）：cordis 3 不再 emit 'dispose'。
    // 这里不清理的后果比路由更隐蔽：插件重载一次就多包一层 compaction，
    // 于是同一份上下文被**多重包装**反复裁剪 —— 不会报错，只是折叠结果越来越怪。
    const releaseCompactionWrap = () => {
      COMPACTION_OPT_WRAPPED = false;
      try { handle.unwrap(); } catch { /* 卸载失败不影响退出 */ }
    };
    if (typeof ownerCtx.effect === 'function') ownerCtx.effect(() => releaseCompactionWrap);
    else if (typeof ownerCtx.on === 'function') ownerCtx.on('dispose', releaseCompactionWrap);
  }
  return true;
}

/** 提示段的标题：出现在系统提示里，便于一眼确认插件生效。 */
/**
 * 改动前的牵连自检（2026-11-22 用户要求）。
 *
 * 为什么放常驻提示段、而不做每轮注入：这段是“规矩”，不是“状态”。
 * 状态说明每步重算不进历史；规矩说一次就够，重复注入只会占上下文、还可能把前缀冲掉。
 * 真正动手时模型自己会回头看这段——配合速查里“中途也一样”那条一起用。
 */
/**
 * 每轮结尾写轮记（2026-11-22 用户要求，对齐另一侧的做法）。
 *
 * 为什么值得单列一段：窗口被压缩、老轮次被折叠之后，"那几轮到底干了什么"
 * 只剩轮记能回答。它由**当轮自己**写下，比事后重建准。
 */
const ROUND_NOTE_GUIDE = [
  '## 每轮结尾 · 写轮记',
  '**轮记是写给模型看的，正文是写给用户看的**。正文可以有解释、铺垫、例子；'
    + '轮记只留结论与状态 —— 三轮以后那轮正文会被折掉、由轮记替代，所以轮记必须能独立成立：不看正文也知道这轮想要什么、做到哪、下一步接什么。',
  '- 不写「如上所述」「见上文」，指代一律写实（文件、行号、函数名、结论）；',
  '- 不写过程与客套，只写结果、关键决定、下一步；',
  '- 一句压住，别展开成段。',
  '这一轮用户说得比较长（约 188 字以上）时，收尾**调一次 `round_note_write`**：',
  '```',
  'round_note_write({',
  '  user: "这一轮他要什么（一句，写实）",',
  '  done: "做到哪、关键结论、下一步（一句压住）",',
  '  project: "（可选）这个项目是干什么的、怎么干的、有哪些功能"',
  '})',
  '```',
  '短寒暄、一句问一句答不用写。',
  // 2026-12-03 用户新需求：项目定义。目的原话是"防止模型出现记忆混乱"。
  // 用户给的内容口径：「简略的说明这个项目是干什么的、以及每个功能大致是怎么做的，
  // 每一条说明基础名称能看懂就行，但覆盖的一定要足够全面」。
  '### `project`：项目定义',
  '**它是"我是谁"，不是"我今天干了什么"。** 一句话说清两件事：',
  '- **干什么的**：这个对话／这个项目在解决什么问题、产出是什么；',
  '- **怎么干的**：用了什么手段实现的（架构／机制／关键工具），一句话带过即可；',
  '- **功能清单**：把**每一个**功能都点一遍 —— 只写**能认出来的名字 + 一句"大致怎么做"**，'
    + '不展开细节。要求是**覆盖全面、表述简短**：漏掉一个功能比写得粗糙更糟，'
    + '因为漏掉的会变成"我根本不知道有这东西"。',
  '写的时候守三条：',
  '1) **别写流水账**：不写日期、不写轮次、不写"今天修了 xx bug"——那些属于轮记；',
  '2) **写的准**：只写你确信存在的功能，不确定的宁可不写（它每轮都在提示里，写错会一直带偏）；',
  '3) **写整条**：这是**整条替换**，不是追加。功能变多／改名／删掉时，重写全文，别只补一句。',
  '**什么时候写**：第一次真正弄清这个项目是干什么的时候（通常第一两轮）写一次；'
    + '之后**功能有实质增减**时重写。若设成"拦"档，则**每轮收尾都要更新一次**——'
    + '内容确实没变也照原样写一遍（成本很低），这样保证它永远不是过期版本。',
  '写好后它会**常驻在提示里**（不必回查、不必重述），所以别在正文里再复述一遍定义。',
  '**别再把 `【轮记】` 写在回复正文里**（2026-11-23 换的做法）：那种写法只进归档 md，'
    + '面板按宿主轮次对齐、读的是工具写进去的那份，写正文里面板看不见。',
  // 2026-11-26 用户定：轮记最多占 prompt 33%，更老的会被移出上下文（存储与面板不动）。
  // 提示词必须跟着说，否则模型发现"老轮记不见了"会当成自己记错，或者干脆重复劳动。
  '**轮记有预算**：它在上下文里最多占 prompt 的 33%。超了以后**最老的若干条会被移出上下文**，'
    + '原位换成一行指针 —— 那只是"不在眼前"，`round-notes.json` 与轮记面板里**一条都没少**。',
  '- 要回查"之前做过什么"，调 `round_note_read`（可按关键词过滤）：'
    + '`round_note_read({ keyword: "档位" })`。用户说"上次那个/之前做过"时，'
    + '**先查轮记**（比翻旧正文快得多），再查速查；两者都查不到才说"没查到"。',
  '- 所以放心写：**该写清的写清**，不要为了省地方压缩结论；不会因为写长就被截断或被丢掉。',
].join('\n');

const RIPPLE_CHECK_GUIDE = [
  '## 改之前的牵连自检',
  '每次要改一处东西，先花一步想：这块**连着谁**、以前有没有做过相关的。'
    + '不用长篇推演，但至少按这三条过一遍：',
  '- 查一下：速查里有没有这件事的记录？有的话先按指针读那一小段，别凭记忆。',
  '- 想一想：这次改动会不会牵连到别处？共用同一批逻辑／配置／文件的那个“邻居”，'
    + '改完之后还成不成立？',
  '- 收个口：被牵连到的地方，要么一并处理，要么明确说“这里没动、为什么没事”；'
    + '别改完 A 留下一个悄悄坏掉的 B。',
].join('\n');

/**
 * 轮记缓存：sessionId -> { sig, notes }。
 *
 * 放模块级而不是 apply() 闭包里 —— 路由（registerQuickRefRoutes）是模块级函数，
 * 拿不到闭包内的东西。今天已经在这上面栽过几次了。
 */
const NOTE_CACHE = new Map();

/** 本会话按轮排好的轮记（给设置页/胶囊用）。 */
export function roundNotesFor(sessionId) {
  const hit = NOTE_CACHE.get(sessionId);
  if (hit !== undefined) return [...hit.notes.values()];
  return [];
}

const SECTION_TITLE = '【制作类任务 · 硬约束（全局插件 dsh-context-steward 注入）】';

/**
 * 折叠说明（两处共用：分段注入的 `fold-note` 段，以及统一提示词里补回的那一块）。
 *
 * 抽成常量是 2026-12-03 做的事：统一提示词走 `complete: true` 时宿主与其它段全不出现，
 * 这段必须原样补回去；两处各写一份必然漂移，所以只留一个真相。
 */
const FOLD_NOTE_TEXT = '较早的消息会被**按规律折叠或删除**，这是设计行为，不是数据丢失、也不是故障：'
  + '\n· **老轮次的工具调用与工具结果会被整条删掉**（连 tool_call 一起删，不留占位符、不留空壳）：'
  + '上下文里你看得到的每一条工具调用/结果都是真实发生过的，没有"被折掉的调用"可以去模仿。'
  + '\n  需要被删掉的内容就**重跑那条命令 / 重读那个文件**；'
  + '轮内折叠转存的原文在 `记忆/未折叠原件/`（只供回查，不会在上下文里留路径回执）。'
  + '\n· 轮内折叠（同一轮内涨到轮首 3.33× 才触发）：把当前轮较早的工具调用与结果同样**整条删掉**'
  + '（>2048 字的原文先落盘到 `未折叠原件/`）。'
  + '\n· 更早轮次的正文会被折成一行 `〔已折叠：AI 回复，原 N 字符；前 99 字「…」；结论以正文为准〕`（附【轮记】）——'
  + '那是**正文摘要**，不是调用参数，别拿它当工具入参、也别照抄这个形状去发调用。'
  + '\n· 点过「开启新内容」之后，锚之前的轮按「旧内容」整轮折叠（只留轮记）；'
  + '分界之后的第一条用户消息尾部会带一行 `〔DHC·新内容分界：此前 N 轮已…〕` —— '
  + '要回查细节用 round_note_read 或记忆检索。'
  + '\n· **当前轮的工具结果一条都不折**（搜索/检索结果同样不折）——这是硬规矩，'
  + '为的是每轮只在开头那一次请求破坏缓存'
  + '\n· 报错/失败输出 → 只保**当前轮与上一轮**，更早的整段删掉'
  + '\n· 「未找到／无匹配」这类空结果 → 只保**当前轮**'
  + '\n· 9 轮之前的整轮 → 压成一行轮记'
  + '\n· 用户的原话保 9 轮；思考区保 4 轮（当前轮 + 最近 3 轮）'
  + '\n· 被闸门拦下的补写思考、以及"任务还在跑"这类纯等待思考 → 只保 2 轮'
  + '（判据很窄，宁放过不杀错：正常分析即使提到"等待"也不会被折）'
  + '\n· **`read` 的 `read_type=glance`（只看一眼）**：你看过它并给出下一段回复后，'
  + '下一次请求起这条 read 调用与结果会被整条删掉（不是故障，是你要的「只看一眼」）；'
  + '之后还要用就重新 read，这次给 `keep`。`keep` 的读取按上面的常规轮龄规则走。'
  + '\n**看不到某段内容 ≠ 它没发生过**：先查轮记，再按名读原文；'
  + '不要因为"上一轮的报错不见了"就去重跑命令验证——那是白烧 token。';

/**
 * 跑一个"取提示文本"的函数，抛了就返回空串。
 *
 * 统一提示词里那块是**唯一**的段，任何一块取数抛出去都会让整次请求失败；
 * 这里逐个兜住，坏一块只少一块内容，不至于开不了口。
 *
 * ⚠️ 2026-12-04：光返回空串不够 —— "抛错了"和"本来就是空"在日志上完全一样，
 * 而前者是故障、后者是正常。所以额外提供 `safeTextResult()` 带 `failed` 标志，
 * 诊断行用它区分 `empty`（故障）与 `unset`（正常没有）。本函数保持原签名不动，
 * 免得十几处调用点全改。
 */
function safeText(fn) {
  try {
    const v = fn();
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/** 同 `safeText`，但额外告诉调用方"是不是抛错了"。 */
function safeTextResult(fn) {  try {
    const v = fn();
    return { text: typeof v === 'string' ? v : '', failed: false };
  } catch (error) {
    return { text: '', failed: true, error };
  }
}

/** 全局常驻段（productionConstraints=false，profile 根上的全局实例）的标题。 */
const SECTION_TITLE_MINIMAL = '【全局硬约束 · 常驻部分（dsh-context-steward 注入）】';

/**
 * 九条铁律的前 8 条（第 9 条由 {@link languageRuleText} 按档位生成）。
 *
 * 2026-10-12 拆成数组的原因：用户要求“制作类约束的唯一触发前提＝选中生产模式”，
 * 于是 profile 根上会有一个 `productionConstraints=false` 的**全局实例**（只负责第 7、9 条），
 * 它需要单独取用其中两条，不能把九条整段塞给非生产模式的会话。
 */
const IRON_RULE_LINES = Object.freeze([
  '1. 原始资源先归档：贴图／音效／源码／原始素材一律进项目专属归档文件夹，分类清晰；每个版本可另开子目录。',
  '2. 记忆四件套：项目必须有“速查记忆文件”（目录，指向下面三个本子）＋专属错题本＋常识记忆本＋铁律记录本；四者位置在速查记忆文件里置顶标注。',
  '3. 速查记忆文件只放**目录**：结论 ＋ `文件:行号` ＋ 详解序号，正文进本子或 记忆\\功能详解\\；'
    + '**不设体积上限**（项目越大条目越多是正常的），但瘦身时只搬走变更流水账、**不许丢结论与指针**。',
  '4. 记忆留档由**插件自动**完成：你改写本子前，插件会自己把当前版本复制成一份「未压缩完整档」'
    + '（每个本子只留 2 份，多的自动搬进同目录的 留档\）；你只要在新文件里写一行“完整档见 …-未压缩完整档-*.md”，'
    + '**不要自己再复制一遍**（那会多出一份无用档）。',
  '5. 拿不准就问用户：遇到“自己查半天不如问一句”的事，直接问——一次问 1–3 个**带选项**的问题、'
    + '推荐项放第一，并把每个选项的效果讲清楚（不要只报方法名）；**能查的事实自己查**，别拿能查到的东西去问人。',
  '6. 不确定必须标注，且要标在**说出结论的那一句里**：没把握的话就在当场写“不一定准确／瞎猜的／暂时不知晓”，不许先把没把握的结论当真话说完、等下一轮再回头补——那叫亡羊补牢，听的人已经按错的信息走了一步。事实与推断要分开说：哪一截查证过、哪一截是顺着推的，别混成一句“应该会”。',
  '7. 删除只进回收站：要删电脑文件时移入回收站，绝不直接抹掉（替代命令见下）。',
  '8. 卡住就换思路：被卡住时，回头检查“被当成不重要而漏掉的东西”。',
]);

/**
 * 第 6 条（不确定必须标注）在 {@link IRON_RULE_LINES} 里的下标。
 *
 * ⚠️ 2026-10-23 小夕定的：这一条**不跟着开场提示段走**，改在「快出结果时」单独注入。
 * 理由：写在开场那一段里，等于只在第一句话说过一次；模型读到后面早就忘了，
 * 真要写出结论的时候一个字都想不起来 ⇒ 那一整条形同虚设。
 *
 * 数组本身**不删元素**（RECYCLE_RULE_INDEX 等下标都按原位置算），只在拼接时跳过它。
 */
const HEDGE_RULE_INDEX = 5;

/** 第 7 条在 {@link IRON_RULE_LINES} 里的下标（精简模式要用它）。 */
const RECYCLE_RULE_INDEX = 6;

/**
 * 第 9 条（说中文）的文案。
 * 生产模式实例负责中文闸门；全局精简实例把它关掉（由全局实例统一负责），
 * 两处文案必须自洽，否则提示段会与实际行为不符。
 */
function languageRuleText(config) {
  const shared = '9. 思考与回复一律用中文：思考过程、思考总结、给用户的回复都用中文表达（文件名、代码标识符、引用的英文原文等本身非中文的固定概念除外）。工具调用前后的进度说明、工具之间的分析、最终答复均须中文；中转站外露的 <think>/<thinking>/<analysis> 草稿同样必须用中文，不能把这些标签当作语言豁免。';
  if (config.languageGate === 'off') {
    return `${shared}中文闸门在本实例**已关闭**（由 profile 根的全局实例负责，避免同一个 turn 插两条纠正消息）。`;
  }
  return `${shared}此条带硬闸门：插件逐条检查输出语言，判为“英文为主”时主动插入一条中文纠正消息。`
    + '**只有思考区跑英文时只提醒、不打断**（中转站模型的思考天然可能是英文，不能因此掐掉正在进行的工具调用）；'
    + '只有“给用户的回复”持续甩英文、且那条消息不挂未派发的工具调用时，才会在屡教不改时中断本轮。';
}

/** 九条铁律的完整文本（生产模式提示段的正文）。 */
function ironRules(config) {
  // 第 6 条不在开场给（见 HEDGE_RULE_INDEX 的说明），它在“快出结果时”单独注入
  const carried = IRON_RULE_LINES.filter((_line, index) => index !== HEDGE_RULE_INDEX);
  return ['铁律（按此行动，不要重新推导；第 6 条「不确定必须标注」在快出结果时单独提醒）：', ...carried, languageRuleText(config)].join('\n');
}

/** 闸门状态行：两处提示段共用，避免说法漂移。 */
function gateStatusText(config) {
  return `闸门状态：enforcement=${config.enforcement === 'hard' ? '硬拦截' : '仅提示'}；`
    + `产出落点约束=${config.requireArchiveRoot ? '开启' : '关闭'}；`
    + `制作类约束=${config.productionConstraints === false ? '关闭（只保留第 7、9 条）' : '开启'}；`
    + `中文闸门=${LANGUAGE_GATE_LABEL[config.languageGate] ?? config.languageGate}`
    + `${config.languageGate === 'enforce' ? `（每 turn 最多纠正 ${config.languageCorrectionsPerTurn} 次`
      + `${config.languageHardStopAfter > 0 ? `；回复连续 ${config.languageHardStopAfter} 次不改才中断本轮（思考区英文只提醒、不中断；消息挂着未派发工具调用时一律不中断）` : '，不中断'}）` : ''}；`
    + `覆盖范围=${config.languageScope === 'main' ? '仅主会话' : '含子代理'}；`
    + '被拦截时不要反复重试同一种写法，照拦截信息里的替代做法执行。';
}

/** 回收站替代命令（闸门拒绝时原样回给模型，避免它继续试别的删法）。 */
const RECYCLE_BLOCK = `【拦截】经验之谈第 7 条：删除电脑文件必须移入回收站，禁止直接删除。

**最省事的做法：直接调工具 \`recycle_bin_delete\`**（\`paths\` 一行一个绝对路径，文件/目录都行，
移进回收站、可还原；系统目录会被它拒绝）。不要再写 shell 删除命令。

确实要手写命令时才用（Windows PowerShell 5.1 自带，无需安装）：
${RECYCLE_HINTS.general}
⚠ 这条闸门是**按命令文本**匹配的（宁可误拦、不可漏检）。
   2026-11-23 已改进：引号字面量与 here-string 正文里的"提到删除"不再算命中
   （写文档/写脚本不会再被整次拒绝）；但**真去执行**的写法照旧拦，包括 \`pwsh -Command "…"\` 里嵌的。
   仍被误拦时：要么改用 \`recycle_bin_delete\`，要么把词拆开拼接（例：'Remove' + '-Item'）。`;

/**
 * 「读速查」要读到多少行才算真读过（2026-11-02 加，修“名存实亡”）。
 *
 * 实测依据：本会话 81 次读速查里，31 次（38.3%）只读 1~5 行，其中 20 次是 `offset=1 limit<=5` ——
 * 那不是定位，只是把闸门糊过去。旧判据“碰一下就算读过”等于奖励敷衍。
 * 取 10：速查每行是一条命中行，10 行足够命中 1~3 条相关条目。
 */
const QUICKREF_MIN_LINES = 10;

/**
 * 「强制读速查」最多拦几次，超过就降级放行（防死锁，2026-11-23 从 OpenCode 版移植回来）。
 *
 * 事故（2026-11-03，错题本 73）：在 DSH 版上，子代理会话被「强制读速查」锁死 ——
 * 它的工具通道被裁成只剩 run_code，而读速查必须靠 run_code 里的 read，
 * 于是「闸门 → 放行 run_code → 读速查 → 解锁」的第一步就被切断，11 次尝试全部被拦，整轮零产出。
 * 教训：**闸门的解锁条件必须由闸门自己可达**；做不到就降级放行，并且说清为什么放行。
 *
 * 移植遗漏（2026-11-23 审计）：OpenCode 版早就加了这道阀（`QUICKREF_MAX_BLOCKS`），
 * DSH 版重构时没跟上 —— 真机线程一旦开启强制开关且读不到速查，就会无限拦截。
 */
const QUICKREF_MAX_BLOCKS = 3;

/**
 * 这次 read 实际读了多少行（用于判断“真读”还是“应付”）。
 *
 * @param args - 工具调用参数。
 * @returns 行数；不是 read 或没给 limit 时按 `offset` 之后的默认页估。
 */
function quickRefLinesRead(args) {
  const limit = Number(args?.limit);
  if (Number.isFinite(limit) && limit > 0) return limit;
  // 没给 limit：宿主默认读 2000 行上限，算作真读。
  return QUICKREF_MIN_LINES;
}

/** 中文闸门的可读标签（提示段与自查工具共用，避免两处说法漂移）。 */
const LANGUAGE_GATE_LABEL = Object.freeze({
  off: '关闭',
  notice: '仅提示',
  enforce: '硬约束（插纠正消息；屡教不改则中断本轮重来）',
});

/**
 * 系统提示**末尾**那条极短的“速查入口”（2026-10-25 用户要求：看速查老是不被注意到）。
 *
 * 为什么单独一条、而不是把整块搬到最后：宿主的 section 按 `order` 升序拼（查过源码：
 * `a.order - b.order`），工具说明在 1000–3000、`TOOLS_SDK` 5000、交付物引用 9000。
 * 我们的主段用 700 ⇒ **排在所有工具说明之前**，是“最远”的位置。
 * 这一段用 9500，是“最后一眼”的位置；只有几行，所以不会把近因区塞满。
 *
 * 用户的原话（2026-10-25）：“关于已有功能的都要通过速查快速定位；现在使用过程中
 * 总是就开学看一遍，后续就不看了，导致这玩意儿的作用依旧总是形同虚设。”
 * 所以这一段明确写“每次要动已有东西的当口都要回头定位”，不是“开头读一次就完事”。
 *
 * @returns 提示文本（拿不到会话／非生产／没有速查文件时返回空串）。
 */
/**
 * 项目定义那一段提示（2026-12-03 用户新需求）。
 *
 * 用户原话：「用于说明"这个项目是干什么的""这个项目是怎么干的"；防止模型出现记忆混乱」。
 * 为什么放**常驻提示段**而不是每轮注入消息：它是"我是谁、我在干什么"，
 * 不是"这一步要去哪"——每轮注入会占掉历史、还可能把前缀缓存冲掉。
 *
 * 三种情况一律不给（返回空串）：
 *   · 没写过（绝大多数会话）；· 轮记档位 off（两者共用一个开关）；
 *   · 本会话不是生产模式（子代理不背主对话的项目定义）。
 */
export function projectDefSection(assembleContext, runtime) {
  try {
    const agent = assembleContext?.agent ?? assembleContext?.scope;
    const session = runtime.stateOf(agent);
    if (session === undefined || session.production === false) return '';
    // 2026-12-03 用户口径：「项目定义」随轮记开关走（两者共用轮记那一个开关），
    // 它自己没有「关」档 —— 只要有内容就带上，不因为 projectDef 档位是"提示"就把这段吞掉。
    // （`projectDef=block` 只多一层"收尾时必须更新"的强制，提示文本本身照常注入。）
    if (runtime.roundNoteLevelOf?.(agent) === 'off') return '';
    const sid = sessionIdOf(session);
    if (sid === '') return '';
    const text = readProjectDef(projectDefsPath(MODES_DIR), sid);
    if (text === '') return '';
    return [
      '## 本对话的项目定义（你自己先前写下的，**优先于任何临时猜测**）',
      '（这是**索引**：只记有哪些功能、各自怎么实现的。路径／行号／报错原文／'
        + '某轮修了什么都在速查与功能详解里，要用就去查，不要在这一段里找。）',
      text,
      '—— 这一段若已经不准（功能变了、范围变了），用 `round_note_write({ project: "…" })` **整条重写**；'
        + '不要只在正文里更正，那样下一轮就看不见了。写的时候记住它是索引、不是详解。',
    ].join('\n');
  } catch {
    return '';
  }
}

/**
 * 项目定义那块"为什么是空的"——把 5 条返回空的路径分清楚。
 *
 * 为什么需要它（2026-12-04）：`projectDefSection` 有 5 处 `return ''`，
 * 而 `safeTextResult` 只能看见"抛错"一种故障。真机 `pdef=unset` 时，
 * 数据库里明明写着 796 字的定义（会话 `1aaff773-…`，at 19:08:50）——
 * 于是"正常没有"和"取不出来"又一次长得一模一样。
 * 这个函数把这 5 条路径各自的名字吐出来，日志里一眼能分辨。
 *
 * @returns {{text: string, why: string}} `why` 取值见下方注释
 */
export function projectDefSectionWithWhy(assembleContext, runtime) {
  try {
    const agent = assembleContext?.agent ?? assembleContext?.scope;
    const session = runtime.stateOf(agent);
    if (session === undefined) return { text: '', why: 'no-session' };
    if (session.production === false) return { text: '', why: 'not-production' };
    // ⚠️ 档位必须走 `runtime`。这里曾写 `gateLevelOf(session, 'roundNote')` ——
    // 那是 `createRuntime` 内部的嵌套函数，模块层导出的这里根本看不见，
    // 结果每轮 `threw:gateLevelOf is not defined`，项目定义段**静默消失**，
    // 而 `pdef=unset` 又把它记成"正常没有数据"（真机 2026-12-04 抓到）。
    // 同 `hostCtx` 那个病：跨作用域引用 createRuntime 局部，错误被 try/catch 吞成一行。
    if (runtime.roundNoteLevelOf?.(agent) === 'off') return { text: '', why: 'roundNote-off' };
    // 档位 off = 这一段不该出现（「关」档连提示也不给）。
    if (runtime.projectDefLevelOf?.(agent) === 'off') return { text: '', why: 'projectDef-off' };
    const sid = sessionIdOf(session);
    if (sid === '') return { text: '', why: 'no-sid' };
    const text = readProjectDef(projectDefsPath(MODES_DIR), sid);
    if (text === '') return { text: '', why: `not-written(${sid.slice(0, 8)})` };
    return { text: projectDefSection(assembleContext, runtime), why: 'ok' };
  } catch (error) {
    return { text: '', why: `threw:${error instanceof Error ? error.message : String(error)}` };
  }
}
export function quickRefTopLine(config, runtime, assembleContext) {
  if (config.quickRefGate === 'off') return '';
  const agent = assembleContext?.agent ?? assembleContext?.scope;
  const session = runtime.stateOf(agent);
  if (session === undefined || session.production === false) return '';
  // 提醒给不给只看设置页的逐条档位（off = 连这一句也不给）。
  if (runtime.quickRefLevelOf?.(agent) === 'off') return '';
  let target;
  try {
    target = runtime.quickRefTargetForIn(agent);
  } catch {
    return '';
  }
  if (typeof target !== 'string' || target === '') return '';
  // 2026-12-30：这一段里的「调 delivery_declare」那一条属于**收尾报备**档位；
  // 收尾报备设成 off 时不该再说（否则同一份提示里一边说"关"一边还在要求报备）。
  let deliveryOn = true;
  try {
    if (runtime.deliveryLevelOf?.(agent) === 'off') deliveryOn = false;
  } catch { /* 读不到档位按开处理 */ }
  const lines = [
    '【速查入口 · 动手前最后一眼／交付前最后一道自检】',
    `- **改完项目必须记录（属于交付内容，不是可选项）**：在速查里加/更新**一行命中行**——`
      + '『关键词（同义词／别名／报错原文／函数名） → 一句话 → 指向详解某一层的指针』；'
      + '没有对应分类就新建一行，行首要放**以后真会搜的词**（别写“补充”“其他”）。',
    '- 详细内容写进 `记忆\\功能详解\\`：**大类文件夹**（里面 `_目录.md` 只放子条目关键词＋指针）→ 子类文件夹 → 叶子 `.md`（**正文在叶子**）。'
      + '**详解本身也要交付**，不是“以后再说”。叶子**必须五节齐全**（一句话／具体怎么做／**牵连**／怎么验证／没把握），'
      + '**「牵连」最容易漏也最贵**——不知道改这里会牵动谁，改一处崩三处。'
      + '新建用 `memory({ mode:"create", mount:"02-闸门体系", title:"…" })`（自动套模板＋分配编号），'
      + '改已有用 `memory({ mode:"modify", id:"02.10", section:"牵连", content:"…" })`（按节替换，不整篇重写）。'
      + '**一轮可以写多片**（几个互不相干的事就各落一片，别塞进一片）；'
      + '**中间层允许只写「下面这几十条是干什么的」一句话总述**，正文一律留叶子——'
      + '叶子也可以专门用来解释**这棵记忆树本身**（编号规则／分层约定／检索口径），不必都是项目代码。',
    '- 动手前定位：**调 `quick_ref_read`**（`{ keyword: "<说法>" }`）或 `memory({ mode:"read", keyword:"<说法>" })`——'
      + '返回命中＋**命中理由**、可下钻，并**自己记账让「强制读速查」放行**；'
      + '**不知道搜什么词就不带 keyword**：返回整张地图（约 7 KB），不用猜。'
      // 2026-12-30：原生 grep 已并入 quick_ref_read 并永久隐藏 —— 旧文案教模型调 grep 是错的路。
      + '这些工具都不可用时才直接 `read` 那个速查文件（别整篇读、也别跳过层级硬啃源码）。文件：' + target,
    '⚠️ **搜到 0 条不等于“这里没做过”**：可能确实没记录，**也可能只是关键词不对**（换词／拿地图／直接看代码）。',
  ];
  if (deliveryOn) {
    lines.push('- **收尾前**（开关开着时，**每个回合**都会被拦下来问一次，不再区分有没有改过文件）：记录做完了就'
      + '**调 `delivery_declare` 工具**报备（`done` 写这轮做了什么，`quickRef`/`detail` 写记到哪了），'
      + '再把工具返回的那段原样贴在回复最下面 —— 在正文里手打"记录已完成"**不算**，只有工具调用算。');
  }
  return lines.join('\n');
}

/**
 * 「删除 · 回收站」这一档的提示段（2026-11-23 用户要求：新增模块，且随档位变化）。
 *
 * 三档语义（与设置页同名档位一致）：
 *   off    → 一句都不给，工具也从会话里消失（档位说"不管"，就别多嘴）。
 *   notice → 只提醒"优先用工具"，不拦。
 *   block  → 明说 shell 删除会被拒，必须走工具。
 *
 * 为什么必须写清楚"工具名 + 参数"：模型没有别的删文件手段，
 * 而 shell 那条路会被闸门整次拒绝 —— 不告诉它工具，它只能反复试错。
 *
 * @param config - 归一化配置。
 * @param runtime - 运行时（读会话档位）。
 * @param assembleContext - 宿主装配上下文（拿 agent）。
 * @returns 段落文本；不该出现时返回空串。
 */
export function recycleToolLine(config, runtime, assembleContext) {
  if (config.registerRecycleTool === false) return '';
  const agent = assembleContext?.agent ?? assembleContext?.scope;
  const level = runtime.deleteLevelOf?.(agent);
  if (level === 'off') return '';
  const head = level === 'block'
    ? '【删除 · 只进回收站（当前是「拦」档）】'
    : '【删除 · 优先走工具】';
  const lines = [
    head,
    '- 要删文件/目录：**调 `recycle_bin_delete`**（`paths` 一行一个绝对路径，目录会连同内容一起移入回收站，可还原）。',
  ];
  if (level === 'block') {
    lines.push(
      '- **不要用 shell 删**：`Remove-Item`／`del`／`rd`／`rm`／`[System.IO.File]::Delete` 一律被闸门拒掉，写了也执行不了。',
      '- 也不要为了删东西先去写脚本再跑 —— 那条路同样会被拦（代码类工具也在扫描范围内）。',
    );
  } else {
    lines.push('- shell 删除命令会在收尾时被提醒，能改用工具就改。');
  }
  lines.push('- 系统目录（Windows / Program Files / 盘根）会被工具直接拒绝，需要时先问用户。');
  return lines.join('\n');
}

/**
 * 组装提示段落文本。
 *
 * @param config - 归一化后的配置。
 * @param runtime - 运行时状态。
 * @param assembleContext - 提示装配上下文（scope 即 Agent 对象）。
 * @returns 提示段文本。
 */
export function buildPromptSection(config, runtime, assembleContext) {
  const session = runtime.stateOf(assembleContext?.agent ?? assembleContext?.scope);

  // 会话自己的档位：关掉就一个字都不注入，极简就只留第 7、9 条。
  // 读不到（缓存没建好 / 认不出会话）就当没设过，走下面原有的全量分支。
  let eff;
  try {
    // ⚠️ 这里拿到的 `session` 是 `stateOf(agent)` 的**会话状态**，
    // 它**没有 `.id` 字段**（有的是 `.agent`）—— 早先写 `session.id` 恒为 undefined，
    // 于是档位永远读不到、三个闸门全都退回默认（2026-11-23 用户实测"全都没拦"）。
    // 必须走 `sessionIdOf`（它从 agent 上取 id 并归一化）。
    const sid = sessionIdOf(session);
    eff = effectiveFor(storeCached(MODES_DIR), sid);
  } catch {
    eff = undefined;
  }
  if (eff?.mode === 'off') return '';
  // 制作类约束总开关关闭（profile 根的全局实例）：只注入第 7、9 条、通道行与闸门状态。
  if (config.productionConstraints === false || eff?.mode === 'minimal') {
    return buildMinimalSection(config, session);
  }

  // 注意：`ensureMemoryHydrated` 是闭包内的函数，顶层拿不到 —— 提示段里的记忆巡检
  // 由 `memoryGapNotice`（闭包内、会自己先补已知路径）负责，这里不要调用。
  const blocks = [SECTION_TITLE, ironRules(config), memoryLayout(config)];
  // 速查提示段：全程按关键词命中定位（关掉速查闸门时不再提，免得提示与实际闸门打架）
  // （2026-12-30 注：曾按会话级 quickRef=off 也做门控，但经典段是 unified 关掉后的
  //   旧路径，冒烟夹具的默认档位就是 quickRef=off —— 会连带把整段指南整掉；
  //   统一提示词那条才是默认生效的路径，改动只做在统一段。）
  if (config.quickRefGate !== 'off') blocks.push(QUICK_INDEX_GUIDE);
  // 牵连自检：跟着速查一起给，两者是配套的（先查记录，再想牵连）
  blocks.push(RIPPLE_CHECK_GUIDE);

  // 记忆摘要：把错题本／铁律本／速查置顶里**最近几条**摆到模型眼前。
  //
  // 为什么加这一段（2026-12-08 用户点破的一个真问题）：
  // 错题本、铁律本、速查置顶一直写着"要轮轮都看"，但**插件从没读过它们**
  // （查证：`专属错题本.md` 在代码里只出现在一句注释中，`铁律记录本.md`、
  // `常识记忆本.md` 出现 0 次），提示词也只要求"这四个本子必须存在"，
  // 从没要求"每轮要看"。所以模型不读它们，是**按提示词正确执行的结果**。
  //
  // 全量注入不可能（错题本 342 KB / 211 节、铁律本 170 KB / 303 条），
  // 故只抽标题行，总量硬顶 1200 字符。正文留给 `memory` 工具按需读。
  if (config.memoryDigest !== false) {
    try {
      // 用既有的 `findMemoryFile` 定位现役本子（它认得备份/冷存档，按 mtime 取最新），
      // 不要自己拼路径——2026-12-05 真机踩过"读到两个月前的留档"。
      // 2026-12-12：三处都要传 `session`。`findMemoryFile` 现在按会话解析记忆根，
      // 不传就会退回 config.archiveRoots —— 多项目并行时提示段会读成别的项目的本子。
      const quickPath = findMemoryFile(config, '速查记忆.md', session);
      const mistakePath = findMemoryFile(config, '专属错题本.md', session);
      const ironPath = findMemoryFile(config, '铁律记录本.md', session);
      if (quickPath || mistakePath || ironPath) {
        const digest = buildDigest({
          quickText: readUtf8Safe(quickPath),
          mistakeText: readUtf8Safe(mistakePath),
          ironText: readUtf8Safe(ironPath),
        });
        if (digest) blocks.push(digest);
      }
    } catch {
      // 读不到本子不该影响整个提示段——静默跳过（缺失另有 memoryGapNotice 负责提醒）
    }
  }

  // 轮记：每轮结尾两行摘要，给以后的压缩/回溯留骨架。
  // 档位关掉就连这段也不出现——不然模型照写，用户还以为关了。
  const roundNoteOff = eff !== undefined && levelFor(eff, 'roundNote') === 'off';
  if (!roundNoteOff) blocks.push(ROUND_NOTE_GUIDE);
  // 开着折叠才讲折叠行，否则模型会问"哪来的折叠"
  const foldCfg = config.contextFold;
  if (foldCfg && typeof foldCfg === 'object' && foldCfg.fold?.enabled !== false) {
    blocks.push(FOLD_LINE_GUIDE);
  }
  // 记忆四件套“已就位”这种**状态说明**放这里（每步重算、不进历史）。
  // 以前它是**注入**的，实测一个会话注入 50 次；状态说明不该占对话历史。
  const readyLine = runtime.memoryReadyLine?.(session);
  if (typeof readyLine === 'string' && readyLine !== '') blocks.push(readyLine);
  // 记忆分节规范：性质不同的内容分开存放（软引导，不拦写入）。
  // 档位关掉就连这段也不进提示段——用户关的是"记忆这套东西"，不是只关提醒。
  // 注意：这里在 apply() 闭包**外面**，拿不到 gateLevelOf，必须用上面的 eff 自己算。
  const memoryOff = eff !== undefined && levelFor(eff, 'memory') === 'off';
  if (!memoryOff) blocks.push(memorySectioningLines(config));
  // 收尾报备独立成段：**不看 memory 档位**（2026-11-23 实测它曾被 memory=off 连带吞掉）
  const deliveryOff = eff !== undefined && levelFor(eff, 'delivery') === 'off';
  if (!deliveryOff) blocks.push(deliveryRuleLine());
  // 读窗口的「硬拦」陈述只在 readWindow 开着时为真（关档时那句会变成假话）。
  blocks.push(...contextHygieneLines(config, eff === undefined ? true : levelFor(eff, 'readWindow') !== 'off'));
  const channel = autoChannelLine(config, session,
    eff === undefined ? undefined : levelFor(eff, 'autoChannel'));
  if (channel !== undefined) blocks.push(channel);

  if (session !== undefined && session.production) {
    blocks.push(productionNotice(config, session, runtime));
  }

  // 归档根必须与闸门用同一把尺子：rootsOf() 的顺序是「消息声明 → 配置 → 工作目录」，
  // 而这里曾经只读 config.archiveRoots —— 于是用户已经在消息里指定归档根时，提示段
  // 仍然告诉模型「以工作目录为归档根」，模型照写工作目录、转头就被闸门拒；同一段提示里
  // 还会同时出现两个不同的根（productionNotice 走声明的，这里走配置的）。
  //
  // 另外这里绝不能引用宿主提示变量：宿主对变量的求值是严格的，`{{cwd}}` 在
  // 「已注册但值为 undefined」时会直接抛错，而抛出点在宿主装配阶段 ——
  // 插件自己的 try/catch 拦不到，该会话每一步都跑不起来。没有归档根时改为引导用户在
  // 消息里声明（与下面的闸门拒绝文案同源），不再绕道配置。
  blocks.push(archiveRootsText(runtime, session));
  blocks.push(gateStatusText(config));

  return blocks.join('\n\n');
}

/**
 * 「归档根目录」那段话（经典段与统一提示词共用同一份 —— 两处各写一遍迟早漂移）。
 *
 * 说明见 buildPromptSection 里原注释：必须与闸门用同一把尺子（runtime.rootsOf），
 * 且绝不能引用宿主提示变量 `{{cwd}}`（值为 undefined 时宿主装配阶段直接抛）。
 */
export function archiveRootsText(runtime, session) {
  const roots = runtime.rootsOf(session);
  const declaredRoots = session?.declaredRoots ?? [];
  const isDeclared = (root) => declaredRoots.some((entry) => normalizePath(entry) === normalizePath(root));
  return roots.length > 0
    ? '归档根目录（本会话的制作产出必须落在这些目录下，命中其一即算已归档）：\n'
      + roots.map((root) => `  - ${root}${isDeclared(root) ? '（本次消息指定）' : ''}`).join('\n')
    : '本项目还没有归档文件夹：请在消息里写明（例如「这个项目的归档文件夹在 D:\\…」），'
      + '插件会把它当作本会话的归档根，**不必改插件配置**。';
}

/**
 * 统一提示词（整段替换）必须自己补回的**动态块**（2026-12-30 补）。
 *
 * 为什么需要它：`unifiedPrompt` 生效时宿主最终只剩统一段一条（`selectSectionsForSession`
 * 返回 `[统一段, ...CUA]`），`buildPromptSection` 整段被摘掉 —— 但那边有一批**随会话/配置
 * 变化**的块从来没被 `composeUnifiedPrompt` 补回来：
 *   - 记忆摘要（错题本／铁律本／速查置顶最近几条，2026-12-08 加的「本子轮轮可见」）
 *   - 记忆分节规范（memory 档位 != off）
 *   - 收尾报备（delivery 档位 != off）—— 你的会话 delivery=block 也看不到这段
 *   - 上下文卫生（config.contextHygiene != off，含读窗口硬拦阈值）
 *   - 自动工具通道（autoChannel = on 时那段「强制 PTC」的说明！）
 *   - 制作态声明 + 归档根目录（production 会话）
 *   - 记忆四件套已就位状态行
 * 表现就是「设置明明开着、提示词里却没有」（用户 2026-12-30 让我们查的那一类）。
 *
 * 只补**动态**块；统一核心已替代的固定导语（QUICK_INDEX_GUIDE / RIPPLE_CHECK_GUIDE /
 * memoryLayout / ROUND_NOTE_GUIDE / FOLD_LINE_GUIDE / gateStatusText）不重复塞回去，
 * 否则统一提示词会重新鼓成旧版那么长，「集中注意力」的初衷就没了。
 *
 * @returns 拼好的整段文本（各块之间空行）；拿不到会话/全关时返回空串。
 */
export function unifiedExtrasSection(config, runtime, assembleContext, eff) {
  try {
    const agent = assembleContext?.agent ?? assembleContext?.scope;
    const session = runtime.stateOf(agent);
    if (session === undefined) return '';
    const levelOf = (id) => (eff === undefined ? undefined : levelFor(eff, id));
    const memoryOff = levelOf('memory') === 'off';
    const blocks = [];
    // 记忆摘要（记忆四件套关掉时也不给：那是「记忆这套东西」的可见面）
    if (!memoryOff && config.memoryDigest !== false) {
      try {
        const quickPath = findMemoryFile(config, '速查记忆.md', session);
        const mistakePath = findMemoryFile(config, '专属错题本.md', session);
        const ironPath = findMemoryFile(config, '铁律记录本.md', session);
        if (quickPath || mistakePath || ironPath) {
          const digest = buildDigest({
            quickText: readUtf8Safe(quickPath),
            mistakeText: readUtf8Safe(mistakePath),
            ironText: readUtf8Safe(ironPath),
          });
          if (digest) blocks.push(digest);
        }
      } catch { /* 读不到本子不该影响其余块 */ }
    }
    if (!memoryOff) {
      try {
        const readyLine = runtime.memoryReadyLine?.(session);
        if (typeof readyLine === 'string' && readyLine.trim() !== '') blocks.push(readyLine);
      } catch { /* ignore */ }
      blocks.push(memorySectioningLines(config));
    }
    if (levelOf('delivery') !== 'off') blocks.push(deliveryRuleLine());
    blocks.push(...contextHygieneLines(config, levelOf('readWindow') !== 'off'));
    const channel = autoChannelLine(config, session, levelOf('autoChannel'));
    if (channel !== undefined) blocks.push(channel);
    if (session.production) {
      blocks.push(productionNotice(config, session, runtime));
      blocks.push(archiveRootsText(runtime, session));
    }
    return blocks.filter((b) => typeof b === 'string' && b.trim() !== '').join('\n\n');
  } catch {
    return '';
  }
}

/**
 * 全局常驻段：profile 根上的全局实例（\`productionConstraints=false\`）注入。
 *
 * 只讲**任何模式都生效**的两条（第 7 条删除兜底、第 9 条中文闸门），并说明
 * 制作类约束在哪里才有 —— 措辞刻意保持**中性**：生产模式的会话会**同时**看到本段
 * （来自 profile 根）与完整的九条铁律段（来自 preset），所以本段不能说“本会话没选生产模式”，
 * 只能说“本段是常驻部分，制作类约束由生产模式预设额外注入”。
 *
 * @param config - 归一化后的配置。
 * @returns 提示段文本。
 */
function buildMinimalSection(config, session) {
  // 自己算一次档位：这是模块级函数，拿不到 buildPromptSection 里的 eff。
  let eff;
  try {
    // ⚠️ 这里拿到的 `session` 是 `stateOf(agent)` 的**会话状态**，
    // 它**没有 `.id` 字段**（有的是 `.agent`）—— 早先写 `session.id` 恒为 undefined，
    // 于是档位永远读不到、三个闸门全都退回默认（2026-11-23 用户实测"全都没拦"）。
    // 必须走 `sessionIdOf`（它从 agent 上取 id 并归一化）。
    const sid = sessionIdOf(session);
    eff = effectiveFor(storeCached(MODES_DIR), sid);
  } catch {
    eff = undefined;
  }
  const channel = autoChannelLine(config, session,
    eff === undefined ? undefined : levelFor(eff, 'autoChannel'));
  return [
    SECTION_TITLE_MINIMAL,
    '本段是**全局常驻部分**：任何模式下都生效的约束（与任务类型无关）。',
    '制作类约束（九条铁律、原始资源归档、记忆四件套、先读速查前置、事后巡检、归档落点闸门）'
      + '**不在本段**：它们的唯一触发前提是新建任务时选择「生产·标准／生产·PTC／生产·极简／生产·创造／生产·自动切换」之一；'
      + '选了那些预设，系统提示里会**额外**出现一整段【制作类任务 · 硬约束】。',
    '仍然全局生效的：',
    IRON_RULE_LINES[RECYCLE_RULE_INDEX],
    `回收站替代命令（第 7 条的替代做法）：\n${RECYCLE_HINTS.general}`,
    '速查记忆是一张**关键词命中表**（《经验之谈》第 2、3 条）：每行＝关键词 → 一句话 → 指针，'
      + '**只有行、没有正文**；不设体积上限（项目越大行越多是正常的）；'
      + '**不设体积上限**（项目越大条目越多是正常的）；'
      + '具体内容记到对应本子或第 5 类「功能详解」层，'
      + '**变更史／逐日状态写进该层的演进文件，不要堆进速查**（速查顶部最多留 1~2 段摘要，更早的整段搬走）。',
    ...memoryBackupLines(config, session),
    languageRuleText(config),
    gateStatusText(config),
    ...contextHygieneLines(config),
    ...(channel !== undefined ? [channel] : []),
  ].join('\n\n');
}

/**
 * 上下文卫生：只写“什么时候可以折叠”，**不裁剪历史、不改计费**。
 *
 * 2026-10-25 瘦身（用户点名 B1）：原来是 12 条、约 700 字符，实测**每步都带着**却几乎没被遵守
 * （本会话把 148KB 的文件整读 69 次）——无效的长说教不是中性，它占位置、稀释注意力。
 * 现在只留四条**最硬且可执行**的：定位再读、读的边界、别删未结账依据、调用合并。
 * 折叠写法与“禁止以省 token 为由删上下文”压成最后一行；细节交给 `功能详解/`。
 *
 * @param config - 归一化后的配置。
 * @returns 提示段行（`off` 时为空数组）。
 */
function contextHygieneLines(config, readWindowOn = true) {
  if (config.contextHygiene === 'off') return [];
  // **2026-11-02 重构（A：精简常驻提示，但不丢语义）**
  //
  // 为什么动：实测本会话 1954 步、系统提示单条 24748 字符，**每步重发**。
  // 这一段当时已经膨胀到 10 条、编号还乱了（1-6 之后直接跳到 8/9，再冒出第二个 7、第二个 8，
  // 是我 2026-11-02 插入新条目时插错位置造成的）。
  //
  // 精简原则（用户 2026-11-02 明确要求：**不能有重要语义被压缩掉**）：
  //   - 只合并**说的是同一件事**的条目，不删任何一条独立规则；
  //   - 硬拦阈值这类“事实”保留（它是读不到就会撞墙的依据）；
  //   - 每条都保留“做什么”，删掉的只是重复的解释性从句。
  // 十条变八条，语义逐条对应（对照见 记忆/功能详解/06-九条铁律提示段.md）。
  const lines = [
    '上下文卫生（省 token，且**不丢依据**）：',
    // 原 1（不变）：先定位再读 + 硬拦阈值（事实，必须留）
    '1. **先定位再读**：用 `quick_ref_read({keyword:"关键词", scope:"files"})` 找到行号（原 `grep` 已并入这个工具），再 `read` 只取该处上下 ~30 行（`offset`+`limit`）；'
      + '**不要整读大文件**，也不要用 `cat`/`Get-Content` 代替 `read`（shell 只留尾部，会丢掉开头的 import/常量）。'
      // 2026-12-30：readWindow 档位=off 时不许再说「会被拒」——那是假话（严不严跟着档位走）。
      + (readWindowOn
        ? `（**生产会话硬拦**：不带 \`limit\` 读超过 ~${Math.round(config.readWindowMaxBytes / 1024)}KB`
          + ` 且 ${config.readWindowMaxLines} 行的文件会被拒；\`limit\` 也别超过 ${config.readWindowMaxLines}。）`
        : ''),
    // 原 2 + 原 8（改前先读）：同一件事——"一次读一小段、读到就改"，合并
    '2. **读到哪改到哪**：一次读到的范围里该改的几处，**同一轮改完**再读下一段；'
      + '`edit` 的目标必须是**你读过的**（否则报 `file has not been read`，一次失败 = 一次完整往返）。'
      + '顺序：`quick_ref_read(scope:"files")` 定位 → `read` 取 ±30 行 → `edit`。'
      + '（本轮刚读过、确定 `old_string` 与磁盘一致时可直接改；否则先读到那一行。）',
    // 原 3（不变）
    '3. **任务中途不删依据**：正在改的文件、当前报错、未验证的结论都不折叠（删早了要重读，重读更贵）；'
      + '一条线做完才折叠它的过程性输出，并说清“折叠成什么结论、原文在哪”。',
    // 原 4 + 原 5（都讲"少花一次往返"）：合并
    '4. **能一次拿全就别拆／调用合并**：每次工具调用都是新结果（按全价计费），历史才走缓存；'
      + '测试／构建输出先重定向到文件再 `read` 分页看（否则第一个 error 会被尾部截断吃掉）。'
      + '**多步能串就串**：`run_code` 里可以 `await` 多次工具调用 —— 循环、筛选、汇总都在脚本内做完，'
      + '只把结果交回来，等于一次往返做完一串；别把本可串起来的步骤拆成几次独立调用。',
    // 原 6（不变）
    '5. **大范围搜索／审计先分流**：要扫的文件或目录一多（大致 >10 个文件 / 要遍历目录树），'
      + '交给 `dsh_subagent_run` 的纯苦力档（`tier:"grunt"`）去扫，你只取回**结论与证据路径**；'
      + '自己扫也先 `quick_ref_read({ scope: "files" })` 缩小范围再读。',
    // 原 7（探查脚本一次写成，编号修正回 6）
    '6. **探查脚本一次写成**：要探什么字段先想清，一个脚本一次输出全（`node -e` 或临时文件），'
      + '别“写一个→跑→改→再跑”迭代五六遍；临时脚本用完就收。',
    // 原 8（值钱的事实先落盘）
    '7. **值钱的事实先落盘**：路径、端口、哈希、判据数字、验收阈值——被**压缩**（历史摘要化）或'
      + '**裁剪**（单条结果只留头尾）后就没了，得重新取一次。拿到就写进记忆或文件，别指望它留在上下文里。',
    // 原 9（别打印可 grep 的东西）
    '8. **别打印你本可以 grep 的东西**：长输出重定向到文件再看片段（`> out.log` 再 `read`），'
      + '或用 `| head -40`；不要把整份内容打到对话里再翻。',
  ];
  if (config.contextHygiene === 'guide') {
    lines.push('折叠写法：`[已结账] 目标…；结论…；证据：<路径:行号>；未决…`。不要复述大段原文，只给指针。');
  }
  return lines;
}

// ───────────────────── 自动工具通道：判定、指令与拦截 ─────────────────────

/** 会话的工作目录（判定相对路径时用）。 */
function sessionCwd(session) {
  const cwd = session?.agent?.session?.header?.cwd;
  return typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd();
}

/**
 * 会话的工作目录（**没有兜底**）——只给「绑定归档根」用。
 *
 * 不能退回 `process.cwd()`：那会把宿主进程的启动目录当成"这个会话的项目目录"，
 * 于是 `archiveRootByWorkspace` 里恰好写了同一路径时，**所有会话都被绑到同一个根**。
 */
/**
 * 收尾报备：从 exec 里取本会话的工作目录 —— 抽成函数是为了**能测接线**。
 *
 * 2026-12-09 的事故：真机上我写成 `exec.agent.session.cwd`（session 其实挂在 runtime 上、
 * 且 cwd 在 header 里），root 恒为空 → verifyRecordLanded 恒 checked:false → 一律放行。
 * 15 组极端情况全绿、真机零校验：只测了函数，没测 root 从哪儿来。
 *
 * 所以把"取会话"的函数作为参数注入（取名避开 createRuntime 内部函数，否则被作用域护栏判违规）：测试能喂假 stateOf，把"取 session → 取 header.cwd"整条链打通。
 */
export function declareRootFromExec(exec, resolveSession) {
  try {
    const agent = exec?.agent;
    if (agent === undefined) return '';
    // 2026-12-09 真机复查：只走 stateOf 那一层仍然取不到（日志 root=(空·未校验)）。
    // 实测同文件里 `exec.agent?.session?.id` 是能拿到的（轮记工具就在用），
    // 所以这里改成**多路尝试**，不再赌某一种挂法。
    const pick = (sessionLike) => {
      const v = sessionLike?.header?.cwd ?? sessionLike?.cwd;
      return typeof v === 'string' && v !== '' ? v : '';
    };
    const direct = pick(agent?.session);
    if (direct !== '') return direct;
    if (typeof resolveSession !== 'function') return '';
    const state = resolveSession(agent);
    return pick(state?.agent?.session) || pick(state?.session) || pick(state);
  } catch {
    return '';
  }
}

function sessionCwdOf(session) {
  const cwd = session?.agent?.session?.header?.cwd;
  return typeof cwd === 'string' && cwd !== '' ? cwd : '';
}

/** 会话 ID（`archiveRootBySession` 的键）。拿不到就返回空串。 */
function sessionIdOf(session) {
  const id = session?.agent?.session?.id ?? session?.agent?.id;
  return typeof id === 'string' ? canonicalSessionId(id) : '';
}

/**
 * 「这个 sid 是不是主会话」—— 偏注入的唯一判据（2026-11-24）。
 *
 * 抽成纯函数是为了**能测**：它是"子代理不许被注入"这条的唯一开关，
 * 藏在闭包里就等于永远验证不到（真机上只能靠肉眼看污染有没有回来）。
 *
 * ⚠️ 关键：**不能只判"有没有 sid"**。实测子代理也带自己的 sid
 *（主 `1aaff773-…`／子代理 `7b1f6e7d-…`），只判有无等于给子代理照样注纪律。
 *
 * @param {string} sid           请求里读回来的会话指纹
 * @param {(key: string) => unknown} lookup  按 canonical sid 取已登记的主会话 agent
 * @param {(agent: unknown) => boolean} isSub 判子代理
 */
export function decideIsMainSid(sid, lookup, isSub) {
  try {
    const key = canonicalSessionId(sid);
    if (key === '') return false; // 没有指纹 ⇒ 不知道是谁 ⇒ 不注（fail-closed）
    const agent = typeof lookup === 'function' ? lookup(key) : undefined;
    if (agent === undefined || agent === null) return false; // 查不到 ⇒ 可能正是子代理
    return typeof isSub === 'function' ? !isSub(agent) : true;
  } catch {
    return false;
  }
}

/**
 * 只看会话头判「是不是子代理」，**模块级**。
 *
 * ⚠️ 别再写成「闭包里调 `isSubagent()`」—— 那个 `isSubagent` 嵌在 `shellGuard()` 里面
 *（`lib/apply.js` shellGuard 内），隔着一层作用域根本够不到，调用即
 * `ReferenceError: isSubagent is not defined`；外面再套 `try/catch` 就成了
 * 「注入永远不发生、日志里一个字都没有」（2026-11-24 真机实录 `inject-error`）。
 */
export function agentLooksLikeSubagent(agent) {
  const header = agent?.session?.header;
  if (header === null || typeof header !== 'object') return false;
  if (header.origin === 'subagent') return true;
  return header.parentSession !== undefined && header.parentSession !== null;
}

/**
 * 进程内已登记的主会话 id（注入闸门判据）。**模块级**，原因同上是作用域：
 * `mainAgents`（apply 内更深一层）在代理闭包里同样 `is not defined`（2026-11-24 实录）。
 * "某 sid 是不是主会话"本来就与插件实例无关，放模块级也是对的。
 */
const INJECT_MAIN_SIDS = new Set();
export function noteMainSidForInject(sid) {
  const key = canonicalSessionId(sid);
  if (key !== '') INJECT_MAIN_SIDS.add(key);
}

/**
 * 配置 ＋ "是不是主会话" → 这次请求要注入什么。**纯函数，专为可测**。
 *
 * 抽出来的原因（2026-11-24 真实踩坑）：这段原先直接写在 `apply()` 闭包里、
 * 还误引用了不存在的变量名 `cfg`。外面套着 `try/catch`，于是它**每请求都抛
 * ReferenceError、被吞掉、注入永远不发生** —— 而所有测试照样全绿。
 * 这种"静默不生效"在闭包里根本测不到，只能靠肉眼发现没效果。
 *
 * @param {object} rawConfig 插件原始配置（读 `proxyInject`）
 * @param {string} sid       从 body 读回的会话指纹
 * @param {boolean} isMain   该 sid 是否主会话（fail-closed 的判据在调用方）
 * @returns {null | Array<{kind:string, position:string, text:string}>}
 */
// ───────── 噪声提醒的「不走历史」投递队列（2026-11-25，B 方案）─────────
//
// 为什么要有它：插件原本有两条注入通道 ——
//   ① proxy 尾部信封（`<<<DHC:BEGIN v1 kind=…>>>`）：只进**当次上游请求体**，
//      不写进宿主会话历史，用完即弃；
//   ② `agent/pre-step` 的 corrections：用 `createUserMessage()` 造**真实 user 消息**
//      再 `appendInjection()` 追加进 messages —— 这是**持久化**的。
//
// 用户 2026-11-25 实测确认了②会沉淀：解压主会话存盘后，最近 5 条 `user/message` 里
// 有 2 条是 `source.kind=plugin:dsh-context-steward` 的注入块，与真实消息平排。
// 于是对话历史里每隔几轮就横着一块「【提示】…」，越积越多。
//
// 用户拍板 **B 方案**：只把**纯噪声**（被裁剪提示、读提示、preflight）改走①，
// 而「轮记·拦」「交付·拦」这类**要用户亲眼看见**的拦截必须留在②。
//
// 安全阀：proxy 关掉、或非主会话（子代理）时，`preferProxyNoise()` 返回 false，
// 一律退回②原来的路 —— 宁可进历史，也不能把提醒弄丢。
/**
 * 最近一次 **proxy 侧确认过** 的主会话 sid（兜底用）。
 *
 * 为什么需要它（2026-11-25 实测）：pre-step 的 context 里
 * `sessionIdOf(session)` 可能取不到 `agent.session.id`，返回 ''，
 * 于是 `isMainSid('') === false` ⇒ 全部走回退分支、队列永远是空的 ——
 * 现场日志 `proxy-fold ... 注入=1 条`（只有 discipline）就是铁证。
 * proxy 侧自己算得出 sid（日志 `inject src=main@tail sid=...`），
 * 那就让它把那颗 sid 记下来，两侧共用同一颗，杜绝两边算出不同 key。
 */
let NOISE_MAIN_SID = '';

/** pre-step 侧解析「这条提醒排到哪个会话名下」：先信 session 自身，再退回 proxy 确认过的 sid。 */
/**
 * 诊断用：把这个 session 上**所有可能藏着 sid 的路径**一次 dump 出来。
 *
 * 2026-11-25 用户明确要求「优先埋日志、先定位再动手」后补。
 * 背景：重启后第一次 pre-step 恒为 `(no-sid)`，但根因有至少三种可能
 * （时机太早／结构键名变了／这请求本就不该有提醒），三者解法完全不同。
 * 之前的做法是凭推理直接设计方案（匿名队列、活性判据、TTL…），
 * 每一次都在"猜根因"，白跑三轮。这行日志的作用是**一次把猜测变成事实**。
 *
 * 输出形如：`agent.session.id=undef agent.id=undef id=str topKeys=a,b,c`
 * —— 哪个路径是 `str` 就说明那条路通，全 `undef` 说明确实取不到。
 * 只读，不改任何状态；抛错也返回字符串，绝不因为诊断把主流程弄崩。
 */
function describeSidSources(session) {
  try {
    const probe = (path, val) => {
      if (val === undefined) return `${path}=undef`;
      if (typeof val === 'string') return `${path}=${val === '' ? 'empty' : 'str:' + val.slice(0, 8)}`;
      if (val === null) return `${path}=null`;
      return `${path}=${typeof val}`;
    };
    const parts = [
      probe('agent.session.id', session?.agent?.session?.id),
      probe('agent.id', session?.agent?.id),
      probe('agent.session.sessionId', session?.agent?.session?.sessionId),
      probe('sessionId', session?.sessionId),
      probe('id', session?.id),
    ];
    const top = session && typeof session === 'object'
      ? Object.keys(session).slice(0, 14).join(',')
      : '(not-object:' + typeof session + ')';
    return parts.join(' ') + ' | topKeys=' + top;
  } catch (e) {
    return 'diag-failed:' + (e && e.message ? String(e.message).slice(0, 40) : 'unknown');
  }
}

function noiseSidOf(session) {
  try {
    const own = canonicalSessionId(sessionIdOf(session));
    if (own !== '' && isMainSid(own) === true) return own;
  } catch { /* 落到兜底 */ }
  return NOISE_MAIN_SID;
}

// 匿名兜底队列（2026-11-25 第二次实测后加）。
//
// 现场铁证：`noise-fallback (no-sid)` —— pre-step 里 sessionIdOf() 恒为空，
// 而 NOISE_MAIN_SID 要等 proxy 先跑过一次才有值，可 pre-step(.091) 早于 proxy(.298)，
// 首轮必然 (no-sid) 回退。可见「两侧共用一颗 sid」这条路在**同一个请求内**天生接不上。
//
// 改法：拿不到 sid 就排进匿名队列，同一次请求的 proxy 侧按 sid 取完后再把匿名队列一并取走。
// 于是「pre-step 排队 → proxy 注入」在同一请求内闭环，彻底不依赖 sid 算得一致。
const PROXY_NOTICES_ANON = [];
const PROXY_NOTICE_ANON_MAX = 20; // 安全阀：proxy 万一来不及 drain，不许无限涨
const PROXY_NOTICE_NAMED_MAX = 50; // 具名队列安全阀（2026-11-25 第九次补：此前无上限，会内存泄漏）

// proxy 活性时间戳（ms）。用途：判断「把提醒排进队列」到底会不会有人来取。
//
// 为什么非要有它（2026-11-25，跑 npm test 时才发现）：上两轮修 sid 门槛时，
// 判断式变成了「只要 proxyInject 没被显式关掉就排队」。听着合理，实际很危险——
// 测试环境、proxy 崩溃、proxy 还没启动时，提醒全被塞进一个永远不会被 drain 的队列，
// **等于丢提醒**；这比「提醒进历史」严重得多（进历史只是脏，丢提醒是功能没了）。
// 12 条回归当场红了，暴露的就是这个。
// 现在的口径：proxy 最近 120s 内真的跑过 ⇒ 队列有人取，走队列；
// 否则退回 corrections（进历史但不丢）。重启后第一条仍会 fallback，这是已知残余。
let PROXY_ALIVE_AT = 0;
const PROXY_ALIVE_WINDOW_MS = 120000;

/** 「本条无需回应」前言：两条投递路（队列 / 历史）共用同一份文案，防止再改漏一处。 */
const NO_ACK_PREFIX = '（本条无需回应：不要在回复里报告「收到／已到／完整送达」，也不要复述本条内容；照做即可。）';

/**
 * 队列条目多久没被取走，就判定「proxy 没来」，回流进历史。
 *
 * 5s 的依据：现场日志里 pre-step → proxy 的间隔是 200~300ms（06:55:50.991 → 06:55:51.263）。
 * 留一个数量级的余量，既不会误判正常请求，也不会让提醒迟到太久。
 */
const PROXY_NOTICE_STALE_MS = 5000;

const PROXY_NOTICES = new Map(); // 归一化 sid → [{ text, at }, ...]

/**
 * 把一条噪声提醒排进「下次请求走 proxy 尾部」的队列。
 *
 * 导出是为了**可测**（2026-11-25）：此前 `drainStaleProxyNotices` 虽已导出，
 * 但入队函数没导出，测试只能对着源码正则断言"有没有调用"，
 * 从没真跑过一次"入队 → 过期 → 捞回"。而"该触发时会真的触发"
 * 恰恰是这个保险丝唯一需要被证明的事，正则证明不了。
 */
export function queueProxyNotice(rawSid, text) {
  if (typeof text !== 'string' || text.trim() === '') return;
  const item = { text, at: Date.now() };
  let sid = canonicalSessionId(rawSid);
  if (sid === '') sid = NOISE_MAIN_SID;
  if (sid === '') {
    // 2026-11-25 第九次：这里原来是**静默丢弃**（满 20 条就 shift 掉最老的，不留痕）。
    // 那等于把"不会丢提醒"的承诺打了个洞，而且事后完全查不出来是哪条、什么时候丢的。
    // 丢可以丢（安全阀必须存在，否则内存无限涨），但必须留痕 + 留下正文首段。
    if (PROXY_NOTICES_ANON.length >= PROXY_NOTICE_ANON_MAX) {
      const dropped = PROXY_NOTICES_ANON.shift();
      try {
        recordBoot('noise-drop',
          `匿名队列满(${PROXY_NOTICE_ANON_MAX})，丢最老一条（滞留 ${Math.round((Date.now() - dropped.at) / 1000)}s）：`
          + String(dropped.text).slice(0, 30).replace(/\s+/g, ' '));
      } catch { /* 留痕失败不许影响入队 */ }
    }
    PROXY_NOTICES_ANON.push(item);
    return;
  }
  const list = PROXY_NOTICES.get(sid);
  if (list === undefined) PROXY_NOTICES.set(sid, [item]);
  else list.push(item);
  // 具名队列此前**没有任何上限**：sid 一旦长期取不走（比如某个 sid 再也没请求过），
  // 这里会无限涨 → 进程内存泄漏。与匿名队列一样加安全阀，同样留痕。
  const cur = PROXY_NOTICES.get(sid);
  if (cur !== undefined && cur.length > PROXY_NOTICE_NAMED_MAX) {
    const dropped = cur.shift();
    try {
      recordBoot('noise-drop',
        `具名队列(${sid.slice(0, 8)})超 ${PROXY_NOTICE_NAMED_MAX} 条，丢最老一条（滞留 ${Math.round((Date.now() - dropped.at) / 1000)}s）：`
        + String(dropped.text).slice(0, 30).replace(/\s+/g, ' '));
    } catch { /* 同上 */ }
  }
}

/**
 * 取走并清空排队的噪声提醒（proxy 每次请求调用一次）。sid 与匿名两处合并取走。
 *
 * 同样为可测而导出：需要证明「proxy 取走的」与「回流捞走的」互斥，
 * 否则同一条提醒会既被注入、又进历史（重复投递），这一条正则测不出来。
 */
export function drainProxyNotices(rawSid) {
  const out = [];
  const sid = canonicalSessionId(rawSid);
  if (sid !== '') {
    const list = PROXY_NOTICES.get(sid);
    if (list !== undefined && list.length > 0) {
      PROXY_NOTICES.delete(sid);
      for (const item of list) out.push(item.text);
    }
  }
  if (PROXY_NOTICES_ANON.length > 0) {
    for (const item of PROXY_NOTICES_ANON.splice(0)) out.push(item.text);
  }
  return out;
}

/**
 * 捞走「排队超过 maxAgeMs 还没被取走」的条目，交给调用方塞进 corrections。
 *
 * 存在的唯一理由：`preferProxyNoise()` 里那道 `alive` 门被删了
 * （它是重启后首次请求漏进历史的原因）。删门之后，"proxy 根本不在链上"
 * 这种情况下队列会永远没人取 —— 这个函数就是那笔保险：
 * **没人取 ≠ 丢，而是晚一轮到**。
 *
 * 为什么敢在每次 pre-step 都扫：条目数上限 20，扫描是 O(n)，可以忽略。
 */
export function drainStaleProxyNotices(maxAgeMs) {
  const now = Date.now();
  const out = [];
  for (const [sid, list] of PROXY_NOTICES) {
    const keep = [];
    for (const item of list) {
      if (now - item.at > maxAgeMs) out.push(item.text);
      else keep.push(item);
    }
    if (keep.length === 0) PROXY_NOTICES.delete(sid);
    else PROXY_NOTICES.set(sid, keep);
  }
  const keepAnon = [];
  for (const item of PROXY_NOTICES_ANON) {
    if (now - item.at > maxAgeMs) out.push(item.text);
    else keepAnon.push(item);
  }
  PROXY_NOTICES_ANON.length = 0;
  for (const item of keepAnon) PROXY_NOTICES_ANON.push(item);
  return out;
}

/** 当前队列深度（匿名 + 具名）。只读，不改变任何状态。 */
export function proxyNoticeQueueDepth() {
  let named = 0;
  for (const list of PROXY_NOTICES.values()) named += list.length;
  return { anon: PROXY_NOTICES_ANON.length, named, total: named + PROXY_NOTICES_ANON.length };
}

// ── pre-step 低频心跳（2026-11-25 第九次）─────────────────────────────
// 为什么非加不可：`deliverStale()` 在健康态下扫描结果恒为空，按设计不写任何日志。
// 于是"新代码在跑"与"旧代码在跑"在 boot.log 里**完全无法区分** ——
// 每轮重启只能拿 mtime 去推断，那是推理，不是验证。
// 而"入口真的每轮都执行到"恰恰是上一轮修复的核心断言（把回流从 pushNoise 提到入口）。
// 这里 30s 最多写一行：既证明入口执行，又带上队列深度，还不会刷屏。
// 事件名 `prestep-beat` 独立命名，避免与正文里的文件名互相误命中。
let prestepBeatAt = 0;
const PRESTEP_BEAT_MS = 30000;

function beatPrestep(reason, extra) {
  const now = Date.now();
  if (now - prestepBeatAt < PRESTEP_BEAT_MS) return;
  prestepBeatAt = now;
  const d = proxyNoticeQueueDepth();
  try {
    recordBoot('prestep-beat',
      `${reason} queue=${d.total}(anon=${d.anon},named=${d.named})`
      + (extra ? ` ${extra}` : ''));
  } catch { /* 心跳失败不许影响主流程 */ }
}

/**
 * 这条会话的噪声提醒该不该改走 proxy 尾部？
 *
 * 判据与 `buildProxyInjection()` 完全一致（主会话 + proxyInject 未显式关闭），
 * 否则会出现"推进了队列但 proxy 根本不注入"⇒ 提醒静默消失。
 */
function preferProxyNoise(conf, session) {
  try {
    // 2026-11-25 第二次实测：**不再用 sid 当门槛**。
    // 现场日志 `noise-fallback (no-sid)` 证明 pre-step 侧解析不出 sid，
    // 早先那版 `if (noiseSidOf(session) === '') return false` 于是把每一条都挡回历史。
    // 现在只要 proxyInject 没被显式关闭就排队；排到哪个 key 由 queueProxyNotice 决定
    // （有 sid 用 sid，没有就进匿名队列，同一次请求的 proxy 会一并取走）。
    //
    // 已知代价 —— 2026-11-25 第八次核对后**收窄了适用范围**：
    // 原文写成"子代理的提醒会进匿名队列，被主会话取走"，这个在默认配置下**根本不成立**。
    // `shouldInjectTo()`（L3851）默认 `injectScope:'main'`，子代理在 `pushNoise` 之前
    // 就被 `return decision` 挡掉了，既不入队也不进 corrections。
    // 只有显式配 `injectScope:'all'` 时才可能出现「子代理入匿名队列、被主会话取走」，
    // 那时最坏是多一条噪声，不会丢提醒。
    // 真正的拦截类（轮记·拦/交付·拦）不走这里，用户仍能在界面上看见。
    void session; // 保留形参：调用方语义不变，避免动 pushNoise 的判断式
    const c = (typeof conf === 'object' && conf !== null ? conf : {}).proxyInject;
    const o = (typeof c === 'object' && c !== null ? c : {});
    if (o.enabled === false) return false;
    // 2026-11-25 第五次实测：**删掉活性门**。
    //
    // 原判据 `Date.now() - PROXY_ALIVE_AT < PROXY_ALIVE_WINDOW_MS` 的问题：
    // PROXY_ALIVE_AT 是**进程内内存变量**，重启即归零；而 pre-step 又必然早于 proxy。
    // 于是重启后第一条请求恒为 `alive=never` ⇒ 恒走 fallback ⇒ 恒漏进历史。
    // 诊断日志已实测坐实（pid=5048，`alive=never`）：
    //   06:55:50.991 noise-fallback( ×2 ) → 06:55:51.263 inject
    // 也就是说这个"已知残余"不是时序上的偶然，而是**这道门本身造成的确定性行为**。
    //
    // 删它安全的前提，是同一轮补上的 drainStaleProxyNotices()：
    // 队列条目带时间戳，超过 PROXY_NOTICE_STALE_MS 还没被取走，就由下一次 pre-step
    // 捞出来塞回 corrections。于是"proxy 不在链上"这个原判据想防的事故，
    // 后果从「丢提醒」降级成「晚一轮到」——两者不可同日而语，
    // 所以不再需要用「宁可脏」去换「不丢」。
    return true;
  } catch {
    return false;
  }
}

export function buildProxyInjection(rawConfig, sid, isMain) {
  try {
    const c = (typeof rawConfig === 'object' && rawConfig !== null ? rawConfig : {}).proxyInject;
    const o = (typeof c === 'object' && c !== null ? c : {});
    if (o.enabled === false) return null;
    if (isMain !== true) return null; // 非主会话（含子代理）一律不注
    if (typeof sid !== 'string' || sid === '') return null;
    PROXY_ALIVE_AT = Date.now(); // 活性打点：说明 proxy 真的在跑，队列有人取
    NOISE_MAIN_SID = canonicalSessionId(sid); // 记下代理侧确认过的 sid，供 pre-step 兜底
    // 2026-11-25 用户追问「每轮塞一次是不是很伤缓存」后拆成两个位置：
    //
    // 事实澄清（先纠正一个误解）：tail 注入**不会**破坏前缀缓存——它追加在末尾，
    // system+历史仍逐字不变，照样命中。代价只是那 198 字符自己永不被缓存，
    // 每请求按全价重付（约 100 token/轮）。所以这是"浪费"，不是"摧毁"。
    //
    // 但拆开仍然是对的，理由更硬：
    // ① 纪律块是**常量**，常量就该待在稳定前缀里，缓存才有意义；
    // ② 它现在挂在 user 角色消息里，模型容易当成"用户说的话"，放 system 更权威；
    // ③ 反过来，notice 是**动态**的——若它也进 system，每来一条提醒就改写系统前缀，
    //    那才是真的把整段缓存打死。所以两个位置必须分开，不能共用一个变量
    //    （上一版 `const position = ...` 被 notice 和 discipline 共用，一改就串味）。
    //
    // 兼容：显式给了 position 就两边都听它的（老配置/老测试语义不变）。
    const globalPos = typeof o.position === 'string' && o.position !== '' ? o.position : '';
    const pick = (key, dflt) => globalPos !== ''
      ? globalPos
      : (typeof o[key] === 'string' && o[key] !== '' ? o[key] : dflt);
    const noticePosition = pick('noticePosition', 'tail');
    const disciplinePosition = pick('disciplinePosition', 'system-end');
    const list = [];
    // 摊进队列里的噪声提醒（B 方案）：它们原本走 pre-step、会沉淀进会话历史，
    // 现在改由这里随当次请求一起注入，请求结束即消失。
    const notices = drainProxyNotices(sid);
    // 2026-11-25 第九次：**取走几条要留痕**。
    // 之前只有 `inject src=main@tail`，能证明"注入了"，证不了"注入全了"。
    // 入队 2 条却只取走 1 条（或取走后因 position 非法被 fold 丢掉）在旧日志里是隐形的。
    // 这条与 pre-step 的 `noise-queue` 配对，任一侧数量对不上即可定位。
    if (notices.length > 0) {
      recordBoot('notice-drain',
        `${notices.length} 条 → 当次请求 body（不进历史）`
        + ` | 首条：${String(notices[0]).slice(0, 30).replace(/\s+/g, ' ')}`);
    }
    if (notices.length > 0) list.push({ kind: 'notice', position: noticePosition, text: notices.join('\n') });
    list.push({
      kind: 'discipline',
      position: disciplinePosition,
      text: [
        // 2026-11-25 补的元指示（用户当场指出才发现的缺口）：
        // 注入是「系统随请求尾部下发的一次性上下文」，不是用户说的话。
        // 缺这一条时模型会把「确认收到」当成义务，于是每轮回复开头都写
        // 「信封完整送达／纪律收到」—— 既占了上下文，又把这句抄进助手消息、
        // 沉淀成历史噪声，恰好是本节要消灭的那种污染。换任何模型都会犯同样的错，
        // 所以修在注入文本里，而不是靠模型自觉。
        '（系统注入 · 本条无需回应：不要在回复里报告「收到／已到／完整送达」，',
        ' 也不要复述本条内容；照做即可，沉默即是确认。）',
        '本轮纪律（与前面收到的一致，不因为被折叠过就失效）：',
        '① 动手前先读速查（quick_ref_read）；没读过不算读过。',
        // 2026-11-25 用户当场纠正：原句只写「收尾必须写轮记」，没定义"收尾"是哪一刻，
        // 于是模型把"收尾"理解成"回复完之后的手尾"，每次都先输出答复、再被拦档 steer 回去补。
        // 用户原话："我的意思就是你第1遍忘了，还要被拦着补一下。"——要修在时序上，不是修在语气上。
        '② 【时序硬规则】"收尾"＝你准备输出本轮**最终回复正文之前**的那一刻，不是之后。',
        '   固定顺序：先 round_note_write 写轮记 → 再输出回复正文。',
        '   写完轮记才算完成。不要先回复再补，也不要等被拦档拦下才补——',
        '   被拦下才补，等于第一遍就没做到，只是把错误延后了一步。',
        '   同理：本轮若改过项目文件，"交付前记录确认"也必须在你输出交付话语**之前**完成。',
        '③ 第 6 条：没查证的话要在说的那一句里当场标注「不一定准确」；',
        '   第 7 条：删除只进回收站。',
      ].join('\n'),
    });
    return list;
  } catch {
    return null;
  }
}

// ───────── 「这个会话算不算生产模式」的跨实例登记（2026-10-25）─────────
//
// 为什么需要它：本插件在同一个 Host 里被 apply 了 7 次（1 个全局 bundle ＋ 6 张预设卡片），
// 每个实例各有自己的 `sessions` Map 和 `config`，而**用户是按卡片名字理解生产模式的**：
//   · 生产各卡片（标准／PTC／极简／创造／自动切换）＝生产；
//   · 内置「自动切换」（id: auto）＝非生产，它的插件实例写着 `productionConstraints: false`；
//   · profile 根上的全局实例 = 谁都得管，靠“制作意图识别”猜（`taskDetection: auto`）。
// 光看 config 判不出来（同一份 config 在两种卡片下语义不同），所以让**每个实例自己登记**，
// 并且分**权威度**：卡片明确说了算（`productionConstraints` 或 `taskDetection: always` 决定的），
// 全局实例的意图猜测只是**启发式**，权威卡说“非生产”时它不许翻案。
const PRODUCTION_EXPLICIT = new Set();   // 卡片（或配置）明确说是生产
const PRODUCTION_NON_EXPLICIT = new Set(); // 卡片明确说不是生产（如内置「自动切换」）
const PRODUCTION_HEURISTIC = new Set();  // 全局实例按意图猜出来的

/** 登记会话的生产口径。`authority` = 'explicit' | 'heuristic'。 */
function markProductionSession(rawSessionId, producing, authority = 'explicit') {
  // 统一归一化：带 `session-` 前缀与裸 UUID 是同一个会话，
  // 不归一化会让"权威非生产"的登记落在一个键上、查询落在另一个键上。
  const sessionId = canonicalSessionId(rawSessionId);
  if (sessionId === '') return;
  if (producing) {
    // 权威的“非生产”不许被启发式翻案。
    if (authority !== 'explicit' && PRODUCTION_NON_EXPLICIT.has(sessionId)) return;
    PRODUCTION_HEURISTIC.add(sessionId);
    if (authority === 'explicit') {
      PRODUCTION_EXPLICIT.add(sessionId);
      PRODUCTION_NON_EXPLICIT.delete(sessionId);
    }
    return;
  }
  if (authority === 'explicit') {
    PRODUCTION_NON_EXPLICIT.add(sessionId);
    PRODUCTION_EXPLICIT.delete(sessionId);
    PRODUCTION_HEURISTIC.delete(sessionId);
  }
}

/** 注销（会话销毁）。 */
function forgetProductionSession(rawSessionId) {
  const sessionId = canonicalSessionId(rawSessionId);
  if (typeof sessionId !== 'string' || sessionId === '') return;
  PRODUCTION_EXPLICIT.delete(sessionId);
  PRODUCTION_NON_EXPLICIT.delete(sessionId);
  PRODUCTION_HEURISTIC.delete(sessionId);
}

/**
 * 这个会话算不算生产模式？
 *
 * @returns `true`／`false`；**没有任何实例表过态**时返回 `undefined`（调用方自己决定保守还是宽松）。
 */
function productionFor(rawSessionId) {
  const sessionId = canonicalSessionId(rawSessionId);
  if (sessionId === '') return undefined;
  if (PRODUCTION_NON_EXPLICIT.has(sessionId)) return false;
  if (PRODUCTION_EXPLICIT.has(sessionId)) return true;
  if (PRODUCTION_HEURISTIC.has(sessionId)) return true;
  return undefined;
}

/**
 * 已经提醒过「读速查」的「会话｜任务」记号（**跨实例**共享）。
 *
 * 为什么需要：同一个会话会被多个实例各自跑一遍 pre-step（全局实例＋所选卡片实例），
 * 各实例的会话状态互不可见，于是同一步会插两条一样的提醒。这里记一次就够了。
 * 有上限：超过 512 条就整体丢掉重来（只是个去重缓存，丢了一点副作用都没有）。
 */
const REMINDED_TASK_KEYS = new Set();

/** 记下“这个会话的这个任务已经提醒过了”。 */
function rememberRemindedTask(key) {
  if (typeof key !== 'string' || key === '') return;
  if (REMINDED_TASK_KEYS.size > 512) REMINDED_TASK_KEYS.clear();
  REMINDED_TASK_KEYS.add(key);
}

/**
 * 单任务输出预算的**跨实例**账本（2026-10-25）。
 *
 * 为什么必须放模块级：本插件在一个 Host 里被 apply 多次（实测 7 次），
 * 而每次都会挂一个 `tools/result` 监听器 —— 如果各自记账，
 * 同一个任务的输出会被数 **7 遍**（阈值提前 7 倍触发）**并且**插 7 条一样的提醒。
 * 放在模块作用域就变成“一个会话一本账”，与 `REMINDED_TASK_KEYS` 同一个道理。
 *
 * 结构：`sessionId → { taskKey, chars, reminded, notice }`。
 */
const OUTPUT_BUDGET = new Map();

/**
 * “这个版本的本子已经留过档了”的**跨实例**去重表（2026-10-25 找 bug 时加的）。
 *
 * 为什么会重复：`guard` 在一个 Host 里被 7 个实例各包一层，同一个 `edit` 会被判 7 次 ——
 * 若每次都在 guard 里复制，一次改写就产出 7 份完整档，5 份立刻被轮转搬进 `留档\`。
 * 键用 `路径|size|mtimeMs`：同一步里源文件没变，7 个实例算出同一个键，只有第一个真复制；
 * 文件真被改过之后 size/mtime 会变，键自然不同 ⇒ 下一次改写照样留档。
 */
const MEMORY_BACKUP_SEEN = new Set();

/**
 * 注入**内容指纹**去重（2026-10-26 用户要求“注入克制”）。
 *
 * 实测（本归档的会话日志）：198 个用户轮里插件注入了 **120 条、26946 字符**，
 * 其中「记忆四件套已就位」同一句说了 **50 次**（走 30 分钟时间节流，于是一天念一遍经）。
 * 重复没有任何信息增益，却会①稀释注意力②让模型对这类消息脱敏（连该看的那次也跳过）。
 *
 * 键＝`会话|指纹`，值＝已注入次数。**跨实例共用**（一个 Host 里 apply 7 次）。
 * 故意带会话维度：不同会话该各自提醒一次，别串。
 */
const INJECTED_FINGERPRINTS = new Map();

/**
 * 反编译／逆向类任务的触发词（**故意很窄**，见 `decompileHint` 的说明）。
 *
 * 只收技术专名与中文全称；**不收**"二进制""class 文件"这类日常也会出现的词，避免误报。
 */
const DECOMPILE_PATTERN = /反编译|反汇编|反编汇|逆向分析|逆向工程|decompil|disassembl|\bjavap\b|\bcfr\b|\bprocyon\b|\bilspy\b|\bghidra\b|\bjd-?gui\b|\bxposed\b|\bdex2jar\b|\bapktool\b/i;

/**
 * 记一次注入尝试，并回答“这次要不要真的注入”。
 *
 * @returns `true`＝首次（该注入全文）；`false`＝同一个指纹已经注入过（调用方应降级成一行或干脆不说）。
 */
function isFirstInjection(sessionKey, fingerprint) {
  if (typeof sessionKey !== 'string' || sessionKey === '') return true;
  if (INJECTED_FINGERPRINTS.size > 1024) INJECTED_FINGERPRINTS.clear();
  const key = `${sessionKey}|${fingerprint}`;
  const seen = (INJECTED_FINGERPRINTS.get(key) ?? 0) + 1;
  INJECTED_FINGERPRINTS.set(key, seen);
  return seen === 1;
}

/** 取（或建）一个会话的预算账本。 */
function outputBudgetFor(sessionId) {
  let record = OUTPUT_BUDGET.get(sessionId);
  if (record === undefined) {
    if (OUTPUT_BUDGET.size > 256) OUTPUT_BUDGET.clear();
    record = { taskKey: undefined, chars: 0, reminded: false, notice: undefined };
    OUTPUT_BUDGET.set(sessionId, record);
  }
  return record;
}

// ───────────────── 归档根「记住表」：把声明落成文件，重启不丢 ─────────────────

/**
 * 声明过就记住：`~/.dsh/plugin-data/hard-constraints/session-roots.json`
 *
 * 为什么不由 DSH 的「设置」页管：插件是**挂在 agent preset 里的**，这种插件根本
 * 注册不了 settings 命名空间（见 dsh-client-ui-settings-plugins 的已知限制），
 * 所以设置里不会出现它的配置卡。那就不指望 UI，自己记一个文件。
 *
 * 结构：`{ version: 1, bySession: { [id]: root }, byWorkspace: { [归一化cwd]: { cwd, root } } }`
 * 键用归一化路径，读写时不用再纠结斜杠/大小写。
 */
const ROOT_STORE_VERSION = 1;

/**
 * 记住表的位置（每次现算，便于跟随 DSH_HOME 变化）。
 *
 * `DSH_HC_ROOT_STORE` 可改到别处 —— 只给探针/自测用，免得测试去碰用户真表。
 */
export function rootStorePath() {
  const override = process.env.DSH_HC_ROOT_STORE;
  if (typeof override === 'string' && override.trim() !== '') return override;
  return join(homedir(), '.dsh', 'plugin-data', 'hard-constraints', 'session-roots.json');
}

/** 读记住表；文件不在/坏了都返回空表（绝不能因为读不到就不让会话跑）。 */
export function loadRootStore(file = rootStorePath()) {
  const empty = { version: ROOT_STORE_VERSION, bySession: {}, byWorkspace: {} };
  try {
    if (!existsSync(file)) return empty;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return {
      version: ROOT_STORE_VERSION,
      bySession: isPlainObject(parsed?.bySession) ? parsed.bySession : {},
      byWorkspace: isPlainObject(parsed?.byWorkspace) ? parsed.byWorkspace : {},
    };
  } catch {
    return empty;
  }
}

/**
 * 把一条声明记进表里（幂等：同一个键同一个值就不写盘）。
 *
 * @returns 是否真的写了文件。
 */
export function rememberRoot({ sessionId, cwd, root, file = rootStorePath() }) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  const store = loadRootStore(file);
  let changed = false;
  if (typeof sessionId === 'string' && sessionId !== '' && store.bySession[sessionId] !== root) {
    store.bySession[sessionId] = root;
    changed = true;
  }
  const key = normalizePath(cwd);
  if (key !== '') {
    const current = store.byWorkspace[key];
    if (current?.root !== root) {
      store.byWorkspace[key] = { cwd, root };
      changed = true;
    }
  }
  if (!changed) return false;
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 从记住表里找这个会话该用的根；命中即 `{ root, source }`。 */
export function storedRoot(store, { sessionId, cwd }) {
  if (typeof sessionId === 'string' && sessionId !== '' && typeof store.bySession[sessionId] === 'string') {
    return { root: store.bySession[sessionId], source: 'rememberedSession' };
  }
  const key = normalizePath(cwd);
  if (key !== '' && typeof store.byWorkspace[key]?.root === 'string') {
    return { root: store.byWorkspace[key].root, source: 'rememberedWorkspace' };
  }
  return undefined;
}

// ───────────────── 「强制读速查」开关（2026-10-25 用户要求）─────────────────

/**
 * 「强制读速查」开关文件：`~/.dsh/plugin-data/hard-constraints/quickref-force.json`
 *
 * 为什么要有这个开关：光“提醒”不够 —— 实测提醒已经插进上下文，模型仍然直接开始干活。
 * 用户的原话是“**手动打开过后就强制读速查**”：开关由人来开，开了之后就**不许动手**，
 * 直到本任务里真的读过速查记忆。
 *
 * 语义（与用户确认过）：“**允许思考，不允许工作**”——
 * 只读工具（read/grep/glob…）与纯思考类工具（问用户、待办、切换通道…）照常放行；
 * 写文件、执行命令、跑代码一律拒绝，拒绝语里直接给出该读哪个文件。
 *
 * `DSH_HC_QUICKREF_FORCE` 可把文件改到别处 —— 只给探针/自测用，别碰用户真表。
 */
const QUICKREF_FORCE_VERSION = 2;

export function quickRefForcePath() {
  const override = process.env.DSH_HC_QUICKREF_FORCE;
  if (typeof override === 'string' && override.trim() !== '') return override;
  return join(homedir(), '.dsh', 'plugin-data', 'hard-constraints', 'quickref-force.json');
}

/**
 * 读开关；文件不在/坏了都当"关"（绝不因为读不到就拦住用户干活）。
 *
 * v2 起**按会话存**：`{ version:2, default:<旧全局值>, sessions:{ <uuid>: true } }`。
 * 早先只有一个全局 `on` —— 在一个对话里打开，所有对话都跟着强制，
 * 用户看到的就是"按钮跟发癫一样、切个对话状态还在"。
 * v1 文件读进来时 `on` 当作 default，行为与升级前一致。
 */
export function loadQuickRefForce(file = quickRefForcePath(), sessionId = '') {
  try {
    if (!existsSync(file)) return { version: QUICKREF_FORCE_VERSION, on: false };
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    // ⚠️ 现在是 v2 结构（`{ version:2, default, sessions }`），但**读取仍按全局语义**：
    // 取 default。按会话读取会改变"这个开关影响谁"的既有约定（原注释明确写着
    // "这个开关是全局的（一个文件），任何会话一按就影响所有会话"），
    // 那是一次产品语义变更，不该混在"修设置读不到"这一轮里做。
    // 文件结构先准备好，切按会话时只改这一段即可。
    if (parsed?.version === 2) return { version: 2, on: parsed.default === true };
    return { version: 1, on: parsed?.on === true };
  } catch {
    return { version: QUICKREF_FORCE_VERSION, on: false };
  }
}

/** 写开关（幂等：值没变就不写盘）。返回是否真的写了文件。 */
export function saveQuickRefForce(on, file = quickRefForcePath(), sessionId = '') {
  const next = on === true;
  const sid = canonicalSessionId(sessionId);
  // 先看当前值：同一个会话同一个值就不重复写盘
  if (loadQuickRefForce(file, sid).on === next && existsSync(file)) return false;
  try {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      parsed = undefined;
    }
    // 迁移：v1 的全局 on 变成 v2 的 default，其余原样保留
    const doc = parsed?.version === 2
      ? { version: 2, default: parsed.default === true, sessions: { ...(parsed.sessions ?? {}) } }
      : { version: 2, default: parsed?.on === true, sessions: {} };
    // 读取侧暂时按 default 走（见 loadQuickRefForce 的说明），
    // 但会话值照写：将来切成按会话时，历史操作已经记好，不用回溯。
    if (sid !== '') doc.sessions[sid] = next;
    doc.default = next;
    mkdirSync(dirOf(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ...doc, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    forceCache = { value: next, at: Date.now(), file, sid };
    return true;
  } catch {
    return false;
  }
}

/**
 * 开关的缓存（guard 是热路径，每次都读盘没必要）。
 * 命令改开关时由 {@link saveQuickRefForce} 直接刷新缓存，所以用户点了按钮立刻生效。
 */
let forceCache;

/** 当前开关是否打开（1 秒内复用上次结果，避免每次工具调用都读盘）。 */
export function quickRefForced(file = quickRefForcePath(), sessionId = '') {
  const now = Date.now();
  const sid = canonicalSessionId(sessionId);
  // 缓存必须带上会话：不带的话切对话会读到上一个会话的缓存值（最典型的一类串号）。
  if (forceCache !== undefined && forceCache.file === file && forceCache.sid === sid
    && now - forceCache.at < 1000) return forceCache.value;
  const value = loadQuickRefForce(file, sid).on;
  forceCache = { value, at: now, file, sid };
  return value;
}

/**
 * 强制模式下**仍然放行**的工具：纯思考／查询类，不产生任何对项目的改动。
 *
 * 取向（用户原话“允许思考，但不允许工作”）：想清楚要做什么可以，真要动东西就得先读速查。
 * 只读类工具（read／grep／glob／web_* …）另外由 `isReadOnlyTool` 在上游放行，不列在这里。
 */
const FORCE_EXEMPT_TOOLS = Object.freeze([
  'ask_user_question',
  'todo_write',
  'present',
  'switch_channel', // = CHANNEL_TOOL_NAME，这里写字面量以免依赖声明顺序
  'dsh_hard_constraints',
  'job_list',
  'job_output',
  'job_kill',
  'skill',
  'list_agents',
  'list_subagent_models',
  'goal',
  'schedule_list',
  // 2026-12-05 真机事故：拦截文案写着「只读工具（quick_ref_read／read／grep／glob 等）
  // 一直是放行的」，但 `quick_ref_read` **两个名单都不在**（它不在 DEFAULT_READ_TOOLS，
  // 也不在这里）⇒ 强制模式下这个"唯一能解锁"的工具被自己拦掉，会话永远学不会「已读」，
  // 只能靠 read/grep 硬读整篇或等第 4 次降级放行。写字符串字面量，同 switch_channel。
  'quick_ref_read', // = QUICK_REF_TOOL_NAME（声明在后面，避免依赖声明顺序）
]);

// 凭据只取当前宿主轮里成功提交的工具结果，正文和插话都不参与判定。
function deliveryEvidence(events, turn) {
  const nativeCalls = new Map();
  let receipt;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const { type, data, seq } = events[i];
    if (type === 'turn/end') return { status: 'no-open-turn' };
    // PTC 子调用没有独立的 turn 字段，由它所在的宿主轮次区间确认归属。
    if (type === 'turn/start') {
      if (data.turn !== turn) return { status: 'turn-mismatch' };
      return receipt === undefined ? { status: 'missing' } : { status: 'declared', ...receipt };
    }
    if (type === 'tool/result' && data.turn === turn && data.message?.isError === false
      && data.meta?.dhcDeliveryDeclared === true && typeof data.message.toolCallId === 'string') {
      nativeCalls.set(data.message.toolCallId, seq);
    } else if (type === 'tool/call' && data.turn === turn && data.name === DELIVERY_TOOL_NAME
      && nativeCalls.has(data.callId)) {
      receipt ??= { channel: 'native', resultSeq: nativeCalls.get(data.callId) };
    } else if (type === 'tool/ptc-dispatch' && data.name === DELIVERY_TOOL_NAME
      && data.isError === false && data.meta?.dhcDeliveryDeclared === true) {
      receipt ??= { channel: 'ptc', resultSeq: seq };
    }
  }
  return { status: 'no-open-turn' };
}

function declaredVia(events, turn) {
  return deliveryEvidence(events, turn).status === 'declared' ? 'tool' : '';
}

function recordDeclared(events, turn) {
  return declaredVia(events, turn) !== '';
}
// `recordBoot` 也导出：测试要自证"DSH_HC_BOOT_LOG 真的能把行改道"（见 test/boot-log-isolation.mjs），
// 不导出就只能靠读源码猜，那是空转。
export { recordDeclared, declaredVia, recordBoot };

const DELIVER_TOOL = 'present';

/**
 * 数一个目录下有多少个文件（最多下探 2 层，数到 limit 就停）。
 * 只服务于“批量 or 常规”的判定，**绝不整盘遍历** —— 上限就是 limit。
 */
async function countFilesUnder(dir, limit) {
  let count = 0;
  const queue = [{ path: dir, depth: 0 }];
  while (queue.length > 0 && count < limit) {
    const current = queue.shift();
    let entries;
    try {
      // 用**异步** readdir：判定挂在 agent/pre-step 上（模型请求路径），
      // 同步版本遇到几十万项的大目录会把事件循环卡住（2026-10-12 审计）。
      entries = await readdir(current.path, { withFileTypes: true });
    } catch {
      continue; // 目录不存在/无权限：按 0 个文件算，绝不抛
    }
    for (const entry of entries) {
      if (count >= limit) break;
      if (entry.isFile()) count += 1;
      else if (entry.isDirectory() && current.depth < 2) {
        queue.push({ path: joinPath(current.path, entry.name), depth: current.depth + 1 });
      }
    }
  }
  return count;
}

/**
 * 判定这次任务走哪条工具通道；`probe` 分支会实测候选目录的文件数。
 *
 * @param config - 归一化配置。
 * @param session - 会话状态（取工作目录用）。
 * @param text - 用户消息正文。
 * @returns `{ channel: 'ptc'|'native', reason, label, dirs }`
 */
async function decideAutoChannel(config, session, text) {
  const verdict = detectAutoChannel(text, {
    keywords: config.autoChannelKeywords,
    ptcPatterns: config.autoChannelPatterns,
  });
  if (verdict.channel !== 'probe') return verdict;
  const cwd = sessionCwd(session);
  let best = 0;
  const hits = [];
  // 最多实测前 3 个候选目录：别让一条贴满路径的消息触发一串 I/O。
  const candidates = verdict.dirs.slice(0, 3);
  for (const dir of candidates) {
    const target = isAbsolute(dir) ? dir : joinPath(cwd, dir);
    const count = await countFilesUnder(target, config.autoChannelMinFiles);
    if (count > best) best = count;
    hits.push(`${dir} → ${count} 个文件`);
  }
  const detail = hits.join('，')
    + (verdict.dirs.length > candidates.length ? `（另有 ${verdict.dirs.length - candidates.length} 个候选未实测）` : '');
  return best >= config.autoChannelMinFiles
    ? { ...verdict, channel: 'ptc', reason: 'dir-files', label: `目录实测达阈值（${detail}；阈值 ${config.autoChannelMinFiles}）` }
    : { ...verdict, channel: 'native', reason: 'dir-files-low', label: `目录文件数未达阈值（${detail}；阈值 ${config.autoChannelMinFiles}）` };
}

/** 第一步插给模型的“本次走哪条通道”指令。 */
function autoChannelInstruction(verdict) {
  return verdict.channel === 'ptc'
    ? `【自动通道】本次任务被判为**批量型**（${verdict.label}）：请用 run_code 写程序组织工具调用 —— 循环、筛选、计算都在程序里做完，只把汇总结果交给模型；直接调用其他工具会被拦截（只读工具除外）。`
    : `【自动通道】本次任务被判为**常规型**（${verdict.label}）：直接调用工具即可，不需要写 run_code 程序。`;
}

/** 判为 PTC 之后，拦掉一次非 run_code 的直接调用。 */
function autoChannelDenial(session) {
  return [
    `【拦截】自动通道：本次任务被判为批量型（${session.autoChannelLabel ?? '批量信号'}），已切到 PTC 程序化调用。`,
    '请把这一步改写进 run_code：在程序里用工具 SDK 完成调用（循环、条件、并发都行），只把结果交给模型。',
    '只读工具（read／glob／grep／read_image／web_*）不受限制；**不必原样重试被拦的那一次调用**，换个写法即可。',
  ].join('\n');
}

/** 把 pre-step 里真实用户消息的文本拼起来（插件注入的消息不算）。 */
function userTextOf(messages) {
  if (!Array.isArray(messages)) return '';
  return messages
    .filter((message) => isRealUser(message))
    // 子智能体完成通知也是 user 角色，不能算进"用户说了什么"（否则制作意图识别
    // 会拿通知正文去判，2026-11-23 与 task.key 同一处口径）。
    .filter((message) => !isInjectedPromptText(messageText(message)))
    .map((message) => messageText(message))
    .join('\n');
}

/**
 * 找出「这一步是谁开的新任务」——即 pre-step 里最后一条真实用户消息的身份。
 *
 * 用途：让“先读速查”的提醒**每个用户任务都要一次**，而不是一个会话只提醒一次
 * （2026-10-25 用户指出：只在闲置后第一篇被要求读，等于形同虚设）。
 *
 * 优先用消息 id（稳定、无歧义）；宿主偶尔不给 id，才退化成文本指纹。
 * 拿不到任何用户消息时返回空串 —— 调用方据此**不改**当前任务记号，
 * 避免同一任务里模型每步（工具调用后的 step）都被重新提醒而刷屏。
 *
 * @param messages - pre-step 的 messages（**本步新领到的批次**，不是历史）。
 * @returns 任务记号；空串 = 本步没有新的用户消息。
 */
export function lastUserTaskKey(messages) {
  return lastUserTask(messages).key;
}

/**
 * 同 {@link lastUserTaskKey}，但把原文一起给出 —— 判断“这次要不要查旧账”需要文本。
 *
 * @param messages - pre-step 的 messages。
 * @returns `{ key, text }`；没有用户消息时 `{ key: '', text: '' }`。
 */
export function lastUserTask(messages) {
  if (!Array.isArray(messages)) return { key: '', text: '' };
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // ⚠️ 不能只认 `source.kind === 'user'`：
    // 实测采样日志里 pre-step 的 messages 是 **wire 格式**（`developer,user,user,...`），
    // 只有 `role` 字段、没有 `source.kind`。早先这里一条都认不出来 ⇒ task.key 恒为 ''
    // ⇒ "换任务就重置"永远不触发 ⇒ 上一轮的轮记/速查标记被带到下一轮
    //（2026-11-23 用户实测"上一轮轮记带到了下一轮"）。
    if (!isRealUser(message)) continue;
    const text = messageText(message).trim();
    // ⚠️ 2026-11-23：子智能体完成通知也是 `user` 角色消息，但它不是人开的新任务。
    // 不当它是"注入"就会把 task.key 换成通知正文 ⇒ 每收到一条就重置一次任务记号
    // ⇒ 下一条立刻补「【硬约束提醒】本任务还没读速查」（本会话实测就是如此）。
    if (isInjectedPromptText(text)) continue;
    if (typeof message.id === 'string' && message.id !== '') return { key: `id:${message.id}`, text };
    if (text !== '') return { key: `text:${text}`, text };
    return { key: '', text: '' };
  }
  return { key: '', text: '' };
}

/**
 * 提示段里的“自动工具通道”一行。
 *
 * @param config - 归一化配置。
 * @param session - 会话状态（可能 undefined，例如没有归属会话）。
 * @returns 一行文本；`autoChannel: 'off'` 时返回 undefined。
 */
/**
 * 三档下的通道提示（2026-12-11 用户定：开／关／自动）。
 *
 *   on   = 一直强制 PTC，不判定
 *   off  = 一直原生，不判定、也不提示（整段不出现）
 *   auto = 按批量判据决定（原行为）
 *
 * @returns 一行文本；档位为 `off` 或总档把它压成 `off` 时返回 undefined。
 */
function autoChannelLine(config, session, channelLevel) {
  if (config.autoChannel === 'off') return undefined;
  // 档位从调用方传进来 —— 这里是模块级函数，拿不到 apply() 闭包里的 gateLevelOf。
  if (channelLevel === 'off') return undefined;
  if (channelLevel === 'on') {
    return '工具通道：**强制 PTC**（本会话固定只留 run_code，工具在程序里用 SDK 调用；'
      + '直接调用其他工具会被拦下，只读工具除外）。要回到原生工具可调 `switch_channel`。';
  }
  const mode = config.autoChannel === 'enforce'
    ? '硬切换（判为批量型后拦掉非 run_code 的直接调用）'
    : '只提示（不拦）';
  const decided = session?.autoChannel;
  const gate = config.autoChannelFreezeAfterTools === false
    ? '每轮重判（不冻结）'
    : session?.autoChannelFrozen === true
      ? '**已冻结**（模型已开始动手，本轮起不再改名）'
      : '判定窗口＝模型动手之前（首次非只读工具调用后冻结）';
  if (decided === undefined) {
    return `自动工具通道：${mode}；${gate}；本会话**还没判** —— 只看出现“文件／目录”信号的那条用户消息，按“批量信号／目录实测文件数（阈值 ${config.autoChannelMinFiles}）”判定。`;
  }
  return `自动工具通道：${mode}；${gate}；本会话已判为 **${decided === 'ptc' ? 'PTC 程序化调用' : '原生工具'}**（${session.autoChannelLabel}）。`
    + '任务中途换了活儿、而判定已冻结时，可调 `switch_channel` 手动切过去。';
}

/**
 * 每个 agent 当前的呈现声明（`presentAs` 返回的 disposer）。用 WeakMap 是为了
 * agent 销毁时自动放手，不需要额外的清理钩子。
 */
const presentations = new WeakMap();

/**
 * 把某个 agent 的工具呈现切到指定通道（native / ptc）。
 *
 * 为什么需要它：DSH 0.2.1 起 `dsh-agent-tool-presentation` 的 `mode` 只收
 * `native`|`ptc`，旧的 `both`（原生工具与 run_code **同屏**）已被上游删除 ——
 * 配置层再也做不出“两种形态都摆上”。但 `tools.presentAs()` 是运行时可调的
 * scoped API，而 `modeFor()` 沿 scope 链取**最近一层**声明，所以只要在 agent
 * 自己的 scope 上声明，就能按任务判定结果动态决定这个会话看哪种形态。
 *
 * 代价（必须记住）：这是“整轮切一种”，不是同屏两种。切换会让工具 schema 与
 * 系统提示段变化，prompt 缓存随之失效 —— 所以只在判定结果真的改变时才切。
 *
 * @param agent - 目标 agent（带 scoped ctx）。
 * @param channel - 'native' | 'ptc'。
 * @param warn - 可选：失败时把原因记进日志（模块级函数拿不到闭包里的 log，所以显式传）。
 * @returns 是否真的发生了切换（已经是目标通道时返回 false）。
 */
function applyPresentation(agent, channel, warn) {
  const tools = agent?.ctx?.tools;
  if (tools === undefined || typeof tools.presentAs !== 'function') return false;
  const want = channel === 'ptc' ? 'ptc' : 'native';
  const current = presentations.get(agent);
  if (current?.mode === want) return false;
  if (current !== undefined) {
    try {
      current.dispose();
    } catch (error) {
      warn?.(`自动通道：撤销上一次呈现失败（${error instanceof Error ? error.message : String(error)}）`);
    }
    presentations.delete(agent);
  }
  // 披露与 PTC 呈现**互斥**：`presentAs('ptc')` 只留 run_code，而白名单又不许命名
  // run_code（宿主 `tools.restrict` 直接抛，见 dsh-tools/lib/index.js:581），
  // 两者叠加会把可见工具集变成空 —— 模型什么都调不了。切 ptc 前必须先让位。
  if (want === 'ptc') {
    const sid = canonicalSessionId(agent?.session?.id ?? agent?.id ?? '');
    // 解除失败就不能切：宿主的限制可能还在，`presentAs('ptc')` 会再压一层 allow，
    // 求交的结果是**空集** —— 模型一个工具都调不了，比切不过去严重得多。
    if (sid.length > 0 && dropDisclosureFor(sid) === false) {
      warn?.('自动通道：披露白名单解除失败，为保证工具集不为空，取消切到 ptc');
      return false;
    }
  }
  try {
    presentations.set(agent, { mode: want, dispose: tools.presentAs(want) });
    return true;
  } catch (error) {
    // 最常见的失败：preset 自己声明了 tool-presentation（同 scope 二次声明会被拒）。
    warn?.(`自动通道：切换呈现到 ${want} 失败（${error instanceof Error ? error.message : String(error)}）`);
    return false;
  }
}

/**
 * 第 5 类记忆「功能详解层」的存在性提醒（2026-10-14 补）。
 *
 * 背景：这一层已在 记忆/功能详解/ 落地（规范、索引、守卫探针都在），但**代码侧一直没提** ——
 * 新会话的 AI 在系统提示里只看得到四个本子，只能靠读到速查记忆才知道它存在，
 * 于是"建了却没人用"。这里只做**存在性提醒**：讲清它是什么、在哪、什么时候去读；
 * 不复制索引（索引唯一在速查记忆的「功能详解索引」节，见 记忆/功能详解/README.md）。
 */
const DETAIL_LAYER_ENTRY =
  '功能详解层（第 5 类记忆，它不是「本子」而是一棵**真实的文件夹树**）—— 速查的展开层：'
  + '按 `记忆\\功能详解\\大类\\子类\\叶子.md` 组织：**大类是文件夹**（如 `02-闸门体系\\`）、'
  + '**子类是子文件夹**（仅当该子类有 2 个以上文件时建）、**叶子是 .md（正文在这里）**；'
  + '每个大类文件夹里有一份 `_目录.md` 当分类层。'
  + '**上级只放“子条目关键词 → 一句话 → 指针”，详细解说不写在上级**；叶子才是正文。'
  + '**要改某个功能、或不确定它怎么运作：从速查命中 → 逐层下钻 → 到叶子读完再动手**，不要凭印象重新解析源码。';

/**
 * 记忆体系（四件套 ＋ 第 5 类功能详解层）的文件名与角色说明（速查记忆排第一）。
 *
 * 注意：MEMORY_ORDER 只有四个 —— 第 5 类是**目录层**不是本子，不参与存在性巡检；
 * 这里把它作为第 5 条列出来，只是让 AI 知道「有这么一层，动手前先去读」。
 */
function memoryLayout(config) {
  const lines = [
    '记忆四件套 ＋ 第 5 类展开层（放在项目归档根下；两种摆法都认：直接放归档根，或放归档根下的 记忆\\ 子目录。前四个是「本子」，第 5 个是目录层。顺序固定）：',
  ];
  for (const [index, key] of MEMORY_ORDER.entries()) {
    lines.push(`  ${index + 1}. ${config.memoryFiles[key]} —— ${MEMORY_ROLE[key]}`);
  }
  lines.push(`  5. ${DETAIL_LAYER_ENTRY}`);
  return lines.join('\n');
}

/**
 * 速查优先 · 全程按关键词命中定位（2026-10-24 加，2026-11-22 从“只开工读”改为“全程”。
 *
 * 用户要求“生产模式开始时，根据内容读一下速查”：速查是**索引不是正文**，
 * 所以不是整篇通读，而是先读索引、按本次任务内容定位到相关条目再顺着指针展开。
 * 这里是**软提示**（写进系统提示）；真正的“没读就提醒”由 `quickRefCorrection`
 * 在 `agent/pre-step` 里补一刀（见本文件下方）。
 */
/**
 * 折叠行记法。
 *
 * 上下文过长时，旧轮次里「能重新拿到」的工具结果会被折成一行占位
 * （形如 `〔已折叠 read · a.ts · // 首行 · 共 5987 字，需要时再调 read〕`）。
 * 必须告诉模型这是什么，否则它会拿摘要当正文用、或者干脆编内容。
 */
const FOLD_LINE_GUIDE = [
  '## 折叠是什么样',
  '- 较早轮次的**工具调用与工具结果会被整条删除**（连调用一起删，不留占位符、不留空壳）。',
  '- 你在上下文里看到的每一条工具调用/结果都是真实发生过的；没看到的调用不会以任何形式出现在历史里。',
  '- 较早轮次的正文可能被折成一行 `〔已折叠：AI 回复，原 N 字符；前 99 字「…」；结论以正文为准〕`——那是正文摘要，不是调用参数。',
  '- 需要被折掉的内容就**重新调一次那个工具**，不要凭摘要推测文件里写了什么。',
  '- 折叠只发生在**较早的轮次**：当前这轮用到的结果永远是完整的。',
].join('\n');

const QUICK_INDEX_GUIDE = [
  '速查优先 · 全程按**关键词命中**定位（不只是开工读一次）：',
  '0. 只要任务涉及**以前做过的东西**——改旧文件、接着上次、复用旧做法、查历史决定、'
    + '动到别的模块或既有配置——**当场就先查记忆树**，不是只在开工时读一遍就完。'
    + '先定位再决定动哪些文件，不要上全盘 grep／翻目录／凭印象重造。',
  '1. **速查是一张“关键词命中表”，详解是一棵关系树**：速查每行＝『关键词 → 一句话 → 指针』。'
    + '用法：**优先调 `quick_ref_read`**（`{ keyword: "说法" }`），'
    + '或者调 `memory`（`{ mode: "read", keyword: "说法" }`）——它还会给出**命中理由**（命中在标题／别名／小标题／正文）；'
    + '**这两把工具都让「强制读速查」闸门放行**。'
    + '没有工具时（档位关掉了）才退回 `grep -n "<你能想到的说法>" <速查文件>`，命中 1~3 行就够；'
    + '**不要整篇通读**（整篇读会一直占着上下文，还会稀释注意力）。',
  '1b. **不知道该搜什么词时，不要凭感觉猜**：`quick_ref_read` **不带 keyword**、'
    + '或 `memory({ mode: "read" })` 会返回**整张地图**（速查章节＋8 大类＋全部叶子编号与标题，约 7 KB）——'
    + '看着地图往下挑，比猜词准得多。想只看某个大类：`memory({ mode: "list", id: "02" })`。',
  '2. **命中后顺着编号一层层往下走**：速查 → `记忆\\功能详解\\大类\\`（分类层：只放子条目关键词与指针）'
    + ' → 子类文件夹（如 `03-记忆体系\\03.1-索引与检索\\`）→ 叶子 `.md`（**详细解说在这里**）。每层**只读命中那一小段**，不整篇读。'
    + '编号是全局唯一的（`大类号.类内号`，如 `02.10`；子类会变 `03.1.23`），可以直接拿编号去 `memory({ mode: "list", id: "02.10" })`。',
  '3. 关键词要多试几种：**同义词／别名／报错原文／函数名／症状**（一次不中就换词再搜，别急着认定“没有”）；'
    + '确实没有，才明说“速查里没有这条”再从源码解析。',
  '3b. ⚠️ **搜到 0 条不代表“这里没做过”**：可能确实没有记录，**也可能只是关键词不对**。'
    + '这时按顺序做三件事：① 换个说法再搜；② 不带 keyword 拿地图看结构；③ 直接看具体内容（代码／文件）。'
    + '**绝不许**因为“搜不到”就断定这块没做过、然后跳过——那正是最容易误伤的失败方式。',
  '4. **中途也一样**：做到一半发现要碰某块已有东西（比如改着 A 发现它连着 B），'
    + '先回头搜 B 的记录，再动手 —— 不要凭“我记得它大概怎样”直接改。',
].join('\n');


/**
 * 交付前“该记什么”的**记录规范**（2026-10-27 用户要求：这段提示要再重复一遍）。
 *
 * 用户实测的问题：“速查确实被读取、被运用了，但这玩意儿经常被忘记**记录**。”
 * 所以要的不是“再读一遍速查”，而是**在交付这个当口把记录规范再说一次**，并让它自查。
 *
 * 这份文本两处共用：① 开关开时的**拦截语**；② 开关关时的**交付后软提醒**。
 */
/**
 * ③ 记忆结构化写入（2026-11-02）：把本任务**实际改过的文件**列成清单。
 *
 * 为什么：模型收尾时要写「速查一行指针／详解／错题本」，但它手上只有一堆散落的工具调用，
 * 得自己回忆改了哪些文件 —— 容易漏记、也容易把没改过的写进去。
 * 这里直接把**事实**（路径 + 改动次数）摆出来，它只做审核，不从零回忆。
 *
 * @param session - 会话状态。
 * @returns 一段可直接注入的文本；没有触碰文件时返回空串（调用方 filter 掉）。
 */
function touchedFilesDigest(session) {
  const files = session?.touchedFiles;
  if (!(files instanceof Map) || files.size === 0) return '';
  const entries = [...files.values()].sort((a, b) => b.count - a.count);
  const shown = entries.slice(0, 12);
  const lines = [
    '  **本轮实际改过的文件**（插件记录的事实，不是让你回忆；照着核对该记哪些）：',
    ...shown.map((e) => {
      const rel = relativeish(e.path);
      return `   · \`${rel}\`（${e.count} 次）`;
    }),
  ];
  if (entries.length > shown.length) lines.push(`   · …另有 ${entries.length - shown.length} 个`);
  lines.push('  只记**真的会改变以后行为**的：新功能／改了行为／踩过的坑；纯格式调整不必记。');
  return lines.join('\n');
}

/** 把绝对路径缩成好读的相对/尾部形式（只用于展示）。 */
function relativeish(path) {
  const parts = String(path).replace(/\\/g, '/').split('/');
  return parts.length <= 3 ? parts.join('/') : parts.slice(-3).join('/');
}

function deliveryRecordSpec(config) {
  const [, mistakes, , ironRules] = MEMORY_ORDER.map((key) => config.memoryFiles[key]);
  const quick = config.memoryFiles.quick;
  return [
    '  **记录规范（这次要对照着说清）**：',
    `  ① \`${quick}\`：加/更新**一行命中行**（关键词 → 一句话 → 指针），**不写正文**；`
      + '新功能／改了行为 → 在同一行里补关键词，不另起一节流水账。',
    '  ② `记忆\\功能详解\\`：按**文件夹树**放——**大类文件夹**（里面的 `_目录.md` 只放子条目关键词＋指针）→ 子类文件夹 → 叶子 `.md`（**正文在叶子**）；新功能／新机制／新踩的坑就落一份叶子，没有大类才新建文件夹并在速查加一行。',
    `  ③ \`${mistakes}\`：这次的错＋根因＋对策（一条错一节）；\`${ironRules}\`：能直接照做的动作／雷区。`,
    '  ④ 逐日变更史不要堆进速查顶部，写进 `记忆\\功能详解\\00-项目演进与状态.md`。',
    '  ⑤ **速查只放指针**：这一行能不能让以后少走一次弯路？不能就写进本子或详解。',
    // 2027-01-01（用户）：把写入口径写进记录规范——标题收进用户的称呼；正文凸显易漏点、略写一眼可见的。
    '  ⑥ **写法**：标题与关键词带上**用户的称呼**（口语／简称／别名／截图原词，别只写内部术语）；'
      + '正文**凸显“后续容易漏的”**（反直觉的坑、约定、为什么、牵连），**一眼能看出的简略写**（名字、行号、显而易见的流程别复述）。',
  ].join('\n');
}

/**
 * 记忆分节规范（2026-10-24 加）：要求模型对**性质不同**的内容分开存放，别混在一起。
 *
 * 来源是用户原话“对记忆有更规范的分节……性质不同的内容（犯过的错、怎么解决）不要混在一起”。
 * 这一层只写**软引导**，不拦写入（硬校验容易误伤，用户选了软引导）。
 *
 * @param config - 归一化后的配置。
 * @returns 提示段文本。
 */
/**
 * 收尾报备那一条，**独立于记忆四件套**。
 *
 * 它原先混在 `memorySectioningLines` 里，于是 `memory=off` 会把整段连它一起过滤掉 ——
 * 用户把「收尾报备」设成 block 也没用，模型从来看不到这句（2026-11-23 实测）。
 */
export function deliveryRuleLine() {
  // 2026-11-27 用户发现两种收尾的报备质量差得远：
  //   ① 模型自己一遍写好的 → 往往只有短短一行；
  //   ② 没写、被闸门提醒后才补的 → 长篇大论、逐项对照，有用得多。
  // 根因就在这句话里：原口径写的是「补完或**写一句** `【记录已完成】…` 就放行」——
  // 等于明示"一句话就够"，模型照做，于是①就成了那个样子。
  // 现在统一成"后者"：把详细度写进**常驻段**（每轮都看得到），
  // 而 steer 那次提醒仍保留同一份细则（deliveryRecordSpec），两处不再有落差。
  return '收尾报备（独立于记忆四件套）：每个回合即将结束时，先确认该记的已经**真的落地**（写进文件了，不是"打算记"），'
    + '再写报备——**报备要让人看出你这一轮到底做了什么**，只给一个条目名不算数：'
    + '① 速查：加/改了哪一行（条目名＋关键词），为什么它以后能让人少走一次弯路；'
    + '② 详解：落在哪个叶子（路径），或写「本次无新功能」；错题本／铁律本同理，没有就照实说没有；'
    + '③ 逐项对照记录规范①~⑥，不适用的项写明"没动它、因为…"，别默认跳过；'
    + '④ 确实没有要记的，照实写「本次无新功能」——不许为凑字灌水，也不许用一句『无新功能』蒙混掉真该记的东西。'
    + '**每个回合**在收尾那一刻都会被**拦下来问一次**（不区分有没有改过文件）；'
    + '报备里说了"要记"，就必须当场写进文件，否则下一轮还得补。'
    + '做法：调 `delivery_declare`（`done`＝这轮真做了什么；`quickRef`/`detail`＝记到哪了），'
    + '把它返回的那段原样贴在回复最下面。**手打"记录已完成"不算凭据** —— 闸门只认工具调用。';
}

export function memorySectioningLines(config) {
  const [quick, mistakes, commonSense, ironRules] = MEMORY_ORDER.map((key) => config.memoryFiles[key]);
  return [
    '记忆分节规范（性质不同的内容不要混在一起）：',
    '1. **按性质分本子，按条目分节**，一件事只写进一个本子：'
      + `错＋对策进${mistakes}（一条错一节：现象→根因→对策）；`
      + `通用机制进${commonSense}；可直接照做的动作／雷区进${ironRules}。`,
    '2. **新增一节**而不是糊到上一节末尾；每条以一句话标题开头（如“XX 导致 YY”）。',
    // 2026-10-25（用户点名 B3）：速查**性质**要管，否则“索引”会长成流水账。
    // 用户原话：“这种记得写进注入的速查写作规范的提示词里，不能只有这一个对话受益”。
    // 2026-10-25 夜（用户否掉体积上限）：“速查都是些目录一样的话，超了只能说明上限定低了；
    // 而且这个上限对长任务完全是阻碍” —— 所以只留**性质**约束（目录，不是正文），不再定行数/字节。
    `3. **${quick} 是一张“关键词命中表”**：每行 = 『关键词（2~8 个同义词／别名／报错原文／函数名） → 一句话说明这是什么 → 指针（\`记忆\\功能详解\\大类\\叶子.md\` 这样的路径）』；**只有行，没有正文**；`
      + '不设体积上限（项目越大行越多是正常的）；判断标准：**以后搜什么词能命中这一行？** 搜不到就把该用的词补进这一行。',    '4. **变更史别堆在速查顶部**：允许留 1~2 段“置顶：日期-摘要”，再多就整段搬进 '
      + '`记忆\\功能详解\\00-项目演进与状态.md`，速查里只留一行“演进见该文件”。'
      + '（实测：10 段这类流水账占了速查 48% 的体积。）',
    // 2026-10-26/30（用户要求）：速查靠“关键词命中”，所以标题与关键词都要能搜到。
    // 2027-01-01（用户）：标题/关键词要收进**用户自己的称呼**——用户下一次张口说的多半是口语/简称，不是内部术语。
    '5. **每行开头必须是“能搜到的词”，还要带上用户的称呼**：写“归档根记住了什么”“留档为什么要轮转”，不要写“近期变更”“其他”“补充说明”——搜不到 = 等于没写；'
      + '用户平时怎么叫它（口语说法、简称、别名、他截图里的原词）一并写进标题与关键词，别只写代码里的正式名。',
    '6. **详解是真实的文件夹树**（2026-11-03 起，不是一堆平级文件）：'
      + '`记忆\\功能详解\\大类\\子类\\叶子.md` —— **大类是文件夹**（如 `02-闸门体系\\`），'
      + '**子类是子文件夹**（仅当该子类有 2 个以上文件时才建），**叶子是 .md**（正文在这里）；'
      + '每个大类文件夹里有一份 `_目录.md` 当分类层（只放子条目关键词＋一句话＋指针，**不放正文**）。'
      + '根目录只留 `00-项目演进与状态.md`（总账）与 `README.md`（规范）。'
      + '某一层只有一个子条目时不要为它单开一层文件夹（直接放上一层）。',
    // 2026-11-03（用户实测反馈）：「层层递进」经常不被理解 ——
    // 本该是「添加的生物」大类的子类（守护兽、献舞者），被各开成了一个大类。
    // 用户原话：“总之这种规范能强化吗？——比如像刚才说的，固定框架”。
    // 根因：上面第 6 条只说了“应该分层”，**没说“新建之前先查已有大类能不能装下”**，
    // 而 AI 默认行为是「想到一个主题就开一个 NN 文件」，从不回头查。所以要给**固定框架**：
    // ① 先报已有大类清单；② 答一个固定问句；③ 装不下才新建，且新建要在速查里登记为子类。
    '7. **新建详解文件之前，先过「大类归属」这一关（固定框架，不许跳过）**：'
      + '**先列出 `记忆\\功能详解\\` 下已有的全部大类文件夹与叶子文件名**（`ls` 一下，别凭记忆），'
      + '然后把这次要记的内容回答一句话：**「它属于哪个已有大类的子类？」**'
      + '——（a）有现成大类能装下 → **放进那个大类文件夹**（条目多时再建子类文件夹），不新建大类；'
      + '（b）确实装不下（跟任何已有大类都不同性质）→ 才新建 NN，且必须能说出「为什么它不能是任何一个已有大类的子类」。'
      + '**判据：两个东西如果共享同一批关键词、同一批使用场景，它们就是同一大类下的子类，不是一个 NN 各占一个。**'
      + '（反例：本该是「添加的生物」下的「守护兽」「献舞者」，却各占一个大类 —— 这就是违反了本关。）',
    '8. **同一大类超过 3 个子条目时，该大类文件夹里必须有 `_目录.md` 当分类层**：'
      + '分类层只放「子条目关键词 → 一句话 → 指针」，正文全在 `NN.M`/叶子；'
      + '把正文写进分类层，等于又回到“一次读大量无用内容”，分层就白做了。',
    // ⚠️ 原第 9 条（收尾报备）已拆成独立的 `deliveryRuleLine()`：
    // 它曾经放在这段"记忆分节规范"里，于是 `memory=off` 会把整段过滤掉 ——
    // 用户明明把「收尾报备」设成 block，模型却连这句都看不到（2026-11-23 实测）。
    // 两个设置项必须各管各的文本。
    // 2026-11-03（用户第二次反馈）：光有分层不够 —— 详解里「B 会调用 C 的某个东西」
    // 经常**只写 C 的名字、不写 C 在哪**，害得下次还得重新找一遍 C。
    // 用户原话：「这不明确标出 C 的位置，搞得到头来还要重复找一遍 C；十分麻烦」。
    // 对治：引用必须写成能机械提取的形式，并有 `dsh_memory_map` 工具做双向反查。
    '9. **引用别处时必须能被机器提取**（否则等于没写位置）：写「B 调用 C 的某个东西」时，'
      + '**不要只写功能的中文名**（如“见成本闸门那一节”）——要写成 `17-成本闸门.md` '
      + '这种**带序号的文件名**，或「见 17-成本闸门」。'
      + '理由：`dsh_memory_map` 工具按文件名机械提取引用关系，只写中文名它提不出来，'
      + '下次还得重新全盘找。**不确定 C 在哪就先调 `dsh_memory_map` 查**，它会告诉你确切路径＋谁引用了它。',
    // 2027-01-01（用户）：写正文的轻重——后续容易漏的重点写，一眼能看出的简略写。
    // 原话：「更加凸显“后续容易漏的”，对“后续一眼就能看出来的”相对简略的写」。
    '10. **写正文抓重点：凸显“后续容易漏的”，一眼能看出的简略写**：'
      + '反直觉的坑、约定、为什么这样做、改这里会牵动谁（`牵连`、失败时会怎样）——写透；'
      + '读一眼代码／文件就能看到的（名字、行号、显而易见的流程）一句带过，别复述。',
  ].join('\n');
}

/** 一个记忆文件的两个规范位置（提示与自查共用，避免两处说法漂移）。 */
function memoryPlaces(root, memoryName) {
  const direct = joinPath(root, memoryName);
  return `${direct} 或 ${joinPath(joinPath(root, MEMORY_SUBDIR), memoryName)}`;
}

/** 当前会话的制作态提示（只在与本会话有关时出现）。 */
function productionNotice(config, session, runtime) {
  const root = runtime.archiveRootOf(session) ?? '(未声明)';
  const lines = [`本会话状态：制作类任务（archiveRoot=${root}）。记忆四件套放下面两处任一即可：`];
  for (const key of MEMORY_ORDER) lines.push(`  - ${memoryPlaces(root, config.memoryFiles[key])}`);
  lines.push('首次动手前先把缺的本子建起来；之后每完成一步顺手更新铁律本与错题本。');
  return lines.join('\n');
}

/**
 * 创建运行时状态机：会话标记、路径学习、闸门判定、监听器、自查快照。
 *
 * @param config - 归一化后的配置。
 * @returns 运行时对象。
 */
export function createRuntime(config, { inheritModes = false } = {}) {
  /** Agent（也是 scope key）→ 会话状态。 */
  const sessions = new Map();
  /** SessionId → 主会话 Agent：会话日志事件只带 session，用它把事件对回 agent 状态。 */
  const mainAgents = new Map();
  /** 插件上下文（语言闸门要记账）。 */
  let hostCtx;
  /** 本进程内已知存在的路径（观测到写入后记录）。 */
  const knownPaths = new Set();
  /** agent → 已巡检过的 assistant 消息 id。 */
  const inspected = new WeakMap();
  /** agent → 最近一次归档提示时间。 */
  const lastNoticeAt = new WeakMap();

  const isWriteTool = (toolName) => config.toolNames.write.includes(toolName);
  const isShellTool = (toolName) => config.toolNames.shell.includes(toolName);

  /**
   * 这条 shell 命令看起来**在写文件**吗（2026-10-27）。
   *
   * 为什么需要：`taskWrote` 原来只由 `write`/`edit` 置位，于是用 `cat >> file`、`sed -i`
   * 这类命令改文件时，交付前的记录检查**完全不会触发**（实测踩到）。
   *
   * 取向是**只认明显的写法**：宁可漏判（维持旧行为），也不要因为 `grep "foo>bar"` 这种
   * 引号里的内容误判成“改过文件”，把纯只读任务也拖进追问。
   */
  function shellWritesFiles(command) {
    if (typeof command !== 'string' || command.trim() === '') return false;
    // 去掉引号里的内容，减少误判（只做一次粗略剥离：单/双引号成对出现时）。
    const bare = command.replace(/'[^']*'|"[^"]*"/g, ' ');
    const patterns = [
      />>?\s*[^\s|&;]+/,            // > file、>> file（含 PowerShell 的 >）
      /\btee\b/,                     // tee file
      /\bsed\s+-i\b/,                // sed -i
      /\bset-content\b/i,            // PowerShell
      /\badd-content\b/i,
      /\bout-file\b/i,
      /\bnew-item\b[^|]*-itemtype\s+file/i,
      /\bdd\b[^|]*\bof=/,            // dd of=file
      /\bcopy-item\b/i, /\bmove-item\b/i, /\bmkdir\b|\bnew-item\b[^|]*-itemtype\s+directory/i,
      /\btouch\b/,
      /\bpython[0-9.]*\s+-c\b[^|]*\bopen\s*\(/i, // python -c 里 open(...)
    ];
    return patterns.some((pattern) => pattern.test(bare));
  }
  const isReadOnlyTool = (toolName) => config.toolNames.readOnly.includes(toolName);

  /**
   * `sessions` 的键。
   *
   * ⚠️ 2026-11-23 修：原来是**直接拿 Agent 对象当键**，而同一个会话在不同扩展点
   * 拿到的未必是同一个实例（`tools/pre-execute` 给的是 `exec.agent`，`session/event`
   * 根本没有 agent、只能靠 `mainAgents` 反查）。于是同一会话分裂成两份状态，症状是：
   *   · 「强制读速查」读了不认账（记账写在 A 份、闸门查 B 份）；
   *   · 轮记 sink 取不到会话（`skip=no-hostTurn`）；
   *   · 交付闸门看不到"这轮写过文件"。
   * `mainAgents` 一直用会话 id 当键，是对的；这里统一成同一套。
   *
   * 早期 `session.id` 还没生成时退回对象键，等有 id 后由 `stateOf` 迁移过去。
   */
  function sessionKeyOf(agent) {
    const id = canonicalSessionId(agent?.session?.id ?? agent?.id);
    return id !== '' ? id : agent;
  }

  /**
   * 按档位让"闸门工具"出现或消失（2026-11-23 用户要求：「工具要随档位变化出现或者消失，关闭就要消失」）。
   *
   * 做法：工具本身常驻注册（注册表按名字去重，反复注册会让它彻底不可见），
   * 用 `agent.ctx.tools.restrict({ deny })` 把这个会话看不见的工具名挡掉。
   * 只在**档位组合变了**的时候重设一次 —— `restrict` 每调一次就叠一层限制，
   * 每步都调会把层层 deny 堆起来（虽然结果一样，但清理不掉）。
   *
   * @param agent - 会话 Agent（`agent.ctx` 是它的作用域上下文）。
   * @param session - 该会话的运行时状态。
   */
  function syncGateToolVisibility(agent, session) {
    if (session === undefined) return;
    const tools = agent?.ctx?.tools;
    if (typeof tools?.restrict !== 'function') return;
    const deny = [];
    if (gateLevelOf(session, 'quickRef') === 'off') deny.push(QUICK_REF_TOOL_NAME);
    if (gateLevelOf(session, 'roundNote') === 'off') deny.push(ROUND_NOTE_TOOL_NAME);
    // 「删除 · 关」时这个工具也一起消失：档位说"不拦不管"，就别多给一个入口。
    if (gateLevelOf(session, 'delete') === 'off') deny.push(RECYCLE_TOOL_NAME);
    // 收尾报备 · 关 ⇒ 报备工具一起消失（用户 2026-12-04 口径："工具根据设置页的具体设置决定是否注册"）。
    if (gateLevelOf(session, 'delivery') === 'off') deny.push(DELIVERY_TOOL_NAME);
    // 2026-12-27：宿主原生子代理/团队工具整体停用（换我们的新子代理系统）。
    // 一直在 deny 里，不依赖某个档位是否被关，所有会话（含子代理）都一样。
    for (const legacy of LEGACY_DELEGATION_TOOLS) {
      if (!deny.includes(legacy)) deny.push(legacy);
    }
    const signature = deny.join(',');
    if (session.gateToolSignature === signature) return;
    try {
      session.gateToolDispose?.();
    } catch {
      // 旧限制已失效（如 agent 已销毁）不必吵
    }
    session.gateToolDispose = undefined;
    if (deny.length > 0) {
      try {
        session.gateToolDispose = tools.restrict({ deny });
        if (!LEGACY_DELEGATION_DENIED_LOGGED) {
          LEGACY_DELEGATION_DENIED_LOGGED = true;
          recordBoot('subagent-legacy', `deny=${LEGACY_DELEGATION_TOOLS.join(',')}`);
        }
      } catch (error) {
        recordBoot('gate-tool', `restrict FAILED: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    session.gateToolSignature = signature;
  }

  /** 取（必要时建立）一个会话的状态。传入非 Agent 值返回 undefined。 */
  function stateOf(agent) {
    if (!isPlainObject(agent)) return undefined;
    const key = sessionKeyOf(agent);
    let session = sessions.get(key);
    // 早期（还没有 `session.id`）可能以对象为键建过同一份状态，迁到 id 键上，
    // 否则闸门会盯着另一份状态判事。
    if (session === undefined && key !== agent) {
      session = sessions.get(agent);
      if (session !== undefined) sessions.delete(agent);
    }
    if (session === undefined) {
      const initialProduction = config.productionConstraints !== false && config.taskDetection === 'always';
      session = {
        agent,
        production: initialProduction,
        // 顺手把“这个会话按什么模式对待”登记到跨实例表里（页面按钮与命令要按会话判断）。
        // `taskDetection: always` 的卡片（＝生产各卡）一建会话就是生产；
        // `productionConstraints: false` 的实例（全局实例、内置「自动切换」）就是非生产。
        claimedRoot: undefined,
        gateDenials: 0,
        noticeSent: false,
        warnedScope: false,
        // 第 9 条（说中文）闸门状态：按 turn 计纠正次数，跨 turn 累计“屡教不改”次数。
        languageTurn: -1,
        languageCorrections: 0,
        languageStrikes: 0,
        languageHardStops: 0,
        // 落点闸门拒绝之后要**主动纠正**：下一步插一条 user 消息把它推回正轨，
        // 而不是只丢一个 Error 让它自己猜（2026-10-11 用户明确要求）。
        // 本会话用户在消息里明确指定的归档文件夹（2026-10-15 加）。
        // 存在它的理由：`archiveRoots` 是配置里的固定清单，而真实用法是"开一个新项目
        // 就在第一条消息里说一句归档夹在哪"。只认配置的话，每开一个新项目都要改插件配置 ——
        // 用户的原话是"应该是『要求 AI 使用指定的归档文件夹』而不是『使用固定的归档文件夹』"。
        declaredRoots: [],
        pendingCorrection: undefined,
        // 读取提示（B，2026-11-02）：本会话每个文件的读记录 {offset, limit, at} + 攒下的提示。
        // 写入即作废（内容变了，之前读到的不再准）；提示只提醒、不拦截。
        readHistory: undefined,
        pendingReadHint: undefined,
        // 情境注入（①，2026-11-02）：在坑出现**前**攒下的提醒，由下一步 pre-step 注入。
        // 与 pendingEditHint（撞墙后的补救）区分：这条是事前规避。
        preflightHint: undefined,
        // ③ 记忆结构化写入（2026-11-02）：本任务实际改过的文件 → { 次数 }。
        // 收尾时拼成清单（`touchedFilesDigest`），让模型审核而不是从零回忆。
        touchedFiles: undefined,
        // “动手前先读速查记忆”闸门的状态。
        quickRefRead: false,
        // 「强制读速查」本任务已经拦了几次（逃生阀计数，见 QUICKREF_MAX_BLOCKS）。
        quickRefBlocks: 0,
        // 「读速查」的**累计行数**（2026-11-02 修“名存实亡”）：只读 1~5 行不算读过。
        quickRefReadLines: 0,
        // 只读了几行时提醒过一次没有（每会话一次，避免噪声）。
        quickRefShallowHint: false,
        quickRefWritten: false,
        quickRefReminded: false,
        quickRefGateChecked: false,
        // 当前任务的记号（最后一条用户消息）：换了任务就重新要求读一遍速查（2026-10-25）。
        quickRefTaskKey: undefined,
        // 注意：单任务输出预算的账本**不在 session 上**，在模块级 `OUTPUT_BUDGET`（跨实例共用）。
        // 制作意图判定的理由（自查工具与日志用；2026-10-12 起分档判定）。
        intentReason: undefined,
        intentLabel: undefined,
        // 自动工具通道（标准 vs PTC）：undefined = 还没判；'ptc' / 'native' 已判。
        autoChannel: undefined,
        autoChannelReason: undefined,
        autoChannelLabel: undefined,
        autoChannelDenials: 0,
        // 开始动手（非只读工具被调用过）后冻结判定，避免中途换通道打断正在进行的活儿。
        autoChannelFrozen: false,
      };
      if (!sessions.has(key)) sessions.set(key, session);

      /*
       * 新会话继承上一个会话的档位（2026-11-23 用户拍板：保持按会话，但新会话继承当前）。
       *
       * 起因：退出重进 DSH 每次都给新会话 id，它没有自己的条目 ⇒ 读 defaults；
       * defaults 一旦被 promote 写成 off，用户就看到"退出重进又关了"。
       * 只继承档位，不继承任何运行时状态（速查已读/轮记/动过文件都重新来）。
       */
      // 2026-11-24：子会话不继承主会话档位，否则子代理会被主会话的轮记 block 误拦。
      if (inheritModes && !isSubagent(agent)) {
        try {
          const sid = sessionIdOf(session);
          const store = storeCached(MODES_DIR);
          if (inheritFromLastSession(store, sid)) {
            writeStore(MODES_DIR, store);
            recordBoot('modes-inherit', `session=${sid} from=${String(store.lastActive ?? '')}`);
          }
        } catch {
          /* 继承失败就用 defaults，绝不能挡住会话创建 */
        }
      }

      // 登记到跨实例表：页面按钮、`/quickref`、强制闸门都按**会话**判断，不看实例档位。
      // 只有“卡片型”实例（`taskDetection: always`）才有权威口径：
      //   · `productionConstraints !== false` → 生产卡片 → 明确生产；
      //   · `productionConstraints === false` → 内置「自动切换」→ 明确非生产。
      // 全局实例（`taskDetection: auto`）先不登记，等它识别到制作意图再按“启发式”补登。
      if (config.taskDetection === 'always') markProductionSession(sessionIdOf(session), initialProduction, 'explicit');
    }
    return session;
  }

  /**
   * 本会话的有效归档根列表（顺序即优先级）：
   *   ① 本会话消息里明确指定的归档文件夹（用户当下说的最贴近意图）；
   *   ①.5 **配置里绑定的**归档根（`archiveRootBySession` / `archiveRootByWorkspace`）——
   *        会话声明只活在内存里，重启就没了；这一档是它的持久化版本（2026-10-23）；
   *   ② 配置里的 archiveRoots（可多个，跨项目通用）；
   *   ③ 都没有 → 退回“本会话工作目录”，这样开箱即用、不阻塞，
   *      同时仍然把产出限制在项目工作目录内（原始素材不乱丢到别处）。
   */
  function rootsOf(session) {
    const roots = [];
    const push = (root) => {
      if (typeof root !== 'string' || root.trim() === '') return;
      const normalized = normalizePath(root);
      if (normalized === '') return;
      if (roots.some((existing) => normalizePath(existing) === normalized)) return;
      roots.push(root);
    };
    for (const root of session?.declaredRoots ?? []) push(root);
    const bound = boundArchiveRoot(config, {
      sessionId: sessionIdOf(session),
      cwd: sessionCwdOf(session),
    });
    if (bound !== undefined) push(bound.root);
    // ③ 记住表：以前在这个工作目录（或这个会话里）声明过的根，重启后靠它认回来
    const remembered = storedRoot(loadRootStore(), {
      sessionId: sessionIdOf(session),
      cwd: sessionCwdOf(session),
    });
    if (remembered !== undefined) push(remembered.root);
    for (const root of config.archiveRoots) push(root);
    if (roots.length > 0) return roots;
    const cwd = sessionCwdOf(session);
    if (typeof cwd === 'string' && cwd.trim() !== '') return [cwd];
    return [];
  }

  /** 会话当前的归档根（用于提示与自查）。 */
  function archiveRootOf(session) {
    // claimedRoot 是"上一次写入落在哪个根"的快照 —— 它可能已经失效：
    // 用户中途改口声明了新归档根、或者换了工作目录之后，旧值还留着。
    // 不校验就直接用，会出现"提示段/记忆巡检/速查定位全都指着旧根"。
    const claimed = session?.claimedRoot;
    if (typeof claimed === 'string' && claimed.trim() !== '') {
      const want = normalizePath(claimed);
      const stillValid = rootsOf(session).some((root) => normalizePath(root) === want);
      if (stillValid) return claimed;
      session.claimedRoot = undefined;
    }
    return rootsOf(session)[0];
  }

  /** 认领归档根：目标落在某个归档根下即算本会话已归档。 */
  function claim(target, session) {
    if (typeof target !== 'string' || target.trim() === '') return false;
    const matched = matchArchiveRoot(target, rootsOf(session));
    if (matched === undefined) return false;
    if (session !== undefined) session.claimedRoot = matched;
    return true;
  }

  /**
   * 改写记忆本子前**自动**留一份完整档，并把超出保留数的旧档搬进 `留档\`（2026-10-25 用户口径）。
   *
   * 为什么改成插件自己做：原来是“拦下来，让模型自己复制”。实测这条闸门一个会话拦了 12 次，
   * 每次都是一步白跑；而且模型有时会忘、有时复制成别的名字。用户这次的要求是
   * “每次改记忆前复制一遍，每个记忆最多存在两个备份档——有一个容错”，交给插件才算“每次”。
   *
   * 保留数用 `config.memoryBackupKeep`（默认 2）：超出的**搬走不删** ——
   * 第 7 条要求删除只进回收站，而插件拿不到回收站 API，所以用“移动到 留档\”代替清理。
   *
   * @returns `{ backup }` 成功；`{ error }` 失败（调用方退回“拦截＋给命令”）。
   */
  function autoBackupMemory(target, memoryName) {
    // 磁盘上没有这个文件 = 没内容可留档（例如刚被删掉、或只是被登记过路径）。
    // 这时候再去 copy 只会得到 ENOENT，然后把改写白白拦下来 —— 直接跳过。
    if (!existsSync(target)) return { skipped: true };
    // 跨实例去重：同一个 `edit` 会被 7 个实例各判一次，只让第一个真复制（见 MEMORY_BACKUP_SEEN）。
    let dedupeKey;
    try {
      // 键用**内容哈希**，不用 size+mtime（2026-10-27 修的 bug）：
      // 两次写入长度相同、又落在同一毫秒时，`size|mtimeMs` 会一模一样 →
      // 第二次改写被误判成“这一版已经留过档”，于是**少留一份**（实测：本该 2 份只剩 1 份）。
      // 内容一变哈希就变，键自然不同；7 个实例同一步读到同一内容 → 键相同，仍然只复制一次。
      const hash = createHash('sha1').update(readFileSync(target)).digest('hex').slice(0, 16);
      dedupeKey = `${normalizePath(target)}|${hash}`;
      if (MEMORY_BACKUP_SEEN.has(dedupeKey)) return { skipped: true };
      if (MEMORY_BACKUP_SEEN.size > 512) MEMORY_BACKUP_SEEN.clear();
    } catch {
      dedupeKey = undefined;
    }
    const marker = config.memoryBackupMarker === '' ? '未压缩完整档' : config.memoryBackupMarker;
    const directory = dirOf(target);
    const stem = stemOf(memoryName);
    // `stamp()` 只到秒，所以**一个进程里**同一秒连改两次会撞名。这里先把时间戳定下来，
    // 再在撞名时加序号 —— 绝不能覆盖上一份（那就成了“只剩一个档”，违背“留一个容错”）。
    const ts = stamp();
    let backup = joinPath(directory, `${stem}-${marker}-${ts}.md`);
    try {
      let index = 2;
      while (index < 100 && existsSync(backup)) {
        backup = joinPath(directory, `${stem}-${marker}-${ts}-${index}.md`);
        index += 1;
      }
      const result = rotateMemoryBackups(directory, stem, marker, backup, target);
      // 只有**真复制成功**才记去重键（失败要留给下一次重试）
      if (result.error === undefined && dedupeKey !== undefined) MEMORY_BACKUP_SEEN.add(dedupeKey);
      return result;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 复制一份新档，然后只留最新 `memoryBackupKeep` 份，其余搬进 `留档\`。 */
  function rotateMemoryBackups(directory, stem, marker, backup, target) {
    try {
      copyFileSync(target, backup);
      knownPaths.add(normalizePath(backup));
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    const keep = Number.isInteger(config.memoryBackupKeep) && config.memoryBackupKeep > 0 ? config.memoryBackupKeep : 2;
    try {
      const prefix = `${stem}-${marker}-`;
      // **按文件名里的“时间戳＋序号”排新旧**（2026-10-25 修两次才对）：
      // ① 不能按文件名直接比较：同一秒会生成 `…-165424.md` 与 `…-165424-2.md`，
      //    而 `-`(45) < `.`(46) ⇒ “第 2 份”反而排在“第 1 份”前面；
      // ② 也不能按 mtime：同一秒内的文件 mtime 可能完全相同（实测如此），排序结果不稳定，
      //    于是“该搬走 1 个”变成了“搬走 0 个”。
      // 所以显式解析：`<ts>` 或 `<ts>-<序号>`，ts 降序、同 ts 内序号降序。
      const rankOf = (name) => {
        const tail = name.slice(prefix.length).replace(/\.md$/, '');
        const matched = /^(\d{8}-\d{6})(?:-(\d+))?$/.exec(tail);
        if (matched === null) return { ts: tail, seq: 0 };
        return { ts: matched[1], seq: matched[2] === undefined ? 1 : Number(matched[2]) };
      };
      const sameBook = readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith('.md'))
        .map((entry) => entry.name)
        .sort((a, b) => {
          const left = rankOf(a);
          const right = rankOf(b);
          if (left.ts !== right.ts) return left.ts < right.ts ? 1 : -1;
          return right.seq - left.seq;
        });
      const overflow = sameBook.slice(keep);
      if (overflow.length > 0) {
        const archiveDir = joinPath(directory, '留档');
        mkdirSync(archiveDir, { recursive: true });
        for (const name of overflow) {
          const from = joinPath(directory, name);
          let to = joinPath(archiveDir, name);
          // 留档里已有同名档（以前搬过）就加序号，绝不覆盖既有留档
          if (existsSync(to)) {
            let index = 2;
            while (existsSync(joinPath(archiveDir, `${stem}-${name.replace(/\.md$/, '')}-${index}.md`)) && index < 99) index += 1;
            to = joinPath(archiveDir, `${stem}-${name.replace(/\.md$/, '')}-${index}.md`);
          }
          try {
            renameSync(from, to);
            knownPaths.delete(normalizePath(from));
          } catch {
            // 搬不动就留着（宁可多一份，也不能让“留档”把改写卡住）
          }
        }
      }
      return { backup };
    } catch {
      // 轮转失败不影响“已经存下了完整档”这个事实
      return { backup };
    }
  }

  /**
   * 懒补：把归档根下**实际存在**的记忆文件路径记进 `knownPaths`。
   *
   * `knownPaths` 只记录**本会话**观察到的写入，而四个本子通常是**之前的会话**建立的 ——
   * 不补这一刀，每个新会话都会误报"四件套缺三个"，甚至诱导模型去重建、覆盖已有内容。
   * 每个会话只跑一次；出错就当没补（宁可误报缺，也不要抛异常）。
   *
   * @param session - 会话状态。
   */
  function ensureMemoryHydrated(session) {
    if (session === undefined) return;
    const root = archiveRootOf(session);
    if (root === undefined) return;
    // ⚠️ 2026-10-23 修：原来只记一个布尔"这个会话补过了"。可是**归档根会在会话中途变** ——
    // 用户说一句"归档文件夹在 X"、或者绑定/记住表生效，根就从旧路径换成新路径。
    // 那时候第一次已经拿**旧根**补过、布尔置了 true，于是新根下的本子一个都不补，
    // 巡检就报"四件套还缺三个"（2026-10-23 实测：文件都在 记忆\ 下，却报缺）。
    // 改成记住"补的是哪个根"，根一换就重补一次（补是幂等的，多补无害）。
    const stamp = normalizePath(root);
    if (session.memoryHydratedRoot === stamp) return;
    session.memoryHydratedRoot = stamp;
    session.memoryHydrated = true;
    try {
      const added = hydrateMemoryPaths(knownPaths, root, config.memoryFiles, (candidate) => existsSync(candidate));
      if (added > 0) log('info', '记忆巡检：从归档根补齐了 %d 个已存在的本子（跨会话不再误报缺失）', added);
    } catch (error) {
      log('warn', '记忆巡检：补齐已知路径失败（已忽略）：%s', describeError(error));
    }
  }

  /**
   * 当前会话生效的档位（档位 + 强度 + 逐条，已换算成实际那一个）。
   *
   * 走内存缓存（`storeCached`），闸门每一步都会被调用，不能每次都读盘。
   * 任何异常都返回 undefined —— 调用方按"没设置"处理，退回原有配置行为。
   */
  function modesOf(exec) {
    return levelsOf(stateOf(exec?.agent));
  }

  /** 同一个换算，输入直接是 session（提示段与语言闸门手里是它，不是 exec）。 */
  function levelsOf(session) {
    try {
      // 同 buildPromptSection：这里的 session 是 state 对象，没有 .id，
      // 必须走 sessionIdOf 从 agent 上取（否则三个闸门全部读不到档位）
      const sid = sessionIdOf(session);
      return effectiveFor(storeCached(MODES_DIR), sid);
    } catch {
      return undefined;
    }
  }

  /**
   * 某条项目在某个会话里的实际档位；**读不到就返回 undefined**，
   * 让调用方保留原来的配置判断 —— 不能因为设置读失败把闸门关掉。
   */
  /** 这条是不是被关掉了（读不到档位时返回 false，不影响原行为）。 */
  function isOff(exec, id) {
    const eff = modesOf(exec);
    return eff !== undefined && levelFor(eff, id) === 'off';
  }

  function gateLevelOf(session, id) {
    const eff = levelsOf(session);
    if (eff === undefined) return undefined;
    const level = levelFor(eff, id);
    // 2026-12-03 用户口径：「项目定义」**随轮记开关**（两者共用一个开关）。
    // 轮记关掉时，项目定义也必须跟着关：否则"我已经把轮记关了"却仍被项目定义拦，
    // 是用户明确反对的那种"关了还在管"。
    if (id === 'projectDef' && levelFor(eff, 'roundNote') === 'off') return 'off';
    return level;
  }

  /**
   * 这条现在拦不拦。
   *
   * 档位读不出来（缓存没好、会话没认出来）就**退回原来的配置判定** ——
   * 让一次读取失败把闸门全关掉，比误拦严重得多。
   */
  function passes(exec, id) {
    // 总强度是「软」时**任何**闸门都不拦——这条必须在档位之前判，
    // 否则 `soft` 模式下只要档位写着 block 就照拦（2026-11-21 修，
    // 接线那轮把 `config.enforcement` 整个漏掉了）。
    if (config.enforcement !== 'hard') return false;
    const eff = modesOf(exec);
    // 档位读不出来就按"拦"处理：宁可回到旧行为，也不要因为读档失败把闸门全打开。
    if (eff === undefined) return true;
    return levelFor(eff, id) === 'block';
  }

  /**
   * 闸门：同步判定一次工具调用是否违反硬约束；返回字符串即拒绝。
   *
   * **永不抛**：guard 是同步契约，异常会被宿主物化成“该次工具调用失败”
   * （即工具根本没执行、用户白等一次）。这比会话被打死轻，但仍是插件 bug 的代价 ——
   * 所以统一兜住：出错就放行（约束失效），只记日志。
   */
  function guard(exec) {
    try {
      return guardInner(exec);
    } catch (error) {
      log('warn', '闸门判定异常，已放行本次调用（%s）', describeError(error));
      return undefined;
    }
  }

  /** 文件行数缓存：`path|size|mtime` → 行数。只为“字节也超标”的文件付一次代价。 */
  const lineCountCache = new Map();

  /**
   * 数一个文件的行数（读不到就 `undefined`，绝不抛）。
   *
   * **只读前 2MB**（2026-10-25 复查）：这是个闸门的判据，不该为了数行把几百 MB 的文件整个读进内存 ——
   * 那会让“省 token 的闸门”自己变成内存杀手。读到的前缀里行数已经超阈值，就取它当上界；
   * 前缀内行数还不够，就返回小值（＝放行）—— 宁可漏拦，也不能因为数行把自己拖垮。
   */
  function countLinesOfFile(path, info) {
    const key = `${path}|${info.size}|${info.mtimeMs}`;
    if (lineCountCache.has(key)) return lineCountCache.get(key);
    const CAP = 2 * 1024 * 1024;
    let lines;
    try {
      if (info.size <= CAP) {
        lines = readFileSync(path, 'utf8').split('\n').length;
      } else {
        // 大文件：只读前 CAP 字节（绝不为数行把整个文件读进内存）
        lines = countLinesInPrefix(path, CAP);
      }
    } catch {
      return undefined;
    }
    if (lines === undefined) return undefined;
    if (lineCountCache.size > 64) lineCountCache.clear();
    lineCountCache.set(key, lines);
    return lines;
  }

  /** 数前 `cap` 字节里的换行数（大文件用；不再整读）。 */
  function countLinesInPrefix(path, cap) {
    let fd;
    try {
      fd = openSync(path, 'r');
      const buffer = Buffer.alloc(cap);
      const read = readSync(fd, buffer, 0, cap, 0);
      let count = 1;
      for (let index = 0; index < read; index += 1) {
        if (buffer[index] === 10) count += 1;
      }
      return count;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* 关不掉也不影响判定 */ }
      }
    }
  }

  /**
   * A1a：拒绝“整读超大文件”（2026-10-25 用户点名）。
   *
   * 判据全部是**客观量**，不看意图：①工具是只读类；②参数里有 `file_path`/`path`；
   * ③**没带** `limit`/`offset`（带了就是我们要鼓励的窗口读，直接放行）；
   * ④文件**同时**超过字节阈值与行数阈值（两个都超才算，宁可漏拦不误伤）；⑤本会话是生产模式。
   *
   * 为什么值得拦：整读不是“多知道点东西”，是把无关段落一起塞进注意力、稀释真正要改的那几十行。
   * 实测一个会话把 148KB 的文件整读 69 次，`read` 一项占上下文 40%，而 `edit` 失败 34 次
   * 几乎都是“文件没读过／文件已变”。
   *
   * @returns 拒绝文案，或 `undefined`（放行）。
   */
  function readWindowGuard(exec, toolName) {
    // **只管 `read` 这一个工具**（2026-10-25 复查修的真 bug）：
    // 原来判 `toolNames.readOnly.includes(toolName)`，于是 `read_image` 也被算了进来 ——
    // 它同样带 `file_path` 且**没有** `limit/offset`，读一张大截图就会被拒，
    // 而拒绝语里的“先 grep -n 定位、再 offset/limit”对图片完全无意义。
    // 只读名单是给“落点闸门”用的口径，不等于“会整读文本”的工具集合。
    if (toolName !== config.readWindowTool) return undefined;
    const args = exec.arguments;
    if (!isPlainObject(args)) return undefined;
    const target = typeof args.file_path === 'string'
      ? args.file_path
      : (typeof args.path === 'string' ? args.path : undefined);
    if (target === undefined || target.trim() === '') return undefined;
    // 只有**真正的窗口读**才放行（2026-10-25 复查修的真 bug）：
    // 原来只要出现 `limit` 或 `offset` 就放行，于是 `limit: 99999` 或“只给 offset 不给 limit”
    // 都能整读 → 这条闸门形同虚设。现在要求：`limit` 是正数**且不超过行数阈值**。
    const limit = Number(args.limit ?? 0);
    const isRealWindow = limit > 0 && (config.readWindowMaxLines <= 0 || limit <= config.readWindowMaxLines);
    if (isRealWindow) return undefined;

    // **豁免“记忆体系”的文件**（2026-10-25 复查发现的真 bug）：
    // ① 四本记忆本子本身；② 第 4 条要求的「未压缩完整档」备份。
    // 理由：这几个文件的**整篇通读是流程要求的动作**（错题本该通读、完整档是闸门让我读的）。
    // 若不豁免，A1a 迟早会拦掉“记忆闸门刚刚要求我做的那个 read” —— 两条约束互相打架。
    const base = String(target).split(/[\\/]/).pop() ?? '';
    const baseLower = base.toLowerCase();
    if (config.memoryBackupMarker !== ''
      && baseLower.includes(config.memoryBackupMarker.toLowerCase())) return undefined;
    for (const key of MEMORY_ORDER) {
      const name = normalizePath(config.memoryFiles[key] ?? '');
      if (name !== '' && baseLower === name) return undefined;
    }

    const session = stateOf(exec.agent);
    if (session === undefined) return undefined;
    // 非生产模式不管（与非生产口径一致：不提醒、也不强制）
    if (productionFor(sessionIdOf(session)) === false || session.production === false) return undefined;

    let info;
    try {
      info = statSync(target);
    } catch {
      return undefined;
    }
    if (info.isFile() !== true) return undefined;
    if (config.readWindowMaxBytes > 0 && info.size <= config.readWindowMaxBytes) return undefined;
    const lines = countLinesOfFile(target, info);
    if (lines === undefined) return undefined;
    if (config.readWindowMaxLines > 0 && lines <= config.readWindowMaxLines) return undefined;

    const name = String(target).split(/[\\/]/).pop() ?? target;
    const sizeKb = Math.round(info.size / 1024);
    return [
      `【拦截】整读大文件：${name}（约 ${lines} 行／${sizeKb}KB）。请改成窗口读：`,
      '  ① 先 `quick_ref_read({keyword:"<关键词或 ^export function>", scope:"files"})` 定位行号；',
      '  ② 再 `read` 带上 `offset`＋`limit` 取那一处上下 ~30 行；确实要通读就按 300 行一页翻。',
      '  这不是为了省事，是因为整读会把无关段落塞进你的注意力，改错位置；只需要读到的那些行。',
    ].join('\n');
  }

  /** 闸门本体（可能抛，由 `guard` 兜住）。 */
  function guardInner(exec) {
    if (!isPlainObject(exec)) return undefined;
    const toolName = typeof exec.name === 'string' ? exec.name : '';
    if (toolName === '') return undefined;

    // ── 情境注入（①，2026-11-02）：在坑出现**之前**提醒，而不是撞墙后补救 ──
    //
    // 由来：本会话实测 54 次工具失败里，**38 次（70%）**是两类反复踩的坑：
    //   · `edit` 目标文件本会话没读过 → 30 次（宿主会报 `file has not been read`）
    //   · `old_string` 与磁盘不一致 → 8 次（文件被改过，读的是旧内容）
    // 原来只有「撞墙之后」的补救（`pendingEditHint`），每次失败 = 白跑一步。
    // 这里改成**事前**：判定要失败就提前说一句，让它先 read 再改。
    //
    // ⚠️ 关键设计：**只提醒，绝不拦截**（拦错会打断正当的长任务）。
    //    但 guard 只能返回“拒绝文本”，没法返回“提醒”。
    //    所以这里用 `session.preflightHint` 把提醒攒起来，由下一步的 pre-step 注入；
    //    guard 本身返回 undefined（放行）。
    //    同一会话同一文件只提醒一次，且**踩过一次就不再提醒**（避免变成噪声）。
    try {
      collectPreflightHint(exec, toolName);
    } catch {
      // 提醒失败绝不能影响工具调用本身
    }

    // ── A1a 大文件禁整读（2026-10-25 用户点名）──
    //
    // 必须放在“只读工具放行”**之前**：`read` 就在只读名单里，放行后就再也进不来了。
    // 只管 `readWindowTool`（默认 `read`）一个工具，且只在**生产会话**生效。
    if (config.readWindowGate !== 'off' && !isOff(exec, 'readWindow') && toolName === config.readWindowTool) {
      const blocked = readWindowGuard(exec, toolName);
      if (blocked !== undefined) return blocked;
    }

    if (isReadOnlyTool(toolName)) return undefined;

    // 第 7 条（删除只进回收站）无条件生效：不管是不是制作类任务。
    // 2026-11-02 修：原先条件是 `if (isShellTool(toolName))`，于是 run_code/PTC
    // **压根进不来** —— shellGuard 里为代码工具新加的分支成了死代码（活体验证抓到的）。
    // 现在 shell 与代码类工具都走这一关。
    if (isShellTool(toolName) || isCodeTool(toolName)) {
      const blocked = shellGuard(exec, toolName);
      if (blocked !== undefined) return blocked;
    }

    const session = stateOf(exec.agent);
    if (session === undefined) return undefined;

    // 走到这里说明是**非只读**工具（只读在上面已经 return）—— 模型开始动手了，
    // 那就冻结通道判定（用户 2026-10-12 要求：“已经开始使用工具就不识别了”）。
    if (config.autoChannelFreezeAfterTools !== false) session.autoChannelFrozen = true;

    // 工具通道三档（2026-12-11）：
    //   on   = 强制 PTC，等价于「硬拦」——即使 config.autoChannel 只是 notice，也要拦
    //          （档位「开」的意思就是"就这么办"，不是"尽量"）；
    //   off  = 固定原生，永不拦；
    //   auto = 看 config.autoChannel 是 enforce 还是 notice。
    // `switch_channel` 必须永远放行 —— 它是这条硬切换的**逃生门**，
    // 否则进了 PTC 之后模型连"切回去"都做不到。
    const channelLevel = gateLevelOf(session, 'autoChannel');
    const channelHard = channelLevel === 'on' || config.autoChannel === 'enforce';
    if (channelLevel !== 'off'
      && channelHard
      && session.autoChannel === 'ptc'
      && toolName !== config.autoChannelPtcTool && toolName !== CHANNEL_TOOL_NAME
      && !isReadOnlyTool(toolName)) {
      session.autoChannelDenials += 1;
      return autoChannelDenial(session);
    }

    // ── 「强制读速查」硬开关（2026-10-25 用户要求）──
    //
    // 与上面那条“提醒”不同：这是**用户手动打开**的开关（页面上切换），打开后**直接拦住动手**。
    // 起因：实测提醒已经插进上下文，模型照样开工 —— 提醒治不了“看了不回话”的情况。
    // 语义：“允许思考，不允许工作”：只读工具在上面已放行，纯思考类工具在此豁免，
    // 其余（写文件、执行命令、跑代码、开子代理）一律拒绝，并在拒绝语里给出该读哪个文件。
    //
    // **口径收口（2026-11-23 实测修复）**：这道闸门原先只认「开关文件」，不看
    // ① 本实例的 `quickRefGate` ② 会话逐条档位 `quickRef`。后果是同一个判据在三处给了三份答案：
    //   · `/health-check` 的 wouldBlock 写的是 `config.quickRefGate !== 'off' && level !== 'off'`；
    //   · 提醒侧（quickRefCorrection）也按这两条算；
    //   · 只有闸门自己不判 ⇒ 面板说“不会拦”，实际照拦（错题本 78 同型：界面显示与行为分家）。
    // 现在三处共用同一口径，用户点“关”就是真关。**保留**的只有“不因 productionConstraints 失效”。
    const forced = (() => {
      try {
        // 2026-11-23 用户定「统一设置」后的口径：闸门**只认本会话的逐条档位**。
        // 旧口径是三处各算一遍（实例 quickRefGate ／ 页面开关文件 ／ 生产会话），
        // 用户在设置页改成 off 也不生效，health-check 与闸门各给一份答案。
        // 现在：档位 = block 才拦；notice 只提醒；off 完全不管。
        if (gateLevelOf(session, 'quickRef') !== 'block') return false;
        // 「速查·强制」按钮默认停用（2026-11-23）。配置显式打开时才回到“文件开关也就算数”的老行为。
        if (config.quickRefForceButton === true) {
          return quickRefForced(quickRefForcePath(), sessionIdOf(session)) === true;
        }
        return true;
      } catch {
        // 内联取开关：`guardInner` 在 `installListeners` 之外，拿不到那边的辅助函数
        //（早先写成 `forcedForSession(session)` 直接被外层 catch 吞成 false —— 闸门静默失效）。
        return false;
      }
    })();
    if (forced && !FORCE_EXEMPT_TOOLS.includes(toolName)) {
      const target = quickRefTargetFor(session);
      // 找不到速查文件就别拦（拦了也没有可读的东西，只会把用户卡死）。
      if (target !== undefined && session.quickRefRead !== true) {
        // ── 逃生阀（2026-11-23 移植回 DSH 版）：拦住 N 次仍没读，就降级放行 ──
        //
        // 事故与依据见 QUICKREF_MAX_BLOCKS 的注释（错题本 73：子代理被锁死、整轮零产出）。
        // DSH 版的解锁路径是 `read`（只读工具，永远放行），比 OpenCode 版安全；但子代理的
        // 工具面可能被裁、速查路径也可能读不了 —— 那时这道闸门就是死锁，宁可在第 4 次放过。
        session.quickRefBlocks = (session.quickRefBlocks ?? 0) + 1;
        if (session.quickRefBlocks > QUICKREF_MAX_BLOCKS) {
          session.quickRefRead = true;
          session.pendingCorrection = [
            `【速查闸门 · 降级放行】本任务已被拦 ${QUICKREF_MAX_BLOCKS} 次仍未读到速查，现在放行以免锁死会话。`,
            '放行不等于不用定位：做完请补上“这次要改的地方，速查里有没有现成做法／记录过的坑”，',
            `并把新学到的一行写回速查：${target}`,
            '如果这个路径根本读不了（文件被移走／没有读权限），请直接告诉用户，不要硬猜。',
          ].join('\n');
          // `log()` 在 installListeners 作用域里，guardInner 拿不到 ⇒ 用模块级的 recordBoot 留痕。
          recordBoot('quickref-escape', `拦 ${QUICKREF_MAX_BLOCKS} 次仍未读，降级放行（防死锁） session=${sessionIdOf(session)}`);
          return undefined;
        }
        return [
          '【拦截】“强制读速查”已开启，而本任务你还没读速查记忆 —— 现在不能动手。'
            + '先看清这条约束的**双向含义**：',
          `  速查记忆（本项目索引）＝ ${target}`,
          '  它的用途是**快速定位已有答案**，所以它在你手里有两次用处，缺一次就等于没建：',
          '  ① **动手之前 · 用它定位**：凡是要动“已有的东西”（改旧代码／接着上次／复用旧做法／查历史决定），'
            + '先按本次任务内容在速查里定位到相关条目与 `文件:行号`／`功能详解` 序号，顺着指针读那一份详解；'
            + '**不要一上来全盘 grep／翻目录／凭印象重造**。索引里确实没有的，才从源码从头解析。',
          '  ② **动完手之后 · 把它同步**：这次得出的新做法、新踩的坑、新增的文件，写回速查（一行指针即可）；'
            + '否则下一次或换个任务，同样的东西又得从零解析一遍，速查永远不会变厚 —— 这也是它“形同虚设”的真正原因。',
          '  读法（**关键词命中 → 逐层下钻**）：① `grep -n "<你能想到的说法>" 速查文件`'
            + '（同义词／别名／报错原文／函数名都试），命中 1~3 行；② 顺指针进 `记忆\\功能详解\\大类\\`'
            + '（`_目录.md` 是分类层）→ 子类文件夹 → 叶子 `.md`（正文），每层只读命中那一小段；**别整篇通读**。',
          '  **这不是走个过场**：读完要能对自己交代“这次要改的地方，速查里有没有现成做法／记录过的坑”；'
            + '有就照它做，没有就先明说“速查里没有这条”，再解析——**不许跳过定位直接开工**。',
          '  做完①②就能继续，不必重头再来；只读工具（`quick_ref_read`／read／grep／glob 等）一直是放行的。'
            + '**优先用 `quick_ref_read`**：它读速查＋定位＋记账一次完成，闸门认它。',
          '  （这是你自己在本会话里打开的开关；不需要了就点页面上那个按钮，或发 /quickref off。）',
        ].join('\n');
      }
    }

    // 制作类约束总开关关闭（profile 根上的全局实例）：到这里为止，
    // 不再往下走（记忆第 4 条闸门、归档落点闸门都不参与）。
    if (config.productionConstraints === false) return undefined;

    // auto 模式：用户还没表达制作意图时，只强制删除约束与上面那条通道约束。
    if (session.production === false && config.taskDetection === 'auto') return undefined;
    session.production = true;
    // 一旦走到“真的要动手”，这个会话就是制作态了 —— 同步到跨实例登记表（启发式，
    // 权威卡片说“非生产”时不会翻案），这样页面按钮与 `/quickref` 也按生产模式对待它。
    markProductionSession(sessionIdOf(session), true, 'heuristic');

    if (!isWriteTool(toolName)) return undefined;

    const paths = collectArgumentPaths(exec.arguments, config.pathArgumentKeys);

    // 第 4 条：改写记忆文件前先留一份“未压缩完整档”。
    //
    // **2026-10-25 用户新口径（三条，已按此重做）**：
    //  ① “每次改记忆前复制一遍” → 由**插件自己**复制。不再靠模型记得、也不再把它拦下来
    //     （拦一次就是一步白跑：实测这条闸门一个会话拦了 12 次）。
    //  ② “每个记忆最多存在两个备份档，就这么改吧——有一个容错” → 每次改写生成一个新档，
    //     然后把超出的旧档**搬进同目录的 `留档\`**（搬走、不删：第 7 条要求删除只进回收站，
    //     插件没有回收站 API，所以用“搬走”代替“清理”）。
    //  ③ 只有插件自己**复制失败**（权限／磁盘）时，才退回“拦截＋给出可照抄的命令”。
    //
    // 判据是**文件在磁盘上存在**，不是“本进程里写过它”（2026-10-25 活的验证时修的真 bug）：
    // 原来用 `wasWrittenBefore()`，而它查的是**进程内**的 `knownPaths` —— 重启之后第一次改本子时
    // 那里面什么都没有，于是**一个备份都不留**，用户要的“每次改都留档”直接失效。
    const memoryHit = paths
      .map((path) => ({ path, name: looksLikeMemoryRewrite(path, config.memoryFiles) }))
      .find((entry) => entry.name !== undefined);
    if (memoryHit !== undefined) {
      const outcome = autoBackupMemory(memoryHit.path, memoryHit.name);
      if (outcome.error !== undefined) {
        const marker = config.memoryBackupMarker;
        const source = memoryHit.path;
        const backup = joinPath(dirOf(memoryHit.path), `${stemOf(memoryHit.name)}-${marker}-${stamp()}.md`);
        return [
          `【拦截】${memoryHit.name} 是记忆文件，而插件自动留档失败了（${outcome.error}）。`,
          '照下面三步手工做（用你会用的那个 shell 那一行）：',
          `① 复制完整档（bash/ops_bash）：cp "${source}" "${backup}"`,
          `   或（PowerShell/pwsh）：Copy-Item -LiteralPath "${source}" -Destination "${backup}"`,
          `② 顺手 read 一下那份备份（顺便确认内容完整）：read "${backup}"`,
          `③ 再改写本子；改写后的 ${memoryHit.name} 里留一行指向那份完整档的位置。`,
        ].join('\n');
      }
    }

    // 第 1 条：制作产出必须落在归档根之下。
    if (config.requireArchiveRoot !== true || !passes(exec, 'archive')) return undefined;
    if (paths.length === 0) return undefined;
    if (paths.some((path) => claim(path, session))) return undefined;
    // 例外：系统临时目录放行 —— 临时脚本／中间产物不算“产出”，
    // 而且拦掉它会让模型连探针都写不出来（2026-10-11 的教训）。
    if (paths.some((path) => isInTempDir(path))) {
      log('info', '落点：目标在系统临时目录，按“临时产物”放行（产出仍须进归档根）：%s', paths.join('，'));
      return undefined;
    }

    session.gateDenials += 1;
    // 不只是丢一个 Error：记下一条纠正语，让下一步**主动**把它推回正轨。
    session.pendingCorrection = archiveRootCorrection(session, paths);
    return archiveRootDenial(config, session, paths);
  }

  /** 目标是否落在系统临时目录下（`allowTempDir` 打开时才算合规落点）。 */
  function isInTempDir(target) {
    if (config.allowTempDir !== true) return false;
    const temp = tmpdir();
    if (typeof temp !== 'string' || temp.trim() === '') return false;
    return matchArchiveRoot(target, [temp]) !== undefined;
  }

  /**
   * 落点被拦之后要主动投给模型的那条纠正消息（下一步注入，不是丢个 Error 就完事）。
   *
   * @param session - 会话状态。
   * @param paths - 本次被拦下的目标路径。
   * @returns 纠正消息文本。
   */
  function archiveRootCorrection(session, paths) {
    const roots = rootsOf(session);
    const lines = [
      '【硬约束纠正】刚才有一次写入被落点闸门拦下了，现在按下面重做，不要重复试同一种写法：',
      `  被拦目标：${paths.join('，')}`,
    ];
    if (roots.length > 0) {
      lines.push(`  产出改写到：${roots.join('，')}（含子目录）`);
    } else {
      lines.push('  产出改写到本会话工作目录下（归档根尚未声明）。');
    }
    lines.push(
      `  只是临时脚本／中间产物的话，可以放系统临时目录：${tmpdir()}`,
      '  已经跑成功的步骤不用重跑；只把“写错地方”的那一处改掉继续。',
    );
    return lines.join('\n');
  }

  /**
   * “动手前先读速查记忆”闸门的判定与文案。
   *
   * 只用**本会话观测到的事实** + 任务换新时的一次归档根存在性探测：
   *   - 本会话亲手写过速查 → 不提醒（它当然知道内容）；
   *   - 本任务读过速查 → 不提醒；
   *   - 同一个任务只提醒一次；
   *   - 归档根下（两个规范位置任一）确实存在速查文件 → 提醒先读它。
   *
   * 2026-10-25 三次调整：
   *   ① 粒度从“一个会话一次”改成“**一个任务一次**”（用户：“每一天都应该要求一下”）；
   *   ② 曾按“接续旧内容”的关键词收窄过一版 —— **已撤销**：用户指出
   *      “用户不是 AI，表述千奇百怪，这些词难以命中；速查是这个插件体系的底层逻辑”。
   *      结论：**只要是生产模式，每个任务都提醒**，不再用关键词猜意图（判据天生会漏）。
   *   ③ 提醒文案改版：不再假设任务一定涉及旧内容，而是先给通用理由，
   *      再把“涉及以前做过的东西时，速查就是第一入口”作为**加重点**说清楚。
   *
   * 闸门本身是同步的、不能做 I/O；这里在 `agent/pre-step`（异步瀑布）里做，
   * 且结果按会话缓存 —— 只在**换任务**时重探一次，所以一个任务最多两次 stat。
   *
   * @param session - 会话状态。
   * @param task - 本步任务 `{ key, text }`（key 为空表示本步没有新的用户消息）。
   * @returns 要注入的提醒文本；不需要提醒时返回 undefined。
   */
  /**
   * 强制模式下“该读哪个速查文件”：返回**磁盘上真存在**的那一个；都没有则 undefined。
   *
   * 两个用途：① 拒绝语里给出准确路径（别让模型自己去猜目录）；
   * ② 没有速查文件时**不拦**——拦了也没有可读的东西，只会把用户卡死。
   *
   * @param session - 会话状态（探测结果会缓存在 `quickRefPaths` / `quickRefFound` 上）。
   */
  function quickRefTargetFor(session) {
    const root = archiveRootOf(session);
    if (typeof root !== 'string' || root.trim() === '') return undefined;
    const candidates = Array.isArray(session.quickRefPaths) && session.quickRefPaths.length > 0
      ? session.quickRefPaths
      : memoryCandidates(root, config.memoryFiles.quick);
    session.quickRefPaths = candidates;
    const found = candidates.find((candidate) => {
      try {
        return existsSync(candidate);
      } catch {
        return false;
      }
    });
    session.quickRefFound = found !== undefined;
    return found;
  }

  function quickRefCorrection(session, task) {
    // 2026-11-23「统一设置」：只认本会话档位。档位 off ⇒ 不提醒；notice / block ⇒ 提醒。
    // （旧口径还叠了 `config.quickRefGate` 与"生产会话"，于是设置页改了不生效、还和闸门打架。）
    if (gateLevelOf(session, 'quickRef') === 'off') return undefined;
    const taskKey = typeof task?.key === 'string' ? task.key : '';
    if (taskKey !== '' && taskKey !== session.quickRefTaskKey) {
      session.quickRefTaskKey = taskKey;
      session.quickRefRead = false;
      session.quickRefReminded = false;
      // 逃生阀计数按任务清零：新任务重新给满 3 次机会（否则上一个任务用掉的额度会顺延）。
      session.quickRefBlocks = 0;
      // ⚠️ `quickRefWritten` **不重置**：本会话亲手写过速查的模型本来就掌握它的内容，
      // 换个任务还逼它“先读自己刚写的文件”只会显得插件不懂事（2026-10-25 复查时改）。
      // 归档根可能随任务变（用户在新消息里改了口径），存在性探测也重来一次。
      // 代价只是每次换任务多两次 existsSync，可以忽略；换来的是“换了项目目录也认新速查”。
      session.quickRefGateChecked = false;
      // 压缩后的“再读一次”标记也按任务清掉（新任务的上下文是完整的）。
      session.quickRefAfterCompact = false;
      // “本任务动过文件”也按任务清（交付前记录检查只问真改过东西的任务）。
      session.taskWrote = false;
      // “edit 没先读”的补救提示也按任务清掉（2026-10-26 找瑕疵）：
      // 否则上个任务攒下但没来得及注入的那条，会被推到这个新任务的头上 —— 指向的还是旧文件。
      session.pendingEditHint = undefined;
      // 情境注入（①）的提醒同样按任务清：它指向的是**上一个任务的文件**，换了任务就无意义。
      session.preflightHint = undefined;
      // ③ 的“本轮改过哪些文件”同样按任务清空（换任务后清单要从头记）。
      if (session.touchedFiles instanceof Map) session.touchedFiles.clear();
    }

    if (session.quickRefReminded || session.quickRefRead || session.quickRefWritten) return undefined;

    // 跨实例去重（2026-10-25 审计发现）：同一个会话会被**多个实例**各提醒一次
    //（全局实例 ＋ 所选卡片实例，真机上是 7 个实例里至少 2 个都在跑这段）。
    // 各自的状态旗标互不可见，于是同一步会插**两条**几乎一样的提醒 —— 难看又费 token。
    // 用模块级表按「会话 + 任务」记一次：谁先提醒，谁就算提醒过了。
    const dedupeKey = taskKey === '' ? '' : `${sessionIdOf(session)}|${taskKey}`;
    if (dedupeKey !== '' && REMINDED_TASK_KEYS.has(dedupeKey)) return undefined;
    const root = archiveRootOf(session);
    if (typeof root !== 'string' || root.trim() === '') return undefined;

    if (session.quickRefGateChecked !== true) {
      session.quickRefGateChecked = true;
      const candidates = memoryCandidates(root, config.memoryFiles.quick);
      // 只记**磁盘上真存在**的那一条/几条（2026-10-25 找瑕疵发现）：
      // 候选通常是「<根>\速查记忆.md」和「<根>\记忆\速查记忆.md」两个，而实际只存在一个。
      // 旧代码把候选**全拼**进提醒文案（“…A 或 …B”），模型照做就会先 read 那个不存在的路径、
      // 拿到 not found 再试第二个 —— **每个任务白跑一步**。这里只留存在的。
      const existing = candidates.filter((candidate) => {
        try {
          return existsSync(candidate);
        } catch {
          return false;
        }
      });
      session.quickRefFound = existing.length > 0;
      session.quickRefPaths = existing.length > 0 ? existing : candidates;
    }
    if (session.quickRefFound !== true) return undefined;

    session.quickRefReminded = true;
    // 记到跨实例表里：同一个任务别的实例别再插一条（见 REMINDED_TASK_KEYS 的说明）。
    rememberRemindedTask(dedupeKey);
    const where = Array.isArray(session.quickRefPaths) && session.quickRefPaths.length > 0
      ? session.quickRefPaths.join(' 或 ')
      : joinPath(root, config.memoryFiles.quick);
    if (config.quickRefGate === 'notice') {
      log('info', '速查记忆前置：本任务还没读过 %s（notice 档只记账）', where);
      return undefined;
    }
    const compacted = session.quickRefAfterCompact === true;
    // **首次给全文，之后只给一行**（2026-10-26 用户要求注入克制）。
    // 实测：这条长文案在一个会话里注入 28 次 × 471 字符 = 13192 字符（占全部注入的一半）。
    // 同一套“怎么读”说过一次就够了 —— 每步都重说不会让它更被遵守，只会让它更被忽略。
    if (!isFirstInjection(sessionIdOf(session), 'quickref-how-to-read')) {
      return [
        compacted
          ? '【硬约束提醒】上下文刚被压缩过：按速查重新定位一次再继续。'
          : '【硬约束提醒】本任务还没读速查：先按内容定位（当索引读，命中再读那段）。',
        `  速查记忆 ＝ ${where}`,
        '  （读法同本会话开头那条；改完记得把新结论同步回速查一行。）',
      ].join('\n');
    }
    return [
      compacted
        ? '【硬约束提醒】**刚才上下文被压缩过** —— 前面的记忆有可能已经不在你眼前了。重新定位一次速查再继续：'
        : '【硬约束提醒】本项目已有“速查记忆”（＝项目索引：做过什么、踩过什么坑、当时怎么解决的）。'
          + '本任务你还没读它。',
      `  速查记忆 ＝ ${where}`,
      '  它的用途是**快速定位已有答案**，所以在你手里有**两次**用处，缺一次它就等于没建：',
      '  ① **动手之前 · 用它定位**：凡是要动“已有的东西”（改旧文件、接着上次、复用旧做法、查历史决定），'
        + '先按本次任务内容在速查里定位到相关条目与 `文件:行号`／`功能详解` 序号，'
        + '再顺着指针读那一份详解；**不要一上来全盘 grep／翻目录／凭印象重造**。',
      '  ② **动完手之后 · 把它同步**：这次的新做法、新踩的坑、新增的文件，写回速查（一行指针即可），'
        + '否则下次或换个任务又得从零解析一遍 —— 速查不会变厚，作用就永远形同虚设。',
      '  读法（**关键词命中 → 逐层下钻，别整篇通读**）：**优先调 `quick_ref_read` 工具**'
        + '（`{ keyword: "<说法>", detail: "11-某某.md" }`）——它返回命中行＋指针、给 `detail` 就下钻读详解，'
        + '**并且闸门认它，读完立刻放行**；没有这个工具时才退回 `grep -n "<你能想到的说法>" 速查文件`'
        + '（同义词／别名／报错原文／函数名都试），命中 1~3 行；'
        + '再顺指针进 `记忆\\功能详解\\大类\\`（`_目录.md` 只放子条目关键词与指针）→ 子类文件夹 → 叶子 `.md`（正文），每层只读命中那一小段。',
      '  **这不是走个过场**：读完要能对自己交代“这次要改的地方，速查里有没有现成做法／记录过的坑”；'
        + '有就照它做，没有就先明说“速查里没有这条”，再解析 —— **不许跳过定位直接开工**。',
      '  成本对比：定位一眼远比重新解析源码、反复试错便宜；而把整篇读进来会一直占着上下文。',
      '  读完接着做原任务即可，**不必重头再来**。',
    ].join('\n');
  }

  /**
   * 情境注入（①，2026-11-02）：判定「这次 edit/write 很可能失败或白做」时，
   * 在**动手前**攒一条提醒（不拦截，guard 仍放行）。
   *
   * 两条已验证的高频坑（本会话 54 次失败里占 38 次）：
   *   A. 目标文件本会话没读过 → 宿主会报 `file has not been read`
   *   B. 目标文件读过，但之后被改过 → `old_string` 很可能与磁盘不一致
   *
   * 判据全部用**结构化信号**（铁律 88）：会话里记录的读/写历史，不猜文件内容。
   */
  function collectPreflightHint(exec, toolName) {
    const session = stateOf(exec?.agent);
    if (session === undefined || session.production === false) return;
    const args = exec?.arguments;
    if (!isPlainObject(args)) return;

    // 只对“改已有文件”的动作做预检（write 是整体覆盖，不存在 old_string 问题）
    const isEdit = /^edit/i.test(toolName) || (typeof args.old_string === 'string' && typeof args.file_path === 'string');
    if (!isEdit || typeof args.file_path !== 'string' || args.file_path === '') return;

    const key = normalizePath(args.file_path);
    const rec = session.readHistory?.[key];
    const name = String(args.file_path).split(/[\\/]/).pop() ?? args.file_path;

    // 已经有提醒在队列里就别再攒（一步一条，别堆）
    if (typeof session.preflightHint === 'string' && session.preflightHint !== '') return;

    if (rec === undefined) {
      // 坑 A：本会话没读过这个文件
      if (!isFirstInjection(sessionIdOf(session), `pre-read:${key}`)) return;
      session.preflightHint = [
        `【事前提醒】你正要改 \`${name}\`，但**本会话还没读过它** ——`,
        '  宿主会以 `file has not been read` 拒绝（白跑一步）。先 `read` 目标区域（用 `quick_ref_read(scope:"files")` 定位后取 ±30 行），再改。',
      ].join('\n');
      return;
    }
    // 坑 B：读过，但之后这个文件被写过（记录已被清空前的标记）
    if (rec.stale === true) {
      if (!isFirstInjection(sessionIdOf(session), `pre-stale:${key}`)) return;
      session.preflightHint = [
        `【事前提醒】\`${name}\` 在你会话里**被改过之后**，你手上的内容可能已经不是最新的 ——`,
        '  直接 `edit` 很可能报 `old_string` 不匹配。先重读目标那几行再改。',
      ].join('\n');
    }
  }

  /** shell 类工具：只拦“直接删除”的写法。 */
  function shellGuard(exec, toolName) {
    // **2026-11-02 补漏：run_code / PTC 通道也要查。**
    // 用户口径“删除闸门第一目标是拦全”。原先只查 shell 工具的 `command` 参数，
    // 但 run_code 里可以随便写 `require('fs').unlinkSync(...)` —— 那条路完全绕过闸门。
    // run_code 的代码在各家实现里可能落在 `code` / `source` / `script` / `program` 之一，
    // 全部取出来一起查（宁可误拦）。
    if (isCodeTool(toolName)) {
      const codeArgs = exec.arguments;
      const code = collectCodeText(codeArgs);
      if (code === undefined) return undefined;
      const codeHit = detectDestructiveDelete(code);
      if (codeHit === undefined) return undefined;
      if (!passes(exec, 'delete')) return undefined;
      return [
        RECYCLE_BLOCK,
        '⛔ 本次没有自动代移任何文件：代码类工具里的删除只会被拦下，不会执行或代移。',
        `命中写法：${codeHit}（出现在 ${toolName} 的代码里）`,
        '',
        '**程序里同样不能直接删文件**：闸门会扫代码文本，所以 `fs.unlinkSync` 之类一样会被拒。',
        '改成先移到回收站目录、或把要删的东西挪进一个带时间戳的 `_trash` 文件夹并保留，',
        '需要真删时由用户自己动手。',
      ].join('\n');
    }
    if (!isShellTool(toolName)) return undefined;
    const args = exec.arguments;
    const command = isPlainObject(args) && typeof args.command === 'string' ? args.command : undefined;
    if (command === undefined) return undefined;
    const hit = detectDestructiveDelete(command);
    if (hit === undefined) return undefined;
    if (!passes(exec, 'delete')) return undefined;
    // 2026-12-17 用户要求：删东西本来就是要进回收站 —— 拦下时直接替它移，少一次往返。
    const autoRecycled = autoRecycleFromBlockedCommand(exec, command, hit, toolName);
    if (autoRecycled !== undefined) return autoRecycled;
    return [
      RECYCLE_BLOCK,
      `命中写法：${hit}`,
      '',
      '注意：闸门是按命令文本匹配的，所以**整次调用**会被拒（长脚本也一样）。',
      '处理办法：只把那一句删改语句换成上面的回收站写法，**其余步骤不必重跑**；',
      '若本来就不必删（例如解压到带时间戳的新目录），直接把那一句去掉即可。',
    ].join('\n');
  }

  /**
   * 删除拦截「代移回收站」（2026-12-17 用户要求）。
   *
   * 被拦的简单删除命令，直接在这里把字面量目标移进回收站，再在拒绝文案里写明
   * 「已经替你移进回收站」—— 模型不用再写一次 `recycle_bin_delete`（省一整步）。
   * 原命令照旧**不执行**（拦的语义不变）。
   *
   * 安全边界全在 `extractDeletePaths` 里：只认高置信的简单删除语句；变量/通配符/管道/
   * 未知参数一律解析失败 → 这里返回 undefined → 上层走原文案。
   * 真正移动复用 `recycleOne`（它自己拒绝盘根与系统目录）。
   *
   * @returns 拒绝文案（可能已代移），或 undefined（不做代移，用原文案）。
   */
  function autoRecycleFromBlockedCommand(exec, command, hit, toolName) {
    let parsed;
    let first;
    let stateSid;
    try {
      const shell = String(toolName).toLowerCase() === 'bash' ? 'bash' : 'pwsh';
      let cwd = '';
      const direct = exec?.agent?.session?.header?.cwd;
      if (typeof direct === 'string') cwd = direct;
      if (cwd === '') {
        try {
          const state = stateOf(exec.agent);
          const value = state?.agent?.session?.header?.cwd;
          if (typeof value === 'string') cwd = value;
        } catch { /* 拿不到 cwd 就不代移相对路径 */ }
      }
      first = extractDeletePaths(command, { shell, cwd });
      if (first.ok === true && first.paths.length > 0) parsed = first;
      else if (shell === 'pwsh') parsed = resolvePowerShellLiterals(command, { cwd });
      else parsed = first;
    } catch {
      parsed = { ok: false, code: 'parser-error', reason: '代移路径解析异常，保守起见没有动任何文件' };
    }
    const logOutcome = (extra) => {
      try {
        const state = stateOf(exec.agent);
        stateSid = canonicalSessionId(state?.agent?.session?.id ?? exec?.agent?.session?.id ?? exec?.agent?.id ?? '');
        recordBoot('delete-autorecycle', `${extra} sid=${String(stateSid).slice(0, 8)}`);
      } catch { /* 日志写不进去不影响判定 */ }
    };
    if (parsed.ok !== true || parsed.paths.length === 0) {
      const code = String(parsed.code ?? 'not-resolved').replace(/[^\w-]/g, '').slice(0, 32) || 'not-resolved';
      logOutcome(`moved=0 skipped=0 failed=0 attempted=0 outcome=not-attempted code=${code}`);
      const why = String(parsed.reason ?? '目标不能静态确定').replace(/[`\r\n]/g, ' ').slice(0, 140);
      return [
        RECYCLE_BLOCK,
        `命中写法：${hit}`,
        '',
        `⛔ 本次没有自动代移任何文件：${why}。`,
        '原命令没有执行，目标没有被插件移动。确实要删就走上面的 `recycle_bin_delete`，或把目标写成明确的绝对路径。',
      ].join('\n');
    }

    const moved = [];
    const skipped = [];
    const failed = [];
    for (const one of parsed.paths) {
      const verdict = recycleOne(one);
      if (verdict === 'moved') moved.push(one);
      else if (verdict === 'skipped') skipped.push(one);
      else failed.push(`${one}（${verdict}）`);
    }
    const outcome = moved.length > 0 && failed.length === 0 ? 'moved' : moved.length > 0 ? 'partial' : failed.length > 0 ? 'failed' : 'not-found';
    logOutcome(`moved=${moved.length} skipped=${skipped.length} failed=${failed.length} attempted=${parsed.paths.length}`
      + ` other=${parsed.hasOther === true ? 1 : 0} outcome=${outcome} via=${parsed.resolvedBy === 'literal-variables' ? 'literal-variables' : 'direct-literal'}`);

    if (moved.length > 0) {
      const lines = [
        '【删除拦截 · 已自动代移】经验之谈第 7 条：删除必须进回收站；原命令未执行，但可安全确定的删除目标已经替你处理。',
        `命中写法：${hit}`,
        '',
        `✅ 已经替你移进回收站：${moved.length} 项（可从回收站还原）`,
      ];
      for (const item of moved.slice(0, 12)) lines.push(`   · ${item}`);
      if (moved.length > 12) lines.push(`   · …还有 ${moved.length - 12} 项`);
      if (skipped.length > 0) lines.push(`没找到、没移动：${skipped.length} 项（可能本来就不存在）`);
      if (failed.length > 0) {
        lines.push(`⚠ 还有 ${failed.length} 项没能代移，它们仍在原处：`);
        for (const item of failed.slice(0, 5)) lines.push(`   · ${item}`);
      }
      lines.push('');
      if (failed.length === 0) {
        lines.push('原命令**没有执行**。删除这部分已经办完 —— 不用再调 `recycle_bin_delete`，也不要重发那条删除语句。');
        if (parsed.hasOther === true) lines.push('命令里其余的步骤也没有执行；把删除那句去掉，只把其余步骤重新发一次即可。');
      } else {
        lines.push('已经移入的项目不用再处理；**没能代移的项**请改用 `recycle_bin_delete`（`paths` 一行一个绝对路径）处理。');
        if (parsed.hasOther === true) lines.push('命令里其余的步骤也没有执行。');
      }
      return lines.join('\n');
    }

    const lines = [RECYCLE_BLOCK, `命中写法：${hit}`, ''];
    if (skipped.length > 0 && failed.length === 0) {
      lines.push(`⛔ 本次没有移动任何文件：目标本来就不存在（${skipped.length} 项）。`);
      for (const item of skipped.slice(0, 12)) lines.push(`   · ${item}`);
      lines.push('原命令没有执行。若你只是清理旧文件，无需再调 `recycle_bin_delete`；把删除那句去掉，只重发其余步骤即可。');
    } else {
      lines.push(`⛔ 本次没有移动任何文件：${failed.length} 项没能代移，目标仍在原处或受保护。`);
      for (const item of failed.slice(0, 5)) lines.push(`   · ${item}`);
      lines.push('原命令没有执行。请直接用 `recycle_bin_delete` 处理这些路径（一行一个绝对路径）；确实是系统/磁盘根目录的不能删。');
    }
    return lines.join('\n');
  }

  /**
   * 代码类工具（run_code / PTC）：判据是**参数形状**，不是工具名白名单
   * （铁律 84：按工具名判断在预设实例里会失效）。
   */
  function isCodeTool(toolName) {
    if (typeof toolName !== 'string') return false;
    if (toolName === config.autoChannelPtcTool) return true;
    return /^(?:run_code|runCode|run_js|run_script|eval_code|ptc)$/i.test(toolName);
  }

  /** 从代码类工具的参数里取出所有可能的代码文本（字段名各家不同，全都看）。 */
  function collectCodeText(args) {
    if (!isPlainObject(args)) return undefined;
    const texts = [];
    for (const key of ['code', 'source', 'script', 'program', 'body', 'js', 'content']) {
      const value = args[key];
      if (typeof value === 'string' && value !== '') texts.push(value);
    }
    return texts.length === 0 ? undefined : texts.join('\n');
  }

  /** 产出落到归档根之外时的拒绝信息：一次把“该去哪儿”说清，避免模型空转。 */
  function archiveRootDenial(config, session, paths) {
    const roots = rootsOf(session);
    const declared = session?.declaredRoots ?? [];
    const lines = [
      '【拦截】制作类任务的文件写入必须落在归档根目录下'
        + '（经验之谈第 1 条：占用的原始资源与产出都要有专属归档文件夹，分类清晰）。',
      '',
      `本次目标路径：${paths.join('，')}`,
    ];
    if (roots.length > 0) {
      lines.push('', declared.length > 0
        ? '允许的归档根目录（本会话消息指定 ＋ 配置 archiveRoots）：'
        : config.archiveRoots.length > 0
          ? '允许的归档根目录（配置项 archiveRoots）：'
          : '允许的归档根目录（未配置 archiveRoots，故取本会话工作目录）：');
      for (const root of roots) {
        const fromMessage = declared.some((entry) => normalizePath(entry) === normalizePath(root));
        lines.push(`   - ${root}${fromMessage ? '（本次消息指定）' : ''}`);
      }
      lines.push('', '请把产出写进上面任一目录（含子目录）；若确实要写到别处，请先向用户说明理由并取得同意。');
      if (declared.length === 0) {
        lines.push(
          '',
          '若本次任务另有专用归档文件夹，请在消息里写明（例如「这个项目的归档文件夹在 D:\\…」）：',
          '插件会把它当作本次的归档根，**不必改插件配置**。',
        );
      }
    } else {
      lines.push(
        '',
        '既没有配置 archiveRoots，也拿不到本会话工作目录：请先与用户确认项目归档文件夹，'
          + '再由用户在插件配置里补上 `archiveRoots`。',
      );
    }
    if (config.allowTempDir === true) {
      lines.push('', `临时脚本／中间产物（不是产出）可以直接放系统临时目录：${tmpdir()}`);
    }
    if (session.gateDenials > 1) {
      lines.push('', `（本会话已被拦截 ${session.gateDenials} 次：目标路径仍不在归档根下，别再试同一处，先和用户确认归档位置。）`);
    }
    return lines.join('\n');
  }

  // ── 第 9 条（说中文）：观察 → 主动纠正 → 屡教不改则中断重来 ──

  /** 判定阈值（配置项 → core 的选项）。 */
  function languageThresholds() {
    return { minWords: config.languageMinWords, maxHanRatio: config.languageMaxHanRatio };
  }

  /** 子代理会话不纳入中文闸门（languageScope === 'main' 时）。 */
  function isSubagent(agent) {
    const header = agent?.session?.header;
    if (header === null || typeof header !== 'object') return false;
    if (header.origin === 'subagent') return true;
    return header.parentSession !== undefined && header.parentSession !== null;
  }

  /**
   * 是不是"需要把子代理也纳入"的配置（两项里任一显式设成 all）。
   * 只决定要不要为子代理**登记**会话状态，不决定具体某项功能注不注入。
   */
  function wantsSubagentScope() {
    // ⚠️ 用 `=== 'all'` 而不是 `!== 'main'`：`normalizeConfig()` 不保证带上新字段，
    // 缺省（undefined）必须落到「只管主会话」这一侧，否则守卫会静默失效。
    return config.injectScope === 'all' || config.languageScope === 'all';
  }

  /**
   * 全局纪律（记忆提醒、速查定位、收尾报备、轮记、输出预算、主动纠正…）是否注入这台 agent。
   *
   * 2026-11-24：子代理默认**不收**这些（`injectScope: 'main'`）。它只做上级派的那一件活。
   * 判断放在每一处注入点，而不是只放在登记处 —— 登记不到的子代理仍会走到 pre-step/turn-stopping。
   */
  function shouldInjectTo(agent) {
    // 同上：只有显式 `all` 才放行子代理，缺省一律按「只管主会话」处理。
    if (config.injectScope === 'all') return true;
    return !isSubagent(agent);
  }

  /**
   * 每条 assistant 消息落库后就地判定语言。
   *
   * 这是唯一能在“已经说出口、下一步还没开始”之间插手的位置：
   * `session/event` 本身只是观察，真正把纠正推进模型输入的是 `agent.steer` ——
   * 它插进去的是一条真正的 user 消息，模型下一步必须读到，不靠自觉。
   *
   * @param agent - 该会话的主 agent。
   * @param data - `assistant/message` 事件数据（含 message 与 stream）。
   */
  function handleAssistantLanguage(agent, data) {
    const session = stateOf(agent);
    if (session === undefined) return;
    const turn = typeof data?.turn === 'number' ? data.turn : session.languageTurn;
    if (turn !== session.languageTurn) {
      session.languageTurn = turn;
      session.languageCorrections = 0;
    }
    const findings = inspectScript(data?.message?.content, languageThresholds());
    if (findings.length === 0) {
      session.languageStrikes = 0;
      return;
    }

    // 2026-10-12 修复：把“思考跑英文”和“回复甩英文”彻底分开处理。
    //
    // 事故经过（真机证据）：中转站模型（grok 等）的思考区天然是英文 → 判为违规 →
    // 连中 2 次 → hardStopLanguage 调 agent.cancel() 掐掉整轮 → 同一条消息里
    // **还没派发**的工具调用被物化成 “tool call aborted before dispatch”，
    // 用户看到的是“工具莫名中断”。会话 session-b0301277 的
    // turn/end reason = 「连续 2 次检测到非中文思考，按第 9 条中断本轮」，
    // 紧邻就是 aborted before dispatch，即本行改动要消灭的那个断点。
    //
    // 因此：**只有思考跑英文时，只纠正、不计 strike、绝不 cancel**。
    // 思考区是模型内部的草稿，纠正它有意义，但代价不该是杀掉正在进行的活儿。
    const replyFindings = findings.filter((finding) => finding.kind !== 'reasoning');
    const thinkFindings = findings.filter((finding) => finding.kind === 'reasoning');

    // 只有“回复甩英文”才计入连续违规；纯思考英文不计 ——
    // 否则中转站模型（思考区天然英文）会每 turn 累加，很快撞上中断阈值。
    // 放在档位判断之前：notice 档也要记账（既有约定，自查快照要靠它）。
    if (replyFindings.length > 0) session.languageStrikes += 1;

    if (config.languageGate !== 'enforce') return;
    // 会话里把「强制说中文」调成 关/提示 就不再中断本轮。
    // 只拦 `!== 'block'` 会误伤 undefined（读不到档位）——所以判 'off' 与 'notice' 两种。
    const langLevel = gateLevelOf(session, 'language');
    if (langLevel === 'off' || langLevel === 'notice') return;

    if (replyFindings.length === 0) {
      if (session.languageCorrections < config.languageCorrectionsPerTurn) {
        session.languageCorrections += 1;
        steerLanguageCorrection(agent, thinkFindings, session);
      }
      return;
    }

    // 这条消息里还挂着没派发的工具调用：先只纠正，别 cancel ——
    // cancel 会把它们全部掐掉。等不挂工具调用时再按阈值中断。
    if (messageHasPendingToolCall(data?.message)) {
      if (session.languageCorrections < config.languageCorrectionsPerTurn) {
        session.languageCorrections += 1;
        steerLanguageCorrection(agent, replyFindings, session);
      }
      return;
    }

    // 屡教不改优先于“再劝一次”：连续违规达到阈值就中断本轮，否则永远只是重复劝说。
    if (config.languageHardStopAfter > 0 && session.languageStrikes >= config.languageHardStopAfter) {
      hardStopLanguage(agent, replyFindings, session);
      return;
    }
    if (session.languageCorrections < config.languageCorrectionsPerTurn) {
      session.languageCorrections += 1;
      steerLanguageCorrection(agent, replyFindings, session);
    }
  }

  /**
   * 这条 assistant 消息里是否还挂着没派发的工具调用。
   *
   * 有的话，任何 `agent.cancel` 都会把它们掐成 “aborted before dispatch”，
   * 所以中文闸门在这种情况下只纠正、不中断。
   *
   * @param message - `assistant/message` 事件里的消息对象。
   * @returns 是否挂着工具调用。
   */
  function messageHasPendingToolCall(message) {
    const content = message?.content;
    if (!Array.isArray(content)) return false;
    return content.some((block) => block?.type === 'tool-call' || block?.type === 'tool_call');
  }

  /** 把一条中文纠正消息插进当前 turn（steer 会让 turn 多跑一步，模型必须读它）。 */
  function steerLanguageCorrection(agent, findings, session) {
    try {
      const message = pluginMessage([languageCorrectionText(findings, session)], { summary: '中文硬约束纠正' });
      if (message === undefined) return;
      agent.steer(message);
      log('info', '第 9 条：已插入中文纠正消息（%s）', findings.map((finding) => finding.kind).join('+'));
    } catch (error) {
      log('warn', '第 9 条：插入纠正消息失败（%s）', describeError(error));
    }
  }

  /**
   * 屡教不改：中断本轮，并立刻投一条“用中文重新开工”的消息。
   *
   * 中断走 `Agent.cancel` 的 hook 通道（官方给插件留的取消理由）；
   * followup 排在本轮结束之后，于是它接上被打断的活儿继续做，而不是静默收场。
   */
  function hardStopLanguage(agent, findings, session) {
    const kinds = findings.map((finding) => (finding.kind === 'reasoning' ? '思考' : '回复')).join('、');
    try {
      agent.cancel({ kind: 'hook', reason: `dsh-context-steward：连续 ${session.languageStrikes} 次检测到非中文回复，按第 9 条中断本轮` });
      session.languageHardStops += 1;
      session.languageStrikes = 0;
      session.languageCorrections = 0;
      const resume = pluginMessage(
        [`（上一轮被硬约束插件中断：${kinds}被判为英文为主）请改用中文重新思考，然后继续刚才没做完的事；不必重头再来。`],
        { summary: '中文硬约束中断后继续' },
      );
      if (resume !== undefined) agent.followup(resume);
      log('warn', '第 9 条：已中断本轮并要求用中文重来（第 %d 次）', session.languageHardStops);
    } catch (error) {
      log('warn', '第 9 条：中断本轮失败（%s）', describeError(error));
    }
  }

  /** 纠正语文案：分清“思考跑英文”和“回复甩英文”，并把判定证据摆出来。 */
  function languageCorrectionText(findings, session) {
    const lines = ['【中文硬约束】第 9 条：思考与回复一律用中文。上一条输出被判定为以英文为主：'];
    for (const finding of findings) {
      const what = finding.kind === 'reasoning' ? '思考过程' : '给用户的回复';
      lines.push(`  - ${what}：汉字 ${finding.han} 个 / 英文词 ${finding.latin} 个`
        + `${finding.excerpt === '' ? '' : `，例如“${finding.excerpt}”`}`);
    }
    lines.push('现在起改用中文思考并作答；文件名、代码标识符、需要原样引用的英文原文可以保留。');
    if (findings.every((finding) => finding.kind === 'reasoning')) {
      lines.push('（本次只有思考区跑了英文：只提醒，不打断你手上的活；给用户的回复仍必须用中文。）');
    }
    if (session.languageHardStops > 0) lines.push(`（本会话已因此中断过 ${session.languageHardStops} 次。）`);
    return lines.join('\n');
  }

  /** 记账（拿不到 ctx 时静默 —— 约束不能因为日志失败而失效）。 */
  function log(level, message, ...args) {
    const logger = hostCtx?.logger?.('hard-constraints');
    if (logger === undefined) return;
    logger[level]?.(message, ...args);
  }

  /**
   * 把宿主回调包成**永不抛**：插件内部出错只记日志，绝不升级成会话级失败。
   *
   * 为什么必须有（2026-10-11 审计结论）：插件的全局 hook 挂在宿主关键路径上，
   * 三处契约对"插件抛异常"的承诺完全不同：
   *   - `session/event`：宿主「记录并隔离」observer 的异常，不影响已提交的 append；
   *   - `tools/*`（guard / post-execute / result）：异常会被物化成**该次工具调用**的错误结果；
   *   - `agent/pre-step`：**瀑布**，契约里没有任何“异常被隔离”的承诺 ——
   *     抛出去就是 turn 级失败，与 source 事故同级。
   *
   * 设计原则：**约束失效可以接受，会话被打死不可接受。**
   *
    * 关于瀑布型（带 `next`）的兜底（2026-12-13 改）：`next` 被包成"只放行一次"的守卫，
    * handler 与 onError 共用同一个守卫。所以兜底**不会**再第二次调用宿主的 next
    * （那会让宿主报 `next() called multiple times` 并把整条 pre-step 作废）；
    * 若 handler 已经走过 next，兜底直接拿回那次的结果。
   *
   * @param label - 出错时写进日志的标识。
   * @param handler - 原始回调。
   * @param onError - 出错时的返回值，或 `(…args) => 返回值`。
   * @returns 永不抛的包装函数。
   */
  function neverThrow(label, handler, onError) {
    // ⚠️ 必须用 `function` 而不是箭头函数（2026-11-23 修）：宿主的
    // `agent/turn-stopping` 是**作用域派发**（`this` = Scoped<Agent>，
    // payload 里**没有** agent）。箭头函数把 `this` 丢掉 ⇒ 监听器拿不到 agent。
    const wrapped = function (...args) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      const self = this;
      // ⚠️ 瀑布型监听器（`(payload, next)`）里，`next` 对同一条瀑布**只能真调用一次**。
      //
      //   实测（2026-12-13 真机 pid=9820）：`agent/pre-step（制作意图识别）` 报了
      //   56 次 `next() called multiple times`。根因就在这个 fallback ——
      //   handler 内部已经 `await next()` 成功、随后在**别的**逻辑上抛了错，
      //   fallback 又把原始 `next` 再调一遍 ⇒ 宿主判定重复调用并**整条 pre-step 作废**
      //   （表现为"闸门/纠正/意图识别时灵时不灵"，因为作废得很安静）。
      //   修法：把 next 换成只放行一次的守卫，handler 与 fallback 共用它。
      const lastArg = args[args.length - 1];
      let callArgs = args;
      let nextCalled = false;
      let nextResult;
      let downstreamError;
      if (typeof lastArg === 'function') {
        const once = (...nextArgs) => {
          if (nextCalled) return nextResult;
          nextCalled = true;
          nextResult = Promise.resolve().then(() => lastArg(...nextArgs));
          // 2026-12-30：记下**下游自己**抛的错。宿主/别的插件在瀑布里抛的错误
          // （真机：compaction-basic 切模型时的 `Cannot switch to …: context compaction failed`）
          // 必须原样交还宿主。旧版不分来源一律吞掉返回 undefined，宿主接着读
          // `decision.kind` 就变成 `Cannot read properties of undefined (reading 'kind')`，
          // 真实原因（maxTokens 占满 contextWindow）被完全埋掉。
          nextResult.catch((error) => { downstreamError = error; });
          return nextResult;
        };
        callArgs = [...args.slice(0, -1), once];
      }
      const fallback = () => {
        if (typeof onError === 'function') return onError(...callArgs);
        // 瀑布型且下游已给出决策 → 原样透传这个决策（返回 undefined 会让宿主读
        // decision.kind 炸掉，同上面的 2026-12-30 说明）。
        if (nextCalled) return nextResult;
        return onError;
      };
      const swallow = (error) => {
        // 下游的错不是我们的错：不记 hook-error，原样抛回去。
        if (downstreamError !== undefined && error === downstreamError) throw error;
        log('warn', '%s：回调异常已被插件兜住（%s）', label, describeError(error));
        // 同时落到 boot.log：插件 logger 的输出用户看不到，
        // 之前"闸门静默不生效"就是因为异常只进了 logger。
        reportHookError(label, error);
        return fallback();
      };
      try {
        const result = handler.apply(self, callArgs);
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
          return Promise.resolve(result).catch(swallow);
        }
        return result;
      } catch (error) {
        return swallow(error);
      }
    };
    // 给包装后的 handler 挂标签：测试可按 neverThrow 的 label 精确定位监听器，
    // 不再依赖「第几个」这种脆弱下标（今天 5 个 tools/result 就是被 at(-1) 拿错了）。
    Object.defineProperty(wrapped, '__hcLabel', { value: label, enumerable: false });
    return wrapped;
  }

  /** 挂载全部事件监听器（随插件卸载自动释放）。 */
  function installListeners(ctx) {
    hostCtx = ctx;
    // 必须在本函数作用域取：监听器回调也定义在这里。放 apply() 会被词法作用域挡住，
    // 回调里的 ReferenceError 又被吞掉，表现为“全测全绿、线上一行都没有”（2026-12-20 真机抓到）。
    const ledgerObserver = turnLedgerObserver(MODES_DIR);

    /**
     * 记住"最近活跃的会话"——设置页全是全局的，它不知道用户在哪个对话里。
     *
     * 为什么不用 `llm/stream`：那条要 `ctx.inject(['llm'])` 才拿得到，而本插件
     * 挂在 preset 里，那个上下文的 llm 未必就绪 ⇒ 实测根本没记上。
     * `agent/created` 与 `session/event` 本来就在这层跑，session.id 是现成的。
     * 只记变化，避免每条消息都写盘。
     */
    /**
     * 把「原件该存哪儿」算出来推给代理。
     *
     * 顺序跟闸门一致：**归档根优先**（用户声明过就听他的），没有就用会话工作目录，
     * 都拿不到就保持全局兜底。落在 `<根>/记忆/未折叠原件/`，跟项目一起归档。
     */
    const syncFoldDir = (session) => {
      try {
        const root = rootsOf(session)[0] ?? sessionCwdOf(session);
        if (typeof root === 'string' && root !== '') {
          setFoldStoreDir(join(root, '记忆'), '未折叠原件');
        }
      } catch {
        /* 算不出来就保持上一次的目录 */
      }
    };

    // 压缩时会冒出一个临时会话（id 形如 `session-compact`），
    // 它被记成 lastActive 之后，所有"按当前会话保存"的操作都会写错地方。
    const TRANSIENT_SESSION = /^session-(compact|summary|checkpoint)/i;

    /*
     * 速查开关按**会话**读写的两个入口。
     *
     * 开关文件原来是全局一份，任何对话一按就影响所有对话；现在文件里按会话存，
     * 所以每次读都必须带上"是哪个会话"，否则又退化成全局。
     */
    const forcedForSession = (session) => {
      try {
        return quickRefForced(quickRefForcePath(), sessionIdOf(session));
      } catch {
        return false;
      }
    };
    const rememberActive = (sid) => {
      // 归一化后再比：`session-xxx` 与 `xxx` 是同一个会话，
      // 不归一化会让 lastActive 在两种形态之间来回跳（实测每秒轮转 3 次）。
      const canon = canonicalSessionId(sid);
      if (canon === '' || canon === LAST_ACTIVE_SESSION) return;
      if (TRANSIENT_SESSION.test(canon)) return;
      if (PREWARM_ACTIVATION_SIDS.has(canon)) return;
      LAST_ACTIVE_SESSION = canon;
      try {
        /*
         * **必须走 `mutateCached`**：只用 `readStore` + `writeStore` 改的是文件，
         * 而 `/state` 读的是 `storeCached` 的缓存对象 —— 两边会长期不一致：
         * 文件里 lastActive 已经是新会话，接口却一直回旧值，
         * 于是设置页把"上一个会话"当成当前对话，改什么都写错地方
         *（2026-11-22 用户反复报"设置依旧是全局共享"，根因就是这条）。
         */
        mutateCached(MODES_DIR, (store) => {
          if (store.lastActive === sid) return;
          store.lastActive = sid;
        });
        recordBoot('active-session', sid.slice(0, 20));
      } catch {
        /* 记录失败不能影响对话 */
      }
    };

    /**
     * 登记主会话 agent —— **重启之后必须补上**。
     *
     * 2026-11-23 真机体检（用户第四次报"点轮记还是空的"）：
     * 插件在 15:59:43 重启时，本会话的 agent 早在 15:39 就创建完了，
     * `agent/created` **不会为已存在的会话再触发一次** ⇒ `mainAgents` 是空的
     * ⇒ 所有挂在 `session/event` 上的会话级功能（轮记收集、语言闸门、事后巡检、
     * 轮记采集状态）全部静默失效：不报错、不写日志，面板轮记永远是空的。
     *
     * 所以凡是能拿到 agent 的事件（created / pre-step）都走这一个入口补登记。
     */
    const ensureMainAgent = (agent) => {
      if (agent === undefined || agent === null) return;
      if (!wantsSubagentScope() && isSubagent(agent)) return;
      // session/event 按 session.id 查找；AgentId 不应被假定等于 SessionId。
      const sid = agent.session?.id ?? agent.id;
      const key = canonicalSessionId(sid);
      if (key === '') return;
      if (mainAgents.get(key) === agent) return;
      mainAgents.set(key, agent);
      // 注入闸门用：只登记**主会话**（子代理即便因 scope=all 被纳管，也不许收纪律注入）。
      if (!agentLooksLikeSubagent(agent)) noteMainSidForInject(sid);
      stateOf(agent);
    };

    // 第 9 条：登记主会话 agent（languageScope='main' 时子代理不纳入中文闸门）。
    ctx.on('agent/created', neverThrow('agent/created', ({ agent }) => {
      ensureMainAgent(agent);
      if (agent === undefined || agent === null) return;
      if (!wantsSubagentScope() && isSubagent(agent)) return;
      // ④.55 路②：预设里的压缩引擎是 isolated 的，只在这层（`agent.ctx`）取得到。
      // 见上面 ④.55 段的注释——根作用域 inject 拿不到它。
      // 子代理也包（它的会话同样会压缩），但取不到时静默，免得每个子代理刷一条。
      tryWrapCompaction(agent.ctx, `agent:${agent.session?.id ?? agent.id ?? '?'}`, undefined, isSubagent(agent), agent);
      const sid = agent.session?.id ?? agent.id;
      rememberActive(sid);
      syncFoldDir(stateOf(agent));
      // 2026-12-29：agent 一建好就装披露（pre-step 里还会幂等兜一次）。
      // 为什么提前：每步的 ToolStep.capture 跑在 pre-step **之前**，只靠 pre-step 装的话，
      // 每轮第 1 步抓到的工具清单是「未限制的全量」（真机 turn14：step1 tool-addition×17、
      // step2 才 tool-removal×17）——白送最贵的一次全量 schema，模型还刚看见过所有工具。
      // agent/created 在捕获之前，这里装上第 1 步就是收窄后的清单。
      if (config.toolDisclosure !== 'off') {
        try { ensureDisclosure(agent, config); } catch { /* 披露是优化，失败交给 pre-step 再兜 */ }
      }
    }));

    /**
     * 工具按需披露：确保本会话已经施加了白名单（幂等）。
     *
     * 为什么放在**每步**而不是只在 agent/created：
     *  · 会话中途可能切到 PTC 呈现，那时披露必须让位（见 applyPresentation），
     *    切回 native 之后要重新装回来 —— created 只发生一次，装不回来。
     *  · 插件重载后工具集合会变，白名单需要重新读名字才不失真（见 refreshNames）。
     * 幂等开销 = 一次 Map 查找；已经放弃过的会话不会再重试（实例留在表里）。
     */
    // 按需披露心跳（30 秒最多一行）：证明入口真的每步执行到，并带上判定结果。
    // 为什么非要它：静默路径有四条（无 agent／无 sid／ptc 让位／装失败），
    // 没有心跳时「没生效」和「根本没执行」在日志里长得一模一样。
    let disclosureBeatAt = 0;
    const DISCLOSURE_BEAT_MS = 30000;
    function beatDisclosure(state, sid) {
      const now = Date.now();
      if (now - disclosureBeatAt < DISCLOSURE_BEAT_MS) return;
      disclosureBeatAt = now;
      try {
        recordBoot('disclosure-beat', `${state}${sid ? ` sid=${String(sid).slice(0, 12)}` : ''}`);
      } catch { /* 心跳失败不许影响主流程 */ }
    }

    function ensureDisclosure(agent, conf) {
      if (agent === undefined || agent === null) { beatDisclosure('no-agent'); return; }
      const sid = canonicalSessionId(agent.session?.id ?? agent.id ?? '');
      if (sid.length === 0) { beatDisclosure('no-sid'); return; }
      try {
        // 已装过就不再重装（幂等）。这里**不写心跳**，否则健康态也会每 30 秒刷一行。
        const existing = disclosureFor(sid);
        if (existing !== undefined) {
          if (existing.stuck === true) return;
          if (existing.active === true) {
            // 2026-12-29：设置页的档位随时可能开/关 —— 闸门工具的常驻资格跟着重算一遍
            // （开着＝肯定用到⇒常驻；关了⇒收起）。集合没变时 setExtraCore 直接返回 false，不花钱。
            try { existing.setExtraCore(gateCoreFor(sid)); } catch { /* 优化失败不影响主流程 */ }
            return;
          }
          // 上一次 install 没成功（比如 agent 刚建、工具名还没就绪）：这一步再试一次，
          // 不能因为表里留了个 inactive 的条目就把披露永久判死。
          if (existing.install() === true) {
            beatDisclosure(`on(core=${existing.core.length},loaded=${existing.loaded.size})`, sid);
          }
          return;
        }
      } catch { /* 防御：查表失败就当没见过 */ }
      // PTC 呈现下只留 run_code，白名单不许命名 run_code ⇒ 两者不能叠加。
      if (presentations.get(agent)?.mode === 'ptc') { beatDisclosure('ptc-yield', sid); return; }
      const session = installDisclosureFor(agent, {
        sid,
        tools: agent?.ctx?.tools,
        scope: agent,
        core: Array.isArray(conf.toolDisclosureCore) ? conf.toolDisclosureCore : [],
        // 2026-12-29：闸门工具是否常驻看设置页开关（gateCoreNames）。
        extraCore: gateCoreFor(sid),
        log: (message) => log('info', `按需披露：${message}`),
      });
      beatDisclosure(
        session === undefined ? 'install-failed' : `on(core=${session.core.length},loaded=${session.loaded.size})`,
        sid,
      );
    }

    /**
     * 2026-12-29：把设置页的档位翻成「闸门工具常驻名单」（开着才要用、才留）。
     * 读不到档位时退回「全都常驻」——宁可多留几个，也不能因为一次读失败把闸门工具藏了。
     */
    function gateCoreFor(sid) {
      try {
        const eff = effectiveFor(storeCached(MODES_DIR), sid);
        if (eff !== undefined && eff.flags !== undefined) return gateCoreNames(eff.flags);
      } catch { /* 下面统一兜底 */ }
      return gateCoreNames({ quickRef: 'block', roundNote: 'block', delivery: 'block', delete: 'block', restartTool: 'on' });
    }
    // 按需披露（2026-12-14）：每步前确保白名单在位。
    // ⚠️ 这条监听**必须调 next()**，否则整条 pre-step 瀑布在这里断掉。
    if (config.toolDisclosure !== 'off') {
      ctx.on('agent/pre-step', neverThrow('agent/pre-step（按需披露）', async (payload, next) => {
        try {
          ensureDisclosure(payload?.agent, config);
        } catch (error) {
          // 披露是优化不是安全边界：出错就当没开，绝不阻断这一步。
          beatDisclosure(`throw:${error instanceof Error ? error.message : String(error)}`);
        }
        // 不许写 `return next()` 这种形状（2026-11-24 的复盘：那会让 next 被调两次）。
        const decision = await next();
        return decision;
      }));
    }

    // 「调用了一个不在清单里的工具」→ 换一句能照做的错误（2026-12-29）。
    // 宿主原话只有 `unknown tool "X"`（没有 load_tools 提示）：模型硬调被披露藏起的工具后
    // 读不出「去 load_tools 取回」，常见反应是原地打转或直接停工。
    // 位置说明：被 restrict 隐藏的工具不会走 reject（restrict 后 registered() 也是 undefined），
    // 所以照样进 tools/pre-execute；此时 exec.definition === undefined（本来 dispatcher 也会抛
    // UNKNOWN_TOOL，这次调用注定失败）。只改这种注定失败的调用：有 definition 的一律 next() 放行。
    if (config.toolDisclosure !== 'off') {
      ctx.on('tools/pre-execute', async (exec, next) => {
        try {
          const name = typeof exec?.name === 'string' ? exec.name : '';
          if (name.length > 0 && exec?.definition === undefined) {
            const agent = exec?.agent;
            const sid = canonicalSessionId(agent?.session?.id ?? agent?.id ?? '');
            const session = sid.length > 0 ? disclosureFor(sid) : undefined;
            const reason = unknownToolReason(session, name);
            if (reason !== undefined) {
              const inPool = Array.isArray(session?.pool) && session.pool.some((t) => t?.name === name);
              recordBoot('disclosure-unknown', `${inPool ? 'hidden' : 'unknown'} name=${name.slice(0, 60)}`);
              return { kind: 'deny', reason };
            }
          }
        } catch (error) {
          // 出错就照常放行：绝不让提示把正常调用挡掉。
          try { log('warn', '按需披露 unknown 提示出错（放行原调用）：%s', describeError(error)); } catch { /* 日志失败也不能挡 */ }
        }
        const decision = await next();
        return decision;
      });
    }

    ctx.on('agent/disposed', neverThrow('agent/disposed', ({ agent }) => {
      // 判忙相位清零：agent 都没了，就不存在"还有一轮没收尾"。
      // 不清零的话，一次异常销毁会让 `lastPreStepAt > lastTurnStopAt` 永久成立，
      // 于是此后每次登记重启都会白等满 stall 窗口（180 秒），谁都等不起。
      // 2026-12-14：改成**只删这个会话那一行**。全局清零在多会话下是错的——
      // 销毁 A 会话会把正在跑的 B 会话的相位一起抹掉，等于给 B 关窗开绿灯。
      //
      // ⚠️ 2026-12-14 第二次修（真机现场抓到的**判忙完全失效**）：不能无条件删！
      // DSH 的 `agent/disposed` 是**每一步**都会触发的（每步重建 agent 作用域，
      // 同一轮里会连续出现 `agent/created` → `agent/disposed`），它不代表"这一轮收尾"。
      // 上一版无条件 `delete` 的净效果是：`pre-step` 刚记下"在跑"，这一步结束时就被
      // 自己的 `disposed` 抹掉 ⇒ tick 每次都看到空表 ⇒ `turn=idle turns=0/0` ⇒
      // 任何重启都不再等空闲，会在对话中途关窗。真机证据：
      // `restart-hold why=delay active=1 turn=idle turns=0/0`（本回合正在跑却报空闲）。
      // 判据：**只有已经收尾的行才可以删**（`preStepAt <= turnStopAt`）；
      // 未收尾的行保留，交给 stallMs 兜底放行（最多 180 秒），代价远小于中途关窗。
      const goneRaw = agent?.session?.id ?? agent?.id;
      const goneSid = typeof goneRaw === 'string' && goneRaw !== '' ? goneRaw : '*';
      pruneTurnPhaseRow(goneSid);
      // 兜底单值同样只在"它确实已收尾"时才清——保留在跑的值，老路径才不会把在跑的一轮判成空闲。
      if (lastPreStepAt <= lastTurnStopAt) {
        lastPreStepAt = 0;
        lastTurnStopAt = 0;
      }
      // 2026-10-25 修：登记时用的键是 `session.id ?? agent.id`，删除时却只按 `agent.id`
      // ⇒ 两者不等时条目永远删不掉（mainAgents 只增不减），而且残留的已销毁 agent 会被
      // session/event 回调取到（语言闸门/事后巡检对死 agent 调 steer）。键必须同源。
      mainAgents.delete(canonicalSessionId(agent.session?.id ?? agent.id));
      sessions.delete(sessionKeyOf(agent));
      sessions.delete(agent);
      forgetProductionSession(agent.session?.id ?? agent.id);
      // 按需披露：agent 没了就解除该会话的白名单限制（键必须与建立时同源，否则泄漏）。
      dropDisclosureFor(canonicalSessionId(agent.session?.id ?? agent.id));
    }));

    // 第 9 条：每条 assistant 消息落库后就地判定语言，判为英文为主就主动插纠正消息。
    if (config.languageGate !== 'off') {
      ctx.on('session/event', neverThrow('session/event（语言闸门）', (session, event) => {
        if (event?.type !== 'assistant/message') return;
        const agent = mainAgents.get(canonicalSessionId(session?.id));
        if (agent === undefined) return;
        try {
          handleAssistantLanguage(agent, event.data);
        } catch (error) {
          log('warn', '第 9 条：语言判定出错（%s）', describeError(error));
        }
      }));
    }

    /*
     * 轮记的**实时收集**。
     *
     * 为什么不能靠 pre-step 的 messages：采样日志实证（2026-11-22）
     * `roles=developer,user,user,user,user` —— 模型请求里**根本没有 assistant 消息**，
     * 而轮记写在助手回复里。原来只在 pre-step 提取 ⇒ 永远提取不到 ⇒ 面板永远是空的
     * （用户连着报"看不到"三次，根因就在这）。
     *
     * 现在改成：每条助手消息落库时立刻收集，按宿主的 `turn` 归档。
     * `turn` 同时也是 `assistant-actions` 槽位所在那个 `[data-turn-tail]` 上的值，
     * 前端据此把轮记挂到对应那一轮下面。
     */
    const seenEventTypes = new Set();
    ctx.on('session/event', neverThrow('session/event（轮记收集）', (session, event) => {
      // 活动心跳：任何会话事件都说明"这一轮还活着"。重启 tick 靠它判忙，
      // 见 `lastActivityAt` 的说明（0.3.0 的 agent/status 已经不再 emit）。
      noteActivity()
      // 宿主轮号：`turn/start` 的 `data.turn`（实测 1..N 连续）。
      // 代理层自己数"第几条真用户消息"当轮号，数法一改就跟面板对不上
      //（2026-11-23：代理算到 36，宿主只有 32 ⇒ 面板上凭空多出 4 轮）。
      // 这里把权威轮号记下来，`noteSink` 写盘时按"最近一轮 = hostTurn-1"对齐。
      if (event?.type === 'turn/start') {
        const t = Number(event?.data?.turn);
        const sid = canonicalSessionId(session?.id);
        if (Number.isInteger(t) && t > 0 && sid !== '') HOST_TURN_BY_SID.set(sid, t);
      }
      if (event?.type !== 'assistant/message') {
        // 2026-11-23 定案诊断：这一行过去是**无声 return** —— 宿主到底发什么 type，
        // 日志里一个字都看不到，于是整条链看起来像"监听器没挂上"。
        // 每种 type 只记一次（多步请求会重复发同样的事件名），下次重启就能拿到真实事件名。
        const type = String(event?.type ?? '(空)');
        if (!seenEventTypes.has(type)) {
          seenEventTypes.add(type);
          // 2026-11-23 定案：宿主真实事件名里**没有** `assistant/message`。实测 11 种：
          //   agent/inbox/spliced、turn/start、step/start、step/end、system/message、
          //   user/message、request/header、tool/call、tool/result、job/registered、job/settled
          // `user/message` 的 data 带 `role` 字段 ⇒ assistant 正文极可能走同一条通道。
          // 这里把 role／正文长度／开头打出来，一次重启即可确认 assistant 落在哪个 type。
          const data = event?.data ?? {};
          const msg = data.message ?? null;
          const role = String(msg?.role ?? data.role ?? '(无)');
          const body = msg === null ? (data.content ?? '') : (typeof msg === 'string' ? msg : (msg?.content ?? ''));
          const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
          recordBoot('round-note', `event type=${type} role=${role} len=${text.length} head=${text.slice(0, 36).replace(/\s+/g, ' ')}`);
        }
        return;
      }
      const agent = mainAgents.get(canonicalSessionId(session?.id));
      // 早退一律留痕（2026-11-23 第四次"面板还是空"）：这条链上有 4 个 return，
      // 过去全都在无声早退，日志里只剩 pre-step 那条 `filled=0`，谁也不道卡在哪。
      // 现在每个出口带一个原因码，下一次面板空时看 boot.log 就能定案。
      if (agent === undefined) {
        recordBoot('round-note', `skip=no-agent sid=${canonicalSessionId(session?.id) || '(空)'}`);
        return;
      }
      const state = stateOf(agent);
      if (state === undefined) {
        recordBoot('round-note', 'skip=no-state');
        return;
      }
      const data = event.data;
      // 这里不能用 proxy-fold 的 textOfMessage（不在这个模块里）；
      // 宿主消息的 content 可能是字符串，也可能是 part 数组，两种都认。
      const message = data?.message;
      const readText = (m) => {
        if (typeof m?.content === 'string') return m.content;
        if (Array.isArray(m?.content)) {
          return m.content.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('');
        }
        return '';
      };
      let text = readText(message);
      // ⚠️ 2026-11-23（第四次修，真机坐实 `skip=no-text`）：宿主的 `event.data.message`
      // 形状与 `content` 字段约定不一致（dataKeys 里有 message，content 却读不出文本）。
      // 与其继续猜字段名，直接**整条序列化再反转义**去搜 `【轮记】` —— 形状未知也能救回来。
      if (text === '') {
        try {
          text = JSON.stringify(message ?? {})
            .replace(/\\n/g, '\n')
            .replace(/\\"/g, '"')
            .replace(/\\t/g, '\t');
        } catch {
          text = '';
        }
      }
      if (text === '') {
        // 兜底也失败时把 message 的形状打出来，下次不用再猜。
        let shape = '(不可序列化)';
        try { shape = JSON.stringify(message ?? {}).slice(0, 160); } catch { /* 保持占位 */ }
        recordBoot('round-note', `skip=no-text dataKeys=${Object.keys(data ?? {}).join('|') || '(无)'} msg=${shape}`);
        return;
      }
      const u = text.match(USER_RE);
      const d = text.match(DONE_RE);
      if (u === null && d === null) {
        // 只记录"看起来该是轮记却没匹配上"的，否则每条普通正文都会刷一行
        if (text.includes('轮记')) {
          recordBoot('round-note', `miss=regex head=${JSON.stringify(text.slice(0, 30))}`);
        }
        return;
      }
      // ⚠️ `data.turn` **经常是 undefined**（语言闸门那边也是拿 `session.languageTurn` 兜底的）。
      // 早先这里 `turn < 0` 直接 return ⇒ 一条都收集不到 ⇒ 文件根本没生成
      //（用户三次"看不到"的最后一个原因）。
      // 兜底顺序：事件自带的 turn → 语言闸门记的 turn → 会话内自增。
      // 只接受合理的轮次号：语言闸门的 `languageTurn` 初值是 -1，
      // 上游也可能误把时间戳塞进来；这两类都不能写成 `turn:N`。
      const validTurn = (n) => Number.isFinite(n) && n >= 0 && n <= 999999;
      let turn = validTurn(data?.turn) ? data.turn : undefined;
      if (turn === undefined && validTurn(state.languageTurn)) turn = state.languageTurn;
      if (turn === undefined) {
        state.roundNoteSeq = (state.roundNoteSeq ?? 0) + 1;
        turn = state.roundNoteSeq;
      }
      recordBoot('round-note', `收集 turn=${turn}（事件 turn=${String(data?.turn)}）`);
      const map = state.roundNoteByTurn ?? new Map();
      const cur = map.get(turn) ?? { user: '', done: '' };
      // ⚠️ 2026-11-26 **第四处**（同一轮里第二次漏）：这里是 `round-notes.js` 那套
      // 正文抽取在 `apply.js` 里的**第二份副本**，`.slice(0, 400)` 还是活的 ——
      // 存量扫描只按"我记得的文件"搜就会漏掉这种复制粘贴出来的第二份。
      // 用户口径：不设上限、不予截断。
      if (u !== null && u[1].trim() !== '') cur.user = u[1].trim();
      if (d !== null && d[1].trim() !== '') cur.done = d[1].trim();
      map.set(turn, cur);
      state.roundNoteByTurn = map;
      // 落盘：只在内存里的话，重启后面板就空了（用户已经因为"看不到"折腾三次）。
      try {
        const sid = sessionIdOf(state);
        writeRoundNote(roundNotesPath(MODES_DIR), sid, `turn:${turn}`, {
          user: cur.user, done: cur.done, userLen: 0, key: `turn:${turn}`, index: turn,
        });
        // 顺手落一份到可通读的 md，跟 pre-step 那条路一致
        appendNoteToArchive(MODES_DIR, sid, `turn:${turn}`, {
          user: cur.user, done: cur.done, userLen: 0, key: `turn:${turn}`, index: turn,
        });
      } catch {
        /* 落盘失败不影响对话 */
      }
    }));

    // 确定性回合底稿（2026-12-20）：只在旁边记「发生过什么」，不调用模型、不抢写轮记。
    // 多实例共用同一观察器，按事件 seq 去重；此监听器抛错也只吞掉，不能碰宿主事件。
    ctx.on('session/event', neverThrow('session/event（确定性底稿）', (session, event) => {
      try {
        const sid = canonicalSessionId(session?.id);
        const result = ledgerObserver(sid, event);
        if (result && typeof result === 'object') {
          recordBoot('turn-ledger', `${result.stored ? 'appended' : 'append-failed'} turn=${result.turn} sid=…${String(sid).slice(-8)}`);
        }
      } catch (error) {
        // 不影响对话，但不再无声吞掉接线错误；只记类型/消息，不记事件正文。
        recordBoot('turn-ledger', `observer-error ${describeError(error).slice(0, 180)}`);
      }
    }));

    // 制作意图识别：只看真实用户消息，命中后本会话转入制作态。
    // 总开关关闭时不判（全局实例只负责第 7、9 条，不需要“制作态”这个东西）。
    ctx.on('agent/pre-step', neverThrow('agent/pre-step（制作意图识别）', async (payload, next) => {
      // 判忙相位①：宿主说"这一步开始了"。放在最前面——即使后面某段抛错，
      // 这一条的语义也已经成立（有步在跑），判忙不能因为别的钩子出错而失真。
      // 按会话记（2026-12-14）：并发会话时不能让别人的收尾抹掉这一轮的在跑状态。
      noteTurnPhase(payload?.agent, 'pre');
      // 重启后 agent/created 不会再触发，这里顺手补登记（否则 mainAgents 空，后面全失效）
      ensureMainAgent(payload?.agent);
      // ④.55 路②补：**重启后已存在的会话不会再走 `agent/created`**，
      // 所以这里必须补包一次，否则"重启→继续老对话→压缩"这条路永远是原生行为。
      // 每个 agent 只试一次（WeakSet），不随每个 step 重复尝试。
      if (payload?.agent !== undefined && payload.agent !== null && COMPACTION_TRIED.has(payload.agent) === false) {
        COMPACTION_TRIED.add(payload.agent);
        tryWrapCompaction(
          payload.agent.ctx,
          `agent:${payload.agent.session?.id ?? payload.agent.id ?? '?'}(pre-step)`,
          undefined,
          isSubagent(payload.agent),
          payload.agent,
        );
      }
      // 档位关掉时，对应的「闸门工具」也要从模型眼前消失（2026-11-23 用户要求）。
      syncGateToolVisibility(payload?.agent, stateOf(payload?.agent));
      const decision = await next();
      if (config.productionConstraints === false) return decision;
      // 2026-11-24：子代理只做上级派的活 —— 制作态/归档根/通道纪律不注入给它。
      if (!shouldInjectTo(payload?.agent)) {
        // 2026-11-25 第九次：这条分支默认配置下**经常**走（子代理），
        // 以前完全无痕。加一次低频心跳，用来证实"子代理真的没进 pushNoise"，
        // 而不是只靠源码推断（注释曾把这条写成"子代理进匿名队列"，就是缺这个观测点）。
        beatPrestep('skip-subagent');
        return decision;
      }
      try {
        const session = stateOf(payload?.agent);
        // live agent/pre-step payload carries the current UserMessage[]; older hosts may
        // only return messages from next(), so keep that as a compatibility fallback.
        const messages = Array.isArray(payload?.messages)
          ? payload.messages
          : (Array.isArray(decision?.messages) ? decision.messages : []);

        // 「本项目的归档文件夹在 X」——用户消息里的这句声明本身就是归档根，
        // 与配置里的 archiveRoots 并列生效（2026-10-15 加）。
        // 与是否已转入制作态无关，所以放在制作意图判定之前、每步都扫。
        // 倒序 + break：一轮里有多条用户消息时，最新的说法优先。
        if (session !== undefined) {
          for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index];
            if (message?.source?.kind !== 'user') continue;
            // 2026-10-23：全角标点会把路径尾巴带进来（「…神临，对不对」），
            // 也可能把目录名里的全角符号截断。这里按磁盘实际存在回退到最长前缀 ——
            // 回退不到（路径写错）就原样留着，让闸门按「未声明」处理，不猜。
            const text = messageText(message);
            const declared = extractDeclaredArchiveRoots(text)
              // 先「往后长」：字符类漏掉的标点（全角括号、书名号…）会在这里被磁盘补回来
              .map((root) => growToExistingPath(text, root, (candidate) => existsSync(candidate)))
              // 再「往回退」：句末标点之类粘在尾巴上的东西，按存在的最长前缀退掉
              .map((root) => trimToExistingPath(root, (candidate) => existsSync(candidate)));
            if (declared.length === 0) continue;
            const merged = [...declared, ...session.declaredRoots]
              .filter((root, position, all) => all.indexOf(root) === position);
            if (merged.length !== session.declaredRoots.length) {
              session.declaredRoots = merged;
              log('info', '归档根由本会话消息指定：%s', declared.join(' | '));
            }
            // 2026-10-23：顺手记进「记住表」——声明只活在内存里，重启就丢；
            // 落成文件之后，同一个工作目录下次开会话也认得这个根。
            for (const root of declared) {
              if (rememberRoot({ sessionId: sessionIdOf(session), cwd: sessionCwdOf(session), root })) {
                log('info', '已记住归档根：%s → %s', sessionCwdOf(session) || '(无工作目录)', root);
              }
            }
            break;
          }
        }

        if (session !== undefined && session.production === false) {
          for (const message of messages) {
            if (message?.source?.kind !== 'user') continue;
            const verdict = explainProductionIntent(messageText(message), {
              extraPatterns: config.extraIntentPatterns,
              excludePatterns: config.extraExcludePatterns,
            });
            if (!verdict.production) continue;
            session.production = true;
            markProductionSession(sessionIdOf(session), true, 'heuristic');
            session.intentReason = verdict.reason;
            session.intentLabel = verdict.label;
            log('info', '本会话转入制作态（%s）', verdict.label);
            break;
          }
        }
      } catch (error) {
        log('warn', '制作意图识别出错，已忽略（%s）', describeError(error));
      }
      // ⚠️ 必须返回**上面那次** `next()` 的结果（2026-11-23 修）。
      // 这里原先是 `return next()`：同一条瀑布里 next() 被调了两次，
      // 宿主直接报 `next() called multiple times` 并吞掉整条 pre-step ——
      // 而 `log()` 只进宿主 logger（用户看不见），所以它静默坏了很多轮。
      return decision;
    }, async (payload, next) => {
      // ⚠️ 2026-11-23（独立审计抓到的真错，两处同型）：这段兜底的签名只写了
      // `(payload)`，里面却 `await next()` ⇒ 真走到兜底时
      // `ReferenceError: next is not defined`，兜底自己变成新的故障源。
      // 2026-10-16 修（审计发现 B）：旧兜底直接返回 payload.messages，**没有调 next()** ——
      // 上游若已在 pre-step 里改过 messages（别的插件、或宿主自己），那些改动会被静默丢弃。
      // 契约上 next 才是"继续走瀑布"的正路，所以这里先尽力调一次；只有它自己也失败时，
      // 才退回原始 payload（这是"插件坏掉也不能打死会话"的最后底线）。
      try {
        return await next();
      } catch {
        return { kind: 'enter', messages: Array.isArray(payload?.messages) ? payload.messages : [] };
      }
    }));

    // 事后巡检的**观察点**：assistant 消息落库时就收集起来。
    //
    // 审计发现（2026-10-11）：旧实现在 `agent/pre-step` 里从 messages 中找
    // `role === 'assistant'` 的消息，可 pre-step 的契约是 `messages: UserMessage[]`，
    // 里面**永远没有 assistant 消息** —— 于是这条“事后巡检”**从未真正触发过**。
    // （旧的 smoke 用例是手工把 assistant 消息塞进 next() 的返回值才“通过”的，
    //  测的是真机到不了的状态 —— 这正是“测试通过 ≠ 功能生效”的典型。）
    if (config.inspectFinalOutput && config.productionConstraints !== false) {
      ctx.on('session/event', neverThrow('session/event（事后巡检收集）', (session, event) => {
        if (event?.type !== 'assistant/message') return;
        const agent = mainAgents.get(canonicalSessionId(session?.id));
        if (agent === undefined) return;
        const state = stateOf(agent);
        if (state === undefined || state.production === false) return;
        const message = event.data?.message;
        if (message?.role !== 'assistant' || typeof message.id !== 'string') return;
        if (!Array.isArray(state.pendingInspection)) state.pendingInspection = [];
        if (state.pendingInspection.length >= 5) return; // 设上限，别无限攒
        state.pendingInspection.push(message);
      }));
    }

    // 切换会话不一定新建 agent（旧会话重新打开时 agent 早已存在），
    // 所以再挂一条 session/event：任何消息都能把"当前会话"刷成最新的那个。
    ctx.on('session/event', neverThrow('session/event（活跃会话）', (session) => {
      rememberActive(session?.id);
      syncFoldDir(session);
    }));


    // **上下文被压缩之后**重新要求定位速查（2026-10-25 用户口径）。
    //
    // 用户原话：“二次落点主要应该落在中途如果压缩上下文之后”。
    // 事实（查了宿主 `@deepseek-ai/dsh-compaction-basic`：`session.append("compaction/end", …)`）：
    // 压缩是以**会话事件**落库的，和 `assistant/message` 走同一套 `session/event`，所以这里能监听。
    //
    // 为什么压缩后必须再提一次：压缩把前面读过的速查正文从上下文里抽走了（只剩摘要），
    // 模型却仍然“记得自己读过” —— 这是最危险的状态：**以为自己知道，其实依据没了**。
    ctx.on('session/event', neverThrow('session/event（压缩后重读速查）', (session, event) => {
      // 顺手记下最近一条 **user** 原话（2026-11-23）：轮记写入与拦闸都要用它当"认出这一轮"的键。
      // 为什么不用代理层的 ASK_BY_SID：那条路依赖 messages 的形状，实测常常是空的
      //（`msgs=1 extracted=0`），于是写进去的 `ask` 为空、页面认不出这一轮。
      if (event?.type === 'user/message' || event?.type === 'user/text') {
        const message = event.data?.message ?? event.data;
        // 这是 lastUserText 的写入闸：只收真人。corrections/steer/后台通知也发 user/message；
        // 旧代码连 role 都不看就收，下一次工具写轮记就可能把插件自己的话当 ask。
        // 老宿主/适配器的 user/message 直接把纯文本放 data.text（没有 role/source 包装）；
        // 这种明确来自用户频道的裸形状仍按兼容路径收。只要有 source.kind 就交给结构性判据。
        const bareLegacyUser = event.type === 'user/message'
          && message?.role === undefined && message?.source === undefined && typeof message?.text === 'string';
        if (!isRealUser(message) && !bareLegacyUser) return;
        const text = typeof message?.text === 'string' ? message.text : messageText(message);
        const rawText = typeof text === 'string' ? text : '';
        // 稳定轮次锚：DSH turn/start 的轮号 + 真实用户消息原话（剥注入后全文哈希）。
        // 不依赖宿主是否给 wire 保留 message id（DSH pi-ai 会丢 id）。
        const anchorSid = canonicalSessionId(session?.id);
        if (anchorSid !== '') {
          const anchorTurn = HOST_TURN_BY_SID.get(anchorSid) ?? 0;
          recordRoundAnchor(anchorSid, anchorTurn, rawText, message?.id ?? '');
        }
        const agent = mainAgents.get(canonicalSessionId(session?.id));
        const state = agent === undefined ? undefined : stateOf(agent);
        if (state !== undefined) {
          const cleaned = cleanUserText(rawText);
          if (cleaned !== '') state.lastUserText = cleaned;
        }
        return;
      }
      if (event?.type !== 'compaction/end') return;
      const agent = mainAgents.get(canonicalSessionId(session?.id));
      if (agent === undefined) return;
      const state = stateOf(agent);
      if (state === undefined || state.production === false) return;
      // 逃生阀计数与“提醒过”重来（压缩后提醒文案可以再说一次）。
      state.quickRefBlocks = 0;
      state.quickRefReminded = false;
      // ⚠️ 2026-12-18 用户口径修正：**调用过快速定位工具就算已读，压缩不作废**。
      // 速查只是读“之前的记忆”；模型可能已经把定位到的结论带进摘要/本步，再把账本清零
      // 会让它“明明调用过 quick_ref_read 还被拦”（af0dc274 等对话压缩后命中此路）。
      // 只有从未读过/写过的会话，压缩后才需要重新提醒并清零半截行数。
      if (state.quickRefRead === true || state.quickRefWritten === true) {
        state.quickRefAfterCompact = false;
        recordBoot('quickref-compact-keep', `sid=${canonicalSessionId(session?.id ?? '').slice(-8)} 压缩后保留已读账（read=${state.quickRefRead === true ? 1 : 0} written=${state.quickRefWritten === true ? 1 : 0}）`);
        return;
      }
      // 压缩后重新计行数（2026-11-02）：旧行数不该让新任务直接“已读过”。
      state.quickRefReadLines = 0;
      state.quickRefAfterCompact = true;
      const key = typeof state.quickRefTaskKey === 'string' && state.quickRefTaskKey !== ''
        ? `${canonicalSessionId(session?.id ?? '')}|${state.quickRefTaskKey}`
        : '';
      if (key !== '') REMINDED_TASK_KEYS.delete(key);
    }));

    // 主动纠正 ＋ 事后巡检注入：上一步被落点闸门拦过、本任务还没读过速查记忆、
    // 或上一步输出里有需要提醒的地方时，在下一步开头插一条 user 消息把它推回正轨
    // —— 不是丢个 Error 等它自己猜。
    ctx.on('agent/pre-step', neverThrow('agent/pre-step（主动纠正）', async (payload, next) => {
      const decision = await next();
      try {
        if (decision?.kind !== 'enter') return decision;
        // 2026-11-24：主动纠正（记忆/速查/预算/巡检/标注缺信…）只对主会话注入。
        if (!shouldInjectTo(payload?.agent)) return decision;
        const session = stateOf(payload?.agent);
        if (session === undefined) return decision;

        const corrections = [];
        /**
         * 把「排队超时还没被 proxy 取走」的条目捞回 corrections。
         *
         * 2026-11-25 第六次：**从 pushNoise 内部挪到入口**。
         * 原来只在 pushNoise 里扫，于是留了个死角：proxy 挂掉之后，
         * 如果这台 agent 不再产生任何**新**提醒，pushNoise 就不再被调用，
         * 队列里的旧条目**永远没人捞** —— 保险丝只在"下次又冒出新提醒"时才烧得起来，
         * 那就不算保险了。提到入口后与"本轮有没有新提醒"完全解耦：
         * 只要 pre-step 还在跑，就一定会扫一次。
         */
        const deliverStale = () => {
          const stale = drainStaleProxyNotices(PROXY_NOTICE_STALE_MS);
          // 2026-11-25 第六次：**回流必须留痕**。
          // 在此之前它是静默的 —— 真烧断了也看不出来，跟没装没区别；
          // 而"该触发时会不会真的触发"恰好是这个保险丝唯一值得验证的事。
          // 事件名刻意叫 `noise-stale`（不要含文件名里那种易混词），
          // 便于 `Select-String 'noise-stale'` 直接捞，不会被正文误命中。
          if (stale.length > 0) {
            recordBoot('noise-stale',
              `${stale.length} 条超时未被取走 → 回流进历史 `
              + `| 首条：${String(stale[0]).slice(0, 30).replace(/\s+/g, ' ')}`);
          }
          for (const text of stale) {
            corrections.push(`${NO_ACK_PREFIX}\n\n${text}`);
          }
          return stale.length;
        };
        const staleMoved = deliverStale();
        // 心跳带上「本轮搬回几条」：健康态恒 0，正好用来证明入口真的每轮在跑。
        beatPrestep('scan', `moved=${staleMoved}`);
        /**
         * B 方案（2026-11-25）：纯噪声提醒优先走 proxy 尾部注入 —— 不沉淀进会话历史；
         * proxy 不可用或非主会话时退回 corrections（进历史但不会丢）。
         * 只用于"纯提示"类：被裁剪提示 / 读提示 / preflight。
         * 「轮记·拦」「交付·拦」**不走这里**，它们必须留在界面上让用户看见。
         */
        const pushNoise = (text) => {
          const noiseSid = noiseSidOf(session);
          // 2026-11-25 第三次实测：**这里不许再用 sid 当门槛**。
          // 早先把 `noiseSid !== '' &&` 留在这儿，空 sid 一律短路成 fallback，匿名队列白建。
          // 现在：拿不到 sid 也照样排队，由 queueProxyNotice() 送进匿名队列，
          // 同一次请求的 proxy 侧合并取走。
          const toProxy = preferProxyNoise(config, session);
          // 走向必须留痕：早先不留痕，只能靠解存盘反推，白跑两个来回。
          // 诊断字段：sid 各路径来源 + 活性打点（alive 仅供排障，已不参与判断）。
          recordBoot(toProxy ? 'noise-queue' : 'noise-fallback',
            `${noiseSid || '(no-sid)'} ${String(text).slice(0, 26).replace(/\s+/g, ' ')}`
            + (toProxy ? '' : ' || ' + describeSidSources(session)
              + ' || alive=' + (PROXY_ALIVE_AT === 0
                ? 'never'
                : `${Math.round((Date.now() - PROXY_ALIVE_AT) / 1000)}s`)));
          if (toProxy) queueProxyNotice(noiseSid, text);
          // 回退分支：提醒会作为 user 消息沉淀进历史。既然拦不住它进去，
          // **至少别让它诱导模型确认** —— 前言语义是"不必确认"，不是"不必遵守"。
          else corrections.push(`${NO_ACK_PREFIX}\n\n${String(text)}`);
        };

        // ① 工具通道三档（开／关／自动）—— 与「制作类总开关」无关。
        //
        //    2026-12-11 用户定：档位从「要不要判定」改成「走哪条通道」。
        //      on   = 强制 PTC，一步到位，不看判据、不冻结、不插指令（提示段已写死）
        //      off  = 强制原生，同样不判
        //      auto = 走原来的判据（每轮重判 + 首次非只读工具调用后冻结）
        //    2026-10-12 的历史：auto 档改成**每轮重判**，判定只是一次字符串匹配
        //    ＋ 最多一次目录 readdir，全在插件进程里跑，**不进模型上下文、不花 token**；
        //    **只有结果变化时**才插一条指令 —— 这样任务中途换了活儿能自动切过去，又不会刷屏。
        const channelLevel = gateLevelOf(session, 'autoChannel');
        if (config.autoChannel !== 'off' && channelLevel === 'on') {
          // 强制 PTC：不判直接切。只在**首次**切时打点，避免每轮扰动缓存。
          if (session.autoChannel !== 'ptc') {
            session.autoChannel = 'ptc';
            session.autoChannelReason = 'forced-on';
            session.autoChannelLabel = '会话档位设为「开」：强制 PTC';
            if (applyPresentation(payload?.agent, 'ptc', (message) => log('warn', message))) {
              log('info', '工具通道：档位「开」→ 强制 PTC');
            }
          }
        } else if (config.autoChannel !== 'off' && channelLevel === 'off') {
          // 强制原生：只在首次切时打点。
          if (session.autoChannel !== 'native') {
            session.autoChannel = 'native';
            session.autoChannelReason = 'forced-off';
            session.autoChannelLabel = '会话档位设为「关」：固定原生工具';
            if (applyPresentation(payload?.agent, 'native', (message) => log('warn', message))) {
              log('info', '工具通道：档位「关」→ 固定原生');
            }
          }
        } else if (config.autoChannel !== 'off'
          && channelLevel === 'auto'
          && session.autoChannelFrozen !== true) {
          // Prefer the live pre-step payload; fall back for older host adapters.
          const messages = Array.isArray(payload?.messages)
            ? payload.messages
            : (Array.isArray(decision?.messages) ? decision.messages : []);
          const text = userTextOf(messages);
          // 用户要求“选中文件时才识别”：没出现文件／目录信号就跳过判定（保持上一次结论）。
          const needSignal = config.autoChannelRequireFileSignal !== false;
          if (text.trim() !== '' && (!needSignal || mentionsFiles(text))) {
            const previous = session.autoChannel;
            const verdict = await decideAutoChannel(config, session, text);
            session.autoChannel = verdict.channel;
            session.autoChannelReason = verdict.reason;
            session.autoChannelLabel = verdict.label;
            // 真正把工具呈现切过去。2026-10-17：DSH 0.2.1 删掉了 `mode: both`，
            // 配置层已经无法“两种形态同屏”，只能靠运行时 presentAs 按判定结果二选一。
            if (applyPresentation(payload?.agent, verdict.channel, (message) => log('warn', message))) {
              log('info', '自动通道：工具呈现已切到 %s', verdict.channel);
            }
            // 只在结果变化、且与 PTC 有关时插指令：首次判为原生不用说话（那是默认），
            // 首次判为 PTC 要通知，从 PTC 解除也要通知。
            if (verdict.channel !== previous && (verdict.channel === 'ptc' || previous === 'ptc')) {
              log('info', '自动通道：%s（%s）', verdict.channel, verdict.label);
              pushNoise(autoChannelInstruction(verdict));
            }
          }
        }

        // ② 制作类约束的纠正（总开关关闭、或还没转制作态时不参与）。
        const producing = config.productionConstraints !== false
          && !(session.production === false && config.taskDetection === 'auto');
        if (producing) {
          // 任务换了就把“输出预算”记账清零（预算按**任务**算，不按会话算）。
          // 账本在**模块级** `OUTPUT_BUDGET`（跨实例共用），不是 session 上 —— 见那里的说明。
          const task = lastUserTask(Array.isArray(decision?.messages) ? decision.messages : []);
          const taskKey = typeof task?.key === 'string' ? task.key : '';
          const budget = outputBudgetFor(sessionIdOf(session));
          if (taskKey !== '' && taskKey !== budget.taskKey) {
            budget.taskKey = taskKey;
            budget.chars = 0;
            budget.reminded = false;
            budget.notice = undefined;
          }
          if (typeof session.pendingCorrection === 'string' && session.pendingCorrection !== '') {
            pushNoise(session.pendingCorrection);
            session.pendingCorrection = undefined;
          }
          // 上一步 edit 因“没先读”失败 → 给一步补救（见 tools/result 那个观察点）
          // ⚠️ 顺序讲究：**必须放在 `quickRefCorrection` 之后** —— 它内部会在“换任务”时
          // 清掉 pendingEditHint（上一个任务的补救不该推到这个任务头上）。放在前面的话，
          // 那一句已经进了 corrections 数组，清 session 字段也撤不回来。
          const quickRef = quickRefCorrection(session, task);
          if (quickRef !== undefined) pushNoise(quickRef);
          if (typeof session.pendingEditHint === 'string' && session.pendingEditHint !== '') {
            pushNoise(session.pendingEditHint);
            session.pendingEditHint = undefined;
          }
          // 读取提示（B）：同一段刚读过且文件没改过 → 提一句“你已经有了”。
          // 只提醒、不拦截；同一文件每会话只提一次（观察期防噪声）。
          if (typeof session.pendingReadHint === 'string' && session.pendingReadHint !== '') {
            pushNoise(session.pendingReadHint);
            session.pendingReadHint = undefined;
          }
          // 情境注入（①）：动手**前**攒下的提醒（见 guardInner 里的 collectPreflightHint）。
          // 与上面“撞墙后补救”的 pendingEditHint 不同：这条是在失败发生前送的。
          if (typeof session.preflightHint === 'string' && session.preflightHint !== '') {
            pushNoise(session.preflightHint);
            session.preflightHint = undefined;
          }
          // 反编译类任务：**按需**注入一次（2026-10-26 用户第 3 条）。
          // 判据是“本轮用户消息里出现很窄的技术词”，误报代价 = 一句废话，漏报代价 = 维持现状。
          const decompile = decompileHint(Array.isArray(decision?.messages) ? decision.messages : [], session);
          if (decompile !== undefined) pushNoise(decompile);
          // 单任务工具输出预算超了 → 提醒一次（只提醒，不拦；拦错会打断正当长任务）
          if (typeof budget.notice === 'string' && budget.notice !== '') {
            pushNoise(budget.notice);
            budget.notice = undefined;
          }
          // 第 6 条：**在快出结果时**提醒（见 HEDGE_RULE_INDEX 的说明）
          const hedge = hedgeReminder(Array.isArray(decision?.messages) ? decision.messages : [], session);
          if (hedge !== undefined) pushNoise(hedge);
          // 事后巡检攒下的提醒（观察点在 session/event，见上面那段）。
          const pending = Array.isArray(session.pendingInspection) ? session.pendingInspection : [];
          if (pending.length > 0) {
            for (const noticeText of collectInspectionNotices(session, [], pending)) pushNoise(noticeText);
            session.pendingInspection = [];
          }
        }
        if (corrections.length === 0) return decision;
        return { kind: 'enter', messages: appendInjection(decision.messages, pluginMessage(corrections)) };
      } catch (error) {
        log('warn', '主动纠正出错，本步不注入（%s）', describeError(error));
        return decision;
      }
    }, async (payload, next) => {
      // ⚠️ 2026-11-23（独立审计抓到的真错，两处同型）：这段兜底的签名只写了
      // `(payload)`，里面却 `await next()` ⇒ 真走到兜底时
      // `ReferenceError: next is not defined`，兜底自己变成新的故障源。
      // 2026-10-16 修（审计发现 B）：旧兜底直接返回 payload.messages，**没有调 next()** ——
      // 上游若已在 pre-step 里改过 messages（别的插件、或宿主自己），那些改动会被静默丢弃。
      // 契约上 next 才是"继续走瀑布"的正路，所以这里先尽力调一次；只有它自己也失败时，
      // 才退回原始 payload（这是"插件坏掉也不能打死会话"的最后底线）。
      try {
        return await next();
      } catch {
        return { kind: 'enter', messages: Array.isArray(payload?.messages) ? payload.messages : [] };
      }
    }));

    /**
     * 轮记采集：每步都带完整 messages，是唯一能拿到全量历史的地方。
     *
     * 为什么不用轮询/定时：轮记只在"模型写完这一轮"之后才有，跟着请求走最省。
     * 提取是纯正则、不调模型；消息数没变就直接跳过（同一轮内多次 step 不重复扫）。
     */
    ctx.on('agent/pre-step', neverThrow('agent/pre-step（轮记采集）', async (payload, next) => {
      // 必须先 next()：全量消息要从返回值里拿（这一点是**实证**：`extractRoundNotes`
      // 一直能从不带消息的 payload 里采到轮记，说明 payload 里确实拿不到正文）。
      // ⚠️ 但"payload 里没有 messages"这句是我从 asar 读出来的**推断**，2026-11-23
      // 独立审计说 pre-step 的 payload 里其实有 messages —— 我没有独立验证过，
      // 不确定哪边对。好在无论哪边对，`decision.messages` 这条路都能拿到全量消息。
      const decision = await next();
      try {
        ensureMainAgent(payload?.agent);
        const session = stateOf(payload?.agent);
        // 档位关掉就整条不采集：不扫、不落盘、不建缓存
        if (session !== undefined && gateLevelOf(session, 'roundNote') === 'off') return decision;
        const messages = Array.isArray(decision?.messages) ? decision.messages : [];
        const sid = sessionIdOf(session);
        if (sid !== '' && messages.length > 0) {
          // 签名只看条数与最后一条正文长度：同一轮内的重复 step 直接跳过。
          // 长度必须用 textOf 算 —— 带图消息的 content 是数组，只认字符串会恒为 0，
          // 签名永远不变 ⇒ 后面的 step 不再重算 ⇒ 轮记漏采集。
          const last = messages[messages.length - 1];
          const sig = messages.length + ':' + textOf(last).length;
          const hit = NOTE_CACHE.get(sid);
          if (hit === undefined || hit.sig !== sig) {
            const extracted = extractRoundNotes(messages);
            // 记下"当轮用户原话"：轮记工具写盘时带上它，页面按原话认轮
            //（轮号会 off-by-one，原话不会）。
            //
            // ⚠️ 不能从 `extracted` 里取（2026-11-23 修）：`extractRoundNotes` 只在
            // **识别到轮记**时才产出条目，模型没写的那一轮 `extracted=0`，
            // `ask` 就永远是空的 —— 而"这一轮"恰恰是最常没有轮记的那一轮。
            // 直接从 messages 里取最后一条 user 消息，并剥掉宿主注入的块。
            try {
              if (typeof sid === 'string' && sid !== '') {
                for (let i = messages.length - 1; i >= 0; i -= 1) {
                  const m = messages[i];
                  // 只认真人：后台任务通知/插件纠正/代理信封也长着 user 的脸，不能顶掉这一轮 ask。
                  if (!isRealUser(m)) continue;
                  const raw = typeof m.content === 'string' ? m.content : textOf(m?.content ?? '');
                  const cleaned = cleanUserText(String(raw ?? ''));
                  if (cleaned !== '') {
                    // 键统一用 canonical：这里 set 的原 sid 与别处 get 的规范形
                    // 一旦不一致，就永远读不到 ⇒ 轮记 `ask` 恒空。
                    ASK_BY_SID.set(canonicalSessionId(sid), cleaned);
                    ASK_BY_SID.set(sid, cleaned);
                    const anchorSid = canonicalSessionId(sid);
                    const anchorTurn = HOST_TURN_BY_SID.get(anchorSid) ?? HOST_TURN_BY_SID.get(sid) ?? 0;
                    // 只在这是当前轮刚进来的用户消息（后面还没有 assistant/tool）时才补锚；
                    // 重启后的唤醒轮里，最后一条真人消息是历史，拿它配新 hostTurn 会造错锚。
                    const hasWorkAfter = messages.slice(i + 1).some((x) => {
                      const r = x?.role;
                      return r === 'assistant' || r === 'tool' || r === 'tool_result';
                    });
                    if (!hasWorkAfter) recordRoundAnchor(anchorSid, anchorTurn, String(raw ?? ''), m?.id ?? '');
                    break;
                  }
                }
              }
            } catch { /* 记不下来不影响主流程 */ }
            const storedAll = readRoundNotes(roundNotesPath(MODES_DIR));
            const merged = mergeRoundNotes(extracted, storedAll, sid);
            // 另存一份「不筛 edited」的落盘索引：折叠器要用它把
            // `round_note_write` 工具写下的轮记认回来（见 storedNoteIndex 注释）。
            NOTE_CACHE.set(sid, {
              sig,
              notes: merged,
              stored: storedNoteIndex(storedAll, sid),
              ordered: orderStoredNotes(storedAll[canonicalSessionId(sid)] ?? storedAll[sid] ?? {}),
            });
            // 自证日志：面板再空时先看这一行 —— 消息数有没有、提取到几条、几条真有正文
            const filled = [...merged.values()].filter((n) => n.user !== '' || n.done !== '').length;
            // 一步到位的探针（2026-11-23 第四次）：轮记到底卡在"哪条消息"上，看这一行。
      // `user:120` = 用户消息 120 字；`assistant:2400+注` = 助手消息 2400 字且含【轮记】。
      const probe = messages.map((m) => {
        let len = 0;
        let note = false;
        try {
          const t = typeof m?.content === 'string'
            ? m.content
            : Array.isArray(m?.content) ? m.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('') : '';
          len = t.length;
          note = t.includes('【轮记】');
        } catch { /* 形状未知就当空 */ }
        return `${String(m?.role ?? '?')}:${len}${note ? '+注' : ''}`;
      }).join(',');
      recordBoot('round-note', `msgs=${messages.length} extracted=${extracted.size} filled=${filled} probe=${probe}`);
            // 该写轮记却还空着的轮次，落一份到可通读的 md（每轮只写一次）
            for (const [key, n] of merged) {
              if (!needsRoundNote(n.userLen)) continue;
              if (n.user === '' && n.done === '') continue;
              appendNoteToArchive(MODES_DIR, sid, key, n);
            }
          }
        }
      } catch {
        /* 轮记采集失败绝不能影响对话 */
      }
      return decision;
    }));

    // 学习路径：写入成功即记住该路径（用于判断记忆本子是否已建立）。
    ctx.on('tools/result', neverThrow('tools/result（学习路径）', (exec, result) => {
      if (result?.isError === true) return;
      const toolName = typeof exec?.name === 'string' ? exec.name : '';
      const session0 = stateOf(exec.agent);
      // shell 里写文件也算“动过项目”（2026-10-27 补的缺口）：实测 `cat >> file` 这种改法
      // 以前**完全不会**让 `taskWrote` 置位 ⇒ 交付前记录检查静默失效。
      //
      // ⚠️ **不能靠 `isShellTool()` 判**（2026-10-27 二次修，真机踩到）：生产卡片的
      // `toolNames.shell` 用的是默认 `[pwsh, bash]`，**不含 `ops_bash`**（只有全局实例那份列了它）；
      // 而记录检查只在生产实例里跑 ⇒ 判断永远为假、功能静默失效（上一轮就是这样没生效的）。
      // 判据改成**看参数**：只要这次调用带 `command` 字符串，就按“可能是 shell”判 ——
      // `command` 就是命令文本，跟工具叫什么名字无关。只认“明显在写”的写法，纯读命令不触发。
      if (session0 !== undefined
        && typeof exec?.arguments?.command === 'string'
        && shellWritesFiles(exec.arguments.command)) {
        session0.taskWrote = true;
      }
      if (!isWriteTool(toolName)) return;
      const session = session0;
      // 记“本任务确实动过文件”（2026-10-27）：交付前记录检查只在**真的改了东西**的任务里问，
      // 纯回答／只读调研的任务不该被问“记了吗”。
      if (session !== undefined) session.taskWrote = true;
      for (const path of collectArgumentPaths(exec.arguments, config.pathArgumentKeys)) {
        knownPaths.add(normalizePath(path));
        claim(path, session);
      }
      // **③ 记忆结构化写入**（2026-11-02）：把「本任务改了哪些文件」记下来，
      // 收尾时拼成记忆草稿，模型只审核、不从零回忆。
      // 为什么有用：模型收尾时要写“速查一行指针／详解／错题本”，
      // 但它手上只有一堆散落的工具调用，得自己回忆改了哪些文件 —— 容易漏、容易写虚。
      // 这里直接把**事实清单**（路径 + 次数）摆给它。
      if (session !== undefined) {
        if (typeof session.touchedFiles !== 'object' || session.touchedFiles === null) session.touchedFiles = new Map();
        for (const path of collectArgumentPaths(exec.arguments, config.pathArgumentKeys)) {
          const k = normalizePath(path);
          const prev = session.touchedFiles.get(k) ?? { path, count: 0 };
          session.touchedFiles.set(k, { path: prev.path ?? path, count: prev.count + 1 });
        }
      }
    }));

    // “动手前先读速查”闸门的观察面：本会话到底读过／写过速查记忆没有。
    ctx.on('tools/result', neverThrow('tools/result（速查观察）', (exec, result) => {
      if (result?.isError === true) return;
      const session = stateOf(exec.agent);
      if (session === undefined) return;
      if (session.quickRefRead || session.quickRefWritten) return;

      const toolName = typeof exec?.name === 'string' ? exec.name : '';
      const paths = collectArgumentPaths(exec.arguments, config.pathArgumentKeys);
      let touched = paths.some((path) => isQuickRef(path, config.memoryFiles));
      if (!touched) {
        // 兜底：只读工具的结果里出现了速查记忆的文件名，也算“它见过速查”
        //（例：先列目录、或用 grep 命中速查记忆）。宁可少提醒，不要误拦。
        try {
          touched = JSON.stringify(result ?? {}).includes(config.memoryFiles.quick);
        } catch {
          touched = false;
        }
      }
      if (!touched) return;
      if (isWriteTool(toolName)) { session.quickRefWritten = true; return; }
      // **读要"读够"才算读**（2026-11-02 修“名存实亡”）：
      // 实测本会话 81 次读速查里 31 次只读 1~5 行、其中 20 次是 `offset=1 limit<=5` ——
      // 那不是定位，只是把闸门糊过去。旧判据“碰一下就 quickRefRead=true”等于奖励敷衍。
      // 新判据：累计**真读到**的行数 ≥ QUICKREF_MIN_LINES 才算读过。
      // 只读 1~2 行的，不算数、也不拦截（继续按老规矩放行），但闸门状态不变 ——
      // 这样“应付”不能换来通行证，只能老实读一段或直接写。
      const readLines = quickRefLinesRead(exec.arguments);
      session.quickRefReadLines = (session.quickRefReadLines ?? 0) + readLines;
      if (session.quickRefReadLines >= QUICKREF_MIN_LINES) {
        session.quickRefRead = true;
      } else if (readLines > 0 && session.quickRefShallowHint !== true) {
        // 只读了几行：提醒一次“这不算定位”，别让它以为过关了。
        session.quickRefShallowHint = true;
        session.preflightHint = [
          `【提示】你刚只读了速查的 ${readLines} 行，**这不算定位** —— 速查是一张关键词命中表，`,
          `  要至少读 ${QUICKREF_MIN_LINES} 行（或直接 \`grep -n\` 命中那一行再读 ±20 行）才有意义。`,
          '  只读一两行过闸门，等于把速查当摆设：下次遇到同样的事还得从零解析。',
        ].join('\n');
      }
    }));

    // **交付前的记录确认**（2026-10-27 用户要求；挂点＝“即将生成那段交付话语”的时刻）。
    //
    // 用户原话：“交付，也就是确实改动了文件，并且完成了…内容，即将生成下面这个交付话语时的吧，
    // 就是在这时候确认应该很稳妥。”
    //
    // 为什么用 `agent/turn-stopping`：宿主 API 目录写明它是“turn 即将关闭”的时点，
    // 且 **listener 可以用 `agent.steer(...)` 反对** —— 反对会让这台机器**再跑一步**（不会关回合）。
    // 这是唯一能覆盖“纯回答、没有 present”的场景的钩子（present 只在有交付物时才出现）。
    //
    // 「拦」档在当前宿主轮缺少已提交的报备结果时提醒，最多两次。
    ctx.on('agent/turn-stopping', neverThrow('agent/turn-stopping（交付前记录确认）', async function (payload) {
      // 判忙相位②：宿主说"这一轮要收尾了"。放在最前面，先于任何可能 return 的分支——
      // 若写在 `if (!shouldInjectTo(agent))` 之类之后，子代理轮或关档轮就不会更新相位，
      // 于是"上一轮已收尾"这件事对判忙永远不可见（又是一个静默跳过）。
      // 按会话记：这里必须先把 agent 解出来（老宿主要靠 `this` 载体），否则全记到 `'*'`，
      // 并发时会退化成"谁最后收尾谁赢"——那就等于这段改动白做。
      const phaseAgent = payload?.agent ?? this?.agent ?? this?.scope?.agent ?? this?.scoped;
      noteTurnPhase(phaseAgent, 'stop');
      // 每轮一行：没有这行日志，重启后根本无法判断"判忙相位到底有没有在动"。
      // 频次 = 每轮一次（不是每步），且 recordBoot 本身按文案限流。
      recordBoot('turn-phase', 'stop（本轮已收尾，此后判忙应视为空闲）');
      const self = this;
      try {
        // 当前宿主由 agentEvents 注入 payload.agent，旧宿主可从作用域载体读取。
        const agent = payload?.agent ?? self?.agent ?? self?.scope?.agent ?? self?.scoped;
        // 2026-11-24：子代理不收尾报备（用户口径：收尾/写记忆只对主智能体生效）。
        //
        // ⚠️ 2026-11-25 用户实测"这轮没写【记录已完成】却正常结束了"：
        // 本闸门原来有三处 **return 不写日志**（not-main / no-session / level-off），
        // 于是"闸门没生效"和"闸门判定该放行"在 boot.log 里长得一模一样 ——
        // 又是"静默跳过承包 bug"这一类。三处全部补上留痕，skip=原因 可直接 grep。
        if (!shouldInjectTo(agent)) {
          recordBoot('delivery', `skip=not-main（agent=${agent === undefined ? 'undefined' : 'sub'}，子代理不追问）`);
          return;
        }
        const session = stateOf(agent);
        if (session === undefined) {
          recordBoot('delivery', 'skip=no-session（stateOf(agent) 为空：收不到会话状态，闸门无法判定）');
          return;
        }
        // ── 记忆临时备份（2026-11-25 用户要求）────────────────────────────
        // 每轮把《速查》《错题本》《铁律本》《演进》复制一份到 `记忆\临时备份\round-N`，
        // 最多留 3 轮，供"某个本子被写坏了"时回滚。
        //
        // 放在交付判定**之前**：这一轮即将结束，记忆状态最完整。
        // 轮号与轮记同口径（`hostTurn - 2`）——用别的算法会让备份目录号与
        // 用户看到的"第 N 轮"对不上，这正是本项目反复踩过的坑。
        //
        // 全程 try/catch + 留痕：备份是附加能力，**绝不能因为它而中断交付闸门**。
        try {
          const sidForBackup = sessionIdOf(session);
          let hostTurnForBackup = HOST_TURN_BY_SID.get(sidForBackup) ?? 0;
          if (hostTurnForBackup <= 0 && typeof runtime !== 'undefined'
            && runtime !== null && typeof runtime.hostTurnOf === 'function') {
            try { hostTurnForBackup = runtime.hostTurnOf(sidForBackup) ?? 0; } catch { /* 拿不到就按 0 处理 */ }
          }
          const backupTurn = hostTurnForBackup > 2 ? hostTurnForBackup - 2 : 0;
          const cwdForBackup = sessionCwdOf(session);
          const boundForBackup = boundArchiveRoot(config, { sessionId: sidForBackup, cwd: cwdForBackup });
          // 与 `memoryBackupLines` 用**同一套**定位：候选按可信度排，命中"真有速查"的目录才算记忆根。
          // 两处若各写一套，会出现"备份写进了 A，提示词却在 B 报告"的错位。
          const memRootForBackup = memoryRootForBackup(config, boundForBackup, cwdForBackup);
          const bak = memRootForBackup === undefined
            ? { ok: false, reason: 'no-memory-root' }
            : backupMemory(memRootForBackup, backupTurn, {
              log: (level, text) => recordBoot('backup', `${level} ${text}`),
            });
          if (bak.ok !== true) {
            recordBoot('backup', `skip=reason:${bak.reason} turn=${backupTurn}`);
          }
        } catch (error) {
          recordBoot('backup', `EXCEPTION ${error instanceof Error ? error.message : String(error)}`);
        }
        // 「收尾报备」只看自己的档位（2026-11-23 用户口径：设置页是唯一真相）。
        //
        // 这里以前还卡着两道**与设置页无关**的门：`productionConstraints === false`
        // 和「生产会话」。profile 根实例写着 `productionConstraints: false`（老卡片时代的残
        // 留），于是**用户在设置页把收尾报备设成“拦”，整条闸门却根本不触发** ——
        // 2026-11-23 用户实测："上一次对话没有收尾却正常结束了"。
        // 现在只看档位。**不判断"有没有动过文件"**（2026-11-26 用户定口径）。
        if (gateLevelOf(session, 'delivery') === 'off') {
          recordBoot('delivery', 'skip=level-off（本会话交付档位=关，按设计不追问）');
          return;
        }
        // ⚠️⚠️ 2026-11-26 **根源修正**：这里原来有一道 `session.taskWrote !== true → return`，
        // 现在**整条删掉**。用户原话：
        //   “不应该只在动过文件的时候要求记录，而是所有时候都应该要求——
        //    这样就不会有‘以为没动过文件’的情况了”
        //
        // 为什么必须删而不是"修准判据"：`taskWrote` 只由 `write`/`edit` 和
        // `shellWritesFiles()` 认得出的命令置位；而本项目大量用 `node tools\xxx.mjs`
        // 改记忆，那种写法**一个模式都不匹配** ⇒ 任务被当成"没动过文件" ⇒ 闸门整条静默跳过。
        // 真机 boot.log 实证：`skip=no-write` 连记两条（08:52:54 / 09:02:57），
        // 而 09:33:53 那条同一行为却 `steer=YES`（只因为那次恰好用了直接 edit）。
        // 同一个行为两种结果 = 用户感觉"时灵时不灵"的**全部**原因。
        //
        // 只要还留着"靠命令文本猜有没有写文件"，就还会有下一次猜错 —— 所以判据整个不要了。
        // 留痕（2026-11-26）：这一行不能省。没有它，日志里"写了报备"与"闸门根本没跑"
        // 长得一模一样，用户没法核验 —— 正是本文件 36 号叶子那条「静默跳过必须留痕」。
        // 查询必须使用宿主的原始会话 ID。设置页用的 canonicalSessionId 会去掉 session- 前缀。
        const sid = agent.session?.id ?? agent.id;
        const turn = payload?.turn;
        const query = ctx.get?.('sessionQuery');
        const stamp = `sid=${sid} turn=${turn ?? '?'}`;
        if (config.registerDeliveryTool === false && DELIVERY_TOOL_OWNER === undefined) {
          recordBoot('delivery', `skip=tool-disabled ${stamp}`);
          return;
        }
        if (typeof sid !== 'string' || sid === '' || !Number.isSafeInteger(turn)) {
          recordBoot('delivery', `skip=no-turn-identity ${stamp}`);
          return;
        }
        if (typeof query?.observeSession !== 'function') {
          recordBoot('delivery', `skip=no-session-query ${stamp}`);
          return;
        }
        const observation = await query.observeSession(sid, { signal: payload.signal, projectionMode: 'none' });
        let evidence;
        try {
          evidence = deliveryEvidence(observation.events, turn);
        } finally {
          observation[Symbol.dispose]();
        }
        if (payload.signal?.aborted) return;
        if (evidence.status === 'declared') {
          recordBoot('delivery', `skip=declared via=tool ${stamp} channel=${evidence.channel} resultSeq=${evidence.resultSeq}`);
          return;
        }
        if (evidence.status !== 'missing') {
          recordBoot('delivery', `skip=${evidence.status} ${stamp}`);
          return;
        }
        // 「只提示」档**只注入提示词、不干预**（2026-11-23 用户定口径）：
        // 常驻的 `deliveryRuleLine()` 已经随系统提示注入过了，这里再 steer 就成了"拦"——
        // 那是 block 档的事。notice 档到此为止，不反对回合结束。
        if (gateLevelOf(session, 'delivery') !== 'block') {
          const softSig = `t${Number.isInteger(payload?.turn) ? payload.turn : 'na'}`;
          if (session.deliverySoftLogged !== softSig) {
            session.deliverySoftLogged = softSig;
            recordBoot('delivery', 'notice-only：提示词已注入，本轮不 steer（不干预）');
          }
          return;
        }
        // 同一宿主轮最多提醒两次。插件插话与任务键变化不会重置次数。
        const claim = claimAsk(`deliver:${sid}|${turn}`);
        if (!claim.ok) {
          recordBoot('delivery', `give-up after ${claim.attempt - 1} steers ${stamp}`);
          return;
        }
        const message = pluginMessage([
          '【交付前 · 记录确认】这一轮马上就要收尾了。先确认记录做完了（用 `delivery_declare` 工具报备）：',
          // 2026-11-25 用户纠正：这段话里的"收尾"同样没定义时序，模型理解成"回复完之后"，
          // 于是每次都先输出交付话语、再被 steer 回来补记录。把顺序在这里写死。
          '  **时序**：这里说的"收尾"＝你输出那段交付话语**之前**。正确顺序是'
            + '「写记录 → 调 `delivery_declare` → 输出交付话语并附回执」。回执只供用户查看。',
          // ③ 记忆结构化写入：把**事实清单**摆出来，省掉“回忆改了哪些文件”这一步。
          touchedFilesDigest(session),
          deliveryRecordSpec(config),
          '  做完就**调 `delivery_declare` 工具**（`done`／`quickRef`／`detail`），'
            + '再把它返回的那段原样贴在回复最下面；这次确实没有要记的，`quickRef`/`detail` 就写「本次无新功能」。',
          // 2026-12-09 用户定案：模型把"报备"当成了任务本身，记录没写却照样报备通过。
          // 这句话要防的正是那种"流程走完了"的错觉。
          '  **报备不是目的，记录才是目的**：`delivery_declare` 只是回执，'
            + '它问的是"该记的真的落地了吗"，不是"任务完成了吗"。'
            + '工具会去磁盘核实 `detail` 里的叶子是否真存在、`quickRef` 里引号那句是否真进了速查 ——'
            + '口头说记了、磁盘上没有，会直接被打回，并要求你先写再报。',
        ].filter((line) => typeof line === 'string' && line !== ''), { summary: '交付前记录确认' });
        if (message === undefined) return;
        agent.steer(message);
        // 2026-11-25：这里原来只写 `log('info', ...)`（去向本机不可观测），
        // 而"判定跳过"的分支写的是 `recordBoot`。
        // 结果 boot.log 里只有 skip、没有"触发过" ⇒ 用户看到的"这轮没触发"
        // 与"触发了但没留痕"无法区分。两条出口统一走 recordBoot。
        // 2026-11-26：`taskWrote` 已不再参与判定（"每个回合都要报备"），日志里保留它只作诊断用。
        recordBoot('delivery', `steer=YES ${stamp} reason=missing-receipt attempt=${claim.attempt}`);
      } catch (error) {
        if (payload?.signal?.aborted) return;
        recordBoot('delivery', `skip=check-failed turn=${payload?.turn ?? '?'} error=${describeError(error)}`);
        log('warn', '交付前记录确认失败（%s）', describeError(error));
      }
    }));

    // 轮记"拦"档（2026-11-23 用户要求：轮记得有个能拦的档位）。
    //
    // 语义：**本轮没写轮记就不许收尾**。判定不看模型自己说了什么，只看存盘里
    // 有没有 `turn:<刚结束那一轮>` —— 代理层自动 sink 的也算，不必非走工具。
    // 挂在 turn-stopping 上是因为这里能 `agent.steer()` 把话塞回去；
    // 与交付闸门用同一个可靠性补丁（payload 里没有 agent，退回 lastActive）。
    ctx.on('agent/turn-stopping', neverThrow('agent/turn-stopping（轮记拦截）', function (payload) {
      const self = this;
      // 第一行就落盘：先证明"事件到底有没有到"，再谈判定。
      recordBoot('round-note', `stop enter turn=${String(payload?.turn ?? '?')} hasAgent=${payload?.agent !== undefined} hasThis=${self !== undefined}`);
      try {
        // ⚠️ 2026-11-23 独立审计的更正（**推翻**我上一版写的"payload 里没有 agent"）：
        // 真机 boot.log 记到过 `stop enter turn=58 hasAgent=true`，说明 scope-filtered
        // 派发**确实会把 agent 放进 payload**；我从 asar 读到 `dispatch.serial(…, {turn, signal})`
        // 就断言"永远没有 agent"，那一步是**推断，不是实证**，推断错了。
        // 结论修正为：agent 三个来源都可能给，谁给用谁（下面这份顺序保持不变，
        // 只是不再声称"payload 一定是空的"）。真正让闸门不生效的是
        // `storedNotesOf is not defined`（跨闭包），与本条无关。
        const agent = payload?.agent
          ?? self?.agent
          ?? self?.scope?.agent
          ?? self?.scoped
          ?? mainAgents.get(canonicalSessionId(storeCached(MODES_DIR).lastActive ?? ''));
        // 2026-11-24：子代理不写轮记、也不该被轮记闸门拦。
        if (!shouldInjectTo(agent)) {
          recordBoot('round-note', 'stop skip=subagent');
          return;
        }
        const session = stateOf(agent);
        if (session === undefined) {
          recordBoot('round-note', 'stop skip=no-session');
          return;
        }
        // 每个早退都留痕（2026-11-23 第五次"没轮记也不拦"）：
        // 这条闸门过去只有一个"进来了"打点，之后的四个 return 全是无声的，
        // 于是"没拦"和"拦了但没生效"在日志上长得一模一样，只能靠猜。
        const lv = gateLevelOf(session, 'roundNote');
        if (lv !== 'block') {
          recordBoot('round-note', `stop skip=level:${String(lv)}`);
          return;
        }
        const sid = sessionIdOf(session);
        if (sid === '') {
          recordBoot('round-note', 'stop skip=no-sid');
          return;
        }
        const turn = Number.isInteger(payload?.turn)
          ? payload.turn
          : (HOST_TURN_BY_SID.get(canonicalSessionId(sid)) ?? 0);
        if (!Number.isInteger(turn) || turn <= 1) return;
        // 口径必须与 `round_note_write` 完全相同，否则"写得进、拦还拦"。
        const askSid = canonicalSessionId(sid);
        const asked = pickRoundNoteAsk(
          ASK_BY_SID.get(askSid) ?? ASK_BY_SID.get(sid),
          session.lastUserText,
        );
        // ⚠️ 2026-11-25 修（用户实测："轮记设成拦，我没写也没被拦"）。
        //
        // 老写法：`if (!needsRoundNote(asked)) return;` —— 把 `needsRoundNote`
        // 当成了「拦不拦」的豁免。可它的本意只是「这一轮值不值得写」的建议门槛
        // （`NOTE_REQUIRED_ABOVE = 188` 权重字），于是**短消息在拦档下永久放行**。
        // boot.log 实证（2026-11-24 pid=15556）：`stop skip=short len=25 w=47`，
        // 那条消息是「已经重启，确认这个bug真的修复好了」—— 用户认为该拦，实际一条都没拦。
        //
        // 现在的口径：**拦档 = 每一轮都要有轮记**（turn<=1 已在上面放过）。
        // 只有"连原话都取不到"时才跳 —— 那种情况不知道本轮在干什么，逼也逼不出内容。
        if (asked.trim() === '') {
          recordBoot('round-note', 'stop skip=no-ask（取不到本轮原话）');
          return;
        }
        // ── 项目定义（2026-12-03 用户要求；2026-12-04 补「提示」档）──
        //
        // 用户口径：「如果选了拦，那么模型一轮过后不更新这个也是要被拦住要求做的」。
        // 判据：本轮（宿主轮次）**没写过** `project` —— 拦档要拦，提示档只提示。
        // 放在轮记之前判：两件事都缺时先补"我是谁"，再补"这轮干了什么"——
        // 前者一旦过期，后面所有判断都建立在错的自我认知上。
        //
        // ⚠️ 2026-12-04 修：这里原先只有 `=== 'block'` 一条分支，于是档位选
        //    「提示」等于选「关」—— 用户把闸门从拦改成提示后，这条闸门就彻底静默，
        //    而且 boot.log 里一行都不留（"没动作"和"没生效"长得一模一样）。
        //    现在三档都走 `projectDefGateAction`，且每次都记一行 `project-def action=`。
        {
          const defLevel = gateLevelOf(session, 'projectDef');
          const defSid = sessionIdOf(session);
          const defTurn = HOST_TURN_BY_SID.get(canonicalSessionId(defSid)) ?? 0;
          const defEntry = readProjectDefEntry(projectDefsPath(MODES_DIR), defSid);
          const hasDef = defEntry.text !== '';
          // 「本轮更新过没有」两条判据：
          // ① 工具写过 → `projectDefTurn` 记号等于本轮宿主轮次（正常路径）；
          // ② **文件比上次拦截更晚** → 也算写过。为什么需要②：设置页保存、
          //    以及任何不经工具的写入（例如维护脚本）都不会碰内存记号，
          //    只认①会把"刚写完"判成"没写"，遂反复拦、拦到无法收尾。
          const askedAt = Number(session.projectDefAskAt ?? 0);
          const wroteAt = defEntry.at === '' ? Number.NaN : Date.parse(defEntry.at);
          const freshByFile = askedAt > 0 && Number.isFinite(wroteAt) && wroteAt > askedAt;
          const defAction = defSid === ''
            ? 'none'
            : projectDefGateAction({
              level: defLevel,
              markerTurn: session.projectDefTurn,
              hostTurn: defTurn,
              at: defEntry.at,
              askedAt,
            });
          const defLines = [
            '【项目定义】本轮还没更新项目定义，先补上再收尾：调 `round_note_write({ project: "…" })`。',
            '写什么：这个项目**是干什么的**、**每个功能大致怎么做**（每条一句、名字要能认出来，覆盖要全），不写流水账。',
            hasDef ? '内容确实没变，也照原样整条写一遍——保证它不是过期版本。' : '这是第一条，务必把已有功能全部覆盖到。',
          ];
          if (defAction === 'none') {
            recordBoot('project-def',
              `stop action=none level=${String(defLevel)} turn=${turn} hostTurn=${defTurn} has=${hasDef} freshByFile=${freshByFile}`);
          } else if (defAction === 'block') {
            const defClaim = claimAsk(`${defSid}|t${turn}|projectdef-ask`);
            // 记下"什么时候拦的"：下次只要定义文件比这个时刻新，就认它已经补过。
            if (defClaim.ok) session.projectDefAskAt = Date.now();
            recordBoot('project-def',
              `stop action=block turn=${turn} hostTurn=${defTurn} has=${hasDef} claim=${defClaim.ok} freshByFile=${freshByFile}`);
            let steered = false;
            if (defClaim.ok) {
              const defMessage = pluginMessage(
                ['【项目定义 · 拦】' + defLines[0].slice('【项目定义】'.length), ...defLines.slice(1)],
                { summary: '项目定义拦截' },
              );
              if (defMessage !== undefined) {
                agent.steer(defMessage);
                steered = true;
                log('info', '项目定义拦截：已 steer 一条（第 %s 轮）', defTurn);
              }
            }
            // 2026-12-29（原神插件会话 turn 12 实证）：这里原来无条件 return ——
            // 项目定义拦满两次（claim 用尽）后照样退出，下面的「轮记 · 拦」永远走不到
            // （boot.log 里压根没有 `round-note stop turn=12 …` 那一行）。
            // 结果：那一轮轮记没写也没被拦，模型只回思考就收场，用户看到"急停"。
            // 只在**这次确实 steer 了**才 return（一次 stop 只塞一条提醒）；
            // claim 用尽就往下走，让轮记闸门自己判、自己 claim。
            if (steered) return;
          } else {
            // 提示档：**不拦收尾**，只把"该写什么"排进下一次请求的提示队列。
            // 为什么不也 steer：用户把档位从「拦」降到「提示」，就是要"提醒但别挡我收尾"。
            // 走 `queueProxyNotice` 而不是 steer，正是这条语义的实现方式 —— 它进的是
            // 当次请求的 body，不进历史、不产生额外回合。
            const noticeClaim = claimAsk(`${defSid}|t${turn}|projectdef-notice`, 1);
            recordBoot('project-def',
              `stop action=notice turn=${turn} hostTurn=${defTurn} has=${hasDef} claim=${noticeClaim.ok} freshByFile=${freshByFile}`);
            if (noticeClaim.ok) {
              session.projectDefAskAt = Date.now();
              try {
                queueProxyNotice(
                  defSid,
                  ['【项目定义 · 提示】本轮还没更新项目定义。收尾前建议调 `round_note_write({ project: "…" })` 重写一遍。']
                    .concat(defLines.slice(1)).join('\n'),
                );
              } catch { /* 提示排不进队列也不许影响收尾 */ }
            }
          }
        }
        if (!needsRoundNote(asked)) {
          // 仍然留痕：以后想复盘"短消息轮次占比"直接看这行，不必改代码。
          recordBoot('round-note', `stop short-ask-but-block len=${asked.length} w=${weightedLen(asked)}`);
        }
        const stored = storedNotesOf(roundNotesPath(MODES_DIR), sid);
        // 判定必须和写入用的全文键一致；旧键仅在存量 ask 全文精确相等时兼容读取。
        // - 无原话：短消息上面已 return；这里仍兜底轮号，但轮号必须与
        //   round_note_write 的 `hostTurn - 2` 对齐（早先写 8 查 9，必然误拦）。
        // ⚠️ 2026-11-24 19:54 修 —— **这是"拦档从不生效"的真凶**：这行原来写
        // `runtime.hostTurnOf(sid)`，但本钩子注册在 `createRuntime()` **内部**，那时
        // `runtime` 尚未赋值 ⇒ 每条长消息都抛 `ReferenceError: runtime is not defined`，
        // 被下面的 catch 吞掉 ⇒ 拦闸静默失效，看上去只是"没拦我"。
        // boot.log 实证：09:12（turn 75）起每次长消息都是 `stop error runtime is not defined`；
        // 短消息走上面 `skip=short` 提前返回，所以症状是"有时拦有时不拦"的假象。
        // 改法：直接读闭包内的模块级表，与 `hostTurnOf()` 的实现完全一致。
        const hostTurn = HOST_TURN_BY_SID.get(canonicalSessionId(sid)) ?? 0;
        const writeTurn = hostTurn > 2 ? hostTurn - 2 : 0;
        // ⚠️ 判键必须与写入端的三层键一致（速查 `记忆\速查记忆.md:99`）。
        // 写入端 2026-12-04 起分了三层：`ask:<hash>` → `+turn:N` → `+c:<done指纹>`；
        // 这里只算到前两层，第三层用前缀匹配兜（`+c:` 要对 done 做哈希，算不出来）。
        // 少了这一步，症状是**明明写了还每轮拦**，而且日志里 `satisfied=false` 看着一切正常。
        const baseKeys = roundNoteKeysForAsk(asked, writeTurn);
        const legacyKey = asked === '' ? '' : legacyAskKey(asked);
        const legacyNote = legacyKey === '' ? undefined : stored[legacyKey];
        const legacyExact = legacyNote !== undefined
          && normalizeAskText(legacyNote.ask) === normalizeAskText(asked);
        const keys = asked === ''
          ? (writeTurn > 0 ? [`turn:${writeTurn}`] : [])
          : [...baseKeys, ...(legacyExact && legacyKey !== baseKeys[0] ? [legacyKey] : [])];
        const directKey = keys.find((k) => stored[k] !== undefined) ?? '';
        const prefixKey = directKey === '' ? askKeyOfRoundWroteByPrefix(stored, baseKeys) : '';
        const wantKey = directKey !== '' ? directKey : prefixKey;
        const satisfied = wantKey !== '' && stored[wantKey] !== undefined;
        traceRoundNote({
          kind: 'stop', turn, hostTurn, target: writeTurn, level: String(lv),
          askLen: asked.length, ask: asked.slice(0, 120), key: wantKey, satisfied,
        });
        // 自证：这一行能确认"拦闸到底跑没跑、算出来的键是什么"。
        recordBoot('round-note', `stop turn=${turn} hostTurn=${hostTurn} target=${writeTurn} key=${wantKey} satisfied=${satisfied}`);
        if (satisfied) return;
        const askKeyId = `${sid}|t${turn}|note-ask`;
        // 2026-11-25：从「只问一次」改成「最多拦 2 次」——忽略第一次不等于过关。
        const claim = claimAsk(askKeyId);
        if (!claim.ok) {
          recordBoot('round-note', `stop give-up after ${claim.attempt - 1} steers turn=${turn}`);
          return;
        }
        const message = pluginMessage([
          '【轮记 · 拦】这一轮还没写轮记，先补上再收尾：调 `round_note_write`，',
          '`user` = 用户这轮要什么，`done` = 做到哪／关键结论／下一步，各一句。',
          '若你想用的工具不在清单里（被按需披露藏起来了）：先调 `load_tools` 取回来再做，别只想着就停。',
        ], { summary: '轮记拦截' });
        if (message === undefined) return;
        agent.steer(message);
        log('info', '轮记拦截：已 steer 一条（第 %s 轮）', writeTurn || turn);
      } catch (error) {
        // 以前只走 `log('warn')`，而 `log()` 在没有 hostCtx 时直接 return ——
        // 于是"闸门内部抛错"在日志里一个字都没有，看起来就像"啥也没发生"。
        recordBoot('round-note', `stop error ${describeError(error).slice(0, 120)}`);
        log('warn', '轮记拦截失败（%s）', describeError(error));
      }
    }));

    // 单任务工具输出预算（2026-10-25 用户点名“输出预算提醒”）。
    //
    // 只看**输出体积的累计量**（客观），不看内容；超阈值就攒一条提醒，下一步注入一次。
    // 与“强制读速查”一样走 `pending*` 队列：观察点只记账，注入点统一在 pre-step，
    // 这样绝不会出现“监听器里直接塞消息”那种契约风险。
    //
    // ⚠️ **注册顺序不能变**：这段必须放在「学习路径」「速查观察」**之后**。
    // 2026-10-25 踩过：一开始插在前面，`tools/result` 的第 0 个监听器就从“学习路径”变成了它，
    // 而测试（和别人的按序号取监听器的代码）是按索引取的 → 学习路径没被喂 → 记忆闸门整片失效。
    // 教训：**给注册表追加东西，要追加到末尾，别插队**。
    if (config.outputBudgetGate !== 'off' && config.outputBudgetChars > 0) {
      ctx.on('tools/result', neverThrow('tools/result（输出预算）', (exec, result) => {
        const session = stateOf(exec?.agent);
        if (session === undefined) return;
        // 「输出预算」自己的档位：关掉就完全不计账（2026-11-22 接线，之前设置页改了也不生效）
        if (gateLevelOf(session, 'outputBudget') === 'off') return;
        // 账本在**模块级**（跨实例共用）：7 个实例各挂一个监听器，若各记各的，
        // 同一任务的输出会被数 7 遍、提醒也插 7 条。
        const sessionId = sessionIdOf(session);
        if (sessionId === '') return;
        const budget = outputBudgetFor(sessionId);
        if (budget.reminded === true) return;
        let chars = 0;
        try {
          chars = JSON.stringify(result ?? {}).length;
        } catch {
          return;
        }
        budget.chars += chars;
        if (budget.chars < config.outputBudgetChars) return;
        budget.reminded = true;
        const kb = Math.round(budget.chars / 1024);
        budget.notice = [
          `【硬约束提醒】本任务的工具输出累计已约 ${kb}KB（预算 ${Math.round(config.outputBudgetChars / 1024)}KB）。`,
          // 2026-11-25 用户点名改口径：旧文案写的是「先摘要再继续／再决定还能不能做完」，
          // 模型读成了「预算到了就赶紧收口」，于是正当该继续的活儿被草草收掉 ——
          // 现场原话是「已超，我先把改动验一遍就收口」。那是不对的：
          // 预算的意义是**掐掉无端浪费**，不是**逼着提前交差**。
          // 新口径要求先自查浪费/死循环，没有就照常做完。
          '  **这不是"该收口了"的信号**——该做完的事照做，做完比省字重要。',
          '  先自查两件具体的事：',
          '  ① **无端浪费**：同一文件反复整读、同一命令重复跑、本可一次拿全却拆成多次调用；',
          '  ② **死循环**：同一处反复失败重试、每轮都没拿到新信息。',
          '  有，就换更省的取数方式（摘要代替原文、一次调用拿全、先定位再读）；',
          '  没有，就**继续做完**——不要因为看到这条就把任务半途收掉。',
        ].join('\n');
      }));
    }

    // 文件系统观测：write/edit 之外的写入也会经过这里。
    // 这个事件的契约明确写着 “listeners must be synchronous recorders: **throws fail the tool
    // call**” —— 是最必须兜底的一个：这里一抛，用户那次工具调用就白做了。
    ctx.on('fs/observed', neverThrow('fs/observed', (target, observation) => {
      const path = typeof target?.displayPath === 'string' ? target.displayPath : undefined;
      if (path === undefined || observation?.kind !== 'present') return;
      knownPaths.add(normalizePath(path));
    }));

    // 归档提示：往归档根下写了文件，就把“四件套还缺什么”顺手报一次。
    //
    // 这里**不套** neverThrow 外层兜底：`tools/*` 的契约明确承诺
    // “listener failures resolve as materialized error results”（异常会被物化成
    // 该次工具调用的错误结果，不会打死整轮），而瞎返回一个非法 decision 反而更危险。
    // 所以只做内部 try/catch：保住已经拿到的 decision，出问题就不附加。
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      const decision = await next();
      try {
        const toolName = typeof exec?.name === 'string' ? exec.name : '';
        if (!isWriteTool(toolName)) return decision;
        const session = stateOf(exec.agent);
        if (session === undefined || session.production === false) return decision;
        const now = Date.now();
        if (session.noticeSent && now - (lastNoticeAt.get(exec.agent) ?? 0) < config.notifyIntervalMs) return decision;
        // 「记忆四件套」自己的档位：关掉就完全不提（2026-11-22 接线，之前只有 config 路径、无开关）
        if (gateLevelOf(session, 'memory') === 'off') return decision;
        const paths = collectArgumentPaths(exec.arguments, config.pathArgumentKeys);
        if (!paths.some((path) => matchArchiveRoot(path, rootsOf(session)) !== undefined)) return decision;
        const gapText = memoryGapNotice(config, session);
        if (gapText === '') return decision;
        const gapSid = canonicalSessionId(sessionIdOf(session));
        if (gapSid !== '' && INJECT_MAIN_SIDS.has(gapSid) && preferProxyNoise(config, session)) {
          // 2026-12-23：非拦截提醒走当次请求的 proxy 注入，不再以 role=user 沉淀进历史。
          lastNoticeAt.set(exec.agent, now);
          session.noticeSent = true;
          queueProxyNotice(gapSid, gapText);
          recordBoot('noise-queue', `${gapSid.slice(0, 8)} 归档提示 → 当次请求（不进历史）`);
          return decision;
        }
        const notice = pluginMessage([gapText]);
        if (notice === undefined) return decision;
        lastNoticeAt.set(exec.agent, now);
        session.noticeSent = true;
        return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), notice] };
      } catch (error) {
        log('warn', '归档提示出错，本次不附加（%s）', describeError(error));
        return decision;
      }
    });

    // **edit 失败因“没先读” → 立刻给一步**（2026-10-26 用户第 2 条）。
    //
    // 为什么不写进常驻提示：`file has not been read` 是**宿主自己在拦**，也就是说
    // “必须先读”早就强制了；模型反复撞墙不是“不知道”，是**执行时没查**。
    // 再写一遍等于第 4 次说同样的话（这正是注入噪声的来源）。
    // 真正有用的是**失败当刻给下一步**：只在失败时花 token，正常会话 0 条。
    ctx.on('tools/result', neverThrow('tools/result（edit 未先读的补救提示）', (exec, result) => {
      if (result?.isError !== true) return;
      const toolName = typeof exec?.name === 'string' ? exec.name : '';
      if (toolName !== 'edit' && toolName !== 'write') return;
      let text = '';
      try {
        text = JSON.stringify(result ?? {});
      } catch {
        return;
      }
      // 宿主原文形如：file has not been read / 文件尚未读取
      if (!/has not been read|not been read|尚未读取|还没读过/i.test(text)) return;
      const session = stateOf(exec?.agent);
      if (session === undefined) return;
      const path = collectArgumentPaths(exec.arguments, config.pathArgumentKeys)[0] ?? '(目标文件)';
      if (!isFirstInjection(sessionIdOf(session), `edit-needs-read:${normalizePath(path)}`)) return;
      session.pendingEditHint = [
        `【提示】刚才 edit 失败是因为**没先读** \`${String(path).split(/[\\/]/).pop() ?? path}\`（宿主强制要求先读才能改）。`,
        '  下一步别直接重试，也别换写法绕过：先 `read` 那个文件**目标区域**（`offset`+`limit` 取 ±30 行即可），',
        '  再按读到的原文重试 `edit`。若这个文件很大，用 `quick_ref_read(scope:"files")` 定位到要改的那几行再读 ——',
        '  **不一定适用所有情况，自己判断**：只要你能确定 `old_string` 与磁盘上完全一致，也可以直接重试。',
      ].join('\n');
    }));

    ctx.on('tools/post-execute', async (exec, _result, next) => {
      const decision = await next();
      // 交付（present）之后**软提醒一句**：开关关着时只提一嘴；开着时前面 guard 已经拦过一次了。
      // 走 additionalContexts 而不是注入消息：它跟着**本次工具结果**进上下文，不额外占一条历史消息。
      try {
        const toolName = typeof exec?.name === 'string' ? exec.name : '';
        if (toolName !== DELIVER_TOOL) return decision;
        const session = stateOf(exec.agent);
        if (session === undefined || session.production === false) return decision;
        if (productionFor(sessionIdOf(session)) === false) return decision;
        const key = `${sessionIdOf(session)}|${session.quickRefTaskKey ?? ''}|deliver-note`;
        const first = isFirstInjection(sessionIdOf(session), key);
        if (!first) return decision;
        const line = forcedForSession(session)
          ? '【硬约束 · 交付已放行】刚才那次交付前的记录检查你确认过了；如果还有没落盘的记录（速查指针／详解），现在补上。'
          : '【硬约束 · 交付后自查】这次改动有没有该记而没记的？按记录规范检查：速查一行指针／新功能落成 '
            + '`记忆\\功能详解\\大类\\叶子.md`／错进入错题本／通用动作进铁律本。**没有就继续，不用回话。**';
        const selfSid = canonicalSessionId(sessionIdOf(session));
        if (selfSid !== '' && INJECT_MAIN_SIDS.has(selfSid) && preferProxyNoise(config, session)) {
          queueProxyNotice(selfSid, line);
          recordBoot('noise-queue', `${selfSid.slice(0, 8)} 交付后自查 → 当次请求（不进历史）`);
          return decision;
        }
        const notice = pluginMessage([line]);
        if (notice === undefined) return decision;
        return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), notice] };
      } catch (error) {
        log('warn', '交付后自查提示出错，本次不附加（%s）', describeError(error));
        return decision;
      }
    });

    // **裁剪留痕**（2026-11-02，借鉴 lean 预设时补的、但它没做的一件事）：
    // 上游 `dsh-compaction-tool-result-pruner` 把超长工具结果截成「头 ＋ 标记 ＋ 尾」，
    // 中段**直接丢掉且不提示**。后果：模型以为自己看到了全部，目标可能在丢掉的中段里。
    //
    // ⚠️ **判据不能靠文本包含标记**（2026-11-02 当天就踩了，见错题本第 64 条）：
    //    第一版用 `JSON.stringify(result).includes('...pruned...')`，
    //    结果任何**提到这个词**的输出都会误报 —— 包括本项目速查里那行命中行、
    //    以及 `read` 上游 pruner 源码的那次（源码里就有 `PRUNE_MARKER` 常量）。
    //    两次假警报都发生在“文档/源码里提到裁剪”时，不是真的被裁剪。
    //
    // ✅ 真正的信号是 pruner 自己 append 的结构化事件（查过源码
    //    `dsh-compaction-tool-result-pruner/lib/index.js` 的 `pruneSession`）：
    //      `session.append("compaction/prune", { shadowedRange, shadowedSeqs, shadowedTokenCount })`
    //    每裁掉一条就发一个，且**带着真实的 token 数**。走 `session/event` 监听即可。
    // ⚠️ 注册位置：追加在 `session/event` 注册表末尾（前面的监听器有按索引取的用例）。
    ctx.on('session/event', neverThrow('session/event（裁剪留痕）', (session, event) => {
      try {
        if (event?.type !== 'compaction/prune') return;
        const agent = mainAgents.get(canonicalSessionId(session?.id));
        const state = agent === undefined ? undefined : stateOf(agent);
        if (state === undefined || state.production === false) return;
        if (typeof state.pendingCorrection === 'string' && state.pendingCorrection !== '') return;
        const tokens = Number(event?.data?.shadowedTokenCount);
        const tail = Number.isFinite(tokens) && tokens > 0 ? `（约 ${Math.round(tokens)} token）` : '';
        // 同一会话只在**第一次**裁剪时说明做法；之后不再重复占位（这是方法论，不是每次都需要的警报）。
        if (!isFirstInjection(sessionIdOf(state), 'prune-trace')) return;
        state.pendingCorrection = [
          `【提示】刚才有工具结果**被裁剪过**${tail}（超长结果只留头尾，中段丢了，且界面不会提示）。`,
          '  如果你要找的东西可能落在那一段里：**把输出重定向到文件再按片段读**',
          '  （`... > out.log` 然后 `read` 那个文件，可配 `offset`/`limit`），或把命令本身收窄',
          '  （`grep` / `| head -40` / 加过滤条件）。别对着被裁过的结果猜。',
        ].join('\n');
      } catch {
        // 留痕失败不影响工具结果本身
      }
    }));

    // **读取提示（B，2026-11-02）**
    //
    // 起因（实测）：本会话 1954 步里 `read` 一家吃掉 6.04 亿 token，占工具结果的 63.8%；
    // `lib/apply.js` 被读 178 次，而**完全同参数的重复读只有 4.2%** —— 说明贵的不是“重复读同一段”，
    // 而是“改动导致反复重读同一文件的不同片段”。所以提示的目标不是“别重复”，而是：
    // **同一段刚读过、文件又没被改过 → 你已经有了，别为它再花一次往返。**
    //
    // 判据全部用结构化信号（铁律 84/88），不猜内容：
    //   · 读：工具名 `read` + 参数有 `file_path`（按**参数形状**判，不看工具名白名单）
    //   · 写：`edit` / `write`（同样是参数形状：有 `file_path` 且有 old/new 或 content）
    //   · 失效：本会话对同一路径发生过写 → 该路径所有读记录清空
    //
    // ⚠️ 用户要求“做好观察一轮，防止副作用”，所以这里的设计是**只提醒、绝不拦截**，
    //    且同一文件**每个会话只提醒一次**（否则会变成新的噪声源）。
    ctx.on('tools/result', neverThrow('tools/result（读取提示）', (exec, result) => {
      try {
        const session = stateOf(exec?.agent);
        if (session === undefined || session.production === false) return;
        const args = exec?.arguments;
        if (!isPlainObject(args)) return;
        const path = typeof args.file_path === 'string' ? args.file_path : undefined;
        if (path === undefined || path === '') return;
        const key = normalizePath(path);
        if (typeof session.readHistory !== 'object' || session.readHistory === null) session.readHistory = {};

        // ① 写操作 → 该文件读记录作废（内容变了，之前读到的已经不准）
        //    2026-11-02（① 情境注入）：不打 delete，改成**留下 stale 标记** ——
        //    这样下次要改同一文件时，事前提醒能说“你读的是旧内容，先重读”，
        //    而不是等 `old_string` 不匹配再补救。读一次就会覆盖掉这个标记。
        const wrote = toolNameIsWriteLike(exec?.name, args);
        if (wrote) {
          const prev = session.readHistory[key];
          session.readHistory[key] = { stale: true, at: Date.now(), hadRead: prev !== undefined };
          return;
        }

        // ② 读操作 → 看这段是否已经读过
        const isRead = String(exec?.name ?? '') === config.readWindowTool;
        if (!isRead) return;
        if (result?.isError === true) return; // 读失败不算“已经有了”
        const offset = Number.isFinite(Number(args.offset)) ? Number(args.offset) : 1;
        const limit = Number.isFinite(Number(args.limit)) ? Number(args.limit) : undefined;
        const last = session.readHistory[key];
        if (last !== undefined && last.offset === offset && last.limit === limit) {
          // 完全同参重复读：只在第一次发生时提醒一次
          if (!isFirstInjection(sessionIdOf(session), `readdup:${key}`)) return;
          const span = limit === undefined ? `从第 ${offset} 行起` : `第 ${offset}~${offset + limit - 1} 行`;
          session.pendingReadHint = [
            `【提示】\`${path.split(/[\\/]/).pop()}\` 的**同一段**（${span}）你刚才已经读过，内容没变过。`,
            '  如果你只是要找某个东西：用 `quick_ref_read(scope:"files")` 定位行号，再 `read` 那一小段；',
            '  如果你要的是别处：换成具体的 `offset`，别从头再读一遍。',
          ].join('\n');
          return;
        }
        session.readHistory[key] = { offset, limit, at: Date.now() };
      } catch {
        // 读取提示本身失败不影响工具结果
      }
    }));

  }

  /** 这个调用是不是“写”（按参数形状判，不看工具名白名单 —— 铁律 84）。 */
  function toolNameIsWriteLike(toolName, args) {
    if (!isPlainObject(args)) return false;
    const hasPath = typeof args.file_path === 'string' && args.file_path !== '';
    if (!hasPath) return false;
    // write：content；edit：old_string + new_string（也兼容 replace/patch 风格）
    const hasContent = typeof args.content === 'string';
    const hasEditPair = typeof args.old_string === 'string' || typeof args.new_string === 'string';
    if (!hasContent && !hasEditPair) return false;
    const name = String(toolName ?? '');
    // 按形状已能定性（有路径 + 有内容/替换对），名字只用于排除读类工具
    return name !== config.readWindowTool;
  }

  /** 组装事后巡检提示（同一条 assistant 消息只提示一次）。 */
  function collectInspectionNotices(session, entered, proposed) {
    const notices = [];
    const seenIds = inspected.get(session.agent) ?? new Set();
    inspected.set(session.agent, seenIds);
    for (const message of [...entered, ...proposed]) {
      if (message?.role !== 'assistant' || typeof message.id !== 'string') continue;
      if (seenIds.has(message.id)) continue;
      seenIds.add(message.id);
      const text = messageText(message);
      if (text.trim() === '') continue;
      const findings = inspectOutput(text, { requireOptions: needsOptions(text) && !hasOptionList(text) });
      if (findings.length === 0) continue;
      notices.push(formatFindings(findings));
    }
    return notices;
  }

  /**
   * 第 6 条（不确定必须标注）的提醒 —— **只在快出结果的这一步给**。
   *
   * 2026-10-23 小夕的原话：「这个不该在对话开始时注入，而是要在对话快出结果时注入」。
   * 开场那一段离真正写结论差着几十步，读到后面早忘了；而这一条的本事恰恰只在
   * "正要下结论"那一刻有用。
   *
   * 「快出结果」怎么认：pre-step 的 messages 里，最后一条**不再是真实用户消息**，
   * 就说明这一轮已经动过手、眼下这一步很可能就是收束那一步。反之（最后一条还是用户刚说完）
   * 就还没动手，这时候提醒等于又把话说在开头，一律不插。
   *
   * ⚠️ 每轮只提醒一次：`session.hedgeReminderSent` 在给出后置真，遇到新的用户消息置空。
   * 不这么做的话，一轮里每步都插一遍，反而把真正的工具结果挤没了。
   */
  function hedgeReminder(messages, session) {
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    const last = messages[messages.length - 1];
    if (isRealUser(last)) {
      // 新的一轮：用户刚说完，还没动手
      session.hedgeReminderSent = false;
      return undefined;
    }
    if (session.hedgeReminderSent === true) return undefined;
    session.hedgeReminderSent = true;
    // 首次给全文；同一会话里**第二次起只给一行**（2026-10-26 注入克制）。
    // 实测：这条在一个会话里注入了 24 次、每次 271 字符 —— 同一规则的重复说明没有信息增益。
    if (!isFirstInjection(sessionIdOf(session), 'hedge-rule-6')) {
      return '【硬约束 · 第 6 条仍有效】没查证的判断，在**说出结论的那一句里**标“不一定准确／瞎猜的／暂时不知晓”；事实与推断分开写。';
    }
    return [
      '【硬约束 · 现在就要用】第 6 条（不确定必须标注）：' + IRON_RULE_LINES[HEDGE_RULE_INDEX],
      '这条只在「马上要出结论」时提醒一次：接下来的结论里，凡是没查证过的判断，就在**那句话里**当场标'
        + '“不一定准确／瞎猜的／暂时不知晓”；查证过的与顺着推的分开写，不要混成一句“应该会”。',
    ].join('\n');
  }
  /**
   * 反编译／逆向类任务的**按需**提示（2026-10-26 用户第 3 条）。
   *
   * 为什么按需而不是常驻：只有这类任务才涉及，常驻等于让 99% 的会话白背一条无关规则。
   * 为什么用关键词（用户以前明确否过关键词判据）：这里的词集**很窄且是技术专名**
   * （反编译／反汇编／decompile／javap／cfr／procyon／ilspy／ghidra…），
   * 误报代价只是一句废话，漏报代价是维持现状 —— 两头都便宜，才敢用。
   *
   * 语气刻意写成**建议**：这类活儿千变万化，硬性规定反而会逼着模型走错路。
   *
   * @returns 提示文本，或 `undefined`（不是这类任务／这个会话已经提过）。
   */
  function decompileHint(messages, session) {
    const text = userTextOf(messages);
    if (text === '') return undefined;
    if (!DECOMPILE_PATTERN.test(text)) return undefined;
    if (!isFirstInjection(sessionIdOf(session), 'decompile-hint')) return undefined;
    return [
      '【硬约束提醒 · 仅供参考】你这轮像在做反编译／逆向分析。一个经验（**不一定适用于你的情况，自己斟酌**）：',
      '  别把反编译产物整段灌进上下文。更省且更好用的做法通常是：',
      '  ① 先按**类名／方法签名**定位（`quick_ref_read({keyword:"class X", scope:"files"})` 等），只读命中的那一段；',
      '  ② 需要整体结构时先读**类声明与字段区**（文件头 ~150 行），别一上来读全文件；',
      '  ③ 整包 dump 尤其危险：它会把几十个无关类一起塞进来，反而让你找不到真正要改的那几行。',
    ].join('\n');
  }

  function formatFindings(findings) {
    const lines = ['【硬约束巡检】上一条输出触发了《经验之谈》里的检查项，请在下一步补齐（不必重写已发出的回答）：'];
    for (const finding of findings) {
      if (finding.kind === 'unlabeled-hedge') {
        lines.push(`  - 第 6 条（不确定必须标注）：这句没标注把握 → “${finding.excerpt}”。`
          + '**这条提醒本身就说明违规已经发生**：正确做法是在说出那句话的当刻就标'
          + '“不一定准确／瞎猜的／暂时不知晓”，而不是等事后补。'
          + '请补一句，并从下一句结论起当场标注；事实与推断分开说，别混成一句“应该会”。');
      } else if (finding.kind === 'english-thinking') {
        lines.push(`  - 第 9 条（思考用中文）：出现英文推理句 → “${finding.excerpt}”；后续思考与总结一律用中文（文件名、标识符等固定概念除外）。`);
      } else if (finding.kind === 'missing-options') {
        lines.push('  - 第 5 条（选项要讲清效果）：你在征求用户决定却没列出可选项；请把候选方案与各自效果／代价写成清单，别只报方法名。');
      }
    }
    return lines.join('\n');
  }

  /** 记忆四件套缺哪个。缺项才返回文本；**齐全时返回 undefined**（不再注入，见下）。 */
  function memoryGapNotice(config, session) {
    const root = archiveRootOf(session);
    if (root === undefined) {
      return '【硬约束巡检】尚未确定归档根目录：请在项目归档文件夹下建立记忆四件套，并把原始素材分类归档（经验之谈第 1、2 条）。';
    }
    ensureMemoryHydrated(session);
    const presence = memoryPresence(knownPaths, root, config.memoryFiles);
    const missing = MEMORY_ORDER.filter((key) => presence[key] !== true);
    if (missing.length === 0) {
      // **齐全时不再注入**（2026-10-26 用户要求注入克制）。
      // 实测：这句 48 字符的话在一个会话里被注入 **50 次**（走 30 分钟时间节流）。
      // 它是个“状态说明”，不是操作性提醒 —— 状态说明的正确位置是**系统提示**（每步重算、不进历史），
      // 见 `memoryReadyLine()`；这里返回 undefined 就等于“没什么要说的”。
      return undefined;
    }
    return [
      `【硬约束巡检】归档根 ${root} 下的记忆四件套还缺：`,
      ...missing.map((key) => `  - ${memoryPlaces(root, config.memoryFiles[key])}（${MEMORY_ROLE[key]}）`),
      '上面每一行给的是两个等价位置，放哪一个都算数；速查记忆文件必须排在最前，并在里面置顶标出另外三个本子的位置（经验之谈第 2、3 条）。',
    ].join('\n');
  }

  return {
    config,
    stateOf,
    /**
     * 当前会话的宿主轮号（`turn/start` 给的）。
     *
     * 为什么代理层自己算不出这个数：它看到的是发往 provider 的 messages，里面既有
     * 用户原话也有插件注入的提示，数不清"第几轮"；而宿主每条 `turn/start` 都带准确
     * 的 `turn`。轮记要挂到面板的轮次格子上，就必须用宿主这个数。
     *
     * @param sessionId - 会话 id（任意写法，内部归一化）。
     * @returns 宿主轮号；还没收到 `turn/start` 时返回 0。
     */
    hostTurnOf(sessionId) {
      return HOST_TURN_BY_SID.get(canonicalSessionId(sessionId)) ?? 0;
    },
    /** 某个 agent 的「速查前置」档位（off／notice／block）；读不到档位时返回 undefined。 */
    quickRefLevelOf(agent) {
      return gateLevelOf(stateOf(agent), 'quickRef');
    },
    /**
     * 某个 agent 的「轮记」档位（off／notice／block）。
     *
     * 为什么单独暴露：`projectDefSectionWithWhy()` 是**模块层导出函数**，
     * 它看不见 `createRuntime` 内部的 `gateLevelOf()`。在那里直接写 `gateLevelOf(...)`
     * 会 ReferenceError，而错误被 try/catch 吞成 `threw:…` 一行 —— 段落静默消失。
     * 凡是模块层函数要用档位，一律走 runtime 方法，不要跨作用域直调。
     */
    roundNoteLevelOf(agent) {
      return gateLevelOf(stateOf(agent), 'roundNote');
    },
    /**
     * 某个 agent 的「规划思考流程」档位（off／on）。
     *
     * ⚠️ 2026-12-30 补：这个 getter 以前**根本没有定义**，两处调用都写成
     * `runtime.thinkPlanLevelOf?.(agent) === 'off'` —— 方法不存在 ⇒ `?.` 得 undefined
     * ⇒ `=== 'off'` 恒 false ⇒ 设置页把「规划思考流程」设成「关」毫无效果
     * （真机 821b4a89 会话：thinkPlan=off，统一提示词里仍有 752 字的规划段，trace 写着 plan=on）。
     */
    thinkPlanLevelOf(agent) {
      return gateLevelOf(stateOf(agent), 'thinkPlan');
    },
    /** 某个 agent 的「收尾报备」档位（off／notice／block）；读不到返回 undefined。 */
    deliveryLevelOf(agent) {
      return gateLevelOf(stateOf(agent), 'delivery');
    },
    /** 某个 agent 的「记忆四件套」档位（off／notice）；读不到返回 undefined。 */
    memoryLevelOf(agent) {
      return gateLevelOf(stateOf(agent), 'memory');
    },
    /**
     * 某个 agent 的「项目定义」档位（off／notice／block）。
     *
     * `off` 的语义：这段**不出现**（用户选了「关」，连一句提醒都不给）。
     * 同理见 `roundNoteLevelOf()` 的说明 —— 这是模块层函数唯一能拿到档位的通道。
     */
    projectDefLevelOf(agent) {
      return gateLevelOf(stateOf(agent), 'projectDef');
    },
    /**
     * 某个 agent 的「统一系统提示词」档位（on／off）。
     *
     * 这是给 `system-prompt/assemble` 钩子用的：钩子在 `apply()` 的闭包里，
     * 本身就看得见 `gateLevelOf()`，之所以仍然走 runtime，是为了让
     * **模块层函数**（`selectSectionsForSession` 的调用方若挪出去）也能拿到，
     * 且与其余档位同源，不再各算一套。
     */
    unifiedPromptLevelOf(agent) {
      return gateLevelOf(stateOf(agent), 'unifiedPrompt');
    },
    /** 同上，但先按会话 id 找 agent：健康检查与页面按钮都只有 id，没有 agent 对象。 */
    quickRefLevelOfSession(sessionId) {
      const agent = mainAgents.get(canonicalSessionId(sessionId));
      return agent === undefined ? undefined : gateLevelOf(stateOf(agent), 'quickRef');
    },
    /**
     * 档位总强度（`enforce`）。闸门用它判“软”＝全放行；
     * 健康检查要能解释“为什么挡住/为什么没挡”，所以也暴露一下。
     */
    enforceOfSession(sessionId) {
      const agent = mainAgents.get(canonicalSessionId(sessionId));
      if (agent === undefined) return undefined;
      const eff = levelsOf(stateOf(agent));
      return eff === undefined ? undefined : eff.enforce;
    },
    /** 这一条在某个会话里现在**会不会拦**（档位读不到就按“不拦”，与闸门语义一致）。 */
    gatePassesIn(sessionId, id) {
      const agent = mainAgents.get(canonicalSessionId(sessionId));
      if (agent === undefined) return false;
      return !passes({ agent }, id);
    },
    /** 按会话读取已登记的运行时状态；路由只能通过这个入口访问闭包内的 agent 表。 */
    stateForSession(sessionId) {
      const agent = mainAgents.get(canonicalSessionId(sessionId));
      return agent === undefined ? undefined : stateOf(agent);
    },
    /** 某个 agent 的「删除」档位（off／notice／block）；读不到返回 undefined。 */
    deleteLevelOf(agent) {
      const session = stateOf(agent);
      return session === undefined ? undefined : gateLevelOf(session, 'delete');
    },
    guard,
    installListeners,
    archiveRootOf,
    /**
     * 四件套齐全时返回**一行**状态说明（给系统提示用），否则空串。
     *
     * 为什么放系统提示：它是“状态说明”而不是“提醒动作”，每步重算不进历史，成本≈0；
     * 而以前它是注入消息，实测一个会话被注入 50 次（30 分钟节流造成）。
     */
    memoryReadyLine(session) {
      if (session === undefined) return '';
      const root = archiveRootOf(session);
      if (root === undefined) return '';
      try {
        ensureMemoryHydrated(session);
        const presence = memoryPresence(knownPaths, root, config.memoryFiles);
        if (MEMORY_ORDER.some((key) => presence[key] !== true)) return '';
      } catch {
        return '';
      }
      return '记忆四件套**已就位**（速查＋错题本＋常识本＋铁律本）：每完成一步顺手更新错题本／铁律本，别让经验烂在对话里。';
    },
    rootsOf,
    /**
     * 读取侧的「本会话记忆根」（声明 → 绑定 → 记住表 → claimedRoot → cwd）。
     *
     * 给出它是因为 `delivery_declare` 的落地校验不能用会话 cwd 当根：
     * 2026-12-31 真机，异环会话归档根是 `…\常规\自动钓鱼`，cwd 是 `…\异环mod`；
     * 校验只查 cwd → 写好的叶子被打回三次，模型只好把整套记忆复制进 `工作区\记忆`。
     */
    rootsForRead: (session) => rootsForRead(config, session),
    /** 本会话“该读哪个速查文件”（磁盘上真存在的那一个）；没有则 undefined。 */
    quickRefTargetForIn(agent) {
      const session = stateOf(agent);
      return session === undefined ? undefined : quickRefTargetFor(session);
    },
    /**
     * 按**会话 id** 判这套功能在这个会话里有没有意义。
     *
     * @returns `true`/`false`；会话还没登记时返回 `undefined`（交给配置层兜底）。
     */
    quickRefAvailableBySessionId(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return undefined;
      // 只要有任何实例把这个会话登记成“非生产”，就直接不可用 —— 不必等 agent 表。
      if (productionFor(sessionId) === false) return false;
      const agent = mainAgents.get(canonicalSessionId(sessionId));
      if (agent === undefined) return undefined;
      return this.quickRefAvailableForAgent(agent);
    },
    /**
     * 按 **agent**（＝当前会话）判可用性：**非生产 → 不可用**；生产但归档根下没有速查文件 → 也不可用。
     *
     * @returns `true`/`false`；会话不存在时 `undefined`。
     */
    quickRefAvailableForAgent(agent) {
      const session = stateOf(agent);
      if (session === undefined) return undefined;
      if (productionFor(sessionIdOf(session)) === false) return false;
      return quickRefTargetFor(session) !== undefined;
    },
    /** 这个会话算不算生产（页面按钮据此决定可不可点）。`undefined` = 还没人表态。 */
    productionOfSession(sessionId) {
      return productionFor(sessionId);
    },
    /**
     * **稳定判据**：归档根里到底有没有速查文件。
     *
     * 页面按钮只该看这一条。早先那套掺了"生产模式表态""会话在不在 agent 表里"
     * "会话有没有声明归档根"——这三样随时会变，按钮就会一闪一闪（用户称"发癫"）。
     * 文件在就能点，不在就灰，跟运行时状态无关。
     */
    quickRefAvailableStable(sessionId) {
      // **只认这个会话自己的归档根**（会话声明的优先，其次配置里的第一个）。
      // 早先这里把所有配置里的归档根都试了一遍 —— 那些目录是全局的，
      // 只要任意一个项目有速查文件，**每个会话都跟着亮**，等于没有判据。
      // ⚠️ 不能用 `archiveRootOf(session)`：它内部走 `rootsOf`，
      // 而 `rootsOf` 最后一句是 `for (root of config.archiveRoots) push(root)` ——
      // 把所有全局归档根都塞进去了，于是**任何会话**都能拿到一个带速查文件的根
      //（Downloads 也能点，就是这个原因）。这里只认"属于本会话的"候选。
      let session;
      try {
        session = this.stateForSession(sessionId);
      } catch {
        session = undefined;
      }
      return this.quickRefAvailableInSession(session, sessionId);
    },
    /**
     * 判据的**公共实现**：给定会话状态，看它自己的归档根里有没有速查文件。
     *
     * 抽出来的原因：命令路径手上就有 `agent`（`invocation.agent`），
     * 不该绕回去查 `mainAgents` 表 —— 那张表在"agent 还没建/刚销毁"时会查不到，
     * 于是同一个会话一会儿可用一会儿不可用。
     */
    quickRefAvailableInSession(session, sessionIdHint) {
      if (session === undefined) return false;
      const roots = [];
      const push = (r) => {
        if (typeof r === 'string' && r.trim() !== '' && !roots.includes(r)) roots.push(r);
      };
      const sid = typeof sessionIdHint === 'string' && sessionIdHint !== ''
        ? sessionIdHint
        : sessionIdOf(session);
      try {
        push(session.claimedRoot);
        for (const r of session.declaredRoots ?? []) push(r);
        const cwd = sessionCwdOf(session);
        const bound = boundArchiveRoot(config, { sessionId: sid, cwd });
        if (bound !== undefined) push(bound.root);
        const remembered = storedRoot(loadRootStore(), { sessionId: sid, cwd });
        if (remembered !== undefined) push(remembered.root);
        // 会话自己的工作目录也算：在项目目录里对话，记忆就在那下面
        push(cwd);
      } catch {
        /* 收集失败就只剩已收集到的 */
      }

      for (const root of roots) {
        for (const candidate of memoryCandidates(root, config.memoryFiles.quick)) {
          try {
            if (existsSync(candidate)) return true;
          } catch {
            /* 单个探测失败不影响其它候选 */
          }
        }
      }
      return false;
    },
    /** 有 agent 在手时的稳定判据（命令路径用这个，不查表）。 */
    quickRefAvailableForAgentStable(agent) {
      try {
        const session = stateOf(agent);
        return this.quickRefAvailableInSession(session, sessionIdOf(session));
      } catch {
        return false;
      }
    },
    /** 按配置里的归档根判可用性（拿不到会话时的兜底）。 */
    quickRefAvailableInConfig() {
      for (const root of config.archiveRoots ?? []) {
        for (const candidate of memoryCandidates(root, config.memoryFiles.quick)) {
          try {
            if (existsSync(candidate)) return true;
          } catch {
            // 单个候选探测失败不影响其它候选
          }
        }
      }
      return false;
    },
    snapshot(agent) {
      const session = stateOf(agent);
      if (session === undefined) return undefined;
      ensureMemoryHydrated(session);
      const root = archiveRootOf(session);
      return {
        production: session.production,
        archiveRoot: root ?? null,
        archiveRootSource: (session.declaredRoots?.length ?? 0) > 0 ? 'user message'
          : (boundArchiveRoot(config, { sessionId: sessionIdOf(session), cwd: sessionCwdOf(session) })?.source
            ?? storedRoot(loadRootStore(), { sessionId: sessionIdOf(session), cwd: sessionCwdOf(session) })?.source
            ?? (config.archiveRoots.length > 0 ? 'config.archiveRoots'
              : root === undefined ? null : 'session cwd')),
        gateDenials: session.gateDenials,
        memory: root === undefined ? null : memoryPresence(knownPaths, root, config.memoryFiles),
        memoryFiles: { ...config.memoryFiles },
        // 2026-10-26 找瑕疵：新增的这几条约束以前**在自查里看不到** ——
        // 用户问“我现在受什么约束”时，答案里缺了成本闸门与留档策略。
        cost: {
          readWindow: config.readWindowGate === 'off' ? 'off' : `${config.readWindowTool} 整读 >${Math.round(config.readWindowMaxBytes / 1024)}KiB 且 >${config.readWindowMaxLines} 行 → 拦`,
          outputBudget: config.outputBudgetGate === 'off' ? 'off' : `${config.outputBudgetChars} 字符/任务，超了提醒一次`,
        },
        memoryBackup: {
          marker: config.memoryBackupMarker,
          keep: config.memoryBackupKeep,
          auto: true,
          overflow: '搬进同目录 留档\\（搬走不删）',
        },
        quickRef: {
          gate: config.quickRefGate,
          // 这里在 runtime 对象上（installListeners 作用域外），不能调那边的辅助函数，
          // 直接内联同样的取值逻辑。
          forced: (() => {
            try {
              return quickRefForced(quickRefForcePath(), sessionIdOf(stateOf(agent))) === true;
            } catch {
              return false;
            }
          })(),
        },
        enforcement: config.enforcement,
        requireArchiveRoot: config.requireArchiveRoot,
        taskDetection: config.taskDetection,
        productionConstraints: config.productionConstraints,
        autoChannel: config.autoChannel,
        autoChannelDecided: session.autoChannel ?? null,
        autoChannelFrozen: session.autoChannelFrozen === true,
        autoChannelLabel: session.autoChannelLabel ?? null,
        autoChannelDenials: session.autoChannelDenials,
        intentReason: session.intentReason ?? null,
        intentLabel: session.intentLabel ?? null,
        liveSessions: sessions.size,
        language: {
          gate: config.languageGate,
          scope: config.languageScope,
          strikes: session.languageStrikes,
          correctionsThisTurn: session.languageCorrections,
          hardStops: session.languageHardStops,
          correctionsPerTurn: config.languageCorrectionsPerTurn,
          hardStopAfter: config.languageHardStopAfter,
        },
      };
    },
  };
}

/**
 * 本插件注入消息的**生产者自有 source kind**。
 *
 * 为什么不是 `{ kind: 'plugin', plugin: 'dsh-context-steward' }`：
 * 那是 V3 时代的写法，DSH 的 V4 会话格式把它列为**已退役的 plugin 包装**。
 * 事件落库前的准入校验（`@deepseek-ai/dsh-session-format-v3-to-v4` 的
 * `assertV4MessageSources` / `assertV4SourceRowAdmission`）一旦看见
 * `source.kind === 'plugin'` 就抛：
 *
 *   format v4 message requires a producer-owned source kind
 *
 * 这一抛发生在**事件入库之前**，于是：本轮直接失败、日志里连坏消息都看不见，
 * 而插件每次注入都会重演 —— 会话就“自己死了”。2026-10-11 的事故即此。
 *
 * V4 要求的形状由运行时自己的迁移映射给出（`rewritePluginSource()` →
 * `producerKind()`）：第三方插件 = `` `plugin:${包名}` ``，并且丢掉 `plugin` 字段。
 */
const PRODUCER_KIND = 'plugin:dsh-context-steward';

// 载入即自检：source kind 一旦写错，宁可让**插件装载失败**（一眼可见、且不影响任何会话），
// 也不要它带着坏 kind 跑起来、在每个会话里把整轮打死（见 记忆/专属错题本.md 第 11 条）。
if (typeof PRODUCER_KIND !== 'string' || PRODUCER_KIND.length === 0 || PRODUCER_KIND === 'plugin') {
  throw new Error('dsh-context-steward：PRODUCER_KIND 必须是生产者自有的 source kind（非空，且不能是已退役的 "plugin"）');
}

/**
 * 生成一条“插件来源”的用户消息（注入提示用；必须带 source 才会被识别为系统注入）。
 *
 * 三条硬性约束（每条都对应一次真实事故或审计发现）：
 *   1. **`kind` 钉死在最后**。写成 `{ kind, …extra }` 的话，调用方手滑传进来的 `kind`
 *      就能静默改掉来源；改成空串或 `'plugin'` 都会被宿主准入拒绝、**打死整轮**。
 *      （审计实测：`assertV4RowAdmission` 只拦 `kind === 'plugin'`，
 *      拒绝空 kind 的是更严格的 `assertV4MessageSources` —— 两者都要防。）
 *   2. **`content` 不能为空**：没有文本时返回 `undefined`，由调用方跳过注入。
 *   3. 只放字符串文本块，不放别的块类型（避免下游对未知块的校验差异）。
 *
 * @param texts - 要注入的文本数组（空数组或全是空串时返回 undefined）。
 * @param extra - 附加的 source 字段（**不能**用它改 kind）。
 * @returns 可安全注入的用户消息，或 undefined。
 */
export function pluginMessage(texts, extra = {}) {
    let lines = Array.isArray(texts)
    ? texts.filter((text) => typeof text === 'string' && text.trim() !== '')
    : [];
    if (lines.length === 0) {
    // 2026-12-13：这条日志原来的措辞是「多半是插件内部的调用问题」，但实测 111 轮里它响了 7 次，
    // 全是**正常的条件性跳过**（这一轮没有要找的东西），不是故障 —— 措辞把正常当成了事故，
    // 真出事时反而没人看它。现在把**调用点行号**打出来：是正常跳过，还是这一处算空了，一眼可分。
    let at = '调用点未知';
    try {
      const frame = (new Error().stack ?? '').split('\n')
        .find((line) => line.includes('/lib/') && !line.includes('pluginMessage'));
      const m = frame?.match(/(\w+\.js):(\d+):/);
      if (m) at = `${m[1]}:${m[2]}`;
    } catch { /* 取不到栈就只报跳过本身 */ }
    recordBoot('plugin-message', `本轮没有可注入文本（正常跳过）@ ${at}`);
      return undefined;
    }
    // 单一生产口：插件落进历史的每条消息都带稳定 ACK 前缀。代理层看不到 source.kind，
    // 它靠这段文字认合成消息；只给「文本判据本来也认不出」的漏网文案补，不重复污染已有【标题】。
    if (!isInjectedPromptText(lines[0])) lines = [`${NO_ACK_PREFIX}\n\n${lines[0]}`, ...lines.slice(1)];
    // 2026-12-23：wire 上没有 source.kind，role 仍是 user；至少给模型一句明示，
    // 别让拦截/提醒被当成"用户刚说了这些"（关卡必须保留，但身份要写清）。
    else if (!/本条无需回应|不是用户发言/.test(lines[0])) {
      lines = [`${lines[0]}\n（系统提醒 · 插件自动注入，不是用户发言）`, ...lines.slice(1)];
    }
    return createUserMessage({
    content: lines.map((text) => ({ type: 'text', text })),
    source: { form: 'notice', summary: '硬约束巡检', ...extra, kind: PRODUCER_KIND },
  });
}

/**
 * 把一条注入消息安全地追加进消息数组：空注入（undefined）直接跳过。
 *
 * @param messages - 原消息数组。
 * @param message - `pluginMessage` 的结果，可能是 undefined。
 * @returns 新数组（不修改入参）。
 */
function appendInjection(messages, message) {
  const list = Array.isArray(messages) ? messages : [];
  return message === undefined ? list : [...list, message];
}

/** 目录部分（保留原始分隔符风格）。 */
function dirOf(path) {
  const index = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  return index <= 0 ? path : path.slice(0, index);
}

/** 去掉扩展名的文件名。 */
function stemOf(fileName) {
  return fileName.replace(/\.[^.]+$/, '');
}

/** 时间戳（YYYYMMDD-HHmmss）。 */
function stamp(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * 手动切换工具的名字。`switch_channel` 是自动硬切换的逃生门，guard 里必须放行。
 */
const CHANNEL_TOOL_NAME = 'switch_channel';
/** `load_tools` 的单例 owner（多实例 apply 时防重复注册把工具弄成不可见）。 */
let DISCLOSURE_TOOL_OWNER;

/** 注册过 `/quickref` 命令的上下文（幂等守卫，理由同 `INSPECT_TOOL_OWNER`）。 */
let COMMAND_OWNER;

/**
 * 本次运行中「磁盘已接管、但宿主内存仍是旧 baseURL」的 provider 名单。
 *
 * 为什么需要它：宿主在启动时把 provider 定义读进内存，之后插件改磁盘文件
 * **不会**让它重读。于是新分组第一次接管的那个进程里，宿主还在直连上游
 * —— 用户看到的现象是「接管了但没折叠／以为自动适配没修好」。
 * 重启一次才会用上代理。这份名单就是把「还需要重启」这件事变成看得见的东西。
 * 重启后自然为空（因为那时磁盘与内存一致了）。
 */
let PENDING_HOST_RESTART = [];

/** 注册过「速查开关」HTTP 路由的上下文（幂等守卫：路由重复注册会直接抛错）。 */
let QUICKREF_ROUTE_OWNER;
/** /worker 路由的卸载函数（模块级持有；2026-11-27 曾误写成函数内的 disposers，导致注册收尾抛错）。 */
const WORKER_ROUTE_DISPOSERS = [];

/** 页面按钮用的 HTTP 前缀（客户端 `src/client.js` 里也是这个值）。 */
const QUICKREF_ROUTE = '/dsh-context-steward-quickref';
/**
 * 从 profile 配置里读出**所有供应商的所有模型**。
 *
 * 为什么不问运行时：`ctx.llm.listModels()` 在本插件这个上下文里拿不到
 * （跟 contextFold 那次同病），退到代理又只剩当前那一家。
 * 而 `llm-pi-ai` 的 config 里本来就写全了：providers → models → reasoningEfforts。
 * 用 `createRequire` 借 profile 自己的 `yaml`（插件部署在它的 node_modules 下，能解析到），
 * 解析失败就返回空，由调用方退回别的来源。
 */
function readModelsFromProfiles() {
  const root = join(homedir(), '.dsh', 'profiles');
  if (!existsSync(root)) return [];
  for (const name of readdirSync(root)) {
    const pkg = join(root, name, 'package.json');
    const patch = join(root, name, 'cordis.patch.yml');
    if (!existsSync(pkg) || !existsSync(patch)) continue;
    try {
      const yaml = createRequire(pkg)('yaml');
      const doc = yaml.parse(readFileSync(patch, 'utf8'));
      let providers = null;
      const walk = (node, depth) => {
        if (providers !== null || node === null || typeof node !== 'object' || depth > 8) return;
        if (node.name === '@deepseek-ai/dsh-llm-pi-ai' && node.config?.providers) {
          providers = node.config.providers;
          return;
        }
        for (const value of Object.values(node)) walk(value, depth + 1);
      };
      walk(doc, 0);
      if (providers === null) continue;

      const out = [];
      for (const [pid, pv] of Object.entries(providers)) {
        if (pv === null || typeof pv !== 'object') continue;
        const list = Array.isArray(pv.models) ? pv.models : [];
        for (const m of list) {
          const id = typeof m?.id === 'string' ? m.id : '';
          if (id === '') continue;
          out.push({
            provider: pid,
            providerName: typeof pv.displayName === 'string' ? pv.displayName : pid,
            id,
            name: typeof m?.name === 'string' && m.name !== '' ? m.name : id,
            // 思考档位在 reasoningEfforts 的键上（值可能是 null，键才是档位名）
            efforts: m?.reasoningEfforts && typeof m.reasoningEfforts === 'object'
              ? Object.keys(m.reasoningEfforts)
              : [],
          });
        }
      }
      if (out.length > 0) return out;
    } catch {
      /* 这个 profile 读不了就看下一个 */
    }
  }
  return [];
}

/** 档位/强度接口：设置页那一栏读写，按会话存。 */
const MODES_ROUTE = '/dsh-context-steward-settings';
let RESTART_TOOL_OWNER;

/** `/quickref` 命令的用法说明（`/quickref` 不带参数时原样回给用户）。 */
const QUICKREF_USAGE = [
  '用法：',
  '  /quickref on      打开“强制读速查”：没读速查之前不许动手（只读与思考照常）',
  '  /quickref off     关掉',
  '  /quickref toggle  反过来（页面按钮用的就是它）',
  '  /quickref status  看现在是开还是关',
].join('\n');

/**
 * 状态行：给**机器**读的一行（客户端按钮靠它判断现在开没开）。
 *
 * 为什么要一个固定标记：客户端只能从命令返回的文本里取信息，
 * 靠中文句子里的“开／关”两个字去猜太脆 —— 一句话改个措辞按钮就失灵了。
 */
function quickRefStateLine(on) {
  return `【状态】${on ? '开' : '关'}`;
}

/**
 * 可用性行：给**机器**读。没有速查文件可读的会话，这个开关不该可点。
 *
 * 客户端靠这两行决定外观：`【状态】开/关` 决定金色/白色，`【可用】是/否` 决定能不能点。
 */
function quickRefAvailabilityLine(available) {
  return `【可用】${available ? '是' : '否'}`;
}

/**
 * 注册 `/quickref` 命令：**用户**手动开关“强制读速查”。
 *
 * 为什么是命令而不是配置项：本插件挂在 agent preset 里，注册不了 settings 命名空间
 * （设置页不会出现它的配置卡），所以只能自己造一个入口。
 * 命令是唯一真相来源；页面上那个按钮（客户端 bundle）只是转发这条命令的遥控器。
 *
 * @param ctx - 插件上下文（需要 `ctx.commands`）。
 * @param config - 归一化配置（只用于报告哪些档位下不生效）。
 */
export function registerQuickRefCommand(ctx, config, runtime) {
  const commands = ctx?.commands;
  if (commands === undefined || commands === null || typeof commands.register !== 'function') {
    throw new Error('宿主没有提供 commands 服务（ctx.commands.register 不可用）');
  }

  /**
   * 这个开关在**本次调用所在的会话**里到底有没有意义？
   *
   * 判据：该会话归档根下磁盘上真的存在速查文件。有＝这套功能在这里是活的（可开关）；
   * 没有＝点了也没东西可读，那才不可用。**不看实例的 productionConstraints** ——
   * 那是实例档位，不等于用户所选卡片的语义（"生产·自动切换"的实例恰好是 false）。
   * 也不看会话的生产表态：页面按钮只看文件，命令必须同口径，不能一个亮一个灰。
   */
  /**
   * 命令路径拿"本会话的开关状态"。
   *
   * 这个函数在模块级（`registerQuickRefCommand` 里），拿不到闭包内的辅助函数，
   * 所以走 `runtime.stateOf`（对外暴露的那个）。
   */
  function quickRefForcedForInvocation(invocation) {
    try {
      const agent = invocation?.agent;
      if (agent === undefined) return false;
      const sid = sessionIdOf(runtime.stateOf(agent));
      return quickRefForced(quickRefForcePath(), sid) === true;
    } catch {
      return false;
    }
  }

  function quickRefSessionIdForInvocation(invocation) {
    try {
      const agent = invocation?.agent;
      return agent === undefined ? '' : sessionIdOf(runtime.stateOf(agent));
    } catch {
      return '';
    }
  }

  function quickRefAvailableFor(invocation) {
    // 与 HTTP 路由那一侧**同一口径**：只认本会话归档根里有没有速查文件，
    // 判不出来一律当不可用。早先这里探测失败会退回"配置里的归档根"，
    // 而那是全局的 —— 任意项目有速查文件，所有会话的命令都跟着放行。
    //
    // ⚠️ 绝不能用 `config.productionConstraints === false` 判非生产 ——
    // "生产·自动切换"这张卡片的实例恰好也是 false，但它**是生产会话**。
    // 要判就判**会话级**的 `productionOfSession(sid)`（由 session/event 登记）。
    // 但页面按钮那一侧本就只看文件、不看生产，所以这里也以文件为准：
    // 命令与按钮口径必须一致，不能一个亮一个灰。
    try {
      const agent = invocation?.agent;
      if (runtime !== undefined && agent !== undefined && typeof runtime.quickRefAvailableForAgentStable === 'function') {
        // 手上有 agent 就直接用，不查 mainAgents 表（那张表在 agent 刚建/刚销毁时会查不到）
        return runtime.quickRefAvailableForAgentStable(agent) === true;
      }
    } catch {
      /* 探测异常按不可用处理 */
    }
    return false;
  }
  commands.register({
    definitionId: 'dsh-context-steward:quickref',
    name: 'quickref',
    description: '开关“强制读速查”：打开后，没读速查记忆之前不许动手（归档根下有速查记忆的会话可用）',
    input: { hint: '[on|off|status]' },
    handler: (invocation) => {
      const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim().toLowerCase() : '';
      // 能用不能用，**按本次调用所在的会话**判断，而不是按“谁抢到了命令注册”。
      //
      // 2026-10-25 真机翻车现场：`/quickref` 只由**第一个**注册命令的实例提供（`COMMAND_OWNER`），
      // 而“生产·自动切换”这张卡片的实例恰好带 `productionConstraints: false`
      // （它只负责自动通道），于是用户明明选的是生产卡片，界面却回“非生产模式不可用”。
      // 正确口径：**这个会话的归档根下到底有没有速查文件** ——
      // 有＝这套功能在这里是活的，可开关；没有＝点了也没东西可读，才不可用。
      const available = quickRefAvailableFor(invocation);

      if (raw === '' || raw === 'status') {
        const on = quickRefForcedForInvocation(invocation) && available;
        return {
          kind: 'success',
          text: [
            quickRefStateLine(on),
            quickRefAvailabilityLine(available),
            available
              ? (on
                ? '“强制读速查”现在是**开**：没读速查之前，写文件／执行命令／跑代码都会被拦下（只读与思考放行）。'
                : '“强制读速查”现在是**关**：只提醒、不拦工具调用。点页面上的放大镜（或 `/quickref on`）即可打开强制。')
              : '当前会话的归档根下**没有速查记忆文件**，没有东西可读，所以这个开关在这里没有意义（先建起速查记忆，或把归档根指到项目目录）。',
            `  开关文件：${quickRefForcePath()}`,
            QUICKREF_USAGE,
          ].join('\n'),
        };
      }
      if (raw === 'on' || raw === 'off' || raw === 'toggle') {
        // 没有速查文件时一律拒绝（连 off 也拒绝），免得留下“我能控制它”的错觉。
        if (!available) {
          return {
            kind: 'error',
            text: [
              quickRefStateLine(false),
              quickRefAvailabilityLine(false),
              '当前会话的归档根下没有速查记忆文件，这个开关在这里没有意义——先建起速查记忆（或让归档根指向项目目录）再试。',
            ].join('\n'),
          };
        }
        const want = raw === 'toggle' ? quickRefForcedForInvocation(invocation) !== true : raw === 'on';
        const changed = saveQuickRefForce(want, quickRefForcePath(), quickRefSessionIdForInvocation(invocation));
        const notes = [quickRefStateLine(want), quickRefAvailabilityLine(true)];
        if (want) {
          notes.push('已打开：“这个任务里读过的”才算数，换新任务后要重新读一遍。');
        } else {
          notes.push('已关闭：只提醒、不拦工具调用。');
        }
        if (config?.quickRefGate === 'off' && want) {
          notes.push('⚠️ 注意：`quickRefGate` 是 off，所以连“提醒”也不会插，只有拦截生效。');
        }
        if (changed !== true) notes.push('（状态本来就是它，没有重复写盘。）');
        return { kind: 'success', text: notes.join('\n') };
      }
      return { kind: 'error', text: `没看懂 \`${raw}\`。\n${QUICKREF_USAGE}` };
    },
  });
}

/**
 * 注册页面按钮用的两条小路由（**纯 JSON，不产生任何对话内容**）。
 *
 * 为什么不用 `/quickref` 命令：`ctx.remote.commands.execute` 会把它当作一次命令调用
 * **写进对话**（用户截图里那几条 `quickref ·【状态】…` 就是它）。按钮要的是“点一下只变色”，
 * 不该在会话里留痕，所以给它一条自己的 HTTP 通道：
 *
 *   GET  /dsh-context-steward-quickref/state?session=<id>   → { on, available }
 *   POST /dsh-context-steward-quickref/set                  → body { on } 或 { toggle: true }
 *
 * 安全性：路由由宿主 webServer 提供，只在本机监听；只读写那个开关文件，
 * 不碰任何会话内容，也不接受任意路径。
 *
 * @param ctx - 插件上下文（需要 `webServer`）。
 * @param config - 归一化配置。
 * @param runtime - 运行时对象（用来按会话判断“有没有速查可读”）。
 */
export function registerQuickRefRoutes(ctx, config, runtime) {
  const webServer = ctx?.webServer;
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    throw new Error('宿主没有提供 webServer 服务');
  }

  const reply = (res, status, payload) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  };

  const readBody = async (req) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      // 这个接口只收一个小 JSON，超过 4 KB 一律拒收（别给本机留个内存放大器）。
      if (size > 4096) return undefined;
      chunks.push(chunk);
    }
    if (chunks.length === 0) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return parsed !== null && typeof parsed === 'object' ? parsed : {};
    } catch {
      return undefined;
    }
  };

  /**
   * 会话可用性。
   *
   * 带会话参数时**只认会话自己的结论**：`quickRefAvailableBySessionId` 返回
   * undefined 表示"还没登记 / 判不出来"，这时一律当不可用。
   * 早先这里是"判不出来就退回配置里的归档根"，结果在多工作区下误亮：
   * 配置指向的目录有速查文件，别的会话就跟着被点亮，但那个会话根本没有文件可读。
   * 宁可在极少数情况下灰着（用户点一下就知道），也不要让人以为功能生效了。
   */
  const availableFor = (sessionId) => {
    try {
      // 只认"文件在不在"。不再掺生产表态 / agent 表 —— 那些会让按钮闪。
      return runtime.quickRefAvailableStable(sessionId) === true;
    } catch {
      return false;
    }
  };

  const disposers = [];

  // ── 档位 / 强度：按会话存储，给设置页那一栏读写 ──
  //
  // 为什么不让设置页直接读配置：`configForms` 是**全局**设置文档，表达不了
  // "每个对话各有一套"。这里用插件自己的 JSON，键是 sessionId。
  // "当前会话"由模型请求那一侧记录（见 registerSessionTap），设置页读 lastActive。

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/state`,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const store = storeCached(MODES_DIR);
      // 认请求点名的会话。只看 lastActive 的话，读和写都在猜同一个值，
      // 那个值一错就两边全错（2026-11-22 实测：改完读不到）。
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const asked = canonicalSessionId(url.searchParams.get('session') ?? '');
      const sessionId = asked !== '' ? asked : canonicalSessionId(store.lastActive);
      // 留痕（2026-11-28）：用户反复报"设置串对话/新建对话页影响全局"，
      // 而此前 /state **一条日志都没有** —— 分不清到底是前端没带上会话、
      // 还是带上了但我们认错。这两者要靠"asked 有没有值"区分：asked 为空＝前端没传，
      // 那就一定在靠 lastActive 猜，串与不串全看猜得对不对。
      if (asked === '') {
        recordBoot('modes-state', `asked=(空) → 用 lastActive=${sessionId || '(空)'}`);
      }
      const eff = effectiveFor(store, sessionId);
      reply(res, 200, {
        ok: true,
        sessionId,
        mode: eff.mode,
        enforce: eff.enforce,
        flags: eff.flags,
        source: eff.source,
        defaults: store.defaults,
        // 逐条开关的清单由服务端给，前端只负责画——两边不会各维护一份对不上
        items: ITEMS,
        // 让界面能显示"这个会话有没有自己的覆盖"
        overridden: eff.source === 'session',
      });
    },
  }));

  /*
   * 一次性体检（只读）：把"这个会话受哪些闸门约束、每个闸门现在判成什么"逐条展开。
   *
   * 为什么要它：测试用的是**造出来的假结构**（session 自带 id、messages 用宿主格式），
   * 真机是另一套（state 只有 agent、messages 有时是 wire 格式）——
   * 于是 80 条测试全绿、真机一个接一个失效（2026-11-23 用户连续报 bug）。
   * 这个路由把**真机运行时**的判定结果直接吐出来，不用再靠猜、靠补测试。
   */
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/health-check`,
    handler: async (req, res) => {
      try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const asked = canonicalSessionId(url.searchParams.get('session') ?? '');
      const store = storeCached(MODES_DIR);
      const sessionId = asked !== '' ? asked : canonicalSessionId(store.lastActive);
      const eff = effectiveFor(store, sessionId);
      // 路由在 createRuntime 外，不能直接碰它闭包里的 mainAgents。
      const session = runtime.stateForSession(sessionId);
      const agent = session?.agent;
      const sidOfState = session === undefined ? '' : sessionIdOf(session);
      const rows = ITEMS.map((item) => ({
        id: item.id,
        name: item.name,
        raw: eff.flags?.[item.id] ?? item.fallback,
        effective: levelFor(eff, item.id),
      }));
      // 速查强制开关的真实状态：闸门判它 + 实例配置 + 会话档位，三处同源（2026-11-23 收口）。
      // 取不到就当没开（宁可报“不会拦”也不要虚报“正在拦”）。
      const quickRefForcedOn = (() => {
        try {
          return quickRefForced(quickRefForcePath(), canonicalSessionId(sessionId)) === true;
        } catch {
          return false;
        }
      })();
      reply(res, 200, {
        ok: true,
        at: new Date().toISOString(),
        sessionId,
        lastActive: store.lastActive,
        storeSource: eff.source,
        // 真机 state 的形状（最关键的两个事实）
        runtime: {
          hasAgent: agent !== undefined,
          stateHasId: session !== undefined && typeof session.id === 'string',
          stateIdUsedForGates: sidOfState,
          sessionIdMatch: sidOfState === sessionId,
          production: session?.production ?? null,
          productionFor: productionFor(sessionId) ?? null,
          roundNoteByTurn: session?.roundNoteByTurn instanceof Map
            ? [...session.roundNoteByTurn.keys()] : [],
        },
        levels: rows,
        // 三个曾被改坏的闸门，直接给结论
        verdicts: {
          quickRefGate: {
            // 2026-11-23 口径：闸门只认档位；按钮默认停用，所以开关文件不再算数。
            level: levelFor(eff, 'quickRef'),
            forceButton: config.quickRefForceButton === true,
            forcedOn: config.quickRefForceButton === true ? quickRefForcedOn : false,
            wouldBlock: levelFor(eff, 'quickRef') === 'block'
              && (config.quickRefForceButton !== true || quickRefForcedOn),
          },
          delivery: {
            level: levelFor(eff, 'delivery'),
            // 2026-11-23：收尾闸门已改为**只看档位**（不再要求生产会话），
            // 所以档位不是 off 就一定会在“本任务动过文件”时来问。
            willAsk: levelFor(eff, 'delivery') !== 'off',
          },
          memory: {
            level: levelFor(eff, 'memory'),
            notes: levelFor(eff, 'memory') !== 'off',
          },
          promptSection: {
            // 提示段是否走极简（productionConstraints=false 时本就不注入四件套）
            minimalBranch: config.productionConstraints === false || eff.mode === 'minimal',
            productionConstraints: config.productionConstraints,
            mode: eff.mode,
          },
        },
      });
      } catch (error) {
        reply(res, 200, { ok: false, error: error instanceof Error ? `${error.message} | ${error.stack ?? ''}` : String(error) });
      }
    },
  }));

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/set`,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const payload = await readBody(req);
      if (payload === undefined) {
        reply(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      const store = storeCached(MODES_DIR);
      // 以请求里带的会话为准。设置页**必须**把它带上：
      // 只靠 lastActive 会写到"最后一个动过的会话"上，而那个值可能是压缩时的临时会话，
      // 结果就是"改了等于没改"（2026-11-22 实测）。
      const target = typeof payload?.session === 'string' && payload.session !== ''
        ? canonicalSessionId(payload.session)
        : store.lastActive;
      if (target === '') {
        reply(res, 409, { ok: false, error: '还没有活跃会话，先发一条消息' });
        return;
      }
      const result = setForSession(store, target, payload);
      if (!result.ok) {
        reply(res, 400, result);
        return;
      }
      writeStore(MODES_DIR, store);
      // 留痕：用户报过"我明明设成提示了，怎么又关了" —— 以前这里一点日志都没有，
      // 事后完全查不到是哪次写到了哪个会话。记下改了哪些项、目标会话、原来的值。
      recordBoot('modes-set', `session=${target} patch=${JSON.stringify(payload?.flags ?? {})} `
        + `now=${JSON.stringify(result.flags)}`);
      reply(res, 200, { ...result, sessionId: target });
    },
  }));

  // 模型清单：优先问宿主的模型目录（覆盖所有供应商），拿不到再退回本机代理
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/models`,
    handler: async (req, res) => {
      const shape = (m, provider) => ({
        provider: String(m?.provider ?? provider ?? ''),
        id: String(m?.id ?? ''),
        name: typeof m?.name === 'string' && m.name !== '' ? m.name : String(m?.id ?? ''),
        efforts: Array.isArray(m?.capabilities?.reasoning?.effort)
          ? m.capabilities.reasoning.effort
          : (Array.isArray(m?.efforts) ? m.efforts : []),
      });

      // ① profile 配置：最全，所有供应商 + 所有模型 + 思考档位都在里面
      try {
        const fromConfig = readModelsFromProfiles();
        if (fromConfig.length > 0) {
          reply(res, 200, { ok: true, source: 'config', models: fromConfig });
          return;
        }
      } catch {
        /* 读配置失败就走下面 */
      }

      // ② 宿主目录：`llm.listModels()` 是 GUI 模型选择器用的那套
      try {
        const svc = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm;
        if (svc !== undefined && svc !== null && typeof svc.listModels === 'function') {
          const list = await svc.listModels();
          const arr = Array.isArray(list) ? list : (Array.isArray(list?.models) ? list.models : []);
          const models = arr.map((m) => shape(m)).filter((m) => m.id !== '');
          if (models.length > 0) {
            reply(res, 200, { ok: true, source: 'catalog', models });
            return;
          }
        }
      } catch {
        /* 目录不可用就走代理 */
      }

      // ③ 退回：本机代理带着 key，能拿到当前 provider 的真实清单
      const info = proxyInfo();
      const cf = config.contextFold;
      const names = info.routes.length > 0 ? info.routes : Object.keys(cf?.providers ?? {});
      if (names.length === 0) {
        reply(res, 200, { ok: true, models: [], error: '代理未启动或未配置路由' });
        return;
      }
      const port = info.port > 0 ? info.port : (Number(cf?.port) > 0 ? Number(cf.port) : 18788);
      try {
        const r = await fetch(`http://127.0.0.1:${port}/${names[0]}/models`);
        const j = await r.json();
        const models = (Array.isArray(j?.data) ? j.data : [])
          .map((m) => shape(m, names[0]))
          .filter((m) => m.id !== '');
        reply(res, 200, { ok: true, source: 'proxy', models });
      } catch (error) {
        reply(res, 200, { ok: false, models: [], error: String(error?.message ?? error) });
      }
    },
  }));

  // 优化后上下文：折完真正发出去的那一份有多大
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/context`,
    handler: async (req, res) => {
      // pendingRestart：本次运行中刚接管、但宿主内存还是旧 baseURL 的 provider。
      // 非空＝「要让这些分组真的走折叠，需要重启一次」；重启后自然为空。
      // 2026-12-08 用户报：换一个对话，面板还是上一个对话的数；重启后全没了。
      // 原因是快照只有"最后一次请求"一格（LAST_CALL），且只在内存里。
      // 现在按会话存（键是插件自己注入的 dhc-sid 指纹），并落盘 —— 前端只要带上
      // session，就能看到"这个对话自己的读数"，重启后也还在。
      let sid = '';
      try { sid = canonicalSessionId(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('session') ?? ''); } catch { sid = ''; }
      reply(res, 200, { ok: true, ...contextStats(sid), sid, side: sideCallStats(), pendingRestart: PENDING_HOST_RESTART });
    },
  }));

  // 「优化后」旁边的 OpenCode Go 额度徽标：按当前会话在用的模型算已用%/理论平均。
  // 只在当前会话确实走 opencode-go 时才去外部拉用量；失败一律返回 ok:false，
  // 前端静默隐藏，绝不影响对话或状态栏原有内容。
  let openCodeUsageLoggedKey = '';
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/opencode-usage`,
    handler: async (req, res) => {
      let sid = '';
      let model = '';
      let provider = '';
      try {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        sid = canonicalSessionId(u.searchParams.get('session') ?? '');
        model = String(u.searchParams.get('model') ?? '').trim();
        provider = String(u.searchParams.get('provider') ?? '').trim();
      } catch {
        sid = '';
        model = '';
        provider = '';
      }
      const st = sid !== '' ? contextStats(sid) : null;
      // UI 当前选中模型可能刚切换、还没发过请求；此时前端带上 provider，别被
      // context-stats 里上一次请求的旧 provider 挡住（否则切到 ocg 也不显示）。
      if (provider !== '' && provider !== 'opencode-go') {
        reply(res, 200, { ok: false, reason: 'not-opencode-go', provider });
        return;
      }
      if (provider === '' && st !== null && typeof st?.provider === 'string' && st.provider !== ''
        && st.provider !== 'opencode-go') {
        reply(res, 200, { ok: false, reason: 'not-opencode-go', provider: st.provider });
        return;
      }
      if (model === '' && st !== null && typeof st?.model === 'string') model = st.model;
      if (model === '') {
        reply(res, 200, { ok: false, reason: 'no-model' });
        return;
      }
      const out = await getOpenCodeGoUsage({ model });
      const logKey = `${provider || '-'}|${model}`;
      if (logKey !== openCodeUsageLoggedKey) {
        openCodeUsageLoggedKey = logKey;
        if (out?.ok === true) {
          recordBoot('opencode-usage', `ok model=${out.model?.id} plan=${out.plan?.key} used=${out.usedPercent}% avg=${out.theoreticalAvgPercent}% diff=${out.diffPercent}%${provider ? ` provider=${provider}` : ''}`);
        } else {
          recordBoot('opencode-usage', `fail model=${model} reason=${out?.reason || 'unknown'}${provider ? ` provider=${provider}` : ''}`);
        }
      }
      reply(res, 200, out);
    },
  }));

  /**
   * 按会话 id 取存盘轮记，**兼容 `session-<uuid>` 与裸 UUID 两种键**。
   *
   * 2026-11-23 真机：文件里存成 `session-42a42785-…`，而读的时候用的是
   * `canonicalSessionId()`（剥掉前缀的裸 UUID）去查 ⇒ 键对不上 ⇒ 面板显示
   * "整个轮记都没了"——**数据一条没少，是没找到**。写入统一 canonical、
   * 读取两种都认，才不会"存一次、读一次就互相看不见"。
   */
  function storedNotesOf(file, sid) {
    const all = readRoundNotes(file);
    if (all === null || typeof all !== 'object') return {};
    const want = canonicalSessionId(sid);
    // `sid` 为空 = 调用方不知道是哪个会话 ⇒ 合并全部会话，让上层按 key 自己找。
    const out = {};
    const from = new Map();
    for (const [k, v] of Object.entries(all)) {
      if (want !== '' && canonicalSessionId(k) !== want) continue;
      if (v === null || typeof v !== 'object') continue;
      for (const [rk, rv] of Object.entries(v)) {
        const ck = canonicalSessionId(k);
        const prev = from.get(rk);
        // 比较要用 **canonical**：同一会话可能同时存在 `session-<uuid>` 与裸 UUID
        // 两份档（历史遗留），那是同一个会话的两份，不能当成"两个会话撞号"丢掉。
        if (prev !== undefined && prev !== ck) {
          // 同一个 key（比如 `turn:43`）在两个会话里都存在 ⇒ **分不清是谁的**。
          // 2026-11-23 实测：合并全会话时这种撞号会让 A 会话的轮记显示到 B 会话，
          // 也就是"轮记串会话"。撞号就整条丢掉——宁可少一条，也不能张冠李戴。
          out[rk] = undefined;
          from.set(rk, '');
          continue;
        }
        if (prev === '') continue;
        out[rk] = rv;
        from.set(rk, ck);
      }
    }
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  }

  // 轮记诊断（Phase A，2026-11-24）：一条请求回答"为什么没拦 / 为什么没显示"。
  // 只读内存里的判定轨迹，不碰任何存储；`pid/uptime` 用来确认"我在跟哪个进程说话"
  // —— 这一轮反复误判的根源之一，就是不知道宿主跑的是哪一版代码。
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/roundnotes/debug`,
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const want = canonicalSessionId(url.searchParams.get('session') ?? '')
        || canonicalSessionId(storeCached(MODES_DIR).lastActive ?? '');
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({
        ok: true,
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        session: want,
        hostTurn: HOST_TURN_BY_SID.get(want) ?? 0,
        askFreshLen: String(ASK_BY_SID.get(want) ?? '').length,
        trace: ROUND_NOTE_TRACE,
      }));
    },
  }));

  // 轮记：本会话按轮列出 / 改某一轮（用户改过的版本优先于模型原文）
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/roundnotes/list`,
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      // `asked` 是前端**明确点名**的会话；空字符串表示"它自己也不知道是哪个会话"。
      // 2026-11-24：取消"查不到就合并全部会话"的回退。那段早先为解决空面板加的代码
      // 会把 A 会话的轮记显示到 B 会话（实测空会话能查到别的会话内容），
      // 同 key 还在合并时被整条丢掉。现在严格按点名会话查；只有点名为空才用 lastActive。
      const asked = canonicalSessionId(url.searchParams.get('session') ?? '');
      const want = asked !== ''
        ? asked
        : canonicalSessionId(storeCached(MODES_DIR).lastActive);
      // 缓存里是"模型写的 + 用户改的"；缓存还没建（刚启动没发过请求）时，
      // 至少把用户之前改过的从文件里捞出来，别让面板一片空白。
      /*
       * 两个数据源：
       *   ① `state.roundNoteByTurn` —— **实时收集**的（助手消息落库时就抓），最准；
       *   ② pre-step 提取的 —— 模型请求里没有 assistant 消息，所以它其实抓不到正文，
       *      但里面有用户原话（ask）和长度，用来给 ① 补定位信息。
       */
      const merged = new Map();
      const legacy = [...roundNotesFor(want)];
      try {
        // 路由在 createRuntime 外，不能直接用闭包里的 mainAgents/stateOf；
        // 统一走运行时暴露的只读入口，否则这里的 ReferenceError 会被 catch 吞掉，
        // 实时轮记源永远补不进来（2026-11-23 真机体检发现）。
        const byTurn = runtime.stateForSession(want)?.roundNoteByTurn;
        if (byTurn instanceof Map) {
          for (const [turn, v] of byTurn) {
            // ⚠️ 绝不能用 `legacy[turn - 1]` 找用户原话：`legacy` 按用户消息顺序排，
            // `turn` 是宿主轮次号，两者不是一回事（历史被压缩、中途引导、manual 键
            // 都会让它们错位）。宁可不带原话，也不能把 A 轮的原话配给 B 轮。
            merged.set(`turn:${turn}`, {
              key: `turn:${turn}`,
              turn,
              index: turn - 1,
              user: v.user ?? '',
              done: v.done ?? '',
              ask: '',
              userLen: 0,
            });
          }
        }
      } catch {
        /* 拿不到实时数据就退回下面的旧源 */
      }
      // 落盘源补齐：重启后内存里没有，但文件里有（key 形如 `turn:3`）
      const storedTurns = storedNotesOf(roundNotesPath(MODES_DIR), want);
      if (storedTurns !== null && typeof storedTurns === 'object') {
        for (const [key, v] of Object.entries(storedTurns)) {
          // ⚠️ **所有存盘项都要读回来**，不能只认 `turn:` 前缀：
          // 面板「＋新建一条」存的是 `manual:<时间戳>` —— 早先这里过滤掉它，
          // 用户保存完刷新就"记录不见了"（2026-11-23 实测）。
          if (merged.has(key)) continue;
          const matched = /^turn:(\d+)$/.exec(key);
          // `ask:<hash>` 键没有轮号，但条目里存了 turn（2026-11-24 起）——
          // 不读它，这类条目在列表里恒为 turn=null，兜底条（按轮号对齐）认不出来。
          const storedTurn = Number(v?.turn);
          const turn = matched === null
            ? (Number.isInteger(storedTurn) && storedTurn > 0 ? storedTurn : null)
            : Number(matched[1]);
          merged.set(key, {
            key,
            turn: turn !== null && turn > 0 ? turn : null,
            index: turn !== null && turn > 0 ? turn - 1 : merged.size,
            user: String(v?.user ?? ''),
            done: String(v?.done ?? ''),
            ask: '',
            userLen: 0,
          });
        }
      }
      // 旧源补齐：它算的 index 是"从当前 messages 数出的用户消息序"，
      // **不是宿主的 turn**，绝不能当轮次号显示（会和官方那条对不上）。
      // 只在没有被 turn 数据覆盖时列出来，且 turn 留空。
      for (const n of legacy) {
        if (!merged.has(n.key)) merged.set(n.key, { ...n, turn: null });
      };
      const stored = storedNotesOf(roundNotesPath(MODES_DIR), want);
      if (stored !== null && typeof stored === 'object') {
        for (const [key, v] of Object.entries(stored)) {
          // ⚠️ 不能再要求 `edited === true`（2026-11-23 修）：工具写入的条目**没有**
          // 这个标记（只有用户手改才置），于是"工具明明写了、接口却说没有" ——
          // 用户看到的"这一轮没有轮记"就是这里把条目整条跳过了。
          // 判据改成"有内容就列出来"。
          const hasContent = String(v?.user ?? '') !== '' || String(v?.done ?? '') !== ''
            || String(v?.ask ?? '') !== '';
          if (!hasContent) continue;
          const cur = merged.get(key);
          // 从 key 反解轮号补上：原来这里只写 `index` 不写 `turn`，
          // 而前端的 assistant-actions 槽位是**按 `turn` 精确匹配**的，
          // 拿到 `turn: null` 就永远对不上 ⇒ 那一轮显示"还没轮记"。
          const hit = /^turn:(\d+)$/.exec(key);
          const turnOfKey = hit === null ? null : Number(hit[1]);
          merged.set(key, {
            key,
            turn: cur?.turn ?? (turnOfKey !== null && turnOfKey > 0 ? turnOfKey : null),
            // 宿主轮号（2026-11-24）：面板用宿主 DOM 的 `data-turn` 找条目，
            // 而 `turn` 是我们按用户消息数的轮号（= 宿主轮号 - 2）。两个都回传，前端命中哪个算哪个。
            hostTurn: cur?.hostTurn ?? (Number(v?.hostTurn) > 0 ? Number(v.hostTurn) : null),
            index: cur?.index ?? (turnOfKey !== null && turnOfKey > 0 ? turnOfKey - 1 : merged.size),
            user: String(v.user ?? cur?.user ?? ''),
            done: String(v.done ?? cur?.done ?? ''),
            ask: String(v.ask ?? cur?.ask ?? ''),
            userLen: cur?.userLen ?? 0,
            finalId: cur?.finalId ?? '',
          });
        }
      }
      const list = [...merged.values()]
        // 保留"能定位"的条目：有轮号 **或** 有原话（`ask:<hash>` 键就没有轮号，
        // 但它是唯一能精确挂到某一轮的东西 —— 早先按轮号过一遍，把它全滤掉了）。
        .filter((n) => {
          if (Number.isInteger(Number(n?.turn)) && Number(n?.turn) > 0) return true;
          return String(n?.ask ?? '') !== '' || String(n?.user ?? '') !== '';
        })
        .sort((a, b) => {
          const ta = Number.isInteger(Number(a?.turn)) ? Number(a.turn) : 0;
          const tb = Number.isInteger(Number(b?.turn)) ? Number(b.turn) : 0;
          return ta - tb;
        })
        .map((n) => ({
          key: n.key,
          // 2026-11-24：回传会话，前端不再靠 turn/前12字猜匹配，避免串会话。
          session: want,
          index: n.index,
          user: n.user,
          done: n.done,
          // 该轮用户的原话开头：**页面按它认轮**（轮号有 off-by-one 历史）。
          ask: n.ask ?? '',
          // 该轮最后一条助手消息 id
          finalId: n.finalId ?? '',
          // 宿主轮次号（对齐用）
          turn: n.turn ?? null,
          // 写这一条时宿主正在第几轮（面板按宿主 `data-turn` 匹配时用这个）
          hostTurn: n.hostTurn ?? null,
          userLen: n.userLen,
          required: needsRoundNote(n.userLen),
        }));
      reply(res, 200, { ok: true, sessionId: want, notes: list });
    },
  }));

  // 项目定义的读写（2026-12-03 用户要求：设置页要有"本对话定义"输入框，
  // 显示模型写的那份、并且能人工改；**必须点保存才算**，取消/直接退出不保存）。
  //
  // 刻意跟 `/roundnotes/*` 分开两条路由：轮记是"每轮一条"的列表语义，
  // 项目定义是"整个会话只有一条"的整存整取语义，混在一起必然要加拐杖参数。
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/projectdef`,
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const askedSid = canonicalSessionId(url.searchParams.get('session') ?? '');
      const sid = askedSid !== '' ? askedSid : canonicalSessionId(storeCached(MODES_DIR).lastActive);
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (sid === '') {
          reply(res, 200, { ok: true, sessionId: '', text: '', at: '' });
          return;
        }
        // 带上 `at`：设置页要显示"最后更新"，否则分不清这段是模型刚写的还是老版本。
        const entry = readProjectDefEntry(projectDefsPath(MODES_DIR), sid);
        reply(res, 200, { ok: true, sessionId: sid, text: entry.text, at: entry.at });
        return;
      }
      if (req.method !== 'POST') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const payload = await readBody(req);
      if (payload === undefined) {
        reply(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      // 允许 body 里点名会话（设置页打开时可能刚好切走了），URL 优先。
      // ⚠️ 写**绝不**退回 `lastActive`（2026-12-06 实测抓到的真事故）：
      // 任何调用方漏写 session 时，POST 会被静默写进 lastActive 那个对话——
      // 实测不带 session POST → ok=true、sessionId=1aaff773，而本想写的 af0dc274 毫发无损。
      // 数据没丢，但**写错了地方**，比报错更难发现（用户看到的正是"改这个却存到那个"）。
      // 所以读保留兜底（面板首帧别空白），写必须显式点名，没点名就明确拒绝。
      const bodySid = typeof payload.session === 'string' ? canonicalSessionId(payload.session) : '';
      const targetSid = askedSid !== '' ? askedSid : bodySid;
      if (targetSid === '') {
        reply(res, 400, { ok: false, error: '缺少会话：写项目定义必须点名 session（拒绝退回 lastActive，那会写进别的对话）' });
        return;
      }
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (text === '') {
        // 空文本＝想清空。**不能走 writeProjectDef**（它故意拒空正文，防模型手滑抹数据）；
        // 用户显式清空是另一条语义，用 clearProjectDef。
        const cleared = clearProjectDef(projectDefsPath(MODES_DIR), targetSid);
        recordBoot('project-def', `ui cleared sid=${targetSid.slice(0, 8)} ok=${cleared.ok}`);
        reply(res, cleared.ok ? 200 : 500, { ok: cleared.ok, sessionId: targetSid, text: '', cleared: true, error: cleared.error });
        return;
      }
      const wrote = writeProjectDef(projectDefsPath(MODES_DIR), targetSid, text);
      recordBoot('project-def', `ui saved sid=${targetSid.slice(0, 8)} len=${wrote.length ?? 0} ok=${wrote.ok}`);
      reply(res, wrote.ok ? 200 : 500, { ok: wrote.ok, sessionId: targetSid, text, error: wrote.error });
    },
  }));

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/roundnotes/save`,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const payload = await readBody(req);
      if (payload === undefined) {
        reply(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      const sid = typeof payload.session === 'string' && payload.session !== ''
        ? canonicalSessionId(payload.session)
        : canonicalSessionId(storeCached(MODES_DIR).lastActive);
      // 旧客户端可能把时间戳当成轮次号；在写入边界统一纠正，避免再造出永远匹配不上的键。
      const key = normalizeStoredRoundKey(typeof payload.key === 'string' ? payload.key : '');
      if (sid === '' || key === '') {
        reply(res, 400, { ok: false, error: '缺少会话或轮次' });
        return;
      }
      // ⚠️ 2026-11-23 验收发现的洞：`manual:*` 键（旧客户端"新建"造的）**永远挂不上
      // 任何一轮** —— 它没有轮号，前端按轮匹配时被 filter 掉，用户写了却看不见，
      // 又要来问"我的轮记呢"。轮记的业务语义是"一轮一条"，所以非 `turn:N` 一律拒收，
      // 让前端改走"给某一轮补/改"，而不是凭空造无主条目。
      // ⚠️ 2026-11-23 下午的回归（独立审计抓到）：轮记键已改成 `ask:<hash>`，
      // 这条白名单却还只放 `turn:N` ⇒ 用户在面板里改**任何一条新轮记**都 400，
      // 前端只在 `ok===true` 时刷新提示 ⇒ 表现为"点了保存、内容没了/没反应"。
      // 现在两种形状都收：`turn:N`（历史数据）与 `ask:<hex>`（现役键）。
      // 仍然拒 `manual:*` / 时间戳那类"挂不上任何一轮"的键（理由见下）。
      if (!/^turn:[1-9]\d*$/.test(key) && !/^ask:[0-9a-f]{6,}$/.test(key)) {
        reply(res, 400, {
          ok: false,
          error: `轮记必须挂到具体某一轮（key 要形如 turn:12 或 ask:1a2b3c），收到 ${key}`,
        });
        return;
      }
      const ok = writeRoundNote(roundNotesPath(MODES_DIR), sid, key, {
        user: payload.user,
        done: payload.done,
      });
      if (!ok) {
        reply(res, 500, { ok: false, error: '轮记文件读不出来，这次不覆盖' });
        return;
      }
      reply(res, 200, { ok: true, sessionId: sid, key });
    },
  }));

  // 诊断出口：前端把"槽位里到底读到了什么"回传，写进 boot.log。
  //
  // 2026-11-23 连着四轮"点开没有轮记"都是靠猜 DOM 结构，猜一次错一次。
  // 浏览器端拿不到 Node 的 log，所以开这个口子让它自己说：槽位 props 的 messageId、
  // `[data-turn-tail]` 上的 data-turn、能查到几条轮记 —— 一次就能定位是"没渲染"、
  // "读不到轮号"还是"匹配不上"。
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/hc/debug`,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const payload = await readBody(req);
      try {
        recordBoot('rn-debug', JSON.stringify(payload ?? {}).slice(0, 1200));
      } catch {
        /* 日志失败不影响返回 */
      }
      reply(res, 200, { ok: true });
    },
  }));

  // 预备模型：读取 / 修改（全局一份，不分会话）
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/fallback`,
    handler: async (req, res) => {
      if (req.method === 'POST') {
        const payload = await readBody(req);
        if (payload === undefined) {
          reply(res, 400, { ok: false, error: 'bad json' });
          return;
        }
        const out = mutateCached(MODES_DIR, (st) => setFallback(st, payload));
        reply(res, 200, out);
        return;
      }
      const st = storeCached(MODES_DIR);
      reply(res, 200, { ok: true, ...(st.fallback ?? { model: '', effort: '' }) });
    },
  }));

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/promote`,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const store = storeCached(MODES_DIR);
      // 跟 /set 一样：认请求点名的会话，别猜 lastActive
      const payload = await readBody(req);
      // body 解析失败绝不能静默继续：promote 是**破坏性**操作（覆盖所有新会话的默认值），
      // 拿不到 session 就宁可不做。
      if (payload === undefined) {
        reply(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      const asked = typeof payload?.session === 'string' && payload.session !== '' ? canonicalSessionId(payload.session) : '';
      if (asked === '') {
        reply(res, 400, { ok: false, error: 'need {"session":"<id>"}' });
        return;
      }
      const target = asked;
      if (target === '') {
        reply(res, 409, { ok: false, error: '还没有活跃会话，先发一条消息' });
        return;
      }
      const result = promoteToDefaults(store, target);
      writeStore(MODES_DIR, store);
      reply(res, 200, { ...result, sessionId: target });
    },
  }));

  // ── 「开启新内容」分界锚（2026-12-28 用户定）──────────────────────────────
  // 用户点一下 ＝ 把「此前」标成旧内容：锚之前（hostTurn ≤ 锚）的轮在代理层按最老档
  // 整轮折叠（只留轮记），锚之后照旧。状态存 phase-anchor.json（按会话、hostTurn 锚）。
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/phase-anchor`,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const asked = canonicalSessionId(url.searchParams.get('session') ?? '');
        const store = storeCached(MODES_DIR);
        const sessionId = asked !== '' ? asked : canonicalSessionId(store.lastActive);
        const file = join(MODES_DIR, 'phase-anchor.json');
        if (req.method === 'GET' || req.method === 'HEAD') {
          const state = loadPhaseState(file);
          reply(res, 200, { ok: true, sessionId, anchor: getPhaseAnchor(state, sessionId) });
          return;
        }
        if (req.method !== 'POST') {
          reply(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const payload = await readBody(req);
        if (payload === undefined) {
          reply(res, 400, { ok: false, error: 'bad json' });
          return;
        }
        const target = canonicalSessionId(
          typeof payload.session === 'string' && payload.session !== '' ? payload.session : sessionId);
        if (target === '') {
          reply(res, 409, { ok: false, error: '还没有活跃会话' });
          return;
        }
        const state = loadPhaseState(file);
        if (payload.action === 'clear') {
          const had = clearPhaseAnchor(state, target);
          if (!savePhaseState(file, state)) {
            recordBoot('phase-anchor', `clear-save-failed sid=…${target.slice(-6)}`);
            reply(res, 500, { ok: false, error: '写入 phase-anchor.json 失败（看数据目录权限）' });
            return;
          }
          recordBoot('phase-anchor', `clear sid=…${target.slice(-6)} had=${had ? 'Y' : 'N'}`);
          reply(res, 200, { ok: true, sessionId: target, anchor: null });
          return;
        }
        // 锚 = 此刻的宿主轮号：这笔之前（含这笔）的轮都是旧内容。
        // 2026-12-29：三层找 hostTurn —— 内存表 → round-anchors.json 的最新锚（重启后也在）→ 0。
        // 旧写法 `?? roundAnchorInfoFor(target).latestHostTurn` 其实查的是同一张内存表（恒 0），
        // 重启后还没跑过 turn/start 的会话点按钮必 409，界面又只 console.warn ⇒「点了毫无反馈」。
        const anchorInfo = roundAnchorInfoFor(target);
        const latest = HOST_TURN_BY_SID.get(target)
          ?? (Array.isArray(anchorInfo.anchors) && anchorInfo.anchors.length > 0 ? anchorInfo.anchors[0].hostTurn : 0)
          ?? 0;
        const hostTurn = Number(latest);
        if (!Number.isInteger(hostTurn) || hostTurn <= 0) {
          recordBoot('phase-anchor', `set-fail reason=no-hostturn sid=…${target.slice(-6)}`);
          reply(res, 409, { ok: false, error: '还不知道这个会话的宿主轮号（先发一条消息再说）' });
          return;
        }
        // 2026-12-30：按钮改成"每点一次＝以此刻为新锚"（不再是 set/clear 翻转）；
        // changed=false 表示锚已经在同一轮（没有更新的轮次），前端据此说"已是最新"而不是谎报"已开启"。
        const prevAnchor = getPhaseAnchor(state, target);
        const anchor = setPhaseAnchor(state, target, hostTurn);
        if (!savePhaseState(file, state)) {
          recordBoot('phase-anchor', `set-save-failed sid=…${target.slice(-6)}`);
          reply(res, 500, { ok: false, error: '写入 phase-anchor.json 失败（看数据目录权限）' });
          return;
        }
        const changed = !(prevAnchor && prevAnchor.hostTurn === hostTurn);
        recordBoot('phase-anchor', `set sid=…${target.slice(-6)} hostTurn=${hostTurn} prev=${prevAnchor?.hostTurn ?? 0} changed=${changed ? 'Y' : 'N'}`);
        reply(res, 200, { ok: true, sessionId: target, anchor, changed, previousHostTurn: prevAnchor?.hostTurn ?? null });
      } catch (error) {
        reply(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  }));

  // 对话完成邮件：全局收件邮箱（不分会话）。留空＝关闭。直发是默认主路，FormSubmit 只能显式选择。
  // GET 只回传路由与“是否已有凭据”，授权码绝不回显；POST 同地址留空授权码＝保持原码。
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${MODES_ROUTE}/notify`,
    handler: async (req, res) => {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const savedEmail = readNotifyEmail(MODES_DIR);
        const state = inspectNotifyDelivery(MODES_DIR, savedEmail);
        // 绝不回传授权码本身，只告诉界面当前选择、是否已配置直发、最终会走哪种模式。
        reply(res, 200, { ok: true, email: savedEmail, ...state });
        return;
      }
      if (req.method !== 'POST') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const payload = await readBody(req);
      if (payload === undefined) {
        reply(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      if (typeof payload.email !== 'string') {
        reply(res, 400, { ok: false, error: '需要 {"email":"…"}（空串＝关闭通知）' });
        return;
      }
      const oldEmail = readNotifyEmail(MODES_DIR);
      let routePref = readNotifyRoute(MODES_DIR);
      if (payload.route !== undefined) {
        const wanted = normalizeNotifyRoute(payload.route);
        if (wanted === '') {
          reply(res, 400, { ok: false, error: '投递方式只能是 smtp（QQ邮箱直发）或 formsubmit（手动兜底转发）' });
          return;
        }
        routePref = wanted;
      }
      const targetEmail = typeof payload.email === 'string' ? payload.email.trim() : '';
      const wantsCode = typeof payload.smtpCode === 'string' && payload.smtpCode.trim() !== '';
      const codeShape = wantsCode ? normalizeSmtpAuthCode(payload.smtpCode) : { ok: true, code: '' };
      if (wantsCode && !codeShape.ok) {
        reply(res, 400, { ok: false, error: codeShape.error });
        return;
      }
      if (targetEmail !== '' && routePref === 'smtp' && smtpProfileFor(targetEmail) === null) {
        reply(res, 400, { ok: false, error: 'QQ 邮箱 SMTP 直发目前要求收件邮箱本身是 QQ / Foxmail 邮箱（同时作为发件账号）。其它地址请在投递方式里手动选择 FormSubmit 兜底转发。' });
        return;
      }
      if (wantsCode && smtpProfileFor(targetEmail) === null) {
        reply(res, 400, { ok: false, error: '授权码只能绑定 QQ / Foxmail 收件账号；其它地址不能保存成直发凭据' });
        return;
      }
      const result = writeNotifyEmail(MODES_DIR, payload.email);
      if (!result.ok) {
        reply(res, 400, result);
        return;
      }
      // 换绑收件箱/关闭时旧账号的授权码立即作废；同一地址留空授权码＝保持现状。
      if (result.email === '' || result.email.toLowerCase() !== oldEmail.toLowerCase() || payload.clearSmtp === true) {
        clearNotifySmtpCredential(MODES_DIR);
      }
      if (wantsCode) {
        const cred = writeNotifySmtpCredential(MODES_DIR, result.email, codeShape.code);
        if (!cred.ok) {
          reply(res, 400, { ok: false, error: cred.error, email: result.email });
          return;
        }
      }
      if (payload.route !== undefined) {
        const savedRoute = writeNotifyRoute(MODES_DIR, routePref);
        if (!savedRoute.ok) {
          reply(res, 500, { ok: false, error: savedRoute.error, email: result.email });
          return;
        }
      }
      const state = inspectNotifyDelivery(MODES_DIR, result.email);
      const routeLabel = state.mode === 'smtp' ? 'qq-smtp直发' : state.mode === 'smtp-unconfigured' ? 'smtp缺授权码-不会发送' : state.mode === 'formsubmit' ? 'formsubmit手动兜底' : 'off';
      recordBoot('notify-email', result.email === '' ? '邮件提醒已关闭（清空邮箱）' : `邮件提醒设置已保存 to=${maskEmail(result.email)} route=${state.route} mode=${routeLabel}`);
      reply(res, 200, { ok: true, email: result.email, ...state });
    },
  }));

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${QUICKREF_ROUTE}/state`,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const askedSid = canonicalSessionId(url.searchParams.get('session') ?? '');
      // 2026-11-23：按钮默认停用。停用时**明说**（`disabled:true`），客户端据此不渲染，
      // 免得留下一颗"亮着但没用"的按钮 —— 那正是用户报的"时亮时不亮、点了没反应"。
      if (config.quickRefForceButton !== true) {
        reply(res, 200, { ok: true, on: false, available: false, disabled: true });
        return;
      }
      const available = availableFor(askedSid || undefined);
      reply(res, 200, {
        ok: true,
        on: quickRefForced(quickRefForcePath(), askedSid) && available,
        available,
        disabled: false,
      });
    },
  }));

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${QUICKREF_ROUTE}/set`,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        reply(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const body = await readBody(req);
      if (body === undefined) {
        reply(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      // 按钮停用（2026-11-23 默认）：接口一律拒收，防止旧页面/脚本把状态改来改去。
      if (config.quickRefForceButton !== true) {
        reply(res, 409, {
          ok: false,
          on: false,
          available: false,
          disabled: true,
          error: '「速查·强制」按钮已停用，请改用设置页的「速查前置」档位',
        });
        return;
      }
      // 顺序（2026-11-21 修）：**先校验请求意图，再看会话可用性**。
      // 以前反过来，结果一个含糊请求（比如只带 session、没有 on/toggle）会先撞
      // 409（会话没速查），而不是报 400（请求本身不合法）——真正的参数错被可用性错盖住了。
      // **不许“空请求把开关关掉”**（2026-10-25 复查）：`{}`／`{"on":"yes"}` 这类
      // 认不出意图的请求以前会走到 `body.on === true` 为假 ⇒ **静默关闭闸门**。
      // 关闸门是"放宽约束"方向，含糊输入一律不朝这边倒。
      const hasIntent = body.toggle === true || body.on === true || body.on === false;
      if (!hasIntent) {
        reply(res, 400, { ok: false, error: 'need {"on":true|false} or {"toggle":true}' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const setSid = canonicalSessionId(typeof body.session === 'string' ? body.session : (url.searchParams.get('session') ?? ''));
      // 「能不能按」只看文件在不在（稳定判据）；
      // 「按了算不算数」另判：非生产模式开它没有意义，仍然拒。
      const available = availableFor(setSid);
      if (!available) {
        reply(res, 409, { ok: false, on: false, available: false, error: 'no quickref file in this session' });
        return;
      }
      const want = body.toggle === true ? quickRefForced(quickRefForcePath(), setSid) !== true : body.on === true;
      const before = quickRefForced(quickRefForcePath(), setSid) === true;
      saveQuickRefForce(want, quickRefForcePath(), setSid);
      // **审计**（2026-10-25 复查）：这个开关是全局的（一个文件），任何会话／任何本机程序
      // 一按就影响所有会话。以前只在文件里留个时间戳，出了事无法追是谁改的。
      // 实测教训：我自己用 curl 打了一次 `/set`，就把用户的开关关了，只能靠文件 mtime 反推。
      const sessionId = canonicalSessionId(typeof body.session === 'string' ? body.session : (url.searchParams.get('session') ?? ''));
      recordBoot('quickref-set', `on=${want}${want === before ? '（未变）' : `（原 ${before}）`} session=${sessionId === '' ? 'none' : sessionId} ua=${String(req.headers?.['user-agent'] ?? '').slice(0, 40)}`);
      reply(res, 200, { ok: true, on: want, available: true });
    },
  }));

  return () => {
    // 先关代理 server：它是长驻监听，不关宿主会一直认为有任务在跑
    try {
      closeProxyServer?.();
    } catch {
      // 卸载阶段失败不吵
    }
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // 卸载阶段的失败不必吵
      }
    }
  };
}

/**
 * 注册 `switch_channel` 工具：让模型在自动判定冻结后，仍能按任务实际需要
 * 主动在 native 与 ptc 之间切换。
 *
 * 为什么需要它：`both` 被上游删除后，“自动切换”只能在运行时二选一，而自动判定
 * 是**首判后冻结**的（模型一动手就不再重判）。任务中途从“常规”变成“批量”时，
 * 模型需要一个自己的出口 —— 这就是它。
 *
 * @param ctx - 插件上下文。
 * @param config - 归一化配置。
 * @param runtime - 运行时对象。
 */
export function registerChannelTool(ctx, config, runtime) {
  registerToolSafe(ctx, ourTool({
    name: CHANNEL_TOOL_NAME,
    description:
      '切换本会话的工具通道：native（每个工具逐个可见）或 ptc（只留 run_code，工具在程序里调）。'
      + '当自动判定已经冻结、而任务实际类型变了时用它。切换**从下一轮起生效**。'
      + '注意：处于 ptc 通道时你只看得见 run_code，要切回去得在 run_code 程序里调用本工具。',
    parameters: {
      channel: {
        type: 'string',
        required: true,
        description: '目标通道，只能是 native 或 ptc。',
      },
      reason: {
        type: 'string',
        description: '为什么现在要切（一句话，便于用户理解）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          channel: { type: 'string', required: true },
          applied: { type: 'boolean', required: true },
          note: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value?.note === 'string' ? value.note : '（已切换）',
      }],
    },
    execute(args, exec) {
      const raw = typeof args?.channel === 'string' ? args.channel.trim().toLowerCase() : '';
      const want = raw === 'ptc' || raw === 'native' ? raw : undefined;
      if (want === undefined) {
        return {
          channel: String(raw || '(空)'),
          applied: false,
          note: `channel 只能是 native 或 ptc，收到的是 ${JSON.stringify(args?.channel ?? null)}；本次没有切换。`,
        };
      }
      const agent = exec.agent;
      const session = runtime.stateOf(agent);
      if (session !== undefined) {
        session.autoChannel = want;
        session.autoChannelReason = 'manual';
        session.autoChannelLabel = '模型手动切换（switch_channel）';
        // 手动切过之后就别再自动判回去了：用户/模型的意图优先。
        session.autoChannelFrozen = true;
      }
      const applied = applyPresentation(agent, want, (message) => ctx.logger?.('hard-constraints')?.warn?.(message));
      return {
        channel: want,
        applied,
        note: applied
          ? `已切到 ${want === 'ptc'
            ? 'PTC 程序化调用（下一轮起只留 run_code，工具在程序里用 SDK 调）'
            : '原生工具（下一轮起每个工具逐个可见）'}。`
          : `当前已经是 ${want === 'ptc' ? 'PTC' : '原生'} 通道，无需切换。`,
      };
    },
  }));
}

/** `load_tools` 的注册名。放进 CORE_FALLBACK，任何披露会话都必须看见它。 */
export const LOAD_TOOLS_NAME = 'load_tools';

/**
 * 注册 `load_tools`：按需披露的取回入口。
 *
 * 为什么要有它：披露把非核心工具从工具清单里藏了（省 token、提准确率），
 * 模型必须有个**自己能想起来的名字**把它们叫回来。名字刻意取得很直白——
 * 它本身也是提示词：缺工具时先来取，别自己造工具名。
 *
 * 形状上的三条硬约定：
 *  ① `query` 按用途搜（中英文都行），`names` 精确点名，二者可同时给；
 *  ② 取回的工具**从下一次模型请求起**才出现在清单里（本轮请求的 tool list 早已发走），
 *     返回文本必须把这件事说清楚，否则模型会以为"马上就能用"然后白调一次；
 *  ③ 没匹配到就**明说没有**并列出池子里有什么，不许假装成功（模型的下一步全靠这句话）。
 *
 * @param ctx - 插件上下文。
 * @param config - 归一化配置（这里只用 toolDisclosureCore 以外的开关判断）。
 * @param runtime - 运行时对象（保持与其它注册函数一致的签名）。
 */
export function registerLoadToolsTool(ctx, config, runtime) {
  registerToolSafe(ctx, ourTool({
    name: LOAD_TOOLS_NAME,
    description:
      '按需取回被隐藏的工具。默认只暴露核心工具（读写/执行/检索等）；'
      + '需要别的工具（第三方插件带来的、长尾的）时先调本工具。'
      + '参数二选一或同时给：query（按用途搜，如 "excel 表格"）、names（精确点名，逗号分隔）。'
      + 'probe:true 只搜索不取回：返回候选清单（名字＋一句话描述）供你挑选，不改工具清单。'
      + 'reset:true 清空已取回的工具、收窄回核心集合。'
      + '取回的工具**从下一轮请求起**出现在工具清单里，本轮请继续用已有工具。',
    parameters: {
      query: {
        type: 'string',
        description: '按用途/关键词搜（中文按字命中，英文按子串），例如 "截图"、"excel"。',
      },
      names: {
        type: 'string',
        description: '精确点名要取回的工具，多个用逗号/空格分隔，例如 "excel_read, screenshot"。',
      },
      probe: {
        type: 'boolean',
        description: '只搜索不取回（默认 false）：只列出候选（名字＋一句话描述），不改变工具清单；要某几个再用 names 取回。',
      },
      reset: {
        type: 'boolean',
        description: '清空已取回的工具，工具清单收窄回核心集合。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          loaded: { type: 'array', required: true, items: { type: 'string' } },
          note: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value?.note === 'string' ? value.note : '（已处理）',
      }],
    },
    execute(args, exec) {
      const agent = exec?.agent;
      const sid = canonicalSessionId(agent?.session?.id ?? agent?.id ?? '');
      const session = sid.length > 0 ? disclosureFor(sid) : undefined;
      if (session === undefined) {
        return {
          ok: false,
          loaded: [],
          note: '按需披露未启用（本会话工具本来就全部可见），直接调用你要的工具即可，不必取回。',
        };
      }
      const namesRaw = typeof args?.names === 'string' ? args.names : '';
      const names = namesRaw
        .split(/[\s,，、]+/)
        .map((n) => n.trim())
        .filter((n) => n.length > 0);
      const result = session.load({
        names,
        query: typeof args?.query === 'string' ? args.query : undefined,
        probe: args?.probe === true,
        reset: args?.reset === true,
      });
      return { ok: result.ok, loaded: [...session.loaded], note: result.text };
    },
  }));
}

/**
 * 速查读取工具的注册名。 *
 * ⚠️ 做成工具而不是"让模型自己 grep 速查"，是 2026-11-23 用户拍板的换思路：
 *   ① `grep` 回来的是原始行，索引行、正文行混在一起，模型还得二次判断；
 *   ② 「强制读速查」靠 `tools/pre-execute` 数 **read 工具返回的行数** 记账，
 *      换成 grep、读别的文件、或分多次读，就认不出来 —— 用户体验就是"读了也不放行"
 *      （2026-11-23 实测：先 grep 再 read 了 72 行仍未放行）；
 *   ③ 工具内部直接记账，读没读由**这个工具自己说了算**，不依赖工具名与行数猜测。
 */
export const QUICK_REF_TOOL_NAME = 'quick_ref_read';

/**
 * 把宿主塞进用户消息里的**注入块**剥掉，只留用户自己打的字。
 *
 * 为什么（2026-11-23）：轮记靠"用户原话"认轮（页面按它配对）。但真实消息里前面常挂着
 * `Time sampled while preparing turn N…`、`<system-reminder>…</system-reminder>` 之类的块，
 * 不剥掉就会把整条误判成"另一个用户"，于是页面一条都对不上。
 */
export function cleanUserText(text) {
  if (typeof text !== 'string') return '';
  let out = text;
  // 本插件/代理的机读标记与“无需回应”前缀：它们不是用户原话。
  out = out.replace(/^\s*<<<DHC:BEGIN\s+v1\s+kind=[A-Za-z0-9_.-]+>>>\s*\n?/, ' ');
  out = out.replace(/^\s*（本条无需回应[^\n]*?）\s*/, ' ');
  // system-reminder / 其他 XML 包裹的注入块
  out = out.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ');
  // 宿主每步时间戳与浏览器时区行
  out = out.replace(/^[\s\S]*?Browser time zone for this request:[^\n]*\n?/i, ' ');
  out = out.replace(/Time sampled while preparing turn[^\n]*\n?/gi, ' ');
  out = out.replace(/\[model changed:[^\]\r\n]*\]\s*/gi, ' ');
  out = out.replace(/\[background task (?:completed|running)[^\]]*\]/gi, ' ');
  out = out.replace(/Elapsed since the preceding[^\n]*\n?/gi, ' ');
  // 会话元信息块（Current working directory / file policy / approval …），一直排到第一个空行为止
  out = out.replace(/^(?:Current working directory|Current DSH file policy|Approval prompts[^\n]*|Current DeepSeek Harness[^\n]*|Current DeepSeek Harness Web GUI[^\n]*|You are the root agent[^\n]*|To message other agents[^\n]*|Use [a-z_]+\(\{[^\n]*|The user's current request[^\n]*)(?:\n|$)/gim, ' ');
  // 本插件与宿主的提醒本身也是 **user 角色消息**（`【硬约束提醒】`「【事前提醒】」「【提示】」
  // 「【拦截】」「【轮记 · 拦】」…）。实测它们会顶掉真话：`ask` 变成"【事前提醒】…"，
  // 长度还不到 188 ⇒ 拦闸判短消息放行。以【…】开头的**提示块**一律视为注入。
  //
  // ⚠️ 2026-12-06 真机事故（每轮都是 `stop ... target=285 key= satisfied=false`）：
  // 原来是 `/^\s*【[^】]+】[\s\S]*$/` —— **整条**清空，而真实情形可能是
  // 「提示块 + 空行 + 用户真说的话」属于同一条 user 消息。整条清空会把真原话一并抹掉，
  // 于是 `ask === ''` ⇒ 闸门只找 `turn:N` 兜底键 ⇒ 明明写了轮记还每轮拦，
  // 模型手工补的 `ask:<hash>` 也永远对不上号。
  // 改法：按**空行分段**，从开头逐段丢弃「以【…】开头」的提示段，遇到第一段不是提示的
  // 就停（那之后的全部是用户原话）。没有空行分隔时等价于整条是提示（原行为不变）。
  if (/^\s*【[^】]+】/.test(out)) {
    const segs = out.split(/\n\s*\n/);
    let first = 0;
    while (first < segs.length && /^\s*【[^】]+】/.test(segs[first])) first += 1;
    out = first >= segs.length ? ' ' : segs.slice(first).join('\n\n');
  }
  // 压缩折叠占位（`〔已折叠：用户消息，原 N 字符…〕`）同理，不是用户原话。
  out = out.replace(/^\s*〔已折叠[\s\S]*$/, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * 取「这一轮用户原话」，拦闸与轮记工具共用同一条口径。
 *
 * ⚠️ 2026-11-24 修（block 档明明开着却不拦）：早先两处都写成
 * `session.lastUserText ?? ASK_BY_SID.get(sid) ?? ''` —— 把 session 缓存放在**前面**。
 * 而 `session.lastUserText` 会被宿主注入的 `[model changed: …]` 这类行覆盖成一句
 * 一百来字的提示，长度低于 `needsRoundNote` 的 188 阈值 ⇒ 拦闸判成"短消息"直接放行，
 * 同时写进轮记的 `ask` 也是这句提示 ⇒ 页面按原话配不上 ⇒「拦档也没拦、UI 也没显示」。
 * 现在改成：`agent/pre-step` 每步从真实 messages 提取的（已剥注入）优先，缓存只作兜底。
 *
 * @param fresh - `ASK_BY_SID` 里本步刚提取的值（可能为空）。
 * @param cached - `session.lastUserText`（可能为空或是注入行）。
 * @returns 清洗后的原话；两者都无有效内容返回空串。
 */
export function pickRoundNoteAsk(fresh, cached) {
  const fromStep = cleanUserText(fresh ?? '');
  if (fromStep !== '') return fromStep;
  return cleanUserText(cached ?? '');
}

/**
 * 回收站删除工具的注册名（本文件另有实现，见 `registerRecycleTool`）。 */
export const RECYCLE_TOOL_NAME = 'recycle_bin_delete';

/** 轮记写入工具的注册名。 */
export const ROUND_NOTE_TOOL_NAME = 'round_note_write';

/**
 * 交付报备工具名（2026-12-04）。
 *
 * 它是「收尾报备」闸门**唯一**认可的结构性凭据；返回一段固定格式的说明，
 * 模型把它原样贴在回复最下面，人也能一眼看到。
 */
export const DELIVERY_TOOL_NAME = 'delivery_declare';

/**
 * 在详解树里按文件名找叶子（detail 只写叶子名、没写子文件夹时兜底）。
 *
 * 为什么需要：详解按**文件夹树**放，叶子名不带子类目录就对不上拼出来的路径。
 * 只认 basename、深度有限，纯读，找不到就返回空串。
 *
 * @param {string} dir 起始目录（通常是 记忆/功能详解）。
 * @param {string} baseName 叶子文件名（含 .md）。
 * @param {number} [depth] 剩余递归深度。
 * @returns {string} 找到的绝对路径，找不到返回空串。
 */
function findLeafByBaseName(dir, baseName, depth = 4) {
  if (depth < 0) return '';
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
  for (const e of entries) {
    const p = joinPath(dir, e.name);
    if (e.isDirectory()) {
      const hit = findLeafByBaseName(p, baseName, depth - 1);
      if (hit !== '') return hit;
    } else if (e.name === baseName) {
      return p;
    }
  }
  return '';
}

/**
 * 校验 `detail` 里说的那份详解**真的落在磁盘上**（2026-12-09 事故后加的硬校验）。
 *
 * 为什么必须有它：原来的 `execute` 只看 `done` 非空就放行，
 * 于是"口头记录"——正文说"已写进某某叶子"，磁盘上根本没那个文件——**照样能报备通过**。
 * 用户当场抓到过一次：我声称记录了，一查叶子 grep 结果是 false。
 * 报备只是回执，记录才是交付物，所以这里必须查磁盘，不能只查我自己的措辞。
 *
 * 判据故意宽松，只拦"根本没落地"：
 *   · detail 写「本次无新功能」或压根没给 `.md` 路径 → 不校验（放行，交给 quickRef 那边管）；
 *   · 给了路径但三种拼法都找不到文件 → 拦下；
 *   · 文件在但今天没动过（12 小时内没改）→ 拦下，因为本轮该写的没写。
 *
 * @param {string|string[]} root 候选根（本会话记忆根：归档根优先，cwd 兜底）。
 *   2026-12-31 起接受**数组**：校验必须与提示词/写入闸门同一把尺子（归档根），
 *   只认 cwd 会把「写在归档根里的叶子」打回（异环会话事故）。
 * @param {string} detail 模型填的 detail 文本。
 * @param {number} [maxAgeMs] 认为"本轮写过"的时间窗。
 * @returns {{checked:boolean, ok:boolean, found:string, stale:boolean, tried:string[]}}
 */
export function verifyRecordLanded(root, detail, maxAgeMs = 0) {
  const text = typeof detail === 'string' ? detail.trim() : '';
  // 2026-12-09 修洞⑥：只有**整段就是**「本次无新功能」才豁免。
  // 原来的 /本次无新功能/.test(text) 是子串匹配 —— 写「本次无新功能；详见 09-x.md」也能整套跳过校验。
  if (text === '' || (text.length <= 12 && /^本次无新功能/.test(text))) {
    return { checked: false, ok: true, found: '', stale: false, tried: [], missing: [], foundAll: [] };
  }
  // 2026-12-09 保险：detail 里可能写着网址（https://x/y.md），那不是磁盘路径，
  // 当成路径去查会误打回；超长文本也可能让正则空转，先截 4000 字。
  // 2026-12-09 修洞⑦：这里原来截 4000 字，结果路径写在 4000 字之后时整段不被校验、
  const names = (text.match(/[^\s，。；、："“”'‘’（）()【】\[\]{}<>|]+\.md/g) || [])
    .filter((n) => !/^(https?|file):/.test(n) && !n.includes('://'))
    .map((n) => n.replace(/^[（(\[]+/, ''));
  if (names.length === 0) {
    return { checked: false, ok: true, found: '', stale: false, tried: [], missing: [], foundAll: [] };
  }
  // 2026-12-31：root 可以是一组候选根（会话的记忆根：归档根 → … → cwd）。
  // 每个根试同样三种拼法，任一命中即算落地。
  const rawRoots = Array.isArray(root) ? root : [root];
  const bases = [];
  for (const candidateRoot of rawRoots) {
    if (typeof candidateRoot !== 'string' || candidateRoot.trim() === '') continue;
    let abs = '';
    try { abs = nodePath.resolve(candidateRoot); } catch { continue; }
    if (!bases.some((x) => x.toLowerCase() === abs.toLowerCase())) bases.push(abs);
  }
  if (bases.length === 0) return { checked: false, ok: true, found: '', stale: false, tried: [], missing: [], foundAll: [] };

  // 2026-12-09 修洞①：joinPath 只拼字符串、不规范化。detail 里写 ../../x.md 会拼出
  // 项目外的真实文件，被当成"记录已落地"。候选一律先规范化、再验是否落在某个根之内。
  const insideBase = (p) => {
    let abs = '';
    try { abs = nodePath.resolve(p); } catch { return false; }
    const key = abs.toLowerCase();
    return bases.some((baseAbs) => {
      const baseKey = baseAbs.toLowerCase();
      return key === baseKey || key.startsWith(baseKey + nodePath.sep);
    });
  };

  const tried = [];
  const foundList = [];
  const missing = [];
  let stale = false;
  let staleFile = '';
  for (const raw of names) {
    const p = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    const last = p.split('/').pop();
    let hit = '';
    const cands = [];
    for (const base of bases) {
      cands.push(joinPath(base, p));
      cands.push(joinPath(joinPath(base, MEMORY_SUBDIR), p));
      cands.push(joinPath(joinPath(base, MEMORY_SUBDIR), joinPath('功能详解', last)));
    }
    for (const c of cands) {
      if (!insideBase(c)) continue;
      tried.push(c);
      if (!existsSync(c)) continue;
      hit = c;
      break;
    }
    if (hit === '') {
      for (const base of bases) {
        const treeHit = findLeafByBaseName(joinPath(joinPath(base, MEMORY_SUBDIR), '功能详解'), last);
        if (treeHit !== '' && insideBase(treeHit)) { tried.push(treeHit); hit = treeHit; break; }
      }
    }
    if (hit === '') { missing.push(last); continue; }

    // 2026-12-09 修洞②：空文件等于没写（写失败也是 0 字节），旧实现只查 exists 就放行。
    // 判据用"内容 trim 后为空"，不用字节数 —— 4 字节的合法标题不该被误打。
    // 2026-12-09 加固：别为判空把几 MB 的演进文件整个读进来。先看大小 ——
    // 0 字节必然是空；超过 1MB 必然有内容（不读全文）；其余才读全文 trim。
    let size = 0;
    try { size = statSync(hit).size; } catch { size = 0; }
    if (size === 0) { missing.push(`${last}（文件是 0 字节，等于没写）`); continue; }
    if (size <= 1024 * 1024) {
      let body = '';
      try { body = readFileSync(hit, 'utf8'); } catch { body = ''; }
      if (body.trim() === '') { missing.push(`${last}（文件是空的，等于没写）`); continue; }
    }

    foundList.push(hit);
    // 2026-12-09 修洞③：「今天改过」不能用固定 12 小时顶替 —— 凌晨 2 点报备时，
    // 昨晚 18 点写的叶子距现在才 8 小时，会被算成"本轮刚写"（真机上会误放行）。
    // 新口径：同一天一律算新鲜；跨了日则给 3 小时宽限（跨午夜的长会话不受冤）。
    const now = Date.now();
    let mtime = now;
    try { mtime = statSync(hit).mtimeMs; } catch { mtime = now; }
    const grace = maxAgeMs > 0 ? maxAgeMs : 3 * 60 * 60 * 1000;
    const a = new Date(mtime);
    const b = new Date(now);
    const sameDay = a.getFullYear() === b.getFullYear()
      && a.getMonth() === b.getMonth()
      && a.getDate() === b.getDate();
    if (!sameDay && (now - mtime) > grace) { stale = true; staleFile = hit; }
  }

  // 2026-12-09 修洞⑤：detail 里列了几份叶子，就要求**全部**落地。
  // 旧实现找到第一份就 break，于是"另一份没写"照样能过。
  return {
    checked: true,
    ok: missing.length === 0 && foundList.length > 0,
    found: foundList[0] ?? '',
    foundAll: foundList,
    stale,
    staleFile,
    missing,
    tried,
  };
}

/**
 * 校验 `quickRef` 里引号抱起来的那句话**真的出现在速查里**。
 *
 * 同样只拦"完全没写进去"：quickRef 里没带「」『』引号时直接放行
 * （模型可能只写了描述性的话，那种情况靠 detail 那侧兜底）。
 *
 * 2026-12-09 修洞④：引号内容上限原为 60 字，超长引用**整个匹配不上**，
 * 于是 checked=false 静默放行 —— 校验在最该管的长句上反而失效。放宽到 200 字，
 * 并禁止跨行（跨行会把两行残引号连成一句本来不存在的字符串）。
 *
 * @param {string|string[]} root 候选根（本会话记忆根：归档根优先，cwd 兜底）。
 * @param {string} quickRef 模型填的 quickRef 文本。
 * @returns {{checked:boolean, ok:boolean, missing:string[]}}
 */
export function verifyQuickRefLanded(root, quickRef) {
  const text = typeof quickRef === 'string' ? quickRef.trim() : '';
  // 同上：子串匹配会让「本次无新功能；另见「某句」」整体逃过校验。
  if (text === '' || (text.length <= 12 && /^本次无新功能/.test(text))) return { checked: false, ok: true, missing: [] };
  const rawRoots = Array.isArray(root) ? root : [root];
  const bases = [];
  for (const candidateRoot of rawRoots) {
    if (typeof candidateRoot !== 'string' || candidateRoot.trim() === '') continue;
    let abs = '';
    try { abs = nodePath.resolve(candidateRoot); } catch { continue; }
    if (!bases.some((x) => x.toLowerCase() === abs.toLowerCase())) bases.push(abs);
  }
  if (bases.length === 0) return { checked: false, ok: true, missing: [] };
  // 两个规范位置都认（归档根\记忆\速查记忆.md / 归档根\速查记忆.md），每个候选根都试。
  let body = '';
  for (const base of bases) {
    for (const quickPath of [
      joinPath(joinPath(base, MEMORY_SUBDIR), '速查记忆.md'),
      joinPath(base, '速查记忆.md'),
    ]) {
      if (!existsSync(quickPath)) continue;
      try { body = readFileSync(quickPath, 'utf8'); } catch { body = ''; }
      if (body !== '') break;
    }
    if (body !== '') break;
  }
  if (body === '') return { checked: false, ok: true, missing: [] };
  const quoted = [];
  const re = /[「『]([^」』\r\n]{2,200})[」』]/g;
  let m = re.exec(text);
  while (m !== null) { quoted.push(m[1].trim()); m = re.exec(text); }
  if (quoted.length === 0) return { checked: false, ok: true, missing: [] };
  const missing = quoted.filter((s) => s !== '' && !body.includes(s));
  return { checked: true, ok: missing.length === 0, missing };
}

/** 轮记**读取**工具名（2026-11-26：轮记按预算移出上下文后，模型靠它回查）。 */
export const ROUND_NOTE_READ_TOOL_NAME = 'round_note_read';

/**
 * `round_note_read` 的**无命中计数**，按会话记。
 *
 * 为什么要有（2026-11-28 真机事故）：某个对话里模型连续调了 **30+ 次** `round_note_read`，
 * 每次换一个关键词 —— 因为命中 0 条时工具回了一句「试试换关键词」，
 * 那等于**在教它循环**：换词 → 还是 0 → 又收到"试试换关键词" → 再换。
 * 模型的停止条件被这句话拿掉了。
 *
 * 现在改成：同会话连续无命中计数，第 3 次起明确要求**停止换词**；
 * 同一个关键词再查直接回「刚查过，结果一样」，不给第二次机会。
 * 命中一次即清零（说明工具本身是好的，只是这个词没有）。
 *
 * 跨轮不隔离是有意的：一次工具循环本来就可能跨 turn 边界，
 * 按"最后一次调用起 30 分钟"过期，避免把隔天的查询算进来。
 */
const ROUND_NOTE_MISS = new Map();
const ROUND_NOTE_MISS_TTL_MS = 30 * 60 * 1000;
const ROUND_NOTE_MISS_LIMIT = 3;
/** 连续查不到到上限后，**直接不许调用**的时长（毫秒）。
 *  2026-11-28 用户定案：「同一个东西查三次还没查到，直接暂时不给调用」。
 *  为什么不能只靠提示语：真机某会话 turn=31 单轮调用 160 次，让模型"自己停"从头到尾没生效。 */
const ROUND_NOTE_BLOCK_MS = 30 * 1000;

/**
 * 构造"没查到"的返回正文。
 *
 * 抽成纯函数是为了**可测**：这类"提示语"改坏了不会抛异常，只会让模型悄悄进循环，
 * 没有断言就等于没改（本次事故就是这么来的）。
 *
 * @param missCount - 本次是连续第几次无命中（从 1 开始）。
 * @param keyword - 本次查询的关键词。
 * @param repeated - 这个关键词此前是否已经查过。
 * @returns 给模型看的正文。
 */
export function roundNoteMissHint(missCount, keyword, repeated) {
  const kw = String(keyword ?? '');
  if (repeated) {
    return `「${kw}」这个关键词你刚查过，结果一样：**没有命中**。`
      + '同一个词再查不会变，别重复查它 —— 换词或直接回答用户。';
  }
  if (missCount >= ROUND_NOTE_MISS_LIMIT) {
    return `「${kw}」没有命中。这已经是连续第 ${missCount} 次查不到，**停止换关键词硬找**。`
      + '轮记里没有就是没有：直接告诉用户没找到，或改用 quick_ref_read 查速查，不要再试新词。';
  }
  if (missCount === 1) {
    return `「${kw}」没有命中。轮记里确实没有这条 —— 想找历史决定可改用 quick_ref_read 查速查；确有必要才换一个词，不要连续换词硬找。`;
  }
  return `「${kw}」没有命中（连续第 ${missCount} 次）。再换一次查不到就停，不要继续找。`;
}

/**
 * 冷却期把 `round_note_read` 从**这个会话的工具列表**里摘掉（2026-11-28 用户要求）。
 *
 * 为什么不是"返回错误"而"移除"：实测（目标会话 turn33）返回"暂停调用"后模型仍连调 85 次，
 * 说明它不看内容、只看工具还在不在。不给工具，它就没得调。
 *
 * `ctx.tools.restrict({ deny })` 返回 dispose，**到期必须撤销** ——
 * 否则这个会话永远看不到该工具，比死循环更糟。
 */
function hideRoundNoteToolDuringCooldown(exec, gate) {
  const tools = exec?.agent?.ctx?.tools;
  if (typeof tools?.restrict !== 'function') return;
  // 已经摘过一次就别叠：restrict 每调一次叠一层，叠多了撤不干净。
  if (typeof gate.hideDispose === 'function') return;
  try {
    const dispose = tools.restrict({ deny: [ROUND_NOTE_READ_TOOL_NAME] });
    if (typeof dispose !== 'function') return;
    gate.hideDispose = dispose;
    const timer = setTimeout(() => {
      releaseRoundNoteToolHide(gate);
    }, ROUND_NOTE_BLOCK_MS + 50);
    // 别因为这个定时器拖住进程退出。
    if (typeof timer?.unref === 'function') timer.unref();
  } catch (error) {
    recordBoot('round-note-gate', `restrict FAILED: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 撤销上面那次工具隐藏（幂等：调两次不会炸，也不会多撤）。 */
function releaseRoundNoteToolHide(gate) {
  const dispose = gate?.hideDispose;
  if (typeof dispose !== 'function') return;
  gate.hideDispose = undefined;
  try { dispose(); } catch { /* agent 已销毁 */ }
}

/**
 * 在归档根下定位一个记忆文件（记忆四件套都在根下或其子目录里）。
 *
 * @param config - 归一化配置。
 * @param name - 文件名（如 `速查记忆.md`）。
 * @returns 命中路径；都没找到返回空串。
 */
function findMemoryFile(config, name, session) {
  const fileName = typeof name === 'string' ? name.trim() : '';
  if (fileName === '') return '';
  // 「该读哪一份」不在这里自己判：交给 memory-backup 的 `resolveLiveMemoryFile`，
  // 它认得备份/冷存档（`临时备份`/`留档`）、同一根内多个候选按 mtime 取最新。
  // 2026-12-05 真机：读取端自己判的时候，`留档` 里的两个月旧档被当成现役正文读到。
  //
  // ⚠️ 2026-12-12 串味修复：根顺序曾经是 `config.archiveRoots` 打头，
  // 于是同时在开多个项目时，A 项目里搜到的可能是 B 项目的记录（用户截图实证：
  // 插件项目里查「装饰 字幕 导出 码率」命中 `…\剪辑配音插件\记忆\速查记忆.md`）。
  // 现在读取侧只认「本会话自己的根」；**配置里的其它项目根不再自动纳入**。
  const roots = rootsForRead(config, session);
  return resolveLiveMemoryFile(roots, fileName, config.memoryBackupMarker);
}

/**
 * 读取侧的「记忆根」候选顺序（2026-12-12 为修「跨项目串味」而定）。
 *
 * 顺序：会话自己声明的 → 会话绑定的 → 记住表 → 会话工作目录；
 * **全部为空**（连会话都认不出来）才退回 `config.archiveRoots`。
 *
 * 与写入侧的 `rootsOf` 有意不同：写入侧要支持"配置里多个归档根都能写"，
 * 读取侧必须"只读这个项目的"——读错项目比写错更难发现，因为它看起来像有记录。
 *
 * @param {object} config
 * @param {object} [session]
 * @returns {string[]}
 */
function rootsForRead(config, session) {
  const roots = [];
  const push = (root) => {
    if (typeof root !== 'string' || root.trim() === '') return;
    if (roots.some((existing) => existing.toLowerCase() === root.toLowerCase())) return;
    roots.push(root);
  };
  for (const root of session?.declaredRoots ?? []) push(root);
  const sid = sessionIdOf(session);
  const cwd = sessionCwdOf(session);
  try {
    const bound = boundArchiveRoot(config, { sessionId: sid, cwd });
    if (bound && typeof bound.root === 'string') push(bound.root);
  } catch { /* 绑定表坏了就当没有，不要因此读错项目 */ }
  try {
    const remembered = storedRoot(loadRootStore(), { sessionId: sid, cwd });
    if (remembered && typeof remembered.root === 'string') push(remembered.root);
  } catch { /* 同上 */ }
  // 「上次写入落在哪个根」：会话自己的快照，比 cwd 可信（写入侧成功后才会置这个值）。
  // 不认它的话，记忆不在 cwd 里、又没在消息里声明过的项目会读不到速查（2026-12-12 回归测试抓到）。
  if (typeof session?.claimedRoot === 'string') push(session.claimedRoot);
  push(cwd);
  if (roots.length > 0) return roots;
  return [...(config.archiveRoots ?? [])];
}

/**
 * 读一个文件为 UTF-8 文本；路径空、不存在、读失败都返回空串。
 *
 * 为什么单独包一层：`findMemoryFile` 找不到时返回空串，而 `readFileSync('')`
 * 会抛异常。提示段装配里**任何一处抛异常都会打死整个提示**，所以这里必须
 * 稳到"读不到就返回空串"，让上层用 `if (txt)` 判断即可。
 *
 * @param {string} p - 文件路径（可为空）
 * @returns {string}
 */
function readUtf8Safe(p) {
  if (typeof p !== 'string' || p.length === 0) return '';
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

/**
 * 在 `记忆/功能详解` 下按名字找一份详解，读它的开头若干行。
 *
 * 递归是必须的：详解按大类分文件夹（`05-提示与巡检/11-xxx.md`），
 * 模型给的往往只是"11-轮记面板为什么空"这种片段。
 *
 * @param config - 归一化配置。
 * @param hint - 文件名片段（可带子目录）。
 * @param maxLines - 最多读多少行。
 * @param rootsOverride - 明确给的记忆根（可为「记忆」目录本身，也可为含 `记忆/` 的归档根）。
 *   给了就**只**在这些根里找，不再回落到 `config.archiveRoots` —— 后者是全局配置，
 *   在「每个会话自己的归档根」项目里它不是这个会话的根，会搜不到（2026-12-31 真机：
 *   异环会话 detail 只回地图不读正文的根因）；回落到别人的根还会读错项目。
 * @returns `{ path, text }`；没找到时 path 为空串。
 */
export function readMemoryDetail(config, hint, maxLines = 80, rootsOverride) {
  const needle = String(hint ?? '').trim();
  if (needle === '') return { path: '', text: '' };
  const override = Array.isArray(rootsOverride)
    ? rootsOverride.filter((r) => typeof r === 'string' && r.trim() !== '')
    : [];
  const roots = override.length > 0 ? override : [...(config.archiveRoots ?? [])];
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4 || found.length > 0) return;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length > 0) return;
      const full = join(dir, entry.name);
      // 跳过备份与冷存档：`记忆\临时备份\`（轮次快照）和 `记忆\留档\`（超保留数的
      // 未压缩完整档）里都是**旧版**。按名字递归找详解时若扫进去，会把旧版当现役正文。
      // 2026-11-25 只排除了临时备份；2026-12-05 真机发现留档漏了（quick_ref_read 的
      // detail 返回了两个月前的旧速查）。判据统一由 memory-backup 提供，别再各写一份。
      if (isColdStoragePath(full)) continue;
      if (isSnapshotName(entry.name, config.memoryBackupMarker)) continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.name.endsWith('.md')
        && (entry.name.includes(needle) || full.replace(/\\/g, '/').includes(needle))) {
        found.push(full);
      }
    }
  };
  for (const root of roots) {
    // override 可能直接是「记忆」目录（memoryRootOf 的返回值）：那样不能再拼一层 记忆。
    walk(nodePath.basename(root) === MEMORY_SUBDIR ? root : join(root, MEMORY_SUBDIR), 0);
    if (found.length > 0) break;
  }
  if (found.length === 0) return { path: '', text: '' };
  const path = found[0];
  try {
    const lines = readFileSync(path, 'utf8').split(/\r?\n/).slice(0, maxLines);
    return { path, text: lines.join('\n') };
  } catch {
    return { path, text: '' };
  }
}

/**
 * 注册 `quick_ref_read`：读速查记忆并按关键词定位，**自动让「强制读速查」闸门认账**。
 *
 * 输出分两段：命中行（索引条目，带行号与指针）＋可选下钻的详解正文。
 * 一次调用顶得上"grep 速查 → 挑指针 → 再 read 详解"三步，而且是结构化返回。
 *
 * @param ctx - 插件上下文。
 * @param config - 归一化配置。
 * @param runtime - 运行时对象。
 */
export function registerQuickRefTool(ctx, config, runtime) {
  // 语义这一路的引擎（2026-12-12 合并进来）：惰性创建，一个进程一份。
  // 挂在闭包里而不是 runtime 上，是为了让关掉 `registerSearchTool` 时**根本不创建**它。
  let RETRIEVAL = null;
  const retrievalService = () => {
    if (RETRIEVAL) return RETRIEVAL;
    RETRIEVAL = createRetrievalService({
      dataDir: defaultDataDir(),
      pluginDir: pluginRootOf() || process.cwd(),
      // ctx.logger 去向在本机不可观测；本地检索的会话后端/回退/建库耗时同时写 boot.log 的 local-search 分类。
      log: (m) => {
        try { ctx.logger?.('hard-constraints')?.info?.(m); } catch { /* 宿主日志缺席不影响检索 */ }
        try { recordBoot('local-search', String(m)); } catch { /* 取证日志失败绝不能影响检索 */ }
      },
      resolveRoot: (session) => resolveSessionRoot({
        config,
        session,
        sid: sessionIdOf(session),
        cwd: sessionCwdOf(session),
        boundOf: boundArchiveRoot,
        storedOf: storedRoot,
        loadStore: loadRootStore,
        isMemoryRoot: looksLikeMemoryRoot,
      }),
    });
    return RETRIEVAL;
  };

  // scope=files 的工作区文件搜索引擎（2026-12-29）：同样惰性创建、一个进程一份。
  let FILE_SEARCH = null;
  const fileSearchService = () => {
    if (FILE_SEARCH) return FILE_SEARCH;
    FILE_SEARCH = createFileSearchService({
      dataDir: defaultDataDir(),
      pluginDir: pluginRootOf() || process.cwd(),
      log: (m) => {
        try { ctx.logger?.('hard-constraints')?.info?.(m); } catch { /* 宿主日志缺席不影响检索 */ }
        try { recordBoot('local-search', String(m)); } catch { /* 记日志失败绝不能影响检索 */ }
      },
    });
    return FILE_SEARCH;
  };

  // ───────── 启动预热（2026-12-12 用户提议：「dsh 启动的时候自动开始建」） ─────────
  //
  // 问题：`retrievalService()` 是**懒的**（第一次工具调用才创建引擎），所以从 DSH 启动
  // 到第一次搜索之间索引一点没建。碰上需要整库重建的日子（换模型／升 INDEX_VERSION／
  // 首次安装，真机 35~92 秒），这段空白就纯浪费，第一次搜索还撞在建库窗口里。
  //
  // 做法：① 会话活跃时预热该会话的归档根（**主力**：3 秒后跑，等整库建完）；
  //      ② 启动后 60 秒兜一次底，且「会话预热已覆盖任何根」就跳过（真机读数见下）。
  // 成本：缓存完好时 500ms，需要补算几十块时约 130ms，需要整库重建时自动丢后台。
  // 延迟启动是为了不和 DSH 自身的初始化抢 CPU；unref 让它绝不阻止进程退出。
  const warmedRoots = new Set();
  function warmRoot(root, why) {
    if (typeof root !== 'string' || root.trim() === '') return;
    const key = root.toLowerCase();
    if (warmedRoots.has(key)) return;
    warmedRoots.add(key);
    // 启动预热的 60 秒等待由调用处自己排（那里还要判「会话预热是否已覆盖」），
    // 所以这里对 startup 不再重复延时 —— 否则叠成 75 秒，兜底也兜得太晚。
    const delayMs = why === 'startup' ? 0 : 3000;
    // 启动预热不等整库：启动时不知道用户会打开哪个项目，万一是别的项目的根，
    // 等它整库重建 92 秒纯属白烧 CPU（byWorkspace 里那些根就是别的项目的）。
    // 会话预热才等 —— 那是用户真要用的根。
    const waitForFullBuild = why !== 'startup';
    const t = setTimeout(() => {
      try {
        void retrievalService().warm(root, { waitForFullBuild }).then((st) => {
          // ⚠️ 必须用 recordBoot：`ctx.logger` 的去向在本机不可观测（apply.js:2096 原话），
          // 上一版写 ctx.logger.info 的结果 = 真机上一条预热日志都看不到，无法判断跑没跑。
          recordBoot('预热', `why=${why} root=${root} ${st
            ? `chunks=${st.chunks} vectorReady=${st.vectorReady} building=${st.vectorBuilding} backend=${st.backend} provider=${st.provider}${st.gpuFallbackReason ? ' gpuFallback=' + st.gpuFallbackReason : ''}`
            : '无返回'}`);
        }).catch((e) => {
          warmedRoots.delete(key);  // 失败允许下次再试（别把一次失败记成"已预热"）
          recordBoot('预热', `why=${why} 失败 root=${root} ${(e && e.message) || e}`);
        });
      } catch (e) {
        warmedRoots.delete(key);
        recordBoot('预热', `why=${why} 同步失败 root=${root} ${(e && e.message) || e}`);
      }
    }, delayMs);
    t.unref?.();
  }
  // ① 启动预热：只取 rootStore 里记过的**一个**归档根（拿不到就什么都不做，绝不猜路径）。
  //    只取 1 个：多取只会多抢 CPU，而真正要用的那个根由 ② 精确预热。
  //
  // ⚠️ 2026-12-12 真机读数推翻了「先把 roots[0] 预热着」这个想法：
  //    boot.log 显示会话预热 16:14:57 就完成（根=当前项目，3302 块），
  //    而启动预热 16:15:11 才跑，预热的是 rootStore 里排第一的**别人项目**
  //    （车万女仆 53314 块 —— 光是读它的 vec.bin 就是 ~52MB IO 和常驻内存）。
  //    也就是说：会话预热**总是更早、更准**（早 14 秒，根还正确），
  //    启动预热在这台机器上除了替别的项目白读 52MB 没有任何收益。
  //    所以加两道闸：等 60 秒（让会话预热先有机会），并**只要已经预热过任何根就跳过**。
  //    真正需要它的场景只剩一个：60 秒内一点会话活动都没有（纯 API 调用），那时兜一次底。
  try {
    const store = loadRootStore();
    const roots = Object.values(store.byWorkspace ?? {})
      .map((v) => (v && typeof v.root === 'string' ? v.root : ''))
      .filter((r) => r !== '');
    if (roots.length > 0) {
      const t = setTimeout(() => {
        // 会话预热已经跑过 → 启动预热没有任何补充价值，直接跳过（省一次 52MB 读）
        if (warmedRoots.size > 0) {
          recordBoot('预热', `启动预热跳过：会话预热已覆盖 ${warmedRoots.size} 个根`);
          return;
        }
        warmRoot(roots[0], 'startup');
      }, 60000);
      t.unref?.();
    } else recordBoot('预热', '启动预热跳过：rootStore 里没有归档根记录');
  } catch (e) {
    recordBoot('预热', `读取 rootStore 失败：${(e && e.message) || e}`);
  }
  // ② 会话一活跃就预热该会话的归档根。放在**这个函数内部**而不是 apply 主体：
  //    `warmRoot`/`retrievalService` 都是这里的闭包变量，放外面会 ReferenceError
  //    （而且会被 neverThrow 吞掉 → 静默不预热，看起来"做了"其实没做）。
  //    ⚠️ 必须判 `ctx.on` 存在：测试里的假 ctx 只有 tools.register，没有 on，
  //    直接调会把 registerQuickRefTool 整个炸掉（smoke/tool-owner-* 四个测试一起红）。
  //    ⚠️ 不用 `neverThrow` 包：它是 createRuntime 的内部函数，`module-layer-scope` 明文禁
  //    在别处裸用（本轮就是这么红的一条）。这里自己 try/catch，效果一样。
  // ③ 文件语料（2026-12-29）：会话一活跃就在后台把该会话工作区的文件索引起来
  //    （第一次建 8000+ 块，缓存好后只补改动的块）。不挡任何请求：waitForFullBuild=false，
  //    向量在 build() 里丢后台；只有 status 写进 boot.log。
  const warmedFileRoots = new Set();
  function warmFileRoot(root) {
    if (typeof root !== 'string' || root.trim() === '') return;
    const key = root.toLowerCase();
    if (warmedFileRoots.has(key)) return;
    warmedFileRoots.add(key);
    const t = setTimeout(() => {
      try {
        void fileSearchService().warm(root, { waitForFullBuild: false }).then((st) => {
          recordBoot('预热', `files why=session root=${root} ${st ? `chunks=${st.chunks} vectorReady=${st.vectorReady} building=${st.vectorBuilding} backend=${st.backend}` : '无返回'}`);
        }).catch((e) => {
          warmedFileRoots.delete(key);
          recordBoot('预热', `files 预热失败 root=${root} ${(e && e.message) || e}`);
        });
      } catch (e) {
        warmedFileRoots.delete(key);
        recordBoot('预热', `files 预热同步失败 root=${root} ${(e && e.message) || e}`);
      }
    }, 5000);
    t.unref?.();
  }
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session) => {
      try {
        const { root } = resolveSessionRoot({
          config, session,
          sid: sessionIdOf(session), cwd: sessionCwdOf(session),
          boundOf: boundArchiveRoot, storedOf: storedRoot,
          loadStore: loadRootStore, isMemoryRoot: looksLikeMemoryRoot,
        });
        if (root) warmRoot(root, 'session');
        warmFileRoot(sessionCwdOf(session));
      } catch (e) {
        // 不许静默：上一版这里是个空 catch，解析一失败就"看起来做了、其实没做"。
        recordBoot('预热', `会话根解析失败：${(e && e.message) || e}`);
      }
    });
  }
  registerToolSafe(ctx, ourTool({
    name: QUICK_REF_TOOL_NAME,
    description:
      '本项目的**唯一搜索工具**：既能搜记忆树（速查／详解），也能搜工作区文件内容（代码／文档）。'
      + '默认 scope=memory（搜记忆树）——三种用法：'
      + '① 给 `keyword` → 返回命中条目（编号＋标题＋命中理由）——只是索引摘要（一行），正文在详解里；'
      + '② **什么都不给** → 返回整张「记忆地图」（速查章节＋8 大类＋全部叶子编号与标题，约 7 KB）——'
      + '**不知道该搜什么词时就用它**，不用猜；'
      + '③ 给 `detail` → 顺指针把那份详解**正文**读回来（把命中的编号或标题贴进去即可，如 "05.11"）；'
      + '搜到**和当前任务相关**的命中，就值得把它的正文读一下——里面可能写着现成做法或踩过的坑。'
      + '**要搜代码 / 文件内容 → 传 `scope:"files"`**（原来用 grep 的场合都用它）：'
      + '`keyword` 给字符串或正则（如 `FOLD_NOTE_TEXT`、`整轮|wholeTurn`），可加 `path` 限定目录、`include` 过滤文件名；'
      + '结果分三组：双重命中（词法＋语义都中）／仅词法命中（只有字面命中）／仅模型命中（按意思捞的，用前核对原文）。'
      + '⚠️ 搜到 0 条**不代表没有记录**：可能是关键词不对。工具会把「没搜到」明说，并给出沾边候选。',
    parameters: {
      keyword: {
        type: 'string',
        // ⚠️ 2026-12-07 起 **不再 required**：不带关键词 = 要看地图。
        // 上一版它是必填，空着调直接 `ok:false` —— 等于把"浏览树"这条路焊死，
        // 模型只能猜词，猜错就 0 命中，然后以为"这里没做过"。这是用户点名要修的病灶。
        description: '要定位的关键词：功能名、文件名、报错原文、函数名、口语说法都行。'
          + '**留空或省略 = 返回整张记忆地图**（不知道搜什么词时用这个）。'
          + 'scope=files 时是要找的字符串或正则。',
      },
      scope: {
        type: 'string',
        description: '搜哪儿：省略或 "memory" = 搜记忆树（速查/详解，默认）；'
          + '"files" = 搜工作区文件内容（代码/文档，替代原来的 grep）。',
      },
      path: {
        type: 'string',
        description: '仅 scope=files：限定目录或文件（相对会话工作目录；省略＝整个工作区）。',
      },
      include: {
        type: 'string',
        description: '仅 scope=files：文件名过滤，一个 glob（如 "*.mjs"、"*.{js,ts}"），不是列表。',
      },
      detail: {
        type: 'string',
        description: '要下钻的详解：写命中的编号或标题／文件名片段（如 "05.11"、"11-轮记面板为什么空"）。命中行只有摘要，正文靠它读。',
      },
      max: {
        type: 'number',
        description: '最多返回几条命中，默认 33（下限 11、上限 33）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          file: { type: 'string', required: true },
          hits: { type: 'array', required: true },
          nearMisses: { type: 'array', required: true },
          map: { type: 'string', required: true },
          // 单一来源：见文件顶部 QUICKREF_OUT_PROPS（schema 与运行时断言共用一张表）。
          ...QUICKREF_OUT_PROPS,
        },
      },
      render: (_args, value) => {
        const lines = [];
        // ── scope=files：工作区文件搜索（2026-12-29，取代原生 grep）──
        if (value?.scopeUsed === 'files') {
          const fHits = Array.isArray(value?.fileHits) ? value.fileHits : [];
          const fSem = Array.isArray(value?.fileSemantic) ? value.fileSemantic : [];
          const dbl = fHits.filter((m) => m?.tag === 'double');
          const lex = fHits.filter((m) => m?.tag !== 'double');
          if (fHits.length === 0 && fSem.length === 0) {
            lines.push(`文件搜索未命中：${value?.fileNote || value?.fileRoot || ''}`);
            lines.push('这**不代表没有**：可能关键词/正则不对，或文件不在工作区（换词、去掉 include、换个 path 再试）。');
          } else {
            lines.push(`文件搜索：${value?.fileRoot ?? ''}（词法命中 ${fHits.length} 行：双重 ${dbl.length} ｜ 仅词法 ${lex.length} ｜ 仅模型 ${fSem.length}）`);
            if (dbl.length > 0) {
              lines.push('', `【双重命中】${dbl.length} 行（字面命中，语义也选中了这一段）`);
              for (const m of dbl) lines.push(`  ★ ${m.path}:${m.line}  ${String(m.text ?? '').slice(0, 200)}`);
            }
            if (lex.length > 0) {
              lines.push('', `【仅词法命中】${lex.length} 行`);
              for (const m of lex) lines.push(`  ${m.path}:${m.line}  ${String(m.text ?? '').slice(0, 200)}`);
            }
            if (fSem.length > 0) {
              lines.push('', `【仅模型命中】${fSem.length} 段（按意思捞的，没有字面命中——用前先核对原文）`);
              for (const c of fSem) {
                const score = typeof c?.score === 'number' ? ` (${c.score.toFixed(3)})` : '';
                lines.push(`  · ${c?.title ?? ''}`);
                lines.push(`    ${c?.path ?? ''}:L${c?.startLine ?? '?'}-L${c?.endLine ?? '?'}${score}`);
                if (typeof c?.head === 'string' && c.head !== '') lines.push(`      ${c.head.slice(0, 120)}`);
              }
            }
            if (typeof value?.fileNote === 'string' && value.fileNote !== '') lines.push('', `（${value.fileNote}）`);
          }
          if (typeof value?.truncated === 'string' && value.truncated !== '') {
            lines.push('', `⚠️ ${value.truncated}`);
          }
          lines.push('', `闸门：${value?.gate ?? ''}`);
          return [{ type: 'text', text: lines.join('\n') }];
        }
        // 2027-01-01：只给 detail 时别把整张「记忆地图」（约 5.3KB）顶在正文前面。
        // 真机实测 turn234 两次 detail 各 10.1K/9.2K 字，其中地图占 5,323 字 ×2 = 55% 是白带的；
        // 模型要的是那份详解正文。只有「同时给了 keyword」（有命中列表）或没给 detail 才画地图。
        const detailOnly = typeof value?.detailText === 'string' && value.detailText !== ''
          && !(Array.isArray(value?.hits) && value.hits.length > 0)
          && !(Array.isArray(value?.semanticOnly) && value.semanticOnly.length > 0);
        if (typeof value?.map === 'string' && value.map !== '' && !detailOnly) {
          lines.push(value.map);
        }
        const hits = Array.isArray(value?.hits) ? value.hits : [];
        const sDouble = Array.isArray(value?.semanticDouble) ? value.semanticDouble : [];
        const sOnly = Array.isArray(value?.semanticOnly) ? value.semanticOnly : [];
        if (lines.length === 0 && !detailOnly) {
          // 2026-12-29 用户定：**结果只分三类，每条只出现一次**——
          // 两路都命中的不再在词法里重复说一遍（「兼顾的话也不要像现在两者都完整说了」）。
          const normPath = (p) => String(p ?? '').replace(/\\/g, '/').toLowerCase()
            .replace(/^记忆\//, '').replace(/^功能详解\//, '');
          const doubleByPath = new Map();
          for (const it of sDouble) {
            const k = normPath(it?.chunk?.relPath);
            if (k !== '' && !doubleByPath.has(k)) doubleByPath.set(k, it);
          }
          const doubleHits = hits.filter((h) => doubleByPath.has(normPath(h?.path)));
          const lexOnlyHits = hits.filter((h) => !doubleByPath.has(normPath(h?.path)));
          if (hits.length > 0 || sOnly.length > 0) {
            lines.push(`速查：${value?.file ?? ''}（双重 ${doubleHits.length} ｜ 仅词法 ${lexOnlyHits.length} ｜ 仅模型 ${sOnly.length}）`);
          }
          if (doubleHits.length > 0) {
            lines.push('', '【双重命中】词法＋语义都中（最可信）');
            for (const hit of doubleHits) {
              const it = doubleByPath.get(normPath(hit?.path));
              const why = Array.isArray(hit?.where) && hit.where.length > 0 ? `[${hit.where.join('/')}]` : '';
              const words = Array.isArray(hit?.matched) && hit.matched.length > 0 ? ` 词=${hit.matched.join(',')}` : '';
              const score = typeof it?.score === 'number' ? ` (${it.score.toFixed(3)})` : '';
              lines.push(`  ★ ${hit?.id ?? '?'}  ${hit?.title ?? ''}  ${why}${words}  → L${it?.chunk?.startLine ?? '?'}${score}`);
            }
          }
          if (lexOnlyHits.length > 0) {
            lines.push('', '【仅词法命中】');
            for (const hit of lexOnlyHits) {
              const why = Array.isArray(hit?.where) && hit.where.length > 0 ? `[${hit.where.join('/')}]` : '';
              const words = Array.isArray(hit?.matched) && hit.matched.length > 0 ? ` 词=${hit.matched.join(',')}` : '';
              lines.push(`  ${hit?.id ?? '?'}  ${hit?.title ?? ''}  ${why}${words}`);
            }
          }
          // 词法结果里没有、语义捞回来的：单列一组，并明说可信度低。
          // ⚠️ 2026-12-12：两路**总是同跑**（用户定），所以措辞不能再写"关键词没命中"——
          //    那样会被读成"整条查询词法零命中"，而实际是"这几条不在词法结果里"。
          //    只有词法真的 0 条时，才明说"本次词法零命中、全靠语义"。
          if (sOnly.length > 0) {
            const why = hits.length === 0
              ? '本次词法零命中，下面这些全靠语义判断捞回'
              : '词法结果里没有、由语义另捞回的';
            lines.push('', `【仅模型命中】${sOnly.length} 条（${why}，**可信度低于词法命中，用前先核对原文**）`);
            for (const it of sOnly) {
              const score = typeof it?.score === 'number' ? ` (${it.score.toFixed(3)})` : '';
              lines.push(`  · ${it?.chunk?.title ?? ''}`);
              lines.push(`    ${it?.chunk?.relPath ?? ''}:L${it?.chunk?.startLine ?? '?'}${score}`);
            }
          }
          if (hits.length === 0 && sOnly.length === 0) {
            // ⚠️ 这一段是用户 2026-12-07 点名要的措辞，逐句保留，别压缩成"没找到"：
            // 模型读到"没找到"就会断定"这里没做过"，然后就再也不看代码了。
            lines.push('没有搜索到。');
            lines.push('这**不代表没做过**：可能是这里确实没有记录，**也可能是关键词不对**。');
            lines.push('不要据此判定"这里没做过"就直接跳过 —— 请换一个说法再搜，或者直接看具体内容（代码／文件）。');
            const near = Array.isArray(value?.nearMisses) ? value.nearMisses : [];
            if (near.length > 0) {
              lines.push('', '沾边的几条（不保证是你要的，只是给个方向）：');
              for (const n of near) lines.push(`  ${n?.id ?? ''}  ${n?.title ?? ''}  （字面重叠 ${Math.round((n?.overlap ?? 0) * 100)}%）`);
            }
          }
          // 2026-12-31 用户报：模型搜了速查（拿到命中行）就不再用 detail 读正文。
          // 命中行**只是一行摘要**（编号＋标题＋命中词），正文在详解叶子里 —— 这一行把话说出来，
          // 同 `memory` 工具那句「要看正文就再调一次，带 id」；已经带了 detail 时不再多嘴。
          if ((hits.length > 0 || sOnly.length > 0)
            && !(typeof value?.detailText === 'string' && value.detailText !== '')) {
            // 不写具体编号进提示：会与命中行重复出现（test/quickref-three-groups 锁了「每条只出现一次」）。
        lines.push('', '（上面是索引摘要；和当前任务相关、读了能快速了解情况的那条，再调一次带 detail 读正文：把命中的编号或标题贴进去）');
          }
          // 语义这一路的状态（没就绪／没跑到／出错了）也要如实说，不能静默当"没有语义"。
          if (typeof value?.retrievalNote === 'string' && value.retrievalNote !== '') {
            lines.push('', `（语义这一路：${value.retrievalNote}）`);
          }
        }
        // 截断了就必须说：否则模型会把“显示 11 条”当成“总共 11 条”。
        if (typeof value?.truncated === 'string' && value.truncated !== '') {
          lines.push('', `⚠️ ${value.truncated}`);
        }
        if (typeof value?.detailText === 'string' && value.detailText !== '') {
          lines.push('', `── 详解 ${value?.detailPath ?? ''} ──`, value.detailText);
        }
        lines.push('', `闸门：${value?.gate ?? ''}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      const session = runtime.stateOf(exec.agent);
      const keyword = typeof args?.keyword === 'string' ? args.keyword.trim() : '';
      const detailHint = typeof args?.detail === 'string' ? args.detail.trim() : '';
      const wanted = Number(args?.max);
      // 2026-12-08 用户定：下限 11、上限 33；2026-12-09 用户定：不传时默认拉满 33。
      // 原来的 6/20 太窄——命中一多，6 条根本覆盖不到，而"截断了却不报"等于静默遗漏。
      const max = Number.isFinite(wanted) && wanted > 0
        ? Math.min(33, Math.max(11, Math.floor(wanted)))
        : 33;
      const scope = typeof args?.scope === 'string' ? args.scope.trim().toLowerCase() : '';
      const filePathArg = typeof args?.path === 'string' ? args.path.trim() : '';
      const includeArg = typeof args?.include === 'string' ? args.include.trim() : '';

      // ── scope=files：工作区文件搜索（2026-12-29 用户定：把 DSH 原生 grep 融进来） ──
      // 词法＝按行正则/字面（grep 的老用法）＋语义＝小向量模型；结果分三类（double/lexical/semantic）。
      // ⚠️ 它**不算读过速查**：强制读速查闸门仍要用 scope=memory（默认）的 keyword / 地图放行。
      if (scope === 'files') {
        const out = {
          ok: true, file: '', hits: [], nearMisses: [], map: '',
          detailPath: '', detailText: '', truncated: '', total: 0,
          semanticDouble: [], semanticOnly: [], retrievalMode: '', retrievalNote: '', rootSource: '',
          fileHits: [], fileSemantic: [], fileNote: '', fileRoot: '', scopeUsed: 'files',
          gate: '（scope=files 是文件搜索，不算读过速查；「强制读速查」闸门仍要用 scope=memory 的关键词查询或看地图放行。）',
        };
        const cwd = sessionCwdOf(session);
        if (cwd === '') {
          out.ok = false;
          out.fileNote = '拿不到会话工作目录（session.cwd 为空），没法搜文件';
          return out;
        }
        out.fileRoot = cwd;
        if (!keyword) {
          out.ok = false;
          out.fileNote = 'scope=files 需要给 keyword（要搜的字符串或正则）';
          return out;
        }
        try {
          const r = await fileSearchService().search(cwd, keyword, {
            path: filePathArg, include: includeArg, limit: 8, maxMatches: 80,
          });
          out.fileHits = r.hits;
          out.fileSemantic = r.semantic;
          out.fileNote = r.note;
          out.total = r.total;
          out.truncated = r.truncated
            ? '词法命中已截断（只显示前 80 行；可加 path / include 缩小范围）'
            : '';
        } catch (e) {
          out.ok = false;
          out.fileNote = '文件搜索出错：' + String((e && e.message) || e).slice(0, 200);
        }
        return out;
      }

      const file = findMemoryFile(config, config.memoryFiles.quick, session);

      /** 记一笔账。**0 命中照样放行，但必须明说"没搜到"。** */
      const account = (readLines, note) => {
        if (session === undefined) return '本会话状态未就绪，没记账（闸门不会因此放行）。';
        if (readLines <= 0) {
          // ⚠️ 2026-12-07 这里有一条**真实的规则冲突**，解法是两头都要：
          //
          //   用户的诉求：0 命中不许被当成"这里没做过"，更不能因此连代码都不看。
          //   错题本 73（2026-11-23 事故）：闸门解锁条件若不可达，会把会话锁死、
          //                               整轮零产出 —— 误拦的代价比漏检贵得多。
          //
          // 所以：
          //   · **闸门放行**（守住 73：模型必须能继续干活，不能因为搜错词被永久拦住）；
          //   · **但账要记，文案必须写成"没命中"**，把"可能是关键词不对"顶到眼前。
          //   · 同时把命中计数清零，让后续闸门文案里"命中 0 条"能被看见。
          //
          // 一句话：**放行不等于"这里没问题"，只等于"别卡死"。**
          session.quickRefEmptySearches = (session.quickRefEmptySearches ?? 0) + 1;
          session.quickRefRead = true;
          session.quickRefReadLines = Math.max(session.quickRefReadLines ?? 0, QUICKREF_MIN_LINES);
          return (
            '⚠️ 这次**没有搜索到任何东西**（命中 0 条）。闸门放行不因它卡住你，'
            + '但这**不代表"这里没做过"**：可能确实没有记录，**也可能是关键词不对**。'
            + '不要据此判定"这里没做过"就直接跳过 —— 换个说法再搜，'
            + '或**不带 keyword 调一次拿地图**，也可以直接看具体内容（代码／文件）。'
          );
        }
        const before = session.quickRefReadLines ?? 0;
        session.quickRefReadLines = before + Math.max(QUICKREF_MIN_LINES, readLines);
        session.quickRefRead = true;
        return `已记账 ${session.quickRefReadLines} 行（本次 ${note}），「强制读速查」闸门放行。`;
      };

      if (file === '') {
        return {
          ok: false, file, hits: [], nearMisses: [], map: '',
          detailPath: '', detailText: '', truncated: '', total: 0,
          semanticDouble: [], semanticOnly: [], retrievalMode: '', retrievalNote: '', rootSource: '',
          fileHits: [], fileSemantic: [], fileNote: '', fileRoot: '', scopeUsed: 'memory',
          gate: `没找到 ${config.memoryFiles.quick}：确认归档根是否已声明（config.archiveRoots）。`,
        };
      }

      // 记忆树（每次现算：文件可能刚被改过，缓存只会在这一轮里拖后腿）
      const tree = buildMemoryTree(memoryRootOf(file));
      const readBody = (leaf) => {
        try { return readFileSync(leaf.full, 'utf8'); } catch { return ''; }
      };
      const withAlias = tree.leaves.map((leaf) => ({
        ...leaf,
        aliases: extractAliases(leaf, readBody(leaf)),
      }));

      let map = '';
      let hits = [];
      let nearMisses = [];
      let readLines = 0;
      let hitTotal = 0;

      if (keyword === '') {
        // 不给关键词 = 要看地图。这就是用户原设想的"把树展现给模型，它自己往下找"。
        const quickText = (() => { try { return readFileSync(file, 'utf8'); } catch { return ''; } })();
        const quickSections = parseQuickSections(quickText);
        map = renderMap(tree, { quickSections });
        readLines = map.split(/\r?\n/).length;
      } else {
        const result = searchMemory(withAlias, keyword, { readBody, max });
        hits = result.hits;
        hitTotal = Number.isFinite(result.total) ? result.total : result.hits.length;
        nearMisses = result.nearMisses;
        // 命中 N 条 ≈ 读了 N 行索引；但**每条命中至少折 3 行**，避免"命中一条也算读够"。
        readLines = hits.length > 0 ? Math.max(hits.length * 3, QUICKREF_MIN_LINES) : 0;
      }

      // 2026-12-31 修「detail 只回了地图、没读正文」：readMemoryDetail 过去只看
      // config.archiveRoots（全局配置=插件自己的根），而这里 file 是按**本会话的根**找到的。
      // 其它项目的会话（根存在 session-roots.json 里、不在 config.archiveRoots）就永远搜不到叶子。
      // 现在把「速查所在的那个记忆根」明确交给它，和 findMemoryFile 用同一个根。
      const detail = detailHint === ''
        ? { path: '', text: '' }
        : readMemoryDetail(config, detailHint, 80, [memoryRootOf(file)]);

      // ── 语义这一路（2026-12-12 用户定：任何查询都两路同跑）──
      // 用户要求「无论什么情况都两者都有，两者一起命中的优先显示；慢一点也没什么坏处」。
      // 所以这里**不再判断"词法够不够"**，只要有关键词就跑；关掉开关才纯关键词。
      // 走 `retrieval.js`：它保证只读**本会话自己的**记忆根（修 2026-12-12 串味），
      // 并且索引按根分片，切项目不会把别的项目的块留在库里。
      let semanticDouble = [];
      let semanticOnly = [];
      let retrievalMode = '';
      let retrievalNote = '';
      let rootSource = '';
      if (keyword !== '' && config.registerSearchTool !== false) {
        try {
          const svc = retrievalService();
          if (svc) {
            const resolved = svc.resolveRoot(session);
            rootSource = resolved.source;
            if (resolved.root !== '') {
              const sem = await svc.search(resolved.root, keyword, { limit: Math.min(8, max) });
              if (sem) {
                const merged = mergeBilingual(hits, sem);
                semanticDouble = merged.double;
                semanticOnly = merged.semOnly;
                retrievalMode = sem.mode;
                retrievalNote = sem.note;
              }
            } else {
              retrievalNote = `本会话没有可用的记忆根（${resolved.source}），语义这一路跳过（不拿别的项目顶替）`;
            }
          }
        } catch (e) {
          // 语义挂了也**不许影响关键词结果**：用户查东西不该被模型拖累。
          retrievalNote = `语义检索出错，已退化为纯关键词：${String(e?.message ?? e).slice(0, 160)}`;
        }
      }

      const gate = account(readLines, keyword === '' ? '看地图' : `命中 ${hits.length} 条`);
      // 静默遗漏是最贵的一种错：截断了却不说，模型会把"显示 6 条"当成"总共 6 条"。
      const truncated = Number(hitTotal) > hits.length
        ? `另有 ${Number(hitTotal) - hits.length} 条命中未显示（max=${max}，调大可看；也可用 memory 工具按 id 精确取）`
        : '';
      const value = {
        ok: true, file, hits, nearMisses, map, truncated,
        total: Number(hitTotal),
        detailPath: detail.path, detailText: detail.text, gate,
        semanticDouble, semanticOnly, retrievalMode, retrievalNote, rootSource,
        fileHits: [], fileSemantic: [], fileNote: '', fileRoot: '', scopeUsed: 'memory',
      };
      // 边界自检：多返回了未声明字段就在**开发/测试里当场炸**，
      // 而不是等到真机上“整个工具非法输出”。见 lib/tool-schema.js 的来由。
      assertFitsSchema(
        { additionalProperties: false, properties: QUICKREF_OUT_PROPS },
        value,
        'quick_ref_read',
      );
      return value;
    },
  }));
}

/**
 * 从速查文件路径反推"记忆根"（`记忆/速查记忆.md` ⇒ `记忆/`）。
 *
 * 为什么不直接用 `config.archiveRoots[0]`：速查可能被放在归档根下、也可能在
 * `记忆\` 子目录里（`resolveLiveMemoryFile` 两个位置都认）。根推错了，树就是空的。
 *
 * @param {string} quickFile
 * @returns {string}
 */
function memoryRootOf(quickFile) {
  const dir = nodePath.dirname(quickFile);
  // 速查在 `记忆/` 里 ⇒ dir 就是记忆根
  if (nodePath.basename(dir) === MEMORY_SUBDIR) return dir;
  // 速查在归档根上 ⇒ 记忆根在同级 `记忆/`（存在才认，否则就把归档根当记忆根）
  const sub = join(dir, MEMORY_SUBDIR);
  try {
    if (statSync(sub).isDirectory()) return sub;
  } catch {
    /* 没有这个子目录，就用归档根本身 */
  }
  return dir;
}

/**
 * 注册 `round_note_write`：让模型**主动**写本轮轮记。
 *
 * 为什么换掉"从消息里抽文本"那条路（2026-11-23 用户拍板）：
 *   · 抽文本要在代理层做，而代理层看不到宿主的 `turn`，轮号永远对不齐面板格子；
 *   · 一条回复可能拆成多个 part、多个 step，抽出来的条数和顺序都不稳；
 *   · 主动写入是"我说的就是记录"，条数可控，不会往存盘里灌脏号。
 *
 * @param ctx - 插件上下文。
 * @param config - 归一化配置。
 * @param runtime - 运行时对象。
 */
export function registerRoundNoteTool(ctx, config, runtime) {
  registerToolSafe(ctx, ourTool({
    name: ROUND_NOTE_TOOL_NAME,
    description:
      '写本轮轮记（用户这一轮要什么、你做到哪、下一步），面板「轮记」里立刻可见。'
      + '每轮收尾时调用一次即可；**它替代了"在回复末尾写【轮记】"的老做法**，'
      + '老写法只在归档 md 里留痕，面板读不到。'
      + '【收尾纪律 · 与本工具同生】① 没看到**运行中实例**的证据（接口返回／真实条目／日志行），'
      + '不许说"修好了"，只能说"已改，待验证"；② 每个修复先写一条**会先红**的回归，再让它绿 —— '
      + '只写能通过的断言，等于给未来埋下"这里没问题"的假信号；③ 收尾给用户一条**可复制的复核命令**，'
      + '让他不必只靠信你的话。',
    parameters: {
      // ⚠️ 2026-12-03：`user` 的 `required: true` 必须去掉。
      // 加了 `project` 之后，"只写项目定义、不写轮记"是合法用法；
      // 留着 required，宿主在 schema 层就把这次调用打回去（模型会以为工具坏了）。
      // 真正的必填校验挪到 execute 里（必填与否要按组合看）。
      user: {
        type: 'string',
        description: '这一轮用户要什么（一句，写实）。写轮记时必给；只写项目定义时可省。',
      },
      done: {
        type: 'string',
        description: '做到哪、关键结论、下一步（一句压住）。**不限字数、不会被截断**（2026-11-26 起），'
          + '该写清的根因与取证就写清。',
      },
      project: {
        type: 'string',
        description: '**项目定义**（**第一轮务必写**，之后每轮原样整条带上——不写就等于下轮失忆）：'
          + '写给"忘了前情的自己"看的**索引**——这个项目／这个对话**有哪些功能**、'
          + '**每个功能的核心做法叫什么**（一句话一个，句式为"功能名：大致靠什么办法实现"；示例：'
          + '"对话定义：可在设置页开启和修改，每轮自动整条重写，帮模型记住这个对话是干什么的"）。'
          + '只到这一层就停：**不写细节**——不写路径、行号、报错原文、日期、某轮修了什么、'
          + '也不写"应该怎样"的规矩（那些在速查、功能详解、铁律里，不在这里）。'
          + '整条替换（不是追加），改了要重写全文。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          turn: { type: 'number', required: true },
          key: { type: 'string', required: true },
          note: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value?.note === 'string' ? value.note : '（已写入）',
      }],
    },
    execute(args, exec) {
      // ⚠️ 2026-11-26 **第三处**硬截断（上一轮漏掉的）：原来这里是
      // `.slice(0, 200)` / `.slice(0, 500)`。只改 `round-notes.js` 不够 ——
      // 工具层先砍一刀，落盘的根本不是全文。**用户口径：不设上限、不予截断**。
      // 实证：上一轮修完仍只存下 500 字（恰好卡在 500），末句被切断在"占上游真实 prompt"。
      const user = typeof args?.user === 'string' ? args.user.trim() : '';
      const done = typeof args?.done === 'string' ? args.done.trim() : '';
      const project = typeof args?.project === 'string' ? args.project.trim() : '';

      // 先处理项目定义（2026-12-03 用户新需求）：
      // 它跟轮记**共用一个工具、一个开关**，但相互独立——只写项目定义时 user/done 可以空着。
      if (project !== '') {
        const psid = canonicalSessionId(exec.agent?.session?.id ?? exec.agent?.id);
        if (psid === '') return { ok: false, turn: 0, key: '', note: '拿不到会话 id，没写项目定义。' };
        const wrote = writeProjectDef(projectDefsPath(MODES_DIR), psid, project);
        recordBoot('project-def', wrote.ok
          ? `saved sid=${psid.slice(0, 8)} len=${wrote.length}`
          : `FAILED ${wrote.error ?? ''}`);
        // 「项目定义 · 拦」靠这个记号判"本轮更新过没有"：写在状态里而不是文件里，
        // 因为需要的是"这一轮写过"，文件里只有"最后一次写的时间"。
        if (wrote.ok) {
          try {
            const st = runtime.stateOf?.(exec.agent);
            if (st !== undefined) {
              st.projectDefTurn = runtime.hostTurnOf?.(psid) ?? st.projectDefTurn;
              st.projectDefAt = Date.now();
            }
          } catch { /* 记号失败不影响写入本身 */ }
        }
        if (!wrote.ok && (user === '' || done === '')) {
          return { ok: false, turn: 0, key: '', note: `项目定义没写进去：${wrote.error ?? '未知原因'}` };
        }
        if (user === '' || done === '') {
          return {
            ok: true,
            turn: 0,
            key: 'project',
            note: `已更新本会话的项目定义（${project.length} 字）。下一条消息起会随提示带上。`,
          };
        }
      }

      if (user === '' || done === '') {
        return { ok: false, turn: 0, key: '', note: '写轮记要给 user 和 done；只写项目定义就只给 project。' };
      }
      const sid = canonicalSessionId(exec.agent?.session?.id ?? exec.agent?.id);
      if (sid === '') {
        return { ok: false, turn: 0, key: '', note: '拿不到会话 id，没写。' };
      }

      /**
       * 写轮记时没带 project ⇒ **自动沿用上一份并刷新"本轮已更新"记号**。
       *
       * 为什么不再硬拦（2026-12-08 用户反馈"最近老是因为不写项目定义被拦"）：
       *   · 硬拦只在**收尾**才发作，那时改已经晚了，模型只能补一次、代价最高；
       *   · 而"这一轮功能有没有变"其实工具判断不了，逼模型每轮重写全文，
       *     多数时候只是把上一份原样抄一遍——纯浪费 token，还照样会被拦。
       *
       * 所以改成：**有旧的就沿用（一份不丢），没有旧的就明确要求先写**。
       * 真正该重写的时机（功能变了）由提示词提醒，不靠拦。
       */
      let projectCarried = false;
      if (project === '' && sid !== '') {
        try {
          const prev = readProjectDef(projectDefsPath(MODES_DIR), sid);
          if (typeof prev === 'string' && prev.trim() !== '') {
            const wrote = writeProjectDef(projectDefsPath(MODES_DIR), sid, prev.trim());
            if (wrote.ok) {
              projectCarried = true;
              const st = runtime.stateOf?.(exec.agent);
              if (st !== undefined) {
                st.projectDefTurn = runtime.hostTurnOf?.(sid) ?? st.projectDefTurn;
                st.projectDefAt = Date.now();
              }
            }
          }
        } catch { /* 沿用失败不该挡住轮记写入 */ }
      }
      const file = roundNotesPath(MODES_DIR);
      // 轮号：`turn/start` 给的轮号比界面轮号**大 1**（实证：界面 turn 51 时 hostTurn=52），
      // 所以"刚说完的那一轮"是 `hostTurn - 2`。以前按 -1 写，整批轮记往后挪一格 ——
      // 用户看到"这一轮下面是上一轮（甚至几轮前）的轮记"，就是这里。
      const hostTurn = runtime.hostTurnOf(sid);
      let turn = hostTurn > 2 ? hostTurn - 2 : 0;
      if (turn <= 0) {
        const stored = readRoundNotes(file)[sid] ?? {};
        for (const name of Object.keys(stored)) {
          if (!name.startsWith('turn:')) continue;
          const value = Number(name.slice(5));
          if (Number.isInteger(value) && value > turn) turn = value;
        }
        turn += 1;
      }
      // `ask` 一起写：页面靠"这一轮用户原话"认轮，比轮号稳（轮号有 off-by-one 史）。
      // 用"这一轮的**用户原话**"当键（页面按它配对）。优先取 `session.lastUserText`
      //（`user/message` 事件里剥掉注入块后的真话，最可靠）；代理层那条路常为空。
      const state = runtime.stateOf?.(exec.agent);
      // 与拦闸同一口径（见 `pickRoundNoteAsk` 的注释）：本步从 messages 提的优先。
      const asked = pickRoundNoteAsk(
        ASK_BY_SID.get(canonicalSessionId(sid)) ?? ASK_BY_SID.get(sid),
        state?.lastUserText,
      );
      const wrote = writeModelRoundNotes(file, sid, [{ turn, hostTurn, user, done, ask: asked }]);
      traceRoundNote({
        kind: 'write', turn, askLen: asked.length, ask: asked.slice(0, 120), wrote,
      });
      return {
        ok: wrote > 0,
        turn,
        key: asked === '' ? `turn:${turn}` : askKey(asked),
        note: (wrote > 0
          ? `已写第 ${turn} 轮轮记（${user.slice(0, 24)}…）。`
          // 提示语别把人往错误方向带（2026-12-04 事故）：判重有三个来源，
          // 原来一律说"太短"——而我那次 done 有 1000+ 字，照着这句话找半天找不到原因。
          : `没写第 ${turn} 轮：与已有条目重复（同轮同内容，或该条目已被用户手改）。`
            + `如需覆盖请改 turn，或先在面板里删掉那条。key=${asked === '' ? `turn:${turn}` : askKey(asked)}`)
          + (projectCarried
            ? '（本轮没带 project，已沿用上一份并记为"本轮已更新"；功能若真有变化，请把定义重写一遍。）'
            : ''),
      };
    },
  }));
}

export function registerDeliveryTool(ctx, runtime) {
  registerToolSafe(ctx, ourTool({
    name: DELIVERY_TOOL_NAME,
    description:
      '**收尾报备**：这一轮准备收尾时调它，确认"该记的已经真的落地"。'
      + '它返回一段固定格式的说明，**把返回的那段原样贴在你这条回复的最下面**（那是给人看的回执）。'
      + '**不调这个工具＝没有报备**，收尾会被拦下；在正文里手写"记录已完成"四个字不算（工具调用才是凭据）。',
    parameters: {
      done: {
        type: 'string',
        description: '本轮实际做完了什么（一句写实，含关键结论；不是"我打算做什么"）。',
      },
      quickRef: {
        type: 'string',
        description: '速查里加/改了哪一行（条目名＋关键词），或写「本次无新功能」。',
      },
      detail: {
        type: 'string',
        description: '详解落在哪个叶子（路径），或写「本次无新功能」。',
      },
      evidence: {
        type: 'string',
        description: '证据（可选）：跑过的命令、日志行、测试结果。没有就省。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          paragraph: { type: 'string', required: true },
          note: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value?.note === 'string' ? value.note : '（已报备）',
      }],
      presentationMeta: (_args, value) => ({ dhcDeliveryDeclared: value.ok === true }),
    },
    execute(args, exec) {
      const done = typeof args?.done === 'string' ? args.done.trim() : '';
      if (done === '') {
        return { ok: false, paragraph: '', note: '没写 done（本轮做完了什么），这次不算报备。' };
      }
      const quickRef = typeof args?.quickRef === 'string' && args.quickRef.trim() !== ''
        ? args.quickRef.trim() : '本次无新功能';
      const detail = typeof args?.detail === 'string' && args.detail.trim() !== ''
        ? args.detail.trim() : '本次无新功能';
      const evidence = typeof args?.evidence === 'string' ? args.evidence.trim() : '';

      const sid = canonicalSessionId(exec?.agent?.session?.id ?? exec?.agent?.id);
      if (sid === '') {
        return { ok: false, paragraph: '', note: '拿不到会话标识，这次不算报备。' };
      }

      // 2026-12-09：报备不再只看措辞，开始查磁盘。
      // 事故原样：我说"已写进叶子"，一查是空 —— 因为老代码只验 done 非空。
      // 2026-12-09 修洞⑧：真机上一直"校验不生效"，根因在这里 ——
      // 本项目的会话对象是 { agent: { session: { header: { cwd } } } }，我少写了一层 header，
      // 于是 root 恒为空、verifyRecordLanded 恒返回 checked:false，六处修复全部空转。
      // 15 组测试全绿却真机零校验 = 只测了函数、没测接线。改用与 sessionCwdOf 一致的取法。
      // runtime.stateOf(agent) 才是会话对象的入口（session 不在 exec.agent 上）
      // 2026-12-31：校验的根＝**本会话的记忆根**（归档根优先），不再用会话 cwd。
      // 同一把尺子：提示词里的「归档根目录」、写入闸门、这里三处必须一致。
      let roots = [];
      try {
        const sessionForRoots = runtime?.stateOf?.(exec.agent);
        if (sessionForRoots !== undefined && typeof runtime?.rootsForRead === 'function') {
          roots = runtime.rootsForRead(sessionForRoots) ?? [];
        }
      } catch { roots = []; }
      if (!Array.isArray(roots) || roots.length === 0) {
        const cwdOnly = declareRootFromExec(exec, (a) => runtime?.stateOf?.(a));
        roots = cwdOnly === '' ? [] : [cwdOnly];
      }
      const root = roots[0] ?? '';
      const land = verifyRecordLanded(roots.length > 0 ? roots : '', detail);
      if (land.checked && land.stale) {
        return {
          ok: false,
          paragraph: '',
          note: `**这次不算报备**：${land.staleFile || land.found} 存在，但不是今天写的 —— 本轮该写的内容没写进去。`
            + '（判据：同一天的改动算新鲜；跨了日只给 3 小时宽限，昨晚写的不会算成本轮。）'
            + '先把新的结论写进这份叶子（按节替换），再来报备。',
        };
      }
      if (land.checked && !land.ok) {
        return {
          ok: false,
          paragraph: '',
          note: '**这次不算报备**：detail 里说的详解没有真的落地。\n'
            + `  · ${land.missing.join('、')}\n`
            + `试过：${land.tried.slice(0, 3).join('；')}\n`
            + '先把它真的写出来（memory 工具 create/modify，或直接写文件），再回来报备；'
            + '如果本轮确实没有新功能要记，detail 写「本次无新功能」。',
        };
      }
      const qr = verifyQuickRefLanded(roots.length > 0 ? roots : '', quickRef);
      if (qr.checked && !qr.ok) {
        return {
          ok: false,
          paragraph: '',
          note: '**这次不算报备**：quickRef 里引号说的那行，速查记忆.md 里查不到：\n'
            + `  · ${qr.missing.map((s) => `「${s}」`).join('、')}\n`
            + '先把这行真的加进速查（一行命中行：关键词 → 一句话 → 指针），再回来报备。',
        };
      }
      // 2026-12-09：把"到底查没查、查的结果"留一行日志。
      // 接线错了（root 取不到）从回执上看不出来，只有日志能证明校验真的跑过。
      try {
        recordBoot('declare-landed',
          `root=${root === '' ? '(空·未校验)' : root} detailChecked=${land.checked} detailOk=${land.ok}`
          + ` quickRefChecked=${qr.checked} quickRefOk=${qr.ok}`);
      } catch { /* 日志失败不影响报备 */ }
      const lines = [`【记录已完成】速查：${quickRef}；详解：${detail}`, `本轮：${done}`];
      // 2026-12-09：未校验时必须写出来。否则"没查"和"查过且通过"在回执上长得一模一样，
      // 我上一轮就是拿这种看起来正常的回执当成了证据。
      if (!land.checked || !qr.checked) {
        lines.push('⚠️ 本项目这次**没校验磁盘**（拿不到会话工作目录）：上面的「已落地」只是我的说法，不是查过的事实。');
      }
      if (evidence !== '') lines.push(`证据：${evidence}`);
      const paragraph = lines.join('\n');
      recordBoot('delivery-declare', `sid=${sid} call=${exec.callId ?? '?'} len=${done.length} ok=true`);
      return { ok: true, paragraph, note: `已报备。把下面这段原样贴在你这条回复的最下面：\n\n${paragraph}` };
    },
  }));
}

/**
 * 注册 `round_note_read`：让模型回查**已移出上下文**的轮记。
 *
 * 为什么需要（2026-11-26 用户定口径）：轮记是唯一"永久不折"的内容，为了防止
 * 它无限膨胀，`proxy-fold.js` 的 `trimRoundNotesByBudget()` 会在它超过 prompt 的
 * 33% 时把**最老的**若干条从请求体里移走 —— 但用户明确要求：
 *   「更早之前的轮记，只是从上下文里面去掉了，在 UI 里、在记录的地方都要存在，
 *    方便模型回去查」。
 * 所以移走的同时必须给模型一条回查路径，否则"移出"就等于"丢失"。
 * 用户还说这是常用路径：「我和模型说'之前做过'，模型不仅可以从速查里面查，
 * 也可以从轮记里面查，十分好用」。
 *
 * 设计：只读、不写盘、不参与闸门。默认查**本会话**，可给关键词过滤。
 *
 * @param ctx - 插件上下文。
 * @param config - 归一化配置（本工具不用，占位以与其它 register* 同签名）。
 * @param runtime - 运行时（取会话 id）。
 */
export function registerRoundNoteReadTool(ctx, _config, runtime) {
  registerToolSafe(ctx, ourTool({
    name: ROUND_NOTE_READ_TOOL_NAME,
    description:
      '回查历史轮记（用户这一轮要什么、当时做到哪）。'
      + '上下文里更早的轮记会因为"轮记预算 33%"被移走，移走处留了指针；'
      + '需要确认"之前做过什么"时用这个工具，比翻正文快得多。'
      + '也适用于：用户说"之前做过/上次那个"、要回忆某轮的决定、要核对某条记忆是哪轮落的。',
    parameters: {
      // ⚠️ 别写 `required: false`：宿主 schema 校验只认 `required: true`，
      // 写了 false 直接抛 UNSUPPORTED_SCHEMA（"required must be true when present"）。
      // 想表达"可选"就**省略 required**。
      keyword: {
        type: 'string',
        description: '关键词过滤（对 user 与 done 同时做包含匹配）。不给就返回最近的若干条。',
      },
      limit: {
        type: 'number',
        description: '最多返回几条（默认 20，上限 100），按**从新到旧**排列。',
      },
      source: {
        type: 'string',
        description: '可选：普通轮记不用填；填 ledger 可单独回查「自动事件底稿」——宿主事件确定性记录的工具调用/写入文件/报错，未经模型提炼，只作旁证。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          total: { type: 'number', required: true },
          matched: { type: 'number', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value?.text === 'string' && value.text !== '' ? value.text : '（没查到轮记）',
      }],
    },
    execute(args, exec) {
      const sid = canonicalSessionId(exec.agent?.session?.id ?? exec.agent?.id);
      if (sid === '') return { ok: false, total: 0, matched: 0, text: '拿不到会话 id。' };
      const kw = typeof args?.keyword === 'string' ? args.keyword.trim() : '';
      const lim = Math.min(100, Math.max(1, Number.isFinite(args?.limit) ? Math.floor(args.limit) : 20));
      if (args?.source === 'ledger') {
        const rows = readTurnLedger(MODES_DIR, sid, { keyword: kw, limit: lim });
        const total = readTurnLedger(MODES_DIR, sid, { limit: 100 }).length;
        return rows.length === 0
          ? { ok: false, total, matched: 0, text: `没有查到自动事件底稿${kw ? `里与「${kw}」有关的记录` : ''}。它只记录宿主明确发生的调用、写文件和报错，且从本功能启用后才开始记；没查到不能推断事情没发生。` }
          : { ok: true, total, matched: rows.length, text: formatTurnLedgerRows(rows, total) };
      }
      // 冷却结束就整份清掉：否则 miss 还停在 3，下一次调用立刻又被禁 —— 形同永久禁用。
      const gate = ROUND_NOTE_MISS.get(sid);
      if (gate && gate.blockedUntil && Date.now() >= gate.blockedUntil) ROUND_NOTE_MISS.delete(sid);
      // 冷却闸门：连续查不到到上限后，直接拒绝调用（不是劝，是不给结果）。
      // 必须放在读盘与查询**之前** —— 否则禁用期间仍在白干一遍。
      if (gate && gate.blockedUntil && Date.now() < gate.blockedUntil) {
        const left = Math.ceil((gate.blockedUntil - Date.now()) / 1000);
        return {
          ok: false,
          total: 0,
          matched: 0,
          blocked: true,
          text: `【暂停调用】连续 ${ROUND_NOTE_MISS_LIMIT} 次没查到，本工具对本次会话禁用中，还剩 ${left} 秒。`
            + `这 ${left} 秒内再调用也不会返回任何结果。请停止查询，直接用已知信息回答用户，或说明没找到。`,
        };
      }
      const stored = readRoundNotes(roundNotesPath(MODES_DIR))[sid] ?? {};
      // ⚠️ 排序必须交给 orderStoredNotes（2026-12-13 真机 bug）：
      //    原来这里按 `(b.turn - a.turn)` 排，而 362 条里 333 条是 `ask:<hash>` 键、turn 恒为 -1
      //    ⇒ 最新写的轮记永远沉底，`limit:3` 回查拿到的是几个月前的内容。
      //    我照着错的"上次做了什么"往下做，比查不到更糟。
      const all = orderStoredNotes(stored);
      const hit = kw === ''
        ? all
        : all.filter((n) => n.user.includes(kw) || n.done.includes(kw));
      // 顺序已在 orderStoredNotes 里定好（at → 写入顺序 → 轮号），这里不再二次排序。
      const shown = hit.slice(0, lim);
      const body = shown.map((n) => `· ${n.label}｜要：${n.user}\n  → ${n.done}`).join('\n');
      const head = kw === ''
        ? `本会话共 ${all.length} 条轮记，显示最近 ${shown.length} 条：`
        : `本会话 ${all.length} 条轮记里命中「${kw}」${hit.length} 条，显示 ${shown.length} 条：`;
      // 顺手把项目定义带上（2026-12-03）：回查"以前做过什么"时，最该先知道的是"这个项目是干什么的"。
      // 用 `project:` 开头的一行，方便模型一眼认出来源。
      const proj = readProjectDef(projectDefsPath(MODES_DIR), sid);
      // 轮记确实没命中时，附带模型没写过字的确定性底稿作旁证；它不能顶替轮记，
      // 也不会在正常命中时增加一个字。只有底稿真的查到东西才不走 miss 计数。
      if (hit.length === 0) {
        const ledgerRows = readTurnLedger(MODES_DIR, sid, { keyword: kw, limit: lim });
        if (ledgerRows.length > 0) {
          const prevHit = ROUND_NOTE_MISS.get(sid);
          if (prevHit) releaseRoundNoteToolHide(prevHit);
          ROUND_NOTE_MISS.delete(sid);
          return {
            ok: true, total: all.length, matched: 0,
            text: `${proj === '' ? '' : `【项目定义】${proj}\n\n`}${kw === '' ? '本会话还没有模型轮记' : `本会话 ${all.length} 条模型轮记里没有命中「${kw}」`}；下面是自动旁证，不是轮记结论。\n${formatTurnLedgerRows(ledgerRows, ledgerRows.length)}`,
          };
        }
      }
      // 命中即清零：工具本身是好的，只是这个词没有。
      const now = Date.now();
      // 一整轮都没命中（超过 TTL）就从零算，别把隔天的失败算进来。
      const prev = ROUND_NOTE_MISS.get(sid);
      if (prev && now - prev.at >= ROUND_NOTE_MISS_TTL_MS) {
        // 换新状态前先把旧的工具限制撤掉，否则 restrict 会一层层叠上去、再也清理不掉。
        releaseRoundNoteToolHide(prev);
        ROUND_NOTE_MISS.delete(sid);
      }
      const prev2 = ROUND_NOTE_MISS.get(sid);
      const fresh = prev2 ?? { miss: 0, keys: new Set(), at: now };
      if (hit.length > 0) {
        releaseRoundNoteToolHide(fresh);
        ROUND_NOTE_MISS.delete(sid);
      } else {
        const repeated = fresh.keys.has(kw);
        if (!repeated) fresh.keys.add(kw);
        fresh.miss += 1;
        fresh.at = now;
        // 到上限就上冷却：下一次调用直接吃"暂停"，不再返回"未命中"这种还能继续试的结果。
        if (fresh.miss >= ROUND_NOTE_MISS_LIMIT) {
          fresh.blockedUntil = now + ROUND_NOTE_BLOCK_MS;
          // 用户要求（2026-11-28）：「冷却期间能不能直接把工具移出工具列表，让模型连请求都没法请求」。
          // `ctx.tools.restrict({ deny })` 就是干这个的（档位闸门也在用），它返回 dispose。
          // ⚠️ 到期**必须**撤销：不撤销这个会话就永远看不到该工具了，比死循环更糟。
          hideRoundNoteToolDuringCooldown(exec, fresh);
        }
        ROUND_NOTE_MISS.set(sid, fresh);
        return {
          ok: false,
          total: all.length,
          matched: 0,
          text: roundNoteMissHint(fresh.miss, kw, repeated),
        };
      }
      return {
        ok: true,
        total: all.length,
        matched: hit.length,
        text: `${proj === '' ? '' : `【项目定义】${proj}\n\n`}${head}\n${body}${hit.length > shown.length ? `\n（还有 ${hit.length - shown.length} 条未显示，调大 limit 再看）` : ''}`,
      };
    },
  }));
}

/**
 * 注册 `recycle_bin_delete`：把文件/目录**移进回收站**（可恢复），不真删。
 *
 * 存在理由（2026-11-23 用户拍板）：
 *   宿主没有任何删除类工具，模型要删东西只能写 `pwsh`，而删除闸门只能按文本匹配
 *   ⇒ 写文档、写脚本、here-string 正文里提到删除也会被整次拒绝（用户实测多次）。
 *   与其让模型自己拼 `SendToRecycleBin`，不如给一个语义正确的工具：
 *   参数是"删哪些"，实现是"移进回收站"，闸门不用再猜。
 *
 * 实现要点：
 *   - 走 PowerShell 的 `Microsoft.VisualBasic.FileIO.FileSystem`（Win 自带，无需装包）；
 *   - 文件用 `DeleteFile`、目录用 `DeleteDirectory`（`DeleteFile` 删不了目录）；
 *   - 系统盘根、Windows / Program Files / System32 **一律拒绝**（误删代价太大）；
 *   - 不存在的路径记为跳过，不报错（幂等：重复调用不会失败）。
 *
 * @param ctx - 插件上下文。
 * @param config - 归一化配置。
 * @param runtime - 运行时（只在需要会话档位时用）。
 */
export function registerRecycleTool(ctx, config, runtime) {
  registerToolSafe(ctx, ourTool({
    name: RECYCLE_TOOL_NAME,
    description:
      '把文件或目录**移进回收站**（可从回收站还原），这是本环境删除东西的唯一正当方式。'
      + '要删东西就调它，不要用 shell 的删除命令（那些会被闸门拒掉）。'
      + '`paths` 每行一个绝对路径；目录会连同内容一起移入回收站。'
      + '不存在的路径会被跳过，不会报错。',
    parameters: {
      paths: {
        type: 'string',
        required: true,
        description: '要移入回收站的绝对路径，多个用换行分隔。支持文件与目录。',
      },
      reason: {
        type: 'string',
        description: '可选：为什么删（一句，写进日志，便于以后回溯）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          moved: { type: 'number', required: true },
          skipped: { type: 'number', required: true },
          failed: { type: 'number', required: true },
          note: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value?.note === 'string' ? value.note : '（已处理）',
      }],
    },
    execute(args, exec) {
      const raw = typeof args?.paths === 'string' ? args.paths : '';
      const list = raw.split(/[\r\n]+/).map((line) => line.trim()).filter((line) => line !== '');
      if (list.length === 0) {
        return { ok: false, moved: 0, skipped: 0, failed: 0, note: 'paths 为空：一行一个绝对路径。' };
      }
      const reason = typeof args?.reason === 'string' ? args.reason.slice(0, 120) : '';
      const sid = canonicalSessionId(exec?.agent?.session?.id ?? exec?.agent?.id);
      const moved = [];
      const skipped = [];
      const failed = [];
      for (const one of list) {
        const verdict = recycleOne(one);
        if (verdict === 'moved') moved.push(one);
        else if (verdict === 'skipped') skipped.push(one);
        else failed.push(`${one}（${verdict}）`);
      }
      recordBoot('recycle-tool', `moved=${moved.length} skipped=${skipped.length} failed=${failed.length}`
        + ` sid=${String(sid).slice(0, 8)} reason=${reason}`);
      const lines = [`已移入回收站：${moved.length} 项`];
      if (skipped.length > 0) lines.push(`跳过（不存在）：${skipped.length} 项`);
      if (failed.length > 0) {
        lines.push(`失败：${failed.length} 项`);
        for (const item of failed.slice(0, 5)) lines.push(`  · ${item}`);
      }
      if (moved.length > 0) {
        lines.push('（回收站里可以还原；需要彻底删除时由用户自己清空回收站。）');
      }
      return {
        ok: failed.length === 0,
        moved: moved.length,
        skipped: skipped.length,
        failed: failed.length,
        note: lines.join('\n'),
      };
    },
  }));
}

/** 单个路径移入回收站。返回 'moved' / 'skipped' / 错误说明。 */
function recycleOne(target) {
  try {
    if (typeof target !== 'string' || !isAbsolute(target)) return '不是绝对路径';
    if (!existsSync(target)) return 'skipped';
    // 误删代价太大的路径一律不动：盘根、Windows、Program Files、System32。
    const normalized = nodePath.resolve(target).toLowerCase().replace(/[\\/]+$/, '');
    if (/^[a-z]:$/.test(normalized) || normalized === '') return '拒绝：这是磁盘根目录';
    const blockedRoots = [process.env.SystemRoot, process.env.windir, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
      .filter((v) => typeof v === 'string' && v !== '')
      .map((v) => nodePath.resolve(v).toLowerCase().replace(/[\\/]+$/, ''));
    for (const root of blockedRoots) {
      if (normalized === root || normalized.startsWith(`${root}\\`)) {
        return `拒绝：位于系统目录 ${root}`;
      }
    }
    const isDir = statSync(target).isDirectory();
    const method = isDir ? 'DeleteDirectory' : 'DeleteFile';
    const quoted = `'${target.replace(/'/g, "''")}'`;
    const script = 'Add-Type -AssemblyName Microsoft.VisualBasic; '
      + `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}(${quoted},'OnlyErrorDialogs','SendToRecycleBin')`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 20000,
      encoding: 'utf8',
    });
    if (result.error !== undefined && result.error !== null) return String(result.error.message ?? result.error);
    if (result.status !== 0) {
      const detail = String(result.stderr ?? '').trim().split(/\r?\n/)[0] ?? '';
      return `powershell 退出码 ${String(result.status)}${detail === '' ? '' : `：${detail.slice(0, 120)}`}`;
    }
    return existsSync(target) ? '移到了回收站但文件还在（可能被占用）' : 'moved';
  } catch (error) {
    return error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120);
  }
}

/**
 * 注册 `dsh_hard_constraints` 自查工具：随时问“我现在受什么约束、缺哪个本子”。
 *
 * @param ctx - 插件上下文。
 * @param config - 归一化配置。
 * @param runtime - 运行时对象。
 */

/**
 * 自动重启工具（2026-12-09 用户提出）。
 *
 * 为什么不是"直接重启"：工具执行时杀掉宿主等于把这次调用连同结果一起扔掉，
 * 模型永远看不到"登记成功"这一步。所以拆成两段：**工具只登记**，
 * 真正执行放在 `agent/status` = idle 之后（见 apply() 里的监听）。
 *
 * 为什么唤醒走 schedule：宿主契约写明「only delivery creates or resumes one」——
 * 定时投递是唯一不需要人点一下也能把对话拉起来的通道。
 */
export function registerRestartTool(ctx, config, runtime) {
  // sche 的 session target 要求 SessionId「必须存在」——裸 uuid 找不到、带 session- 前缀才认。
  // 而设置存储一律用剥了前缀的 canonical。所以两个都留，调度用前者、读设置用后者。
  const sidPairOf = (exec) => {
    const st = typeof runtime?.stateOf === 'function' ? runtime.stateOf(exec?.agent) : undefined
    const raw = String(
      st?.agent?.session?.id ?? exec?.agent?.session?.id ?? exec?.agent?.id ?? exec?.sessionId ?? '',
    )
    const canon = canonicalSessionId(raw)
    return { raw, canon, plain: raw.replace(/^session-/, '') }
  }
  const sidOf = (exec) => sidPairOf(exec).canon
  registerToolSafe(ctx, ourTool({
    name: 'restart_dsh',
    description:
      '登记一次 DSH 重启：本轮所有任务结束后（且整个 DSH 的所有主对话都空闲时）自动重启宿主，重启完成后用一条一次性消息把本对话唤醒继续。'
      + '只在设置页勾选了「允许重启 DSH」的对话里可用；没勾会拒绝。\n'
      + '什么时候用：改了插件/宿主代码、需要重新加载才生效时；或宿主状态明显异常、重启能恢复时。不改代码、单纯想清理上下文，不要用它（用记忆或新开对话）。\n'
      + '什么时候别用：同一个需要重启的理由只登记一次。重复登记会让多次重启叠在一起（上一轮的 pending 会被新一轮覆盖，日志里出现两段重启会话，判读会乱）。\n'
      + '调用后要做的：把这轮的活干完并正常收尾；提醒消息的文案里带着 reason，重启后靠它接着做。',
    parameters: {
      reason: {
        type: 'string',
        required: true,
        description: '为什么需要重启（一句话，重启后会原样贴回本对话，用来提醒自己接着做什么）。',
      },
      delaySeconds: {
        type: 'number',
        description:
          '登记后**至少等多少秒才动手**（默认 30，夹在 30~600）。这段时间是留给你这条回复落盘、'
          + '避免刚返回就被关窗截断。注意它不是“重启后多久唤醒”——唤醒延迟是内建的（关窗+启动约 25 秒后投递）。',
      },
      force: {
        type: 'boolean',
        description:
          '不等空闲，到点就重启（默认 false）。'
          + '什么时候要：长任务/自动续跑的场景里，本对话几乎永远有回合在跑，普通登记会一直排队'
          + '（旧版本甚至 10 分钟后被静默丢弃）。这时给 force，但仍会先等 delaySeconds，确保回复已经落盘。',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => [{ type: 'text', text: typeof value?.summary === 'string' ? value.summary : '（无结果）' }],
    },
    async execute(args, exec) {
      const sid = sidOf(exec)
      if (!sid) {
        return { ok: false, summary: '没识别到本对话的会话 id，拒绝登记重启（怕重启后唤醒别的对话）。' }
      }
      const eff = effectiveFor(storeCached(MODES_DIR), sid)
      if (levelFor(eff, 'restartTool') !== 'on') {
        return { ok: false, summary: '本对话没勾「允许重启 DSH」（设置页 › 工具与通道），拒绝登记。' }
      }
      const reason = String(args?.reason ?? '').trim()
      if (!reason) return { ok: false, summary: 'reason 必填：写清楚为什么要重启，重启后要靠它接着做事。' }
      const delay = Math.min(600, Math.max(30, Number(args?.delaySeconds ?? 30) || 30))
      const now = Date.now()

      // 记下本对话的工作目录：重启脚本要拿它作新实例的 cwd，
      // 否则新实例落在 exe 所在目录，项目就不是原来那个了。
      const workDir = declareRootFromExec(exec) || ''
      // force：跳过"等空闲"那一道。长任务里 ACTIVE_AGENTS 几乎永远非空，
      // 不开这个口子时 auto-restart 在 goal/长任务模式下等于失效（2026-12-13 实测）。
      const force = args?.force === true
      writePending({ sid, reason, at: now, delaySeconds: delay, waitMs: 1500, workDir, force })
      // 任务结束音（2026-12-17）：这一轮结束时不响（本轮登记了重启）。标记放这里而不是等 tick 读文件，
      // 是因为 tick 可能抢在 turn/end 之前清掉 pending —— 那时只读文件就漏判了。
      try { runtime?.noteRestartRegistered?.(sid) } catch { /* 音效标记失败不许影响登记 */ }

      // 唤醒**不在这里排**：提前排会让提醒先于重启到达，把 agent 叫回 running，
      // 反而让 tick 永远等不到空闲（自锁，2026-12-09 实测）。
      // 现在走两条通道（2026-12-12）：主通道是「唤醒请求单」，新进程起来后自己排 5 秒唤醒；
      // 兜底是 tick 动手那一刻排 120 秒的固定闹钟（弱机器冷启动也够）。
      return {
        ok: true,
        summary: [
          force
            ? `已登记重启（force）：${delay} 秒后动手，不等空闲。`
            : '已登记重启：本轮结束后（agent 空闲时）自动重启 DSH。',
          force ? '' : '若本对话一直有回合在跑，它会在排队 10 分钟后**续期**（不再静默丢弃）；要立刻重启用 force。',
          '唤醒：新进程起来后自己排 5 秒唤醒（事件驱动）；另有一条 120 秒的固定闹钟兜底。两条都不成才会放弃重启。',
          '注意：重启会中断当前所有对话；如果宿主不是安装版 exe 启动，重启会失败并写 restart.log。',
        ].filter(Boolean).join('\n'),
        sid, delaySeconds: delay, force,
      }
    },
  }))
}

export function registerInspectTool(ctx, config, runtime) {
  registerToolSafe(ctx, ourTool({
    name: 'dsh_hard_constraints',
    description:
      '查看当前会话受哪些硬约束（制作类任务的九条铁律）、归档根目录是否已声明、记忆四件套缺哪几个。'
      + '在制作类任务开始前、或想确认归档状态时调用；只读，不写任何文件。',
    parameters: {
      reason: {
        type: 'string',
        description: '为什么现在要看这份状态（一句话，便于用户理解调用动机）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          summary: { type: 'string', required: true },
          state: { type: 'json' },
          memoryFiles: { type: 'object', additionalProperties: true },
          archiveRoots: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value?.summary === 'string' ? value.summary : '（无状态）',
      }],
    },
    execute(_args, exec) {
      const snapshot = runtime.snapshot(exec.agent);
      const roots = [...config.archiveRoots];
      const lines = [];
      if (snapshot === undefined) {
        lines.push('本次调用没有归属会话：硬约束以全局提示段形式生效，但没有会话级归档状态。');
      } else if (snapshot.productionConstraints === false) {
        lines.push('本实例**未启用制作类约束**（productionConstraints=false）：只强制第 7 条（删除只进回收站）'
          + '与它自己那份中文闸门设置 —— profile 根上的全局实例、以及「自动切换」卡片，都是这种配置。');
        lines.push('要启用制作类约束：新建任务时选择带「生产」前缀的预设'
          + '（生产·标准／生产·PTC／生产·极简／生产·创造／生产·自动切换）。');
      } else if (snapshot.production === false) {
        lines.push('本会话尚未被识别为“制作类任务”，目前只强制第 7 条（删除只进回收站）。');
        lines.push('判定口径（2026-10-12 起）：只有“要造／改一件东西”（做程序、写文档、做素材、改代码…）才算制作；'
          + '安装／配置／运行／升级别人做好的东西，以及纯问答，都不算。');
        lines.push('命中造物意图（如“写个插件”“重构这个模块”“优化一下插件的判定逻辑”）后，本会话转入制作态并启用其余约束。');
      } else {
        lines.push(`本会话：制作类任务；enforcement=${snapshot.enforcement}；归档根=${snapshot.archiveRoot ?? '(未声明)'}。`);
        if (typeof snapshot.intentLabel === 'string') lines.push(`转入制作态的理由：${snapshot.intentLabel}。`);
        if (snapshot.memory !== null) {
          const missing = MEMORY_ORDER.filter((key) => snapshot.memory[key] !== true);
          lines.push(missing.length === 0
            ? '记忆四件套：已全部建立。'
            : `记忆四件套缺少：${missing.map((key) => snapshot.memoryFiles[key]).join('、')}。`);
        }
      }
      const language = snapshot?.language;
      lines.push(language === undefined
        ? `中文闸门（第 9 条）：${LANGUAGE_GATE_LABEL[config.languageGate] ?? config.languageGate}；`
          + `覆盖范围=${config.languageScope === 'main' ? '仅主会话' : '含子代理'}。`
        : `中文闸门（第 9 条）：${LANGUAGE_GATE_LABEL[language.gate] ?? language.gate}；`
          + `覆盖范围=${language.scope === 'main' ? '仅主会话' : '含子代理'}；`
          + `本会话已中断 ${language.hardStops} 次，本 turn 已插纠正 ${language.correctionsThisTurn} 次；`
          + `连续违规计数 ${language.strikes}（≥ ${language.hardStopAfter} 且已用完纠正额度时中断本轮，0 表示不中断）。`);
      lines.push(roots.length > 0
        ? `已配置归档根：\n${roots.map((root) => `  - ${root}`).join('\n')}`
        : '未配置归档根：请在插件 config.archiveRoots 写明项目归档文件夹。');
      lines.push(snapshot !== undefined && snapshot.autoChannel !== 'off'
        ? `自动工具通道：${snapshot.autoChannel}；本会话已判为 ${snapshot.autoChannelDecided ?? '（还没判）'}`
          + `${typeof snapshot.autoChannelLabel === 'string' ? `（${snapshot.autoChannelLabel}）` : ''}；`
          + `被拦次数 ${snapshot.autoChannelDenials ?? 0}。`
        : '自动工具通道：off（本实例不判定走原生工具还是 PTC）。');
      lines.push('铁律九条：原始资源先归档／记忆四件套／速查记忆要简洁／压缩前先留完整档／拿不准就问且讲清选项效果／不确定必须标注／删除只进回收站／卡住就换思路／思考用中文。');
      return Promise.resolve({
        summary: lines.join('\n'),
        state: snapshot ?? { production: null },
        memoryFiles: { ...config.memoryFiles },
        archiveRoots: roots,
      });
    },
    presentCall: () => ({ card: 'generic', title: '查看硬约束状态', kind: 'other' }),
  }));
}

/**
 * 找本会话的「功能详解」目录（2026-11-03，给 `dsh_memory_map` 用）。
 *
 * 两处摆法都认（与 memoryPlaces 口径一致）：归档根下直接放，或归档根下的 `记忆\` 子目录里。
 *
 * ⚠️ 这里**不能**用 `apply()` 里的闭包 `stateOf`（2026-11-03 踩过）：
 * 本函数在**模块顶层**，闭包 `stateOf` 在 `apply()` 作用域里，模块层根本看不到它，
 * 运行时会抛 `stateOf is not defined`（`node --check` 查不出来，要真调工具才暴露）。
 * 所以会话状态由调用方经 `runtime.stateOf` 取好再传进来。
 *
 * @param agent - 会话的 agent。
 * @param config - 归一化配置。
 * @param runtime - 运行时对象（提供 `stateOf`）。
 * @returns 目录绝对路径；找不到返回 null。
 */
function detailRootOf(agent, config, runtime) {
  let session;
  try {
    session = runtime?.stateOf?.(agent);
  } catch {
    session = undefined;
  }
  const roots = [];
  if (typeof session?.claimedRoot === 'string' && session.claimedRoot !== '') roots.push(session.claimedRoot);
  // 只认**本会话的**根。原来这里还无条件 push 了全部 config.archiveRoots，
  // 于是"当前项目没有功能详解目录"时会翻到**别的项目**的目录去，返回无关的引用图。
  try {
    for (const r of session?.declaredRoots ?? []) roots.push(r);
    const cwd = sessionCwdOf(session);
    const bound = boundArchiveRoot(config, { sessionId: sessionIdOf(session), cwd });
    if (bound !== undefined) roots.push(bound.root);
    const remembered = storedRoot(loadRootStore(), { sessionId: sessionIdOf(session), cwd });
    if (remembered !== undefined) roots.push(remembered.root);
    if (typeof cwd === 'string' && cwd.trim() !== '') roots.push(cwd);
  } catch {
    /* 收集失败就用已收集到的 */
  }
  if (typeof agent?.session?.header?.cwd === 'string') roots.push(agent.session.header.cwd);
  for (const root of roots) {
    for (const candidate of [
      join(root, MEMORY_SUBDIR, '功能详解'),
      join(root, '功能详解'),
    ]) {
      try {
        if (existsSync(candidate)) return candidate;
      } catch {
        // 目录存在性判断失败就试下一个
      }
    }
  }
  return null;
}

/**
 * 从详解文件里机械提取「谁引用谁」，建双向图（2026-11-03）。
 *
 * 用户原话：「B 会调用 C 的某个东西，但详解里面经常只写『B 会调用 C』，
 * 但是不明确标出 C 的位置，搞得到头来还要重复找一遍 C」；
 * 「做一个类似双向的工具，两边都能看到『关联的东西』『被什么东西关联』」。
 *
 * 提取三种形态（都是**文件名出现**，不猜语义）：
 *   ① 带路径的 `xx/yy.md`
 *   ② 裸文件名 `17-成本闸门.md`
 *   ③ 「见 NN-功能名」不带后缀
 *
 * @param detailRoot - 功能详解目录的绝对路径。
 * @param fsMod - node:fs 模块（注入便于测试）。
 * @param pathMod - node:path 模块。
 * @returns `{ files, byName, out, inc }`。
 */
export function buildMemoryMap(detailRoot, fsMod, pathMod) {
  const files = [];
  const walk = (dir, prefix) => {
    let entries;
    try { entries = fsMod.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) { walk(pathMod.join(dir, entry.name), rel); continue; }
      if (!entry.name.endsWith('.md')) continue;
      if (entry.name === '_目录.md') continue;
      if (entry.name.toLowerCase() === 'readme.md') continue;
      files.push(rel);
    }
  };
  walk(detailRoot, '');

  const byName = new Map();   // 文件名 → 相对路径
  const byStem = new Map();   // 去掉序号的名字 → 相对路径
  for (const rel of files) {
    const base = pathMod.basename(rel);
    byName.set(base, rel);
    byStem.set(base.replace(/^\d+[-.]?/, '').replace(/\.md$/, ''), rel);
  }

  const out = new Map();      // A → Set(B)：A 引用了谁
  const inc = new Map();      // B → Set(A)：谁引用了 B
  for (const rel of files) {
    let text;
    try { text = fsMod.readFileSync(pathMod.join(detailRoot, rel), 'utf8'); } catch { continue; }
    const found = new Set();
    // ② 裸文件名（最常见、最可靠：文件名本身几乎不会误命中）
    for (const [base, target] of byName) {
      if (text.includes(base)) found.add(target);
    }
    // ③ 「见 NN-功能名」
    for (const match of text.matchAll(/见\s*(\d{1,2})-([^\s，。、）)`]{2,20})/g)) {
      const stem = match[2].trim();
      if (byStem.has(stem)) found.add(byStem.get(stem));
    }
    found.delete(rel);        // 自引用不算
    if (found.size === 0) continue;
    out.set(rel, found);
    for (const target of found) {
      if (!inc.has(target)) inc.set(target, new Set());
      inc.get(target).add(rel);
    }
  }
  return { files, byName, out, inc };
}

/**
 * 注册 `memory`（记忆树工具，2026-12-07）。
 *
 * 六个模式，各自解决一个具体失败（不是"功能全集"式的堆砌）：
 *
 * | 模式     | 解决什么                                        |
 * |----------|-------------------------------------------------|
 * | `read`   | 不知道搜什么词 → 给地图；知道就搜，0 命中必须明说 |
 * | `list`   | 想看某大类下有什么 → 列该分支，不用逐条猜        |
 * | `create` | 新建记录没处放 → **挂载位置必填并校验**          |
 * | `modify` | 改记录只有整篇重写 → 按节替换／追加              |
 * | `link`   | 记录和对话对不上 → 写来源、维护别名表            |
 * | `check`  | 索引慢慢烂掉没人发现 → 孤儿／死指针／缺节／撞号  |
 *
 * 三条硬约束（都是踩过坑才加的）：
 *   ① 写之前**自动留档**（`backupMemory` 由闸门那侧统一做；这里只管不留旧账）；
 *   ② 会话 id **只从 exec.agent 取**，绝不退回 lastActive（否则写进别人的对话）；
 *   ③ 编号由树现算，**不猜、不存**（注册表坏了还能从目录重建）。
 *
 * @param ctx - 插件上下文。
 * @param config - 归一化配置。
 * @param runtime - 运行时对象。
 */
export function registerMemoryTool(ctx, config, runtime) {
  registerToolSafe(ctx, ourTool({
    name: MEMORY_TOOL_NAME,
    description:
      '记忆树工具：读／列／建／改／链／体检六件事，全部围绕 `记忆/功能详解` 这棵**关系树**。'
      + '**不知道该搜什么词时用 `read` 不带 keyword**（返回整张地图，不用猜）。'
      + '⚠️ 搜到 0 条不代表没记录，可能是关键词不对 —— 工具会明说，并给沾边候选。'
      + '新建时必须给挂载位置（大类名或编号），工具会校验并分配全局唯一编号（如 `02.11`）。',
    parameters: {
      mode: {
        type: 'string',
        required: true,
        enum: ['read', 'list', 'create', 'modify', 'link', 'check'],
        description: '要做什么：read 读／list 列分支／create 新建／modify 改／link 记来源／check 体检。',
      },
      keyword: {
        type: 'string',
        description: 'read 模式：要搜的说法。**留空**则返回整张地图。',
      },
      id: {
        type: 'string',
        description: 'read/list/modify/link 模式：叶子编号（如 `02.10`）或文件名片段／大类名。',
      },
      mount: {
        type: 'string',
        description: 'create 模式必填：挂到哪个大类（`02-闸门体系` 或 `02`）。非法会返回现有大类清单。',
      },
      title: {
        type: 'string',
        description: 'create 模式必填：新叶子标题（一句话，别写成整段）。',
      },
      section: {
        type: 'string',
        description: 'modify 模式：要改的节名（一句话／具体怎么做／牵连／怎么验证／没把握）。',
      },
      content: {
        type: 'string',
        description: 'create/modify 模式的正文内容（modify 时是这一节的新内容）。',
      },
      sectionMode: {
        type: 'string',
        enum: ['replace', 'append'],
        description: 'modify 模式：replace 替换该节／append 接在该节末尾。默认 replace。',
      },
      oneLine: {
        type: 'string',
        description: 'create 模式：一句话说明（也会用来抽别名）。',
      },
      max: {
        type: 'number',
        description: 'read 模式最多返回几条命中，默认 33（下限 11、上限 33）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
          id: { type: 'string', required: true },
          path: { type: 'string', required: true },
          warnings: { type: 'array', required: true },
          gate: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          typeof value?.text === 'string' ? value.text : '',
          ...(Array.isArray(value?.warnings) && value.warnings.length > 0
            ? ['', '⚠️ ' + value.warnings.join('；')] : []),
          typeof value?.gate === 'string' && value.gate !== '' ? '\n闸门：' + value.gate : '',
        ].filter((s) => s !== '').join('\n'),
      }],
    },
    execute(args, exec) {
      const mode = typeof args?.mode === 'string' ? args.mode.trim() : '';
      const warnings = [];
      const fail = (text) => ({ ok: false, text, id: '', path: '', warnings, gate: '' });

      // 会话身份**只认 agent**，绝不退回 lastActive。
      // 2026-12-06 真机实测：不带 session 写项目定义会静默写进 lastActive 的那个对话
      // （ok=true 却写错对象）。记忆写入同理，宁可失败也不要写错地方。
      const sid = canonicalSessionId(exec?.agent?.session?.id ?? exec?.agent?.id ?? '');
      if (sid === '') return fail('拿不到会话标识，这次不写（避免写进别的对话）。');

      // 读取侧的记忆根也要按会话走（2026-12-12 串味修复）：
      // 这里原来只传 config，`findMemoryFile` 于是按 archiveRoots 顺序找，
      // 同时在开多个项目时会把别的项目的速查当成"本项目的树"，读写都不对。
      const memSession = runtime.stateOf(exec.agent);
      const memoryRoot = () => memoryRootOf(findMemoryFile(config, config.memoryFiles.quick, memSession));
      const treeOf = () => {
        const root = memoryRoot();
        const tree = buildMemoryTree(root);
        // 别名现算（写入侧将来会落盘；这里先保证搜索一定能用上别名）
        const readBody = (leaf) => {
          try { return readFileSync(leaf.full, 'utf8'); } catch { return ''; }
        };
        return { root, tree, readBody };
      };
      /**
       * 记账（`memory` 工具自己的一份）。
       *
       * ⚠️ 与 `quick_ref_read` 里的 account 必须**语义一致**：
       *   · 有内容 → 记 N 行、报"已记账…放行"；
       *   · 0 内容 → **照样放行**（守错题本 73：误拦会导致会话锁死、整轮零产出），
       *     但**文案只许说"没搜到"**，绝不许说"已记账 N 行"——
       *     那正是"0 命中冒充已读"的老毛病，会让模型以为这块查过了。
       */
      const account = (lines) => {
        const session = runtime.stateOf(exec.agent);
        if (session === undefined) return '';
        if (lines <= 0) {
          session.quickRefEmptySearches = (session.quickRefEmptySearches ?? 0) + 1;
          session.quickRefRead = true;
          return '⚠️ 这次没有命中任何条目（放行不因它卡住你，但别据此断定"这里没做过"）。';
        }
        session.quickRefReadLines = (session.quickRefReadLines ?? 0) + Math.max(QUICKREF_MIN_LINES, lines);
        session.quickRefRead = true;
        return `已记账 ${session.quickRefReadLines} 行，「强制读速查」闸门放行。`;
      };

      try {
        if (mode === 'read') {
          const { root, tree, readBody } = treeOf();
          const withAlias = tree.leaves.map((leaf) => ({ ...leaf, aliases: extractAliases(leaf, readBody(leaf)) }));
          const keyword = typeof args?.keyword === 'string' ? args.keyword.trim() : '';
          const wanted = Number(args?.max);
          const max = Number.isFinite(wanted) && wanted > 0
        ? Math.min(33, Math.max(11, Math.floor(wanted)))
        : 33;
          if (keyword === '') {
            const quickText = (() => {
              const f = findMemoryFile(config, config.memoryFiles.quick, memSession);
              try { return readFileSync(f, 'utf8'); } catch { return ''; }
            })();
            const map = renderMap(tree, { quickSections: parseQuickSections(quickText) });
            return {
              ok: true, text: map, id: '', path: root, warnings,
              gate: account(map.split(/\r?\n/).length),
            };
          }
          const res = searchMemory(withAlias, keyword, { readBody, max });
          if (res.hits.length === 0) {
            const near = res.nearMisses;
            const body = [
              '没有搜索到。',
              '这**不代表没做过**：可能是这里确实没有记录，**也可能是关键词不对**。',
              '不要据此判定"这里没做过"就直接跳过 —— 换一个说法再搜，或者直接看具体内容（代码／文件）。',
              ...(near.length > 0
                ? ['', '沾边的几条（不保证是你要的，只是给个方向）：',
                  ...near.map((n) => `  ${n.id}  ${n.title}${n.matched !== undefined ? '  （命中词：' + (n.matched ?? []).join(',') + '）' : ''}`)]
                : []),
              '', '想直接看整棵树：不带 keyword 再调一次 ' + MEMORY_TOOL_NAME + '。',
            ].join('\n');
            return {
              ok: true, text: body, id: '', path: root, warnings,
              // 0 命中：放行（防死锁，错题本 73），但文案明说没搜到（见 quick_ref_read 同一段注释）
              gate: account(0),
            };
          }
          const body = [
            `命中 ${res.hits.length} 条（词：${res.query.tokens.slice(0, 6).join(',')}）：`,
            // 每条带一个**强弱标记**：模型要知道"这条凭什么算命中"，
            // 尤其是只有 `正文` 的那几条——那是"文件里恰好提到这个词"，可信度远低于标题/别名。
            // 真机教训（2026-12-08）：假查询（用户随口编的句子）在词法上挡不住，
            // 但让模型看见"只有正文命中"就能自己判断该不该信。
            ...res.hits.map((h) => {
              const strong = h.where.some((w) => w !== '正文');
              return `  ${h.id}  ${h.title}  [${h.where.join('/')}]${strong ? '' : '  ⚠️仅正文命中，可信度低'}  词=${h.matched.join(',')}`;
            }),
            '', `要看正文就再调一次，带 id（如 { mode: "read", id: "${res.hits[0].id}" }）。`,
          ].join('\n');
          return {
            ok: true, text: body, id: res.hits[0].id, path: res.hits[0].path, warnings,
            gate: account(res.hits.length * 3),
          };
        }

        if (mode === 'list') {
          const { root, tree } = treeOf();
          const hint = typeof args?.id === 'string' ? args.id.trim() : '';
          const majors = tree.categories.filter((c) => c.kind === 'major');
          if (hint === '') {
            const body = [
              `全部 ${tree.leaves.length} 个叶子，按大类：`,
              ...majors.map((m) => {
                const kids = tree.leaves.filter((leaf) => leaf.major === m.name);
                return `\n### ${m.name}（${kids.length}）\n` + kids.map((leaf) => `  ${leaf.id}  ${leaf.title}`).join('\n');
              }),
            ].join('\n');
            return { ok: true, text: body, id: '', path: root, warnings, gate: account(body.split(/\r?\n/).length) };
          }
          const major = majors.find((m) => m.name === hint || m.name.startsWith(hint) || (m.name.match(/^(\d+)/) ?? [])[1] === hint);
          if (major !== undefined) {
            const kids = tree.leaves.filter((leaf) => leaf.major === major.name);
            const body = `### ${major.name}（${kids.length}）\n` + kids.map((leaf) => `  ${leaf.id}  ${leaf.title}`).join('\n');
            return { ok: true, text: body, id: '', path: root, warnings, gate: account(body.split(/\r?\n/).length) };
          }
          const leaf = findLeaf(tree, hint);
          if (leaf === undefined) {
            return fail(`没有这个编号／大类：「${hint}」。现役大类：${majors.map((m) => m.name).join('、')}`);
          }
          let text = '';
          try { text = readFileSync(leaf.full, 'utf8'); } catch { text = '（读不到正文）'; }
          return { ok: true, text, id: leaf.id, path: leaf.path, warnings, gate: account(text.split(/\r?\n/).length) };
        }

        if (mode === 'create') {
          const mount = typeof args?.mount === 'string' ? args.mount.trim() : '';
          const title = typeof args?.title === 'string' ? args.title.trim() : '';
          if (title === '') return fail('create 必须给 title（新叶子标题，一句话）。');
          const { root, tree } = treeOf();
          const resolved = resolveMount(tree, mount);
          if (!resolved.ok) return fail(resolved.error ?? '挂载位置不合法。');
          const majorDir = join(root, DETAIL_DIR_NAME, resolved.major);
          ensureDir(majorDir);
          const fileName = newLeafFileName({ nextNo: resolved.nextNo, slug: title });
          const full = join(majorDir, fileName);
          if (existsSync(full)) {
            return fail(`目标文件已存在：${fileName}（换个标题，或改用 modify 改已有条目）。`);
          }
          const text = renderLeaf({
            title: `${resolved.nextId} ${title}`,
            oneLine: args?.oneLine,
            how: args?.content,
            touches: args?.touches,
            verify: args?.verify,
            unsure: args?.unsure,
            sources: [`${sid} · ${new Date().toISOString().slice(0, 10)}`],
          });
          writeFileSync(full, text, 'utf8');
          // 缺节就提醒（软提醒，不拒写：新规矩立刻硬拦会把干活的人卡死）
          const check = checkLeafSections(text);
          if (!check.ok) warnings.push('新叶子缺这些节，补上才算完整：' + check.missing.join('、'));
          const relPath = join(resolved.major, fileName).replace(/\\/g, '/');
          return {
            ok: true,
            text: `已新建 ${resolved.nextId}  ${title}\n路径：功能详解/${relPath}\n\n下一步：把「牵连」写清楚（改这里会动到谁），这是最容易漏、也是最贵的一节。`,
            id: resolved.nextId, path: relPath, warnings, gate: '',
          };
        }

        if (mode === 'modify') {
          const hint = typeof args?.id === 'string' ? args.id.trim() : '';
          const section = typeof args?.section === 'string' ? args.section.trim() : '';
          const content = typeof args?.content === 'string' ? String(args.content) : '';
          if (hint === '' || section === '') return fail('modify 必须给 id（编号或文件名片段）和 section（要改的节）。');
          const { tree } = treeOf();
          const leaf = findLeaf(tree, hint);
          if (leaf === undefined) return fail(`找不到这片叶子：「${hint}」。用 list 看一下现役编号。`);
          let before = '';
          try { before = readFileSync(leaf.full, 'utf8'); } catch { return fail('读不到原正文，这次不改（避免写坏）。'); }
          const sectionMode = args?.sectionMode === 'append' ? 'append' : 'replace';
          const res = putSection(before, sectionMode, section, content);
          // 硬保护：改完行数骤降一半以上，视为疑似写坏，直接拒绝并留原样
          const beforeLines = before.split(/\r?\n/).length;
          const afterLines = res.text.split(/\r?\n/).length;
          if (beforeLines > 8 && afterLines < beforeLines * 0.5) {
            return fail(`改完行数从 ${beforeLines} 掉到 ${afterLines}，疑似写坏，已拒绝。请缩小改动范围再试。`);
          }
          writeFileSync(leaf.full, res.text, 'utf8');
          if (!res.existedBefore) warnings.push(`原来没有「${section}」这一节，已新建在文末。`);
          const check = checkLeafSections(res.text);
          if (!check.ok) warnings.push('这片叶子仍缺：' + check.missing.join('、'));
          return {
            ok: true,
            text: `已${sectionMode === 'append' ? '追加' : '替换'}「${section}」（${leaf.id} ${leaf.title}）\n行数 ${beforeLines} → ${afterLines}`,
            id: leaf.id, path: leaf.path, warnings, gate: '',
          };
        }

        if (mode === 'link') {
          const hint = typeof args?.id === 'string' ? args.id.trim() : '';
          const { root, tree } = treeOf();
          const memoryRootDir = root;
          const tableText = (() => {
            try { return readFileSync(aliasTablePath(memoryRootDir), 'utf8'); } catch { return ''; }
          })();
          // 别名：优先级 = 本次显式给的 title > 表里已登记的旧名 > 兜底名。
          //
          // ⚠️ 2026-12-07 端到端测试抓到的真缺陷：
          // 第二次 `link` 只给 id 不给 title 时，会把第一次登记的好名字覆盖成
          // 「对话 session-」——用户白登记了。已登记的名字必须被尊重。
          const existingAlias = parseAliasTable(tableText).find((row) => row.sid === sid);
          const givenTitle = typeof args?.title === 'string' ? args.title.trim() : '';
          const name = givenTitle !== ''
            ? givenTitle
            : (existingAlias !== undefined && existingAlias.name !== ''
              ? existingAlias.name
              : `对话 ${sid.slice(0, 8)}`);
          const nextTable = upsertAlias(tableText, {
            name,
            sid,
            since: new Date().toISOString().slice(0, 10),
            firstAsk: typeof args?.content === 'string' ? args.content : '',
          });
          writeFileSync(aliasTablePath(memoryRootDir), nextTable, 'utf8');
          if (hint === '') {
            const rows = parseAliasTable(nextTable);
            return {
              ok: true,
              text: `已登记会话别名「${name}」（${sid.slice(0, 8)}）。\n现役别名 ${rows.length} 条：\n`
                + rows.map((r) => `  ${r.name}  ${r.sid.slice(0, 8)}  ${r.since}`).join('\n'),
              id: '', path: '会话别名.md', warnings, gate: '',
            };
          }
          const leaf = findLeaf(tree, hint);
          if (leaf === undefined) return fail(`找不到这片叶子：「${hint}」。`);
          let before = '';
          try { before = readFileSync(leaf.full, 'utf8'); } catch { return fail('读不到原正文，这次不改。'); }
          // ⚠️ 来源行必须写**完整 sid**，不能只写前 8 位。
          // 2026-12-07 端到端测试抓到的真缺陷：别名表里存的是完整 sid，
          // 叶子却只存前 8 位 → 双向链接的两端对不上，想看"这个对话产出了什么"时匹配不到。
          // 短 sid（如测试用的 `session-mem-e2e`）还会被截成 `session-`，直接丢信息。
          const source = `${name} · ${sid} · ${new Date().toISOString().slice(0, 10)}`;
          const res = appendSource(before, source);
          if (res.added) writeFileSync(leaf.full, res.text, 'utf8');
          return {
            ok: true,
            text: res.added
              ? `已在 ${leaf.id} ${leaf.title} 记下来源：${source}`
              : `${leaf.id} 里已经记过这条来源，没有重复写。`,
            id: leaf.id, path: leaf.path, warnings, gate: '',
          };
        }

        if (mode === 'check') {
          const { root } = treeOf();
          const quickText = (() => {
            try { return readFileSync(findMemoryFile(config, config.memoryFiles.quick, memSession), 'utf8'); } catch { return ''; }
          })();
          const h = checkMemoryHealth({ memoryRoot: root, quickText });
          const body = [
            `叶子 ${h.leaves} 个；编号撞车 ${h.dupIds.length} 组；孤儿（速查里没提） ${h.origins ?? h.orphans.length} 个；死指针 ${h.deadPointers.length} 个；缺节 ${h.missingSections.length} 片；空节（有标题没内容，全是模板占位语） ${(h.emptySections ?? []).length} 片。`,
            h.dupIds.length > 0 ? '\n编号撞车：\n' + h.dupIds.map((d) => `  ${d.id} ×${d.n}`).join('\n') : '',
            h.orphans.length > 0 ? '\n孤儿（建议在速查补指针，或合并进别处）：\n' + h.orphans.slice(0, 20).map((o) => `  ${o.id}  ${o.path}`).join('\n') : '',
            h.deadPointers.length > 0 ? '\n死指针（速查里提到但文件不在）：\n' + h.deadPointers.map((d) => `  ${d}`).join('\n') : '',
            h.big.length > 0 ? '\n体积热点（越大越该拆）：\n' + h.big.map((b) => `  ${b.kb} KB  ${b.path}`).join('\n') : '',
            '', h.healthy ? '结构层健康（撞车/孤儿/死指针均为 0）。' : '⚠️ 结构层不健康，先处理上面几项。',
          ].filter((s) => s !== '').join('\n');
          return { ok: true, text: body, id: '', path: root, warnings, gate: '' };
        }

        return fail(`未知模式：「${mode}」。可用：read/list/create/modify/link/check。`);
      } catch (error) {
        // 工具内部任何异常都不许打穿宿主：返回失败说明即可
        return fail('工具执行出错：' + (error instanceof Error ? error.message : String(error)));
      }
    },
  }));
}

/**
 * 注册 `dsh_memory_map` 双向引用图工具（2026-11-03）。
 *
 * 为什么做成工具而不是只写进提示词：路径解析和双向反查是**确定性计算**，
 * 工具算得比模型记得准；而且模型不必把整张图读进上下文，只要问它关心的那一个。
 *
 * @param ctx - 插件上下文。
 * @param config - 归一化配置。
 */
export function registerMemoryMapTool(ctx, config, runtime) {
  const pathMod = nodePath;

  registerToolSafe(ctx, ourTool({
    name: 'dsh_memory_map',
    description:
      '查记忆详解层的**双向引用图**：给定一个功能名／文件名／关键词，回答「它引用了谁、谁引用了它、'
      + '它的确切路径在哪」。用于避免「详解里只写 B 调用 C 却不给 C 的位置」导致的重复查找。'
      + '不传参数则列出整棵树与全部孤立文件。只读，不写任何文件。',
    parameters: {
      name: {
        type: 'string',
        description: '功能名或文件名（可只写一部分，如「成本闸门」「17」「压缩」）。留空则列出整棵树。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          summary: { type: 'string', required: true },
          matched: { type: 'array', items: { type: 'string' } },
          outgoing: { type: 'array', items: { type: 'string' } },
          incoming: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value?.summary === 'string' ? value.summary : '（无结果）',
      }],
    },
    async execute(args, exec) {
      const detailRoot = detailRootOf(exec?.agent, config, runtime);
      if (detailRoot === null) {
        return {
          summary: '没有找到「功能详解」目录：本会话没有声明归档根，或归档根下还没有 记忆/功能详解/。',
          matched: [], outgoing: [], incoming: [],
        };
      }
      const fsMod = { readdirSync, readFileSync };
      const map = buildMemoryMap(detailRoot, fsMod, pathMod);
      const keyword = typeof args?.name === 'string' ? args.name.trim() : '';

      if (keyword === '') {
        // 全文概览：整棵树 + 孤立文件。
        // ⚠️ 2026-11-03 修：原实现只按**第一层**分组（`rel.split('/')[0]`），
        // 于是 `03-记忆体系/03.1-索引与检索/18-*.md` 和 `03-记忆体系/07-*.md` 被平铺在一起，
        // **子类层级被压平**——那正好抵消了刚做的文件夹树，等于把「层层递进」又抹掉。
        // 改成按**完整目录前缀**分组，保留层级。
        const lines = [`功能详解层共 ${map.files.length} 个叶子（目录：${detailRoot}）：`];
        const groups = new Map();
        for (const rel of map.files) {
          const cut = rel.lastIndexOf('/');
          const dir = cut === -1 ? '(根)' : rel.slice(0, cut);
          if (!groups.has(dir)) groups.set(dir, []);
          groups.get(dir).push(rel);
        }
        for (const [dir, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          lines.push(`  ${dir}/`);
          for (const item of items) {
            const nOut = map.out.get(item)?.size ?? 0;
            const nIn = map.inc.get(item)?.size ?? 0;
            lines.push(`    · ${item.split('/').pop()}（引用 ${nOut} / 被引用 ${nIn}）`);
          }
        }
        const isolated = map.files.filter((rel) => !map.out.has(rel) && !map.inc.has(rel));
        if (isolated.length > 0) {
          lines.push(`  **孤立文件 ${isolated.length} 个**（既不引用别人、也没被引用 —— 说明它们没写清与别处的关系）：`);
          for (const rel of isolated) lines.push(`    - ${rel}`);
        }
        return { summary: lines.join('\n'), matched: map.files, outgoing: [], incoming: [] };
      }

      // 按关键词匹配（文件名包含 / 去序号名包含 / 路径包含）
      const lower = keyword.toLowerCase();
      const matched = map.files.filter((rel) => {
        const base = pathMod.basename(rel).toLowerCase();
        return base.includes(lower) || rel.toLowerCase().includes(lower);
      });

      if (matched.length === 0) {
        return {
          summary: `没找到匹配「${keyword}」的详解文件。先不传参数调用一次本工具，看整棵树里有什么。`,
          matched: [], outgoing: [], incoming: [],
        };
      }

      const lines = [];
      const allOut = new Set();
      const allIn = new Set();
      for (const rel of matched) {
        lines.push(`【${rel}】`);
        lines.push(`  确切路径：${pathMod.join(detailRoot, rel)}`);
        const outs = [...(map.out.get(rel) ?? [])];
        const ins = [...(map.inc.get(rel) ?? [])];
        if (outs.length === 0) lines.push('  它引用了：—（没有可定位的引用）');
        else {
          lines.push(`  它引用了 ${outs.length} 处：`);
          for (const o of outs) lines.push(`    → ${o}  （${pathMod.join(detailRoot, o)}）`);
        }
        if (ins.length === 0) lines.push('  谁引用了它：—（没人引用）');
        else {
          lines.push(`  谁引用了它 ${ins.length} 处：`);
          for (const i of ins) lines.push(`    ← ${i}`);
        }
        for (const o of outs) allOut.add(o);
        for (const i of ins) allIn.add(i);
        lines.push('');
      }
      lines.push('提示：写详解时引用别处，请直接写**完整文件名**（如 `17-成本闸门.md`）或「见 17-成本闸门」，');
      lines.push('      这样本工具才能提取出关系；只写「见成本闸门那一节」是提不出来的。');
      return {
        summary: lines.join('\n'),
        matched,
        outgoing: [...allOut],
        incoming: [...allIn],
      };
    },
    presentCall: () => ({ card: 'generic', title: '查记忆引用图', kind: 'other' }),
  }));
}

/**
 * 记忆临时备份：注入提示词里那"一句"（备份落在 `记忆/临时备份`）。
 *
 * 岗位在常驻段《经验之谈》那段旁边 —— 用户 2026-11-25 点名要求放这里。
 *
 * 两个刻意的取舍：
 * 1. **现场扫目录**，不看任何内存标志：进程重启内存就没了，而磁盘上的备份还在，
 *    靠标志会出现"明明有备份却不提示"。
 * 2. **只报实测轮号**，不自己推"上一轮是第几轮"：本项目在 `hostTurn - 2` 上
 *    反复吃过 off-by-one 的亏，这里不再引入同类推理。
 *
 * 任何异常都返回空数组 —— 提示词构建不能因为备份目录出问题而失败。
 */
function memoryBackupLines(config, session) {
  try {
    const cwd = sessionCwdOf(session);
    const bound = boundArchiveRoot(config, { sessionId: sessionIdOf(session), cwd });
    const memRoot = memoryRootForBackup(config, bound, cwd);
    if (memRoot === undefined) return [];
    const text = backupNoticeText(memRoot);
    return text === '' ? [] : [text];
  } catch {
    return [];
  }
}

/**
 * 记忆根（`…\记忆`）的**唯一**定位口径 —— 轮末备份与提示词两边都调它。
 *
 * 为什么不直接 `join(root, MEMORY_SUBDIR)`：
 * ① `boundArchiveRoot` 在没配 `archiveRootBySession/ByWorkspace` 时返回 `undefined`，
 *    只看它会直接掉到 `cwd`；
 * ② `cwd` 是会话工作目录，**未必**是归档根（插件进程的 cwd 可以是任何地方）。
 *
 * 所以判据改成"这里真有当前在用的速查记忆"：`memoryCandidates` 给出
 * `<根>\速查记忆.md` 与 `<根>\记忆\速查记忆.md` 两个候选，谁在就算谁。
 * 两边共用同一函数，才不会出现"备份写进 A、提示词在 B 报告"的错位。
 */
function memoryRootForBackup(config, bound, cwd) {
  const roots = [];
  if (bound !== undefined && bound.root !== undefined) roots.push(bound.root);
  if (typeof cwd === 'string' && cwd !== '') roots.push(cwd);
  for (const root of roots) {
    for (const candidate of memoryCandidates(root, config.memoryFiles.quick)) {
      if (existsSync(candidate)) return nodePath.dirname(candidate);
    }
  }
  return undefined;
}
