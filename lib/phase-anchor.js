/**
 * 「开启新内容」分界锚（2026-12-28 用户定）。
 *
 * 用户点一下按钮 ＝ 「从现在起算新内容」：锚之前的内容相对没用，折叠可以直接按
 * 最老档处理；锚之后照旧。
 *
 * 存的是**宿主轮号**（DSH `turn/start` 给的 hostTurn，经 round-anchors 对齐进
 * proxy-fold 的 roundInfo）：换请求、重启、宿主压缩之后轮号还是同一个，比消息
 * 下标、比字数都稳。按会话（`<!-- dhc-sid:… -->` / canonicalSessionId 同一口径）存。
 *
 * 这个模块只做状态文件的读写（纯函数、无外部依赖）；「旧轮怎么折」在 proxy-fold。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const PHASE_ANCHOR_VERSION = 1;
const MAX_SESSIONS = 200;

/** 空状态。 */
export function emptyPhaseState() {
  return { version: PHASE_ANCHOR_VERSION, sessions: {} };
}

/** 读状态文件。坏文件/缺文件一律退回空状态；永不抛。 */
export function loadPhaseState(file) {
  try {
    if (typeof file !== 'string' || file === '' || !existsSync(file)) return emptyPhaseState();
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw === null || typeof raw !== 'object'
      || raw.sessions === null || typeof raw.sessions !== 'object') {
      return emptyPhaseState();
    }
    const sessions = {};
    for (const [sid, v] of Object.entries(raw.sessions)) {
      if (typeof sid !== 'string' || sid === '' || v === null || typeof v !== 'object') continue;
      const hostTurn = Number(v.hostTurn);
      if (!Number.isInteger(hostTurn) || hostTurn <= 0) continue;
      sessions[sid] = {
        hostTurn,
        at: typeof v.at === 'string' ? v.at : '',
      };
    }
    return { version: PHASE_ANCHOR_VERSION, sessions };
  } catch {
    return emptyPhaseState();
  }
}

/** 原子写状态文件（tmp + rename）；失败不抛。 */
export function savePhaseState(file, state) {
  try {
    if (typeof file !== 'string' || file === '') return false;
    const src = state !== null && typeof state === 'object'
      && state.sessions !== null && typeof state.sessions === 'object'
      ? state
      : emptyPhaseState();
    const entries = Object.entries(src.sessions);
    if (entries.length > MAX_SESSIONS) {
      entries.sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? '')));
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

/** 读某会话的分界锚；没有返回 null。 */
export function getPhaseAnchor(state, sid) {
  try {
    if (state === null || typeof state !== 'object' || typeof sid !== 'string' || sid === '') return null;
    const v = state.sessions?.[sid];
    const hostTurn = Number(v?.hostTurn);
    if (!Number.isInteger(hostTurn) || hostTurn <= 0) return null;
    return { hostTurn, at: typeof v.at === 'string' ? v.at : '' };
  } catch {
    return null;
  }
}

/** 写某会话的分界锚（hostTurn 必须 > 0）；返回写入的锚，参数不合法返回 null。 */
export function setPhaseAnchor(state, sid, hostTurn, at = new Date().toISOString()) {
  if (state === null || typeof state !== 'object') return null;
  if (typeof sid !== 'string' || sid === '') return null;
  const ht = Number(hostTurn);
  if (!Number.isInteger(ht) || ht <= 0) return null;
  if (state.sessions === null || typeof state.sessions !== 'object') state.sessions = {};
  const anchor = { hostTurn: ht, at: typeof at === 'string' && at !== '' ? at : new Date().toISOString() };
  state.sessions[sid] = anchor;
  return anchor;
}

/** 清掉某会话的分界锚（撤销）；真的清了返回 true。 */
export function clearPhaseAnchor(state, sid) {
  try {
    if (state === null || typeof state !== 'object' || typeof sid !== 'string' || sid === '') return false;
    if (state.sessions === null || typeof state.sessions !== 'object') return false;
    if (!(sid in state.sessions)) return false;
    delete state.sessions[sid];
    return true;
  } catch {
    return false;
  }
}

/**
 * 一轮是不是「锚之前」的旧内容：有 hostTurn、且 ≤ 锚的 hostTurn。
 * 无 hostTurn（对齐不上）的轮一律不算旧 —— 宁可少折，不可误折当前还活着的轮。
 */
export function isPhaseOld(anchorHostTurn, roundHostTurn) {
  const a = Number(anchorHostTurn);
  const r = Number(roundHostTurn);
  return Number.isInteger(a) && a > 0 && Number.isInteger(r) && r > 0 && r <= a;
}
