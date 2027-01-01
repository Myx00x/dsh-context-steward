/**
 * 自动重启 DSH 的“外置脚本”那一层（2026-12-09 第七轮，按用户意见重做）。
 *
 * 设计要点（为什么这么做）：
 *   ① **不 kill**。以前用 Stop-Process -Force，实测日志停在 `killing 7 proc(s)` 之后，
 *      worker 自己也被连带终止（launcher/worker 与 DSH 同一个 Job Object），
 *      DSH 关了却没起来，而且强杀对 DSH 的数据不友好。现在改成“正常关窗口”：
 *      CloseMainWindow() → 轮询等它自己退 → 超时就如实报 timeout，不再强杀。
 *   ② **外置脚本交给计划任务（schtasks）创建**，不是 WMI、也不是 child_process。
 *      2026-12-10 实测三种方式：
 *        child_process.spawn      → 能执行，但与 DSH 同 Job Object，DSH 退出时被连带杀掉
 *        WMI Win32_Process.Create → 返回 rc=0 且给出 pid，但进程**根本没执行**（假成功，
 *                                   上一版就是栽在这：日志只有 wmi-spawn rc=0，没有 begin）
 *        schtasks 计划任务         → 真执行（实测写出文件），且由 Task Scheduler 服务托管，
 *                                   不在 DSH 的 Job Object 里
 *      任务名唯一，worker 开跑第一件事就把这个任务删掉，避免 /st 到点重复执行。
 *   ③ 脚本落盘时**必须带 UTF-8 BOM**：路径里有 `D:\桌面\…`、`C:/安装/dsh/…`，
 *      Windows PowerShell 5.1 读无 BOM 的 UTF-8 会按 GBK 解释 → 中文变乱码
 *      → 杀进程成功、启动新实例失败（最坏的组合）。已用对照实验确认。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'

const DSH_PROCESS_NAME = 'DeepSeek Harness'
const DSH_EXE_CANDIDATES = [
  'C:/安装/dsh/DeepSeek Harness.exe',
  'C:/Program Files/DeepSeek Harness/DeepSeek Harness.exe',
]

export function dataDir() {
  const base = process.env.DHC_DATA_DIR
    || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh', 'plugin-data', 'hard-constraints')
  return base
}

export function pendingFile() {
  return join(dataDir(), 'restart-pending.json')
}

/**
 * 「唤醒请求单」——事件驱动唤醒的载体（2026-12-12 用户定）。
 *
 * 为什么不再靠固定闹钟：
 *   原来 tick 动手时排一条 `after_seconds=45`，那 45 秒是「20s 关闭超时 + 约 25s 启动」的预算。
 *   机械盘冷启动、杀软全盘扫描、开机一堆东西抢 CPU 时，45 秒根本不够：
 *   唤醒到点时宿主还没就绪，轻则晚到（DSH 声称会补投，未实测），重则**静默消失**。
 *
 * 现在的顺序：
 *   ① 登记重启时先把「唤醒请求单」写到磁盘（谁重启、为什么、什么时候）；
 *   ② worker 关旧起新；
 *   ③ **新进程启动那一刻**自己读到这张单子 → 立刻排一条 5 秒后的唤醒 → 标记已消费。
 *   唤醒只在"新进程真的跑起来了"之后才排，物理上不可能到得太早。
 *   原来那条固定闹钟仍保留，但拉长到 120 秒当兜底（事件那条没生效时还能收尾）。
 */
export function wakeRequestFile() {
  return join(dataDir(), 'wake-request.json')
}

/** 读唤醒请求单；不存在/坏了都返回 null（读不到不该让启动失败）。 */
export function readWakeRequest() {
  try {
    const raw = readFileSync(wakeRequestFile(), 'utf8')
    const obj = JSON.parse(raw)
    return obj && typeof obj === 'object' ? obj : null
  } catch { return null }
}

/** 写唤醒请求单（覆盖式：同一时刻只留最后一次重启的意图）。 */
export function writeWakeRequest({ sid, reason, at, waitMs, fallbackTaskId } = {}) {
  try {
    // ⚠️ 必须先建目录：数据目录在全新安装/清理过之后并不存在，
    // 直接 writeFileSync 会 ENOENT → 返回 false → 事件驱动那条通道**静默断掉**
    // （2026-12-12 测试抓到：只有兜底闹钟在工作，而这条恰恰是主通道）。
    mkdirSync(dataDir(), { recursive: true })
    writeFileSync(wakeRequestFile(), JSON.stringify({
      version: 1,
      sid: String(sid ?? ''),
      reason: String(reason ?? ''),
      at: Number(at ?? Date.now()),
      waitMs: Number(waitMs ?? 0),
      // 兜底那条闹钟的 task id。新进程排上 5 秒事件唤醒后，用这个 id 把兜底删掉，
      // 免得每次重启都收到两条"已到点"（2026-12-12 实测：03:02 与 19:04 各来一条）。
      fallbackTaskId: String(fallbackTaskId ?? ''),
      consumed: false,
    }, null, 2), 'utf8')
    return true
  } catch { return false }
}

/** 标记/清理唤醒请求单。`stale` 时整个删掉，避免陈旧单子在下次启动时乱唤醒。 */
export function clearWakeRequest() {
  try { rmSync(wakeRequestFile(), { force: true }); return true } catch { return false }
}

/** 单子还有效吗：超过 10 分钟就认定过期（对应 tick 里 pending 的过期判据）。 */
export function wakeRequestFresh(req, now = Date.now()) {
  if (!req || typeof req !== 'object') return false
  const at = Number(req.at)
  if (!Number.isFinite(at) || at <= 0) return false
  return Math.abs(now - at) <= 10 * 60 * 1000
}

export function logFile() {
  return join(dataDir(), 'restart.log')
}

export function readPending() {
  try {
    const raw = readFileSync(pendingFile(), 'utf8')
    const o = JSON.parse(raw)
    return o && typeof o === 'object' ? o : null
  } catch {
    return null
  }
}

export function writePending(record) {
  const dir = dataDir()
  mkdirSync(dir, { recursive: true })
  // 记下**是谁写的**。这是判"跨重启遗留"时唯一不会被时钟和模块求值时机骗到的证据：
  // 2026-12-14 真机，本进程 40 秒前登记的待办被按时间判据当成上一个进程遗留、直接作废，
  // 用户登记的这次重启就静默消失了。byPid 一致 ⇒ 必然是本进程写的，永不作废。
  const withOwner = record && typeof record === 'object' && record.byPid === undefined
    ? { ...record, byPid: process.pid }
    : record
  writeFileSync(pendingFile(), JSON.stringify(withOwner, null, 2), 'utf8')
  return pendingFile()
}

export function clearPending() {
  try { rmSync(pendingFile(), { force: true }); return true } catch { return false }
}

