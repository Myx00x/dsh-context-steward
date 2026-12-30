/**
 * OpenCode Go 订阅用量：按当前会话模型折算“已用/月上限”，并与理论平均比较。
 *
 * 口径（官方文档 2026-12-27 核对）：
 *   - Go（含 Go Plus）所有付费模型共用同一份月度额度，不是每个模型各自独立一份；
 *   - 每个模型的 `monthly_usage` 是“只用一个模型时，套餐能覆盖的美元数”，
 *     所以「模型已用 $x ÷ 该模型月上限 $L」就是它消耗了共用额度的百分之多少；
 *   - 精确金额来自 Console 的用量导出 CSV（按日、按 provider、按 model，cost_usd/
 *     cost_micro_cents）；`/inference/go/v1/usage` 只给 rolling/weekly/monthly 的整数
 *     百分比与重置时间，用来显示窗口与自动判断套餐档位（Go / Go Plus / Go Teams）。
 *
 * 所有网络请求只在插件主进程做；token 不返回给浏览器，也不写进日志。
 * `DHC_OPENCODE_GO_PLAN=go|go-plus|go-teams` 可强制指定套餐（默认自动判断）。
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const API_ORIGIN = 'https://opencode.ai';
const USAGE_URL = `${API_ORIGIN}/inference/go/v1/usage`;
const MODELS_URL = `${API_ORIGIN}/inference/go/v1/models`;
const EXPORT_URL = `${API_ORIGIN}/console/api/v2/usage/export?range=90d`;

const CACHE_TTL_MS = 60_000;
const ERROR_TTL_MS = 15_000;
const FETCH_TIMEOUT_MS = 10_000;
const USER_AGENT = 'dsh-context-steward/0.1.7';
const PLAN_ORDER = ['go', 'go-plus', 'go-teams'];
const PLAN_LABELS = { go: 'Go', 'go-plus': 'Go Plus', 'go-teams': 'Go Teams' };

let SNAPSHOT_CACHE = null; // { at, ok, snapshot?, error? }
let INFLIGHT = null;

/** 仅供测试：清空内存缓存。 */
export function resetOpenCodeUsageCache() {
  SNAPSHOT_CACHE = null;
  INFLIGHT = null;
}

/** 仅供测试/诊断：当前缓存状态（不含 token）。 */
export function openCodeUsageCacheInfo() {
  if (SNAPSHOT_CACHE === null) return null;
  return {
    at: SNAPSHOT_CACHE.at,
    ok: SNAPSHOT_CACHE.ok === true,
    hasSnapshot: SNAPSHOT_CACHE.snapshot !== undefined,
    error: SNAPSHOT_CACHE.error ?? '',
  };
}

/**
 * DSH 的 provider 密钥不一定在进程环境里：桌面端把它落在 `~/.dsh/.credentials.yaml`
 * 的 `refs:` 下（本次真机实测环境变量被子进程隔离、插件也读不到）。
 * 这里只在“没有显式传 env”的默认路径里兜底读这一文件；不写日志、不回传。
 */
function tokenFromCredentialsFile() {
  const file = process.env.DHC_OPENCODE_CREDENTIALS_FILE
    || join(homedir(), '.dsh', '.credentials.yaml');
  try {
    const text = readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const m = /^\s*OPENCODE_GO_API_KEY\s*:\s*(.+?)\s*$/.exec(line);
      if (!m) continue;
      let val = String(m[1]).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      return val.trim();
    }
  } catch {
    /* 没文件/读不了就当作没有 token */
  }
  return '';
}

function tokenFromEnv(env) {
  // 测试可以显式传 env:{} 来验证 no-token，不能偷偷落到用户真实凭据文件。
  const explicit = env !== undefined && env !== null;
  const e = explicit ? env : process.env;
  const raw = e.OPENCODE_GO_API_KEY || e.OPENCODE_API_KEY || '';
  const trimmed = String(raw).trim();
  if (trimmed !== '') return trimmed;
  if (explicit) return '';
  return tokenFromCredentialsFile();
}

