#!/usr/bin/env node
/**
 * 真机事件回放模拟器（2026-12-30）。
 *
 * 目的：不只跑「合成夹具」的单元测试，而是把**真机会话存档里的事件**原样喂回
 * 已经 apply() 起来的插件监听器，看看有没有哪里在真实形状下抛错/静默失灵。
 * 这正是 2026-12-30 真机事故（切 kimi-k3.2-flash → pre-step 抛错被 neverThrow 吞成
 * 「Cannot read properties of undefined (reading 'kind')」）之后补的「实际使用」检验。
 *
 * 做三件事：
 *   ① session/event 回放：把这会话最近 N 条事件逐条喂给所有 session/event 监听器，
 *      断言一个都没抛、boot.log 里没有 hook-error；
 *   ② agent/pre-step 回放：按回合构造 payload + 一个 throwing / 正常的下游，
 *      断言下游异常原样传回、正常决策原样透传；
 *   ③ foldBody 回放：把最近几轮的真实消息（user / assistant / tool）拼成 wire 请求，
 *      跑两遍 foldBody，断言不抛、幂等（第二遍不再改）且折叠结果合理。
 *
 * 用法：node tools/usage-replay.mjs [--last 1500] [--session latest|<sid>] [--verbose]
 */
import { readFileSync, readdirSync, statSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

const argv = process.argv.slice(2)
const argOf = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}
const LAST = Number(argOf('--last', '1500'))
const WANT_SID = argOf('--session', 'latest')
const VERBOSE = argv.includes('--verbose')

// ---------- 找会话存档并解压（逐 zstd frame） ----------
function findSession(sid) {
  const root = join(homedir(), '.dsh', 'sessions')
  let best = null
  for (const d of readdirSync(root)) {
    let subs = []
    try { subs = readdirSync(join(root, d)) } catch { continue }
    for (const s of subs) {
      const p = join(root, d, s, 'session.v4.jsonl.zstd')
      try {
        const st = statSync(p)
        if (sid !== 'latest') {
          if (s === sid || s === `session-${sid}`) return p
          continue
        }
        if (!best || st.mtimeMs > best.m) best = { p, m: st.mtimeMs, sid: s }
      } catch { /* 没有存档 */ }
    }
  }
  return best?.p ?? ''
}

