/**
 * 宿主侧原生提醒音（2026-12-21，第二版）。
 *
 * DSH Desktop 的托盘隐藏/最小化会让窗口进入后台：主进程创建 BrowserWindow 时没有关闭
 * 默认的 backgroundThrottling，页面里的轮询与 Audio.play 可能等到回前台才执行。
 * 提醒音因此由插件宿主进程直接启动随包的 `assets/bin/DhcSoundPlayer.exe`：
 * 它对默认音频输出调用 winmm.PlaySoundW（SND_ASYNC），在隐藏子进程里保持约2.5秒
 * 让随包 WAV 播完再退出。不依赖窗口可见性、页面定时器、PowerShell 或浏览器自动播放。
 *
 * 为什么不用上一版的 PowerShell + .NET SoundPlayer.PlaySync：2026-12-21 真机托盘提问时
 * 宿主能启动 powershell.exe，但 PlaySync 15 秒未返回，被超时杀掉，用户完全没听到；
 * 改成直接调用 winmm 的固定小程序，启动和阻塞面都更小。
 *
 * 一次只播一个，后来的排队；失败只记日志，不影响宿主事件、邮件或问题回答。
 * Windows 且随包 exe 存在时默认接管；DHC_SOUND_PLAYER=client 或非 Windows 退回旧页面播放。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultTaskEndSoundPath, defaultAskSoundPath } from './task-end-sound.js';

export const SOUND_PLAYER_ENV = 'DHC_SOUND_PLAYER';
export const NATIVE_SOUND_TIMEOUT_MS = 15000;
const MAX_PENDING = 16;
const MAX_STDERR = 4096;

/** 随包原生播放器的固定位置。 */
export function defaultNativeSoundPlayerPath() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'bin', 'DhcSoundPlayer.exe');
}

function oneLine(value, max = 240) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * @param {object} [opts]
 * @param {NodeJS.Platform} [opts.platform]
 * @param {Record<string, string | undefined>} [opts.env]
 * @param {string} [opts.playerPath] 原生播放器位置（测试可注入）
 * @param {typeof spawn} [opts.spawnImpl]
 * @param {typeof existsSync} [opts.exists]
 * @param {string} [opts.taskPath]
 * @param {string} [opts.askPath]
 * @param {() => number} [opts.now]
 * @param {(line: string) => void} [opts.log]
 * @param {number} [opts.timeoutMs]
 */
