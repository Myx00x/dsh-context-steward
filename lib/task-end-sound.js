/**
 * 任务结束提示音（2026-12-17 用户要求：只把 dsh-whale-widget 的音效并进来）。
 *
 * 为什么要有它：
 *   whale-widget 那颗「任务结束音」很好听，但它按自己的 `last-turn` seq 给**每一次** turn/end 都响——
 *   包括「这一轮里登记了重启、回复落地后宿主马上要被关掉」的那一次。用户听到响声以为任务完成了，
 *   其实紧接着弹窗重启，所以要求把这个音效搬进 hard-constraints，并且只在**没有登记重启**的
 *   任务结束时播放。鲸鱼挂件本体（气泡、余额、点按音效…）一样都不搬。
 *
 * 判定（2026-12-17 在 0.3.0-rc.3 上核对）：
 *   · 宿主每轮都 `session.append('turn/end', { turn, reason })`（dsh-agent-loop 的 finally），
 *     `session/event` 收得到 —— 触发点就放在这里；
 *   · 子代理的会话不算「任务完成」：`subagent/start`、`subagent/end` 带 `info.id`（whale 实测口径），
 *     再加上 session.header.origin === 'subagent' / parentSession（和本插件 isSubagentForPhase 同口径）；
 *   · 「登记了重启」只认**这个会话自己**：restart_dsh 登记成功时 noteRestartRegistered(sid) 打标记。
 *     `restart-pending.json` 是全局文件，只代表某个会话登记了；别的会话完成时不能拿它静音
 *     （2026-12-19 修正：A 登记重启后等 B 收尾，B 的提示音和邮件曾被 A 的全局 pending 吞掉）。
 *   · 只读 pending 有一处竞态：RESTART_TICK 判空闲用的是 turn-stopping（早于 turn/end），
 *     它可能在两者之间 `clearPending()`。所以标记挂在 sid 上：pending 还在时保留；被抢清后，
 *     该会话到达的 turn/end 仍被标记压住并消费。别的会话没有标记就照常响，没有全局宽限。
 *
 * 音效内容：现在 whale 设置里 taskEnd.sel = 'frag:cost_a' → 它包内 assets/cost-default.wav
 * （248876 字节 / 48kHz / 立体声 / 16bit PCM），已原样复制为 assets/task-end.wav。
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import nodePath from 'node:path';
import { canonicalSessionId } from './core.js';

/** 宿主 webServer 上的路由前缀（client.js 轮询同一个值）。 */
export const TASK_END_SOUND_ROUTE = '/dsh-context-steward-sound';

/** 本插件包内音效文件（lib/ 的上一级 assets/）。 */
export function defaultTaskEndSoundPath() {
  return nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'task-end.wav');
}

/**
 * 2026-12-20：询问用户提示音。原样复制自已禁用的 dsh-whale-widget（MIT）
 * `assets/ask-default.wav`；whale 的默认 question 绑定 `frag:ask_a` 就是这一份。
 * 与任务结束音分开计 seq，提问时绝不能顺带响「任务完成」。
 */
export function defaultAskSoundPath() {
  return nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'ask-user.wav');
}

/** 兼容旧接线/导出保留；重启开火不再设全局静音期（只静音登记会话，当前实现不读这个数）。 */
export const RESTART_SOUND_GRACE_MS = 60 * 1000;

/** 子代理会话集合上限（同 whale 的做法：满了丢一半旧记录，防长期运行无限涨）。 */
const SUBAGENT_IDS_MAX = 500;

/**
 * 任务结束音的「主机侧记账器」：只做判定与序号，不碰 HTTP、不碰音频字节。
 *
 * @param {object} [opts]
 * @param {() => boolean} [opts.isRestartPending] 此刻有没有生效中的重启登记（读 pending 文件；由 apply 注入）
 * @param {() => number} [opts.now]
 * @param {(line: string) => void} [opts.log]
 * @param {number} [opts.graceMs] 兼容旧调用保留；不参与静音判定
 * @param {(info: { sid: string, session?: object, event?: object }) => void} [opts.onComplete]
 *   真正放行一次「主对话自然结束」时同步回调（与 seq+1 完全同点）。邮件通知挂在这里，
 *   保证「响铃的条件」＝「发邮件的条件」；回调异常只记日志，绝不影响响铃。
 */
