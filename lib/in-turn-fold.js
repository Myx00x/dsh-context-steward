/**
 * 轮内工具折叠（2026-12-27 用户提议）：同一个「真人用户轮」内，沉积的工具参数/结果
 * 会随着自动任务、重启唤醒、长链路一路堆高，而本插件的轮龄规则把整个真人轮都当
 * "当前轮"保护，于是一直不折。用户口径：轮首折叠后记录基线 B，轮内涨到 3.33×B
 * 以上时，把**保护带之外的旧工具参数、工具结果**额外折一次，并把折后量记为新的 B；
 * 再涨到 3.33×B' 再折。
 *
 * 本模块只放纯函数 + 小状态文件读写，方便脱离 proxy-fold 做单测：
 *   · planInTurnFold        —— 基线推进/触发判定（不改消息）
 *   · foldInTurnTools       —— 真的折旧工具参数/结果
 *   · loadInTurnState / saveInTurnState —— 跨请求、跨重启持久化基线
 *
 * 边界（很重要）：
 *   · 只折当前轮（age===1）且位于最后一条 assistant **之前**的消息；
 *     最后一条 assistant 与它后面的最新工具结果整段保护——模型下一步还要读它。
 *   · 不折思考、正文、user 消息；只折工具入参与工具结果。
 *   · 触发一次就把基线更新为折后量，不会每步都触发；流式增量不会触发改写。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const IN_TURN_FOLD_FACTOR = 3.33;
export const IN_TURN_FOLD_STATE_VERSION = 1;
export const IN_TURN_FOLD_MARK = '〔已折叠〕';
export const IN_TURN_FOLDED_ARGS_HEAD = '{"__folded":';

/**
 * 大到值得「转存本地文件 + 留在原处一句回执」的工具输出门槛（字符）。
 * 小结果直接折成固定串；大结果由调用方给的 archive 函数落盘，回执里带完整路径。
 */
export const IN_TURN_ARCHIVE_MIN = 2048;

/** 大工具输出归档后留在原处的回执（以「〔已折叠」开头：幂等判据靠它）。 */
export function inTurnArchiveMark(len, file) {
  return `〔已折叠：全文 ${len} 字已存 ${file}；需要时用 read 读这个文件〕`;
}

const SHRINK_RATIO = 0.6;
const MAX_SESSIONS = 100;

function folderError(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 请求体大小的统一量尺（字符数）：比 token 更便宜，和缓存/日志的 sentBytes 同向。 */
export function measureRequestChars(body) {
  try {
    return Buffer.byteLength(JSON.stringify(body), 'utf8');
  } catch {
    return 0;
  }
}

/** 空状态。 */
export function emptyInTurnState() {
  return { version: IN_TURN_FOLD_STATE_VERSION, sessions: {} };
}

/**
 * 读状态文件。坏文件/缺文件一律退回空状态；永不抛。
 */
export function loadInTurnState(file) {
  try {
    if (typeof file !== 'string' || file === '' || !existsSync(file)) return emptyInTurnState();
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw === null || typeof raw !== 'object' || raw.sessions === null || typeof raw.sessions !== 'object') {
      return emptyInTurnState();
    }
    const sessions = {};
    for (const [sid, v] of Object.entries(raw.sessions)) {
      if (typeof sid !== 'string' || sid === '' || v === null || typeof v !== 'object') continue;
      const baseline = Number(v.baseline);
      if (!Number.isFinite(baseline) || baseline <= 0) continue;
      sessions[sid] = {
        roundKey: typeof v.roundKey === 'string' ? v.roundKey : '',
        baseline,
        folds: Number.isInteger(v.folds) && v.folds >= 0 ? v.folds : 0,
        // 2027-01-01：上一次触发折叠时的「原始请求体大小」。折叠只改外发副本、宿主历史不变，
        // 所以下一步 before 又回到未折的原量；没有它就永远超标（见 planInTurnFold）。
        rawAtFold: Number(v.rawAtFold) > 0 ? Number(v.rawAtFold) : 0,
        updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : '',
      };
    }
    return { version: IN_TURN_FOLD_STATE_VERSION, sessions };
  } catch {
    return emptyInTurnState();
  }
}

/**
 * 原子写状态文件（tmp + rename）。目录不存在会建；失败不抛（由调用方决定日志）。
 */
