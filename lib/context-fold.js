/**
 * 长任务加强：在模型请求发出前调整上下文权重（DSH 侧骨架）。
 *
 * 为什么能在这里动手：billion-context 已验证 DSH 提供 `ctx.inject(["llm"])`
 * + `ctx.on("llm/stream", (options, next) => …)`。`options.messages` 是 wire 格式
 * 的请求体，在宿主 deep-frozen 之前就能拦到 —— 这就是 OC 的 context hook 在 DSH 的对应物。
 *
 * 设计约束（踩过的坑，别改）：
 *   ① 绝不改顶层 `inject = [...]`：本插件挂在 agent preset 里，
 *      声明不存在的服务会让整个 apply 永远 PENDING，九条闸门全没。
 *      必须走动态 `ctx.inject()`，服务到齐才注册，没有就安静跳过。
 *   ② 绝不自己动 `globalThis.fetch`：billion-context 会守护它并自动重链，
 *      两边抢 fetch 会让模型流量丢。只走 llm/stream 事件。
 *   ③ 同一份历史必须折出逐字节一致的结果，否则前缀缓存反复作废（实测 30 倍代价）。
 *      幂等是这条链路的命，不是优化项。
 *
 * 本文件的定位：`llm/stream` 侧的**观测与统计**（开关、计数、日志、归属声明）。
 * 真正的折叠判据（轮龄/可重获/思考区/入参）实现在 `proxy-fold.js` 的 `foldBody()`，
 * 因为那条路能改「线上格式」；本文件不重复实现，也不该被当成待开发的骨架
 * ——它本来就不做折叠。（2026-11-25 更正：旧注释写"下一阶段接进来，见 TODO"，与事实不符）
 */

import { createHash } from 'node:crypto';

/** 归属标记：表明这条消息的改动由本插件负责，避免和别的上下文插件互相覆盖。 */
const OWNER_TAG = 'hc-fold';

/** 服务名：llm 到齐才注入，缺了不影响其它功能。 */
const LLM_SERVICE = 'llm';
const STREAM_EVENT = 'llm/stream';

/**
 * 模块级单例守卫：preset 里同一插件会挂载多个实例，
 * 只允许第一个拿到 llm 的实例注册事件，避免同一请求被折两次。
 */
let STREAM_OWNER = null;

/**
 * 默认配置骨架。真正的开关会在 core.js 的 Config 里声明并透传进来。
 * enabled=false 时事件照常放行（next()），不产生任何改动。
 */
export const DEFAULT_FOLD_CONFIG = Object.freeze({
  enabled: false,      // 骨架阶段默认关：等判据接进来、实测通过再开
  minChars: 2000,      // 小于这个的整段不动（占位，等判据）
  logEvery: 0,         // 0 = 只记统计不逐条打日志
});

/**
 * 幂等占位的统计。累计在本进程内，重启归零，只用于自证"有没有动过"。
 */
const STATS = {
  seen: 0,
  changed: 0,
  skippedAlready: 0,
  skippedNoSession: 0,
  lastSig: '',
};

/** 取当前请求的稳定 session id。Go 网关也要求 x-opencode-session，同一个 id 复用。 */
function sessionIdOf(options) {
  const sid = options?.sessionId;
  return typeof sid === 'string' && sid.length > 0 ? sid : '';
}

/**
 * 给请求算一个稳定签名（同一历史 → 同一签名）。
 * 骨架阶段只算，不改。接判据后用它比对"这轮和上一轮折出来是否逐字节一致"。
 */
function signatureOf(messages) {
  if (!Array.isArray(messages)) return '';
  let acc = '';
  for (const m of messages) {
    const role = typeof m?.role === 'string' ? m.role : '';
    const parts = Array.isArray(m?.content) ? m.content : [];
    for (const p of parts) {
      const t = typeof p?.text === 'string' ? p.text : '';
      if (t.length === 0) continue;
      // 只取长度和首尾各 24 字：够认出同一段，又不会把签名本身撑大。
      acc += `${role}:${t.length}:${t.slice(0, 24)}|${t.slice(-24)};`;
    }
  }
  // 签名只进日志/统计，不进请求。
  return createHash('sha256').update(acc).digest('hex').slice(0, 16);
}