function loadEvents(path) {
  const buf = readFileSync(path)
  const magic = [0x28, 0xb5, 0x2f, 0xfd]
  const starts = []
  for (let i = 0; i + 4 <= buf.length; i += 1) {
    if (buf[i] === magic[0] && buf[i + 1] === magic[1] && buf[i + 2] === magic[2] && buf[i + 3] === magic[3]) starts.push(i)
  }
  let text = ''
  for (let k = 0; k < starts.length; k += 1) {
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length
    try { text += zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8') } catch { /* 坏帧跳过 */ }
  }
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  return events
}

const sfile = findSession(WANT_SID)
if (!sfile) { console.error('找不到会话存档：' + WANT_SID); process.exit(2) }
const all = loadEvents(sfile)
const events = all.slice(Math.max(0, all.length - LAST))
const sidMatch = /session-([0-9a-f-]{8,})/.exec(sfile)
const sid = sidMatch ? sidMatch[0].replace(/^session-/, '') : 'session-replay'
console.log(`回放：${sfile}\n  共 ${all.length} 条事件，取最近 ${events.length} 条；sid=${sid.slice(0, 8)}`)

// ---------- 隔离环境（绝不能写进用户真实 plugin-data） ----------
const tmp = mkdtempSync(join(tmpdir(), 'dhc-replay-'))
process.env.DSH_HC_BOOT_LOG = join(tmp, 'boot.log')
process.env.DSH_HC_ROOT_STORE = join(tmp, 'root-store.json')
process.env.DHC_SUBAGENT_SETTINGS = join(tmp, 'subagent-settings.json')
process.env.DHC_DATA_DIR = join(tmp, 'data')
process.env.DHC_SOUND_PLAYER = 'client'
writeFileSync(process.env.DSH_HC_BOOT_LOG, '')

// ---------- 最小桩 ctx（照 test/apply-assembly.mjs 同款） ----------
function anyStub(label = 'stub') {
  const fn = function () { return anyStub(label) }
  return new Proxy(fn, {
    get(target, key) {
      if (key === 'then') return undefined
      if (key === Symbol.toPrimitive) return () => ''
      if (key === Symbol.toStringTag) return label
      if (key === 'toString') return () => `[${label}]`
      if (key === 'valueOf') return () => 0
      if (typeof key === 'symbol') return undefined
      return anyStub(`${label}.${key}`)
    },
    apply() { return anyStub(label) },
    construct() { return anyStub(label) },
  })
}

function makeCtx() {
  const listeners = new Map()
  const tools = []
  const effects = []
  const sections = []
  const inner = {
    on(name, handler) {
      const list = listeners.get(name) ?? []
      list.push(handler)
      listeners.set(name, list)
      return () => {}
    },
    effect(fn) { effects.push(fn); return () => {} },
    tools: {
      register(def) { tools.push(def); return true },
      guard() { return () => {} },
      names() { return [] },
      getAll() { return [] },
      restrict() { return () => {} },
      presentAs() { return () => {} },
    },
    systemPrompt: { section(sec) { sections.push(sec); return () => {} } },
    get() { return undefined },
    inject() { return () => {} },
    logger() { return { info() {}, warn() {}, error() {}, debug() {} } },
    log() {},
  }
  const root = new Proxy(inner, {
    get(target, key) {
      if (key in target) {
        const v = target[key]
        return typeof v === 'function' ? v.bind(target) : v
      }
      if (key === 'then') return undefined
      return anyStub(`ctx.${String(key)}`)
    },
  })
  return { ctx: root, listeners, tools, effects, sections }
}

const { apply, setModesDir } = await import('../lib/apply.js')
const { foldBody, FOLD_DEFAULT, takeFoldStats, resetNoteSeal } = await import('../lib/proxy-fold.js')
setModesDir(join(tmp, 'modes'))
const { ctx, listeners } = makeCtx()
await apply(ctx, { archiveRoots: [join(tmp, 'arc')] })

const problems = []
const note = (kind, detail) => { problems.push({ kind, detail }); console.log('  ✗ ' + kind + '：' + detail) }
const ok = (msg) => console.log('  ok  ' + msg)

// ---------- ① session/event 回放 ----------
{
  const session = { id: sid, header: { cwd: process.cwd() }, languageTurn: 1 }
  const handlers = listeners.get('session/event') ?? []
  let thrown = 0
  const counts = Object.create(null)
  for (const ev of events) {
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') continue
    counts[ev.type] = (counts[ev.type] || 0) + 1
    for (const h of handlers) {
      try { h(session, ev) } catch (error) {
        thrown += 1
        if (thrown <= 5) note('session/event 监听器抛异常', `${ev.type} seq=${ev.seq}: ${error?.message ?? error}`)
      }
    }
  }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${k}×${n}`).join(' ')
  ok(`session/event 回放 ${events.length} 条（${top}），监听器 ${handlers.length} 个，抛出 ${thrown} 次`)
  if (thrown > 0) note('session/event 有抛出', `${thrown} 次`)
}

// ---------- ② agent/pre-step 回放（真实 payload + 正常/抛错下游） ----------
{
  const preSteps = listeners.get('agent/pre-step') ?? []
  const session = { id: sid, header: { cwd: process.cwd() }, languageTurn: 1 }
  const agent = { id: sid, session, ctx, messages: [] }
  const payload = { agent, messages: [], signal: undefined }
  const run = (terminal) => {
    const step = (i) => (i >= preSteps.length ? terminal() : preSteps[i](payload, () => step(i + 1)))
    return step(0)
  }
  let gotDecision
  try { gotDecision = await run(async () => ({ kind: 'enter', messages: [] })) } catch (error) {
    note('pre-step 正常下游仍抛错', error?.message ?? String(error))
  }
  if (gotDecision !== undefined && gotDecision?.kind === 'enter') ok(`pre-step 正常下游：${preSteps.length} 个监听器串完，决策透传 kind=enter`)
  else if (gotDecision !== undefined) note('pre-step 决策被改', JSON.stringify(gotDecision).slice(0, 120))

  const boom = new Error('Cannot switch to opencode-go/kimi-k3.2-flash: context compaction failed')
  boom.code = 'MODEL_SWITCH_COMPACTION_FAILED'
  let caught
  try { await run(async () => { throw boom }) } catch (error) { caught = error }
  if (caught === boom) ok('pre-step 抛错下游：错误原样传回（不被吞成 undefined）')
  else note('pre-step 抛错下游被吞', `拿到 ${caught === undefined ? 'undefined' : String(caught?.message ?? caught)}`)
}

// ---------- ③ foldBody 回放（真实消息拼 wire 请求） ----------
/** 请求合法性检查：tool 消息必须配得上某个 assistant 的 tool_calls，arguments 必须是合法 JSON。 */
function validateWire(messages) {
  const callIds = new Set()
  const bad = []
  for (const m of messages) {
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) {
        if (c?.id) callIds.add(c.id)
        try { JSON.parse(c?.function?.arguments ?? '{}') } catch { bad.push(`assistant.tool_calls 的 arguments 不是合法 JSON: ${String(c?.function?.arguments).slice(0, 60)}`) }
      }
    }
  }
  for (const m of messages) {
    if (m?.role === 'tool' && m.tool_call_id && !callIds.has(m.tool_call_id)) bad.push(`孤儿 tool 结果: ${m.tool_call_id}`)
  }
  return bad
}
{
  const messages = []
  const pushUser = (content) => {
    if (!Array.isArray(content)) { messages.push({ role: 'user', content: String(content ?? '') }); return }
    const texts = content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
    messages.push({ role: 'user', content: texts })
  }
  for (const ev of events) {
    if (ev.type === 'user/message' && ev.data) pushUser(ev.data.content ?? ev.data.message?.content ?? '')
    else if (ev.type === 'assistant/message' && ev.data?.message) {
      const m = ev.data.message
      const blocks = Array.isArray(m.content) ? m.content : []
      const text = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
      const reasoning = blocks.filter((b) => b?.type === 'reasoning').map((b) => b.text).join('\n')
      const calls = blocks.filter((b) => b?.type === 'tool-call').map((b) => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}) },
      }))
      const wm = { role: 'assistant', content: text }
      if (reasoning) wm.reasoning_content = reasoning
      if (calls.length > 0) wm.tool_calls = calls
      messages.push(wm)
    } else if (ev.type === 'tool/result' && ev.data?.message) {
      const m = ev.data.message
      const texts = Array.isArray(m.content)
        ? m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
        : String(m.content ?? '')
      messages.push({ role: 'tool', tool_call_id: m.toolCallId ?? m.source?.callId, content: texts })
    }
  }
  if (messages.length < 4) {
    note('foldBody 回放', `从这 ${events.length} 条事件里只拼出 ${messages.length} 条消息，样本太少`)
  } else {
    const body = { model: 'deepseek-v4.1-flash', messages: messages.map((m) => ({ ...m })) }
    const badBefore = validateWire(body.messages)
    let r1, r2
    try {
      resetNoteSeal()
      r1 = foldBody(body, 'opencode-go', { ...FOLD_DEFAULT, store: () => join(tmp, 'folded.bin') })
      const after1 = JSON.stringify(body.messages)
      r2 = foldBody(body, 'opencode-go', { ...FOLD_DEFAULT, store: () => join(tmp, 'folded.bin') })
      const after2 = JSON.stringify(body.messages)
      takeFoldStats()
      if (after1 !== after2) note('foldBody 幂等失败', '同一条请求折第二遍还在改消息')
      else ok(`foldBody 回放：${messages.length} 条真实消息 → 折后 ${body.messages.length} 条，幂等`)
      const badAfter = validateWire(body.messages)
      if (badAfter.length > 0) note('foldBody 折后请求不合法', `${badAfter.length} 处：${badAfter.slice(0, 3).join(' | ')}`)
      else ok(`foldBody 折后仍是合法请求（tool_call/tool 配对齐全、arguments 合法 JSON）`)
      if (badBefore.length > 0) console.log(`  （折叠前样本本身有 ${badBefore.length} 处不配对，属回放拼装的近似：${badBefore.slice(0, 2).join(' | ')}）`)
      if (VERBOSE) console.log('   res1=', JSON.stringify(r1).slice(0, 300))
    } catch (error) {
      note('foldBody 回放抛异常', error?.stack?.split('\n').slice(0, 3).join(' | ') ?? String(error))
    }
  }
}

// ---------- 汇总结论 ----------
const boot = existsSync(process.env.DSH_HC_BOOT_LOG) ? readFileSync(process.env.DSH_HC_BOOT_LOG, 'utf8') : ''
const hookErrors = boot.split('\n').filter((l) => /hook-error/.test(l))
if (hookErrors.length > 0) {
  note('boot.log 出现 hook-error', `${hookErrors.length} 行；首行：${hookErrors[0].slice(0, 200)}`)
} else {
  ok('boot.log 里 0 条 hook-error')
}

console.log(`\n结论：${problems.length === 0 ? '通过（未发现问题）' : `发现 ${problems.length} 个问题`}`)
process.exit(problems.length === 0 ? 0 : 1)
