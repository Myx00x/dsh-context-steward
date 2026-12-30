/**
 * OpenCode Go 模型目录：官方实时目录 + 接管 DSH“获取可用模型”。
 *
 * 背景（2026-12-27 实测，DSH 0.3.0-rc.4）：
 *   DSH 设置页的“获取可用模型”走 `llm-pi-ai` 的 `discoverModels`；它看到 provider 名是
 *   内置目录里有的 `opencode-go`，就直接返回随包内置的 `@earendil-works/pi-ai` 目录，
 *   **不发任何网络请求**（built-in 生成于 2026-12-09，34 个 chat 模型，缺了后来上线的
 *   deepseek-v4.1-flash-fast、glm-5.3-fast、kimi-k3.2-flash、subq-savant-1.5 等）。
 *   于是哪怕 profile 的 baseURL 指向本地代理，按钮拿到的仍是老一批。
 *
 * 更稳定的来源是 OCG 官方订阅实时目录（与官方 OCG 客户端同一接口）：
 *   GET https://opencode.ai/inference/go/v1/models
 * 匿名可读，2026-12-27 实测 42 个模型（34 chat + 5 decision + 3 embedding），
 * 与 https://opencode.ai/zen/go/v1/models 返回内容一致；models.dev 的 opencode-go
 * 段有 56 个且混着已下线/免费旧条目，不适合当“可用模型”清单。
 *
 * 我们只包装 `llm.discoveries` 里已有的发现回调：provider 为 opencode-go 时拉官方
 * 实时目录并只取 type=chat；网络失败原样回退到 DSH 内置回调（宁旧勿坏）。
 * 不注册第二条 discovery（llm 会报 DUPLICATE_DISCOVERY），不改配置/密钥。
 */

export const LIVE_OCG_MODELS_URL = 'https://opencode.ai/inference/go/v1/models'

function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function positiveInt(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.floor(n)
}

/**
 * 2026-12-30：官方目录里有 7 个模型把「输出上限」写成等于整个上下文窗口
 * （kimi-k3 / kimi-k3.1-pro / kimi-k3.1-pro-fast / kimi-k3.2-flash = 1048576/1048576、
 *  grok-4.7 = 500000/500000、subq-savant-1.4/1.5 = 4194304/4194304）。
 * 原样写进 DSH 后，compaction-basic 的预算 `messageBudget = contextWindow - maxTokens`
 * 正好是 0 ⇒ 切到该模型的 pre-step 抛
 *   `compaction-basic: opencode-go/kimi-k3.2-flash reserves 1048576 completion tokens
 *    of its 1048576-token context window, leaving no message budget`
 * （2026-12-30 真机事故：换 kimi-k3.2-flash 后整轮 MODEL_SWITCH_COMPACTION_FAILED）。
 * 「输出=上下文」对聊天没有意义（不可能真让它一次吐 1M token）；照 DSH 内置目录
 * 同族写法（kimi-k3: 1048576/131072）收窄到 min(131072, 上下文/4)。
 */
export const OCG_SAFE_MAX_TOKENS = 131072
/**
 * 给 DSH compaction-basic 留的最小「上下文 − maxTokens」差。
 * 它的默认 policy：headroom 65536、retainRatio 0.16 ⇒ 要 `messageBudget − 65536 > 0`
 * 且 `0.16×messageBudget < messageBudget − 65536` ⇒ messageBudget 至少 ~78k，这里取 80000。
 */
export const OCG_MIN_MESSAGE_BUDGET = 80000

export function safeOcgMaxTokens(contextWindow, maxTokens) {
  if (contextWindow === undefined || maxTokens === undefined) return maxTokens
  if (contextWindow - maxTokens >= OCG_MIN_MESSAGE_BUDGET) return maxTokens
  return Math.max(1, Math.min(OCG_SAFE_MAX_TOKENS, Math.floor(contextWindow / 4)))
}

