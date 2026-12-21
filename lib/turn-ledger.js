/**
 * 确定性回合底稿（宿主事件账本，2026-12-20）。
 *
 * 只记宿主已经确认发生的事实：哪轮开始/结束、调用过哪些工具、写过哪些文件、
 * 有几个工具结果明确报错。**不调用模型、不写总结、不收录原始参数、命令、返回正文或错误原文。**
 * 它是模型轮记漏写时的旁证，不是轮记的替代品，也绝不改写 round-notes.json。
 *
 * 设计取经自 DSH Soul 的「宿主事件自动落底」；这里把边界收得更窄：
 *   · 只追加独立 JSONL；任何异常都吞掉，不能影响会话事件；
 *   · 先按事件序号去重，多实例注册不会重复记；
 *   · 轮末一次性落盘，进程硬崩时当前轮可能丢（与源插件同类边界，不假装 WAL）；
 *   · 读写都只在本地插件数据目录，按会话查；文件有上限，旧档轮转一份。
 */

import fs from 'node:fs'
import path from 'node:path'

export const TURN_LEDGER_FILE = 'turn-ledger.jsonl'
export const TURN_LEDGER_MAX_BYTES = 1024 * 1024
const MAX_TOOL_KINDS = 24
const MAX_FILES = 40
const MAX_ERROR_KINDS = 16

const shared = new Map()

function text(value, max) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

function safeName(value) {
  const s = text(value, 64)
  return /^[A-Za-z0-9_.$:@\/-]+$/.test(s) ? s : ''
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 && n <= 99999999 ? Math.floor(n) : null
}

function normalizeTurn(value) {
  const n = num(value)
  return n !== null && n > 0 ? n : null
}

function bump(map, key, cap) {
  if (!key || map.size >= cap && !map.has(key)) return
  map.set(key, (map.get(key) || 0) + 1)
}

