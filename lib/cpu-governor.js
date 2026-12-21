/**
 * DSH 后台 CPU 避让器（Windows，2026-12-20）。
 *
 * 为什么是独立原生小进程：Node 没有进程亲和性 API，也不该把整棵树绑在 JS 事件循环上。
 * DhcCpuGuard.exe 每 400ms 用 NtQuerySystemInformation 取逐逻辑核时间差，扣掉 DSH 自己的
 * CPU 用量，按物理核（含 SMT 兄弟）挑最空的核；仅当 DSH 不在前台且确有他人负载才加硬掩码。
 * DSH 回前台/争用消失/父进程退出都会恢复基线。它作用于整个 DSH 进程树，因此官方工具的
 * 子进程（继承亲和性）也在范围内；不是只优化本插件的检索。
 *
 * 失败一律放行：exe 缺失、非 Windows、非 DSH 运行环境、子进程异常都绝不阻止插件加载。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import readline from 'node:readline'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export function cpuGuardExePath() {
  return path.join(HERE, '..', 'assets', 'bin', 'DhcCpuGuard.exe')
}

/** 回归隔离文件：内容为截止时间的 Unix 毫秒；过期自动失效，无需依赖清理动作。 */
export function cpuGuardPauseFile() {
  return path.join(os.tmpdir(), 'dhc-cpu-governor-pause.json')
}

export function shouldAutoStart(env = process.env, execPath = process.execPath, argv = process.argv) {
  if (process.platform !== 'win32') return { ok: false, why: 'not-win32' }
  if (String(env.DHC_CPU_GOVERNOR || '').toLowerCase() === 'off') return { ok: false, why: 'disabled-by-env' }
  if (!fs.existsSync(cpuGuardExePath())) return { ok: false, why: 'helper-missing' }
  if (env.DHC_CPU_GOVERNOR_FORCE === '1') return { ok: true, why: 'forced' }
  // 只有真正跑在桌面安装版 DSH 的宿主才启动；测试/开发 node 进程绝不改其亲和性。
  const base = path.basename(String(execPath || '')).toLowerCase()
  if (base.includes('deepseek harness')) return { ok: true, why: 'dsh-host' }
  // Electron 某些启动方式会把 execPath 表现为运行时名字；真实宿主 argv 一定带 app.asar/dsh/。
  // 测试与开发进程的 argv 是 test/*.mjs 或 tools/*，不会误命中。
  if (Array.isArray(argv) && argv.some((a) => typeof a === 'string' && /[\\/]app\.asar[\\/]dsh[\\/]/i.test(a))) return { ok: true, why: 'dsh-asar-host' }
  return { ok: false, why: 'not-dsh-host' }
}

let active = null

/**
 * 幂等启动；多次 apply 只留一个 helper。返回是否启动/已在运行及原因，不抛错。
 */
export function startCpuGovernor({ log = () => {}, env = process.env, execPath = process.execPath } = {}) {
  if (active) return { started: true, reused: true, pid: active.pid }
  const gate = shouldAutoStart(env, execPath)
  if (!gate.ok) return { started: false, why: gate.why }
  const rootPid = Number(process.ppid)
  if (!Number.isInteger(rootPid) || rootPid <= 0) return { started: false, why: 'no-parent' }
  const interval = Math.max(200, Math.min(5000, Number(env.DHC_CPU_GOVERNOR_INTERVAL_MS) || 400))
  const state = { child: null, pid: 0, stopping: false, retries: 0, startedAt: 0, timer: null, lastError: '' }
  const launch = () => {
    if (state.stopping) return
    let child
    try {
      child = spawn(cpuGuardExePath(), ['--root', String(rootPid), '--anchor', String(process.pid), '--interval', String(interval), '--pause-file', cpuGuardPauseFile()], {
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
      if (child.stdout) {
        readline.createInterface({ input: child.stdout }).on('line', (line) => {
          try { log(String(line).slice(0, 1200)) } catch {}
        })
      }
      if (child.stderr) child.stderr.on('data', (d) => {
        const s = String(d).replace(/\s+/g, ' ').trim().slice(0, 240)
        if (s) log(`stderr ${s}`)
      })
    } catch {}
    child.on('error', (e) => {
      state.lastError = String(e?.message ?? e).slice(0, 160)
      log(`child-error ${state.lastError}`)
    })
    child.on('exit', (code, signal) => {
      if (state.child === child) { state.child = null; state.pid = 0 }
      log(`exit code=${String(code)} signal=${String(signal ?? '')} stopping=${state.stopping ? 1 : 0}`)
      if (state.stopping) return
      // helper 自己在 finally 里恢复；若被外部强杀，新实例会把树恢复后再接管。
      // 连续失败时不狂重启：1s、2s、4s、8s，最多 4 次；之后交给用户重启/排查。
      // 运行足够久后再退出不算“连续失败”，重置退避；否则偶发崩溃跨天累积也会耗尽重启额度。
      if (Date.now() - state.startedAt >= 30000) state.retries = 0
      if (state.retries >= 4) { log('gave-up retries=4（不再自动拉起；当前亲和性以下次恢复为准）'); return }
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

/** 仅测试/诊断：停止当前模块单例；生产不调用。 */
export function stopCpuGovernorForTest() {
  if (!active) return false
  const s = active
  active = null
  s.stopping = true
  if (s.timer) clearTimeout(s.timer)
  try { s.child?.kill() } catch {}
  return true
}