export function saveInTurnState(file, state) {
  try {
    if (typeof file !== 'string' || file === '') return false;
    const src = state !== null && typeof state === 'object' && state.sessions !== null && typeof state.sessions === 'object'
      ? state
      : emptyInTurnState();
    // 限制会话数：按 updatedAt 保留最近 MAX_SESSIONS 个，别让状态文件无限长大。
    const entries = Object.entries(src.sessions);
    if (entries.length > MAX_SESSIONS) {
      entries.sort((a, b) => String(b[1]?.updatedAt ?? '').localeCompare(String(a[1]?.updatedAt ?? '')));
      src.sessions = Object.fromEntries(entries.slice(0, MAX_SESSIONS));
    }
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(src, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判定这一步要不要轮内折叠。
 *
 * @param {object|null|undefined} prev 该会话上次落盘的状态
 * @param {{roundKey:string, atRoundStart:boolean, before:number, factor?:number}} p
 * @returns {{trigger:boolean, changed:boolean, reason:string, next:{roundKey:string,baseline:number,folds:number,updatedAt:string}}}
 */
export function planInTurnFold(prev, p) {
  const roundKey = typeof p?.roundKey === 'string' ? p.roundKey : '';
  const before = Number(p?.before);
  const atRoundStart = p?.atRoundStart === true;
  const factor = Number.isFinite(Number(p?.factor)) && Number(p.factor) > 1
    ? Number(p.factor)
    : IN_TURN_FOLD_FACTOR;
  const nowIso = new Date().toISOString();
  const base = {
    roundKey,
    baseline: Number.isFinite(before) && before > 0 ? before : 0,
    folds: Number.isInteger(prev?.folds) && prev.folds >= 0 ? prev.folds : 0,
    rawAtFold: 0,
    updatedAt: nowIso,
  };
  if (!Number.isFinite(before) || before <= 0 || roundKey === '') {
    return { trigger: false, changed: false, reason: 'no-size', next: prev ?? base };
  }
  // 新轮：轮首折完的记录值就是基线。
  if (atRoundStart) {
    return { trigger: false, changed: true, reason: 'round-start', next: base };
  }
  const prior = prev && typeof prev === 'object' && prev.roundKey === roundKey && Number(prev.baseline) > 0
    ? prev
    : null;
  // 没有基线（重启丢了/新会话第一次见）：以当前量建档，不在这一步触发。
  if (prior === null) {
    return { trigger: false, changed: true, reason: 'init', next: base };
  }
  // 宿主压缩/外部截断让上下文明显缩水：把基线追到当前量，别留着老高门槛。
  if (before < Number(prior.baseline) * SHRINK_RATIO) {
    return { trigger: false, changed: true, reason: 'shrink', next: { ...base, folds: prior.folds } };
  }
  // 2027-01-01：折叠只改「发出去的那份」，宿主手里的历史原样不变 ⇒ 下一步 before 又回到未折的原量。
  // 旧判据拿 before 与折后基线比：一旦触发过就永远超标（真机 h233 实测 20:58–21:07 每步触发，
  // 78 次 / 9 分钟、每步折 500+ 段）。折过之后只看「比上次折叠时又新长了多少」：
  //   新长 ≥ (factor − 1) × 基线  ⇔  折后有效量 B 再涨到 factor × B
  const baseline = Number(prior.baseline);
  const rawAtFold = Number(prior.rawAtFold) > 0 ? Number(prior.rawAtFold) : 0;
  const refire = rawAtFold > 0
    ? (before - rawAtFold) >= (factor - 1) * baseline
    : before >= baseline * factor;
  if (refire) {
    return {
      trigger: true,
      changed: false,
      reason: 'threshold',
      next: { ...prior, updatedAt: nowIso },
    };
  }
  return { trigger: false, changed: false, reason: 'below', next: prior };
}

/** 触发并折完后，记录新的基线（折后量），并累计触发次数。 */
export function finishInTurnFold(prev, p) {
  const after = Number(p?.after);
  const before = Number(p?.before);
  return {
    roundKey: typeof prev?.roundKey === 'string' ? prev.roundKey : '',
    baseline: Number.isFinite(after) && after > 0 ? after : (Number(prev?.baseline) || 0),
    folds: (Number.isInteger(prev?.folds) ? prev.folds : 0) + 1,
    // 触发那一刻的原始请求体大小：下一次再折要看「比它新长了多少」（缺省沿用旧值）。
    rawAtFold: Number.isFinite(before) && before > 0
      ? before
      : (Number(prev?.rawAtFold) > 0 ? Number(prev.rawAtFold) : 0),
    updatedAt: new Date().toISOString(),
  };
}

function isFoldedArgs(s) {
  return typeof s === 'string' && s.startsWith(IN_TURN_FOLDED_ARGS_HEAD);
}

function foldedArgsOf(len) {
  return `${IN_TURN_FOLDED_ARGS_HEAD}"${len} 字"}`;
}

/**
 * 把**当前轮、最后一条 assistant 之前**的工具参数与工具结果折叠。
 * 就地改 messages；返回 { changed, folded, saved }。
 *
 * @param {Array<object>} messages
 * @param {{age:Map<number,number>, roundCurrent?:number, cutIndex:number}} p
 */
export function foldInTurnTools(messages, p) {
  if (!Array.isArray(messages)) return { changed: false, folded: 0, saved: 0, archived: 0 };
  const age = p?.age;
  const roundCurrent = Number.isInteger(p?.roundCurrent) ? p.roundCurrent : 1;
  const cutIndex = Number.isInteger(p?.cutIndex) ? p.cutIndex : messages.length;
  let changed = false;
  let folded = 0;
  let saved = 0;
  let archived = 0;
  if (!(age instanceof Map) || cutIndex <= 0) return { changed, folded, saved, archived };
  for (let i = 0; i < cutIndex; i += 1) {
    if ((age.get(i) ?? 0) !== roundCurrent) continue;
    const m = messages[i];
    if (m === null || typeof m !== 'object') continue;
    // 工具入参：只动 assistant 的 tool_calls / toolCalls，id/name 保持不动。
    if (m.role === 'assistant') {
      for (const list of [m.tool_calls, m.toolCalls]) {
        if (!Array.isArray(list)) continue;
        for (const c of list) {
          const holder = c?.function ?? c?.fn;
          const args = holder?.arguments;
          if (typeof args !== 'string' || args === '' || args === '{}' || isFoldedArgs(args)) continue;
          const nextArgs = foldedArgsOf(args.length);
          if (nextArgs.length >= args.length) continue; // 折完不更短就不折
          holder.arguments = nextArgs;
          saved += args.length - nextArgs.length;
          folded += 1;
          changed = true;
        }
      }
    }
    // 工具结果：字符串或数组（含图片）统一换固定占位；已折/过短跳过。
    if (m.role === 'tool' || m.role === 'tool_result') {
      const c = m.content;
      if (typeof c === 'string') {
        if (c.trim() === '' || c.startsWith('〔已折叠') || c === IN_TURN_FOLD_MARK) continue;
        if (c.length <= IN_TURN_FOLD_MARK.length) continue;
        // 2026-12-28：≥ IN_TURN_ARCHIVE_MIN 的输出先落盘，原处留一行带路径的回执
        // （模型需要原文时 read 那个文件）；归档失败/没给 archive 就退回固定串。
        let replacement = IN_TURN_FOLD_MARK;
        if (c.length >= IN_TURN_ARCHIVE_MIN && typeof p?.archive === 'function') {
          try {
            const file = p.archive(c);
            if (typeof file === 'string' && file !== '') {
              replacement = inTurnArchiveMark(c.length, file);
              archived += 1;
            }
          } catch {
            /* 归档失败退回固定串 */
          }
        }
        saved += c.length - replacement.length;
        m.content = replacement;
        folded += 1;
        changed = true;
      } else if (Array.isArray(c)) {
        let before = 0;
        try { before = JSON.stringify(c).length; } catch { before = 0; }
        if (before <= IN_TURN_FOLD_MARK.length) continue;
        saved += before - IN_TURN_FOLD_MARK.length;
        m.content = IN_TURN_FOLD_MARK;
        folded += 1;
        changed = true;
      }
    }
  }
  return { changed, folded, saved, archived };
}

/** 读某会话状态（供调用方用；不存在返回 null）。 */
export function getInTurnSession(state, sid) {
  try {
    const v = state?.sessions?.[sid];
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/** 写某会话状态（供调用方用；失败忽略）。 */
export function setInTurnSession(state, sid, session) {
  try {
    if (state === null || typeof state !== 'object') return;
    if (state.sessions === null || typeof state.sessions !== 'object') state.sessions = {};
    state.sessions[sid] = session;
  } catch { /* ignore */ }
}
