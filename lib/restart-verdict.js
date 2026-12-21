/**
 * 「重启到底成没成」的**自动判定 + 一次性播报**（2026-12-10 用户提出）。
 *
 * 为什么要有它（用户的原话大意）：唤醒时让我自己读 boot.log／restart.log 核对，
 * 一次要四五次工具调用、几千 token，而这件事**完全能算**：
 *   · boot.log 里连续两条 `apply-start` 的 pid 一变，就是宿主换过了；
 *   · restart.log 尾巴有没有 `force-FAILED` / 停在哪一行，决定"卡在哪一环"。
 * 所以改成：新进程启动那一下自己算好、写成一句话，**注入下一轮的系统提示**，
 * 我读到就直接下结论，不必再翻日志。
 *
 * 三个设计取舍：
 *   ① **算在新进程里，不算在旧进程里**：旧进程算的时候重启还没发生，
 *      它只能猜"应该成功了"——那正是 2026-12-09 出过的错（提醒写死「已自动重启」）。
 *   ② 判定结果落文件、由系统提示段**读一次就标记已投递**：只播报一次，
 *      不会每轮重复占 token。投递标记写失败时宁可重复不宁可漏。
 *   ③ 判不出来就说判不出来（`unknown`），绝不编一个"成功"。
 *      判据不够时给的是一句"我看到了什么"，让人能接着查。
 *
 * @module dsh-context-steward/restart-verdict
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** 段名（boot.log 与排障时用这个认）。 */
export const RESTART_VERDICT_SECTION = 'hard-constraints:restart-verdict'

/**
 * 段位：排在规划段（12000）之后，作为**最贴近动手**的一条一次性消息。
 * 它只在新进程起来后的头几轮存在，之后自己消失，所以放最后不占常驻预算。
 */
export const RESTART_VERDICT_ORDER = 12500

/** 最后一条 apply-start 距今超过这个秒数，就认为"不是本次启动"，不去播报。 */
const FRESH_WINDOW_MS = 180 * 1000

/** 数据目录：与 restart-dsh.js 用同一套覆盖变量，便于测试隔离。 */
function dataDir() {
  const base = process.env.DHC_DATA_DIR
    || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh', 'plugin-data', 'hard-constraints')
  return base
}

/** 判定结果的落盘位置。 */
export function verdictFile() {
  return join(dataDir(), 'restart-verdict.json')
}

/**
 * boot.log 的位置：与 apply.js 的 `recordBoot` **同一套规则**。
 * 为什么必须共用：`DSH_HC_BOOT_LOG` 是测试用来把日志引到临时目录的套子，
 * 判定若读死固定路径，测试里就永远读到用户的真日志（会误判成"刚重启过"）。
 */
export function bootLogFile() {
  const override = process.env.DSH_HC_BOOT_LOG
  if (typeof override === 'string' && override.trim() !== '') return override
  return join(homedir(), '.dsh', 'plugin-data', 'hard-constraints', 'boot.log')
}

/** restart.log 的位置（与 restart-dsh.js 的 recordRestart 同一套规则）。 */
export function restartLogFile() {
  return join(dataDir(), 'restart.log')
}

/** 读一个文本文件；读不到返回空串（判定的输入缺失不是故障，是要如实说的事）。 */
function readTextSafe(file) {
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}

/** 取文件修改时间；读不到返回 0。 */
function mtimeOf(file) {
  try {
    return existsSync(file) ? Number(statSync(file).mtimeMs) : 0
  } catch {
    return 0
  }
}

/**
 * 从 boot.log 取**最近的两个不同 pid** 的 `apply-start`（旧的在前）。
 *
 * ⚠️ 为什么不能简单取最后两条：同一进程会连写两条 `apply-start`。
 * 实证（2026-12-10 09:55）：`01:55:50.769 pid=13928` 与 `01:55:51.885 pid=13928`
 * 是同一进程的两次 apply（插件被装载两遍）。只取最后两条 → prev.pid === cur.pid
 * → 一次真重启被误判成 `same-pid`。所以必须**去重相邻同 pid**，再取最后两个不同 pid。
 *
 * @param {string} text - boot.log 全文
 * @returns {{pid: string, at: number, raw: string}[]} 旧的在前，至多两个，pid 必不相同
 */
export function lastApplyStarts(text) {
  const all = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.includes('apply-start')) continue
    const pid = /pid=(\d+)/.exec(line)?.[1] ?? ''
    const iso = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line)?.[1] ?? ''
    const at = iso ? Date.parse(iso) : NaN
    if (!pid) continue
    all.push({ pid, at: Number.isFinite(at) ? at : 0, raw: line.trim() })
  }
  // 从后往前收，跳过和前一条同 pid 的（同一进程重复装载）
  const distinct = []
  for (let i = all.length - 1; i >= 0 && distinct.length < 2; i -= 1) {
    if (distinct.length === 0 || distinct[0].pid !== all[i].pid) distinct.unshift(all[i])
  }
  return distinct
}