/**
 * 这条待办是不是**登记之后宿主已经重启过**（使命已被那次重启达成）？
 *
 * 真机现场（2026-12-14）：04:56:46 登记 `delaySeconds=300` → 用户 05:01:15 手动重启 →
 * 新进程读到同一份待办，`age=302002ms ≥ 300000` ⇒ 差 31 秒就在"代码已是最新"的情况下
 * 再关一次窗 —— 代价是**白白打断一轮正在跑的对话**。
 *
 * 判据只用磁盘上一件不会骗人的事实：待办的 `at` 早于本进程开始装载的时刻。
 * 自动重启自己的路径不受影响：fire 那一刻 `clearPending` 已经跑了，新进程读不到旧记录。
 *
 * 保守的地方：`at` 不是有限正数（缺字段／坏数据）时一律**放行**给 `decideRestart`，
 * 让它在 delay 分支里等 —— 宁可多等一次，也不要把一条正常待办误杀。
 *
 * @param {object|null} pending `readPending()` 的返回值
 * @param {number} startedAt 本进程线程启动时刻（毫秒）
 * @param {number} [toleranceMs] 容差：同一次启动内的记录不该被判老（默认 1 秒）
 * @returns {boolean}
 */
export function isStalePending(pending, startedAt, toleranceMs = 1000) {
  if (pending === null || typeof pending !== 'object') return false
  // ① 本进程写的待办，永远不是"跨重启遗留"——哪怕时间判据算出来更早。
  //    这条比时间判据更硬：pid 不会因为模块被二次求值而漂移（时间会，见 apply.js 注释）。
  const byPid = Number(pending.byPid)
  if (Number.isFinite(byPid) && byPid > 0 && byPid === process.pid) return false
  const at = Number(pending.at)
  if (!Number.isFinite(at) || at <= 0) return false
  const started = Number(startedAt)
  if (!Number.isFinite(started) || started <= 0) return false
  return at < started - toleranceMs
}

/**
 * 往 restart.log 追加一行（插件侧，与 worker 脚本共用同一个文件）。
 *
 * 为什么必须有（2026-12-13 极端情况审计）：
 *   tick 里原来有一条 `if (age > 10 分钟) { clearPending(); return }` —— **什么都不写**。
 *   于是「登记了重启、却一直没发生」在日志里一个字都没有，事后只能靠猜。
 *   现在凡是**放弃/续期/因忙而等**这种"没按预期发生"的分支，都必须留下一行。
 */
export function appendRestartLog(line) {
  try {
    mkdirSync(dataDir(), { recursive: true })
    const stamp = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '')
    appendFileSync(logFile(), `${stamp}  ${String(line).replace(/\s+$/, '')}\r\n`, 'utf8')
    return true
  } catch { return false }
}

/** 单次登记最长等多久空闲（超过就续期，而不是静默丢弃）。 */
export const RESTART_HOLD_LIMIT_MS = 10 * 60 * 1000
/** "刚跑完"的冷却：太近就不动手，避免把落盘中的回复截断。 */
export const RESTART_COOLDOWN_MS = 3000
/**
 * 「活动心跳」判忙窗口（毫秒）。2026-12-13 真机定因后新增。
 *
 * 0.3.0 不再 emit `agent/status`，`ACTIVE_AGENTS` 恒空，光靠它判空闲会把
 * 正在跑的那一轮直接关掉。改用 `session/event` 的到达时刻当心跳：
 * 心跳在 8 秒内 ⇒ 判忙。8 秒是"一轮结束后宿主静默"的实测尺度
 * （最长的停顿是模型思考间隙，但那时也会有 step/start 之类事件相邻到达）。
 */
export const RESTART_IDLE_MS = 8000
/**
 * 磁盘心跳的判忙窗口（毫秒）。**兜底用，故意比内存窗口宽得多。**
 *
 * 磁盘证据只在"轮/步边界"更新（`.dshw-turn.json` 每轮一次、cache 记录每步一次），
 * 所以它比内存心跳粗；反过来，它不依赖插件自身代码健康 —— 这正是它的价值：
 * 真机上内存心跳因为一个作用域 bug 恒为 0，而磁盘证据照样把"还在跑"拦住。
 * 90 秒 ≈ 一个长工具调用的上限；宁可多等 90 秒，也不打断正在跑的那一轮。
 */
export const DISK_BEAT_MS = 90 * 1000
/**
 * 相位判定说"有步在跑"、但这么久都没有新步，就当成僵死放行（毫秒）。
 *
 * 为什么必须有这一条：`agent/pre-step` 与 `agent/turn-stopping` 是一对，
 * 正常情况下 turn-stopping 一定跟着来。但如果一轮异常中断（进程半死、工具把事件循环卡住），
 * turn-stopping 可能永远不来 —— 那时若还坚持"在跑"，重启就成了**永远等不到**。
 * 180 秒 ≈ 明显超过一个正常步的耗时，够安全，又不至于让人等到绝望。
 */
// 2026-12-16 用户定「绝不打断正在跑的主对话」：180 秒太短——实测单步间隔有 131s，
// 工具执行（如跑全量测试）也会让 preStepAt 停在步开始那一刻；180 秒会把仍在跑的轮
// 误判成僵死 → 放行 → 关窗 = 又打断一次。放宽到 30 分钟（真僵死最多多等半小时，
// 要立刻动就用 force）。
export const TURN_STALL_MS = 30 * 60 * 1000

/**
 * 重启该不该动手 —— **纯函数**，全部判定集中在这里（2026-12-13 补）。
 *
 * 为什么抽出来：原来这套判断埋在 `RESTART_TICK` 闭包里，既没法单测、也没法回放，
 * 出问题时日志里只有"没动静"。抽成纯函数后 `test/restart-decide.mjs` 能把
 * 每一种极端组合都钉死（含 `pending.at` 为 NaN、系统时钟回拨、force、长任务永远忙）。
 *
 * @param {object} o
 * @param {object|null} o.pending  登记单（磁盘读回来的原样对象）
 * @param {number} o.now           当前毫秒（测试可注入）
 * @param {number} o.activeCount   当前在跑的 agent 数
 * @param {number} o.lastRunningAt 最近一次进入 running 的时刻（0＝从未）
 * @param {number} o.diskBeatAt    磁盘侧最近活动时刻（0＝读不到）。**只进日志，不参与判忙**。
 * @param {number} o.lastPreStepAt  最近一次 `agent/pre-step` 的时刻（0＝从未）。
 * @param {number} o.lastTurnStopAt 最近一次 `agent/turn-stopping` 的时刻（0＝从未）。
 * @param {number} o.stallMs        相位判定为"在跑"但多久没有新步就视为僵死（默认 180 秒）。
 * @returns {{action:'none'|'wait'|'fire'|'renew', why:string, age?:number}}
 *   - `none`  没有登记单
 *   - `wait`  还不到点 / 还有对话在跑 → 继续等（不产生副作用）
 *   - `fire`  该动手了
 *   - `renew` 等空闲等太久了：把 `at` 续期（重算 delaySeconds），**不再静默丢弃**
 */