/**
 * 把官方 `/inference/go/v1/models` 响应转成 DSH `LlmDiscoveredModel[]`。
 * 只保留 chat：decision/embedding 不能当聊天模型选进 provider 配置；
 * 字段口径与 pi-ai 内置目录一致（id/name/contextWindow/maxTokens/inputModalities）。
 */
export function mapLiveOcgModels(payload) {
  const data = Array.isArray(payload?.data) ? payload.data : []
  const out = []
  const seen = new Set()
  for (const item of data) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.id !== 'string' || item.id === '') continue
    if (item.type !== undefined && item.type !== 'chat') continue
    if (seen.has(item.id)) continue
    seen.add(item.id)
    const model = { id: item.id }
    if (typeof item.name === 'string' && item.name.trim() !== '') model.name = item.name.trim()
    const contextWindow = positiveInt(item.limit?.context)
    if (contextWindow !== undefined) model.contextWindow = contextWindow
    const maxTokens = positiveInt(item.limit?.output)
    if (maxTokens !== undefined) model.maxTokens = safeOcgMaxTokens(contextWindow, maxTokens)
    if (Array.isArray(item.modalities?.input)) {
      const input = []
      for (const modality of item.modalities.input) {
        if ((modality === 'text' || modality === 'image') && !input.includes(modality)) input.push(modality)
      }
      if (input.length > 0) model.inputModalities = input
    }
    out.push(model)
  }
  return out
}