/**
 * 取 restart.log 里**最后一次重启会话**的片段（从最后一条 `queued` 起）。
 * 为什么切段：`force-FAILED` 是历史累计的，整文件搜会把几小时前的失败算进来。
 * @param {string} text - restart.log 全文
 * @returns {string[]} 本次会话的行
 */
export function lastRestartSession(text) {
  const lines = String(text ?? '').split('\n').filter((l) => l.trim() !== '')
  let start = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].includes('restart: queued')) { start = i; break }
  }
  return start >= 0 ? lines.slice(start) : []
}

/**
 * 算判定。**纯函数**：只吃文本、只吐结论，方便单测。
 *
 * @param {{ bootText?: string, restartText?: string, now?: number }} input
 * @returns {{ status: 'ok'|'same-pid'|'stalled'|'unknown', headline: string, lines: string[] }}
 */
export function computeRestartVerdict({ bootText = '', restartText = '', restartFresh = false, now = Date.now() } = {}) {
  const starts = lastApplyStarts(bootText)
  const session = lastRestartSession(restartText)
  const fresh = starts.length > 0 && starts[starts.length - 1].at > 0
    && now - starts[starts.length - 1].at < FRESH_WINDOW_MS

  // 没有"刚启动"的痕迹：多半是普通启动，不是我们重启的——那就什么都不说。
  if (!fresh) {
    return { status: 'unknown', headline: '', lines: [] }
  }

  // 没登记过重启（restart.log 很久没动）：这是普通启动或用户手动重启，
  // **不能报"没重启"**——那是拿错判据吓人。什么都不说。
  if (!restartFresh) {
    return { status: 'unknown', headline: '', lines: [] }
  }

  const prev = starts.length >= 2 ? starts[starts.length - 2] : undefined
  const cur = starts[starts.length - 1]
  const switched = Boolean(prev && prev.pid !== cur.pid)

  // restart.log 本次会话里最靠后的关键行，用来回答"卡在哪一环"。
  const keyOrder = [
    'queued', 'task=', 'begin', 'task-deleted', 'found ', 'close-requested',
    'close-timeout', 'force-kill', 'force-FAILED', 'closed cleanly', 'launched pid=',
  ]
  let lastKey = ''
  for (const line of session) {
    for (const k of keyOrder) {
      if (line.includes(k)) lastKey = k
    }
  }
  const failed = session.some((l) => l.includes('force-FAILED'))
  const launched = session.find((l) => l.includes('launched pid=')) ?? ''

  // 判据只认「宿主 pid 换了」。**不能**再要求日志里已有 launched 那一行：
  // 判定是在新进程启动那一刻算的，而 worker 写完 launched 到落盘在同一秒，
  // 2026-12-10 08:46 实测就撞上这个竞态——pid 已换、日志还停在 force-kill，
  // 结果把一次真成功的重启报成「卡在 force-kill」。pid 换了就是新实例起来了。
  if (switched && !failed) {
    const launchedPid = /launched pid=(\d+)/.exec(launched)?.[1] ?? ''
    return {
      status: 'ok',
      headline: `【重启判定 · 自动】真重启成功：宿主 pid ${prev.pid} → ${cur.pid}`
        + `${launchedPid ? `，脚本起的 Electron 主进程 pid=${launchedPid}` : ''}。`,
      lines: [
        '这条是插件算出来的，不必再读 boot.log／restart.log 核对；直接接着做事。',
        '注意 pid 不必相等：Electron 裸 exe 主进程与带 --expose-internals 的宿主本就是两个进程。',
        launched
          ? ''
          : '判读那一刻 restart.log 还没写到 launched（新进程刚起、日志还在落盘），以「pid 已换」为准即可。',
        session.some((l) => l.includes('close-timeout'))
          ? '本次走过 close-timeout（温和关没成功）→ 最后由 taskkill /F 杀主进程完成，属已知行为，不是故障。'
          : '',
      ].filter(Boolean),
    }
  }

  if (!switched && (lastKey === 'launched pid=' || lastKey === '')) {
    return {
      status: 'same-pid',
      headline: '【重启判定 · 自动】没重启：宿主 apply-start 的 pid 与上一次相同'
        + `（都是 ${cur.pid}），说明新实例没有起来或是同一个进程。`,
      lines: [
        lastKey === '' ? 'restart.log 里找不到本次重启会话的行，多半是没登记成功。' : 'restart.log 走到了 launched，但宿主没换——怀疑启动了第二个实例或启动即退出。',
        '按普通 bug 排查，别当成"重启成功但有点怪"。',
      ],
    }
  }

  // 剩下的都是"中途卡住"：把停在哪一环如实报出来。
  const stageHint = {
    queued: '只登记了、还没动手（等 agent 空闲或没等到 delaySeconds）',
    'task=': '已交计划任务，但 worker 没开跑',
    begin: 'worker 开跑了，但还没删任务',
    'task-deleted': '停在 task-deleted：schtasks /delete 会连正在运行的实例一起终止（2026-12-10 08:32 实测），'
      + '说明这一版还把 /delete 放在脚本开头；新版已挪到 launched 之后',
    'found ': '找到进程了，但还没发关闭请求',
    'close-requested': '发了关闭请求，但窗口没销毁（DSH 带托盘关窗只隐藏）',
    'close-timeout': '温和关超时、正转入强杀（DSH 带托盘，关窗只隐藏不销毁，温和关对它无效）',
    'force-kill': '强杀发出了，但进程没退干净',
    'force-FAILED': '强杀也没杀掉主进程',
    'closed cleanly': '旧实例退干净了，但新实例没起来',
    'launched pid=': '启动了新实例，但宿主没换',
  }[lastKey] ?? '看不到任何关键行'

  return {
    status: 'stalled',
    headline: `【重启判定 · 自动】重启没走完，卡在「${lastKey || '无关键行'}」这一步。`,
    lines: [
      `含义：${stageHint}。`,
      switched ? '宿主 pid 已变，可能起了一半。' : '宿主 pid 未变，旧实例还在跑。',
      '需要人工介入时再动手，别反复登记（会把多次重启叠在一起）。',
    ],
  }
}

