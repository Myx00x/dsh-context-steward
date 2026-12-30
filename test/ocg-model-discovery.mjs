/**
 * OCG 官方实时模型目录回归（2026-12-27）。
 *
 * DSH 的 llm-pi-ai discovery 对内置 provider `opencode-go` 直接回随包内置目录，
 * 不发网络请求；本项目用官方 `/inference/go/v1/models` 接管“获取可用模型”，
 * 只取 type=chat，失败回退内置目录。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  LIVE_OCG_MODELS_URL, fetchLiveOcgModels, installOcgModelDiscovery,
  mapLiveOcgModels, registerOcgModelDiscovery, wrapOcgDiscoveryMap,
} from '../lib/ocg-model-discovery.js'

const here = dirname(fileURLToPath(import.meta.url))
let pass = 0
let fail = 0

async function check(name, fn) {
  try {
    await fn()
    console.log('  ✓ ' + name)
    pass += 1
  } catch (error) {
    console.log('  ✗ ' + name + '\n    ' + (error?.message ?? error))
    fail += 1
  }
}

const payload = {
  data: [
    {
      id: 'deepseek-v4.1-flash-fast', type: 'chat', name: 'DeepSeek V4.1 Flash Fast',
      modalities: { input: ['text', 'image', 'audio'] },
      limit: { context: 128000, output: 8192 },
    },
    {
      id: 'glm-5.3-fast', type: 'chat', name: 'GLM-5.3 Fast',
      modalities: { input: ['text'] }, limit: { context: 1000000, output: 131072 },
    },
    { id: 'jev-1.16', type: 'decision', name: 'Jev 1.16', limit: { context: 100000 } },
    { id: 'text-embedding-3-small', type: 'embedding', name: 'Embedding' },
    { id: 'glm-5.3-fast', type: 'chat', name: 'duplicate' },
    { id: '', type: 'chat', name: 'empty id' },
    null,
  ],
}

const okFetch = (captured) => async (url, init) => {
  captured.push({ url, init })
  return { ok: true, status: 200, async json() { return payload } }
}

await check('mapLiveOcgModels：只取 type=chat，映射 DSH 候选字段，去重并过滤 embedding/decision', () => {
  const models = mapLiveOcgModels(payload)
  assert.deepEqual(models.map((m) => m.id), ['deepseek-v4.1-flash-fast', 'glm-5.3-fast'])
  assert.deepEqual(models[0].inputModalities, ['text', 'image'])
  assert.equal(models[0].contextWindow, 128000)
  assert.equal(models[0].maxTokens, 8192)
  assert.equal(models[1].name, 'GLM-5.3 Fast')
  assert.equal(models[1].contextWindow, 1000000)
  assert.deepEqual(mapLiveOcgModels({ data: [] }), [])
  assert.deepEqual(mapLiveOcgModels(null), [])
})

await check('mapLiveOcgModels：输出上限贴近上下文窗口的条目要收窄（2026-12-30 切 kimi-k3.2-flash 事故）', () => {
  // 真机事故：官方目录 limit.output == limit.context（kimi-k3.2-flash 1048576/1048576）。
  // 原样写进 profile 后 compaction-basic 算出 messageBudget=0，切模型直接整轮失败。
  const models = mapLiveOcgModels({
    data: [
      { id: 'kimi-k3.2-flash', type: 'chat', limit: { context: 1048576, output: 1048576 } },
      { id: 'grok-4.7', type: 'chat', limit: { context: 500000, output: 500000 } },
      { id: 'subq-savant-1.5', type: 'chat', limit: { context: 4194304, output: 4194304 } },
      { id: 'deepseek-v4.1-flash', type: 'chat', limit: { context: 1000000, output: 384000 } },
      { id: 'gpt-5.6-luna', type: 'chat', limit: { context: 1050000, output: 128000 } },
    ],
  })
  const byId = Object.fromEntries(models.map((m) => [m.id, m]))
  assert.equal(byId['kimi-k3.2-flash'].maxTokens, 131072)
  assert.equal(byId['grok-4.7'].maxTokens, 125000)
  assert.equal(byId['subq-savant-1.5'].maxTokens, 131072)
  assert.equal(byId['deepseek-v4.1-flash'].maxTokens, 384000)
  assert.equal(byId['gpt-5.6-luna'].maxTokens, 128000)
  // 收窄后必须留得下 DSH compaction-basic 的预算：contextWindow - maxTokens > headroom(65536)
  for (const m of models) assert.ok(m.contextWindow - m.maxTokens > 65536, `${m.id} 没留出压缩预算`)
  for (const m of models) assert.equal(typeof m.contextWindow, 'number')
})

await check('fetchLiveOcgModels：读官方 /inference/go/v1/models（匿名 GET、accept JSON）', async () => {
  const captured = []
  const models = await fetchLiveOcgModels({ fetchImpl: okFetch(captured) })
  assert.equal(captured.length, 1)
  assert.equal(captured[0].url, LIVE_OCG_MODELS_URL)
  assert.equal(captured[0].url, 'https://opencode.ai/inference/go/v1/models')
  assert.equal(captured[0].init.method, 'GET')
  assert.equal(captured[0].init.headers.accept, 'application/json')
  assert.equal(models.length, 2)
})

await check('fetchLiveOcgModels：HTTP 错误 / 非 JSON / 空目录都要抛错（交给回退）', async () => {
  await assert.rejects(
    () => fetchLiveOcgModels({ fetchImpl: async () => ({ ok: false, status: 503 }) }),
    /HTTP 503/,
  )
  await assert.rejects(
    () => fetchLiveOcgModels({ fetchImpl: async () => ({ ok: true, status: 200, async json() { throw new SyntaxError('bad') } }) }),
    /不是有效 JSON/,
  )
  await assert.rejects(
    () => fetchLiveOcgModels({ fetchImpl: async () => ({ ok: true, status: 200, async json() { return { data: [{ id: 'x', type: 'embedding' }] } } }) }),
    /没有 chat 模型/,
  )
  await assert.rejects(
    () => fetchLiveOcgModels({ fetchImpl: async () => { throw new Error('offline') } }),
    /拉取 OCG 官方目录失败/,
  )
})

await check('wrapOcgDiscoveryMap：opencode-go 走实时目录，其它 provider 原样交给内置回调', async () => {
  const calls = []
  const original = async (request, signal) => { calls.push({ request, signal }); return [{ id: 'builtin' }] }
  const discoveries = new Map([['llm-pi-ai', original]])
  const wrappedNames = wrapOcgDiscoveryMap(discoveries, { fetchImpl: okFetch([]) })
  assert.deepEqual(wrappedNames, ['llm-pi-ai'])
  const live = await discoveries.get('llm-pi-ai')({ provider: 'opencode-go', baseURL: 'http://127.0.0.1:18788/opencode-go' })
  assert.deepEqual(live.map((m) => m.id), ['deepseek-v4.1-flash-fast', 'glm-5.3-fast'])
  assert.equal(calls.length, 0)
  const other = await discoveries.get('llm-pi-ai')({ provider: 'deepseek-account' })
  assert.deepEqual(other, [{ id: 'builtin' }])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].request.provider, 'deepseek-account')
})

await check('wrapOcgDiscoveryMap：官方目录失败时原样回退内置回调并通知 onFallback', async () => {
  const calls = []
  const original = async (request, signal) => { calls.push([request, signal]); return [{ id: 'builtin' }] }
  const discoveries = new Map([['llm-pi-ai', original]])
  const fallbacks = []
  wrapOcgDiscoveryMap(discoveries, {
    fetchImpl: async () => { throw new Error('offline') },
    onFallback: (ns, error) => fallbacks.push([ns, error.message]),
  })
  const signal = new AbortController().signal
  const result = await discoveries.get('llm-pi-ai')({ provider: 'opencode-go' }, signal)
  assert.deepEqual(result, [{ id: 'builtin' }])
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1], signal)
  assert.equal(fallbacks.length, 1)
  assert.equal(fallbacks[0][0], 'llm-pi-ai')
  assert.match(fallbacks[0][1], /offline/)
})

await check('wrapOcgDiscoveryMap：重复包装是幂等的（已接管的不再套一层）', async () => {
  const discoveries = new Map([['llm-pi-ai', async () => [{ id: 'builtin' }]]])
  assert.deepEqual(wrapOcgDiscoveryMap(discoveries), ['llm-pi-ai'])
  const once = discoveries.get('llm-pi-ai')
  assert.equal(once.__dhcOcgLiveDiscovery, true)
  assert.deepEqual(wrapOcgDiscoveryMap(discoveries, { fetchImpl: okFetch([]) }), [])
  assert.equal(discoveries.get('llm-pi-ai'), once)
  assert.deepEqual(wrapOcgDiscoveryMap(null), [])
})

await check('installOcgModelDiscovery：pi-ai 晚注册 discovery 也能补包，stop 后不再轮询', async () => {
  const discoveries = new Map()
  const llm = { discoveries }
  const wrapped = []
  const handle = installOcgModelDiscovery(llm, {
    pollMs: 5,
    fetchImpl: okFetch([]),
    onWrapped: (ns) => wrapped.push(ns),
  })
  assert.equal(handle.ok, true)
  assert.deepEqual(wrapped, [])
  discoveries.set('llm-pi-ai', async () => [{ id: 'builtin' }])
  const deadline = Date.now() + 1000
  while (wrapped.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(wrapped, ['llm-pi-ai'])
  assert.equal(discoveries.get('llm-pi-ai').__dhcOcgLiveDiscovery, true)
  const live = await discoveries.get('llm-pi-ai')({ provider: 'opencode-go' })
  assert.deepEqual(live.map((m) => m.id), ['deepseek-v4.1-flash-fast', 'glm-5.3-fast'])
  handle.stop()
  const skipped = []
  const bad = installOcgModelDiscovery({}, { onSkip: (reason) => skipped.push(reason) })
  assert.equal(bad.ok, false)
  assert.deepEqual(skipped, ['no-discoveries-map'])
})

await check('registerOcgModelDiscovery：ctx.inject(llm) 接线并写 boot 日志；apply.js 已调用', async () => {
  const logs = []
  const discoveries = new Map([['llm-pi-ai', async () => [{ id: 'builtin' }]]])
  let injected = null
  const ctx = {
    inject(services, fn) {
      injected = services
      fn({ llm: { discoveries } })
    },
  }
  registerOcgModelDiscovery(ctx, (step, detail) => logs.push([step, detail]), { pollMs: 5, fetchImpl: okFetch([]) })
  assert.deepEqual(injected, ['llm'])
  assert.equal(discoveries.get('llm-pi-ai').__dhcOcgLiveDiscovery, true)
  assert.ok(logs.some(([step, detail]) => step === 'ocg-discovery' && /armed/.test(detail)))
  const applySource = readFileSync(join(here, '..', 'lib', 'apply.js'), 'utf8')
  assert.ok(applySource.includes("from './ocg-model-discovery.js'"))
  assert.ok(applySource.includes('registerOcgModelDiscovery(ctx, recordBoot)'))
})

console.log(`\n结果：通过 ${pass} 条，失败 ${fail} 条`)
process.exit(fail === 0 ? 0 : 1)
