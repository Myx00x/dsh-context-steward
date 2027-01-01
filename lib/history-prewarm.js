/**
 * 历史会话空闲预加载（2026-12-21 用户要求）。
 *
 * DSH 的冷会话第一次打开时，Host 要把整份 zstd JSONL 解压、校验、建投影，再从完整
 * 事件数组切尾页（详见 07.19）。本模块只做「提前付这份成本」，不替换 DSH 的读取、
 * 不生成假会话，也不预加载当前活着/正在看的会话：
 *
 *   · 页面报告左侧栏实际显示的行：workspace（含 aria-expanded）与 session，保持 DOM 顺序；
 *   · 派生顺序：先所有已展开工作区的第 1 条，再所有已展开工作区的其余条目；折叠组不碰；
 *   · CPU 总体占用 >50% 时不启动；加载中升过阈值就 abort；页面键鼠/滚轮操作后短暂让路；
 *   · 一次只加载一个，使用宿主公开的 ctx.sessionQuery.observeSession（完整投影）；
 *   · 成功后保留 observation.lease，把 prepared 条目钉在 DSH 的冷缓存里；上限之外的会话
 *     不挤掉已经热好的。条目离开计划、变成 live 或插件卸载时释放 lease。
 *
 * 这里没有改 DSH 本体：observeSession 仍运行在 Host 进程里，CPU 采样只是准入/让路策略，
 * 不是给线程绑核。宿主公开 API 缺席或数据损坏只记一行，绝不影响正常对话。
 */

import os from 'node:os';

export const HISTORY_PREWARM_ROUTE = '/dsh-context-steward-prewarm';
export const HISTORY_PREWARM_DEFAULT_BUSY_PCT = 50;
export const HISTORY_PREWARM_DEFAULT_MAX_ENTRIES = 12;
export const HISTORY_PREWARM_DEFAULT_MAX_SOURCE_BYTES = 192 * 1024 * 1024;

const SID_RE = /^session-[A-Za-z0-9-]{4,120}$/;

/** 只接受会话侧边栏会给出的普通 Session id；其他 input 当成杂音。 */
export function normalizeHistorySessionId(value) {
  if (typeof value !== 'string') return '';
  const sid = value.trim();
  return SID_RE.test(sid) ? sid : '';
}

/**
 * 把左侧栏扁平行解析成「展开工作区的会话」以及两遍优先序。
 * session 行归属于它上方最近的 workspace 行；没有 workspace 的行（例如扁平搜索列表）
 * 不属于任何展开工作区，直接忽略。workspace 的折叠只认显式 expanded === true。
 * 默认当前会话仍占它所在工作区的第 1 条位置，调度器之后再过滤——否则当前会话排第一时，
 * 会把同组第二条错误地提到「所有工作区首条」之前。
 */
export function deriveHistoryPrewarmPlan(input) {
  const rows = input && Array.isArray(input.rows) ? input.rows.slice(0, 2000) : [];
  const groups = [];
  let current = null;
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.kind === 'workspace') {
      current = { expanded: raw.expanded === true, sessions: [] };
      groups.push(current);
      continue;
    }
    if (raw.kind !== 'session' || current === null) continue;
    const sid = normalizeHistorySessionId(raw.id);
    if (sid === '') continue;
    current.sessions.push(sid);
  }
  const expanded = groups.filter(group => group.expanded && group.sessions.length > 0);
  const ordered = [];
  const seen = new Set();
  const add = (sid) => {
    if (seen.has(sid)) return;
    seen.add(sid);
    ordered.push(sid);
  };
  // 第一遍：每个展开工作区只取显示顺序上的第一条。
  for (const group of expanded) add(group.sessions[0]);
  // 第二遍：同一批展开工作区，再按从上到下的顺序补上各自剩余条目。
  for (const group of expanded) {
    for (let i = 1; i < group.sessions.length; i += 1) add(group.sessions[i]);
  }
  return {
    ordered,
    expandedGroups: expanded.length,
    visibleSessions: groups.reduce((sum, group) => sum + group.sessions.length, 0),
  };
}

function captureCpuTimes(cpus) {
  const cores = [];
  let idle = 0;
  let total = 0;
  for (const core of Array.isArray(cpus) ? cpus : []) {
    const t = core && core.times;
    if (!t) continue;
    let coreTotal = 0;
    let coreIdle = 0;
    for (const key of ['user', 'nice', 'sys', 'irq', 'idle']) {
      const value = Number(t[key]);
      if (!Number.isFinite(value) || value < 0) continue;
      coreTotal += value;
      if (key === 'idle') coreIdle += value;
    }
    if (coreTotal <= 0) continue;
    cores.push({ idle: coreIdle, total: coreTotal });
    idle += coreIdle;
    total += coreTotal;
  }
  return { cores, idle, total };
}

/**
 * 跨平台用户态 CPU 采样器（Windows 的 os.cpus 同样给出各逻辑核累计档位）。
 * 第一次 sample() 只建基线返回 null；之后返回两次采样间的总体 busyPct。
 */