function withTimeoutSignal(signal, timeoutMs) {
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return signal
  const timeout = AbortSignal.timeout(timeoutMs)
  if (signal !== undefined && typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  return signal === undefined ? timeout : signal
}

/**
 * 拉官方实时目录。响应不是 JSON、非 2xx、或一个 chat 模型都没有时抛错（调用方回退）。
 */
export async function fetchLiveOcgModels(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('fetch 不可用')
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 10000
  const signal = withTimeoutSignal(options.signal, timeoutMs)
  let response
  try {
    response = await fetchImpl(options.url ?? LIVE_OCG_MODELS_URL, {
      method: 'GET',
      headers: { accept: 'application/json' },
      ...signal === undefined ? {} : { signal },
    })
  } catch (error) {
    throw new Error(`拉取 OCG 官方目录失败: ${errorText(error)}`)
  }
  if (!response || !response.ok) {
    throw new Error(`OCG 官方目录返回 HTTP ${response?.status ?? '?'}`)
  }
  let payload
  try {
    payload = await response.json()
  } catch (error) {
    throw new Error(`OCG 官方目录不是有效 JSON: ${errorText(error)}`)
  }
  const models = mapLiveOcgModels(payload)
  if (models.length === 0) throw new Error('OCG 官方目录没有 chat 模型')
  return models
}

/**
 * 包装 discoveries Map 里已有的发现回调（每个 ns 只包一次）。
 * 返回本次新包住的 ns 列表。
 */
export function wrapOcgDiscoveryMap(discoveries, options = {}) {
  const wrapped = []
  if (!(discoveries instanceof Map)) return wrapped
  for (const [ns, original] of discoveries.entries()) {
    if (typeof original !== 'function') continue
    if (original.__dhcOcgLiveDiscovery === true) continue
    const wrapper = async function dhcOcgLiveDiscovery(request, signal) {
      const provider = typeof request?.provider === 'string'
        ? request.provider.trim().toLowerCase()
        : ''
      if (provider !== 'opencode-go') {
        return original.call(this, request, signal)
      }
      try {
        const live = await fetchLiveOcgModels({
          fetchImpl: options.fetchImpl,
          signal,
          timeoutMs: options.timeoutMs,
          url: options.url,
        })
        options.onLive?.(ns, live)
        return live
      } catch (error) {
        options.onFallback?.(ns, error)
        return original.call(this, request, signal)
      }
    }
    wrapper.__dhcOcgLiveDiscovery = true
    discoveries.set(ns, wrapper)
    wrapped.push(ns)
  }
  return wrapped
}

const INSTALLED = new WeakMap()

/**
 * 安装目录包装器。pi-ai 的 discovery 注册可能晚于本插件 apply，所以用轻量定时器
 * （默认 1000ms，unref）等待 `llm.discoveries` 出现 `llm-pi-ai` 再包；同一 Map 只装一次。
 * 返回 `{ ok, stop }`，不抛异常。
 */
export function installOcgModelDiscovery(llm, options = {}) {
  const discoveries = llm?.discoveries
  if (!(discoveries instanceof Map)) {
    options.onSkip?.('no-discoveries-map')
    return { ok: false, stop() {} }
  }
  let state = INSTALLED.get(discoveries)
  let created = false
  if (state === undefined) {
    state = { timer: null, stopped: false, options, hooked: new Set() }
    INSTALLED.set(discoveries, state)
    created = true
  } else {
    state.options = options
  }
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : 1000
  const check = () => {
    if (state.stopped) return
    let wrapped
    try {
      wrapped = wrapOcgDiscoveryMap(discoveries, {
        fetchImpl: state.options.fetchImpl,
        signal: undefined,
        timeoutMs: state.options.timeoutMs,
        url: state.options.url,
        onLive: (ns, models) => state.options.onLive?.(ns, models),
        onFallback: (ns, error) => state.options.onFallback?.(ns, error),
      })
    } catch (error) {
      state.options.onError?.(error)
      return
    }
    for (const ns of wrapped) {
      state.options.onWrapped?.(ns)
    }
  }
  check()
  if (state.timer === null && !state.stopped) {
    state.timer = setInterval(check, pollMs)
    if (typeof state.timer.unref === 'function') state.timer.unref()
  }
  return {
    ok: true,
    created,
    stop() {
      state.stopped = true
      if (state.timer !== null) {
        clearInterval(state.timer)
        state.timer = null
      }
      INSTALLED.delete(discoveries)
    },
  }
}

/** 在插件 apply 里接入：等 llm 服务后安装；日志用 recordBoot（不拖垮启动）。 */
export function registerOcgModelDiscovery(ctx, recordBoot, options = {}) {
  const log = (message) => {
    try { recordBoot?.('ocg-discovery', message) } catch { /* 日志失败不影响功能 */ }
  }
  if (!ctx || typeof ctx.inject !== 'function') {
    log('skipped：ctx.inject 不可用')
    return
  }
  try {
    ctx.inject(['llm'], (scoped) => {
      try {
        const llm = scoped?.llm
        const result = installOcgModelDiscovery(llm, {
          ...options,
          onSkip: (reason) => log(`skipped：${reason}`),
          onWrapped: (ns) => {
            log(`armed：已接管 ${ns} 的 opencode-go 获取可用模型（官方实时目录）`)
            // 自检：用宿主真实的 discoverModels 入口走一遍（等价于设置页点一次“获取可用模型”，
            // 但只读、不保存任何配置），让 boot.log 能证明接管真生效，而不是只挂了回调。
            try {
              const pending = scoped?.llm?.discoverModels?.(ns, { provider: 'opencode-go' })
              Promise.resolve(pending).then((models) => {
                const list = Array.isArray(models) ? models : []
                const fast = list.filter((m) => typeof m?.id === 'string' && m.id.includes('-fast')).length
                log(`selftest ${ns} models=${list.length} fast=${fast}`)
              }).catch((error) => log(`selftest FAILED：${errorText(error)}`))
            } catch (error) {
              log(`selftest FAILED：${errorText(error)}`)
            }
          },
          onLive: (ns, models) => {
            try { recordBoot?.('ocg-discovery', `live ns=${ns} chatModels=${models.length}`) } catch { /* 略 */ }
          },
          onFallback: (ns, error) => log(`fallback：${ns} 官方目录失败，回退内置目录（${errorText(error)}）`),
          onError: (error) => log(`FAILED：${errorText(error)}`),
        })
        if (result.ok && result.created) log('installed：等待 llm-pi-ai 注册 discovery')
      } catch (error) {
        log(`FAILED：${errorText(error)}`)
      }
    })
  } catch (error) {
    log(`FAILED：${errorText(error)}`)
  }
}
