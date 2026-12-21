/**
 * DSH 后台 renderer 防降级器（Windows，2026-12-22）。
 *
 * 实测：DSH 藏到托盘后 renderer 被 Chromium 设为 Idle 优先级并打开 EcoQoS
 * （PROCESS_POWER_THROTTLING_EXECUTION_SPEED）；回前台时页面解冻要数秒。
 * 这个小进程每 1.2s 检查 DSH 主进程树里的 DeepSeek Harness.exe：
 * 只把 Idle/BelowNormal 提回 Normal，并清掉 EcoQoS 的 EXECUTION_SPEED 位；
 * 不改亲和性、内存优先级、GPU 的 AboveNormal。失败/缺失一律 fail-open。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import readline from 'node:readline'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export function processKeeperExePath() {
  return path.join(HERE, '..', 'assets', 'bin', 'DhcProcessKeeper.exe')
}

export function shouldAutoStart(env = process.env, execPath = process.execPath, argv = process.argv) {
  if (process.platform !== 'win32') return { ok: false, why: 'not-win32' }
  if (String(env.DHC_PROCESS_KEEPER || '').toLowerCase() === 'off') return { ok: false, why: 'disabled-by-env' }
  if (!fs.existsSync(processKeeperExePath())) return { ok: false, why: 'helper-missing' }
  if (env.DHC_PROCESS_KEEPER_FORCE === '1') return { ok: true, why: 'forced' }
  const base = path.basename(String(execPath || '')).toLowerCase()
  if (base.includes('deepseek harness')) return { ok: true, why: 'dsh-host' }
  if (Array.isArray(argv) && argv.some((a) => typeof a === 'string' && /[\\/]app\.asar[\\/]dsh[\\/]/i.test(a))) return { ok: true, why: 'dsh-asar-host' }
  return { ok: false, why: 'not-dsh-host' }
}

let active = null

export function startProcessKeeper({ log = () => {}, env = process.env, execPath = process.execPath } = {}) {
  if (active) return { started: true, reused: true, pid: active.pid }
  const gate = shouldAutoStart(env, execPath)
  if (!gate.ok) return { started: false, why: gate.why }
  const rootPid = Number(process.ppid)
  if (!Number.isInteger(rootPid) || rootPid <= 0) return { started: false, why: 'no-parent' }
  const interval = Math.max(250, Math.min(5000, Number(env.DHC_PROCESS_KEEPER_INTERVAL_MS) || 1200))
  const state = { child: null, pid: 0, stopping: false, retries: 0, startedAt: 0, timer: null, lastError: '' }
  const launch = () => {
    if (state.stopping) return
    let child
    try {
      child = spawn(processKeeperExePath(), ['--root', String(rootPid), '--anchor', String(process.pid), '--interval', String(interval)], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      state.lastError = String(e?.message ?? e).slice(0, 160)
      log(`launch-failed ${state.lastError}`)
      return
    }
    state.child = child
    state.pid = child.pid ?? 0
    state.startedAt = Date.now()
    log(`launched pid=${state.pid} root=${rootPid} intervalMs=${interval}`)
    try {
      if (child.stdout) readline.createInterface({ input: child.stdout }).on('line', (line) => {
        try { log(String(line).slice(0, 400)) } catch {}
      })
      if (child.stderr) child.stderr.on('data', (d) => {
        const s = String(d).replace(/\s+/g, ' ').trim().slice(0, 240)
        if (s) log(`stderr ${s}`)
      })
    } catch {}
    child.on('error', (e) => { state.lastError = String(e?.message ?? e).slice(0, 160); log(`child-error ${state.lastError}`) })
    child.on('exit', (code, signal) => {
      if (state.child === child) { state.child = null; state.pid = 0 }
      log(`exit code=${String(code)} signal=${String(signal ?? '')} stopping=${state.stopping ? 1 : 0}`)
      if (state.stopping) return
      if (Date.now() - state.startedAt >= 30000) state.retries = 0
      if (state.retries >= 4) { log('gave-up retries=4'); return }
      const delay = 1000 * Math.pow(2, state.retries)
      state.retries += 1
      state.timer = setTimeout(launch, delay)
      state.timer.unref?.()
    })
  }
  launch()
  active = state
  return { started: true, reused: false, pid: state.pid }
}

export function stopProcessKeeperForTest() {
  if (!active) return false
  const s = active
  active = null
  s.stopping = true
  if (s.timer) clearTimeout(s.timer)
  try { s.child?.kill() } catch {}
  return true
}