export function createCpuPressureSampler(options = {}) {
  const cpus = typeof options.cpus === 'function' ? options.cpus : () => os.cpus();
  let previous = null;
  return {
    sample() {
      let current;
      try {
        current = captureCpuTimes(cpus());
      } catch {
        return null;
      }
      if (current.total <= 0 || current.cores.length === 0) return null;
      if (previous === null) {
        previous = current;
        return null;
      }
      const totalDelta = current.total - previous.total;
      const idleDelta = current.idle - previous.idle;
      const coreCount = Math.min(previous.cores.length, current.cores.length);
      let busyDelta = 0;
      let idleCores = 0;
      for (let i = 0; i < coreCount; i += 1) {
        const coreTotal = current.cores[i].total - previous.cores[i].total;
        const coreIdle = current.cores[i].idle - previous.cores[i].idle;
        const coreBusy = coreTotal - coreIdle;
        if (coreTotal > 0) {
          busyDelta += coreBusy;
          if (coreBusy / coreTotal <= 0.5) idleCores += 1;
        }
      }
      previous = current;
      if (totalDelta <= 0 || idleDelta < 0) return null;
      const busyPct = Math.max(0, Math.min(100, (busyDelta / totalDelta) * 100));
      return {
        busyPct: Math.round(busyPct * 100) / 100,
        logicalCpus: current.cores.length,
        idleCores,
      };
    },
  };
}