/** RFC4180 风格的单行 CSV 拆分（字段里可能带引号和逗号）。 */
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 1; } else { quoted = false; }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/** 把 usage/export 的 CSV 解析成对象数组，并把成本统一成整数 micro-cents。 */
export function parseUsageCsv(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length === 0) return [];
  const headers = splitCsvLine(lines[0]).map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = splitCsvLine(lines[i]);
    const obj = {};
    for (let h = 0; h < headers.length; h += 1) obj[headers[h]] = cols[h] ?? '';
    const microRaw = String(obj.cost_micro_cents ?? '').trim();
    const usdRaw = String(obj.cost_usd ?? '').trim();
    const micro = microRaw === '' ? NaN : Number(microRaw);
    const usd = usdRaw === '' ? NaN : Number(usdRaw);
    const costUsd = Number.isFinite(usd) ? usd : (Number.isFinite(micro) ? micro / 1e8 : 0);
    const costMicroCents = Number.isFinite(micro) ? Math.round(micro) : Math.round(costUsd * 1e8);
    rows.push({
      day: String(obj.day ?? ''),
      userType: String(obj.user_type ?? ''),
      provider: String(obj.provider ?? ''),
      model: String(obj.model ?? ''),
      requests: Number(obj.requests) || 0,
      costUsd,
      costMicroCents,
    });
  }
  return rows;
}

/**
 * 账单重置时间往前推一个月（UTC）。Go 的月度额度按付费周期每月重置；
 * 官方只给了下一次 `resetsAt`，这里用“同一日/同一时分秒的上一月”得到本周期起点。
 * 遇到 31 号回退到上月最后一天。
 */
export function oneMonthBeforeUTC(ms) {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return null;
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  const hh = d.getUTCHours();
  const mm = d.getUTCMinutes();
  const ss = d.getUTCSeconds();
  const sss = d.getUTCMilliseconds();
  const targetFirst = new Date(Date.UTC(y, m - 1, 1, hh, mm, ss, sss));
  const lastDay = new Date(Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, 0)).getUTCDate();
  targetFirst.setUTCDate(Math.min(day, lastDay));
  return targetFirst.getTime();
}