export function decideRestart({
  pending,
  now = Date.now(),
  activeCount = 0,
  lastRunningAt = 0,
  lastActivityAt = 0,
  diskBeatAt = 0,
  lastPreStepAt = 0,
  lastTurnStopAt = 0,
  // 2026-12-14：**按会话**的相位表。并发会话下，A 轮收尾绝不能掩盖 B 轮还在跑
  // （旧的全局两个时间戳就是这个毛病：谁最后收尾，谁就把别人的"在跑"抹掉）。
  // 每项 { sid, preStepAt, turnStopAt }；不给则退回上面两个单值（单会话兼容）。
  turnPhases = null,
  stallMs: stallMsArg = 0,
  idleMs = RESTART_IDLE_MS,
} = {}) {
  if (!pending || !pending.at) return { action: 'none', why: 'no-pending' }
  const at = Number(pending.at)
  // 必须是个**正的**有限数：`at: []` 会被 `Number([])` 变成 0，
  // 之后 age 就变成"从 1970 年到现在"，直接误判成 fire（本回归第一次就抓到这条）。
  if (!Number.isFinite(at) || at <= 0) return { action: 'none', why: 'bad-at' }
  let age = now - at
  // 系统时钟回拨 / NTP 校正：age 变成负数。按"刚登记"处理，别动手。
  if (age < 0) return { action: 'wait', why: 'clock-skew', age }
  // ── 2026-12-14 修正：**delay 早退必须在相位算完之后** ──────────────────────
  // 原来这两行在相位聚合之前 return，返回值里没有 `turnRunning`／`turnCount`，
  // 于是 apply.js 的日志把 undefined 渲染成 `turn=idle turns=0/0` —— 真机上
  // `restart-hold why=delay age=1727ms active=1 turn=idle turns=0/0` 就是在对话
  // 正进行时报的"空闲"，把我自己误导成"判忙失效"。日志不能说不知道自己知道的事：
  // 相位是这一层算出来的，早退也要把它带出去。
  const waitMs = Math.max(0, Math.min(600, Number(pending.delaySeconds ?? 30))) * 1000
  const forced = pending.force === true
  // ── 2026-12-13 真机定因：宿主 0.3.0 的 `agent/status` **不再 emit** ─────────
  // 实测证据：`dsh-agent/src` 里 `agent/status` 只出现在 runtime-types.ts 的**类型声明**中，
  // 全包没有一处 emit；而 boot.log 里历史 5 次 `restart-fire` 全是 `active=0`
  // （那 5 次我都在对话进行中）⇒ `ACTIVE_AGENTS` 恒空 ⇒ tick 一看见 pending 就判"空闲"
  // ⇒ 立刻关掉正在跑的那一轮。这就是「重启打断上一轮」的根因。
  // 所以不能再只靠那个事件：改用**实测在工作**的 `session/event`（轮记那条链一直在记它）
  // 当作活动心跳。心跳新鲜 ⇒ 一定有活干，不许动手。
  // ── 2026-12-14 真机第二轮定因：**单靠内存心跳＝单点故障** ────────────────────
  // 上一轮把判忙改成"靠 session/event 的内存心跳"后，`noteActivity` 因为被写在块内
  // 作用域里而**每调必抛**（boot.log 里 1940 条 hook-error），于是 lastActivityAt 恒为 0
  // ⇒ 判忙认为"这进程从来没活动过" ⇒ 一登记就立刻关窗，**又打断一次对话**。
  // 教训：判忙的输入不能只有一个来源，更不能只依赖插件自己的内存状态
  // （插件自身的 bug 会直接把安全阀拆掉）。这里改成**双心跳**：
  //   · 内存：`session/event`（毫秒级精确，但可能因插件 bug 失灵）
  //   · 磁盘：宿主自己写的 `.dshw-turn.json` / 本插件每步追加的 cache 记录
  //     任何进程、任何版本的代码都能 stat 到（连"旧代码在跑"也能被它拦住）
  const window = Math.max(0, Number(idleMs) || 0)
  // ── 2026-12-14 真机定因（第三次改判忙，这次的依据才是权威的）──────────────
  // 上一轮用「任意事件心跳 + 磁盘 mtime」判忙，被真机两次证伪：
  //   · 21:21:03 restart-fire age=91800ms active=1 ← agent/status 不 emit，active 是死的
  //   · 21:25:31 restart-hold why=activity-disk age=121886ms beat=52657ms disk=52655ms
  //     ⇒ `.dshw-turn.json` 在 turn **结束后**还会被宿主写一次（05:24:38），
  //       于是明明没人对话也被判忙，白等到 90 秒窗口过期（21:26:09 才 fire，age=160016ms）。
  // 结论：mtime 只能证明"刚写过"，证明不了"正在跑"。判忙必须问**宿主自己在不在跑轮**。
  // 现在用 `agent/pre-step` 与 `agent/turn-stopping` 的**相位**判定：
  //   lastPreStepAt > lastTurnStopAt ⇒ 上一个 turn 还没收尾 ⇒ 有步在跑。
  // 这两个事件今天都实测在跑（boot.log 里 turn-stopping 的钩子一直在执行），
  // 而且语义就是"每步开始 / 本轮回话收尾"，比 mtime 权威、比注入简单。
  // ── 2026-12-14 第三点五：相位必须**按会话**算 ─────────────────────────────
  // 上一版用两个模块级时间戳，隐含假设"全机只有一个会话在跑"。多会话并发时，
  // B 轮正在跑（preStep 比 turnStop 新），A 轮先收尾写 turnStopAt ⇒ 全局相位变成
  // "已收尾" ⇒ 判忙认为空闲 ⇒ 关窗把 B 轮打断。反过来，A 正在跑时 B 收尾，
  // 全局相位仍是"在跑" ⇒ 白等到 180 秒僵死才动。两种错法都真实存在。
  // 所以改成逐会话相位，聚合语义是"**只要有一个会话在跑没僵死**就算忙"。
  const phases = Array.isArray(turnPhases) && turnPhases.length > 0
    ? turnPhases.map((p) => ({
      sid: String(p?.sid ?? '*'),
      preStepAt: Number(p?.preStepAt) || 0,
      turnStopAt: Number(p?.turnStopAt) || 0,
    }))
    : [{ sid: '*', preStepAt: Number(lastPreStepAt) || 0, turnStopAt: Number(lastTurnStopAt) || 0 }]
  // 僵死放行：pre-step 之后若长时间没有任何新步（工具卡死 / 进程半死），
  // 不能因此永远不重启。超过 stallMs 就当它已经死了。
  const stallMs = Math.max(10_000, Math.min(3_600_000, Number(stallMsArg) || TURN_STALL_MS))
  let runningNow = 0
  let stalledNow = 0
  let oldestSince = 0
  let oldestSid = ''
  for (const p of phases) {
    if (p.preStepAt <= p.turnStopAt) continue
    runningNow++
    const since = p.preStepAt > 0 ? now - p.preStepAt : 0
    if (since > stallMs) {
      stalledNow++
      continue
    }
    if (since >= oldestSince) {
      oldestSince = since
      oldestSid = p.sid
    }
  }
  const turnRunning = runningNow > 0
  // 只有**全部**未收尾的会话都僵死，才整体判僵死；只要有一个还在动，就得等。
  const turnStalled = runningNow > 0 && stalledNow === runningNow
  // delay 闸门放在这里：早退也要带上相位，日志才说得清"此刻到底有没有人在跑"。
  if (age < waitMs) {
    return { action: 'wait', why: 'delay', age, activeCount, turnRunning, turnCount: runningNow, stalledCount: stalledNow, busySid: oldestSid, sincePreStep: oldestSince }
  }
  const memFresh = lastActivityAt !== 0 && now - Number(lastActivityAt) < window
  const diskFresh = diskBeatAt !== 0 && now - Number(diskBeatAt) < Math.max(window, DISK_BEAT_MS)
  const heartbeatFresh = memFresh || diskFresh
  // 判忙只看 turn 相位（+ 旧 activeCount 兼容）；心跳/磁盘只写进日志供对照，不再参与决定。
  const busy = !forced && (activeCount > 0 || (turnRunning && !turnStalled))
  if (busy) {
    // 长任务 / goal 自动续跑：每个回合之间几乎不空闲，这一步会**一直**命中。
    // 旧行为是 10 分钟后 clearPending 静默丢掉；现在改成续期（放弃"限时"，但绝不无声无息）。
    if (age > RESTART_HOLD_LIMIT_MS) {
      return { action: 'renew', why: 'no-idle-window', age, activeCount, heartbeatFresh, memFresh, diskFresh, turnRunning, stallMs }
    }
    const why = activeCount > 0 ? 'busy' : 'turn'
    return { action: 'wait', why, age, activeCount, memFresh, diskFresh, turnRunning, turnCount: runningNow, stalledCount: stalledNow, busySid: oldestSid, sincePreStep: oldestSince }
  }
  if (!forced && lastRunningAt !== 0 && now - Number(lastRunningAt) < RESTART_COOLDOWN_MS) {
    return { action: 'wait', why: 'just-ran', age }
  }
  return { action: 'fire', why: forced ? 'forced' : (turnStalled ? 'turn-stalled' : 'idle'), age, turnRunning, turnCount: runningNow, stalledCount: stalledNow, sincePreStep: oldestSince }
}