/**
 * 注册 llm/stream 钩子。
 *
 * @param {object} ctx Cordis 上下文
 * @param {object} config 本插件配置（core.js Config 的实例）
 * @param {function} recordBoot 启动记录器（写 boot.log）
 * @returns {boolean} 是否真的注册上了
 */
export function registerContextFold(ctx, config, recordBoot = () => {}) {
  if (config?.enabled !== true) {
    recordBoot('context-fold', 'skipped（enabled=false，骨架阶段默认关）');
    return false;
  }
  if (STREAM_OWNER !== null) {
    recordBoot('context-fold', 'skipped（已有实例注册）');
    return false;
  }
  // 两道门禁：缺 inject 或缺 on，都安静跳过，绝不影响九条闸门。
  if (typeof ctx?.inject !== 'function' || typeof ctx?.on !== 'function') {
    recordBoot('context-fold', 'skipped（本上下文没有 inject/on；按设计只有部分实例有）');
    return false;
  }

  const onEvent = ctx.on.bind(ctx);
  try {
    ctx.inject([LLM_SERVICE], (scoped) => {
      if (STREAM_OWNER !== null) return;
      try {
        onEvent(STREAM_EVENT, (options, next) => {
          const sid = sessionIdOf(options);
          if (sid === '') {
            STATS.skippedNoSession += 1;
            return next();
          }
          STATS.seen += 1;

          const messages = options?.messages;
          const sig = signatureOf(messages);
          // 骨架阶段：只记录签名，不碰 messages。
          // 接判据后：sig 与 STATS.lastSig 比对，验证幂等；再决定是否改。
          if (sig === STATS.lastSig) STATS.skippedAlready += 1;
          STATS.lastSig = sig;

          if (config.logEvery > 0 && STATS.seen % config.logEvery === 0) {
            ctx.logger?.('hard-constraints')?.info?.(
              '[长任务加强·骨架] 已观察 %d 次请求，session=%s，sig=%s，实际改动=%d',
              STATS.seen, sid.slice(0, 12), sig, STATS.changed,
            );
          }
          return next();
        });
        STREAM_OWNER = scoped;
        recordBoot('context-fold', `registered (${STREAM_EVENT}, owner=${OWNER_TAG})`);
      } catch (error) {
        recordBoot('context-fold', `FAILED: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  } catch (error) {
    recordBoot('context-fold', `skipped（inject 调用失败：${error instanceof Error ? error.message : String(error)}）`);
    return false;
  }
  return true;
}

/** 供自查工具/测试读取的统计快照（只读副本）。 */
export function foldStats() {
  return { ...STATS };
}

/**
 * 记录"最近活跃的会话"。
 *
 * 设置页是全局面板，它不知道用户正在看哪个对话；宿主也没把 sessionId 交给
 * `settings.section` 的组件。所以由模型请求这一侧把 sessionId 记下来，
 * 设置页读它 —— 这就是"当前打开的会话"的近似。只记变化，不刷盘。
 *
 * 这条**不受 contextFold 开关影响**：关掉折叠也照样要知道当前会话。
 *
 * @param {object} ctx
 * @param {(sessionId: string) => void} onSession 仅在 id 变化时回调
 * @returns {boolean}
 */
let TAP_OWNER = null;
export function registerSessionTap(ctx, onSession) {
  if (TAP_OWNER !== null) return false;
  if (typeof ctx?.inject !== 'function' || typeof ctx?.on !== 'function') return false;
  const onEvent = ctx.on.bind(ctx);
  try {
    ctx.inject([LLM_SERVICE], () => {
      if (TAP_OWNER !== null) return;
      try {
        let last = '';
        onEvent(STREAM_EVENT, (options, next) => {
          const sid = sessionIdOf(options);
          if (sid !== '' && sid !== last) {
            last = sid;
            try {
              onSession(sid);
            } catch {
              /* 记录失败不能影响对话 */
            }
          }
          return next();
        });
        TAP_OWNER = {};
      } catch {
        /* 注册失败就算了，设置页会显示"没有活跃会话" */
      }
    });
  } catch {
    return false;
  }
  return true;
}

/** 仅供测试重置单例与统计。生产代码不要调。 */
export function resetFoldForTest() {
  STREAM_OWNER = null;
  STATS.seen = 0;
  STATS.changed = 0;
  STATS.skippedAlready = 0;
  STATS.skippedNoSession = 0;
  STATS.lastSig = '';
}