/**
 * 新进程启动时调用：读两份日志、算判定、写盘。
 *
 * 两道"不要乱说话"的闸：
 *   ① 本次启动**已经判过**（已有新鲜的 verdict）就不再重算 —— 同一个进程内插件可能被重复装载，
 *      第二次会把 pid 相同误读成"没重启"。
 *   ② `restart.log` 最近没有活动 ⇒ 这次不是自动重启，直接 unknown、不写不播。
 *
 * @returns {{status: string, headline: string, lines: string[]}} 判定结果（可能是 unknown）
 */
export function judgeAndStoreRestart({ now = Date.now() } = {}) {
  // ① 已判过就沿用，不重算 —— **但只限同一个进程**。
  // 2026-12-14 实测事故：旧进程 06:49:14 算出 same-pid（都是 34796），
  // 06:50:50 新进程（pid=26592）启动时落在 180 秒沿用窗口内，于是**复读了那条错结论**，
  // 把一次真成功的重启（restart.log: launched pid=16084、boot-verified 3719ms）报成「没重启」。
  // 判定的前提是「apply-start 已落盘」，而新进程自己的 apply-start 与判定在同一毫秒发生，
  // 复读旧文件等于用别人的结论替自己下判断。所以沿用必须绑定 byPid。
  try {
    const file = verdictFile()
    if (existsSync(file)) {
      const prev = JSON.parse(readFileSync(file, 'utf8'))
      const sameProcess = Number(prev?.byPid) === process.pid
      if (prev && Number(prev.at) > 0 && now - Number(prev.at) < FRESH_WINDOW_MS && sameProcess) {
        return prev
      }
    }
  } catch { /* 读坏了就当没判过 */ }

  const verdict = computeRestartVerdict({
    bootText: readTextSafe(bootLogFile()),
    restartText: readTextSafe(restartLogFile()),
    // ② restart.log 十分钟内动过，才算"这次是自动重启"
    restartFresh: now - mtimeOf(restartLogFile()) < 10 * 60 * 1000,
    now,
  })
  if (verdict.headline) writeRestartVerdict(verdict)
  return verdict
}