export function createTaskEndSoundTracker(opts = {}) {
  const {
    isRestartPending,
    now = () => Date.now(),
    log = () => {},
    onComplete,
  } = opts;

  /** 已经「响过」的次数。客户端只认它变大。 */
  let seq = 0;
  /** 最后一次放行的时间（给路由 /last 的 at 字段）。 */
  let lastAt = 0;
  /** 真正向用户提问的次数；与完成 seq 分开，互不冒充。 */
  let askSeq = 0;
  let lastAskAt = 0;
  /** 登记重启的会话（canonical sid → 登记时刻）：这次重启的 turn/end 不响。 */
  const markedSids = new Map();
  /** 已知子代理会话 id（canonical）。 */
  const subagentIds = new Set();

  const pendingNow = () => {
    try {
      return typeof isRestartPending === 'function' && isRestartPending() === true;
    } catch {
      return false;
    }
  };

  const isSubagentSession = (session, sid) => {
    if (sid !== '' && subagentIds.has(sid)) return true;
    const h = session?.header ?? session?.session?.header;
    if (h && typeof h === 'object') {
      if (h.origin === 'subagent') return true;
      if (h.parentSession !== undefined && h.parentSession !== null) return true;
    }
    if (session && typeof session === 'object') {
      if (session.origin === 'subagent') return true;
      if (session.parentSession !== undefined && session.parentSession !== null) return true;
    }
    return false;
  };

  return {
    /**
     * 记一个子代理会话（接 `subagent/start`、`subagent/end` 的 info）。
     * @param {{ id?: string, sessionId?: string } | null | undefined} info
     * @returns {boolean} 有没有记下
     */
    noteSubagent(info) {
      const raw = info && typeof info === 'object'
        ? (info.id ?? info.sessionId ?? info.session?.id)
        : '';
      const id = canonicalSessionId(typeof raw === 'string' ? raw : '');
      if (id === '') return false;
      if (!subagentIds.has(id)) {
        if (subagentIds.size >= SUBAGENT_IDS_MAX) {
          const keep = Array.from(subagentIds).slice(-Math.floor(SUBAGENT_IDS_MAX / 2));
          subagentIds.clear();
          for (const k of keep) subagentIds.add(k);
        }
        subagentIds.add(id);
      }
      return true;
    },

    /**
     * restart_dsh 登记成功时调用：给这个会话打上「本轮的结束音不响」标记。
     * @param {string} sid 会话 id（裸 uuid / session- 前缀都认）
     */
    noteRestartRegistered(sid) {
      const key = canonicalSessionId(typeof sid === 'string' ? sid : '');
      if (key === '') return false;
      markedSids.set(key, now());
      return true;
    },

    /** RESTART_TICK 真正开火（clearPending 前后）时调用；保留 API 与接线，不设全局静音。 */
    noteRestartFired() {
      return true;
    },

    /**
     * 宿主已把一道人工问题交给回答者且仍在等待用户时调用。
     * 不受 turn/end 的完成门控、也不受登记重启静音影响：提问不是完成，用户仍须听到。
     * @param {{ sid?: string }} [info]
     * @returns {number} 推进后的提问序号
     */
    noteUserQuestion(info = {}) {
      const key = canonicalSessionId(typeof info?.sid === 'string' ? info.sid : '');
      askSeq += 1;
      lastAskAt = now();
      log(`ask-armed seq=${askSeq} sid=${key.slice(-8) || '(none)'}`);
      return askSeq;
    },

    /**
     * 接宿主 `session/event`。
     *
     * @param {{ id?: string, header?: object } | null | undefined} session
     * @param {{ type?: string, data?: object } | null | undefined} event
     * @returns {boolean} 这一次是否真的把 seq +1（＝客户端该响）
     */
    noteSessionEvent(session, event) {
      try {
        const type = event && event.type;
        if (type !== 'turn/start' && type !== 'turn/end') return false;
        // turn/end 只是共同出口，不等于「做完了」。本插件中文硬闸的 cancel+followup 也是
        // aborted；用户点停止、门禁拒绝、模型报错、撞 token 上限同样是 turn/end。
        // 只有宿主明确标 completed 才响铃/发完成邮件；无 data.reason 是旧宿主兼容形状。
        if (type === 'turn/end' && event.data && Object.prototype.hasOwnProperty.call(event.data, 'reason')) {
          const reason = event.data.reason;
          const kind = reason && typeof reason === 'object' && !Array.isArray(reason) ? reason.kind : undefined;
          if (kind !== 'completed') {
            log(`skip-not-completed kind=${typeof kind === 'string' ? kind : '(invalid)'} sid=${canonicalSessionId(String(session?.id ?? session?.sessionId ?? '')).slice(-8) || '(none)'}`);
            return false;
          }
        }
        const rawId = session && typeof session === 'object' ? (session.id ?? session.sessionId) : '';
        const sid = canonicalSessionId(typeof rawId === 'string' ? rawId : '');
        if (isSubagentSession(session, sid)) return false;

        const t = now();
        const pending = pendingNow();
        if (type === 'turn/start') {
          // turn/start 不按全局 pending 给任何会话打标记：只认它自己登记时留下的标记。
          return false;
        }

        const marked = sid !== '' && markedSids.has(sid);
        if (marked) {
          // 标记只消费一次（这次 turn/end 已经替它静音了）；pending 仍有效时保留标记，
          // 万一 pending 清掉之后还有本会话的 turn/end，也能继续压住。
          if (marked && !pending) markedSids.delete(sid);
          log(`skip sid=${sid.slice(-8) || '(none)'} pending=${pending ? 1 : 0} mark=1`);
          return false;
        }

        // 没登记过重启的主会话自然收尾：哪怕别的会话有 pending，也必须响/发邮件。
        seq += 1;
        lastAt = t;
        log(`armed seq=${seq} sid=${sid.slice(-8) || '(none)'}`);
        if (typeof onComplete === 'function') {
          try {
            onComplete({ sid, session, event, at: t });
          } catch (error) {
            try { log(`onComplete error: ${error instanceof Error ? error.message : String(error)}`); } catch { /* 忽略 */ }
          }
        }
        return true;
      } catch (error) {
        // 音效失败绝不能影响宿主事件分发
        try { log(`error ${error instanceof Error ? error.message : String(error)}`); } catch { /* 忽略 */ }
        return false;
      }
    },

    /** 路由 `/last` 读它：`{ seq, at }`。 */
    snapshot() {
      return { seq, at: lastAt, askSeq, askAt: lastAskAt };
    },
  };
}