export function createNativeSoundPlayer(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const spawnImpl = opts.spawnImpl ?? spawn;
  const exists = opts.exists ?? existsSync;
  const taskPath = opts.taskPath ?? defaultTaskEndSoundPath();
  const askPath = opts.askPath ?? defaultAskSoundPath();
  const playerPath = opts.playerPath ?? defaultNativeSoundPlayerPath();
  const now = opts.now ?? (() => Date.now());
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : NATIVE_SOUND_TIMEOUT_MS;
  const preference = String(env?.[SOUND_PLAYER_ENV] ?? '').trim().toLowerCase();
  const ownsPlayback = platform === 'win32'
    && preference !== 'client'
    && typeof playerPath === 'string' && playerPath !== ''
    && exists(playerPath);

  const queue = [];
  let active = null;
  let nextId = 1;
  let stopped = false;
  const stats = { started: 0, ok: 0, failed: 0, dropped: 0 };
  const safeLog = (line) => {
    try { log(line); } catch { /* 日志失败绝不影响播放或宿主 */ }
  };

  const settle = (job, outcome, detail) => {
    if (job.settled) return;
    job.settled = true;
    if (job.timer !== undefined) clearTimeout(job.timer);
    if (active === job) active = null;
    if (outcome === 'ok') stats.ok += 1;
    else stats.failed += 1;
    const elapsed = Math.max(0, now() - job.startedAt);
    safeLog(`${outcome} id=${job.id} kind=${job.kind} ${detail} elapsedMs=${elapsed}`.trim());
    if (!stopped) pump();
  };

  const pump = () => {
    if (!ownsPlayback || stopped || active !== null) return;
    const job = queue.shift();
    if (job === undefined) return;
    active = job;
    job.startedAt = now();
    let child;
    try {
      child = spawnImpl(playerPath, [job.file], {
        env: { ...env },
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      safeLog(`failed id=${job.id} kind=${job.kind} reason=spawn-throw message=${JSON.stringify(oneLine(message))} elapsedMs=0`);
      stats.failed += 1;
      job.settled = true;
      active = null;
      pump();
      return;
    }
    job.child = child;
    stats.started += 1;
    safeLog(`start id=${job.id} kind=${job.kind}${job.sid ? ` sid=${job.sid}` : ''} pid=${child?.pid ?? 'unknown'}`);
    let stderr = '';
    try {
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on?.('data', (chunk) => {
        if (stderr.length < MAX_STDERR) stderr = (stderr + String(chunk)).slice(0, MAX_STDERR);
      });
    } catch { /* 诊断输出收不到不影响播放 */ }
    const diagnosis = () => {
      const tail = oneLine(stderr, 200);
      return tail === '' ? '' : ` stderr=${JSON.stringify(tail)}`;
    };
    try {
      // 'close' 在进程退出且 stderr 流关闭之后才发，失败时能把播放器的 stage 一并记下。
      child.once('error', (error) => {
        const message = error instanceof Error ? error.message : String(error);
        settle(job, 'failed', `reason=spawn-error message=${JSON.stringify(oneLine(message))}`);
      });
      child.once('close', (code, signal) => {
        if (code === 0 && (signal === null || signal === undefined)) {
          settle(job, 'ok', 'code=0');
          return;
        }
        settle(job, 'failed', `code=${code === null || code === undefined ? 'null' : code} signal=${signal ?? 'none'}${diagnosis()}`);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      settle(job, 'failed', `reason=listener-error message=${JSON.stringify(oneLine(message))}`);
      return;
    }
    job.timer = setTimeout(() => {
      try { child.kill?.(); } catch { /* 超时强收失败不抛 */ }
      settle(job, 'failed', `reason=timeout${diagnosis()}`);
    }, timeoutMs);
    try { job.timer.unref?.(); } catch { /* 定时器清理可选 */ }
  };

  return {
    /** 宿主真的接管发声时为 true；路由把它告诉页面，页面据此只更新基线、不重复播。 */
    ownsPlayback,
    backend: ownsPlayback ? 'winmm-PlaySoundW' : 'renderer-fallback',
    /**
     * 把一条已放行的提醒交给宿主播放器。只入队、立即返回，绝不等待音频。
     * @param {'task-end' | 'question'} kind
     * @param {{ sid?: string }} [info]
     * @returns {{ accepted: boolean, id?: number, reason?: string }}
     */
    play(kind, info = {}) {
      if (!ownsPlayback) return { accepted: false, reason: 'disabled' };
      if (kind !== 'task-end' && kind !== 'question') return { accepted: false, reason: 'unknown-kind' };
      if (stopped) return { accepted: false, reason: 'stopped' };
      const file = kind === 'question' ? askPath : taskPath;
      if (!exists(file)) {
        stats.dropped += 1;
        safeLog(`dropped kind=${kind} reason=asset-missing`);
        return { accepted: false, reason: 'asset-missing' };
      }
      if (queue.length >= MAX_PENDING) {
        stats.dropped += 1;
        safeLog(`dropped kind=${kind} reason=queue-full pending=${queue.length}`);
        return { accepted: false, reason: 'queue-full' };
      }
      const rawSid = typeof info?.sid === 'string' ? info.sid : '';
      const job = { id: nextId++, kind, file, sid: rawSid.slice(-8), settled: false, timer: undefined, startedAt: 0, child: undefined };
      queue.push(job);
      const ahead = queue.length - 1 + (active === null ? 0 : 1);
      if (ahead > 0) safeLog(`queued id=${job.id} kind=${kind} ahead=${ahead}`);
      pump();
      return { accepted: true, id: job.id };
    },
    /** 诊断快照（不暴露文件路径）。 */
    status() {
      return {
        ownsPlayback,
        stopped,
        active: active === null ? null : { id: active.id, kind: active.kind },
        pending: queue.length,
        ...stats,
      };
    },
    /** 只供卸载/测试清理：停止后续播放，不抛。 */
    shutdown() {
      stopped = true;
      queue.length = 0;
      if (active !== null) {
        if (active.timer !== undefined) clearTimeout(active.timer);
        active.settled = true;
        try { active.child?.kill?.(); } catch { /* 忽略 */ }
        active = null;
      }
    },
  };
}