/** 把判定写盘（供下一轮的系统提示段取用）。自身失败静默——判定不能成为新故障源。 */
export function writeRestartVerdict(verdict) {
  try {
    if (!verdict || !verdict.headline) return false
    mkdirSync(dataDir(), { recursive: true })
    writeFileSync(verdictFile(), JSON.stringify({ ...verdict, at: Date.now(), byPid: process.pid, delivered: false }), 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 取一次判定正文：**读一次就标记已投递**，之后返回空（只播报一次，不每轮占 token）。
 * 标记写失败时宁可重复播报，也不吞掉这条消息。
 * @returns {string} 系统提示里的那段文字（没东西时为空串）
 */
export function takeRestartVerdict({ now = Date.now() } = {}) {
  try {
    const file = verdictFile()
    if (!existsSync(file)) return ''
    const obj = JSON.parse(readFileSync(file, 'utf8'))
    if (!obj || obj.delivered === true) return ''
    // 太旧的判定不再播报：隔了一小时才说"重启成功了"没有意义，还占预算。
    if (Number(obj.at) > 0 && now - Number(obj.at) > 30 * 60 * 1000) return ''
    try {
      writeFileSync(file, JSON.stringify({ ...obj, delivered: true, deliveredAt: now }), 'utf8')
    } catch { /* 标记失败 → 下一轮还会再播一次，可接受 */ }
    const lines = [String(obj.headline ?? '')]
    for (const l of Array.isArray(obj.lines) ? obj.lines : []) {
      if (l) lines.push(String(l))
    }
    return lines.filter(Boolean).join('\n')
  } catch {
    return ''
  }
}

/**
 * 起新实例失败留下的标记（2026-12-12 用户要求"极端情况没有破绽"）。
 *
 * 场景：worker 起了两次都没等到新进程写 `apply-start`，于是它写这张单子并 exit 1。
 * 那时候**没有任何活着的进程**能播报这件事——所以标记落盘，等下一次真正启动时
 * 由这里读出来、说一句，然后删掉。这是"重启失败"唯一不会静默的路径。
 */
export function launchFailureFile() {
  return join(dataDir(), 'restart-failed.json')
}

/**
 * 剥掉 UTF-8 BOM。
 *
 * 为什么要有：worker 脚本早年用 `Set-Content -Encoding UTF8` 写这个 json，
 * 而 Windows PowerShell 5.1 的 `-Encoding UTF8` **会写 BOM**。
 * Node 侧 `JSON.parse('\uFEFF{...}')` 直接抛 → 掉进 catch →
 * 把**有内容**的告警说成"内容读不出"。2026-12-13 已把写侧改成无 BOM 的
 * `[System.IO.File]::WriteAllText`，读侧仍剥一遍兜底（历史文件、别处写法都可能带 BOM）。
 */
function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '')
}

/** 取一次"上次重启起不来"的告警：读一次就删（只播一次）。 */
export function takeLaunchFailure({ now = Date.now() } = {}) {
  try {
    const file = launchFailureFile()
    if (!existsSync(file)) return ''
    const raw = readFileSync(file, 'utf8')
    // ⚠️ 必须**删掉**而不是清空：清空后文件还在，下一次 `existsSync` 为 true、
    // JSON.parse('') 抛错，于是"内容读不出"那条会每轮重复播报（2026-12-12 测试抓到）。
    try { rmSync(file, { force: true }) } catch { /* 删不掉就下次再说 */ }
    try {
      const obj = JSON.parse(stripBom(raw) || '{}')
      // ⚠️ `at` 在磁盘上通常是 **ISO 字符串**（worker 与 writeRestartVerdict 两种都写过）。
      // 曾经写成 `Number(obj.at)` → NaN → 过期判断恒假 → 一天前的旧标记还在播（2026-12-12 测试抓到）。
      const atMs = typeof obj.at === 'number' ? obj.at : Date.parse(String(obj.at ?? ''))
      // 隔太久（比如一天前）就别再说了，用户早发现了。
      if (Number.isFinite(atMs) && atMs > 0 && now - atMs > 6 * 60 * 60 * 1000) return ''
      return `【重启判定 · 上次复苏失败】上一次自动重启**没能把新实例拉起来**（${String(obj.reason ?? '原因未记录')}）。`
        + '这条是失败标记，说明那次重启没走完——现在这个进程是你自己（或别的途径）起来的。'
        + '先确认工作有没有丢，再决定要不要重新登记重启。'
    } catch {
      return '【重启判定 · 上次复苏失败】上一次自动重启留下了失败标记（内容读不出），说明那次没走完。'
    }
  } catch {
    return ''
  }
}

/**
 * 注册"重启判定"提示段。
 * @param {any} ctx - 已 scoped 到 systemPrompt 的上下文
 * @param {{ log?: (level: string, msg: string) => void }} [opts]
 * @returns {boolean} 注册了没有
 */
export function registerRestartVerdict(ctx, { log } = {}) {
  if (typeof ctx?.systemPrompt?.section !== 'function') return false
  ctx.systemPrompt.section({
    name: RESTART_VERDICT_SECTION,
    order: RESTART_VERDICT_ORDER,
    text: () => {
      try {
        // 先报"上次没起来"（那是更严重的事），再报本次判定。
        const parts = []
        const failed = takeLaunchFailure()
        if (failed) parts.push(failed)
        const verdict = takeRestartVerdict()
        if (verdict) parts.push(verdict)
        return parts.join('\n\n')
      } catch {
        return ''
      }
    },
  })
  log?.('info', '[restart-verdict] registered order=' + RESTART_VERDICT_ORDER)
  return true
}