const replyJson = (res, status, payload, headOnly = false) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(headOnly ? undefined : JSON.stringify(payload));
};

/**
 * 挂任务结束音的两条本机路由：
 *   GET /dsh-context-steward-sound/last  → `{ ok, seq, at, askSeq, askAt, audioOwner }`
 *     `audioOwner=host`：2026-12-21 起宿主进程自己播（托盘/最小化仍响），页面只更新基线；
 *     `audioOwner=client`：宿主没接管（非 Windows / 显式回退），沿用页面轮询播放。
 *   GET /dsh-context-steward-sound/clip  → 任务结束音 WAV 字节
 *   GET /dsh-context-steward-sound/ask-clip → 询问用户提示音 WAV 字节
 *
 * 只认 GET/HEAD。路由由宿主 webServer 提供，只在本机监听 —— 和本插件其它小路由同一套做法。
 *
 * @param {{ webServer?: { register: Function }, register?: Function }} ctxOrServer
 * @param {{ tracker: ReturnType<typeof createTaskEndSoundTracker>, audioPath?: string, askAudioPath?: string, hostPlays?: boolean, log?: (line: string) => void }} deps
 * @returns {Function[]} 撤销函数
 */
export function registerTaskEndSoundRoutes(ctxOrServer, deps = {}) {
  const webServer = ctxOrServer?.webServer ?? ctxOrServer;
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    throw new Error('宿主没有提供 webServer 服务');
  }
  const { tracker, audioPath, askAudioPath, hostPlays, log } = deps;
  if (tracker === undefined || tracker === null || typeof tracker.snapshot !== 'function') {
    throw new Error('registerTaskEndSoundRoutes 需要 tracker');
  }
  const safeLog = typeof log === 'function' ? log : () => {};
  const audioOwner = hostPlays === true ? 'host' : 'client';
  const makeClip = (kind, explicitPath, defaultPath) => {
    const file = typeof explicitPath === 'string' && explicitPath !== '' ? explicitPath : defaultPath();
    let bytes;
    let tried = false;
    return () => {
      if (tried) return bytes;
      tried = true;
      try {
        if (existsSync(file)) {
          const read = readFileSync(file);
          if (read && read.length > 0) bytes = read;
        }
      } catch (error) {
        safeLog(`${kind} clip read failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (bytes === undefined) safeLog(`${kind} clip missing: ${file}`);
      return bytes;
    };
  };
  const loadAudio = makeClip('task-end', audioPath, defaultTaskEndSoundPath);
  const loadAskAudio = makeClip('ask', askAudioPath, defaultAskSoundPath);

  const disposers = [];
  // 一次性的连通证据（boot.log 里查得到）：客户端到底有没有来轮询、有没有真来取音频。
  // 只记第一次，免得每秒轮询把日志刷爆。
  let pollLogged = false;
  let clipServed = 0;
  let askClipServed = 0;

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${TASK_END_SOUND_ROUTE}/last`,
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          replyJson(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        if (!pollLogged && req.method === 'GET') {
          pollLogged = true;
          safeLog('first client poll /last');
        }
        const snap = tracker.snapshot();
        replyJson(res, 200, {
          ok: true, seq: Number(snap.seq) || 0, at: Number(snap.at) || 0,
          askSeq: Number(snap.askSeq) || 0, askAt: Number(snap.askAt) || 0,
          audioOwner,
        }, req.method === 'HEAD');
      } catch (error) {
        replyJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  }));

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${TASK_END_SOUND_ROUTE}/clip`,
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          replyJson(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const bytes = loadAudio();
        if (bytes === undefined) {
          replyJson(res, 404, { ok: false, error: 'task-end sound asset unavailable' });
          return;
        }
        if (req.method === 'GET') {
          clipServed += 1;
          if (clipServed === 1) safeLog(`first clip served bytes=${bytes.length}`);
        }
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': String(bytes.length),
          'cache-control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : bytes);
      } catch (error) {
        replyJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  }));

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${TASK_END_SOUND_ROUTE}/ask-clip`,
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          replyJson(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const bytes = loadAskAudio();
        if (bytes === undefined) {
          replyJson(res, 404, { ok: false, error: 'ask sound asset unavailable' });
          return;
        }
        if (req.method === 'GET') {
          askClipServed += 1;
          if (askClipServed === 1) safeLog(`first ask-clip served bytes=${bytes.length}`);
        }
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': String(bytes.length),
          'cache-control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : bytes);
      } catch (error) {
        replyJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  }));

  return disposers;
}