/** 只从写类工具的入参取目标路径；其他参数一律不碰、不入账。 */
function targetOf(name, rawArgs) {
  if (name !== 'write' && name !== 'edit' && name !== 'multi_edit') return ''
  let obj = rawArgs
  if (typeof rawArgs === 'string') {
    if (rawArgs.length > 65536) return ''
    try { obj = JSON.parse(rawArgs) } catch { return '' }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ''
  const p = obj.file_path ?? obj.path ?? obj.target_file ?? ''
  if (typeof p !== 'string' || p.length === 0 || p.length > 1024) return ''
  const base = path.basename(p)
  return base ? text(base, 160) : ''
}

function ledgerPath(dataDir) {
  return path.join(dataDir, TURN_LEDGER_FILE)
}

function rotateIfNeeded(file) {
  try {
    const size = fs.statSync(file).size
    if (size < TURN_LEDGER_MAX_BYTES) return
    const old = file + '.1'
    try { if (fs.existsSync(old)) fs.unlinkSync(old) } catch {}
    fs.renameSync(file, old)
  } catch {}
}

function appendRow(dataDir, row) {
  try {
    fs.mkdirSync(dataDir, { recursive: true })
    const file = ledgerPath(dataDir)
    rotateIfNeeded(file)
    fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8')
    return true
  } catch { return false /* 账本失败不影响宿主；返回值只给接线层做可观测日志 */ }
}

/**
 * 每个数据目录一个共享观察器；apply 的多实例拿到同一函数，不会各记一份。
 * @param {string} dataDir 插件数据目录
 * @param {{now?:()=>number}} [opts]
 */
export function turnLedgerObserver(dataDir, opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  if (shared.has(dataDir)) return shared.get(dataDir)
  const active = new Map()   // sid → 当前轮 accumulator
  const lastSeq = new Map()  // sid → 已处理的最大事件 seq

  function fresh(sid, turn, seq) {
    const st = {
      sid, turn, seq, startAt: now(), endAt: null, reason: '',
      steps: new Set(), tools: new Map(), files: new Map(), errors: new Map(),
      calls: new Map(), anonymousKeys: new Set(), assistantMessages: 0,
    }
    active.set(sid, st)
    return st
  }

  function observe(sidRaw, event) {
    const sid = typeof sidRaw === 'string' ? sidRaw : ''
    const type = typeof event?.type === 'string' ? event.type : ''
    if (sid === '' || type === '') return
    const seq = num(event?.seq)
    if (seq !== null) {
      const prev = lastSeq.get(sid)
      if (prev !== undefined && seq <= prev) return // 多实例投递 / 重放
      lastSeq.set(sid, seq)
    }
    const data = event?.data && typeof event.data === 'object' ? event.data : {}
    const evTurn = normalizeTurn(data.turn)

    if (type === 'turn/start') {
      const turn = evTurn ?? ((active.get(sid)?.turn ?? 0) + 1)
      fresh(sid, turn, seq)
      return
    }
    if (type === 'turn/end') {
      let st = active.get(sid)
      if (!st) {
        const turn = evTurn
        if (turn === null) return
        st = fresh(sid, turn, seq)
      }
      if (evTurn !== null && st.turn !== evTurn) {
        // 没见过 start（插件中途加载或漏事件）：建一条标注不完整的底稿，不猜开头。
        st = fresh(sid, evTurn, seq)
        st.startAt = null
      }
      st.endAt = now()
      // 真机 v4：reason 是 {kind:"completed"} 对象；兼容旧测试/适配层的字符串。
      const why = typeof data.reason === 'string'
        ? data.reason
        : data.reason && typeof data.reason === 'object'
          ? (data.reason.kind ?? data.reason.type ?? data.reason.code ?? '')
          : ''
      st.reason = text(typeof why === 'string' ? why : '', 80)
      const row = {
        v: 1, sid, turn: st.turn, at: new Date(st.endAt).toISOString(),
        startedAt: st.startAt === null ? null : new Date(st.startAt).toISOString(),
        durationMs: st.startAt === null ? null : Math.max(0, st.endAt - st.startAt),
        reason: st.reason, steps: st.steps.size, assistantMessages: st.assistantMessages,
        tools: Object.fromEntries(st.tools), files: Object.fromEntries(st.files),
        errors: Object.fromEntries(st.errors), partial: st.startAt === null,
      }
      const stored = appendRow(dataDir, row)
      active.delete(sid)
      // 返回值只给宿主接线层做落盘可观测性（turn-ledger 成功 / append-failed），不改变记账口径。
      return { turn: st.turn, stored }
    }

    let st = active.get(sid)
    if (!st) {
      // 插件在中途加载：只从当前事件起记，turn 号取事件自带值。
      if (evTurn === null) return
      st = fresh(sid, evTurn, seq)
      st.startAt = null
    }
    if (evTurn !== null && st.turn !== evTurn) {
      // 漏了 turn/start：不把上一轮混进来，旧状态直接丢弃（未到轮末不落盘）。
      st = fresh(sid, evTurn, seq)
      st.startAt = null
    }
    // 无 seq 事件的同一轮重复投递去重：用内容形状而非正文。
    if (seq === null) {
      const a = typeof data.arguments === 'string' ? data.arguments.length : 0
      const k = [type, evTurn, num(data.step), text(data.callId, 96), a, st.steps.size].join('|')
      if (st.anonymousKeys.has(k)) return
      st.anonymousKeys.add(k)
    }

    if (type === 'step/start') {
      const step = num(data.step)
      if (step !== null) st.steps.add(step)
      return
    }
    if (type === 'assistant/message') { st.assistantMessages += 1; return }
    if (type === 'tool/call') {
      const name = safeName(data.name ?? data.toolName) || 'unknown'
      const callId = text(data.callId, 96) || `anon-${st.calls.size + 1}`
      if (st.calls.has(callId)) return
      const file = targetOf(name, data.arguments)
      st.calls.set(callId, name)
      bump(st.tools, name, MAX_TOOL_KINDS)
      if (file) bump(st.files, file, MAX_FILES)
      return
    }
    if (type === 'tool/result') {
      // 真机 v4：tool/result 没有顶层 callId；它在 data.message.toolCallId。
      // 先认旧/适配层顶层字段，再认真实嵌套字段；拿不到就只记通用 tool，绝不猜工具名。
      const callId = text(data.callId ?? data.toolCallId ?? data.message?.toolCallId, 96)
      const name = (callId && st.calls.get(callId)) || safeName(data.name ?? data.toolName) || 'tool'
      const err = data.error && typeof data.error === 'object' ? data.error : null
      const flagged = err !== null || data.message?.isError === true
      if (flagged) bump(st.errors, name, MAX_ERROR_KINDS)
    }
  }

  shared.set(dataDir, observe)
  return observe
}

/** 仅供测试：丢弃共享观察器（不会碰磁盘文件）。 */
export function resetTurnLedgerForTests() { shared.clear() }

/** 读回指定会话的底稿，从新到旧；内部文件异常只跳过坏行。 */
export function readTurnLedger(dataDir, sid, { keyword = '', limit = 20 } = {}) {
  const out = []
  if (typeof sid !== 'string' || sid === '') return out
  const files = [ledgerPath(dataDir) + '.1', ledgerPath(dataDir)]
  for (const file of files) {
    let raw = ''
    try { raw = fs.readFileSync(file, 'utf8') } catch { continue }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('{')) continue
      try {
        const r = JSON.parse(line)
        if (!r || r.v !== 1 || r.sid !== sid || !Number.isInteger(r.turn) || r.turn < 1) continue
        out.push(r)
      } catch {}
    }
  }
  out.sort((a, b) => (b.turn - a.turn) || String(b.at).localeCompare(String(a.at)))
  const kw = typeof keyword === 'string' ? keyword.trim().toLowerCase() : ''
  const hit = kw === '' ? out : out.filter((r) => ledgerSearchText(r).toLowerCase().includes(kw))
  return hit.slice(0, Math.max(1, Math.min(100, Math.floor(limit) || 20)))
}