function errorText(error) {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/**
 * 预加载状态机。只通过注入的 measure/prefetch/isLive 接触宿主，便于离线完整回归。
 * 串行执行：保证严格按优先序，同时只给系统增加一份预加载负担。
 */
export function createHistoryPrewarmController(options = {}) {
  const {
    measure = async () => ({}),
    prefetch,
    verifyReuse = null,
    activate = null,
    isLive = () => false,
    sampler = createCpuPressureSampler(),
    now = () => Date.now(),
    log = () => {},
    memory = () => process.memoryUsage().rss,
    busyThresholdPct = HISTORY_PREWARM_DEFAULT_BUSY_PCT,
    maxEntries = HISTORY_PREWARM_DEFAULT_MAX_ENTRIES,
    maxSourceBytes = HISTORY_PREWARM_DEFAULT_MAX_SOURCE_BYTES,
    // 2026-12-22：实测 127MB/16万事件的会话被旧 64MiB 上限挡在 prepared，
    // 点开时 DSH 仍要带写锁重读一遍，5 秒后才 live；而且 prepared 的完整事件数组
    // 比 live 会话更占内存。可见展开区的会话应尽量一次晋升完，别留在“半热”状态。
    maxActivated = 12,
    maxActivateSourceBytes = 256 * 1024 * 1024,
    maxActivateTotalBytes = 384 * 1024 * 1024,
    tickMs = 250,
    blockedPollMs = 1000,
    queueDelayMs = 25,
    userHoldMs = 1600,
    failedCooldownMs = 30000,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  } = options;
  if (typeof prefetch !== 'function') throw new Error('history-prewarm requires prefetch');

  const entries = new Map();
  const failed = new Map();
  const skipped = new Map();
  let running = false;
  let stopped = false;
  let timer = null;
  let plan = { ready: false, currentSid: '', ordered: [], desired: [], receivedAt: 0 };
  let pagePaused = false;
  let planSignature = '';
  let planGeneration = 0;
  let active = null;
  let lastBusyPct = null;
  let lastCpu = null;
  let userActiveUntil = 0;
  let pause = 'idle';
  let pauseDetail = '';
  let timerDueAt = 0;
  let totalWarmed = 0;
  let totalReleased = 0;
  let totalFailed = 0;
  let totalSkipped = 0;
  let totalActivated = 0;
  let activatedSourceBytes = 0;
  const activationSkipLogged = new Set();
  const activationRetryAfter = new Map();
  let revalidating = false;
  let lastRevalidateAt = 0;

  const safeLog = (line) => {
    try { log(line); } catch { /* 日志失败绝不掺进调度 */ }
  };
  const isLiveNow = (sid) => {
    try { return isLive(sid) === true; } catch { return false; }
  };
  const heldBytes = () => {
    let sum = 0;
    for (const entry of entries.values()) sum += Number(entry.sizeBytes) || 0;
    return sum;
  };
  const rssMB = () => {
    try {
      const value = Number(memory());
      return Number.isFinite(value) && value > 0 ? Math.round(value / 1048576) : 0;
    } catch { return 0; }
  };
  const disposeObservation = (observation) => {
    try {
      if (observation && typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]();
    } catch { /* 释放回调不允许打断下一项 */ }
  };
  const setPause = (reason, detail = '') => {
    const changed = reason !== pause;
    pause = reason;
    pauseDetail = detail;
    if (changed) safeLog(`pause=${reason}${detail === '' ? '' : ' ' + detail}`);
  };
  const abortActive = (reason) => {
    if (active === null || active.abortReason !== '') return;
    active.abortReason = reason;
    try { active.controller.abort(reason); } catch { /* 忽略 */ }
  };
  const releaseEntry = (sid, reason) => {
    const entry = entries.get(sid);
    if (entry === undefined) return false;
    entries.delete(sid);
    disposeObservation(entry.observation);
    // 压缩源预算腾出来了：先前因 source-budget 跳过的项必须在下一拍按原优先级重试。
    for (const [otherSid, skip] of [...skipped]) {
      if (skip && skip.reason === 'source-budget' && heldBytes() + skip.sizeBytes <= maxSourceBytes) {
        skipped.delete(otherSid);
      }
    }
    totalReleased += 1;
    safeLog(`released sid=${sid.slice(-8)} reason=${reason} held=${entries.size}`);
    return true;
  };

  // 心跳每 5 秒到一次；只对已经钉住的条目每 30 秒核对一次 revision。
  // 会话一旦在别处写入，旧 prepared 缓存不能继续当“热”留着，释放后按原优先级重读。
  const revalidateHeld = async () => {
    if (revalidating || entries.size === 0 || !running || stopped) return;
    revalidating = true;
    let releasedAny = false;
    try {
      for (const [sid, entry] of [...entries]) {
        if (stopped || !running || entries.get(sid) !== entry) continue;
        if (isLiveNow(sid)) {
          releasedAny = releaseEntry(sid, 'live') || releasedAny;
          continue;
        }
        let meta = null;
        try {
          meta = await measure(sid, { signal: undefined });
        } catch { continue; }
        if (stopped || !running || entries.get(sid) !== entry) continue;
        if (meta && meta.missing === true) {
          releasedAny = releaseEntry(sid, 'missing') || releasedAny;
          continue;
        }
        const revision = meta && meta.revision;
        if (revision !== undefined && entry.revision !== undefined && revision !== entry.revision) {
          releasedAny = releaseEntry(sid, 'revision-changed') || releasedAny;
        }
      }
    } finally {
      revalidating = false;
      if (releasedAny && running && !stopped) schedule(queueDelayMs);
    }
  };

  const hasUnfinishedDesired = () => {
    for (const sid of plan.desired) {
      if (entries.has(sid) || isLiveNow(sid) || skipped.has(sid)) continue;
      const failure = failed.get(sid);
      if (failure === undefined || now() >= failure.until) return true;
    }
    return false;
  };

  function cancelTimer() {
    if (timer !== null) {
      try { clearTimeoutImpl(timer); } catch { /* 忽略 */ }
      timer = null;
    }
    timerDueAt = 0;
  }

  function schedule(delay) {
    if (!running || stopped) return;
    const waitMs = Math.max(0, Number(delay) || 0);
    const dueAt = now() + waitMs;
    if (timer !== null) {
      // 旧定时器更早到就保留；新计划/完成后队列可以要求提前唤醒，不能被 30s 冷却或 1s 忙等拖住。
      if (timerDueAt > 0 && timerDueAt <= dueAt) return;
      cancelTimer();
    }
    timerDueAt = dueAt;
    timer = setTimeoutImpl(() => {
      timer = null;
      timerDueAt = 0;
      tick();
    }, waitMs);
  }

  function tick() {
    if (!running || stopped) return;
    // 已打开/已晋升为 live 的会话由 DSH 自己持有，不再占着我们的旧 prepared lease。
    for (const sid of [...entries.keys()]) {
      if (isLiveNow(sid)) releaseEntry(sid, 'live');
    }

    if (!plan.ready) {
      if (pagePaused) setPause('page-not-ready', `kept=${entries.size}`);
      else setPause('idle', 'no-candidates');
      return;
    }
    if (plan.desired.length === 0) {
      setPause('idle', 'no-candidates');
      return;
    }

    try {
      const sample = sampler && typeof sampler.sample === 'function' ? sampler.sample() : null;
      if (sample && Number.isFinite(sample.busyPct)) {
        lastBusyPct = sample.busyPct;
        lastCpu = sample;
      }
    } catch (error) {
      safeLog(`cpu-sample-error ${errorText(error)}`);
    }

    const busy = lastBusyPct !== null && lastBusyPct > busyThresholdPct;
    const userHolding = now() < userActiveUntil;
    let blocked = '';
    if (busy) blocked = 'cpu-busy';
    else if (lastBusyPct === null) blocked = 'cpu-sampling';
    else if (userHolding) blocked = 'user-active';
    if (blocked !== '') {
      if (active !== null) abortActive(blocked);
      setPause(blocked, blocked === 'cpu-busy'
        ? `busyPct=${lastBusyPct} thresholdPct=${busyThresholdPct}`
        : blocked === 'user-active' ? `holdMs=${Math.max(0, userActiveUntil - now())}` : '');
      if (blocked === 'cpu-sampling') schedule(tickMs);
      else if (blocked === 'user-active') schedule(Math.min(blockedPollMs, Math.max(1, userActiveUntil - now() + 25)));
      else schedule(blockedPollMs);
      return;
    }
    if (active !== null) {
      setPause('loading', `sid=${active.sid.slice(-8)} phase=${active.phase}`);
      schedule(tickMs);
      return;
    }
    // 预热完但上次因 CPU/手势中止没来得及晋升（或者晋升失败冷却已到）的条目，
    // 在空闲时补做，不重新读盘；预算耗尽/永久不适用会记入 activationSkipLogged，不刷日志。
    if (typeof activate === 'function') {
      for (let index = 0; index < plan.desired.length; index += 1) {
        const sid = plan.desired[index];
        const entry = entries.get(sid);
        if (entry === undefined || isLiveNow(sid) || activationSkipLogged.has(sid)) continue;
        if ((activationRetryAfter.get(sid) || 0) > now()) continue;
        const retryJob = {
          sid,
          index,
          sizeBytes: entry.sizeBytes,
          controller: new AbortController(),
          abortReason: '',
          phase: 'activate',
          startedAt: now(),
          done: null,
        };
        active = retryJob;
        retryJob.done = (async () => {
          try {
            await attemptActivation(retryJob);
          } catch (error) {
            safeLog(`activate-error sid=${sid.slice(-8)} ${errorText(error).slice(0, 140)}`);
          } finally {
            if (active === retryJob) active = null;
            if (running && !stopped) schedule(queueDelayMs);
          }
        })();
        schedule(tickMs);
        return;
      }
    }
    if (entries.size >= maxEntries) {
      setPause('capacity', `held=${entries.size} max=${maxEntries}`);
      // 槽位满时无需常驻轮询；下一次心跳/计划变更会清 live 项并重新排程。
      return;
    }

    let next = null;
    let waitingCooldown = false;
    let earliestRetryAt = 0;
    for (let index = 0; index < plan.desired.length; index += 1) {
      const sid = plan.desired[index];
      if (entries.has(sid) || isLiveNow(sid)) continue;
      const skip = skipped.get(sid);
      if (skip !== undefined) {
        if (skip.reason === 'source-budget' && heldBytes() + skip.sizeBytes <= maxSourceBytes) {
          skipped.delete(sid);
        } else {
          continue;
        }
      }
      const failure = failed.get(sid);
      if (failure !== undefined) {
        if (now() < failure.until) {
          waitingCooldown = true;
          if (earliestRetryAt === 0 || failure.until < earliestRetryAt) earliestRetryAt = failure.until;
          continue;
        }
        failed.delete(sid);
      }
      next = { sid, index };
      break;
    }
    if (next === null) {
      const allSettled = plan.desired.every(sid => entries.has(sid) || skipped.has(sid) || isLiveNow(sid));
      setPause(waitingCooldown ? 'retry-cooldown' : 'complete-or-limited', `held=${entries.size}/${maxEntries}`);
      if (waitingCooldown) schedule(Math.max(1, earliestRetryAt - now()));
      else if (!allSettled) schedule(blockedPollMs);
      else if (typeof activate === 'function') {
        let activationWaitAt = 0;
        for (const sid of plan.desired) {
          const retryAt = activationRetryAfter.get(sid) || 0;
          if (entries.has(sid) && !isLiveNow(sid) && !activationSkipLogged.has(sid) && retryAt > now()) {
            if (activationWaitAt === 0 || retryAt < activationWaitAt) activationWaitAt = retryAt;
          }
        }
        if (activationWaitAt > 0) schedule(Math.max(1, activationWaitAt - now()));
      }
      return;
    }
    startJob(next);
    schedule(tickMs);
  }

  // 预热成功后把会话晋升为 DSH 常驻 live Agent（打开一次后的真实路径）。
  // 可以被 startJob 立即调用，也可以由 tick 在 CPU/用户暂停结束后对仍钉住的条目重试。
  async function attemptActivation(job) {
    if (typeof activate !== 'function') return false;
    const entry = entries.get(job.sid);
    if (entry === undefined || isLiveNow(job.sid)) return false;
    if (!running || stopped || !plan.ready || !plan.desired.includes(job.sid)) return false;
    const retryAt = activationRetryAfter.get(job.sid) || 0;
    if (retryAt > now()) return false;
    if (activationSkipLogged.has(job.sid)) return false;
    if (totalActivated >= maxActivated) {
      activationSkipLogged.add(job.sid);
      safeLog(`activate-skip sid=${job.sid.slice(-8)} reason=count-budget activated=${totalActivated}/${maxActivated}`);
      return false;
    }
    if (job.sizeBytes > 0 && job.sizeBytes > maxActivateSourceBytes) {
      activationSkipLogged.add(job.sid);
      safeLog(`activate-skip sid=${job.sid.slice(-8)} reason=source-size sizeMB=${(job.sizeBytes / 1048576).toFixed(2)} maxMB=${Math.round(maxActivateSourceBytes / 1048576)}`);
      return false;
    }
    if (job.sizeBytes > 0 && activatedSourceBytes + job.sizeBytes > maxActivateTotalBytes) {
      activationSkipLogged.add(job.sid);
      safeLog(`activate-skip sid=${job.sid.slice(-8)} reason=source-budget activatedMB=${(activatedSourceBytes / 1048576).toFixed(2)} maxMB=${Math.round(maxActivateTotalBytes / 1048576)}`);
      return false;
    }
    if (job.controller.signal.aborted) return false;
    job.phase = 'activate';
    const activateStartedAt = now();
    safeLog(`activate-start sid=${job.sid.slice(-8)} rank=${job.index + 1} sizeMB=${(job.sizeBytes / 1048576).toFixed(2)} rssMB=${rssMB()}`);
    try {
      await activate(job.sid, { signal: job.controller.signal });
      if (isLiveNow(job.sid)) {
        totalActivated += 1;
        activatedSourceBytes += job.sizeBytes;
        releaseEntry(job.sid, 'activated');
        safeLog(`activated sid=${job.sid.slice(-8)} rank=${job.index + 1} elapsedMs=${Math.max(0, now() - activateStartedAt)} activated=${totalActivated}/${maxActivated} rssMB=${rssMB()}`);
        return true;
      }
      if (job.controller.signal.aborted) {
        safeLog(`activate-cancelled sid=${job.sid.slice(-8)} reason=${job.abortReason || 'aborted'} elapsedMs=${Math.max(0, now() - activateStartedAt)}`);
        return false;
      }
      activationRetryAfter.set(job.sid, now() + failedCooldownMs);
      safeLog(`activate-warn sid=${job.sid.slice(-8)} elapsedMs=${Math.max(0, now() - activateStartedAt)} reason=not-live`);
      return false;
    } catch (error) {
      if (job.controller.signal.aborted) {
        safeLog(`activate-cancelled sid=${job.sid.slice(-8)} reason=${job.abortReason || 'aborted'} elapsedMs=${Math.max(0, now() - activateStartedAt)}`);
        return false;
      }
      activationRetryAfter.set(job.sid, now() + failedCooldownMs);
      const code = error && typeof error.code === 'string' ? error.code : 'ACTIVATE_FAILED';
      safeLog(`activate-warn sid=${job.sid.slice(-8)} elapsedMs=${Math.max(0, now() - activateStartedAt)} code=${code} error=${errorText(error).slice(0, 140)}`);
      return false;
    } finally {
      job.phase = 'load';
    }
  }

  function startJob(candidate) {
    const job = {
      sid: candidate.sid,
      index: candidate.index,
      controller: new AbortController(),
      abortReason: '',
      phase: 'measure',
      sizeBytes: 0,
      startedAt: now(),
      done: null,
    };
    active = job;
    job.done = (async () => {
      let observation = null;
      let stored = false;
      try {
        let meta = {};
        try {
          meta = await measure(job.sid, { signal: job.controller.signal });
        } catch (error) {
          if (job.controller.signal.aborted) throw error;
          const code = error && typeof error.code === 'string' ? ` code=${error.code}` : '';
          const wrapped = new Error(`measure failed${code}: ${errorText(error)}`);
          wrapped.code = error && typeof error.code === 'string' ? error.code : 'MEASURE_FAILED';
          throw wrapped;
        }
        if (job.controller.signal.aborted) return;
        if (meta && (meta.missing === true || meta.error)) {
          const code = meta.error || 'MISSING';
          const error = new Error(`measure failed code=${code}`);
          error.code = code;
          throw error;
        }
        const size = Number(meta && meta.sizeBytes);
        job.sizeBytes = Number.isFinite(size) && size >= 0 ? size : 0;
        job.revision = meta && meta.revision !== undefined ? meta.revision : undefined;
        if (job.sizeBytes > 0 && heldBytes() + job.sizeBytes > maxSourceBytes) {
          skipped.set(job.sid, { reason: 'source-budget', sizeBytes: job.sizeBytes });
          totalSkipped += 1;
          safeLog(`skip sid=${job.sid.slice(-8)} rank=${job.index + 1} reason=source-budget sizeMB=${(job.sizeBytes / 1048576).toFixed(2)} heldMB=${(heldBytes() / 1048576).toFixed(2)} maxMB=${(maxSourceBytes / 1048576).toFixed(0)}`);
          return;
        }
        job.phase = 'load';
        safeLog(`start sid=${job.sid.slice(-8)} rank=${job.index + 1} sizeMB=${(job.sizeBytes / 1048576).toFixed(2)} busyPct=${lastBusyPct === null ? '?' : lastBusyPct} held=${entries.size}/${maxEntries}`);
        observation = await prefetch(job.sid, { signal: job.controller.signal });
        if (job.controller.signal.aborted) return;
        if (!plan.ready || !plan.desired.includes(job.sid)) {
          safeLog(`discard sid=${job.sid.slice(-8)} reason=plan-changed`);
          return;
        }
        if (isLiveNow(job.sid)) {
          safeLog(`discard sid=${job.sid.slice(-8)} reason=became-live`);
          return;
        }
        const elapsedMs = Math.max(0, now() - job.startedAt);
        let events = 0;
        try {
          // 只读长度，不复制事件；lease 一并保留，防止 DSH 默认 5 条 LRU 把它挤掉。
          events = observation && observation.events && Number.isFinite(observation.events.length)
            ? observation.events.length : 0;
        } catch { events = 0; }
        entries.set(job.sid, {
          sid: job.sid,
          observation,
          revision: observation && observation.revision !== undefined
            ? observation.revision
            : job.revision,
          sizeBytes: job.sizeBytes,
          events,
          elapsedMs,
          rank: job.index + 1,
          warmedAt: now(),
        });
        stored = true;
        totalWarmed += 1;
        safeLog(`warmed sid=${job.sid.slice(-8)} rank=${job.index + 1} elapsedMs=${elapsedMs} events=${events} sizeMB=${(job.sizeBytes / 1048576).toFixed(2)} held=${entries.size}/${maxEntries} heldMB=${(heldBytes() / 1048576).toFixed(2)} rssMB=${rssMB()}`);
        // 真实宿主里马上用同一个公开 observeSession 再取一次：命中 prepared 缓存应只需毫秒级。
        // 探针 lease 无论如何立即归还；验证失败只留痕，不影响已经钉好的主 lease。
        if (typeof verifyReuse === 'function' && job.controller.signal.aborted !== true && running && !stopped) {
          job.phase = 'verify';
          let probe = null;
          const verifyStartedAt = now();
          try {
            probe = await verifyReuse(job.sid, { signal: job.controller.signal });
            if (probe !== null && probe !== observation) {
              const reusedSource = typeof probe.source === 'string' && probe.source !== '' ? probe.source : 'unknown';
              if (!running || stopped || job.controller.signal.aborted) {
                safeLog(`verify-cancelled sid=${job.sid.slice(-8)} reason=${job.abortReason || 'stopped'}`);
              } else {
                safeLog(`verified sid=${job.sid.slice(-8)} reusedSource=${reusedSource} elapsedMs=${Math.max(0, now() - verifyStartedAt)}`);
              }
            }
          } catch (error) {
            const message = errorText(error).slice(0, 140);
            safeLog(`verify-warn sid=${job.sid.slice(-8)} elapsedMs=${Math.max(0, now() - verifyStartedAt)} error=${message}`);
          } finally {
            if (probe !== null && probe !== observation) disposeObservation(probe);
            job.phase = 'load';
          }
        }
        if (typeof activate === 'function' && job.controller.signal.aborted !== true) {
          await attemptActivation(job);
        }
      } catch (error) {
        if (job.abortReason !== '' || job.controller.signal.aborted) {
          safeLog(`cancelled sid=${job.sid.slice(-8)} phase=${job.phase} reason=${job.abortReason || 'aborted'} elapsedMs=${Math.max(0, now() - job.startedAt)}`);
        } else {
          const message = errorText(error).slice(0, 180);
          const code = error && typeof error.code === 'string' ? error.code : 'ERROR';
          failed.set(job.sid, { until: now() + failedCooldownMs, message, code });
          totalFailed += 1;
          safeLog(`failed sid=${job.sid.slice(-8)} phase=${job.phase} code=${code} elapsedMs=${Math.max(0, now() - job.startedAt)} error=${message}`);
        }
      } finally {
        if (observation !== null && !stored) disposeObservation(observation);
        if (active === job) active = null;
        if (running && !stopped) schedule(queueDelayMs);
      }
    })();
  }

  return {
    start() {
      if (running || stopped) return;
      running = true;
      safeLog(`started thresholdPct=${busyThresholdPct} maxHeld=${maxEntries} maxSourceMB=${Math.round(maxSourceBytes / 1048576)} tickMs=${tickMs}`);
      // 没收到页面计划前完全休眠；计划一到由 setPlan 排程。
      if (plan.ready) schedule(queueDelayMs);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      running = false;
      cancelTimer();
      abortActive('stopped');
      for (const sid of [...entries.keys()]) releaseEntry(sid, 'stopped');
      safeLog('stopped');
    },
    setPlan(payload) {
      if (stopped) return false;
      const validEnvelope = payload && typeof payload === 'object'
        && typeof payload.pageReady === 'boolean' && Array.isArray(payload.rows);
      if (!validEnvelope) {
        planGeneration += 1;
        abortActive('plan-invalid');
        for (const sid of [...entries.keys()]) releaseEntry(sid, 'plan-invalid');
        for (const sid of [...failed.keys()]) failed.delete(sid);
        for (const sid of [...skipped.keys()]) skipped.delete(sid);
        plan = { ready: false, currentSid: '', ordered: [], desired: [], receivedAt: now() };
        pagePaused = false;
        planSignature = '';
        cancelTimer();
        setPause('waiting-page', 'invalid-plan');
        return false;
      }
      const readyFlag = payload.pageReady === true;
      const rawCurrent = normalizeHistorySessionId(payload.currentSid);
      // 签名只用影响调度的字段；心跳 body 完全相同不重复记日志或重排。
      const signature = JSON.stringify([rawCurrent, payload.rows.map(row => row && row.kind === 'workspace'
        ? ['w', row.expanded === true]
        : row && row.kind === 'session' ? ['s', normalizeHistorySessionId(row.id)] : null)]);
      if (readyFlag && plan.ready && signature === planSignature) {
        plan.receivedAt = now();
        let released = false;
        for (const sid of [...entries.keys()]) {
          if (sid === rawCurrent || isLiveNow(sid)) released = releaseEntry(sid, isLiveNow(sid) ? 'live' : 'current') || released;
        }
        if (released || hasUnfinishedDesired()) schedule(queueDelayMs);
        if (now() - lastRevalidateAt >= 30000 && entries.size > 0) {
          lastRevalidateAt = now();
          revalidateHeld().catch(() => {});
        }
        return true;
      }
      planSignature = signature;
      planGeneration += 1;
      const derived = deriveHistoryPrewarmPlan(payload);
      const desired = derived.ordered.filter(sid => sid !== rawCurrent && !isLiveNow(sid));
      const nextSet = new Set(desired);
      // 折叠掉的工作区、变成当前的会话、已经 live 的会话：不再占缓存。
      for (const sid of [...entries.keys()]) {
        if (!nextSet.has(sid) || isLiveNow(sid)) releaseEntry(sid, isLiveNow(sid) ? 'live' : 'left-plan');
      }
      for (const sid of [...failed.keys()]) if (!nextSet.has(sid)) failed.delete(sid);
      for (const sid of [...skipped.keys()]) if (!nextSet.has(sid)) skipped.delete(sid);
      if (!readyFlag) {
        // 页面正在切换/重绘：先停手并保留仍在展开计划里的热项；绝不拿新计划在渲染高峰期开加载。
        plan = { ready: false, currentSid: rawCurrent, ordered: derived.ordered, desired, receivedAt: now() };
        pagePaused = true;
        if (active !== null) abortActive('page-not-ready');
        cancelTimer();
        setPause('page-not-ready', `kept=${entries.size}`);
        safeLog(`plan-paused seq=${planGeneration} groups=${derived.expandedGroups} visible=${derived.visibleSessions} current=${rawCurrent ? rawCurrent.slice(-8) : '-'} wanted=${desired.length} kept=${entries.size}`);
        return true;
      }
      pagePaused = false;
      plan = { ready: true, currentSid: rawCurrent, ordered: derived.ordered, desired, receivedAt: now() };
      lastRevalidateAt = now();
      if (active !== null) {
        const newIndex = desired.indexOf(active.sid);
        if (newIndex === -1) abortActive('left-plan');
        else {
          // 不能只比新旧下标：新项插到前面时，旧 active 的新下标反而更大。
          // 只要它前面出现了尚未预热的更高优先项，就中止它、先做新项。
          const jumped = desired.slice(0, newIndex).some(sid => !entries.has(sid) && !skipped.has(sid));
          active.index = newIndex;
          if (jumped) abortActive('reprioritized');
        }
      }
      safeLog(`plan seq=${planGeneration} groups=${derived.expandedGroups} visible=${derived.visibleSessions} current=${rawCurrent ? rawCurrent.slice(-8) : '-'} order=${derived.ordered.map(sid => sid.slice(-8)).join('>') || '(none)'} wanted=${desired.length}`);
      schedule(queueDelayMs);
      return true;
    },
    noteUserActivity(at) {
      const stamp = Number(at);
      if (!Number.isFinite(stamp) || stamp <= 0) return false;
      userActiveUntil = Math.max(userActiveUntil, stamp + userHoldMs);
      if (active !== null && !stopped) abortActive('user-active');
      return true;
    },
    /** 测试与诊断可直接推进一拍；运行时由内部定时器调用。 */
    tick,
    getState() {
      const held = [...entries.values()].map(entry => ({
        sid: entry.sid, rank: entry.rank, sizeBytes: entry.sizeBytes, events: entry.events,
        elapsedMs: entry.elapsedMs, warmedAt: entry.warmedAt,
      }));
      const states = {};
      for (const sid of plan.ordered) {
        states[sid] = sid === plan.currentSid ? 'current'
          : entries.has(sid) ? 'warmed'
            : skipped.has(sid) ? `skipped:${skipped.get(sid).reason}`
              : failed.has(sid) && now() < failed.get(sid).until ? `failed:${failed.get(sid).code}`
                : isLiveNow(sid) ? 'live'
                  : active !== null && active.sid === sid ? `loading:${active.phase}` : 'queued';
      }
      return {
        ok: true,
        running,
        stopped,
        ready: plan.ready,
        planSeq: planGeneration,
        currentSid: plan.currentSid,
        ordered: plan.ordered.slice(),
        desired: plan.desired.slice(),
        states,
        held,
        heldBytes: heldBytes(),
        heldEvents: held.reduce((sum, entry) => sum + entry.events, 0),
        maxEntries,
        maxSourceBytes,
        busyPct: lastBusyPct,
        thresholdPct: busyThresholdPct,
        idleCores: lastCpu && Number.isFinite(lastCpu.idleCores) ? lastCpu.idleCores : null,
        logicalCpus: lastCpu && Number.isFinite(lastCpu.logicalCpus) ? lastCpu.logicalCpus : null,
        pause,
        pauseDetail,
        timerArmed: timer !== null,
        timerDueMs: timer !== null ? Math.max(0, timerDueAt - now()) : null,
        userHoldMs: Math.max(0, userActiveUntil - now()),
        active: active === null ? null : {
          sid: active.sid, rank: active.index + 1, phase: active.phase,
          elapsedMs: Math.max(0, now() - active.startedAt), abortReason: active.abortReason,
        },
        totalWarmed,
        totalActivated,
        activatedSourceBytes,
        totalReleased,
        totalFailed,
        totalSkipped,
        rssMB: rssMB(),
      };
    },
  };
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', chunk => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBytes) {
        rejected = true;
        const error = new Error('body too large');
        error.code = 'BODY_TOO_LARGE';
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

const sendPrewarmJson = (res, status, payload, headOnly = false) => {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
  });
  res.end(headOnly ? undefined : text);
};