/** 探测安装版 exe；找不到返回 null（调用方必须据此拒绝，不许瞎猜路径）。 */
export function resolveDshExe(candidates = DSH_EXE_CANDIDATES) {
  for (const p of candidates) if (existsSync(p)) return p
  return null
}

/**
 * worker 脚本：等 → 正常关闭 → 等它退干净 → 再起新实例。
 * 顺序里每一段都写日志，停在哪一行就能指出卡在哪一环。
 */
export function buildRestartScript({ exe, waitMs = 1500, closeGraceMs = 20000, forceWaitMs = 5000, bootPath, logPath, workDir, taskName, turnStatePath, idleWaitMs = 900000 }) {
  const log = String(logPath ?? logFile()).replace(/'/g, "''")
  const ex = String(exe).replace(/'/g, "''")
  // 新实例的工作目录必须沿用旧实例：DSH 用 cwd 判定“这是哪个项目”，
  // 若落回 exe 所在目录（C:\安装\dsh），重启后项目会变，会话就挂不回原项目。
  const wd = String(workDir ?? '').replace(/'/g, "''")
  const tn = String(taskName ?? '').replace(/'/g, "''")
  // 启动验证要读 boot.log 的尾巴，判「新进程真的写了 apply-start」。
  const boot = String(bootPath ?? join(dataDir(), 'boot.log')).replace(/'/g, "''")
  // 两次都起不来时留一份失败标记，由判定段在下次启动时播报（不让它静默）。
  const failFile = String(join(dataDir(), 'restart-failed.json')).replace(/'/g, "''")
  // ── 判忙（整个 DSH 的主对话）：插件的相位表落盘在 turn-state.json ───────────
  // 2026-12-15 用户现场：上一轮用 _force-restart 直接发起重启，它绕过了插件 tick 的判忙，
  // worker 到点就关窗，把**另一个正在跑的对话**打断了。
  // 所以 worker（外部脚本，走 schtasks 脱离 Node 进程）自己也要能看这份相位表：
  // 关窗之前等所有主对话收尾（最多 idleWaitMs 封顶，避免僵死永远等）。
  // 子代理的相位压根不写进这份表（noteTurnPhase 跳过），所以这里天然只看主对话。
  const ts = String(turnStatePath ?? join(dataDir(), 'turn-state.json')).replace(/'/g, "''")
  // 2026-12-16 用户定「绝不打断」+ 真机现场：上一版 15 分钟封顶到点就「按计划继续」关窗，
  // 正好把仍在跑的当前对话截断 → 会话收尾、新进程又没有唤醒单 → 不唤醒。
  // 现在：忙就一直等，不设上限；idleWaitMs 只当「每隔多久写一行 idle-timeout」的里程碑。
  // force（idleWaitMs=0）依旧一步不让：不等。僵死（无新步 30 分钟）由 Test-TurnBusy 自己放行。
  const idleWait = Math.max(0, Number(idleWaitMs) || 0)
  const idleBlock = idleWait === 0 ? [
    "Note 'restart: force -> 不等空闲，直接关窗'",
  ] : [
    'if (Test-TurnBusy) {',
    "  Note 'restart: turn-busy -> 等所有主对话收尾（不打断别的会话）'",
    '  $waitStart = Get-Date',
    '  $nextNote = $waitStart.AddSeconds(60)',
    `  $idleMark = $waitStart.AddMilliseconds(${idleWait})`,
    '  while (Test-TurnBusy) {',
    '    Start-Sleep -Milliseconds 500',
    '    $now = Get-Date',
    '    if ($now -ge $idleMark) {',
    `      Note 'restart: idle-timeout（等满 ${idleWait}ms 仍在跑 —— 不打断，继续等）'`,
    `      $idleMark = $now.AddMilliseconds(${idleWait})`,
    '    }',
    '    if ($now -ge $nextNote) {',
    "      Note ('restart: turn-wait 已等 ' + [int]($now - $waitStart).TotalSeconds + 's（仍在跑，不打断）')",
    '      $nextNote = $now.AddSeconds(60)',
    '    }',
    '  }',
    "  Note ('restart: idle-ok（等了 ' + [int]((Get-Date) - $waitStart).TotalSeconds + 's）')",
    "} else { Note 'restart: idle-ok（无在跑的对话）' }",
  ]
  return [
    // param 必须是脚本第一句，否则 -TaskName 收不到。
    "param([string]$TaskName = '', [string]$Sid = '')",
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$log = '${log}'`,
    // ⚠️ 2026-12-13 真机实锤：原来用 `Add-Content` 不带 -Encoding，而 worker 跑的是
    // Windows PowerShell 5.1 —— 它的默认编码是 ANSI/GBK。中文写进去是 GBK 字节，
    // 而 Node 侧 appendFileSync(..., 'utf8') 写的是 UTF-8，同一个 restart.log 里混两种编码，
    // 读出来就是 `����`（实测见 04:19:31 那行 close-timeout）。
    // 改用 .NET 追加 + 无 BOM 的 UTF8Encoding：编码确定、也不插 BOM。
    '$utf8 = New-Object System.Text.UTF8Encoding($false)',
    'function Note($m) { $t = (Get-Date).ToString("s"); try { [System.IO.File]::AppendAllText($log, "$t  $m`r`n", $utf8) } catch {} }',
    "Note ('restart: begin (graceful, no force-kill)')",
    // 2026-12-10 08:32 真机踩到：schtasks /delete 会**连正在运行的实例一起终止**。
    // 原来把 /delete 放在最前面（想防 /st 重复触发），结果日志永远停在 task-deleted，
    // 后面一行都写不出来 —— 计划任务本体把正在跑的自己杀掉了。
    // 现在改到 launched 之后再做清理；顺手记一下"删之前"的时间戳，便于事后分辨。
    `if ($TaskName -eq '' -and '${tn}' -ne '') { $TaskName = '${tn}' }`,
    // ── 0a. 同一时刻只许一个 worker（2026-12-16 真机事故）──────────────────────
    // 现场：上一个 worker 因为 boot 验证假失败走 launch-FAILED-FINAL（exit 1 在删任务之前）
    // → 它的计划任务 /st 到点（+30 分钟后）又跑起来一份 worker；与此同时新一轮重启也起了一份。
    // 两份互相踩：第一份 01:37 关窗重启，第二份在 01:51 等满 15 分钟上限后又关一次窗
    // → 正在跑的当前对话被截断、唤醒单也被上一轮消耗掉 → 不唤醒。
    // 命名互斥量（进程退出自动释放）：后到的那份只留一行日志就退出，不碰 DSH。
    '$createdNew = $false',
    "$workerMutex = [System.Threading.Mutex]::new($true, 'Local\\DhcRestartWorkerLock', [ref]$createdNew)",
    'if (-not $createdNew) {',
    "  Note ('restart: another-worker-running -> 已有 worker 在跑，本次退出（pid=' + $PID + '）')",
    "  if ($TaskName -ne '') { schtasks.exe /delete /tn $TaskName /f 2>$null | Out-Null }",
    '  exit 0',
    '}',
    `Start-Sleep -Milliseconds ${Math.max(0, waitMs)}`,
    '',
    '# ── 0b. 等**整个 DSH 的所有主对话**收尾再关窗（2026-12-15 用户定）',
    `#     判据与插件 decideRestart 一致：任一相位 preStepAt > turnStopAt 且距今 < ${TURN_STALL_MS}ms ⇒ 在跑`,
    '#     （子代理不进这份表，所以只看主对话；超过阈值没新步＝僵死，放行）',
    `$turnState = '${ts}'`,
    'function Test-TurnBusy {',
    '  try {',
    '    if (-not (Test-Path -LiteralPath $turnState)) { return $false }',
    '    $j = [IO.File]::ReadAllText($turnState, (New-Object Text.UTF8Encoding($false))) | ConvertFrom-Json',
    '    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
    '    foreach ($p in @($j.phases)) {',
    `      if ([double]$p.preStepAt -gt [double]$p.turnStopAt -and ($nowMs - [double]$p.preStepAt) -lt ${TURN_STALL_MS}) { return $true }`,
    '    }',
    '  } catch { }',
    '  return $false',
    '}',
    ...idleBlock,
    `$p = @(Get-Process -Name '${DSH_PROCESS_NAME}' -ErrorAction SilentlyContinue)`,
    "Note ('restart: found ' + $p.Count + ' proc(s)')",
    'if ($p.Count -gt 0) {',
    '  $withWin = @($p | Where-Object { $_.MainWindowHandle -ne 0 })',
    '  if ($withWin.Count -gt 0) {',
    // 2026-12-10 用户指出：任务管理器的"结束任务"是温和的，程序会自己收尾。
    // 之前 CloseMainWindow 失败是因为窗口处于隐藏态（vis=0），WM_CLOSE 被 Electron 当"再隐藏一次"。
    // 先 ShowWindow(SW_RESTORE=9) 把窗口恢复出来（任务管理器也这么做），再发 WM_CLOSE。
    "    $sig = 'using System;using System.Runtime.InteropServices;public static class DhcWin{[DllImport(\"user32.dll\")]public static extern bool ShowWindow(IntPtr h,int c);[DllImport(\"user32.dll\")]public static extern bool SetForegroundWindow(IntPtr h);}'",
    '    try { if (-not (\"DhcWin\" -as [type])) { Add-Type -TypeDefinition $sig -ErrorAction Stop } } catch { }',
    '    foreach ($x in $withWin) {',
    '      try { [void][DhcWin]::ShowWindow($x.MainWindowHandle, 9) } catch { }',
    '    }',
    '    Start-Sleep -Milliseconds 800',
    '    foreach ($x in $withWin) { [void]$x.CloseMainWindow() }',
    "    Note ('restart: close-requested windows=' + $withWin.Count + ' (restored then WM_CLOSE)')",
    '  } else {',
    '    foreach ($x in $p) { & taskkill.exe /PID $x.Id 2>$null | Out-Null }',
    "    Note 'restart: close-requested via taskkill (no main window)'",
    '  }',
    `  $deadline = (Get-Date).AddMilliseconds(${Math.max(0, closeGraceMs)})`,
    '  $winSeen = $false',
    '  while ((Get-Date) -lt $deadline) {',
    `    $cur = @(Get-Process -Name '${DSH_PROCESS_NAME}' -ErrorAction SilentlyContinue)`,
    '    if ($cur.Count -eq 0) { break }',
    // 2026-12-14 实测：DSH 关窗=隐藏到托盘，WM_CLOSE 永远不会让主进程退出，
    // 于是每次都白等满 closeGraceMs（20 秒），restart.log 里固定留下一条 close-timeout。
    // 探测式提前收手：只要「所有有窗口的进程都没窗口了」（窗口真的关掉了）而进程数没变化，
    // 就说明它不会自己退（DSH 的 window-all-closed 要窗口销毁才 quit，hide 不销毁）。
    '    $withWinNow = @($cur | Where-Object { $_.MainWindowHandle -ne 0 })',
    '    if ($withWinNow.Count -gt 0) { $winSeen = $true }',
    '    elseif ($winSeen) {',
    "      Note ('restart: close-will-not-exit left=' + $cur.Count + '（窗口已全部关闭但进程没退，不再等满宽限）')",
    '      break',
    '    }',
    '    Start-Sleep -Milliseconds 500',
    '  }',
    '}',
    `$left = @(Get-Process -Name '${DSH_PROCESS_NAME}' -ErrorAction SilentlyContinue)`,
    'if ($left.Count -gt 0) {',
    // 2026-12-10 实测：DSH 收到 WM_CLOSE 只把窗口隐藏到后台（vis=0、进程全在）；
    // 源码 window-all-closed 要窗口销毁才 app.quit()，hide 不销毁所以永不触发。
    // 用户 2026-12-10 拍板：那就真关 —— taskkill /F /T 强杀，不需要管理员权限
    // （关的是同一用户下自己启动的进程，不跨会话边界，所以不需要管理员）。//
    '  Note ("restart: close-timeout left=" + $left.Count + " —— 窗口关了但进程还在（DSH 关窗=隐藏），改用 taskkill /F /T 真关")',
    // 2026-12-10 实测踩坑：按「进程列表第一个」杀会杀错对象（杀掉的是子进程，主进程仍在 → force-FAILED left=5）。
    // 主进程判据：命令行里没有 `--` 参数（Electron 的子进程都带 --type= 或 --expose-internals）。
    `  $mains = @(Get-CimInstance Win32_Process -Filter "Name='${DSH_PROCESS_NAME}.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -notmatch '--' })`,
    `  Note ("restart: main pid=" + ((@($mains | ForEach-Object { $_.ProcessId })) -join ','))`,
    '  foreach ($m in $mains) {',
    '    $kill = taskkill.exe /F /PID $m.ProcessId 2>&1',
    '    Note ("restart: force-kill pid=" + $m.ProcessId + " rc=" + $LASTEXITCODE + " out=" + ($kill -join " | "))',
    '  }',
    `  $killDeadline = (Get-Date).AddMilliseconds(${Math.max(0, forceWaitMs)})`,
    '  while ((Get-Date) -lt $killDeadline) {',
    `    if (@(Get-Process -Name '${DSH_PROCESS_NAME}' -ErrorAction SilentlyContinue).Count -eq 0) { break }`,
    '    Start-Sleep -Milliseconds 300',
    '  }',
    '}',
    // 主进程死了子进程有时会残留，扫一遍尾再判定。
    `$leftB = @(Get-Process -Name '${DSH_PROCESS_NAME}' -ErrorAction SilentlyContinue)`,
    'if ($leftB.Count -gt 0) {',
    '  foreach ($x in $leftB) { taskkill.exe /F /PID $x.Id 2>&1 | Out-Null }',
    '  Start-Sleep -Milliseconds 2000',
    '}',
    `$left2 = @(Get-Process -Name '${DSH_PROCESS_NAME}' -ErrorAction SilentlyContinue)`,
    'if ($left2.Count -gt 0) {',
    '  Note ("restart: force-FAILED left=" + $left2.Count + " —— 强杀之后还在，放弃（不起第二个实例）")',
    // 失败退出也必须删掉自己的计划任务：否则 /st（+30 分钟）到点会再跑一份 worker
    // —— 正是 2026-12-16 01:35 那次「回马枪」的来源（上一个 worker 假失败退出、没删任务）。
    "  if ($TaskName -ne '') { schtasks.exe /delete /tn $TaskName /f 2>$null | Out-Null }",
    '  exit 1',
    '}',
    "Note 'restart: closed cleanly'",
    // ── 起新实例，并且**确认它真的起来了**（2026-12-12 用户要求"极端情况没有破绽"）。
    // 原来起完就撒手：新实例崩了也没人知道，唤醒会准时投给一个死会话、静默消失。
    // 现在：起 → 轮询 boot.log 里是否出现"本次启动之后"的 apply-start → 没出现就重试一次
    // → 两次都不行就写 restart-failed.json，让下次启动的判定段把这件事播出来。
    `$boot = '${boot}'`,
    `$failFile = '${failFile}'`,
    'function Test-Booted([string]$floor, [string]$bootFile) {',
    '  for ($try = 0; $try -lt 3; $try++) {',
    '    try {',
    // ⚠️ 2026-12-13 真机定因（05:10 取证）：原来只读 -Tail 60。
    // 但 apply-start 之后宿主**立刻**写 30+ 条注册日志（unified-prompt/guard/listeners/
    // 各工具 registered/apply-done/context-fold…），之后每一轮又追加 6~8 条 proxy-fold；
    // 300 秒的等待窗口内，apply-start 早被挤出"尾部 60 行" → 判定永远为假 →
    // worker 误以为"新实例没起来" → 又起第二个实例（撞单例锁）→ 写 launch-FAILED-FINAL。
    // 真机上 04:49:26 宿主 pid=18184 **明明写了 apply-start、13 个工具全部注册成功**，
    // worker 却在 04:54:24 报 boot-NOT-verified。换成 800 行（实测 300 秒新增约 250~300 行）。
    // ⚠️ 2026-12-16 真机定因：`Get-Content` 在 Windows PowerShell 5.1 的默认编码是 ANSI/GBK，
    // 读 UTF-8 的 boot.log 时中文乱码、多字节字符会吞掉换行 → 整行合并 → 找不到 apply-start。
    // 真机：01:08 明明写入了 apply-start，worker 却报 boot-NOT-verified（302866ms，两次都是）。
    // 必须显式 -Encoding UTF8。
    '      $tail = @(Get-Content -LiteralPath $bootFile -Encoding UTF8 -Tail 800 -ErrorAction SilentlyContinue)',
    '      if ($tail.Count -gt 0) {',
    '        foreach ($line in $tail) {',
    "          if ($line -notmatch 'apply-start') { continue }",
    '          $ts = ($line -split "`t")[0]',
    '          # ISO 时间戳的字典序就是时间序，可以直接字符串比较',
    '          if ($ts -ne "" -and $ts -ge $floor) { return $true }',
    '        }',
    '        return $false',
    '      }',
    '    } catch { }',
    '    Start-Sleep -Milliseconds 200',
    '  }',
    '  return $false',
    '}',
    'function Start-DshOnce([string]$exePath, [string]$dir) {',
    '  if ($dir -ne "" -and (Test-Path -LiteralPath $dir)) {',
    '    return (Start-Process -FilePath $exePath -WorkingDirectory $dir -PassThru -WindowStyle Hidden -ErrorAction Stop)',
    '  }',
    '  return (Start-Process -FilePath $exePath -PassThru -WindowStyle Hidden -ErrorAction Stop)',
    '}',
    // 楼层：本次启动必须晚于这个时刻才算"新实例真的写了日志"
    "  $floor = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')",
    `  $ex = '${ex.replace(/'/g, "''")}'`,
    `  $wd = '${(wd ?? '').replace(/'/g, "''")}'`,
    // 唤醒单刷新（2026-12-16 真机）：等空闲可能等很久（>10 分钟）→ 单子的 at 早过期；
    // 唤醒只认「关窗起新」这一刻。这里把 at 刷成现在、consumed 复位（这次重启必须唤回原会话）。
    `  $wakeFile = '${String(join(dataDir(), 'wake-request.json')).replace(/'/g, "''")}'`,
    '  try {',
    '    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
    '    if (Test-Path -LiteralPath $wakeFile) {',
    '      $wtext = [IO.File]::ReadAllText($wakeFile, (New-Object Text.UTF8Encoding($false)))',
    `      $wtext = [regex]::Replace($wtext, '"at"\\s*:\\s*\\d+', ('"at":' + $nowMs))`,
    `      $wtext = [regex]::Replace($wtext, '"consumed"\\s*:\\s*true', '"consumed":false')`,
    '      [IO.File]::WriteAllText($wakeFile, $wtext, (New-Object Text.UTF8Encoding($false)))',
    "      Note 'restart: wake-request refreshed (at=now, consumed=false)'",
    '    } elseif ($Sid -ne \'\') {',
    // 2026-12-30 真机事故：任务被 /st 到点回马枪（或请求单被上一个进程消费掉）时，
    // 这张单子不在 → 起完新实例没有任何唤醒 → 用户只看到"又重启了一下、没提醒"。
    // 单子不在但 -Sid 在（launcher 从任务参数带过来）就自己补一张，at=now。
    '      $sidSafe = $Sid -replace \'"\', \'\'',
    `      $wpayload = '{"version":1,"sid":"' + $sidSafe + '","reason":"重启以加载新代码","at":' + $nowMs + ',"waitMs":0,"fallbackTaskId":"","consumed":false}'`,
    '      [IO.File]::WriteAllText($wakeFile, $wpayload, (New-Object Text.UTF8Encoding($false)))',
    "      Note 'restart: wake-request created (was missing; sid from -Sid)'",
    '    } else {',
    "      Note 'restart: wake-request missing and -Sid empty -> 新进程不会自动唤醒'",
    '    }',
    '  } catch { }',
    '  $launchOk = $false',
    // ⚠️ 2026-12-13 真机定因：原来失败会再起一次（attempt<=2）。这是**危险行为**：
    // 第一个实例如果其实起来了（只是我们没认出来），第二个就会撞 Electron 单例锁，
    // 或者干脆变成两个实例抢同一份 profile/round-notes.json。
    // 真机上 04:54/04:59 那两次就是这样：第一个实例活得好好的，第二个报 launch-FAILED。
    // 宁可写一条失败标记让人看见，也不要再起第二个。
    '  for ($attempt = 1; $attempt -le 1; $attempt++) {',
    '    try {',
    '      $proc = Start-DshOnce $ex $wd',
    '      Note ("restart: launched pid=" + $proc.Id + " cwd=" + $wd + " attempt=" + $attempt)',
    '    } catch {',
    '      Note ("restart: launch-FAILED attempt=" + $attempt + " " + $_.Exception.Message)',
    '      continue',
    '    }',
    '    # 等它写 apply-start：分级轮询，最长 300 秒（弱机器冷启动也够），一旦看到就不再等。',
    '    # 2026-12-14 真机痛点：原来固定 500ms 一轮、无耗时记录，事后完全看不出',
    '    # "到底等了几毫秒还是等满 300 秒"，失败原因只能靠猜。现在按耗时记日志。',
    '    $sw = [System.Diagnostics.Stopwatch]::StartNew()',
    '    $bootDeadline = (Get-Date).AddSeconds(300)',
    '    $pollMs = 500',
    '    while ((Get-Date) -lt $bootDeadline) {',
    '      if (Test-Booted $floor $boot) { $launchOk = $true; break }',
    '      # 进程已经没了 → 这次启动崩了，不必等到超时',
    `      if (@(Get-Process -Name '${DSH_PROCESS_NAME}' -ErrorAction SilentlyContinue).Count -eq 0) { break }`,
    '      Start-Sleep -Milliseconds $pollMs',
    '      if ($sw.Elapsed.TotalSeconds -ge 20) { $pollMs = 2000 }',
    '      if ($sw.Elapsed.TotalSeconds -ge 60) { $pollMs = 5000 }',
    '    }',
    '    $bootMs = [int]$sw.Elapsed.TotalMilliseconds',
    '    if ($launchOk) {',
    '      Note ("restart: boot-verified attempt=" + $attempt + " 用时 " + $bootMs + "ms")',
    '      break',
    '    }',
    `    Note ("restart: boot-NOT-verified attempt=" + $attempt + " 用时 " + $bootMs + "ms，进程数=" + @(Get-Process -Name '${DSH_PROCESS_NAME}' -ErrorAction SilentlyContinue).Count + "（不再起第二个实例）")`,
    '  }',
    '  if (-not $launchOk) {',
    '    Note "restart: launch-FAILED-FINAL —— 启动没被确认，写失败标记（不再重试）"',
    '    try {',
    '      $stamp = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")',
      `      $payload = '{"version":1,"at":"' + \$stamp + '","reason":"启动没被确认（boot.log 里没认出本次 apply-start）","sid":"' + \$Sid + '"}'`,
      // 同型第二处：`Set-Content -Encoding UTF8` 在 5.1 会写 BOM，而 Node 侧 JSON.parse
      // 遇 BOM 直接抛 → 走 catch → "内容读不出"，于是这条最该说清的告警永远是含糊的。
    '      [System.IO.File]::WriteAllText($failFile, $payload, $utf8)',
    '    } catch { Note ("restart: failed-marker-write-FAILED " + $_.Exception.Message) }',
    // 失败退出也必须删自己的计划任务（否则 /st 到点再跑一份，见上面 0a 注释）。
    "    if ($TaskName -ne '') { schtasks.exe /delete /tn $TaskName /f 2>$null | Out-Null }",
    '    exit 1',
    '  }',
    // 收尾才删计划任务：这时新实例已经起来了，即使 /delete 顺带把本实例终止也无所谓。
    // 万一脚本在中途异常退出，任务会残留 —— 下次 spawn 用的是新任务名（带随机后缀），
    // 残留的旧任务只会多跑一次空转（看到进程数=0 就自己走完），不会重复关 DSH。
    "if ($TaskName -ne '') { Note ('restart: cleanup task ' + $TaskName); schtasks.exe /delete /tn $TaskName /f | Out-Null }",
  ].join('\r\n')
}

/** 写脚本（带 BOM）。独立成函数，测试能直接验证 BOM 与内容，不必真 spawn。 */
export function writeRestartScripts({ dir, exe, waitMs, closeGraceMs, forceWaitMs, bootPath, workDir, taskName, turnStatePath, idleWaitMs }) {
  mkdirSync(dir, { recursive: true })
  const workerPath = join(dir, 'restart-worker.ps1')
  writeFileSync(
    workerPath,
    '\uFEFF' + buildRestartScript({ exe, waitMs, closeGraceMs, forceWaitMs, bootPath, workDir, taskName, turnStatePath, idleWaitMs }),
    'utf8',
  )
  // 2026-12-15 用户报：重启时弹出一个黑窗（schtasks 直接跑 powershell.exe）。
  // 改成 wscript（GUI 子系统，无控制台）→ Run(..., 0) 把 powershell 的窗口也藏掉。
  // 中文路径从 WScript.ScriptFullName 推导，.vbs 正文纯 ASCII（不踩编码坑）。
  const launcherPath = join(dir, 'restart-launcher.vbs')
  const launcher = [
    "' auto-generated by lib/restart-dsh.js - hidden launcher (wscript has no console window)",
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'dir = fso.GetParentFolderName(WScript.ScriptFullName)',
    'Function Q(s)',
    '  Q = Chr(34) & s & Chr(34)',
    'End Function',
    'tn = "" : sid = ""',
    'If WScript.Arguments.Count > 0 Then tn = WScript.Arguments(0)',
    'If WScript.Arguments.Count > 1 Then sid = WScript.Arguments(1)',
    'cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File " & Q(dir & "\\restart-worker.ps1") & " -TaskName " & Q(tn) & " -Sid " & Q(sid)',
    'CreateObject("WScript.Shell").Run cmd, 0, False',
  ].join('\r\n') + '\r\n'
  writeFileSync(launcherPath, launcher, 'ascii')
  return { workerPath, launcherPath }
}

/**
 * 把 worker 交给**计划任务**（Task Scheduler 服务）创建。
 *
 * 2026-12-10 实测三种方式：
 *   child_process.spawn  → 能执行，但与 DSH 同 Job Object，DSH 退出时被连带杀掉
 *   WMI Win32_Process.Create → 返回 rc=0，但被创建的进程**根本不执行**（假成功）
 *   schtasks 计划任务     → 真执行（实测写出文件），且不在 DSH 的 Job Object 里
 * 所以这里走 schtasks。返回 { ok, error }；失败必须如实上报。
 */
export function spawnWorkerViaTask({ exe, waitMs, closeGraceMs, forceWaitMs, bootPath, workDir, sid, turnStatePath, idleWaitMs } = {}) {
  const target = exe ?? resolveDshExe()
  if (!target) return { ok: false, error: '没找到 DSH 安装版 exe（重启失败，不猜路径）' }
  // ── 唤醒单必须在这里写（2026-12-13 真机定因）────────────────────────────
  // 原来只有 apply.js 的 tick 在 launch 之前单独写这张单子。结果是：任何**绕过 tick** 的
  // 启动路径（我的 tools/_force-restart.mjs、外部脚本、手工调用）都不会留下唤醒单 →
  // 新进程读不到单子 → 那条"事件驱动唤醒"整块跳过 → 用户看到"重启了但对话没被唤醒"。
  // 真机证据：04:49 那次宿主 pid=18184 正常起来、13 个工具全注册，但 boot.log 里
  // 20:49 区间**一条 wake-event 都没有**（上一次还在 20:19），因为那次是 force 脚本起的。
  // 所以把"写单"下沉到这里：只要走这个函数启动，就一定带唤醒意图。
  if (String(sid ?? '') !== '') {
    writeWakeRequest({ sid, reason: '重启以加载新代码', at: Date.now(), waitMs: 0 })
  }
  const taskName = `DhcRestart-${Date.now().toString(36)}`
  const written = writeRestartScripts({ dir: dataDir(), exe: target, waitMs, closeGraceMs, forceWaitMs, bootPath, workDir, taskName, turnStatePath, idleWaitMs })
  try {
    appendFileSync(logFile(), `${new Date().toISOString()}  restart: queued (${target}) cwd=${workDir ?? '(exe 目录)'}\r\n`)
  } catch { /* 日志失败不影响重启 */ }

  // /st 必须是未来时间（schtasks 拒绝过去时间），随后用 /run 立即触发；
  // 任务名唯一，worker 一开始就把自己这个任务删掉，避免 /st 到点重复执行。
  const st = new Date(Date.now() + 30 * 60 * 1000).toTimeString().slice(0, 5)
  // -Sid 传给 worker：启动失败时写失败标记要带上会话 id（下次启动好播给对的人）。
  // 任务动作走 wscript + 隐藏启动器（2026-12-15：直接 powershell.exe 会弹黑窗）。
  const tr = `wscript.exe //B //Nologo "${written.launcherPath}" "${taskName}" "${String(sid ?? '').replace(/"/g, '')}"`
  try {
    const made = execFileSync('schtasks.exe', ['/create', '/tn', taskName, '/tr', tr, '/sc', 'once', '/st', st, '/f'], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    }).trim()
    const ran = execFileSync('schtasks.exe', ['/run', '/tn', taskName], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    }).trim()
    appendFileSync(logFile(), `${new Date().toISOString()}  restart: task=${taskName} st=${st}\r\n  create=${made}\r\n  run=${ran}\r\n`)
    // ── 立刻删任务定义（2026-12-30 真机事故）─────────────────────────────────
    // 12:30 那次重启在 12:30:39 走了 cleanup 并打印"cleanup task DhcRestart-my9mzh1j"，
    // 可这个任务的 /st 触发器 13:00 照样响了：13:00–13:19 空等（占着互斥量，把 13:19:56
    // 新登记的那次挡在"another-worker-running"），13:19:53 才 idle-ok 把刚起 13 分钟的宿主又杀了；
    // 新进程读不到已被消费的唤醒单 → 没唤醒、没判定（delivered:false），用户只看到"又重启了一下没提醒"。
    // 根因是"worker 关完窗再去 cleanup"不可靠（可能删失败、也可能根本没走到）。
    // 修法：/run 一发出就把任务定义删掉 —— 实测（2026-12-30 探针）正在跑的实例不受影响（wscript→powershell 异步起），
    // 而 /st 触发器随之消失，"回马枪"从源头没了。worker 结尾那句 cleanup 留着（删不掉也无害）。
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
      const del = execFileSync('schtasks.exe', ['/delete', '/tn', taskName, '/f'], {
        encoding: 'utf8', windowsHide: true, timeout: 15000,
      }).trim()
      appendFileSync(logFile(), `  delete-immediate=${del}\r\n`)
    } catch (e) {
      try { appendFileSync(logFile(), `  delete-immediate-FAILED ${String(e?.message ?? e).slice(0, 200)}\r\n`) } catch { /* 忽略 */ }
    }
    return { ok: true, exe: target, workerPath: written.workerPath, taskName }
  } catch (e) {
    try { appendFileSync(logFile(), `${new Date().toISOString()}  restart: task-FAILED ${e?.message ?? e}\r\n`) } catch { /* 忽略 */ }
    return { ok: false, error: `计划任务创建失败：${e?.message ?? e}`, exe: target }
  }
}

/** 兼容旧名字：launchRestart 现在走**计划任务**（schtasks；WMI 那条实测是假成功）。 */
export function launchRestart(opts = {}) {
  return spawnWorkerViaTask(opts)
}

/** 唤醒用的文案。
 *
 * 2026-12-09 改：原来第一句写死「【DSH 已自动重启】」，那是替事实下结论——
 * 实测出现过进程根本没重启、提醒照发，于是连着两轮把它当“重启成功但有点怪”来排查。
 *
 * 2026-12-10 改（用户提出“自动检验、唤醒时一定要发给我”）：判定已经由
 * `restart-verdict.js` 在新进程启动时算好、并注入本轮系统提示，所以这段文案
 * **不再要求模型去读 boot.log／restart.log**（那要四五次工具调用、几千 token）。
 * 现在只做两件事：①告诉它判定在哪看；②万一没看到判定，才退回自查。
 */
export function wakePrompt({ reason, at }) {
  const when = at ? new Date(at).toLocaleTimeString('zh-CN', { hour12: false }) : ''
  return [
    '【自动重启已到点】',
    '重启成没成，插件已经在系统提示里算好了：找一句以「【重启判定 · 自动】」开头的行，',
    '它写着宿主 pid 换了没有、卡在哪一环。**看到就用它下结论，不要再读 boot.log／restart.log 核对**（白烧 token）。',
    '只有在**找不到那行判定**时，才按老办法自查：boot.log 里 `apply-start` 的 pid 与登记前那条不同＝真重启；',
    'restart.log 停在哪一行＝卡在哪一环。',
    reason ? `重启原因：${reason}` : '',
    when ? `登记时间：${when}` : '',
  ].filter(Boolean).join('\n')
}