export function ledgerCount(dataDir, sid) {
  return readTurnLedger(dataDir, sid, { limit: 100 }).length
}

function ledgerSearchText(r) {
  return [r.reason, ...Object.keys(r.tools || {}), ...Object.keys(r.files || {}), ...Object.keys(r.errors || {})].join(' ')
}

/** 把结构化底稿呈给模型；固定说明来源，避免被误当成模型写下的结论。 */
export function formatTurnLedgerRows(rows, total) {
  if (!Array.isArray(rows) || rows.length === 0) return ''
  const body = rows.map((r) => {
    const tools = Object.entries(r.tools || {}).slice(0, MAX_TOOL_KINDS).map(([n, c]) => `${n}×${c}`).join('、')
    const files = Object.entries(r.files || {}).map(([n, c]) => `${n}${c > 1 ? '×' + c : ''}`).join('、')
    const errors = Object.entries(r.errors || {}).map(([n, c]) => `${n}×${c}`).join('、')
    const parts = []
    if (r.reason) parts.push(`结束=${r.reason}`)
    if (Number.isFinite(r.durationMs)) parts.push(`历时=${(r.durationMs / 1000).toFixed(r.durationMs < 10000 ? 1 : 0)}s`)
    if (Number.isFinite(r.steps)) parts.push(`步=${r.steps}`)
    if (tools) parts.push(`工具=${tools}`)
    if (files) parts.push(`写入文件=${files}`)
    if (errors) parts.push(`明确报错=${errors}`)
    if (r.partial === true) parts.push('⚠中途才开始观察，仅含已看见的事件')
    return `· 宿主第${r.turn}轮${parts.length ? '｜' + parts.join('；') : '｜无可用事件'}`
  }).join('\n')
  return `【自动事件底稿】以下是宿主事件确定性记账，未经模型提炼；只证明调用/写入/报错发生过，不是结论，也不能代替轮记。\n${body}`
    + `\n（共保留 ${total} 轮底稿；本工具只显示与查询有关的 ${rows.length} 条。）`
}