/** 挂本机路由：POST /plan、POST /activity、POST /hint、GET /state。 */
export function registerHistoryPrewarmRoutes(ctxOrServer, deps = {}) {
  const webServer = ctxOrServer?.webServer ?? ctxOrServer;
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    throw new Error('宿主没有提供 webServer 服务');
  }
  const { controller, log } = deps;
  if (!controller || typeof controller.setPlan !== 'function' || typeof controller.getState !== 'function') {
    throw new Error('registerHistoryPrewarmRoutes 需要 controller');
  }
  const safeLog = typeof log === 'function' ? log : () => {};
  const disposers = [];
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${HISTORY_PREWARM_ROUTE}/plan`,
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') {
          sendPrewarmJson(res, 405, { ok: false, error: 'POST only' });
          return;
        }
        const body = await readJsonBody(req, 128 * 1024);
        const accepted = controller.setPlan(body);
        const state = controller.getState();
        sendPrewarmJson(res, accepted ? 200 : 400, {
          ok: accepted, ready: state.ready, planSeq: state.planSeq, wanted: state.desired.length,
        });
      } catch (error) {
        sendPrewarmJson(res, error && error.code === 'BODY_TOO_LARGE' ? 413 : 400, {
          ok: false, error: errorText(error).slice(0, 160),
        });
      }
    },
  }));
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${HISTORY_PREWARM_ROUTE}/activity`,
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') {
          sendPrewarmJson(res, 405, { ok: false, error: 'POST only' });
          return;
        }
        const body = await readJsonBody(req, 4096);
        if (body && body.retainEvent && typeof body.retainEvent === 'object') {
          const event = body.retainEvent;
          safeLog(`client-retain ${event.phase === 'service-ready'
            ? 'service=ready'
            : `sid=${String(event.sid ?? '').slice(0, 16)} ok=${event.ok === true ? 1 : 0} ms=${Number(event.ms) || 0} owned=${Number(event.owned) || 0}${event.code ? ' code=' + String(event.code).slice(0, 40) : ''}`}`);
          sendPrewarmJson(res, 200, { ok: true });
          return;
        }
        const accepted = controller.noteUserActivity(body && body.at);
        sendPrewarmJson(res, accepted ? 200 : 400, { ok: accepted });
      } catch (error) {
        sendPrewarmJson(res, 400, { ok: false, error: errorText(error).slice(0, 160) });
      }
    },
  }));
  disposers.push(webServer.register({
    // 2026-12-30：侧栏「指针停在会话行上」→ 立刻预热这条会话（不等 plan 队列）。
    // 只做旁路：成功与否都由 host 侧预热函数自己记日志，这里永远回 200 {ok:true}，
    // 绝不因为失败让页面出提示（悬停只是机会主义优化）。
    kind: 'prefix',
    path: `${HISTORY_PREWARM_ROUTE}/hint`,
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') {
          sendPrewarmJson(res, 405, { ok: false, error: 'POST only' });
          return;
        }
        const body = await readJsonBody(req, 4096);
        const sid = normalizeHistorySessionId(body && (body.sid ?? body.sessionId));
        let accepted = false;
        if (sid !== '' && typeof deps.onHint === 'function') {
          try { accepted = deps.onHint(sid) === true; } catch { accepted = false; }
        }
        sendPrewarmJson(res, 200, { ok: true, accepted });
      } catch (error) {
        sendPrewarmJson(res, 400, { ok: false, error: errorText(error).slice(0, 160) });
      }
    },
  }));
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${HISTORY_PREWARM_ROUTE}/state`,
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendPrewarmJson(res, 405, { ok: false, error: 'GET only' });
          return;
        }
        sendPrewarmJson(res, 200, controller.getState(), req.method === 'HEAD');
      } catch (error) {
        sendPrewarmJson(res, 500, { ok: false, error: errorText(error).slice(0, 160) });
      }
    },
  }));
  safeLog(`routes registered ${HISTORY_PREWARM_ROUTE}/plan|activity|hint|state`);
  return disposers;
}