function dayKeyUTC(ms) {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

function normModelId(id) {
  return String(id ?? '').trim().toLowerCase().replace(/^opencode-go\//, '');
}

function normProvider(p) {
  return String(p ?? '').trim().toLowerCase();
}

function round2(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function parseResetMs(text) {
  const ms = Date.parse(String(text ?? ''));
  return Number.isFinite(ms) ? ms : null;
}

function normWindow(w) {
  if (!w || typeof w !== 'object') return null;
  const percent = Number(w.percent);
  const resetsAtMs = parseResetMs(w.resetsAt);
  return {
    status: String(w.status ?? ''),
    percent: Number.isFinite(percent) ? percent : null,
    resetsAt: String(w.resetsAt ?? ''),
    resetsAtMs,
  };
}

function shortModelLabel(meta) {
  const name = String(meta?.name || meta?.id || '');
  // DeepSeek V4.1 Flash 1214 → 1214（用户口语里的“1214”）
  const m = name.match(/\b(1214)\b/);
  if (m) return m[1];
  return name.length > 22 ? name.slice(0, 21) + '…' : name;
}

/**
 * 自动判断套餐档位：把本周期每个模型的实际美元用量除以其该套餐月上限，求和后
 * 与官方 `/usage` 返回的 monthly.percent 比较。Go/Go Plus/Go Teams 的上限不同，
 * 但 Go 与 Go Teams 只差 5%，所以同时看整数（官方是整数）与小数距离。
 */
function detectPlanKey(meta, usage, cycleRows, modelsById, env) {
  const limits = meta?.go?.monthly_usage;
  if (!limits || typeof limits !== 'object') return '';
  const available = PLAN_ORDER.filter((k) => {
    const n = Number(limits[k]);
    return Number.isFinite(n) && n > 0;
  });
  if (available.length === 0) return '';
  const forced = String((env ?? process.env).DHC_OPENCODE_GO_PLAN ?? '').trim().toLowerCase();
  if (forced !== '' && available.includes(forced)) return forced;
  if (available.length === 1) return available[0];

  const apiMonthly = Number(usage?.monthly?.percent);
  const hasApi = Number.isFinite(apiMonthly);
  let best = null;
  for (const key of available) {
    let total = 0;
    let complete = true;
    for (const row of cycleRows) {
      // 免费/促销模型在导出里也会出现（如 provider=opencode-go, model=hy4-flash-free，
      // cost=0），它们不在付费模型目录里、也不占套餐额度；跳过这些 0 成本行，
      // 否则任何免费行都会让套餐档位判断失效、一律回退成 Go。
      if (!(Number(row.costMicroCents) > 0)) continue;
      const m = modelsById.get(normModelId(row.model));
      const lim = Number(m?.go?.monthly_usage?.[key]);
      if (!Number.isFinite(lim) || lim <= 0) { complete = false; break; }
      total += row.costUsd / lim;
    }
    if (!complete) continue;
    const predicted = total * 100;
    let score = 0;
    if (hasApi) {
      const floorPred = Math.floor(predicted + 1e-9);
      score = (floorPred === apiMonthly ? 0 : Math.abs(floorPred - apiMonthly) * 100)
        + Math.abs(predicted - apiMonthly);
    }
    if (best === null || score < best.score) best = { key, score };
  }
  // 没有可判断的用量时，默认 Go（最常见，也最少误伤）。
  if (best === null) return available.includes('go') ? 'go' : available[0];
  return best.key;
}

/**
 * 纯计算：把快照变成某个模型的用量视图。
 * @param {{usage:any, models:any[], rows:any[], fetchedAt?:number}} snapshot
 * @param {string} modelId 当前对话在用的模型 id
 * @param {{now?:number, env?:any}} [options]
 */
export function buildOpenCodeUsageView(snapshot, modelId, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const env = options.env ?? process.env;
  const wantId = normModelId(modelId);
  if (wantId === '') return { ok: false, reason: 'no-model' };
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  const modelsById = new Map();
  for (const m of models) {
    if (m && typeof m === 'object' && typeof m.id === 'string') modelsById.set(normModelId(m.id), m);
  }
  const meta = modelsById.get(wantId);
  if (!meta) return { ok: false, reason: 'unknown-model', modelId: wantId };
  const limits = meta?.go?.monthly_usage;
  if (!limits || typeof limits !== 'object') {
    return { ok: false, reason: 'no-monthly-limit', modelId: wantId, modelName: String(meta.name ?? '') };
  }
  const usage = snapshot?.usage;
  const monthly = usage?.monthly;
  const cycleEndMs = parseResetMs(monthly?.resetsAt);
  if (cycleEndMs === null) return { ok: false, reason: 'no-usage-reset', modelId: wantId };
  const cycleStartMs = oneMonthBeforeUTC(cycleEndMs);
  if (cycleStartMs === null || cycleStartMs >= cycleEndMs) return { ok: false, reason: 'bad-cycle', modelId: wantId };
  const startDay = dayKeyUTC(cycleStartMs);
  const rows = Array.isArray(snapshot?.rows) ? snapshot.rows : [];
  const cycleRows = rows.filter((r) => {
    if (normProvider(r?.provider) !== 'opencode-go') return false;
    const day = String(r?.day ?? '');
    return day !== '' && day >= startDay;
  });
  const planKey = detectPlanKey(meta, usage, cycleRows, modelsById, env);
  if (planKey === '') return { ok: false, reason: 'no-plan', modelId: wantId };
  const limitUsd = Number(limits[planKey]);
  if (!Number.isFinite(limitUsd) || limitUsd <= 0) {
    return { ok: false, reason: 'no-plan-limit', modelId: wantId, planKey };
  }
  let usedMicro = 0;
  let requests = 0;
  for (const r of cycleRows) {
    if (normModelId(r.model) !== wantId) continue;
    usedMicro += Number(r.costMicroCents) || 0;
    requests += Number(r.requests) || 0;
  }
  const usedUsd = usedMicro / 1e8;
  const usedPercentRaw = usedUsd / limitUsd * 100;
  const totalMs = cycleEndMs - cycleStartMs;
  const elapsedMs = Math.min(Math.max(now - cycleStartMs, 0), totalMs);
  const theoreticalAvgRaw = totalMs > 0 ? elapsedMs / totalMs * 100 : 0;
  const diffRaw = theoreticalAvgRaw - usedPercentRaw; // 正 = 低于理论平均（还有余量）
  return {
    ok: true,
    provider: 'opencode-go',
    model: {
      id: String(meta.id),
      name: String(meta.name ?? meta.id),
      short: shortModelLabel(meta),
    },
    plan: {
      key: planKey,
      label: PLAN_LABELS[planKey] ?? planKey,
      limitUsd,
    },
    usedUsd: round2(usedUsd),
    usedUsdRaw: usedUsd,
    usedMicroCents: usedMicro,
    requests,
    usedPercent: round2(usedPercentRaw),
    theoreticalAvgPercent: round2(theoreticalAvgRaw),
    diffPercent: round2(diffRaw),
    cycleStartMs,
    cycleEndMs,
    monthly: {
      percent: monthly?.percent ?? null,
      status: String(monthly?.status ?? ''),
      resetsAt: String(monthly?.resetsAt ?? ''),
      resetsAtMs: cycleEndMs,
    },
    rolling: normWindow(usage?.rolling),
    weekly: normWindow(usage?.weekly),
    fetchedAt: Number.isFinite(Number(snapshot?.fetchedAt)) ? Number(snapshot?.fetchedAt) : now,
    computedAt: now,
    note: 'Go 付费模型共用同一份额度；本模型占比 = 本模型折算美元 ÷ 该模型月上限',
  };
}

async function fetchText(url, token, fetchImpl, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: '*/*',
        'User-Agent': USER_AGENT,
      },
      signal: ctl.signal,
    });
    if (!res || !res.ok) {
      const status = res && typeof res.status === 'number' ? res.status : 0;
      throw new Error(`HTTP ${status}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function loadSnapshot({ env, fetchImpl, now }) {
  const token = tokenFromEnv(env);
  if (token === '') {
    const err = new Error('OPENCODE_GO_API_KEY 未设置');
    err.code = 'no-token';
    throw err;
  }
  const f = fetchImpl ?? globalThis.fetch;
  if (typeof f !== 'function') {
    const err = new Error('当前运行环境没有 fetch');
    err.code = 'no-fetch';
    throw err;
  }
  let usageText;
  let modelsText;
  let csvText;
  try {
    [usageText, modelsText, csvText] = await Promise.all([
      fetchText(USAGE_URL, token, f),
      fetchText(MODELS_URL, token, f),
      fetchText(EXPORT_URL, token, f),
    ]);
  } catch (error) {
    const err = new Error(`拉取 OpenCode Go 用量失败：${error?.message ?? error}`);
    err.code = 'fetch-failed';
    throw err;
  }
  let usageJson;
  let modelsJson;
  try {
    usageJson = JSON.parse(usageText);
    modelsJson = JSON.parse(modelsText);
  } catch (error) {
    const err = new Error(`OpenCode Go 响应不是合法 JSON：${error?.message ?? error}`);
    err.code = 'bad-json';
    throw err;
  }
  const models = Array.isArray(modelsJson?.data) ? modelsJson.data : [];
  if (!usageJson || typeof usageJson !== 'object' || !usageJson.usage) {
    const err = new Error('OpenCode Go usage 响应缺少 usage 字段');
    err.code = 'bad-usage';
    throw err;
  }
  if (models.length === 0) {
    const err = new Error('OpenCode Go models 响应为空');
    err.code = 'empty-models';
    throw err;
  }
  return {
    usage: usageJson.usage,
    models,
    rows: parseUsageCsv(csvText),
    fetchedAt: now,
  };
}

async function getSnapshot({ env, fetchImpl, now, force } = {}) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (!force && SNAPSHOT_CACHE !== null) {
    const ttl = SNAPSHOT_CACHE.ok ? CACHE_TTL_MS : ERROR_TTL_MS;
    if (at - SNAPSHOT_CACHE.at < ttl) {
      if (SNAPSHOT_CACHE.ok) return SNAPSHOT_CACHE.snapshot;
      const e = new Error(SNAPSHOT_CACHE.error || 'cache-error');
      e.code = 'cached-error';
      throw e;
    }
  }
  if (!force && INFLIGHT !== null) return INFLIGHT;
  const p = (async () => {
    try {
      const snap = await loadSnapshot({ env, fetchImpl, now: at });
      SNAPSHOT_CACHE = { at, ok: true, snapshot: snap };
      return snap;
    } catch (error) {
      SNAPSHOT_CACHE = {
        at,
        ok: false,
        error: String(error?.message ?? error),
      };
      throw error;
    }
  })();
  INFLIGHT = p;
  try {
    return await p;
  } finally {
    if (INFLIGHT === p) INFLIGHT = null;
  }
}

/**
 * 对外入口：取某个当前模型对应的 Go 用量视图。任何失败都返回 `{ok:false, reason}`，
 * 不抛异常（UI 拿不到数据就静默不显示，不能影响对话）。
 */
export async function getOpenCodeGoUsage({ model, now, env, fetchImpl, force } = {}) {
  const modelId = normModelId(model);
  if (modelId === '') return { ok: false, reason: 'no-model' };
  try {
    const snap = await getSnapshot({ env, fetchImpl, now, force });
    return buildOpenCodeUsageView(snap, modelId, { now, env });
  } catch (error) {
    return {
      ok: false,
      reason: String(error?.code || 'error'),
      error: String(error?.message ?? error),
    };
  }
}

/** 仅供测试：从真实响应样本构造快照（不含网络）。 */
export function makeOpenCodeUsageSnapshot({ usage, models, csv, fetchedAt = 0 }) {
  return {
    usage,
    models: Array.isArray(models) ? models : [],
    rows: typeof csv === 'string' ? parseUsageCsv(csv) : (Array.isArray(csv) ? csv : []),
    fetchedAt,
  };
}
