/**
 * 长任务加强：本地透传代理（自持，不依赖任何第三方插件）。
 *
 * 为什么要有这一层：DSH 的 `llm/stream` 事件里 `options.messages` 是宿主自己的
 * 不可变消息对象（`createMessage` 里 `deepFreeze`），改不动；billion-context 能改
 * 是因为它自己起了 HTTP 代理在**线上格式**上动手。我们照这个思路自己实现一层，
 * 完全自主：DSH 的 provider `baseURL` 指到本机，我们改完再转发给真实上游。
 *
 * 这一版负责**通路 + 折叠**：路由、鉴权头补齐、请求体收全、SSE 原样透传、错误透明，
 * 折叠判据已实现在 `foldBody()`（轮龄 `minAge`、字符门槛、思考区 `THINK_MARK`、
 * 可重获工具分类）。旧注释说"折叠判据在下一版接进 TODO 处"，早已过时
 * ——（2026-11-25 更正，避免被误读成"还没做"）
 *
 * 三条硬约束（改动前先读）：
 *   ① 只监听 127.0.0.1，永不对外。这是本机进程间通道，不是服务。
 *   ② **绝不改响应**：上游给什么原样 pipe 回去。SSE 一旦被缓冲就会卡住整个对话。
 *   ③ 改写请求体后必须重算 `content-length`；改过的头要剔掉 `host`／`accept-encoding`，
 *      否则上游会按旧长度截断或返回压缩体。
 */

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { DONE_RE, USER_RE, isInjectedPromptText, stripInjectedText, askKey, anchorKeyOfText, isRealUser } from './round-notes.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { storeCached } from './session-modes.js';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { isOcgRoute, normalizeOcgLeakMessage } from './ocg-think-fix.js';
import {
  IN_TURN_FOLD_FACTOR,
  loadInTurnState,
  saveInTurnState,
  planInTurnFold,
  finishInTurnFold,
  foldInTurnTools,
  getInTurnSession,
  setInTurnSession,
  measureRequestChars,
} from './in-turn-fold.js';
import { applyReadTypeSchema, dropGlanceReads } from './glance-read.js';
import { applyBatchHintSchema } from './think-plan.js';

/** 模块级单例：同一个 DSH 进程里只起一个代理，多实例会抢端口。 */
let SERVER = null;
let SERVER_PORT = 0;

/**
 * 代理的公开信息：端口与路由名。
 *
 * 设置页要从这里取模型清单 —— 它拿到的 `config` 是**它自己那个实例**的，
 * 而路由只注册一次（第一个实例赢），那个实例未必配了 contextFold。
 * 起代理的实例一定配了，所以信息从这一侧记，跨实例共用一个模块级变量。
 */
let SERVER_ROUTES = [];

/** 已经警告过的跨供应商选择，避免每条请求刷一遍日志。 */
const WARNED = new Set();

/** 只采样第一条真实请求，够用来判断字段形状。 */
let SAMPLED = false;
/** 「看一眼」read 的 schema 补丁是否已记过一笔（每个进程只记一次，免得每请求刷屏）。 */
let READ_TYPE_SCHEMA_LOGGED = false;
/** 「批处理」工具描述补丁是否已记过一笔（同上）。 */
let BATCH_HINT_SCHEMA_LOGGED = false;

/**
 * 粗估 token 数。
 *
 * 早先按「字节 / 3」一刀切，实测**高估三分之一**：JSON 里绝大多数是英文与符号，
 * 真实是 4 字符≈1 token，只有中日韩字符才接近 1 字符 1 token。
 * 一份 4304 字符的英文 JSON：旧算法 1435，按字符分算 1076，后者才贴合上游报的用量。
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    // 0x2E80 往上基本是中日韩表意文字、假名与全角标点
    if (text.charCodeAt(i) >= 0x2e80) cjk += 1;
  }
  return Math.round(cjk + (text.length - cjk) / 4);
}

/**
 * 最近一次请求的实际体量。
 *
 * 给界面上的「优化后上下文」用：宿主显示的是按原始历史估算的数字，
 * 而真正发出去的是折过的这一份。token 用 {@link estimateTokens} 按字符构成算。
 */
const EMPTY_STATS = {
  originalBytes: 0, sentBytes: 0, folded: 0, saved: 0, at: 0,
  tokens: 0, rawTokens: 0, exact: false,
  model: '', provider: '',
  // 缓存命中：上游自己报的，命中率 = hit / (hit + miss)。
  // 折叠到底有没有伤缓存，只能看这两个数，不能凭感觉。
  cacheHit: 0, cacheMiss: 0,
};

let LAST_CALL = { ...EMPTY_STATS };

/**
 * 旁路请求（不是用户那条对话）的快照单独存。
 *
 * 2026-12-08 真机事故：界面「优化后」突然掉到很小、过一会儿又恢复。
 * 根因是 LAST_CALL 只有一格，**任何**请求结束都会覆盖它 ——
 * 而走同一代理的不只有用户的对话，还有标题生成／摘要／子代理这类小请求。
 * 小请求一覆盖，面板就显示它的体量；等下一个大请求结束才“恢复”。
 *
 * 判据保守：**带 tools 且消息数 > 2** 才算主对话。
 * 宁可把可疑请求放进旁路，也不让它污染主数字。
 */
export function isSideRequest(parsed) {
  const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  const hasTools = Array.isArray(parsed?.tools) && parsed.tools.length > 0;
  return !(hasTools && messages.length > 2);
}

let SIDE_CALL = null;

/** 发布快照：主对话进 LAST_CALL，旁路单独存，互不覆盖。 */
// ── 按会话隔离 + 落盘（2026-12-08）──────────────────────────────────
// 事故：面板只有一格全局快照。换个对话看到的还是上一个对话的数字；
// 重启后那一格清零 ⇒ "数据不见了"。两件都不是读者的问题，是存法的问题。
// 现在每个会话一份，各自落盘；面板带上 session 就读它自己那份。
const STATS_DIR = join(homedir(), '.dsh', 'plugin-data', 'hard-constraints');
// 落盘路径可用环境变量覆盖：单元测试必须写临时目录，
// 否则测试造出来的假会话（sessA / sess-a）会混进真机的 context-stats.json ——
// 2026-12-08 实测就这么混进去了，面板里冒出两个 111/123 token 的幽灵会话。
const STATS_FILE = process.env.DSH_CTX_STATS_FILE || join(STATS_DIR, 'context-stats.json');
const STATS_MAX_SESSIONS = 60;
const CALLS_BY_SID = new Map();
let STATS_LOADED = false;
let STATS_SAVED_AT = 0;

function loadStatsBySid() {
  if (STATS_LOADED) return;
  STATS_LOADED = true;
  try {
    const raw = JSON.parse(readFileSync(STATS_FILE, 'utf8'));
    if (raw === null || typeof raw !== 'object') return;
    for (const [k, v] of Object.entries(raw)) {
      if (k !== '' && v !== null && typeof v === 'object') CALLS_BY_SID.set(k, v);
    }
  } catch { /* 没档/坏档都不影响对话：当作还没有 */ }
}

function saveStatsBySid(force) {
  const now = Date.now();
  // 每次请求都写盘太重；同一会话的连续请求 2 秒内只写一次。
  if (force !== true && now - STATS_SAVED_AT < 2000) return;
  STATS_SAVED_AT = now;
  try {
    mkdirSync(STATS_DIR, { recursive: true });
    // 只留最近的 N 个会话：老会话的数字没人再看，留着只会让档无限变大。
    if (CALLS_BY_SID.size > STATS_MAX_SESSIONS) {
      const keep = [...CALLS_BY_SID.entries()]
        .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
        .slice(0, STATS_MAX_SESSIONS);
      CALLS_BY_SID.clear();
      for (const [k, v] of keep) CALLS_BY_SID.set(k, v);
    }
    const out = {};
    for (const [k, v] of CALLS_BY_SID) out[k] = v;
    writeFileSync(STATS_FILE, JSON.stringify(out), 'utf8');
  } catch { /* 写不了就算了，面板还能读内存里的 */ }
}

/**
 * 前缀探针：找出"这一次请求与上一次相比，**第一个**变了的消息下标"。
 *
 * 为什么要这个（2026-12-09 用户："缓存命中从 98、99% 掉到 90 左右，
 * 最近这几轮的事，价格理论上翻好几倍"）：
 * 上游只回报"命中了多少 token"，不回报"从哪断的"。于是只能靠猜——
 * 而猜错一次就要用户多付一次钱。这个探针把"从第几条开始变"和
 * "变化区有多少字节"记进 cache-usage.jsonl，让下一步有据可查：
 *   · diffAt 落在末尾几条 ⇒ 那是每步新增的正文/思考，天然不命中，不是 bug；
 *   · diffAt 落在中段 ⇒ 折叠改写了已发内容，那才是真断点。
 *
 * 只存短指纹，每个会话最多留一条，内存开销可忽略。
 */
const PREFIX_PROBE = new Map();

/**
 * 【2026-12-18 轮首占比折的轮内冻结掩码】
 *
 * 30% 校准只在轮首第一笔请求做决定；但代理每个请求拿到的都是宿主**原样**的消息。
 * 若下一笔不重放同一个决定，轮首刚清掉的那批历史思考会原样回来 —— 实机 02:50：
 * 首笔折 473 段 / sent 460,839B，下一笔变回 306 段 / 892,955B，thinkShare 67.2%。
 * 反过来若每笔都按当时占比重算，当前轮思考一涨又会多清一条 → 轮内改写中段。
 * 所以：轮首算出"这次清了哪些思考原文"，按会话指纹记住它们的文本指纹；同一轮后续请求
 * 按指纹重放这份掩码（不看数组下标/末尾锚点——宿主重发时形状会变），不重新决策。
 * 到下一个轮首（当前轮还没有 assistant）才整体替换。
 * 仅内存态：进程重启丢了就丢了，最多本轮不再校准，绝不在轮中乱改。
 * 键 = dhc-sid；单测里的无 sid 夹具不落状态，保持纯函数行为。
 */
const THINK_ROUND_FREEZE = new Map();
function thinTextSig(s) {
  const t = String(s ?? '');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < t.length; i += 1) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16) + ':' + t.length;
}
const PREFIX_PROBE_MAX = 8;

/** 轻量指纹：长度 + FNV-1a 滚动哈希，不引 crypto，1.2MB 载荷毫秒级。 */
function fingerprint(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return text.length.toString(36) + ":" + (h >>> 0).toString(36);
}

/** 取一条消息的简短摘要：只留 role 与开头几十字，够回答"是谁在动"就行。 */
function previewOf(m) {
  let body = '';
  if (typeof m?.content === 'string') body = m.content;
  else if (Array.isArray(m?.content)) {
    body = m.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join(' ');
  }
  body = body.replace(/\s+/g, ' ').trim();
  return body.slice(0, 60);
}

export function probePrefixDiff(parsed) {
  const messages = Array.isArray(parsed?.messages) ? parsed.messages : null;
  if (messages === null) return { diffAt: -1, diffTailBytes: 0, msgs: 0 };
  let key = "";
  try {
    key = sessionTagOf(messages) || "";
  } catch {
    key = "";
  }
  // 拿不到会话身份就**不给结论**：否则不同会话共用一格，
  // 会把"另一个对话的消息"当成"这个对话被改写"，制造假断点。
  if (key === "") return { diffAt: -1, diffTailBytes: 0, msgs: messages.length };

  const hashes = messages.map((m) => fingerprint(JSON.stringify(m)));
  const sizes = messages.map((m) => JSON.stringify(m).length);
  const toolsHash = fingerprint(JSON.stringify(parsed?.tools ?? null));

  const prev = PREFIX_PROBE.get(key);
  let diffAt = 0;
  if (prev === undefined) {
    diffAt = hashes.length; // 第一次见：没有可比对象，记为"全新"
  } else if (prev.toolsHash !== toolsHash) {
    diffAt = 0; // 工具表变了 ⇒ 从最前面就断
  } else {
    const n = Math.min(prev.hashes.length, hashes.length);
    let i = 0;
    while (i < n && prev.hashes[i] === hashes[i]) i += 1;
    diffAt = i;
  }

  // 2026-12-09 修判据：diffAt 的上限是「上一次的条数」，不是本次条数。
  // 当 diffAt === prevMsgs 时，前面每一条都逐字节相同、只是末尾多出几条
  // ⇒ 那是纯追加（协议必然发生：上一步的回复/工具结果），不是"改写历史"。
  // 只有当 diffAt < prevMsgs 时，才说明既有消息被改写了。
  const prevMsgs = prev === undefined ? -1 : prev.hashes.length;
  const added = prevMsgs < 0 ? 0 : hashes.length - prevMsgs;
  const pureAppend = prevMsgs >= 0 && diffAt === prevMsgs && added > 0;
  const rewritten = prevMsgs >= 0 && diffAt < prevMsgs;

  let diffTailBytes = 0;
  for (let i = diffAt; i < sizes.length; i += 1) diffTailBytes += sizes[i];

  // 改写时把"第一个被改的那条"记下来，便于回答"到底是谁在动"。
  const diffSample = rewritten
    ? { role: String(messages[diffAt]?.role ?? '?'), head: previewOf(messages[diffAt]) }
    : null;

  PREFIX_PROBE.set(key, { hashes, toolsHash, at: Date.now() });
  while (PREFIX_PROBE.size > PREFIX_PROBE_MAX) {
    const oldest = PREFIX_PROBE.keys().next().value;
    PREFIX_PROBE.delete(oldest);
  }
  return { diffAt, prevMsgs, added, pureAppend, rewritten, diffSample, diffTailBytes, msgs: messages.length };
}
/** 发布快照：主对话进 LAST_CALL（并记到本会话那一格），旁路单独存，互不覆盖。 */
export function publishCallStats(stats, parsed) {
  if (stats === null || stats === undefined) return;
  if (isSideRequest(parsed)) { SIDE_CALL = { ...stats }; return; }
  LAST_CALL = { ...stats };
  loadStatsBySid();
  const sid = sessionTagOf(parsed?.messages);
  if (sid !== '') {
    CALLS_BY_SID.set(sid, { ...stats, sid });
    saveStatsBySid(false);
  }
}

/**
 * 统计正文构成：思考（reasoning_content/thinking）占多少字节。
 *
 * 用来回答“这么多 token 里思考占几成”——不量就只能猜。
 * 只数字符串长度，不解析、不复制，1.2MB 载荷下开销可忽略。
 */
/**
 * 思考内容到底放在哪个键里 —— **只此一处定义**。
 *
 * 2026-12-08 真机事故：量尺认 `reasoning_content` / `thinking` / `reasoning` 三个键，
 * 而清空逻辑只写死 `reasoning_content`。真实流量把思考放在别的键里时，
 * 就出现"**数得到、清不掉**"：占比 69.6% 一直压不下来，而折叠明明"在跑"。
 *
 * 教训不止于修这一处：**量的口径和改的口径必须共用一份定义**，
 * 否则统计与执行会各说各话，而且看起来一切正常。
 */
export function reasoningKeysOf(m) {
  const out = [];
  for (const k of ['reasoning_content', 'thinking', 'reasoning']) {
    if (typeof m?.[k] === 'string' && m[k] !== '') out.push(k);
  }
  return out;
}

export function measureComposition(parsed) {
  let total = 0;
  let think = 0;
  // 分项：system / user / assistant 正文 / tool 结果 / 工具schema / 思考 / 轮记行。
  // 为什么要分项：只给一个总数，"该削谁"就只能靠猜；分项才看得出哪一类在长。
  // 2026-12-08 用户问「轮记和正文算一块？正文到底有多少」——轮记行是唯一永久不折的东西，
  // 混在 assistant 里就看不见它自己的代价，所以单列 note（与 assistant **互斥**，和不变）。
  // 2026-12-23：user 桶不能再按 wire role 一刀切——DSH 的压缩摘要、宿主上下文、
  // 插件提醒都以 role=user 出现在请求里，之前全算成"用户"，把真实用户占比放大到 30%。
  // 同时 note 只认真实进入上下文的 `【轮记】` 行，不再把 memory / quick_ref_read /
  // round_note_write 的入参当轮记（那会把检索参数算成轮记，也掩盖真正的轮记占用）。
  const by = {
    system: 0, user: 0, checkpoint: 0, hostContext: 0, reminder: 0,
    assistant: 0, note: 0, tool: 0, tools: 0, reasoning: 0, toolArgs: 0,
  };

  /** 一行里有多少字节属于轮记（`【轮记】` 开头的行）。 */
  const noteBytesOf = (s) => {
    if (typeof s !== 'string' || s.indexOf('【轮记】') < 0) return 0;
    let n = 0;
    for (const line of s.split('\n')) {
      if (/^\s*【轮记】/.test(line)) n += Buffer.byteLength(line, 'utf8');
    }
    return n;
  };
  const put = (kind, s) => {
    if (typeof s !== 'string') return;
    const n = Buffer.byteLength(s, 'utf8');
    if (kind === 'assistant' || kind === 'user' || kind === 'checkpoint'
      || kind === 'hostContext' || kind === 'reminder') {
      const nn = noteBytesOf(s);
      if (nn > 0) { by.note += nn; by[kind] += n - nn; }
      else by[kind] += n;
    } else by[kind] += n;
    total += n;
  };
  /**
   * wire 里 role=user 的消息实际分四类：真人、DSH 压缩摘要、宿主上下文、
   * 插件/工具提醒。只看 role 会把后三种全算成"用户"（2026-12-23 实测用户桶里
   * 92% 是 4 条 compact-checkpoint），面板与判断都会被带偏。
   */
  const userKindOf = (m, text) => {
    if (isRealUserWire(m, text)) return 'user';
    const srcKind = typeof m?.source?.kind === 'string' ? m.source.kind : '';
    if (srcKind === 'compact-checkpoint'
      || /^\s*This is an automatically generated checkpoint condensing\b/i.test(text)) {
      return 'checkpoint';
    }
    if (srcKind.startsWith('plugin:')
      || /^\s*(?:<<<DHC:BEGIN\b|（本条无需回应|【(?:硬约束|轮记\s*·|项目定义|交付前|已折叠|提示】))/.test(text)) {
      return 'reminder';
    }
    return 'hostContext';
  };
  const roleKind = (m, text) => {
    const role = m?.role;
    if (role === 'system' || role === 'developer') return 'system';
    if (role === 'user') return userKindOf(m, text);
    if (role === 'tool' || role === 'tool_result') return 'tool';
    return 'assistant';
  };
  for (const m of Array.isArray(parsed?.messages) ? parsed.messages : []) {
    const k = roleKind(m, messagePlainText(m));
    put(k, m?.content);
    for (const part of Array.isArray(m?.content) ? m.content : []) put(k, part?.text);
    // 与折叠侧共用 reasoningKeysOf —— 量的口径和改的口径必须是同一份（2026-12-08 事故）。
    for (const key of reasoningKeysOf(m)) {
      const n = Buffer.byteLength(m[key], 'utf8');
      by.reasoning += n;
      think += n;
    }
    for (const tc of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
      // 所有工具入参都归 toolArgs；轮记只统计真正写进正文的 `【轮记】` 行。
      put('toolArgs', tc?.function?.arguments);
    }
  }
  for (const t of Array.isArray(parsed?.tools) ? parsed.tools : []) put('tools', JSON.stringify(t));
  const text = total;
  const body = text + think;
  return {
    bodyBytes: body,
    thinkBytes: think,
    textBytes: text,
    thinkShare: body > 0 ? Math.round(think / body * 1000) / 10 : 0,
    // 各项占比（按字节，分母是 bodyBytes）
    shares: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, body > 0 ? Math.round(v / body * 1000) / 10 : 0])),
    bytes: by,
  };
}

/**
 * 取统计快照。给了 sid 就取**那个会话自己**的（且是落盘过的，重启后还在）；
 * 没给就退回"最近一次主对话"，保持老调用方不报错。
 */
/** 仅供测试：换一个落盘文件后，必须把内存里的会话表与「已加载」标志一起清掉。 */
/** 仅供测试：把真实落盘路径读出来，用来断言"确实没写到用户数据上"。 */
export function statsFilePath() {
  return STATS_FILE;
}

export function resetStatsStoreForTest() {
  CALLS_BY_SID.clear();
  STATS_LOADED = false;
  STATS_SAVED_AT = 0;
}

export function contextStats(sid) {
  const want = typeof sid === 'string' ? sid.trim() : '';
  if (want !== '') {
    loadStatsBySid();
    const hit = CALLS_BY_SID.get(want);
    if (hit !== undefined) return { ...hit };
    // 该会话还没发过请求：返回空壳，让面板显示"还没有数据"，
    // 而不是把**别的会话**的数字张冠李戴（这正是用户抱怨的那条）。
    return { ...EMPTY_STATS, sid: want, empty: true };
  }
  const pick = LAST_CALL.at > 0 ? LAST_CALL : (SIDE_CALL ?? LAST_CALL);
  return { ...pick };
}

/** 旁路快照（诊断用：没它就看不出“面板掉的数是谁写的”）。 */
export function sideCallStats() {
  return SIDE_CALL === null ? null : { ...SIDE_CALL };
}

/**
 * 用上游精确 usage 校准统计：tokens 换成精确值，rawTokens 按同一比例反推，
 * 免得一个精确一个估算直接比出「优化后 > 原始」的假象。
 * 纯函数，便于单测；已校准时不重复缩放（否则二次请求会越乘越大）。
 */
export function applyUsage(stats, usage) {
  if (stats === null || stats === undefined || !Number.isFinite(usage) || usage <= 0) return stats;
  if (stats.exact === true) return stats;

  // rawTokens（原始）怎么算？
  //
  // ❌ 旧做法：`rawEst × usage / estSent`。`estSent` 是折叠后正文的**估算**，
  //    而 `estimateTokens` 对纯中文按 1 字 = 1 token，严重低估真实分词
  //    （实测：24k 估算 vs 235k 真实，差近 10 倍）。这个比例再乘到 rawEst 上，
  //    会把"原始"放大到几百万 —— 比宿主面板的 180K 大一个数量级，还随请求跳。
  //
  // ✅ 新做法：**差值口径**。精确 usage 是折叠后发出去的真实 token；
  //    折叠省下的字符数用估算函数换算后加回去，得到"原始"的同口径数。
  //    只有加法，没有乘法放大，不会再出现原始比宿主大十倍的荒唐值。
  // estimateTokens 对纯中文就是"1 字 = 1 token"，saved 全是中文正文，直接相加即可。
  const savedChars = Math.max(0, Math.round(stats.saved ?? 0));
  const raw = usage + savedChars;
  return { ...stats, tokens: usage, rawTokens: raw, exact: true };
}
export function proxyInfo() {
  return { port: SERVER_PORT, routes: [...SERVER_ROUTES] };
}
/**
 * 启动中的 Promise。
 *
 * 本插件在一个 Host 里会被 apply 多次（bundle 根 + 每个 preset），
 * 而这些实例几乎同时进 startProxy —— 只判 `SERVER` 是拦不住并发的：
 * 大家看到的都还是 null，于是全都去 listen，后到的拿到 EADDRINUSE。
 * 所以用一个 in-flight Promise 让并发调用复用同一次启动。
 */
let STARTING = null;

/** 默认端口。挑一个不常用的，避开 bili(8787/18787) 与常见开发端口。 */
export const DEFAULT_PORT = 18788;

/**
 * 一次路由解析的结果。
 * @typedef {{name: string, target: string, apiKey?: string, headers: Record<string,string>}} Route
 */

/**
 * 把 `/<provider>/<剩余路径>` 解析成上游 URL。
 *
 * 配置形状（见 core.js）：
 *   providers: { 'opencode-go': { target: 'https://…/openai/v1', apiKeyEnv: '…' } }
 * 请求 `/opencode-go/chat/completions` → `https://…/openai/v1/chat/completions`
 *
 * @returns {Route|null} null 表示没有匹配的路由（直接 404，不瞎转发）
 */
/** DSH 凭据库路径（refs 段存「环境名→密钥」）。可用 DSH_CREDENTIALS_FILE 覆盖。 */
export function credentialRefsFile(env = process.env) {
  const o = env.DSH_CREDENTIALS_FILE;
  if (typeof o === 'string' && o.trim() !== '') return o.trim();
  return join(homedir(), '.dsh', '.credentials.yaml');
}

/**
 * 把凭据库 refs 段的「环境名→密钥」灌进 env（默认 process.env），代理才取得到密钥。
 *
 * 为什么需要（2026-12-01 实测根因）：只有 OPENCODE_GO_API_KEY 是 Windows 用户级
 * 环境变量，天然在 process.env 里；其余 provider 的密钥只存在 ~/.dsh/.credentials.yaml
 * 的 refs 段。DSH 自己发请求时按环境名去凭据库解析，但本代理的 resolveRoute 只读
 * process.env → 取不到 → 上游 401（gpt 报 API_KEY_REQUIRED，hush/danaifanfree 报令牌无效）。
 * 这里在起代理前把 refs 灌进 process.env，与 DSH 内部解析对齐。
 *
 * 只读 refs 的直接子项；不覆盖已存在的环境变量（系统级优先）；不碰 records/other 段；
 * 密钥只在内存，不写盘。缺文件安全降级（ok:false）。
 * @param {Record<string,string|undefined>} env
 * @param {string} [file]
 * @returns {{loaded: string[], file: string, ok: boolean}}
 */
export function loadCredentialRefs(env = process.env, file = credentialRefsFile(env)) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { loaded: [], file, ok: false };
  }
  const loaded = [];
  let inRefs = false;
  let refsIndent = -1;
  for (const line of text.split(/\r?\n/)) {
    if (/^refs:\s*(#.*)?$/.test(line)) { inRefs = true; refsIndent = -1; continue; }
    if (!inRefs) continue;
    if (/^\S/.test(line)) { inRefs = false; continue; } // 回到顶层键 → refs 段结束
    const m = line.match(/^(\s+)([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (m === null) continue;
    const indent = m[1].length;
    if (refsIndent === -1) refsIndent = indent;
    if (indent !== refsIndent) continue; // 只要 refs 的直接子项
    const name = m[2];
    const raw = m[3];
    const quoted = raw.match(/^\s*(['"])(.*)\1\s*(#.*)?$/);
    const val = quoted !== null ? quoted[2] : raw.replace(/\s+#.*$/, '').trim();
    if (val === '') continue;
    if (env[name] === undefined || env[name] === '') {
      env[name] = val;
      loaded.push(name);
    }
  }
  return { loaded, file, ok: true };
}

export function resolveRoute(pathname, config, env = process.env, search = '') {
  const providers = config?.providers;
  if (!providers || typeof providers !== 'object') return null;
  const m = /^\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m) return null;
  let name;
  try {
    name = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  const rest = m[2] ?? '';
  const entry = providers[name];
  if (!entry || typeof entry.target !== 'string') return null;

  // 将入站 path 追加到 target path；配置中的同名参数优先。
  let targetUrl;
  try {
    targetUrl = new URL(entry.target);
  } catch {
    return null;
  }
  targetUrl.pathname = `${targetUrl.pathname.replace(/\/+$/, '')}${rest.startsWith('/') ? rest : `/${rest}`}`;
  const targetKeys = new Set(targetUrl.searchParams.keys());
  const incoming = search.replace(/^\?/, '').split('&').filter((part) => {
    if (part === '') return false;
    const key = new URLSearchParams(part).keys().next().value;
    return !targetKeys.has(key);
  });
  if (incoming.length > 0) {
    targetUrl.search += `${targetUrl.search ? '&' : '?'}${incoming.join('&')}`;
  }
  const target = targetUrl.toString();

  const headers = {};
  if (entry.headers && typeof entry.headers === 'object') {
    for (const [k, v] of Object.entries(entry.headers)) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v;
    }
  }
  const apiKey = entry.apiKeyEnv ? env[entry.apiKeyEnv] : undefined;
  return { name, target, apiKey, headers };
}

/**
 * 收全请求体（要改就得先有完整 JSON）。
 *
 * 上限按 DSH 自己的出站预算给：超了就拒绝，别把内存吃穿。
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
export function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error(`request body exceeds ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * 计划 / 子代理类工具：它们的**产出是结论**，重跑不出来，所以结果要留久一点。
 * 用户 2026-11-28 定：**全文保留 2 轮**（当前运行轮 + 1 个已完结轮），第 3 轮起折成空。
 */
const KEEP_FULL_TOOLS =
  /^(subagent|subagent_fork|worker_run|worker_probe|job_output|job_list|schedule_|todo_write|ask_user)/i;
/** 上面那类保留几轮"全文"。 */
const KEEP_FULL_ROUNDS = 2;
/** 工具结果（非 KEEP_FULL）最多留几轮；超过就折成空。2026-11-28 从 3 降到 2。 */
const TOOL_KEEP_ROUNDS = 2;

/** 折叠标记。见到它就不再折——这条是幂等的根。 */
const FOLD_MARK = '〔已折叠';

/** 思考区的折叠标记。 */
const THINK_MARK = '〔思考区已省略';
// 2026-12-18 用户定：思考**不设最小字数门槛**。旧的 THINK_MIN=150 会让到龄的
// 短思考一直留在历史里（残渣）；已删除。到该折的轮次（整轮折叠 / 低价值档）
// 或超占比该清时一律清空，不看长短。

/** 工具入参的折叠标记与门槛。 */
const ARG_MARK = '〔入参已折叠';

// 2026-11-26 事故修复：折叠后的 tool_calls[].function.arguments **必须是合法 JSON**。
//
// 起因：用户切到 opencode-go/hungerg-free，整轮 122 次重试全 400：
//   [input_invalid] tool_calls.function.arguments is required
// 本地网关复现（tools/_repro-args-400.mjs）：
//   arguments = ''             → hungerg-free 400 / deepseek-v4.1-flash 200
//   arguments = '〔入参已折叠 …〕' → hungerg-free 400 / deepseek 200
// 也就是说：折叠把历史里的入参改成空串或中文占位符，**严格上游**直接判定请求非法。
// deepseek 一直容忍，所以这个 bug 潜伏了很久，换个模型才炸。
// 现在统一折成 `{"__folded":"N 字"}`：仍是合法 JSON 对象，只多二十来个字节，
// 但"这次调用原本带了多大一坨参数"的信息还留着。
const FOLDED_ARGS_HEAD = '{"__folded":';
const isFoldedArgs = (s) => typeof s === 'string' && s.startsWith(FOLDED_ARGS_HEAD);
const foldedArgsOf = (len) => `${FOLDED_ARGS_HEAD}"${len} 字"}`;

/**
 * 最后一道保险：把**任何**非法/空的 `tool_calls[].function.arguments`
 * 补成合法 JSON（`'{}'`），并返回修了几条。
 *
 * 为什么需要它（而不是只修折叠那两行）：
 *   折叠只是"可能产生非法入参"的其中一处。harness 在被中断的步骤、
 *   上游解析失败、别家网关的 wire 格式里，同样会产出入参为空的调用。
 *   一旦发出去，严格上游是**整条请求 400**，不是只坏那一条消息；
 *   而且 DSH 会按重试策略一直重试（事故里重试了 122 次），表现成"模型用不了"。
 *   —— 与其在每一处产生点分别打补丁，不如在出口统一兜一次。
 */
function normalizeToolArgs(messages) {
  if (!Array.isArray(messages)) return 0;
  let fixed = 0;
  for (const m of messages) {
    if (m === null || typeof m !== 'object') continue;
    const calls = Array.isArray(m.tool_calls) ? m.tool_calls
      : (Array.isArray(m.toolCalls) ? m.toolCalls : null);
    if (!calls) continue;
    for (const c of calls) {
      if (c === null || typeof c !== 'object') continue;
      const fn = (c.function !== null && typeof c.function === 'object') ? c.function : c.fn;
      if (fn === null || typeof fn !== 'object') continue;
      const a = fn.arguments;
      if (a !== null && typeof a === 'object') continue; // 已是对象，序列化方自己处理
      if (typeof a === 'string' && a.trim() !== '') {
        let ok = false;
        try {
          const o = JSON.parse(a);
          ok = o !== null && typeof o === 'object' && !Array.isArray(o);
        } catch { ok = false; }
        if (ok) continue;
      }
      fn.arguments = '{}';
      fixed += 1;
    }
  }
  return fixed;
}
// 2026-12-18 工具入参同样不再按字数豁免：旧的门槛（2 轮内 <2000 不折、
// 更早 <150 不折）会让短入参永久留在旧轮里。已删除，过了当前轮就折。

/**
 * 正文折叠：前 99 字照留，只折它后面的。
 *
 * 「折了留多少」和「要不要总结」是两个判据：
 *   · <99 字      不折（短话往往是最硬的指令）
 *   · 99~188 字   折，只留前 99 字
 *   · >188 字     折，前 99 字 + 轮记摘要；**这一轮没写轮记就不折**，
 *                 否则只剩半截指令、模型会照着残缺需求继续干
 */
const BODY_FOLD = Object.freeze({
  head: 99,
  noteRequiredAbove: 188,
});

// 2026-11-28：`PROTECT_ROUNDS = 3` 已删除（死常量）。
// 它原本同时代表"正文保护期"和"工具门槛"，两者拆开后硬编码的 3 会让后来的人
// 以为工具还保 3 轮（实际 TOOL_KEEP_ROUNDS = 2）。档位现在是四个独立常量：
//   THINK_KEEP_ROUNDS(9，2026-12-18 修回；低价值两档另算 2) / BODY_PROTECT_ROUNDS(8) / TOOL_KEEP_ROUNDS(2) / KEEP_FULL_ROUNDS(2)
// 改任何一个都要过 test/fold-tier-consistency.mjs。

/**
 * **普通思考**保留几轮：**9 轮**（2026-12-18 用户重申并定案：思考是"保留得比较长"的内容）。
 *
 * 口径：保最近 9 轮（a ≤ 9），第 10 轮起随整轮折叠一起退场；在这 9 轮里
 * **只有**思考占比超过 `THINK_SHARE_CAP`（30%）才由 ⑪ 提前折历史思考。
 * `lowValue` 两档（闸门补写思考／心跳等待思考）仍只保 2 轮，见下方 ①。
 *
 * ⚠️ 2026-12-08 曾跟"只保当前轮"的风把它改成 1，结果年龄清空在**每个轮首**
 *    把上一轮思考整批清空（af0dc274 turn201：15.8%→约 2%，30% 根本没参与）。
 *    那是回归，不是设计意图；2026-12-18 修回 9。改这个数要过
 *    test/think-long-retention.mjs、fold-keep-rounds.mjs、round-only-policy.mjs。
 *
 * 同轮内不得因占比重新清历史思考：轮内改写中段会让前缀缓存整段作废（见 ⑪ 的轮首闸）。
 */
const THINK_KEEP_ROUNDS = 9;

/** 思考占比上限：思考 ≤ 30%（2026-12-08 用户定，2026-12-09 重申「折的是思考」，别跟工具参数混）。
 *  换算：T/(T+X) ≤ 0.30 ⇔ T ≤ (0.30/0.70)·X ≈ 0.4286X。
 *  为什么按轮数不够：一轮可以有几十步、每步几 KB 思考 —— 真机实测当前轮单独
 *  就能占到 83%（2026-12-09 那次 294K token 里 774KB 思考）；历史思考累积 9 轮也会超。
 */
const THINK_SHARE_CAP = 0.30;
/** 最近几条思考无论占比多高都不清：那是模型下一步推理直接要接的。 */
const THINK_KEEP_STEPS = 2;
/** 太短的对话不启用占比折（小请求里 30% 的绝对量本来就小，折了只伤质量）。 */
const THINK_CAP_MIN_BODY = 50000;

/**
 * 思考占比上限（2026-12-08 用户定：**最多 30%**）。
 *
 * 为什么需要：`THINK_KEEP_ROUNDS` 只管"保几轮"，管不住"每轮写多长" ——
 * 真机实测思考占(思考+正文) 34.7~35.9%，轮数限制看着正常、比例已超标。
 * 换算：share = T/(T+X) ≤ 0.30 ⇔ T ≤ (0.30/0.70)*X ≈ 0.4286X。
 * 结算时机：**所有折叠做完之后**（见 ⑪），因为正文被折短会让分母缩水，
 * 按折前正文算的额度必然失准（实测折前 40%、只留当前轮仍报 35.8%）。
 */

/**
 * 闸门拦下后的"补写思考"特征（2026-11-29）。
 *
 * 为什么按**前一条 tool 结果**判、而不是看思考内容：闸门文案是我们自己写的，
 * 措辞稳定；而模型被拦后想什么，措辞千变万化，靠内容匹配必漏。
 * `轮记.{0,40}(先|必须|补|写|调用)` 这种写法比钉死整句更抗改词。
 */
const GATE_BLOCK_RE = /轮记.{0,40}(?:先|必须|补|写|调用)|(?:先|必须|补)(?:写|调用).{0,20}轮记/;

/**
 * 心跳/等待思考特征（2026-11-29，同日收紧过一次）。
 *
 * ⚠️ 已移除 `尚未完成`、`wait`、`等待` 三个词 —— 用户实测指出它们是思考里的常用词：
 *   · `尚未完成` 常出现在"盘点还有哪些任务没做"的正常分析里
 *   · `wait` 常出现在"突然想到一个关键点"的时候
 *   · `等待` 同上，误触率太高
 * 判定原则改成**宁放过不杀错**：只认那些几乎没有第二种含义的说法。
 * 少折几段无所谓，把真在分析的思考删掉才是损失。
 */
const WAIT_THINK_RE = /还在跑|仍在运行|等它跑完/;
const WAIT_THINK_MAX = 400;


/**
 * **正文**保留几轮（2026-11-28 用户定）。
 *
 * 正文便宜：实测平均每轮 2,700 字符，保 8 轮约 1.2 万 token；
 * 从 3 轮放宽到 8 轮只多约 6,700 token，所以值得放宽。
 * 与 `WHOLE_ROUND_AGE`(9) 衔接：8 轮内不动，第 9 轮起整轮折成轮记。
 */
const BODY_PROTECT_ROUNDS = 8;

/**
 * 工具调用参数的占比上限：**6%**（2026-12-08 用户定）。
 *
 * 为什么单给它一条：参数（也就是 write/edit 扛的文件正文）只对"当时那次调用"有用，
 * 事后模型真正需要的是**结果**和"我改过哪个文件"这两件事。
 * 真机实测它一度占 14.4%（30,340B），比工具结果（9.3%）还大 —— 明显不值。
 *
 * ⚠️ 做法是"原子替换成合法 JSON"，不是删除：
 *    assistant 消息里的 tool_call 与后面的 tool 结果必须成对存在，
 *    删掉调用会留下孤儿结果；而 `arguments` 必须是**合法 JSON 字符串**，
 *    填空串或乱码会让整条请求被判非法（出口的 normalizeToolArgs 也只修 JSON，不修配对）。
 */

/**
 * 用户原话单独的保护期：**9 轮**（2026-11-29 用户定）。
 *
 * 为什么单独拉出来：用户原话定义了"要做什么"，是整段历史的锚点；
 * 而它极短（实测每轮几百字），比正文便宜得多，多保一轮几乎不占地方。
 *
 * ⚠️ 与 `WHOLE_ROUND_AGE` 的衔接：要真正保住第 9 轮，整轮折叠必须**晚于** 9，
 *    所以后者从 9 调到 10。否则 a=9 会在整轮折叠里被优先折掉，这里写了也白写。
 *    `test/fold-error-noise-tiers.mjs` 里有一条断言专门钉这个关系。
 */
const USER_KEEP_ROUNDS = 9;

/**
 * 到这个轮龄整轮折掉，只留轮记行。
 *
 * 2026-11-28 用户定"保持 9"；2026-11-29 因用户原话要保满 9 轮（`USER_KEEP_ROUNDS`），
 * 整轮折叠顺延到 10 —— 差一轮对正文没有实际影响，但对用户原话是"保 9 还是保 8"的区别。
 */
const WHOLE_ROUND_AGE = 10;

// 折叠后的占位入参：必须是合法 JSON，且把"改过哪个文件"这条信息尽量留住。
const FOLDED_ARGS = '{"__folded":"参数已折叠以省上下文（结果与调用名仍在）"}';

/**
 * ⚠️ 2026-12-12 定案：**已停用，保留仅为兼容旧引用**。
 *
 * 用户原话：「取消所有形式的当前轮折叠，绝对保证每一轮只在开头那一次请求破坏一次缓存」。
 *
 * 下面两个常量（`KEEP_RECENT_MSGS` / `CURRENT_ROUND_FOLD_CAP`）和
 * `SEARCH_TOOL_RE` + `SEARCH_KEEP_LAST` 原先只服务于同一件事：**当前轮大到病态时破例折它**。
 * 破例本身取消后，这些"破例时折得聪明些"的参数全部失去作用对象。
 *
 * 为什么连"病态兜底"也不要：
 *   前缀缓存按最长可匹配前缀算 —— 轮内改写任何一条中段，其后整段作废。
 *   实测（13 步采样）：折当前轮的那一步命中 79.75%，正常步 99.2~99.8%，
 *   未命中差约 22,500 tokens。省下的几十 KB 换掉的是一次满额重算，不划算。
 *
 * 代价与已知风险（如实记）：
 *   轮内不压缩，上下文按步线性增长（实测约 2.7KB/步）。
 *   100 步约 270KB；若真有"一轮 400 步 + 每步几百 KB"的病态轮，理论上会顶到窗口上限。
 *   那时宿主会直接报上下文超限 —— 这是有意接受的取舍：宁可明确报错，也不悄悄破坏缓存。
 */
const KEEP_RECENT_MSGS = 40;

/** @deprecated 2026-12-12 停用，见 KEEP_RECENT_MSGS 上方说明。 */
const CURRENT_ROUND_FOLD_CAP = 400 * 1024;

/**
 * 检索类工具（`quick_ref_read` / `memory` / …）。
 * @deprecated 2026-12-12 起不再参与折叠决策（当前轮一条都不折）。
 * 保留常量是因为 `boot.log` 自检与测试仍在用它判"这条结果是检索类"。
 */
const SEARCH_TOOL_RE = /^(quick_ref_read|memory|dsh_memory_map|search_local|dsh_report_list)$/i;
/** @deprecated 2026-12-12 停用，见 KEEP_RECENT_MSGS 上方说明。 */
const SEARCH_KEEP_LAST = 10;

/**
 * `age` 里"当前轮"的取值。
 *
 * `age` 的定义（见下方 `age` 计算处）：从最后一条往前数真用户消息，
 * **最后一条真用户消息及其之后的所有消息都是 1**。所以 1 就是当前轮。
 *
 * 为什么单独立个常量：`minAge` 是"够几轮才折"的**门槛、且用户可配**，
 * 拿 `a < minAge` 当"当前轮"用，配置一改（3 或 1）含义就跟着漂，
 * 而"当前轮不折"是缓存稳定的硬要求，不该跟着折叠门槛变。
 */
const ROUND_CURRENT = 1;

/**
 * 折叠边界的量化步长（单位：消息条数）。
 *
 * 为什么要有它（2026-11-26，缓存命中率卡在 95~96% 的根因）：
 *   边界原来是 `messages.length - 1 - i`，每来一条新消息就整体挪一格，
 *   于是"边界那条消息"**每一步**都在 保护↔折叠 之间翻一次。
 *   翻一次的代价不是那一条 —— 是它之后的整段前缀全部作废（前缀缓存按
 *   最长可匹配前缀算），而它后面恰好是最近几十条、体积最大的工具输出。
 *
 *   改成先把消息总数**向上取整到 FOLD_BLOCK 的倍数**再算距离：
 *   边界只在总数跨格时动一次，其余步数折出来的请求与上一步**逐字节相同**，
 *   前缀命中得以保住；代价是多留最多 FOLD_BLOCK-1 条（取 ceil＝宁可多留）。
 *
 * 10 是折中值：改太小（如 2）省不了几次翻折，改太大（如 40）翻折时
 * 一次要重排的尾部太长，反而在翻折那一步产生更大的断口。
 */
const FOLD_BLOCK = 10;

/**
 * 把消息总数对齐到 `FOLD_BLOCK` 的倍数（向上取整）。
 *
 * 只用于算"距末尾多远"，不用于任何下标 —— 它可能大于真实长度，
 * 所以调用方必须拿它**减下标**，不能拿它当数组边界。
 *
 * @param {number} total 当前消息条数
 * @param {number} [block] 步长，默认 `FOLD_BLOCK`
 * @returns {number} 对齐后的条数（≥ total）
 */
export function quantizedEnd(total, block = FOLD_BLOCK) {
  const n = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  const b = Number.isFinite(block) && block > 0 ? Math.floor(block) : FOLD_BLOCK;
  return Math.ceil(n / b) * b;
}

// 2026-12-18 用户定：工具结果不再按字数豁免。旧的 UNREFETCHABLE_RECENT_MIN(3000)、
// TOOL_RESULT_MIN_BODY(300) 等门槛会让短结果到龄后仍原样留着（残渣）；已删除。
// 过了当前轮，一律按轮龄折成标记（最近 2 轮）或清空（第 3 轮起），不看长短。

/**
 * 报错/失败输出（2026-11-29）。
 *
 * 为什么单独分类：这类内容的价值**断崖式衰减**——问题往往一轮之内就定位、改完，
 * 之后那段堆栈只剩噪声。用户口径："留着也没什么价值"。
 * 所以只保当前轮与上一轮，a ≥ 2 连标记都不留。
 *
 * 只匹配开头 500 字：报错特征词几乎都出现在前几行，全文扫描没必要。
 */
const ERROR_RE = /(?:^|\n)\s*(?:Error|ERROR|Fatal|FATAL|panic:|Traceback|error\[E\d+\])|(?:[Ee]rror|Exception)\s*:|[Ff]ailed\b|FAILED\b|失败|报错|异常|CommandNotFoundException|不是内部或外部命令|Cannot find|ENOENT|EACCES|EPERM/;

/**
 * 探查噪声（2026-11-29）：一次几十条"我没找到"，价值为零。
 * 只保当前轮，a ≥ 1 就消失。
 *
 * 长度上限 `PROBE_NOISE_MAX` 是保险：命中"未找到"但其实是长报告（比如全库扫描结果里
 * 顺带一句"未找到 X"）时不该当噪声处理，否则会误删有价值的正文。
 */
const PROBE_NOISE_RE = /^\s*(?:未找到|未匹配|无匹配|没有找到|不存在|无结果|空结果|no matches?|No files? (?:found|match)|not found|Nothing found|No results?|\(no output\)|命令返回为空)/i;
const PROBE_NOISE_MAX = 2000;


/**
 * 长消息**缺轮记**时保留的头部字数。
 *
 * `noteRequiredAbove`（188 字）以上的消息，如果折成"前 99 字＋折叠行"，
 * 需求常常被切断。老做法是干脆不折（永久漏网）；现在改成放宽头部到 420 字，
 * 既保住需求，又能把后面成千上万字的解释摘掉。
 */
const NOTE_MISSING_HEAD = 420;

/** 只摘出轮记行，其余照折。 */
const ROUND_NOTE_LINE = /^\s*【轮记】/;

/**
 * 轮记允许占 prompt 的比例上限（2026-11-26 用户定口径：**33%**）。
 *
 * 为什么要有：轮记是唯一"永久不折"的内容（见 ⑨ 整轮折叠只留轮记行），
 * 所以它随会话单调增长。不加闸门，几百轮之后光轮记就能吃掉半个窗口。
 *
 * 为什么定 33%：按实测每个人每轮 600 字算，33% 在当前规模下能装下 100 多轮 ——
 * 用户判断"完全用不完"，而轮记本身带噪音属性，再多反而伤信噪比。
 */
const NOTE_BUDGET_RATIO = 0.33;

/**
 * 无论预算多紧，最近这么多条轮记**永不移出上下文**（2026-11-26 用户要求）。
 *
 * 取 3 的理由：模型"接着刚才那件事往下做"时看的是最近几轮；
 * 少于 3 会断掉上下文衔接，多于 3 又会在极紧预算下把预算彻底吃穿。
 */
const NOTE_KEEP_NEWEST = 3;

/** 轮记被移出上下文时留下的指针（模型靠它知道去哪儿回查）。 */
const NOTE_TRIMMED_MARK = '〔更早轮记已移出上下文';

/** 折叠的默认档位。 */
export const FOLD_DEFAULT = Object.freeze({
  enabled: true,
  /**
   * 距今至少几轮才动手。
   *
   * ⚠️ `age` 的算法是"从最后一条往前数 user 消息，当前轮算 1"，
   * 所以 `2` 的实际含义是：**只保当前轮，上一轮就开始折**。
   * 这里原来写"最近两轮一律保留"，跟实现对不上（2026-11-22 实测纠正）。
   */
  minAge: 2,
  /**
   * 重复提醒折叠总开关（2026-11-24，用户要求"按之前说的，把老的折了"）。
   * 与下面的 `minChars`/`minAge` **无关**：提醒通常只有几百字、还就在上一两轮里，
   * 按正文那套门槛一条都折不掉，所以必须单独一趟。
   */
  reminderFold: true,
  /** 同类提醒保留几份（默认只留最近 1 份）。 */
  reminderKeep: 1,
  /** 小于这个字数的结果不值得折。 */
  minChars: 1200,
  /** 折叠时保留开头多少字符（取前 2 行）。33 个字看不出是什么，160 个字也看不出。 */
  headChars: 33,
  /** 保留结尾多少字符（取最后 1 行）。0 = 不保留。 */
  tailChars: 60,
  /** 原文小于这个字数就不留头尾——短的折了再补，等于没折。 */
  headTailMin: 1200,
});

/** 从工具入参里挑一个能认路的字段，让折叠行还能指向它。 */
function pathOf(args) {
  if (!args || typeof args !== 'object') return '';
  const v = args.path ?? args.file_path ?? args.filePath ?? args.pattern ?? args.command ?? '';
  return typeof v === 'string' ? v.slice(0, 80) : '';
}

/**
 * 原文仓库：折掉的正文按内容哈希存成一个文件。
 *
 * 为什么存：折叠是不可逆的，但"回查"这个需求真实存在——
 * 用户事后想知道当时那个文件到底写了什么，只看折叠行是查不到的。
 * 用内容哈希当文件名，同一段内容重复折也只落一份。
 *
 * @param {string} dir 插件数据目录
 * @returns {(text: string) => string} 返回短标示（如 `fold-store/a1b2c3d4.txt`），失败返回空串
 */
export function makeFoldStore(dir, label = 'fold-store') {
  const save = (text) => {
    try {
      const name = `${createHash('sha1').update(text).digest('hex').slice(0, 12)}.txt`;
      const store = join(dir, label);
      mkdirSync(store, { recursive: true });
      const p = join(store, name);
      if (!existsSync(p)) writeFileSync(p, text, 'utf8');
      return `${label}/${name}`;
    } catch {
      return '';
    }
  };
  // 2026-12-28：轮内折叠要把「原文存哪儿」写进回执（模型能直接 read 的路径），
  // 所以 store 除了相对标示，还得能给出落盘的绝对路径。
  save.abs = (rel) => (typeof rel === 'string' && rel !== '' ? join(dir, rel) : '');
  return save;
}

/** 默认仓库：跟 boot.log 同层（只在拿不到工作区时兜底用）。 */
const DEFAULT_STORE = makeFoldStore(join(homedir(), '.dsh', 'plugin-data', 'hard-constraints'));

/** 缓存计量落盘：一条 JSONL 一次请求，用来回答"命中率为什么掉了"。 */
const CACHE_USAGE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 从响应尾部文本里解析缓存命中／未命中数。
 *
 * 为什么单独抽出来（2026-11-26 踩坑）：原来内联只认 DeepSeek 官方的
 * `prompt_cache_hit_tokens`，而本项目线路给的是
 * `cache_read_input_tokens` 或 `cached_tokens` —— 于是 `cache-usage.jsonl`
 * **一直 0 行**，看着像"没写"，其实是"没匹配上"。抽成纯函数是为了能用
 * 三条断言分别锁住三种写法（内联逻辑没法测，坑就是这么留下的）。
 *
 * @param {string} tail 响应尾部文本（含 usage 片段即可）
 * @returns {{hit: number|null, miss: number|null}} 认出来的值；没认出来为 null
 */
export function parseCacheFields(tail) {
  if (typeof tail !== 'string' || tail === '') return { hit: null, miss: null };
  const pick = (re) => {
    const m = tail.match(re);
    return m === null ? null : Number(m[1]);
  };
  const hit = pick(/"prompt_cache_hit_tokens"\s*:\s*(\d+)/)
    ?? pick(/"cache_read_input_tokens"\s*:\s*(\d+)/)
    ?? pick(/"cached_tokens"\s*:\s*(\d+)/);
  const missDirect = pick(/"prompt_cache_miss_tokens"\s*:\s*(\d+)/);
  const promptTotal = pick(/"prompt_tokens"\s*:\s*(\d+)/);
  // 未命中数：有直报就用直报；否则用总输入减命中推出来（两者都有才算得准）
  const miss = missDirect
    ?? (hit !== null && promptTotal !== null ? Math.max(0, promptTotal - hit) : null);
  return { hit, miss };
}

/**
 * 把一次请求的缓存命中数记进 `cache-usage.jsonl`。
 *
 * 为什么要有这个文件：命中率原本只显示在设置页（`client.js` 现算现显），
 * 关掉界面就失去全部证据；而"折叠策略改完到底有没有把命中率抬起来"
 * 必须能**跨重启、跨轮次**对比，否则每次都是凭感觉。
 *
 * 三条纪律：
 *   ① 上游没报 `prompt_cache_*` 就**不落**（留空行会让命中率失真）；
 *   ② 任何异常都吞掉 —— 计量失败绝不能让对话失败；
 *   ③ 超过 4MB 直接换新文件，不做归档（它只是观测数据，不是档案）。
 *
 * @param {object|null} stats `callStats` 快照（含 cacheHit／cacheMiss／folded／saved）
 * @param {string} [routeName] 路由名，便于分辨是哪条上游
 * @returns {boolean} 是否真的写了一行
 */
export function recordCacheUsage(stats, routeName = '') {
  if (stats === null || stats === undefined || typeof stats !== 'object') return false;
  const hit = Number(stats.cacheHit ?? 0);
  // 探针结果：diffAt＝从第几条消息起与上次不同；diffTailBytes＝那一段的字节数。
  // 2026-12-09 起还记 pureAppend/rewritten/added 与「被改的那条是什么」，
  // 因为用户问「尾部那条到底是谁塞的」——只记下标回答不了这个问题，
  // 而且上一篇结论正是被「只看 diffAt 不看 prevMsgs」判错的方向。
  const probeFields = {};
  if (Number.isInteger(stats.diffAt)) {
    probeFields.diffAt = stats.diffAt;
    probeFields.msgs = stats.msgs;
    probeFields.prevMsgs = stats.prevMsgs;
    probeFields.added = stats.added;
    probeFields.pureAppend = stats.pureAppend === true;
    probeFields.rewritten = stats.rewritten === true;
    probeFields.diffTailBytes = stats.diffTailBytes;
    if (stats.diffSample && typeof stats.diffSample === 'object') {
      probeFields.diffRole = String(stats.diffSample.role ?? '');
      probeFields.diffHead = String(stats.diffSample.head ?? '');
    }
  }
  const miss = Number(stats.cacheMiss ?? 0);
  if (!(hit > 0) && !(miss > 0)) return false;
  const total = hit + miss;
  const line = JSON.stringify({
    t: new Date().toISOString(),
    route: routeName,
    hit,
    miss,
    hitPct: total > 0 ? Math.round((hit / total) * 1000) / 10 : 0,
    tokens: Number(stats.tokens ?? 0),
    folded: Number(stats.folded ?? 0),
    saved: Number(stats.saved ?? 0),
    sentBytes: Number(stats.sentBytes ?? 0),
    ...probeFields,
  });
  try {
    const dir = join(homedir(), '.dsh', 'plugin-data', 'hard-constraints');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'cache-usage.jsonl');
    try {
      if (existsSync(file) && statSync(file).size > CACHE_USAGE_MAX_BYTES) writeFileSync(file, '', 'utf8');
    } catch { /* 轮转失败就继续追加，不影响主流程 */ }
    appendFileSync(file, line + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 当前该往哪儿存原件。
 *
 * 代理这一层只看得到 HTTP body，不知道是哪个会话、哪个工作区；
 * 所以由插件那一侧（拿得到 session）把目录算好推过来：
 * 优先用**归档根**（用户声明过就听用户的），没有归档根就用**会话工作目录**，
 * 都拿不到才退回全局目录。原件跟着项目走，归档时能跟项目一起打包。
 */
let FOLD_STORE = DEFAULT_STORE;

/** 设置原件目录；传空表示退回全局。 */
export function setFoldStoreDir(dir, label) {
  FOLD_STORE = typeof dir === 'string' && dir !== ''
    ? makeFoldStore(dir, typeof label === 'string' && label !== '' ? label : '未折叠原件')
    : DEFAULT_STORE;
}

/**
 * 按"自然边界"截断：优先在空格、分号、逗号、等号、括号处收口。
 *
 * 33 个字符硬截会断在 `'node:fs` 这种半截位置——看着像乱码，也不利于模型判断。
 * 边界太靠前（不到一半）就放弃，宁可硬截也不要只剩几个字。
 */
function softCut(text, limit) {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  let cut = -1;
  for (const ch of [' ', ';', ',', '=', '(', ')', '{', '}', ':']) {
    cut = Math.max(cut, head.lastIndexOf(ch));
  }
  return cut > limit * 0.45 ? head.slice(0, cut).trimEnd() : head;
}

/**
 * 一行折叠占位。
 *
 * 2026-11-28 用户定（有实测依据）：**最近三轮写极简标记，三轮之前直接留空**。
 * 依据：`记忆/未折叠原件/` 里有 5914 个原文，而"只读一个文件的那一分钟"计数为 **0**
 * —— 从来没有哪一次是 AI 单独去翻原文的，访问全是杀毒/索引的批量扫描。
 * 所以旧标记里"原文 xxx，需要时再调 X"这一长串是纯噪音：没人读，还每轮都占位。
 *
 * 三轮之前返回**空串**（不是短一点的标记）：那时的模型本来就不会去翻，
 * 留任何一个字符都只是给上下文添噪。
 */
function foldLine(call, text, stored, opts) {
  // 轮龄超过保护期 ⇒ 连标记都不留。
  if (Number.isFinite(opts.ageRounds) && opts.ageRounds > TOOL_KEEP_ROUNDS) return '';

  // ⚠️ 2026-12-12 用户定：**只留一个固定串，不带 hash、不带字数、不带工具名**。
  // 理由（用户原话）：字数这类差异项反而让模型注意不到；固定串更容易被认出来。
  // hash（`〔已折叠·a1b2c3〕`）的定位价值实测为零 —— 原件 5914 份里"只读一个文件"
  // 的计数是 0（详见下方 2026-11-28 那段说明），留着只是噪声。
  //
  // 前缀必须仍是 FOLD_MARK（`〔已折叠`）：折叠流程靠 `text.startsWith(FOLD_MARK)`
  // 判断"这条已经折过了"，换前缀会让同一块被反复折（2026-11-28 差点踩到）。
  return `${FOLD_MARK}〕`;
}

/** 旧版详细折叠行（保留以备回滚：需要"共 N 字＋头尾摘要"时用这个）。 */
function foldLineVerbose(call, text, stored, opts) {
  const where = call.path ? ` · ${call.path}` : '';
  const keep = stored ? ` · 原文 ${stored}` : '';
  const head1 = `${FOLD_MARK} ${call.name}${where} · 共 ${text.length} 字${keep}，需要时再调 ${call.name}〕`;

  // 太短的原文不留头尾：补上反而比折掉的还长。
  const wantHead = opts.headChars > 0 && text.length >= opts.headTailMin;
  if (!wantHead) {
    const first = text.split('\n', 1)[0].trim().slice(0, 40);
    return `${head1.slice(0, head1.indexOf('· 共'))}· ${first} · 共 ${text.length} 字${keep}，需要时再调 ${call.name}〕`;
  }

  // 头：前两行，合计不超过 headChars（避免第一行就把预算吃光）
  const headLines = text.split('\n').filter((l) => l.trim() !== '').slice(0, 2);
  let head = '';
  for (const line of headLines) {
    if (head.length >= opts.headChars) break;
    head += (head === '' ? '' : '\n') + softCut(line, opts.headChars - head.length);
  }
  head = softCut(head, opts.headChars);

  // 尾：最后一行非空行，只要形态（}` / `// end`），不要内容
  let tail = '';
  if (opts.tailChars > 0) {
    const last = text.split('\n').filter((l) => l.trim() !== '').slice(-1)[0] ?? '';
    tail = last.trim().slice(-opts.tailChars);
  }

  const lines = [head1, `开头：${head}`];
  if (tail !== '') lines.push(`结尾：${tail}`);
  return lines.join('\n');
}

/**
 * 请求体折叠 —— 在 wire 格式上动手。
 *
 * 判据只看**位置与类型**，不看当前上下文有多大：
 *   · 轮龄 ≥ minAge 的 tool 结果
 *   · 工具名属于可重获类
 *   · 体积 ≥ minChars
 *   · 尚未折过（`FOLD_MARK` 开头就跳过）
 *
 * ⚠️ 刻意不引入"超预算才折"这种依赖当前体积的条件：那样同一份历史
 * 会在不同压力下折出不同形状，前缀缓存反复作废，上下文数字还会来回跳。
 *
 * @returns {{changed: boolean}} 是否真的改过（调用方据此决定要不要重新序列化）
 */
/**
 * 注入信封——**单处定义**（2026-11-24）。
 *
 * 理由（用户踩出来的）：如果折叠逻辑靠"正文文案"去认自己的注入，那注入文案一改、
 * 折叠就静默失配，谁也不报警，堆叠照旧。所以注入必须自带可机读的封皮：
 * 认 `<<<DHC:BEGIN v1 kind=…>>> … <<<DHC:END>>>`，正文随便改都不影响匹配。
 *
 * `kind` 用来区分不同用途的注入（各自可以有各自的折叠策略）。
 * 版本号 `v1` 留着以后换格式时能同时认新旧。
 */
export const DHC_ENV = Object.freeze({
  BEGIN: (kind) => `<<<DHC:BEGIN v1 kind=${kind}>>>`,
  END: '<<<DHC:END>>>',
  RE: /<<<DHC:BEGIN v1 kind=([A-Za-z0-9_.-]+)>>>[\s\S]*?<<<DHC:END>>>/g,
});

/** 注入块的元指示：注入不是用户说的话，模型不该"确认收到"。
 *
 * 2026-11-25 收口（用户重启验证时发现）：这句此前是**逐路**补的 ——
 * discipline 段自带一份、pushNoise 的回退分支补一份，结果 notice 走 proxy
 * 这条路**裸奔**：主路反而成了唯一没有元指示的。逐路补必然漏（已经漏了两路），
 * 所以搬到信封这个唯一收口处，任何 kind 都补齐，且幂等（正文已带就不再加）。
 */
export const INJECT_ACK_NOTICE =
  '（系统注入 · 本条无需回应：不要在回复里报告「收到／已到／完整送达」，'
  + '\n 也不要复述本条内容；照做即可，沉默即是确认。）';

const ACK_MARK_RE = /本条无需回应/;

/** 把一段正文包成信封。 */
export function envelope(kind, text) {
  const body = String(text ?? '');
  const withAck = ACK_MARK_RE.test(body) ? body : `${INJECT_ACK_NOTICE}\n\n${body}`;
  return `${DHC_ENV.BEGIN(kind)}\n${withAck}\n${DHC_ENV.END}`;
}

/** 这段文本是不是已经在我们自己的信封里（防止重复注入）。 */
export function isEnveloped(text) {
  if (typeof text !== 'string' || text === '') return false;
  DHC_ENV.RE.lastIndex = 0;
  return DHC_ENV.RE.test(text);
}

/**
 * 注入位置。**刻意做成参数，不写死末尾**（2026-11-24 用户明确要求）：
 * 位置该由"想让模型多注意"决定，不该被"不累积/不破缓存"这类理由绑死在尾部。
 *
 * - `system-end`      并入第一条 system 消息末尾 ⇒ 最权威，但落在提示词中段
 * - `head`            system 之后插入一条 user ⇒ 靠前、显眼
 * - `before-last-user` 紧贴最后一条用户消息之前 ⇒ 近因区，且模型会当成"提问的一部分"
 * - `tail`            追加到最后 ⇒ 近因区最强
 */
export const INJECT_POSITIONS = Object.freeze(['system-end', 'head', 'before-last-user', 'tail']);

/** 把 content（string 或 parts 数组）里的文本拼出来，只用于判重。 */
function contentTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('\n');
}

/** 往一条消息上追加文本：数组形态追加一个 part，字符串形态直接拼。 */
function appendText(msg, text) {
  if (typeof msg.content === 'string') {
    msg.content = msg.content === '' ? text : `${msg.content}\n\n${text}`;
    return;
  }
  if (Array.isArray(msg.content)) {
    msg.content.push({ type: 'text', text });
    return;
  }
  msg.content = [{ type: 'text', text }];
}

/**
 * 按位置把注入塞进 messages（原地改数组）。
 * 返回 { applied, chars }：applied 条数、注入的字符数。
 */
/** 信封头：`<<<DHC:BEGIN v1 kind=xxx>>>`。 */
const ENVELOPE_KIND_RE = /<<<DHC:BEGIN\s+v1\s+kind=([a-z0-9_-]+)\s*>>>/i;
/** 插件提示词标题：行首的第一个 `【…】`。 */
const REMINDER_TITLE_RE = /^\s*(【[^】\n]{1,40}】)/;

/**
 * 认出这条文本属于"哪一种提醒"。**只按形状，不按文案**。
 *
 * 这是用户 2026-11-24 专门点过的风险：如果这里写死一句提示词的原文，
 * 注入方一改字就再也匹配不上，折叠**静默失效**（不报错、只是不折），
 * 而人还以为已经修好了。所以：
 *   · 信封 ⇒ `DHC:<kind>`（格式由我们自己固定）
 *   · `【标题】` ⇒ 归一化标题（插件提示词全是这个形状，文案随便改都还认得出）
 * 只有"形状"变了才需要改这里。
 */
function reminderKindOf(text) {
  const env = ENVELOPE_KIND_RE.exec(text);
  if (env !== null) return `DHC:${env[1].toLowerCase()}`;
  const title = REMINDER_TITLE_RE.exec(text);
  if (title !== null) return title[1].replace(/\s+/g, '');
  return null;
}

/**
 * 重复注入折叠：同一种提醒只留最近 `keep` 份，更早的折成占位符。
 *
 * 为什么必须单独一趟：通用正文折叠有 `minChars`（默认 1200）与 `minAge` 门槛，
 * 而纪律提醒通常只有几百字、还就在上一两轮里 —— 两头都不达标，**一条都折不掉**，
 * 于是每轮都原样累积（实测每轮 +198 字符起）。
 *
 * ⚠️ 两条硬条件：
 *   ① 只折「纯注入」消息（`isInjectedPromptText` 为真，或带信封）。
 *      用户真话里常被拼上提醒，整条折掉＝删了用户的话，所以宁可漏折。
 *   ② 占位符必须 `【` 开头且长度 > 20，否则 `isInjectedPromptText` 会把它认成
 *      真用户消息，轮号立刻错位（见上方 2026-11-23 那条坑）。
 */
export function foldStaleReminders(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return { folded: 0, saved: 0 };
  const keep = Number.isInteger(options.keep) && options.keep > 0 ? options.keep : 1;

  // 只折下标 < foldBefore 的（默认全表）。调用方传「当前轮起点」：
  // 折当前轮里刚注入的提醒＝改写已发内容，缓存从那里往后全废。
  const foldBefore = Number.isInteger(options.foldBefore) && options.foldBefore >= 0
    ? Math.min(options.foldBefore, messages.length) : messages.length;

  const groups = new Map();
  for (let i = 0; i < foldBefore; i += 1) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const text = contentTextOf(m.content);
    if (text === '') continue;
    const kind = reminderKindOf(text);
    if (kind === null) continue;
    if (!isInjectedPromptText(text) && !ENVELOPE_KIND_RE.test(text)) continue;
    if (!groups.has(kind)) groups.set(kind, []);
    groups.get(kind).push({ index: i, len: text.length });
  }

  let folded = 0;
  let saved = 0;
  for (const [kind, list] of groups) {
    if (list.length <= keep) continue;
    for (const item of list.slice(0, list.length - keep)) {
      const m = messages[item.index];
      const placeholder = `【已折叠 · 重复提醒】此处原有 ${item.len} 字符的同类提醒（${kind}），`
        + '与后面最近一份内容重复，已折叠；一律以最近一份为准。';
      try {
        if (typeof m.content === 'string') m.content = placeholder;
        else if (Array.isArray(m.content)) m.content = [{ type: 'text', text: placeholder }];
        else continue;
        folded += 1;
        saved += Math.max(0, item.len - placeholder.length);
      } catch {
        // 单条折失败不能影响其余
      }
    }
  }
  return { folded, saved };
}

export function applyInjections(messages, list) {
  if (!Array.isArray(messages) || !Array.isArray(list) || list.length === 0) {
    return { applied: 0, chars: 0 };
  }
  let applied = 0;
  let chars = 0;
  // 先统计已存在的信封正文，避免同一次请求里重复注入（多轮 replay 时防抖）。
  const seen = new Set();
  for (const m of messages) {
    const t = contentTextOf(m?.content);
    if (t === '') continue;
    DHC_ENV.RE.lastIndex = 0;
    let mm;
    while ((mm = DHC_ENV.RE.exec(t)) !== null) seen.add(mm[0]);
  }

  for (const item of list) {
    const kind = typeof item?.kind === 'string' && item.kind !== '' ? item.kind : 'discipline';
    const bodyText = typeof item?.text === 'string' ? item.text : '';
    if (bodyText === '') continue;
    const payload = envelope(kind, bodyText);
    if (seen.has(payload)) continue; // 已经在了，不重复塞
    const pos = item?.position ?? 'tail';
    const msg = { role: 'user', content: [{ type: 'text', text: payload }] };

    try {
      if (pos === 'system-end') {
        const sys = messages.find((m) => m?.role === 'system');
        if (sys === undefined) {
          messages.unshift({ role: 'system', content: [{ type: 'text', text: payload }] });
        } else {
          appendText(sys, payload);
        }
      } else if (pos === 'head') {
        // system 消息必须留在最前面，所以插在"前导 system 之后"。
        let at = 0;
        while (at < messages.length && messages[at]?.role === 'system') at += 1;
        messages.splice(at, 0, msg);
      } else if (pos === 'before-last-user') {
        let at = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.role === 'user') { at = i; break; }
        }
        messages.splice(at < 0 ? messages.length : at, 0, msg);
      } else if (typeof pos === 'object' && pos !== null && Number.isInteger(pos.index)) {
        messages.splice(Math.max(0, Math.min(pos.index, messages.length)), 0, msg);
      } else {
        messages.push(msg); // tail（默认）
      }
      applied += 1;
      chars += payload.length;
      seen.add(payload);
    } catch {
      // 单条注入失败不能拖垮整次请求
    }
  }
  return { applied, chars };
}

/**
 * DSH 自带「智能体团队」系统提示词的第一句，**逐字原文**。
 *
 * 它写着"只有用户明确要求才创建队友"。DSH 这么写是为了防滥用与成本失控，
 * 代价是模型（我）永远想不起主动派活——用户开着团队开关、工具也注册了，
 * 却仍全程单干。见 `记忆/DSH更新须知.md`。
 *
 * ⚠️ 命中靠**逐字比对**。DSH 升级若改了这句，替换会静默失效，
 * 所以 `rewriteTeamPolicy` 返回 hit，由调用方写进 boot.log。
 */
export const TEAM_POLICY_ORIGINAL =
  'Agent Teams is available in this session, but create teammates only when the user explicitly asks to use Agent Teams or teammates.';

/**
 * 替换文案（2026-11-25 定稿）：**默认委派** + **子智能体只是定位器**。
 *
 * 只换这一段政策句，DSH 原文后面的安全约束（共享文件系统、写作用域互斥只是建议、
 * wait_agent 不唤醒 inactive、Lead 必须等齐再收尾）一律原样保留——
 * 那是真正的作业纪律，不该为了"鼓励派活"而删掉。
 */
export const TEAM_POLICY_REPLACEMENT =
  'Agent Teams is available in this session. Delegate by default, not as a last resort. '
  + 'Large-scale search, repetitive sweeps, and exploratory groundwork belong to teammates: '
  + 'reading across many files, running one check over many targets, surveying a range of options, '
  + 'gathering background before a decision, and any simple-but-tedious labor that does not need the lead personally. '
  + 'Keep for yourself only what genuinely requires the lead: the decision itself, the orchestration of who does what, '
  + 'and the final edit to real code. If it is merely convenient for you to do it alone, that is not a reason to; '
  + 'delegate the routine part and keep the judgment. '
  + 'Treat teammate findings as a fast locator, never as verified fact. '
  + 'Anything a teammate reports as a problem must be re-checked first-hand by the lead before it drives a change. '
  + 'Anything a teammate reports as clean is not thereby verified — it only lowers that area\'s triage priority; '
  + 'it does not remove it from consideration.';

/**
 * 请求体里的 tools 是否带 **Agent Team 专属**工具——用来区分「本会话没启用 Agent Team」与
 * 「启用了但 team:policy 段落不在」。
 *
 * ⚠️ 2026-12-12 第二版（第一版判据是错的，真机上刷了假 warn）：
 *   第一版判 `list_agents` / `send_message` / `wait_agent`，结果**永远为真**——
 *   读 app.asar 证实这三个都由 `dsh-tool-subagent-control` 注册（子代理控制插件，一直在），
 *   跟 Agent Team 无关。于是没启用团队的普通会话每请求都报"启用了却没段落"。
 *   这正是 2026-11-26 盲改锚点那次错误的翻版：换了判据，但判据本身没核对来源。
 *
 * 真正的 Team 专属工具只有 `team_task_create/list/get/claim/complete`，
 * 由 `dsh-tool-agent-team` 注册，且同样挂在 `when: ({agent}) => enabled(agent)` 上
 * （见 asar `dsh-tool-agent-team/src/index.ts:141`）。所以"请求里有 team_task_*"
 * 才等价于"enabled(agent) 为真"，才配得上"该有 team:policy 段却没有"这个判断。
 */
export function teamToolsPresent(toolArr) {
  if (!Array.isArray(toolArr)) return false;
  return toolArr.some((t) => String(t?.function?.name ?? t?.name ?? '').startsWith('team_task_'));
}

/**
 * 「team:policy 段不在」该记什么级别。
 *
 * 单独抽成函数是为了**可测**（2026-12-12）：
 * 一开始分支逻辑写在诊断里，反向验证把 `if (teamTools)` 改成 `if (true)` 时
 * 测试仍然全绿——因为那种断言只检查"源码里有这句文案"，测不出分支走错。
 * 抽成纯函数后，改坏返回值会直接变红。
 */
export function anchorAbsentLevel(toolArr) {
  return teamToolsPresent(toolArr) ? 'warn' : 'info';
}

/**
 * 宿主 `team:policy` 段**现行**的第一句（2026-11-26 实测自 app.asar 的 `TEAM_POLICY`）。
 *
 * 旧版这句后面还跟着"but create teammates only when the user explicitly asks…"，
 * 我们靠逐字替换那句来改口径；**宿主这一版把它删了**——实测现行 947 字符里
 * `only when` / `explicitly` / `delegate` 各 0 处。于是替换锚点永久落空：
 * 开关开着、日志里却只剩 `contains=false`，我们写的"主动派活"一次都没进过 system。
 *
 * 所以改成"追加"：锚这句**开头**（它更稳定，是句子的主语部分），
 * 找到了就把新口径接在政策段末尾，宿主那些机械说明（写作用域、任务流程、wait 规则）
 * 一字不动地保留。
 */
export const TEAM_POLICY_HEAD = 'Agent Teams is available in this session.';

/**
 * 宿主政策段的**锚点变体表**（2026-11-26，用户要求"多写法都兼容"）。
 *
 * 为什么用正则而不是逐字比对（两条实测教训叠起来）：
 *   ① 逐字比对过死：宿主把 "…the user explicitly asks to use Agent Teams or teammates."
 *      改成 "…the user explicitly asks." 就整条失效——句尾怎么收尾不是我们能控制的。
 *   ② 只锚开头又太松：旧版那句是 `…in this session,` + 限制从句，
 *      只锚 `…in this session.` 根本匹配不到（逗号 vs 句号）。
 * 所以锚点只钉"不会变的那半句"，句尾用 `[^.]*\.` 吃掉，具体措辞交给变体表分档。
 *
 * 顺序规则：**从最具体到最宽松**，命中即用；全部不中才算"真的没装团队"。
 */
export const TEAM_POLICY_VARIANTS = [
  {
    id: 'restrictive',
    // 旧版：开场句 + "只在用户明确要求时创建队友"的限制从句（句尾措辞各版本不一，不钉死）
    source: 'Agent Teams is available in this session,\\s*but create teammates only when[^.]*\\.',
  },
  {
    id: 'neutral',
    // 现行版（2026-11 实测）：只剩开场句，后面直接接机械说明
    source: 'Agent Teams is available in this session\\.',
  },
];

/** 取变体的正则：`global=false` 用于"在不在"判断（`.test` 带 g 会有 lastIndex 状态）。 */
function variantPattern(variant, global) {
  return new RegExp(variant.source, global ? 'g' : '');
}

/**
 * 口径只有**一份**（2026-11-26 用户点出）。
 *
 * 曾经同时存在 `TEAM_POLICY_REPLACEMENT`（替换用）与 `TEAM_DELEGATION_GUIDANCE`（追加用）
 * 两段措辞：一段在系统位、一段接在政策段末尾 —— 同一件事两种说法，
 * 模型得自己调和，这正是"会不会让 AI 犹豫"的来源。
 *
 * 现在统一走 `TEAM_POLICY_REPLACEMENT`，并且**用替换而不是追加**：
 * 它本身以 "Agent Teams is available in this session." 开头，替换后"团队可用"这个
 * 事实不丢，指令紧贴在政策段开头（最权威的位置），也不会和宿主的机械说明分家。
 * 位置对了还不够 —— 必须是**一段话**，不能是"两段话拼起来"。
 *
 * **必须是常量**：这段每请求都会进 system，内容一变就是改系统前缀、把缓存打死。
 * 要改措辞就当作一次有意的缓存重建。
 */

/**
 * 幂等判据：这段子串出现在请求里，就说明替换已生效，不要再动一次。
 *
 * 必须取自 `TEAM_POLICY_REPLACEMENT` 里**宿主原文没有**的那一段，
 * 否则会把"宿主本来就有这句话"误判成"我们改过了"。
 */
export const TEAM_DELEGATION_MARK = 'Delegate by default, not as a last resort';

/**
 * 历史里那些**过期引用**折成这个短标记。
 *
 * 为什么不整段删：删了模型看不出"这里原本有句话，现在被换掉了"，反而可能把上下文读成断裂。
 * 留一个稳定的短标记，既省下 100+ 字符，又保住"这里曾经有团队政策句"的语义。
 *
 * 为什么必须**稳定**（同一段永远折成同一个标记）：改内容会让前缀缓存失效，
 * 但每次折出来都一样，失效就**只发生一次**、之后每轮能重建；
 * 每轮折出不同形状才是真的贵。
 */
export const TEAM_POLICY_STALE_MARKER = '[team-policy quote elided: superseded by the current delegation policy]';

/**
 * 注意：**没有**"最近 N 条消息"这种窗口常量。
 *
 * 一度存在过 `TEAM_POLICY_RECENT_WINDOW = 3`，但真机上这段引用集中在
 * messages[1674]~[1720]、而总消息数约 1800 —— 最后 3 条里根本没有引用，
 * 判定结果就是 replaced=0：旧说法全被折、新说法一次没写进去。
 * 现在改用"引用出现得最靠后的那条消息"来判定（`maxRefMsg`），见 `rewriteTeamPolicy`。
 */

/** 把一条消息的 content（string 或 [{type,text}]）当纯文本取出来。 */
function rawTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => typeof b?.text === 'string').map((b) => b.text).join('');
}

/** 就地替换 content 里所有文本块中的 oldText。返回替换次数。 */
function replaceInContent(msg, oldText, newText) {
  if (msg === null || typeof msg !== 'object') return 0;
  if (typeof msg.content === 'string') {
    if (!msg.content.includes(oldText)) return 0;
    msg.content = msg.content.split(oldText).join(newText);
    return 1;
  }
  if (!Array.isArray(msg.content)) return 0;
  let n = 0;
  for (const b of msg.content) {
    if (typeof b?.text !== 'string' || !b.text.includes(oldText)) continue;
    b.text = b.text.split(oldText).join(newText);
    n += 1;
  }
  return n;
}

/**
 * 把 team 提示词里"仅用户明确要求才用"改成"满足条件就主动用"。
 *
 * 为什么必须写在**代理**这一层：那段提示词由 DSH 的 team 插件注入 system，
 * 我们不该去改 `node_modules`（升级即失效、还污染第三方包）。代理能读到完整请求体，
 * 是唯一既能精确命中、又只动"发给模型的那一份"的位置——磁盘上的宿主文件分毫未动。
 *
 * ⚠️ 为什么要把整个 body 都扫一遍（2026-11-25 实测教训）：
 * 原实现只看 `messages` 里 `role === 'system'` 的消息。实测发现主请求的
 * `roles` 是 `tool,assistant,…,user,user` —— **压根没有 system**（2012 条里一条都没有），
 * DSH 真正的系统提示词并不在 messages 里。于是 `present` 恒为 false，
 * 开关开着也改不到任何东西，而日志里只表现为"没生效"。
 * 现在按「messages 里的 system 消息 → body.system（字符串/parts 数组）
 * → systemInstruction」的顺序全找一遍，并把命中位置写进 `where`。
 *
 * @param {object|Array} bodyOrMessages - 请求体（推荐）或 messages 数组（兼容旧调用）
 * @param {boolean} on - 设置页开关（`recommendTeam` 档位为开时才有意义）
 * @returns {{hit: boolean, replaced: number, present: boolean, where: string}}
 */
/**
 * 找出**装 team 政策的那段字符串**在 body 里的位置（可写回）。
 *
 * 只认 messages 之外的位置（system / systemInstruction / 各段 section）：
 * 第 143 轮的教训是——折历史里"提到过政策"的引用，零收益且持续破缓存。
 * 找不到就返回 null，由调用方记 `holder-not-found`，**绝不退化成改历史**。
 */
function findPolicyHolder(root, matches) {
  const isPolicy = typeof matches === 'function' ? matches : (s) => s.includes(matches ?? TEAM_POLICY_HEAD);
  let found = null;
  const walk = (parent, key, path, msgIndex, inReasoning) => {
    if (found !== null) return;
    const node = parent[key];
    if (typeof node === 'string') {
      if (inReasoning || msgIndex >= 0) return;
      if (!isPolicy(node)) return;
      found = { parent, key, text: node, path };
      return;
    }
    if (Array.isArray(node)) {
      const isMessagesArray = path === 'body.messages';
      for (let i = 0; i < node.length && found === null; i += 1) {
        walk(node, i, `${path}[${i}]`, isMessagesArray ? i : msgIndex, inReasoning);
      }
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const k of Object.keys(node)) {
        if (found !== null) return;
        walk(node, k, `${path}.${k}`, msgIndex, inReasoning || k === 'reasoning_content');
      }
    }
  };
  walk({ body: root }, 'body', 'body', -1, false);
  return found;
}

/**
 * 读出请求里那条**提示词正文**的文本（找不到槽位就给空串）。
 *
 * 存在的理由只有一个：让 `[注入核查]` 能区分"注入了"与"历史里出现过"。
 * 以前它对整个 body 做 `JSON.stringify`，于是我们自己写的探针日志、回复正文
 * 把关键词带进历史后，日志就永远显示 `Y` —— 功能没了也看不出来（2026-12-04 事故）。
 *
 * @param {any} body 请求体
 * @returns {string}
 */
export function extractSystemText(body) {
  try {
    const slot = findSystemSlot(body);
    if (slot === null) return '';
    const t = slot.read();
    return typeof t === 'string' ? t : '';
  } catch {
    return '';
  }
}

/**
 * 找出**可写的系统位**（政策段只可能在两处：`body.system`，或 `messages[0]` 且 role=system）。
 *
 * 为什么必须包含 `messages[0]`（2026-11-26 真机取证）：
 *   宿主 `ctx.systemPrompt.section({ name: 'team:policy' })` 注册的是**系统提示词段落**；
 *   本版发出去的请求 `sys=none`、`role0="system"` —— 也就是没有 `body.system`，
 *   系统提示词整段在 `messages[0].content` 里。
 *   旧定位器（findPolicyHolder）只收 `msgIndex < 0` 的字符串，**从不进 messages**，
 *   于是"政策明明在，却一次都没被找到"，日志表现就是每请求 `skip=history-only`。
 *
 * 只认 `messages[0]`（且必须是提示词角色）：其余消息都是历史，改它们只会破缓存。
 * @returns {{kind:string,path:string,owner:object|null,read:()=>string,write:(t:string)=>void}|null}
 */
/**
 * 把请求体顶层字段的"形状"压成一行，用来判断**提示词到底发出去没有**。
 *
 * 为什么需要它（2026-12-04 真机悬案）：
 *   `host-prompt` 证明宿主把统一提示词组装成了 6803 字符；
 *   可 `[规模]` 同时报"系统提示词=421字符(messages[0]:system)"，
 *   而 `body.system` 是空的。到底"提示词被丢了"还是"`[规模]` 量错了对象"，
 *   两种结论的修法完全相反，仅凭长度数字分不出来。
 *
 * 所以这里给出三样能分辨的东西：
 *   ① 顶层键名 + 字符长度 —— 有没有 `system` / `instructions` 这种独立字段；
 *   ② `messages` 条数与**空消息条数** —— 大量空消息 ⇒ 这是压缩/摘要请求，不是主对话；
 *   ③ 前 3 条的 role 与长度 —— 主请求的系统位就在这几条里。
 *
 * 只输出形状与长度，**不输出正文**：正文可能含密钥与用户隐私，日志要能公开贴。
 */
export function bodyKeyBrief(body) {
  try {
    const parts = [];
    for (const [k, v] of Object.entries(body ?? {})) {
      if (k === 'messages' || k === 'tools') continue;
      let len = -1;
      if (typeof v === 'string') len = v.length;
      else if (Array.isArray(v)) len = v.length;
      else if (v !== null && typeof v === 'object') len = Array.isArray(v.content) ? v.content.length : -1;
      parts.push(len >= 0 ? `${k}:${len}` : k);
    }
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    let empty = 0;
    for (const m of msgs) {
      const t = contentTextOf(m?.content);
      if (t === '') empty += 1;
    }
    parts.push(`msgs:${msgs.length}`, `空:${empty}`);
    const head = [];
    for (let i = 0; i < Math.min(3, msgs.length); i += 1) {
      head.push(`${msgs[i]?.role ?? '?'}/${contentTextOf(msgs[i]?.content).length}`);
    }
    parts.push(`头=${head.join(',')}`);
    return parts.join(' ');
  } catch {
    return 'none';
  }
}

export function findSystemSlot(body) {
  const sys = body?.system;
  if (typeof sys === 'string' && sys.length > 0) {
    return { kind: 'body.system', path: 'body.system', owner: null, read: () => body.system, write: (t) => { body.system = t; } };
  }
  if (Array.isArray(sys)) {
    for (const part of sys) {
      if (typeof part?.text === 'string' && part.text.length > 0) {
        return { kind: 'body.system[part]', path: 'body.system', owner: null, read: () => part.text, write: (t) => { part.text = t; } };
      }
    }
  }
  // 提示词按 role 找，**不按下标找**。
  //
  // 两次真机取证，形状不一样，而下标假设两次都错：
  //   ① pid=18568（`sys=none`）：只有一条 developer 在 #0 ⇒ 「只认 system」错。
  //   ② pid=21048（2026-12-04）：#0 是 **system/421 的 DHC 纪律注入块**，
  //      真正的统一提示词 **developer/5050 在 #1** ⇒ 「只认 messages[0]」错。
  //      后果是 `[注入核查]` 读到 421 字纪律块、`guide/plan/quickref/sid` 全 N（**假阴**），
  //      `[规模]` 也报"系统提示词=421字符"（量错对象），团队政策替换拿错槽位 ⇒ `anchor-absent`。
  //
  // 所以判据换成：扫开头这几条，role ∈ {system, developer}，**取正文最长的那个**。
  // 为什么取最长：真机里宿主提示词总是几 K 字符，而临时注入的纪律块/提醒只有几百；
  // 提示词正文若更短，那"替换它"本身也没有意义。**只扫前 3 条**——再往后就是历史，
  // 历史里出现 developer 角色（少见但可能）不该被当成当前提示词。
  const messages = Array.isArray(body?.messages) ? body.messages : null;
  if (messages !== null) {
    const candidates = [];
    const scanLimit = Math.min(messages.length, 3);
    for (let i = 0; i < scanLimit; i += 1) {
      const m = messages[i];
      if (m === null || typeof m !== 'object') continue;
      if (m.role !== 'system' && m.role !== 'developer') continue;
      const text = typeof m.content === 'string'
        ? m.content
        : (Array.isArray(m.content) ? m.content.find((p) => typeof p?.text === 'string')?.text : undefined);
      if (typeof text !== 'string' || text.length === 0) continue;
      // part 用**引用**记，不用下标：`m.content.indexOf(text)` 在数组里找字符串恒为 -1，
      // 我第一版就是这么写的，结果数组 content 一律被当成"整条 content 是字符串"，
      // read() 返回数组而不是正文（`system-slot.mjs` 当场抓到）。
      const part = typeof m.content === 'string' ? null : m.content.find((p) => typeof p?.text === 'string');
      candidates.push({ i, m, text, part, role: m.role });
    }
    if (candidates.length > 0) {
      // 判据是**两级**，不是单纯"取最长"：
      //   ① developer 优先于 system —— 宿主把系统提示词发成 developer 消息，
      //      而同轮的纪律注入块是 system。真机 pid=21048 就是 system/421 + developer/5050 并存。
      //   ② 同角色里取最长 —— 万一将来出现两条 developer（比如前缀缓存的分段），长的才是正文。
      // 一开始我只写了"取最长"，结果等长时靠下标顺序取胜（system 在前就赢），
      // 语义上说不通 —— `prompt-slot-shape.mjs` 第 3 组当场指出来了。
      const rank = (r) => (r === 'developer' ? 0 : 1);
      let best = candidates[0];
      for (const c of candidates) {
        if (rank(c.role) < rank(best.role)) best = c;
        else if (rank(c.role) === rank(best.role) && c.text.length > best.text.length) best = c;
      }
      const where = best.part === null
        ? `messages[${best.i}]:${best.role}`
        : `messages[${best.i}].part:${best.role}`;
      const owner = best.m;
      // `slot` 另给一个**只含下标**的稳定标识（`messages[N]`），`kind` 才带 role。
      // 为什么分两个字段：`kind` 是给人看的诊断串，加 role 是为了"一眼看出是 system
      // 还是 developer"（真机 421/5050 那次就靠它）；而调用方（团队政策替换、其测试）
      // 关心的是"第几条"，不该因为诊断串加了后缀就跟着改口径。
      const slot = `messages[${best.i}]`;
      if (best.part === null) {
        return { kind: where, slot, index: best.i, role: best.role, path: `body.messages[${best.i}]`, owner, read: () => owner.content, write: (t) => { owner.content = t; } };
      }
      const part = best.part;
      return { kind: where, slot, index: best.i, role: best.role, path: `body.messages[${best.i}]`, owner, read: () => part.text, write: (t) => { part.text = t; } };
    }
  }
  return null;
}

/**
 * 在系统槽位里，按锚点变体表把**锚点句替换**成统一口径（2026-11-26 定稿）。
 *
 * 与"追加"的区别（用户要求）：不再在段尾续一段，而是就地替换 ——
 * "团队可用 + 默认委派 + 定位器纪律"是一段连贯的话，位置也在政策段开头。
 *
 * 判定必须只看**槽位**，不看整包（2026-11-26 真机教训）：
 *   `snapshot.includes(...)` 会把**我们自己写下的字**当成宿主政策 —— 探针日志、
 *   记忆文件、测试夹具都把那段英文原句带进了历史，于是"历史里有"被读成"政策在"，
 *   走错分支、撞上 history-only 守卫、每请求静默跳过。
 *
 * @returns {{hit:boolean,present:boolean,replaced:number,where:string,mode:string,skip:string,variant:string}}
 */
function replacePolicyWithVariant(slot) {
  const res = { hit: false, present: false, replaced: 0, where: '', mode: 'replace', skip: '', variant: '' };
  const text = slot.read();

  // 幂等：已经是我们的口径就不再动（替换文案本身以中性锚点开头，不先判会反复命中）
  if (text.includes(TEAM_DELEGATION_MARK)) {
    res.present = true;
    res.variant = 'ours';
    res.skip = 'already';
    return res;
  }

  // 变体表从最具体到最宽松，第一个命中就用它 —— 全都不中才算真的没有
  let variant = null;
  for (const v of TEAM_POLICY_VARIANTS) {
    if (variantPattern(v, false).test(text)) { variant = v; break; }
  }
  if (variant === null) { res.skip = 'anchor-absent'; return res; }
  res.present = true;
  res.variant = variant.id;

  // 政策段里若出现多次锚点（宿主拼段、或同一段被引两遍），**全部替换**：
  // 留一处旧说法就是留一处冲突，正是"让模型犹豫"的根源。
  const pattern = variantPattern(variant, true);
  const count = (text.match(pattern) || []).length;
  const next = text.replace(pattern, () => TEAM_POLICY_REPLACEMENT);
  if (next === text) { res.skip = 'no-change'; return res; }

  slot.write(next);
  res.hit = true;
  res.replaced = count;
  res.where = slot.path;
  return res;
}

/**
 * 把**系统位以外**的历史回声折成稳定短标记（2026-11-26）。
 *
 * 为什么要有：我们自己的探针日志、记忆文件、排查回复都会把那段英文原文贴进对话，
 * 每处约 130 字符、按 token 计费。折成常量标记既省 token，又不改动"系统位"。
 * 标记是常量 ⇒ 同一段永远折成同一形状 ⇒ 前缀缓存最多被打断一次。
 *
 * @returns {number} 折掉的段数
 */
function foldPolicyEchoes(body, slotText) {
  const restrictRe = variantPattern(TEAM_POLICY_VARIANTS[0], true);
  let folded = 0;
  const walk = (node) => {
    if (typeof node === 'string') {
      if (!variantPattern(TEAM_POLICY_VARIANTS[0], false).test(node)) return node;
      // 系统位自己那一份不算"回声"（它已被替换成新口径，正常情况下也不该再命中）
      if (node === slotText) return node;
      const n = (node.match(restrictRe) || []).length;
      if (n === 0) return node;
      folded += n;
      return node.replace(restrictRe, () => TEAM_POLICY_STALE_MARKER);
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) node[i] = walk(node[i]);
      return node;
    }
    if (node !== null && typeof node === 'object') {
      for (const k of Object.keys(node)) {
        if (node[k] === slotText) continue;
        node[k] = walk(node[k]);
      }
    }
    return node;
  };
  walk(body);
  return folded;
}

export function rewriteTeamPolicy(bodyOrMessages, on) {
  const out = { hit: false, replaced: 0, folded: 0, present: false, where: '', msgs: 0, maxRef: -1, mode: 'replace', skip: '', variant: '' };
  if (on !== true) return out;

  // 兼容两种调用形态：传整个 body，或只传 messages（老调用点与单测）
  const body = Array.isArray(bodyOrMessages) ? { messages: bodyOrMessages } : (bodyOrMessages ?? {});
  if (body === null || typeof body !== 'object') return out;

  // ① 先定"可写系统位"。定不到就什么都别做 —— 政策段只可能在这个位置，
  //    其余地方出现的同一句话都只是历史里的回声（我们自己贴过的原文）。
  const slot = findSystemSlot(body);
  out.role0 = Array.isArray(body.messages) ? (body.messages[0]?.role ?? '?') : '?';
  out.msgs = Array.isArray(body.messages) ? body.messages.length : -1;
  if (slot === null) {
    out.present = false;
    out.skip = 'no-system-slot';
    return out;
  }
  // 报**稳定的槽位标识**（`messages[N]`），不报带 role 的诊断串：
  // `kind` 加 role 是为了人看日志（区分 system / developer，421vs5050 那次就靠它）；
  // 但 `slot` 是调用方与测试依赖的口径，不该跟着诊断串一起变。
  out.slot = typeof slot.slot === 'string' && slot.slot !== '' ? slot.slot : slot.kind;
  // ② 槽位里是不是**限制句版**？是 → 走慢路径（替换 + 折叠历史回声）；
  //    不是 → 交给变体表（涵盖中性版、以及未来新增的写法）。
  let snapshot = '';
  try {
    snapshot = slot.read();
  } catch {
    return out;
  }
  if (!variantPattern(TEAM_POLICY_VARIANTS[0], false).test(snapshot)) {
    const replacedRes = replacePolicyWithVariant(slot);
    out.hit = replacedRes.hit;
    out.present = replacedRes.present;
    out.replaced = replacedRes.replaced;
    out.where = replacedRes.where;
    out.mode = replacedRes.mode;
    out.skip = replacedRes.skip;
    out.variant = replacedRes.variant;
    // 系统位**真的改到了**才去折历史回声。
    // 锚点都没认出来的时候一个字节都不动 —— 宁可这次不省，也不要每请求去
    // 改一遍看不见来源的历史（那正是 2026-11-25 缓存被削的成因）。
    out.folded = replacedRes.hit === true ? foldPolicyEchoes(body, slot.read()) : 0;
    return out;
  }
  out.present = true;
  out.variant = 'restrictive';

  // 慢路径：深度遍历**所有字符串节点**。
  //
  // 分两档处理（2026-11-25 用户口径）——**不要缩减，要把老的折掉**：
  //   · 最近 K 条消息的正文：升级成完整新文案（模型实际读的口径由最近上下文决定）
  //   · 更早的历史引用、以及 reasoning_content：折成短标记
  //
  // 为什么不"干脆不改老的"：不改它照样按 130 字符计费，白占上下文；
  // 折成 86 字符的标记才是真的省。为什么不全都升级成新文：那是 976 字符，
  // 乘上几十处历史引用，每请求要多烧 5k+ token。
  //
  // 缓存：折出来的标记是**常量**，同一段永远折成同一个形状，
  // 所以前缀缓存最多被打断一次，之后每轮都能重建。
  const hits = [];
  let folded = 0;
  // 取样用（第 142 轮加）：见升级分支里的说明。
  let sample = '';
  let refRole = '';

  // 第一遍：找出**该升级成新口径的那一处**。
  //
  // ⚠️ 判定方向在 2026-11-25 第 141 轮被彻底改过一次，原因值得记住：
  //
  // 之前按"最靠后的那处引用"升级，理由是"模型最后一次看到的口径最有效"。
  // 那个理由适用于**对话记忆**，不适用于**系统指令**——而 team policy 恰恰是后者：
  // `@deepseek-ai/dsh-experimental-tool-agent-team/lib/index.js` L237-240 明确写着
  // `scoped.systemPrompt.section({ name: 'team:policy', text: POLICY })`。
  //
  // 系统指令在最前面，"最靠后"的那处引用通常只是历史对话里提到过这段话
  // （比如我们排查时把原文贴进回复）。按"最靠后"升级，等于：
  // **把真正的 policy 位置折成标记、把历史残渣升级成新文案** —— 完全搞反。
  //
  // 所以现在按"最靠前"：优先 system/tools 等 messages 之外的位置，
  // 其次是最早出现引用的那条消息。
  let minRefMsg = -1;
  let outsideRef = false;
  // 用变体**正则**而不是字面量（2026-11-26）：句尾措辞各版本不一，
  // 字面量比对会把"…explicitly asks."这种截短写法当成"没出现"，于是整段漏改。
  const restrictRe = variantPattern(TEAM_POLICY_VARIANTS[0], false);
  const findRef = (node, path, msgIndex, inReasoning) => {
    if (typeof node === 'string') {
      // reasoning_content 里的引用永远不会升级，不参与本次竞争。
      if (!inReasoning && restrictRe.test(node)) {
        if (msgIndex < 0) outsideRef = true;
        else if (minRefMsg < 0 || msgIndex < minRefMsg) minRefMsg = msgIndex;
      }
      return;
    }
    if (Array.isArray(node)) {
      const isMessagesArray = path === 'body.messages';
      for (let i = 0; i < node.length; i += 1) {
        findRef(node[i], `${path}[${i}]`, isMessagesArray ? i : msgIndex, inReasoning);
      }
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const k of Object.keys(node)) {
        findRef(node[k], `${path}.${k}`, msgIndex, inReasoning || k === 'reasoning_content');
      }
    }
  };
  findRef(body, 'body', -1, false);

  // ⚠️ 2026-11-25 第 143 轮加的守卫，起因是用户发现缓存命中率长期卡在 96%。
  //
  // 真机取证（pid=16968）：refIndex=50 但 `refRole="tool"` —— 命中的是**历史工具结果**，
  // 不是 team:policy 该在的 system 位置。也就是说代理一直在折自己早先写下的引用，
  // 对"让模型读到新口径"零贡献，却每轮改动 20 处历史、持续削掉缓存。
  //
  // 所以：命中点若落在 messages 内部且不是最靠前的 system 段，直接整段跳过。
  // 宁可不动，也不要用"零收益 + 持续破缓存"去换一个看起来在工作的指标。
  if (!outsideRef && minRefMsg > 0) {
    out.hit = false;
    out.replaced = 0;
    out.folded = 0;
    out.present = true;
    out.msgs = Array.isArray(body.messages) ? body.messages.length : -1;
    out.refIndex = minRefMsg;
    out.refInSys = false;
    out.role0 = Array.isArray(body.messages) ? (body.messages[0]?.role ?? '?') : '?';
    out.refRole = Array.isArray(body.messages) ? (body.messages[minRefMsg]?.role ?? '?') : '?';
    out.sample = '';
    out.skip = 'history-only';
    out.where = '';
    return out;
  }

  const walk = (node, path, msgIndex, inReasoning) => {
    if (typeof node === 'string') {
      if (!restrictRe.test(node)) return node;
      const n = (node.match(restrictRe) || []).length;
      // 谁是"正式位置"：
      // 1) 有引用落在 messages 之外（systemPrompt 段、tools 描述等）→ 只升级那边，
      //    因为那里才是模型当指令读的地方；
      // 2) 否则升级**最早**出现引用的那条消息（系统前缀总在最前）；
      // 3) 都没有 → 兜底全升级。
      const isPrimary = outsideRef
        ? msgIndex < 0
        : (minRefMsg < 0 ? true : msgIndex === minRefMsg);
      if (isPrimary && !inReasoning) {
        out.replaced += n;
        hits.push(path);
        const swapped = node.replace(restrictRe, () => TEAM_POLICY_REPLACEMENT);
        // 取样：把**替换后真正发给模型的那段文字**留一份。
        // 用户 2026-11-25 第 142 轮要求「从最终上下文验证，而不是看方法指标」，
        // 所以这里不做任何概括，直接截原文。
        if (sample === '') {
          const at = swapped.indexOf(TEAM_POLICY_REPLACEMENT);
          const from = Math.max(0, at - 40);
          sample = swapped.slice(from, at + 220);
          refRole = msgIndex >= 0 && Array.isArray(body.messages)
            ? (body.messages[msgIndex]?.role ?? '?')
            : '(messages 之外)';
        }
        return swapped;
      }
      folded += n;
      return node.replace(restrictRe, () => TEAM_POLICY_STALE_MARKER);
    }
    if (Array.isArray(node)) {
      // `body.messages` 这一层的下标才是"消息序号"，用它判断新老。
      const isMessagesArray = path === 'body.messages';
      for (let i = 0; i < node.length; i += 1) {
        node[i] = walk(node[i], `${path}[${i}]`, isMessagesArray ? i : msgIndex, inReasoning);
      }
      return node;
    }
    if (node !== null && typeof node === 'object') {
      for (const k of Object.keys(node)) {
        node[k] = walk(node[k], `${path}.${k}`, msgIndex, inReasoning || k === 'reasoning_content');
      }
      return node;
    }
    return node;
  };
  walk(body, 'body', -1, false);

  out.folded = folded;
  // 诊断用：光看 replaced 无法区分「没扫到 / 没引用 / 位置判错」三种成因，
  // 所以把判定依据也一起吐出来。
  //   msgs      -1 = body 里没有 messages
  //   refIndex  被升级的那条消息下标（-1 = 在 messages 之外，如 systemPrompt 段）
  //   refInSys  true = 引用落在 messages 之外（这才是 policy 该在的位置）
  out.msgs = Array.isArray(body.messages) ? body.messages.length : -1;
  out.refIndex = outsideRef ? -1 : minRefMsg;
  out.refInSys = outsideRef;
  out.role0 = Array.isArray(body.messages) ? (body.messages[0]?.role ?? '?') : '?';
  // 最终上下文的直接样本：这段就是模型实际读到的东西（未做任何概括）。
  out.refRole = refRole;
  out.sample = sample;
  out.hit = out.replaced > 0 || folded > 0;
  out.where = hits.length === 0
    ? ''
    : hits.slice(0, 4).join(',') + (hits.length > 4 ? `,+${hits.length - 4}` : '');
  return out;
}

/**
 * 原文探针：在整个请求体里找出团队提示词**到底落在哪个字段**。
 *
 * 为什么需要它：`present=false` 只说明"我扫的四处都没有"，不说明"它不存在"。
 * 2026-11-25 实测 DSH 发来的 body 顶层只有
 * `model,messages,stream,stream_options,max_tokens,tools,thinking,reasoning_effort`——
 * 既没有 `system` 字段，`messages` 里也没有 `role:'system'`。
 * 这种时候继续猜字段名没有意义，得让它自己说出位置。
 *
 * 每个进程只跑一次（body 可达 5MB），且只读不改，纯诊断用。
 */
let PROBE_DONE = false;
let GUIDE_PROBED = false;
let SHAPE_PROBED = false;
/**
 * 轮记预算"已通电"只记一次（2026-11-26）。
 *
 * 没有这一行时，会话没超预算 ⇒ 永远没有 drop 日志 ⇒
 * 「功能没接上」和「还没超预算」在日志里**无法区分**。这条专门消掉这个歧义。
 */
let NOTE_BUDGET_ARMED = false;
/**
 * 「锚点消失」只吼一次。
 *
 * 为什么必须专门有一条告警（2026-11-26）：这段代码的注释早就写了
 * 「DSH 升级若改了这句，替换会静默失效」——而它**真的静默失效了**，
 * 从宿主升级那天起我们写的"主动派活"口径再没进过 system，
 * 直到用户问"为什么你不用子智能体"才被发现。预警写在注释里等于没写。
 */
let ANCHOR_WARNED = false;
export function probeTeamPolicy(body) {
  // 2026-11-26：宿主删掉了「create teammates only」那句，探针跟着改搜**现行**锚点，
  // 否则它永远报「未找到」，把「锚点失效」和「政策根本不在」混成同一个现象。
  const NEEDLE = TEAM_POLICY_HEAD;
  const hits = [];
  const MAX_HITS = 6;
  const MAX_DEPTH = 5;
  const walk = (node, path, depth) => {
    if (depth > MAX_DEPTH || hits.length >= MAX_HITS) return;
    if (typeof node === 'string') {
      const at = node.indexOf(NEEDLE);
      if (at >= 0) {
        const from = Math.max(0, at - 50);
        hits.push(`${path} (len=${node.length}, at=${at}) 片段=${JSON.stringify(node.slice(from, at + 90))}`);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && hits.length < MAX_HITS; i += 1) {
        walk(node[i], `${path}[${i}]`, depth + 1);
      }
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const k of Object.keys(node)) {
        if (hits.length >= MAX_HITS) return;
        walk(node[k], `${path}.${k}`, depth + 1);
      }
    }
  };
  walk(body, 'body', 0);
  if (hits.length > 0) {
    return `找到 ${hits.length} 处：${hits.join(' ｜ ')}`;
  }
  // 深度 5 内没找到，再看看序列化全文（可能藏在更深处或转义过的字符串里）
  let inJson = 'unknown';
  try {
    inJson = String(JSON.stringify(body).includes(NEEDLE));
  } catch {
    inJson = 'stringify失败';
  }
  let guidance = 'unknown';
  try {
    guidance = String(JSON.stringify(body).includes(TEAM_DELEGATION_MARK));
  } catch { guidance = 'stringify失败'; }
  return `深度${MAX_DEPTH}内未找到「${NEEDLE}」；JSON 全文 contains=${inJson}；我方委派口径在不在=${guidance}`;
}

/**
 * 从 messages 里读回插件写在系统提示里的**会话指纹**（`<!--dhc-sid:...-->`）。
 *
 * 为什么定义在模块级而不是 `foldBody` 里：团队提示词改写要在折叠开关判断**之前**
 * 就要知道"这是哪个会话"（开关按会话存），那时还在函数最开头。
 * 它本身是纯函数，本来也不该被关在函数里。
 */
export function sessionTagOf(list) {
  try {
    if (!Array.isArray(list)) return '';
    const re = /<!--\s*dhc-sid:([A-Za-z0-9_-]+)\s*-->/;
    for (const msg of list) {
      const c = msg?.content;
      const text = typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? c.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
          : '';
      if (text === '') continue;
      const m = re.exec(text);
      if (m !== null) return m[1];
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * 静默跳过的留痕器。
 *
 * 为什么需要：本模块大量分支是「条件不满足就跳过」，且跳过时不写日志。
 * 健康态下这是省噪音；异常态下就成了「开了没反应，查无可查」——
 * 而恰恰是这种静默跳过承包了绝大多数难查的 bug（团队提示词那两次都是）。
 *
 * 用法：每个会静默跳过的分支给一个稳定 key，`traceChange(key, 当前状态值, log)`。
 * 只在「首次」与「状态变化」时各记一行，稳态零噪音 —— 既不吵，又永远有据可查。
 */
const TRACE_SEEN = new Map();
export function traceChange(key, value, log) {
  const v = String(value);
  const prev = TRACE_SEEN.get(key);
  if (prev === v) return false;
  TRACE_SEEN.set(key, v);
  log?.('info', `[跳过留痕] ${key}: ${prev === undefined ? '(首次)' : prev} → ${v}`);
  return true;
}

/** 测试用：清空留痕状态，避免用例之间互相影响。 */
export function resetTrace() {
  TRACE_SEEN.clear();
}

/**
 * 把一条消息里的文本单元摊平成「可读可写」的引用，供轮记裁剪统一处理。
 *
 * 需要它是因为正文有两种形态：`content` 是字符串，或是 `[{type:'text',text}]` 数组。
 * 老写法只认字符串，于是带图/多 part 的回复里的轮记**永远量不到、也裁不掉**。
 *
 * @returns {Array<{ get:()=>string, set:(t:string)=>void }>}
 */
function textCells(message) {
  const cells = [];
  const c = message?.content;
  if (typeof c === 'string') {
    cells.push({ get: () => message.content, set: (t) => { message.content = t; } });
  } else if (Array.isArray(c)) {
    c.forEach((part, index) => {
      if (part?.type === 'text' && typeof part.text === 'string') {
        cells.push({
          get: () => message.content[index].text,
          set: (t) => { message.content[index].text = t; },
        });
      }
    });
  }
  return cells;
}

/**
 * 取一条消息的纯文本（字符串或 parts 数组）。与 `foldBody` 里的 `textOfMessage`
 * 同义，但那个是 `foldBody` 内的闭包，导出函数用不到，所以这里另留一份。
 */
function messagePlainText(m) {
  const c = m?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => (p?.type === 'text' && typeof p.text === 'string' ? p.text : ''))
      .filter((t) => t !== '')
      .join('\n');
  }
  return '';
}

/**
 * 代理侧 wire 形状下，这条 role:'user' 的消息是不是**真人说的话**（＝新一轮起点）。
 *
 * 2026-12-17 真机事故（turn 439，0.3.0-rc.3 / opencode-go）：
 *   宿主 openai-completions.js L1058-1067 在工具结果带图时，会合成一条 role:'user' 的
 *   图片托运消息：`[{type:'text', text:'Attached image(s) from tool result:'}, {type:'image_url',…}]`。
 *   旧判据只看文本（`!isInjectedPromptText(text)`）→ 每次 cua_run_code 截图回来都被算成
 *   「新的一轮」：轮龄全表 +1、当前轮变成旧轮 → 当前轮已发出去的思考被清空、工具入参被折，
 *   轮内每张图炸一次前缀缓存（实测 6 张图 = 6 次 rewritten，单步 miss 最高 46,500）。
 *
 * 三条规则（与插件侧 isRealUser 同口径）：
 *   ① 宿主的「Attached image(s) from tool result:」图片中转 ⇒ 不是一轮；
 *   ② 有图片 part、剥掉注入后没有任何文字 ⇒ 真用户只发了张图 ⇒ 是一轮；
 *   ③ 其余沿用 isInjectedPromptText（<system-reminder>／Time sampled…／【…】模板都算注入）。
 */
function isRealUserWire(m, text) {
  // 2026-12-20：判据真正收成一份。此前这里与 round-notes.isRealUser 手抄两份，
  // 新增「DHC 信封不算真人」只改一边就会让插件轮记与代理轮龄再次错位。
  // wire 没有 source.kind，但 role/content/纯图/图片中转/文本形状完全够 shared 判定。
  void text;
  return isRealUser(m);
}

/**
 * 轮记裁剪的「整轮封存」表：键＝轮次身份，值＝本轮**开头**定下的裁员数。
 *
 * 为什么要这张表（2026-11-26，用户口径"跟折叠一样，只在那个时间点做"）：
 * 折叠能保缓存，靠的是**幂等 + 与体积无关**（记忆里的老坑：
 * "上下文数字振荡的真因＝折叠依赖预算，不幂等"）。轮记裁剪**天生依赖体积**
 * （它是"占 prompt 的 x%"），所以它没法靠幂等，只能靠**算一次就封存**。
 *
 * 不封存会怎样（实测复现）：轮次开头裁掉 17 条 → 轮中 prompt 变大、
 * 比例掉到 33% 以下 → 公式算出"不用裁了" → 那 17 条**被放回原处**，
 * 而它们位置很靠前 ⇒ 从那里往后整段缓存作废，而且每一步都可能再翻一次。
 * 所以"轮次中间不裁"不等于"轮次中间 dropped=0"——后者恰恰是灾难。
 */
const NOTE_SEAL = new Map();
/** 只留最近这么多轮，避免长会话把进程内存撑起来。 */
const NOTE_SEAL_MAX = 64;

/**
 * 本轮的身份键：**整轮内恒定**。
 *
 * 轮次中间只会追加 assistant / tool 消息，不会追加**真用户**消息，
 * 所以「第几条真用户消息 + 那条消息的文本摘要」在这一轮的每一步都一样。
 * 判"真用户"复用 `isInjectedPromptText`（与插件侧、与轮龄共用一份判据，
 * 差一条就会两处轮次对不上）。
 *
 * ⚠️ 已知边界：如果宿主在**轮次中间**做 checkpoint 压缩，把老的真用户消息
 * 换成了摘要，序号会变 ⇒ 键变 ⇒ 这一轮封存丢失 ⇒ 重新算一次。
 * 那种情况下会退化成"可能放回几条"，但只影响那一轮，且下一次轮首会重新封存。
 * 不值得为它把机制做复杂（宿主压缩本来就发生在轮次边界）。
 *
 * @returns {string} 认不出真用户时返回空串（调用方按 fail-open 处理）
 */
function noteRoundKey(messages, hostTurn = 0) {
  let ordinal = 0;
  let lastIndex = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const t = messagePlainText(m);
    if (!isRealUserWire(m, t)) continue;
    ordinal += 1;
    lastIndex = i;
  }
  const sid = sessionTagOf(messages) || '';
  // 真机稳定锚：DSH session 的 turn/start 轮号 + 会话指纹。
  // 同一条用户消息可能被宿主追加/改写时间提醒，轮号不会跟着变。
  // 2027-01-01：宿主轮号判断必须在「有没有真用户消息」之前 —— 宿主在轮次中间压缩后，
  // 当前轮的真用户消息被 checkpoint 顶掉（一条真用户都认不出），旧顺序直接返回 '' ⇒
  // NOTE_SEAL 封存永远存不上（日志 sealed=NEW 每步、drop 162→53→…每步变）⇒ checkpoint
  // 每步改写 ⇒ diffAt=1 ⇒ 命中率掉到 4~10%。有宿主轮号就够当轮身份了。
  if (sid !== '' && Number.isInteger(hostTurn) && hostTurn > 0) {
    return `${sid}|host:${hostTurn}`;
  }
  if (lastIndex < 0 || ordinal === 0) return '';
  // 兜底（没有宿主轮号时）：剥掉注入后的原话全文哈希，而不是原文长度+前 40 字。
  // 旧键会随 `Time sampled…` 每一步变化；而且不含 sid ⇒ 两个会话同轮数、同尾句时会串封存。
  const tail = stripInjectedText(messagePlainText(messages[lastIndex]));
  const sig = askKey(tail) || `len:${tail.length}`;
  return `${sid || '-'}|${ordinal}|${sig}`;
}

/**
 * 用插件侧从 DSH `turn/start` + `user/message` 记下的稳定锚，给请求里每个活跃轮
 * 标上宿主轮号（`hostTurn`）。
 *
 * 只靠用户原话在重复提示（"继续"）下无法区分不同轮；宿主轮号是 DSH 自带的稳定
 * 序号，失败轮也一样有锚（失败不等于轮不存在），所以后续轮记按 `hostTurn` 精确挂接。
 * 对齐从最新一轮往旧走，因此同一句"继续"出现多次时也会按顺序各归各轮。
 */
function alignRoundHostTurns(roundInfo, anchorData, sidTag) {
  const anchors = Array.isArray(anchorData)
    ? anchorData
    : (Array.isArray(anchorData?.anchors) ? anchorData.anchors : []);
  const rounds = [...roundInfo.entries()]
    .filter(([, info]) => Number.isInteger(info?.turn) && info.turn > 0)
    .sort((a, b) => b[0] - a[0]); // age 大→小 = 旧→新
  if (anchors.length === 0 || rounds.length === 0) return;
  let pos = 0;
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const info = rounds[i][1];
    if (!info.anchorKey) continue;
    let found = -1;
    for (let j = pos; j < anchors.length && j < pos + 80; j += 1) {
      if (anchors[j]?.askKey === info.anchorKey) { found = j; break; }
    }
    if (found < 0) continue;
    const ht = Number(anchors[found]?.hostTurn);
    if (Number.isInteger(ht) && ht > 0) info.hostTurn = ht;
    pos = found + 1;
  }
}

/** 读本轮的封存决定；没有则 null。 */
function readNoteSeal(key) {
  if (key === '') return null;
  const v = NOTE_SEAL.get(key);
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

/**
 * 写封存决定。**先到先得**：本轮已经有了就不覆盖 ——
 * 第一个请求（轮次开头）定的那条才是"开头决定"，后面的只许读。
 */
function sealNoteDecision(key, cut) {
  if (key === '' || !Number.isInteger(cut) || cut < 0) return;
  if (NOTE_SEAL.has(key)) return;
  NOTE_SEAL.set(key, cut);
  while (NOTE_SEAL.size > NOTE_SEAL_MAX) {
    const oldest = NOTE_SEAL.keys().next();
    if (oldest.done === true) break;
    NOTE_SEAL.delete(oldest.value);
  }
}

/** 测试用：清空封存表（生产代码不调）。 */
export function resetNoteSeal() {
  NOTE_SEAL.clear();
}

/**
 * 按预算裁轮记：**只改待发请求体**，落盘与面板一个字都不动。
 *
 * 判据是"轮记占 prompt 的比例"，不是"第几轮"—— 因为用户要的是
 * 「轮记最多占当前上下文的 x%」，而轮数与上下文的关系随每轮体量剧烈变化。
 *
 * 数学：设 P0 = 全量 prompt token、N0 = 轮记 token、r = 上限比例、
 * 移走 D 的轮记后 P = P0−D、N = N0−D，要求 N ≤ r·P：
 *   N0−D ≤ r(P0−D)  ⇒  D ≥ (N0 − r·P0)/(1 − r)
 * 一次算够 D，再从**最老的**开始移 —— 不需要迭代重算，也不会因为
 * "移完又变小、变小又能多留" 而抖动（那会让缓存每轮都失效）。
 *
 * @param {Array<object>} messages 待发消息（就地改写）
 * @param {number} ratio 上限比例（0~1）
 * @returns {{dropped:number, keptTokens:number, promptTokens:number, budget:number, markAt:number}}
 */
export function trimRoundNotesByBudget(messages, ratio, opts = {}) {
  if (!Array.isArray(messages) || !(ratio > 0) || ratio >= 1) {
    return { dropped: 0, keptTokens: 0, promptTokens: 0, budget: 0, markAt: -1 };
  }

  // ① 收齐所有轮记行（顺序＝从旧到新，也就是消息顺序）
  /** @type {Array<{ cell:object, lineIndex:number, text:string, tokens:number }>} */
  const notes = [];
  let promptTokens = 0;
  for (const m of messages) {
    for (const cell of textCells(m)) {
      const text = cell.get();
      if (typeof text !== 'string' || text === '') continue;
      promptTokens += estimateTokens(text);
      const lines = text.split('\n');
      lines.forEach((line, lineIndex) => {
        if (ROUND_NOTE_LINE.test(line)) {
          notes.push({ cell, lineIndex, text: line, tokens: estimateTokens(line) });
        }
      });
    }
  }
  if (notes.length === 0) return { dropped: 0, keptTokens: 0, promptTokens, budget: 0, markAt: -1 };

  const noteTokens = notes.reduce((sum, n) => sum + n.tokens, 0);
  const budget = promptTokens * ratio;

  // 本轮身份键：整轮内恒定（轮次中间只追加 assistant/tool，不追加真用户消息）。
  const sealKey = noteRoundKey(messages, Number(opts?.hostTurn) || 0);
  const sealedCutEarly = readNoteSeal(sealKey);

  if (noteTokens <= budget) {
    // 本轮封存 0：这一轮开头就没超预算，后面只可能更宽松，整轮都不会裁。
    // ⚠️ 2027-01-01 真机：本轮开头超预算封存了 cut>0，后面 prompt 长大、预算变宽到
    // noteTokens<=budget 时，这里一刀 return dropped=0 —— 把开头已经移走的 150 条轮记
    // **放了回去**（sealed 不生效）⇒ checkpoint 消息在轮中改写 → diffAt=1 → 命中 29.2%、
    // miss 337K tokens（神临 21:47:34）。封存的语义是「开头定一次，整轮照旧裁」：
    // 只要本轮开头封了 >0，预算变宽也必须继续按那个 cut 裁，不能把已移走的放回。
    if (sealedCutEarly === null || sealedCutEarly === 0) {
      sealNoteDecision(sealKey, 0);
      return { dropped: 0, keptTokens: noteTokens, promptTokens, budget, markAt: -1, sealed: sealedCutEarly === 0 };
    }
  }

  // ② 一次算够要移走多少（见上面的推导）
  const needDrop = (noteTokens - budget) / (1 - ratio);
  let cut = 0;
  let dropTokens = 0;
  while (cut < notes.length && dropTokens < needDrop) {
    dropTokens += notes[cut].tokens;
    cut += 1;
  }

  // ⚠️ 硬护栏 ①：**最新那几条永远不许动**。
  //
  // 为什么必须有：公式在最极端的情形下会算出"全砍"。令 P 为总 prompt、N 为轮记，
  // needDrop=(N−rP)/(1−r)；因为 P ≥ N，所以 needDrop ≤ N —— 等号成立时
  // 正好把**包括最新那轮在内的全部轮记**都砍掉（实测已复现：20 轮、5% 预算、
  // 留 0 条）。症状是"我刚写的轮记下一轮就没了"，且不报错，极难发现。
  //
  // 另外它还顺带保证了缓存稳定：预算极紧时会被卡在 KEEP_NEWEST 条不再动，
  // 而不是每一步都重算、每步都再砍一条。
  const maxDrop = Math.max(0, notes.length - NOTE_KEEP_NEWEST);
  if (cut > maxDrop) cut = maxDrop;

  // ⚠️ 硬护栏 ②：**整轮封存**（2026-11-26 用户口径：
  //    "整个折叠本身不就是只在开头折叠然后整轮封存嘛，对轮记也同理"）。
  //
  // 关键点：这里**不是**"轮次中间不裁"，而是"轮次中间照旧裁"。
  // 两者天差地别 ——
  //   · "不裁（dropped=0）"＝一条都不移 ⇒ 把开头移走的轮记**放回原处**，
  //     它们位置很靠前，从那里往后整段缓存作废，而且下一步可能反过来又裁一次，
  //     于是整轮反复翻。实测：开头发 [18,19,20]，轮到中间变成 [1..20]。
  //   · "照旧裁"＝沿用开头那次决定（同一个 cut），请求体逐字节稳定。
  //
  // 为什么必须靠"记下来"而不是"再算一次"：轮记裁剪天生依赖体积（比例上限），
  // 而体积在一轮里只涨不落 ⇒ 重算必然得出更小的 cut ⇒ 必然放回。
  // 折叠之所以不需要这张表，是因为它幂等且与体积无关；裁剪没有那个福气。
  const sealedCut = readNoteSeal(sealKey);
  let sealed = false;
  if (sealedCut !== null) {
    cut = Math.min(sealedCut, maxDrop);
    sealed = true;
  } else {
    // 本轮第一次见：把这次算的结果封存下来。认不出轮次（sealKey 为空）时
    // 只是不封存，仍然照常裁 —— fail-open，绝不因为认不出就让功能停摆。
    sealNoteDecision(sealKey, cut);
  }
  dropTokens = notes.slice(0, cut).reduce((sum, n) => sum + n.tokens, 0);

  const dropped = cut;
  if (dropped === 0) {
    return { dropped: 0, keptTokens: noteTokens, promptTokens, budget, markAt: -1, sealed };
  }

  // ③ 逐条消息重建：被移走的行删掉，**最老的那条**留一行指针
  const victims = new Set(notes.slice(0, dropped));
  const affected = new Map(); // cell → Set<lineIndex>
  for (const n of victims) {
    if (!affected.has(n.cell)) affected.set(n.cell, new Set());
    affected.get(n.cell).add(n.lineIndex);
  }
  let markAt = -1;
  for (const [cell, lineIndexes] of affected) {
    const text = cell.get();
    const lines = text.split('\n');
    const keep = [];
    lines.forEach((line, index) => {
      if (!lineIndexes.has(index)) { keep.push(line); return; }
      // 只在第一处（最老的）插入指针，避免每轮都留一条
      if (markAt < 0) {
        markAt = keep.length;
        keep.push(`${NOTE_TRIMMED_MARK}（共 ${dropped} 条，仍在轮记面板与 round-notes.json；`
          + '要回查就用 `round_note_read` 工具，或按关键词在速查里找）〕');
      }
    });
    cell.set(keep.join('\n'));
  }

  return {
    dropped,
    keptTokens: noteTokens - dropTokens,
    promptTokens,
    budget,
    markAt,
    sealed,
  };
}

export function foldBody(body, routeName, options = {}) {
  // 2026-12-16 新增：opencode-go 的「思考写进 content 并以 ＜/think＞ 收尾」适配。
  // 在折叠、统计、轮龄计算之前先归一（挪进 reasoning_content），这样下面的
  // 「思考占比/只保当前轮」等所有判断都按思考算，不会把泄露思考当正文。
  let leakFixed = 0;
  try {
    if (isOcgRoute(routeName) && Array.isArray(body?.messages)) {
      for (const m of body.messages) leakFixed += normalizeOcgLeakMessage(m);
    }
  } catch {
    leakFixed = 0; // 适配失败不能影响折叠与转发
  }
  // 合并默认档位：调用方只传 store 时，minAge/minChars 不能变成 undefined
  //（那会让所有比较恒为 false，折叠悄悄失效）。
  const opts = { ...FOLD_DEFAULT, ...(options ?? {}) };

  // 团队提示词改写**不依赖折叠开关**：折叠是省 token，改提示词是改我派不派活，
  // 两件事。有人关掉 contextFold 省钱，但仍然希望团队建议生效。
  // 开关按会话存，所以要先从 messages 读回会话指纹（和折叠内部同一套推导）。
  let teamPolicy = { hit: false, replaced: 0, present: false, fn: typeof opts.teamRecommendFor, on: false };
  if (Array.isArray(body?.messages) && body.messages.length > 0
    && typeof opts.teamRecommendFor === 'function') {
    let on = false;
    try {
      on = opts.teamRecommendFor(sessionTagOf(body.messages)) === true;
    } catch {
      on = false; // 开关读不出来就当关：宁可少改提示词，也不能拖垮转发
    }
    if (on) teamPolicy = { ...rewriteTeamPolicy(body, true), fn: 'function', on: true };
    else teamPolicy = { ...teamPolicy, on: false };
  }

  if (!opts.enabled) return { changed: teamPolicy.hit || leakFixed > 0, teamPolicy, leakFixed };
  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return { changed: teamPolicy.hit || leakFixed > 0, teamPolicy, leakFixed };
  }

  // 【诊断·末条 assistant 原貌】2026-11-23
  // 一锤定音区分两种成因：
  //   ① 代理把正文折了 —— len 会是长文，folded 计数会涨
  //   ② 模型自己**模仿**写出了一行 `〔已折叠：AI 回复，原 N 字符…〕` 占位符 —— len 只有几十，fake=YES
  // ② 的话根因是上下文污染（速查 5364 行记过"模型认得出折叠占位符"），改折叠代码治不了，
  //    只能在出口拦"模型抄占位符"。
  try {
    const fakes = [];
    let lastA = null;
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      if (m?.role !== 'assistant') continue;
      const txt = typeof m.content === 'string' ? m.content : '';
      lastA = { i, type: typeof m.content, len: txt.length, head: txt.slice(0, 14) };
      if (txt.startsWith('〔已折叠') || txt.includes('〔已折叠：')) fakes.push(`${i}:${txt.length}字`);
    }
    if (lastA) options.log?.('info', `[诊断·末条assistant] idx=${lastA.i} type=${lastA.type} len=${lastA.len} head=${JSON.stringify(lastA.head)}`);
    options.log?.('info', `[诊断·仿写占位符] count=${fakes.length}${fakes.length ? ' at=' + fakes.slice(0, 5).join(' | ') : ''}`);
  } catch {}

  // ① 工具调用 id → 名字与路径。tool 消息自己只带 tool_call_id，名字要往前找。
  const calls = new Map();
  for (const m of messages) {
    if (m?.role !== 'assistant') continue;
    const lists = [m.tool_calls, m.toolCalls].filter(Array.isArray);
    for (const c of lists.flat()) {
      const holder = c?.function ?? c?.fn;
      const name = holder?.name;
      if (typeof name !== 'string' || name.length === 0 || typeof c?.id !== 'string') continue;
      let args = null;
      try {
        args = JSON.parse(holder?.arguments ?? '{}');
      } catch {
        /* 参数不是 JSON 就不带路径 */
      }
      calls.set(c.id, { name, path: pathOf(args) });
    }
  }
  // 原先这里有一句 `if (calls.size === 0) return`：没有工具调用的纯对话会话
  // 会**整条折叠链都不跑**（正文、推理、轮龄全失效）。工具结果那一段本来就靠
  // `calls.get()` 取不到时自己 continue，不需要这道全局守卫。

  // ② 轮龄：从最后一条往前数 user 消息，越往前数字越大。
  /** 取一条消息的纯文本，字符串与 part 数组都认。
   *
   *  ⚠️ part 之间用 `\n` 连、**不是空串**（2026-11-23 修）：宿主把一条回复拆成多个
   *  text part（每段一个），用 `join('')` 拼起来就变成「段落1段落2」——
   *  而轮记的 `DONE_RE` 是 `^…【轮记】结论：(.+)$` 带行首锚点，粘成一行后**匹配不到**。
   */
  const textOfMessage = (m) => {
    if (typeof m?.content === 'string') return m.content;
    if (Array.isArray(m?.content)) {
      return m.content
        .map((p) => (p?.type === 'text' && typeof p.text === 'string' ? p.text : ''))
        .filter((t) => t !== '')
        .join('\n');
    }
    return '';
  };

  const age = new Map();
  let seen = 0;
  // 折前规模：占比校准的启用门槛按它判断 ——
  // 折后正文会缩水，用折后的量当门槛会把长会话误判成短对话（实测踩过）。
  let rawTextBytes = 0;
  let rawThinkBytes = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    // ⚠️ 轮龄必须和 turn 号用**同一判据**（2026-11-23 定案）。
    // 老写法只判 `role === 'user'`，于是 `<system-reminder>`／`Time sampled…`
    // 这些注入也各自占一个轮龄；而 `info.turn` 是按"第几条真用户"数的 ——
    // 两套口径错开一格，assistant 的 age 会落到一个**没有真用户**的分组里
    //（`info.turn` 恒 0），外送时被 `turn <= 0` 过滤掉。
    // 现象就是：代理层明明抽到了轮记，`round-notes.json` 却一条都写不进去。
    // 真用户判据走 isRealUserWire：宿主合成的「工具结果图片」user 消息不是一轮（2026-12-17）。
    const isUser = isRealUserWire(messages[i], textOfMessage(messages[i]));
    if (isUser) seen += 1;
    age.set(i, isUser ? seen : seen + 1);
    // 顺带量折前规模（同一趟遍历，不额外扫）
    const mm = messages[i];
    let t = typeof mm?.content === 'string' ? mm.content : '';
    if (Array.isArray(mm?.content)) for (const p of mm.content) if (typeof p?.text === 'string') t += p.text;
    rawTextBytes += Buffer.byteLength(t, 'utf8');
    if (typeof mm?.reasoning_content === 'string') rawThinkBytes += Buffer.byteLength(mm.reasoning_content, 'utf8');
  }

  // 2026-12-29：**受保护的工具结果**（最近两轮的计划/子代理结论、上一轮的报错原文）
  // 一字不动；配套的 tool_call 入参也必须原样留着，否则"结果还在、调用被折掉"会成孤儿。
  // 判据与下面 tool 结果那一支保持一致（KEEP_FULL_TOOLS + ERROR_RE），在折入参之前先记下来。
  const protectCallIds = new Set();
  for (let i = 0; i < messages.length; i += 1) {
    const mm = messages[i];
    if (mm?.role !== 'tool' && mm?.role !== 'tool_result') continue;
    const ai = age.get(i) ?? 0;
    if (ai <= ROUND_CURRENT) continue;
    const id = String(mm.tool_call_id ?? mm.toolCallId ?? '');
    if (id === '') continue;
    const cn = calls.get(id) ?? { name: '' };
    if (KEEP_FULL_TOOLS.test(cn.name) && ai <= KEEP_FULL_ROUNDS) { protectCallIds.add(id); continue; }
    if (ai <= 2 && ERROR_RE.test(textOfMessage(mm).slice(0, 500))) protectCallIds.add(id);
  }

  /**
   * ⚠️ 方向口径（2026-11-29 踩过一次，务必记住）：
   *    `age` **从后往前**数 —— a=1 是**当前轮**，a=2 是上一轮，越大越旧。
   *    tool/assistant 比同轮 user 大 1（见上面的 `seen + 1`）。
   *    所以"保最近 N 轮"就是 `a ≤ N`，"只保当前轮"就是 `a ≤ 1`。
   */

  // ①.5 思考占比（2026-12-08 用户定：**思考最多 30%**）。
  // 结算在 ⑪（所有折叠做完之后按**最终**正文重算）——
  // 这里只声明状态，**不预先清**：预清按"折前正文"算，
  // 而正文随后会被折短、分母缩水，预先算的额度必然失准（实测折前 40%、
  // 只留当前轮仍报 35.8%）。两套逻辑并存还会互相掩盖，反向验证抓不住。

  // ②.5 按轮汇总：这一轮的用户消息多长、有没有写轮记。
  //      折正文要用它们判断"够不够长、能不能折"。
  //      `key` 记这一轮**第一条用户消息的 id**：用户手改过的轮记按消息 id 存，
  //      靠它才能把改动对回轮次（见下方 userNotes 的用法）。
  const roundInfo = new Map();
  /** 第几条用户消息（1-based）。turn 号直接用它，**不用轮龄反推** ——
   *  轮龄的 assistant 会 +1，反推容易错位（实测得到 2/3 而不是 1/2）。 */
  let userOrdinal = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const a = age.get(i) ?? 0;
    const info = roundInfo.get(a) ?? { userLen: 0, note: '', key: '', user: '', turn: 0, hostTurn: 0, anchorKey: '' };
    // 取文本要认数组（带图消息的 content 是 [text, image_url] 数组）——
    // 只认字符串会让这类消息的长度恒为 0：userLen 少算 ⇒ "缺轮记就不折"的护栏整条失效。
    const text = textOfMessage(messages[i]);
    if (messages[i]?.role === 'user') {
      // ⚠️ 宿主会把 `<system-reminder>`／`Time sampled…` 这些注入塞进 user 角色。
      // 它们不算"人说的话"：数进去 ⇒ 轮号虚高（实测聊了 5 轮却落盘成 turn:52），
      // 且这类条目内容全是噪声，面板「用户」列会显示成一段无意义的长串。
      // 判据与插件侧共用一份（isInjectedPromptText），差一条就会两处轮次对不上。
      if (isRealUserWire(messages[i], text)) {
        userOrdinal += 1;
        if (info.turn === 0) info.turn = userOrdinal;
        info.userLen += text.length;
        if (info.key === '' && typeof messages[i]?.id === 'string') info.key = messages[i].id;
        // 原话用于生成轮记键，剥掉宿主注入但不截断。
        if (info.user === '') info.user = stripInjectedText(text);
        if (info.anchorKey === '') info.anchorKey = anchorKeyOfText(text);
      }
    }
    if (messages[i]?.role === 'assistant' && info.note === '') {
      // 预筛（语义等价、零风险）：DONE_RE / USER_RE 都以字面量「【轮记】」为锚，
      // 所以不含这个子串的正文，两次复杂正则必然都不命中 —— 直接跳过。
      // 省掉的是全量重折里最贵的一环：每条 assistant 每步跑两次带
      // `[\p{N}\d.、•*\s]*` 前缀的正则，1300 条 × 每轮 16 步 ≈ 4 万次。
      if (text.includes('【轮记】')) {
        const hit = text.match(DONE_RE) ?? text.match(USER_RE);
        // ⚠️ 2026-11-26 **第五处**截断（同一轮里第三次漏）：原来是 `.slice(0, 120)`。
        // 这是"模型没调工具、只在正文里写【轮记】"时的兜底提取路径 ——
        // 120 字之后全丢，且丢得无声无息。用户口径：不设上限、不予截断。
        if (hit !== null && hit[1].trim() !== '') info.note = hit[1].trim();
      }
    }
    roundInfo.set(a, info);
  }

  // 用 DSH 自带的宿主轮号做稳定锚（插件侧通过 roundAnchorsFor 提供）。
  let anchorLatestHostTurn = 0;
  if (typeof opts.roundAnchorsFor === 'function') {
    try {
      const anchorSid = sessionTagOf(messages);
      const anchorData = opts.roundAnchorsFor(anchorSid);
      const latest = Number(anchorData?.latestHostTurn);
      if (Number.isInteger(latest) && latest > 0) anchorLatestHostTurn = latest;
      if (roundInfo.size > 0) alignRoundHostTurns(roundInfo, anchorData, anchorSid);
    } catch {
      /* 锚定失败退回 ask 内容匹配，绝不能影响转发 */
    }
  }
  let currentHostTurn = 0;
  {
    const cur = roundInfo.get(1);
    const ht = Number(cur?.hostTurn);
    if (Number.isInteger(ht) && ht > 0) currentHostTurn = ht;
    // 2027-01-01：宿主在轮次中间压缩时，当前轮的真用户消息被 checkpoint 顶掉 ⇒ roundInfo
    // 认不出当前轮 ⇒ currentHostTurn=0 ⇒ noteRoundKey 变空/不稳 ⇒ NOTE_SEAL 封存每步丢失
    // （实测 sealed=NEW 每步，drop 162→53→…每步变 → checkpoint 每步改写 → diffAt=1 → 命中 4~10%）。
    // 插件侧 turn/start 记的 latestHostTurn 就是当前宿主轮，拿来兜底。
    if (currentHostTurn === 0 && anchorLatestHostTurn > 0) currentHostTurn = anchorLatestHostTurn;
  }

  // ②.6 把「这一轮的模型原文轮记」外送存盘。
  //
  // 为什么必须在代理这一层做（2026-11-23 定案）：宿主**从不广播 assistant 消息**——
  // 实测 `session/event` 只有 `role=system/user/tool` 三种，`assistant/message`
  // 这个名字在宿主里根本不存在。所以插件侧的采集链永远采不到回复正文，
  // 而代理层手里有完整 messages，是**唯一**能看到全文的地方。
  //
  // turn 号按轮龄反推：age=1 是最新一轮，全表共 N 轮 ⇒ turn = N - age + 1，
  // 与面板显示的 `turn:N` 同一口径（都从最早一轮数起）。
  // 存盘失败一律吞掉：旁路记录绝不能影响请求转发。
  // turn 号取 `info.turn`（第几条用户消息），不用轮龄反推 —— 轮龄里 assistant 会 +1，
  // 反推会整体错位一格（实测得到 2/3 而非 1/2）。

  /**
   * 从 messages 里读回插件写在系统提示里的**会话指纹**（见 `lib/apply.js` 的
   * `hard-constraints:session-tag` 段，order 9999）。
   *
   * 为什么不靠 HTTP 头：查证过宿主不发身份头 —— asar 里那两个 `x-session-*`
   * 名字出自 ai-sdk 的类型定义文档（非 OpenRouter 默认不启用），
   * `x-dsh-model-order` 更是 GUI 拖拽用的 DOM MIME 类型，都不是真实请求头。
   *
   * 读不到就返回空串，调用方退回 `lastActive`（旧行为），永不抛。
   */
  const sidTagOf = sessionTagOf; // 实现在模块级：团队开关要在折叠判断之前就用它
  const sidTag = sidTagOf(messages);

  // 「开启新内容」分界锚（2026-12-28 用户定）：锚之前（hostTurn ≤ 锚）的轮按最老档
  // 整轮折叠（只留轮记、思考清空、工具结果清空、入参 {}）；锚之后的轮走原规则。
  // 锚来自 apply 侧按会话读的 phase-anchor.json；读不到就 0 ＝ 不启用（fail-open）。
  let phaseAnchorTurn = 0;
  try {
    if (typeof opts.phaseAnchorFor === 'function' && sidTag !== '') {
      const rawAnchor = opts.phaseAnchorFor(sidTag);
      const ht = Number(rawAnchor?.hostTurn);
      if (Number.isInteger(ht) && ht > 0) phaseAnchorTurn = ht;
    }
  } catch {
    phaseAnchorTurn = 0;
  }

  if (typeof opts.noteSink === 'function' && roundInfo.size > 0) {
    try {
      const entries = [];
      for (const info of roundInfo.values()) {
        if (info.note === '' || info.turn <= 0) continue;
        entries.push({ turn: info.turn, note: info.note, user: info.user });
      }
      // 自证（2026-11-23 加）：到底"没抽到"还是"抽到了但被 turn<=0 过滤"。
      // 只看 json 分不清这两种，这里一次说清。
      if (typeof opts.onScan === 'function') {
        let withNote = 0;
        let zeroTurn = 0;
        for (const info of roundInfo.values()) {
          if (info.note !== '') {
            withNote += 1;
            if (info.turn <= 0) zeroTurn += 1;
          }
        }
        // 采样最近一条 assistant 的 content 形状：字符串 / part 数组 / 空
        let shape = 'none';
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.role !== 'assistant') continue;
          const c = messages[i]?.content;
          shape = typeof c === 'string' ? `string:${c.length}` : Array.isArray(c) ? `parts:${c.length}` : String(c);
          break;
        }
        opts.onScan({ turns: roundInfo.size, withNote, zeroTurn, entries: entries.length, shape });
      }
      if (entries.length > 0) opts.noteSink(entries, sidTag);
    } catch {
      /* 旁路记录失败不影响折叠与转发 */
    }
  }

  // ③ 逐条折。原地改，返回 changed 让上层决定是否重算长度。
  let changed = false;
  let folded = 0;
  /** 其中属于「消息正文」（user/assistant）的段数。默认 0；这是「正文到底折没折」的唯一自证。 */
  let bodyFolded = 0;
  let saved = 0;

  /** 正文折成一行：前 99 字 +（够长时）轮记。折不动就原样返回。 */
  /**
   * 用户手改过的轮记（按用户消息 id 索引）。
   *
   * 模型原文只活在 messages 里；用户在轮记面板改过的版本存在 json 里，
   * 折叠时**必须以用户版为准** —— 否则界面显示改过的、实际折叠用原文，
   * 就是"改了等于没改"。由 apply 侧注入 getter（proxy 这一层不知道会话）。
   */
  const userNotes = typeof opts.notesFor === 'function'
    ? (() => {
      try {
        // 带上指纹：插件侧优先按它精确归属，读不到才退回 lastActive（原来那个"猜"）。
        return opts.notesFor(sidTag) ?? undefined;
      } catch {
        return undefined;
      }
    })()
    : undefined;

  /** 取这一轮最终该用的轮记：用户改过 > 模型原文。 */
  const noteOfRound = (info) => {
    // 三套键都要试，按"准→粗"排：
    //   ① `askKey(原话)` —— 内容指纹，**不受轮号漂移影响**（代理层数的轮号与宿主轮号
    //      本来就差几位，2026-11-23 实测 36 vs 32）。落盘 `ask:` 条目走这条。
    //   ② `turn:N` —— 键名里带的轮号。落盘 `turn:` 条目走这条。
    //   ③ 消息 id —— 用户手改过的轮记按消息 id 存（面板口径）。
    // ⚠️ 2026-11-26 第二次修：第一版只加了 ②③ 且 storedNoteIndex 读错了字段（读 v.turn，
    //    而真实数据轮号在键名里）⇒ 索引恒空 ⇒ 修复空转但测试全绿。改完必须拿**真实形状**验。
    const lookup = (k) => (typeof k === 'string' && k !== '' ? userNotes.get(k) : undefined);
    const normAsk = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
    const recordMatchesInfo = (rec, info) => {
      const orig = normAsk(info?.user);
      if (orig === '') return true;
      return normAsk(rec?.ask) === orig || normAsk(rec?.user) === orig;
    };
    let edited;
    if (userNotes instanceof Map) {
      const ht = Number(info?.hostTurn);
      const hostKnown = Number.isInteger(ht) && ht > 0;
      const recBelongsToOtherTurn = (rec) => {
        // 有稳定轮号且记录也带轮号时，绝不把别的轮次（尤其是当前轮）的轮记
        // 经 askKey 兜底错挂到没有轮记的失败轮上。
        if (!hostKnown) return false;
        const recHt = Number(rec?.hostTurn);
        return Number.isInteger(recHt) && recHt > 0 && recHt !== ht;
      };
      if (Number.isInteger(ht) && ht > 0) {
        // 最稳：DSH 宿主轮号（来自 turn/start + user/message 锚）。
        // 同一句"继续"反复出现时也各归各轮，不靠内容哈希撞运气。
        const byHost = lookup(`hostTurn:${ht}`);
        if (byHost !== undefined && recordMatchesInfo(byHost, info)) edited = byHost;
      }
      if (edited === undefined) {
        const userText = typeof info?.user === 'string' ? info.user : '';
        if (userText !== '') {
          const byAsk = lookup(askKey(userText));
          if (byAsk !== undefined && !recBelongsToOtherTurn(byAsk) && recordMatchesInfo(byAsk, info)) edited = byAsk;
        }
      }
      if (edited === undefined && Number.isInteger(info?.turn) && info.turn > 0) {
        // ⚠️ 2026-12-23：压缩后代理层的 turn 是请求内的局部序号，直接查 turn:1
        // 会把几十轮前的旧轮记错挂到刚压缩后的第一轮上。只有内容对得上才认 turn。
        const byTurn = lookup(`turn:${info.turn}`);
        if (byTurn !== undefined && !recBelongsToOtherTurn(byTurn) && recordMatchesInfo(byTurn, info)) edited = byTurn;
      }
      if (edited === undefined) edited = lookup(info?.key);
    }
    if (edited !== undefined) {
      const text = `${edited.done ?? ''}`.trim() || `${edited.user ?? ''}`.trim();
      if (text !== '') return text;
    }
    return info?.note ?? '';
  };

  /** 正文折成一行：前 99 字 +（够长时）轮记。折不动就原样返回。 */
  const foldBodyText = (text, label, a) => {
    const was = text.length;
    // 已经折过的别再折一次：折叠行本身也超过 99 字，二次折叠会套出
    // `〔已折叠…〔已折叠…` 的娃娃，而且"原 N 字符"的 N 会变成折行长度。
    if (text.startsWith(FOLD_MARK)) return undefined;
    if (was < BODY_FOLD.head) return undefined;
    const info = roundInfo.get(a);
    const needNote = (info?.userLen ?? 0) > BODY_FOLD.noteRequiredAbove;
    const note = noteOfRound(info);
    // ⚠️ 2026-11-24 统一口径修（"三轮之外一律折"）：老写法
    // `if (needNote && note === '') return undefined` 是**最大的一处漏网** ——
    // 只要那一轮的轮记没写进去（拦闸失效、历史轮、子代理轮……），这轮正文就
    // **永远不会折**，哪怕它在一百轮以前。而"没写轮记"恰恰是常态。
    // 现在：没轮记照样折，只是把保留头部从 99 字放宽到 NOTE_MISSING_HEAD，
    // 免得只剩 99 字让模型接不上需求。
    const headLen = needNote && note === '' ? NOTE_MISSING_HEAD : BODY_FOLD.head;
    const head = text.slice(0, headLen).replace(/\s+/g, ' ').trim();
    const line = `${FOLD_MARK}：${label}，原 ${was} 字符；前 ${head.length} 字「${head}…」；结论以正文为准〕`;
    const out = note !== '' ? `${line}\n【轮记】${note.replace(/\s+/g, ' ').trim()}` : line;
    // 折叠行本身可能比原文还长，那就不折
    if (out.length >= was) return undefined;
    return out;
  };

  /**
   * 整轮折叠：只把轮记摘出来留着，其余**清成空串**。
   *
   * 为什么不留 `〔已折叠〕` 这种标记：9 轮以前本来就不该占注意力，
   * 而标记本身每条也是 5 个字，一轮二三十条就是一百多字，
   * 全是"这里曾经有东西"的碎渣。用户口径：除了轮记什么都不剩。
   *
   * ⚠️ 2026-11-26 修（审计发现，本轮最重要的一条）：
   *   轮记从 2026-11-26 起改由 `round_note_write` **工具**写入，
   *   正文里**不再有** `【轮记】…` 行（apply.js 明确要求别写进正文）。
   *   而老实现只认 `^\s*【轮记】` 行 ⇒ 9 轮以前每一条正文都折成空串，
   *   工具写下的轮记**从来没进过上下文**，33% 预算因此 keptTokens 恒为 0。
   *   现在：那一轮若在 roundInfo/notesFor 里有轮记，就用 `【轮记】<内容>`
   *   顶上 —— 每轮只顶一次（记在 noteEmitted 里），而且这样写出来的块
   *   下次进来会被"整段就是轮记 ⇒ 原样留着"识别，**天然幂等**。
   */
  const noteEmitted = new Set();
  const foldWholeText = (text, a, role) => {
    if (typeof text !== 'string' || text.trim() === '') return undefined;
    const lines = text.split('\n');
    const kept = lines.filter((l) => ROUND_NOTE_LINE.test(l));
    const nonEmpty = lines.filter((l) => l.trim() !== '');
    // 整段就是轮记（独立成块）：原样留着，它正是要保护的东西
    if (kept.length > 0 && kept.length === nonEmpty.length) return undefined;
    const body = kept.join('\n').trim();
    // 正文里没轮记行 ⇒ 改从工具写入的轮记里取。
    //
    // ⚠️ 2026-11-26 两次实证的坑（都真实撞过，别改回去）：
    // ① `noteEmitted` 按**轮龄**记名额，而同一轮里**用户消息先被折**。若让用户消息也去抢轮记，
    //    它抢到就占了名额，助手消息再看到"这轮发过了"直接跳过 ⇒ **整轮折成空串，结论全丢**。
    // ② 用户消息一旦被换成轮记行，原正文里的「图片已省略」占位也跟着没了 ⇒
    //    "这轮有过附件"这个事实被抹掉（smoke 的带图用例就是这么红的）。
    // 所以轮记**只挂在助手消息上**；用户消息该清空就清空、该留图占位就留图占位，不许拿轮记。
    if (body === '' && role === 'assistant' && Number.isInteger(a) && !noteEmitted.has(a)) {
      const note = noteOfRound(roundInfo.get(a));
      if (note !== '') {
        // ⚠️ 这里**不再**要求「折完必须更短」。整轮折的对象是 9 轮以前的消息，
        // 原文马上要被删掉，留下的笔记就是这轮唯一的结论 —— 助手那句若是短句（如"好"），
        // 加长度限制会把轮记一并丢掉（2026-11-26 回归直接红出来）。
        // 每次整轮折叠最多产生一行，长度由写轮记那边控制（不截断），不会失控。
        noteEmitted.add(a);
        return `【轮记】${note.replace(/\s+/g, ' ').trim()}`;
      }
    }
    return body.length < text.length ? body : undefined;
  };

  /**
   * 折一条消息的正文，**兼容两种形态**：
   *   · content 是字符串（纯文本）
   *   · content 是数组（带图片时 OpenAI 格式就是这样：image_url + text 混排）
   *
   * 只处理字符串、遇到数组就整条跳过 —— 带图消息会永远折不掉，
   * 而它恰恰是最占地方的一类（一张截图 base64 就是几万字符）。
   *
   * @returns 新 content；`null` 表示这条不用改
   */
  const foldContent = (content, foldFn, dropImages) => {
    if (typeof content === 'string') {
      const next = foldFn(content);
      return typeof next === 'string' ? next : null;
    }
    if (!Array.isArray(content)) return null;
    let touched = false;
    const parts = [];
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        const next = foldFn(part.text);
        if (typeof next === 'string') {
          touched = true;
          // 折成空串的 part 直接不要了：留个空 text 只是多一层壳
          if (next !== '') parts.push({ ...part, text: next });
          continue;
        }
        parts.push(part);
        continue;
      }
      // 图片：只有"整轮折"那一档才动它。base64 一张就是几万字符，
      // 是历史上最占地方的一类；换成一行引用，至少还知道这里有过图。
      if (dropImages === true && (part?.type === 'image_url' || part?.type === 'image')) {
        const url = part?.image_url?.url ?? part?.url ?? '';
        const size = typeof url === 'string' ? url.length : 0;
        touched = true;
        parts.push({ type: 'text', text: size > 0 ? `〔图片已省略，原 ${size} 字符〕` : '〔图片已省略〕' });
        continue;
      }
      parts.push(part);
    }
    return touched ? parts : null;
  };

  // 当前轮占多少字节：**只用于诊断日志，不再参与任何折叠判定**（2026-12-12 起当前轮一条都不折）。
  // 这里一次算好，循环里不再重复遍历（messages 可能上万条）。
  //
  // ⚠️ 判据必须是 `age === 1`（当前轮），**不能写 `age < opts.minAge`**（2026-11-26 自审发现）。
  // `minAge` 是"够几轮才折"的门槛、用户可配（core.js 允许任意 ≥1 整数）：
  //   写成 `a < minAge` 时，minAge=3 会把**上一轮**也算进"当前轮" ⇒ 上一轮整轮不折；
  //   minAge=1 时 `a < 1` 恒假 ⇒ 保护整条失效、又把当前轮折回去。
  // 两种都跟"保护当前轮"的本意无关，只是配置一改就静默走偏。用 1 写死才与配置解耦。
  let currentRoundBytes = 0;
  /** 当前轮第一条消息的下标：提醒折叠等"整表扫描"的功能靠它划界。 */
  let currentRoundStart = messages.length;
  for (let i = 0; i < messages.length; i += 1) {
    if ((age.get(i) ?? 0) !== ROUND_CURRENT) continue;
    if (currentRoundStart === messages.length) currentRoundStart = i;
    const c = messages[i]?.content;
    currentRoundBytes += typeof c === 'string' ? c.length : (c === undefined ? 0 : JSON.stringify(c).length);
  }
  /** 恒为 0（当前轮已一条都不折）。保留这个字段是为了日志能自证"本轮确实没折当前轮"。 */
  let currentRoundFolded = 0;
  /** 「开启新内容」分界锚这一趟有没有真的折掉旧轮（只有第一趟为 true；用来重置轮内折叠基线）。 */
  let phaseChanged = false;

  /**
   * 「新增窗」分类体积（2026-11-26，**只测量、不改任何内容**）。
   *
   * 定义：从**最后一条 assistant 消息**起，到底部为止。这一段**从来没被发出去过**
   * （上一次请求最多到这里的前一条），所以它是唯一「改了也不破缓存」的地带 ——
   * 生产时折叠、轮内预算等一切优化都只能落在这里。
   *
   * 为什么要先量再改：一轮实测每步只涨约 3.8KB，但没人知道这 3.8KB 里
   * 工具结果、工具入参、模型正文、思考区各占多少。没有这一列，
   * 定阈值就是拍脑袋——而阈值定错的方向是**把模型要看的东西折了**。
   */
  const window = { start: 0, args: 0, results: 0, think: 0, text: 0, user: 0 };
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    // 没有 assistant 时 start 保持 0：本轮第一次请求整段都是新内容。
    if (messages[i]?.role === 'assistant') { window.start = i; break; }
  }
  for (let i = window.start; i < messages.length; i += 1) {
    const m = messages[i];
    if (m === null || typeof m !== 'object') continue;
    const c = m.content;
    const bodyChars = typeof c === 'string' ? c.length : (c === undefined ? 0 : JSON.stringify(c).length);
    if (m.role === 'tool') { window.results += bodyChars; continue; }
    if (m.role === 'user') { window.user += bodyChars; continue; }
    if (m.role !== 'assistant') continue;
    window.think += typeof m.reasoning_content === 'string' ? m.reasoning_content.length : 0;
    // 工具入参单独计：harness 的 pruner 只裁**结果**、不碰入参，
    // 而 write/edit 的入参就是整份文件正文，是唯一可能"一条顶几十条"的东西。
    if (Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        const args = call?.function?.arguments;
        if (typeof args === 'string') window.args += args.length;
      }
      continue;
    }
    window.text += bodyChars;
  }
  const windowChars = window.args + window.results + window.think + window.text + window.user;

  // 2026-12-18：低价值档 A（闸门拦下后的补写思考）要看**前一条 tool 结果的原文**。
  // 以前工具结果 <300 字不折，边折边读还能读到闸门文案；去掉字数门槛后短结果会先被
  // 折成标记/清空，再读 messages[i-1] 就认不出闸门、补写思考会被误当成普通思考保 9 轮。
  // 所以必须在任何改写发生前，就把“前一条 tool 原文命中闸门文案”的 assistant 下标记下来。
  const gateBlockedAt = new Set();
  for (let i = 1; i < messages.length; i += 1) {
    const prev = messages[i - 1];
    const cur = messages[i];
    if (cur?.role !== 'assistant' || prev?.role !== 'tool') continue;
    const prevHead = String(textOfMessage(prev)).slice(0, 300);
    if (prevHead !== '' && GATE_BLOCK_RE.test(prevHead)) gateBlockedAt.add(i);
  }

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    const a = age.get(i) ?? 0;

    // ⛔ 系统位/开发者位**永不折叠**（2026-12-04 定案的真凶）。
    //
    // 事故经过（这条务必留着，它是一次"测试全绿、实际全废"的典型）：
    //   宿主把统一提示词组装成 6803 字符，作为 `role: 'developer'` 的第 0/1 条发出来。
    //   折叠的"9 轮以前整轮折"那一档**没有角色判断**，而提示词那条在 1732 条历史里
    //   轮龄极大 ⇒ 走进 `foldWholeText`；它里面既没有轮记行、角色又不是 assistant，
    //   于是 `body` 算出空串，`return body.length < text.length ? body : undefined`
    //   直接返回 ''。**6803 字符的提示词被折成 0 字符。**
    //
    //   为什么没人发现：`host-prompt` 证明宿主确实组装了 6803（组装是对的），
    //   `[规模]` 又只报"421 字符的信封"，两个数字都真、却谁都没量到"发出去的是什么"。
    //   模型侧表现也不明显——因为轮记和用户原话还在，只是系统约束悄悄没了。
    //
    //   判据：`system` / `developer` 是**指令位**，不是历史正文，任何档位都不许动它。
    if (m?.role === 'system' || m?.role === 'developer') continue;

    // ⑨ 9 轮以前（含第 9 轮）：整轮折掉，只留轮记行。
    //    这一档不再看长度门槛 —— 留一堆"不够长"的小块，攒起来比正片还多。
    //
    // 2026-12-28：「开启新内容」的分界锚也算这一档 —— 锚之前（hostTurn ≤ 锚）的轮
    // 视为旧内容；当前轮（age=1）永远不受锚影响。对齐不上 hostTurn 的轮不算旧。
    const phaseRoundHostTurn = Number(roundInfo.get(a)?.hostTurn) || 0;
    const phaseOld = phaseAnchorTurn > 0 && a !== ROUND_CURRENT
      && phaseRoundHostTurn > 0 && phaseRoundHostTurn <= phaseAnchorTurn;
    if (a >= WHOLE_ROUND_AGE || phaseOld) {
      const phaseChangedBefore = changed;
      {
        const next = foldContent(m.content, (t) => foldWholeText(t, a, m.role), true);
        if (next !== null) {
          const beforeLen = typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length;
          saved += Math.max(0, beforeLen - (typeof next === 'string' ? next.length : JSON.stringify(next).length));
          m.content = next;
          changed = true;
          folded += 1;
        }
      }
      // 2026-12-18：三键统一清（旧写法只删 reasoning_content，`thinking` / `reasoning`
      // 两个键会残留在整轮折叠后的旧轮里）。不看长短，非空就清。
      if (m?.role === 'assistant') {
        for (const k of reasoningKeysOf(m)) {
          const v = m[k];
          if (typeof v !== 'string' || v === '') continue;
          saved += Buffer.byteLength(v, 'utf8');
          delete m[k];
          changed = true;
          folded += 1;
        }
      }
      for (const list of [m.tool_calls, m.toolCalls]) {
        if (!Array.isArray(list)) continue;
        for (const c of list) {
          const holder = c?.function ?? c?.fn;
          const args = holder?.arguments;
          if (typeof args !== 'string' || args === '' || args === '{}' || isFoldedArgs(args)) continue;
          // 入参一律折成 `{}`（最短的合法 JSON）：9 轮以前"对谁动过手"由轮记交代，
          // 但**不能**写成空串 —— 严格上游会判 `arguments is required` 直接 400。
          saved += args.length;
          holder.arguments = '{}';
          changed = true;
          folded += 1;
        }
      }
      if (phaseOld && a < WHOLE_ROUND_AGE && changed !== phaseChangedBefore) phaseChanged = true;
      continue;
    }

    // ④~⑧ 第 4 轮起：user/assistant 正文**一律**折成前 99 字（带轮记时连结论一起留）。
    //
    // 2026-11-23 定案（推翻旧判断）：
    //   老说法「折叠行会跑到会话显示层、正文翻不到」**不成立** —— 折叠只改写发给模型
    //   的请求体，客户端显示与磁盘记录都不经过它。所以三轮以前正文应当**全部折掉**，
    //   语义由轮记承接：正文是给用户看的（冗长、带解释、可复述），
    //   轮记是给模型看的大结论（精炼、去水分、能直接指导下一步）。
    //   ⇒ 折叠正文时用轮记替代，模型既省 token 又不丢结论。
    //   老判断之所以看着像真的，是因为模型仿写了折叠行；代理从未折过正文（计数恒 0）。
    //   开关：fold 配置传 `bodyFoldRoles: []` 可彻底关。
    const bodyRoles = Array.isArray(opts.bodyFoldRoles) ? opts.bodyFoldRoles : ['user', 'assistant'];
    // 用户原话保 9 轮：由 `WHOLE_ROUND_AGE = 10` 保证（a ≥ 10 才整轮折，即最近 9 轮不动）。
    // 这里不需要再单独判一次——多写一个反向条件反而容易把方向搞反。
    //
    // ⚠️ 2026-11-29 现状：BODY_PROTECT_ROUNDS(8) < WHOLE_ROUND_AGE(10)，且整轮折叠在前面
    //   已经 continue 过 a ≥ 10，所以这段只对 a=9 的消息生效（保 9 轮的用户原话不动，
    //   其余第 9 轮的 assistant 正文会落到这里）。日志里 `正文 0 段` 属正常。
    // ⚠️ 必须显式排除 `user`：bodyRoles 默认是 ['user','assistant']，不排除的话
    //    a=9 的**用户原话**会被这一档顺手折掉，`USER_KEEP_ROUNDS` 就白设了。
    //    （2026-11-29 重启后日志 `正文 22 段` 就是这个坑的现场，当时 a=9 的 user 也会中招）
    if (a > BODY_PROTECT_ROUNDS && a < WHOLE_ROUND_AGE && m?.role !== 'user' && bodyRoles.includes(m?.role)) {
      bodyFolded += 1;
      const label = m?.role === 'user' ? '用户消息' : 'AI 回复';
      if (m?.role === 'user' || m?.role === 'assistant') {
        const foldOne = (text) => foldBodyText(text, label, a);
        // ⚠️ 2026-11-24 统一口径修：老写法传 `false`，图片只在"整轮折"（9 轮）
        // 那一档才被省略。于是 4~8 轮的截图全部原样留着 —— 一张 base64 几万字符，
        // 而这正是用户最常发的东西。按用户口径"三轮之外一律折"，这里改成 true。
        const next = foldContent(m.content, foldOne, true);
        if (next !== null) {
          const beforeLen = typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length;
          saved += Math.max(0, beforeLen - (typeof next === 'string' ? next.length : JSON.stringify(next).length));
          m.content = next;
          changed = true;
          folded += 1;
        }
      }
    }

    // ① 思考区：最近 THINK_KEEP_ROUNDS 轮**完整保留**，更早的**清空**。
    //    2026-11-28 用户定：留一个"这里想过 N 字"既没人读也不提供信息，不如不留。
    //    依据：实测思考占(思考+正文)的 90%，是正文的 9 倍（详解 05/46）。
    //
    //    2026-11-29 用户追加两档（只保当前轮 + 上一轮，a ≤ 2）：
    //      A) **被闸门拦下后的补写思考** —— 它的唯一产出是"我该去写轮记了"，
    //         下一次调用就兑现了，之后没有任何信息价值。
    //      B) **心跳/等待思考** —— "还没好，再等等"这类，等到了就作废。
    //    识别方式：**看前一条 tool 结果**，而不是猜思考内容 ——
    //      闸门文案是我们自己写的，特征稳定；纯靠思考内容匹配太脆。
    //      B 只能靠内容 + 长度双判（等待类思考通常很短）。
    // 【2026-12-08 修】年龄清空同样走 reasoningKeysOf 三键口径 ——
    // 这里原来只写死 reasoning_content，与量尺不一致，会出现"数得到、清不掉"。
    const ageThinkKeys = m?.role === 'assistant' ? reasoningKeysOf(m) : [];
    if (ageThinkKeys.length > 0) {
      const t = String(m[ageThinkKeys[0]] ?? '');
      // 用预先记下的闸门命中表，别读已被折掉的 messages[i-1]（见 gateBlockedAt 注释）。
      const afterGate = gateBlockedAt.has(i);
      const looksWait = t.length < WAIT_THINK_MAX && WAIT_THINK_RE.test(t.slice(0, 200));
      const lowValue = afterGate || looksWait;
      const keep = lowValue ? 2 : THINK_KEEP_ROUNDS;
      // 2026-12-18：不再有 THINK_MIN 字数门槛（旧门槛会留下到龄的短思考残渣）。
      if (a > keep && !t.startsWith(THINK_MARK)) {
        for (const k of ageThinkKeys) saved += Buffer.byteLength(m[k], 'utf8');
        for (const k of ageThinkKeys) m[k] = '';
        changed = true;
        folded += 1;
      }
    }

    // ② 工具入参：老轮次的调用参数折掉。id 与名字都留着，
    //    所以"调用了什么工具"仍看得见，只是看不见具体参数了。
    if (m?.role === 'assistant' && (Array.isArray(m.tool_calls) || Array.isArray(m.toolCalls)) && a >= opts.minAge && a > ROUND_CURRENT) {
      // 2026-12-18：无字数门槛。过了当前轮，入参（除空串/空对象/已是占位）一律折成
      // 合法 JSON 占位；旧的 ARG_MIN/ARG_MIN_BODY 两档会让短入参永远留在旧轮里。
      for (const list of [m.tool_calls, m.toolCalls]) {
        if (!Array.isArray(list)) continue;
        for (const c of list) {
          const holder = c?.function ?? c?.fn;
          const args = holder?.arguments;
          if (typeof args !== 'string' || args === '' || args === '{}' || isFoldedArgs(args)) continue;
          // 受保护结果的调用（KEEP_FULL_TOOLS 两轮内、上一轮报错）入参原样留着，不折。
          if (typeof c?.id === 'string' && protectCallIds.has(c.id)) continue;
          const nextArgs = foldedArgsOf(args.length);
          holder.arguments = nextArgs;
          changed = true;
          folded += 1;
          saved += args.length - nextArgs.length;
        }
      }
    }

    // 角色名与调用 id 都有两种写法（wire 格式不统一）：
    // 只认其中一种，工具结果折叠在别的网关下就整段失效。
    const isToolMsg = m?.role === 'tool' || m?.role === 'tool_result';
    if (!isToolMsg) continue;
    // 历史：2026-11-23 曾用"按距末尾步数折当前轮"来压住长轮（旧注释声称单轮能到 1.6MB）。
    // 2026-11-26 实测推翻了那个前提，并且发现它正是缓存掉档的来源 —— 见下面这段说明。
    // 当前轮：默认**整轮不折**（OC 的 curStart 口径，2026-11-26 实测依据）。
    //
    // 为什么推翻 2026-11-23 那版"按距末尾步数折当前轮"：
    //   前缀缓存按**最长可匹配前缀**算 —— 只要已发过的中间某处被改写，其后全部作废。
    //   "折当前轮里离末尾较远的那条"正好落在中间，于是每折一条就砍掉后面一大段。
    //   真机采样证据（本次测试，13 步）：
    //     正常步      99.2~99.8%（未命中 ~550~2,000 tokens，约等于新增内容）
    //     当前轮被折步 79.75% / 79.91%（未命中 ~22,500 tokens）
    //   两处掉档恰好相隔 5 步＝10 条消息＝一个块，与"跨格时多折 10 条"吻合。
    //
    // 代价：轮内不压缩，上下文按步线性增长。实测每步约 2.7KB，100 步约 270KB，
    //   远低于窗口，可接受（"单轮 1.6MB"那条旧注释已被实测推翻，见 KEEP_RECENT_MSGS）。
    // ⚠️ 2026-12-12 用户定案：**当前轮一条都不折，绝对保证每轮只在开头那一次请求破坏缓存。**
    // 前缀缓存按「最长可匹配前缀」算 —— 轮内改写任何一条中段，其后的前缀全部作废。
    // 实测（13 步采样）：折当前轮的那一步命中 79.75%，正常步 99.2~99.8%，未命中差 22,500 tokens。
    // 因此下面两条"破例时折得聪明些"的机制**整条删除**，破例本身都不存在了：
    //   · CURRENT_ROUND_FOLD_CAP（病态长轮 400KB 兜底）
    //   · SEARCH_KEEP_LAST（破例折时检索结果留到最后 10 条）
    // 代价：轮内不做任何压缩，上下文按步线性增长（实测每步约 2.7KB，100 步约 270KB，远低于窗口）。
    // 当前轮判定按 `age === 1`，**不跟 `minAge` 配置挂钩**（理由见 ROUND_CURRENT）。
    // `minAge` 仍然只用来决定"够几轮才折"（下面的 oldTier）。
    const isCurrentRound = a === ROUND_CURRENT;
    if (isCurrentRound) continue;
    // 没有匹配 assistant call 的孤儿 tool 结果（宿主删了调用/截断了历史）也按
    // 轮龄折；旧版 `if (!call) continue;` 会把它原样留到第 10 轮整轮折叠。
    const call = calls.get(m.tool_call_id ?? m.toolCallId) ?? { name: '', path: '' };
    // 2026-12-18 用户定：工具结果不按工具种类/字数设门槛。旧的“可重取白名单”
    // （REFETCHABLE）与 UNREFETCHABLE_RECENT_MIN(3000) / TOOL_RESULT_MIN_BODY(300)
    // 全部退场——过了当前轮，所有工具结果一律按轮龄折：最近 2 轮留固定标记，
    // 第 3 轮起折成空。不再有“不到 N 字就原样留着”的残渣。
    // 计划/子代理类：最近 KEEP_FULL_ROUNDS 轮**一字不动**（结果是结论，重跑不出来）
    if (KEEP_FULL_TOOLS.test(call.name) && a <= KEEP_FULL_ROUNDS) continue;
    // 工具结果数组里的图片大块（多模态 provider 直接把 image_url 放 tool content 时）
    // 不占文本字符，旧版只折 text part 会把几万字符 base64 原样留到第 10 轮。
    // 过了当前轮就把图片去掉：还有文字则交给下方文本折叠，只有图片则变占位/空。
    if (Array.isArray(m.content)) {
      const isImg = (p) => p?.type === 'image_url' || p?.type === 'image';
      if (m.content.some(isImg)) {
        const beforeLen = JSON.stringify(m.content).length;
        const kept = m.content.filter((p) => !isImg(p));
        const hasText = kept.some((p) => p?.type === 'text' && typeof p.text === 'string' && p.text.trim() !== '');
        if (hasText) {
          m.content = kept;
        } else {
          m.content = a <= TOOL_KEEP_ROUNDS ? `${FOLD_MARK}〕` : '';
        }
        saved += Math.max(0, beforeLen - (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length));
        changed = true;
        folded += 1;
      }
    }
    const text = textOfMessage(m);

    // ⚠️ 2026-11-29 用户定：按"价值"分两档，不看能不能重取。
    //   ① **报错/失败输出**：往往一轮之内就想清楚、改完了，留着没有价值。
    //      所以只保"当前轮 + 上一轮"（a ≤ 1 原样留着，方便下一轮复盘）；
    //      a ≥ 2 直接消失（连标记都不留，跟整轮折叠同规格）。
    //   ② **探查噪声**（"未找到"/"无匹配"/空结果）：价值为零且一次几十条，
    //      只保当前轮，a ≥ 1 就消失。
    //   判据只看开头 500 字：报错的特征词几乎都出现在前几行，全文扫描太贵。
    //   顺序：先判噪声再判报错——"未找到"本身也可能撞上报错正则，两者结论一致（更早折），
    //   但先判噪声能保证它走 a ≥ 1 这条更狠的线。
    const head = text.slice(0, 500);
    // ⚠️ `a` 的语义：**从后往前**数，a=1 是当前轮，a=2 是上一轮（tool 比同轮 user 大 1）。
    //    ⠀所以"只保当前轮 + 上一轮"= 保留 a ≤ 2，a > 2 消失。
    //    （2026-11-29 我把方向写反过一次，全库覆盖测试当场变红，见 test/fold-error-noise-tiers.mjs）
    const isNoise = PROBE_NOISE_RE.test(head) && text.length < PROBE_NOISE_MAX;
    if (isNoise && a > 1) {
      saved += text.length;
      m.content = '';
      changed = true;
      folded += 1;
      continue;
    }
    if (ERROR_RE.test(head)) {
      if (a > 2) {
        saved += text.length;
        m.content = '';
        changed = true;
        folded += 1;
      }
      // a ≤ 2：当前轮与上一轮的报错原样保留，直接跳过折叠
      continue;
    }
    // 2026-12-18：不再有 resultMin / oldTier 这类字数门槛；只要不是当前轮、
    // 不是 KEEP_FULL_TOOLS 的保护期、不是空内容/已折占位，就一律折或清。
    if (text.trim() === '') continue;
    if (text.startsWith(FOLD_MARK)) continue;

    const store = opts.store === false ? undefined : (opts.store ?? FOLD_STORE);
    const stored = typeof store === 'function' ? store(text) : '';
    // 轮龄一并交给 foldLine：超过保护期就连标记都不留（见 foldLine 注释）。
    const foldedLine = foldLine(call, text, stored, { ...opts, ageRounds: a });
    // 数组形态时把所有文本 part 合并为一份摘要；逐个替换会重复写入同一摘要。
    // 非文本 part 原顺序保留，避免丢弃结构化/多模态数据。
    if (Array.isArray(m.content)) {
      let insertedSummary = false;
      m.content = m.content.flatMap((part) => {
        if (part?.type !== 'text' || typeof part.text !== 'string') return [part];
        if (insertedSummary) return [];
        insertedSummary = true;
        return [{ ...part, text: foldedLine }];
      });
    } else {
      m.content = foldedLine;
    }
    changed = true;
    folded += 1;
    // 2026-12-12 起当前轮一条都不折（`if (isCurrentRound) continue;` 已在循环入口返回），
    // 这里的计数恒不触发；留着是为了将来若有人重新打开当前轮折叠，日志能立刻指认它。
    if (isCurrentRound) currentRoundFolded += 1;
    // saved 按**折后正文**算，不能拿 `m.content.length`：
    // 数组形态下那是 part 个数（2、3），不是字符数，统计会虚高。
    saved += text.length - foldedLine.length;
  }

  // 「开启新内容」分界占位（2026-12-28）：在锚之后的第一轮用户消息尾部留一行，
  // 告诉模型它前面还有被整轮折掉的旧账可回查 —— 不然折成空后它不知道该去 round_note_read。
  if (phaseAnchorTurn > 0) {
    try {
      let boundaryAge = 0;
      let phaseOldRounds = 0;
      for (const [ageKey, info] of roundInfo) {
        const ht = Number(info?.hostTurn);
        if (!Number.isInteger(ht) || ht <= 0) continue;
        if (ht <= phaseAnchorTurn) phaseOldRounds += 1;
        else if (boundaryAge === 0 || ageKey > boundaryAge) boundaryAge = ageKey;
      }
      if (boundaryAge > 0 && phaseOldRounds > 0) {
        const phaseMarker = `〔DHC·新内容分界：此前 ${phaseOldRounds} 轮已按「开启新内容」整轮折叠、只留轮记；要回查细节用 round_note_read 或记忆检索。〕`;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if ((age.get(i) ?? 0) !== boundaryAge) continue;
          const mm = messages[i];
          if (mm?.role !== 'user') continue;
          if (!isRealUserWire(mm, textOfMessage(mm))) continue;
          if (typeof mm.content === 'string') {
            if (!mm.content.includes('DHC·新内容分界')) {
              mm.content = `${mm.content}\n\n${phaseMarker}`;
              changed = true;
            }
          } else if (Array.isArray(mm.content)) {
            const has = mm.content.some((p) => typeof p?.text === 'string' && p.text.includes('DHC·新内容分界'));
            if (!has) {
              let lastText = null;
              for (const p of mm.content) {
                if (p?.type === 'text' && typeof p.text === 'string') lastText = p;
              }
              if (lastText !== null) lastText.text = `${lastText.text}\n\n${phaseMarker}`;
              else mm.content.push({ type: 'text', text: phaseMarker });
              changed = true;
            }
          }
          break;
        }
      }
    } catch {
      /* 占位失败不影响折叠与转发 */
    }
  }

  // 【重复提醒折叠】2026-11-24
  //
  // 顺序有讲究：**先折旧的，再注新的**。反过来会把刚注进去的那份当"旧的"折掉。
  let reminders = 0;
  if (opts.reminderFold !== false) {
    try {
      const rr = foldStaleReminders(messages, { keep: opts.reminderKeep, foldBefore: currentRoundStart });
      reminders = rr.folded;
      if (reminders > 0) changed = true;
    } catch {
      // 提醒折叠失败不能拖垮注入与转发
    }
  }

  // 【每请求注入】2026-11-24
  //
  // 折叠只解决"旧内容占地方"，管不住"这一轮要不要被提醒"。注入补的就是这一层。
  // 位置由调用方给（`opts.injectionFor(sid)` 返回 [{kind,text,position}]），
  // 本函数只负责塞进去 —— **不预设末端**，也不为"不累积/不破缓存"让路。
  let injected = 0;
  let injectedChars = 0;
  // 接线自检（2026-11-24）：`none` 说明调用方没把 injectionFor 传进来 ——
  // 这类"功能没接上"在日志里必须看得出来，否则就是"看起来没注入、实际没通电"。
  const injSrc = typeof opts.injectionFor === 'function' ? 'fn' : 'none';
  try {
    const list = injSrc === 'fn' ? opts.injectionFor(sidTag) : null;
    if (Array.isArray(list) && list.length > 0) {
      const r = applyInjections(messages, list);
      injected = r.applied;
      injectedChars = r.chars;
      if (injected > 0) changed = true;
    }
  } catch {
    // 注入失败不能影响折叠与转发
  }

  // 【历史轮记回填】2026-12-23
  //
  // 旧实现只在 a>=10 的「整轮折叠」里把轮记填回 assistant 正文；DSH 压缩后
  // 整个请求只剩 5 轮，永远到不了 10 轮 ⇒ 落盘的几百条轮记一条都进不来。
  // 第一版独立块放在请求尾部：虽然数字对了，但每步都把 225KB 尾巴挪到新尾部，
  // 每步都要重付这一大块（实测 cache hit 83.8%、miss 73K tokens）。
  // 现在改为稳定落点：
  //   ① 仍在上下文里的已完成轮（a>=2）→ 把轮记挂回该轮最后一条 assistant 消息
  //      （同一轮内内容稳定，下轮新增轮记只改末尾那一条）；a>=10 已由整轮折叠填过的不重复。
  //   ② 压缩后只剩 5 轮、更老的轮记无处可挂 → 挂到最近一条 compact-checkpoint
  //      摘要消息末尾（只在压缩时变化；普通轮次的旧轮记集合不变）。
  // 这样轮记既能进上下文，也不会每步重写尾部大块。最后由 ⑩ 的 33% 预算统一裁剪。
  let notesBlockInjected = 0;
  let notesBlockChars = 0;
  if (typeof opts.roundNotesBlockFor === 'function') {
    try {
      const rawList = opts.roundNotesBlockFor(sidTag);
      if (Array.isArray(rawList) && rawList.length > 0) {
        let currentAsk = '';
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (!isRealUserWire(messages[i], textOfMessage(messages[i]))) continue;
          currentAsk = askKey(stripInjectedText(textOfMessage(messages[i])));
          if (currentAsk !== '') break;
        }
        const normNote = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
        const noteTextOf = (n) => normNote(n?.done || n?.user || '');
        const isCurrentNote = (n) => {
          const nHost = Number(n?.hostTurn);
          if (currentHostTurn > 0) {
            // 有稳定宿主轮号时只认轮号：当前轮还没写轮记时不会误伤历史里
            // 同一句"继续"的轮记（旧版按 askKey 会把它们整批排除）。
            return Number.isInteger(nHost) && nHost === currentHostTurn;
          }
          if (currentAsk === '') return false;
          const nAsk = n?.ask ? askKey(n.ask) : '';
          const k = typeof n?.key === 'string' ? n.key : '';
          return nAsk === currentAsk || k === currentAsk || k.startsWith(`${currentAsk}+`);
        };
        const coveredHostTurns = new Set();
        const coveredNoteTexts = new Set();
        const noteIdentity = (n, text) => {
          const ht = Number(n?.hostTurn);
          if (Number.isInteger(ht) && ht > 0) return `h:${ht}`;
          const turn = Number(n?.turn);
          if (Number.isInteger(turn) && turn > 0) return `t:${turn}`;
          const key = typeof n?.key === 'string' && n.key !== '' ? n.key : '';
          return `k:${key}|${text}`;
        };
        const hasNoteLine = (msg, text) => {
          for (const cell of textCells(msg)) {
            for (const line of cell.get().split('\n')) {
              if (ROUND_NOTE_LINE.test(line)
                && normNote(line.replace(ROUND_NOTE_LINE, '')) === text) return true;
            }
          }
          return false;
        };
        const appendNoteLine = (msg, text) => {
          const line = `【轮记】${text}`;
          if (typeof msg.content === 'string') {
            msg.content = msg.content.trim() === '' ? line : `${msg.content}\n${line}`;
          } else if (Array.isArray(msg.content)) {
            msg.content.push({ type: 'text', text: line });
          } else {
            msg.content = [{ type: 'text', text: line }];
          }
        };

        // ① 还在上下文里的已完成轮：轮记挂回该轮最后一条 assistant 消息。
        for (const [a, info] of roundInfo.entries()) {
          if (!Number.isInteger(a) || a < 2) continue;
          const note = normNote(noteOfRound(info));
          let target = null;
          for (let i = 0; i < messages.length; i += 1) {
            if (messages[i]?.role === 'assistant' && (age.get(i) ?? 0) === a) target = messages[i];
          }
          if (target === null) {
            // 这轮只有用户消息、没有 assistant（被中断/失败在第一步）且没有 checkpoint：
            // 挂到该轮最后一条消息上，否则轮记永远进不了上下文。
            for (let i = 0; i < messages.length; i += 1) {
              if (messages[i]?.role === 'user' && (age.get(i) ?? 0) === a) target = messages[i];
            }
          }
          if (target === null) continue;
          const ht = Number(info.hostTurn);
          if (note !== '') {
            // 只在「这条 assistant 自己」已有同一句轮记时才跳过；
            // 不同轮次写出一模一样的轮记仍是不同轮的事实，各留各的（2026-12-23）。
            if (!hasNoteLine(target, note)) {
              appendNoteLine(target, note);
              notesBlockInjected += 1;
              notesBlockChars += Buffer.byteLength(`【轮记】${note}`, 'utf8');
              changed = true;
            }
            coveredNoteTexts.add(note);
            if (Number.isInteger(ht) && ht > 0) coveredHostTurns.add(ht);
          }
        }

        // ② 压缩后已不在上下文里的更早轮记：挂到最近一条 checkpoint 摘要末尾。
        // 用「最后一条」checkpoint（离活跃上下文最近）；块内容在两次压缩之间稳定。
        let cpIndex = -1;
        for (let i = 0; i < messages.length; i += 1) {
          const m = messages[i];
          if (m?.role !== 'user') continue;
          const t = messagePlainText(m).trimStart();
          if (m?.source?.kind === 'compact-checkpoint'
            || /^This is an automatically generated checkpoint condensing\b/i.test(t)) cpIndex = i;
        }
        if (cpIndex >= 0) {
          const cpMsg = messages[cpIndex];
          const cpText = messagePlainText(cpMsg);
          const marker = '【历史轮记 · 压缩前轮次（系统注入 · 不是用户发言）】';
          if (!cpText.includes(marker)) {
            const picked = [];
            const pickedIds = new Set();
            const cpExisting = new Set();
            for (const line of cpText.split('\n')) {
              if (ROUND_NOTE_LINE.test(line)) cpExisting.add(normNote(line.replace(ROUND_NOTE_LINE, '')));
            }
            for (const n of rawList) {
              if (picked.length >= 300) break;
              if (isCurrentNote(n)) continue;
              const text = noteTextOf(n);
              if (text === '') continue;
              const ht = Number(n?.hostTurn);
              if (Number.isInteger(ht) && ht > 0 && coveredHostTurns.has(ht)) continue;
              if (!(Number.isInteger(ht) && ht > 0) && coveredNoteTexts.has(text)) continue;
              const ident = noteIdentity(n, text);
              if (pickedIds.has(ident)) continue;
              // 旧数据没有 hostTurn 时才退回原文本判断；有 hostTurn 的不同轮次
              // 即使正文相同也要各自保留（2026-12-23 模拟器实测：8 条同文只剩 1 条）。
              if (!(Number.isInteger(ht) && ht > 0) && cpExisting.has(text)) continue;
              pickedIds.add(ident);
              picked.push(text);
            }
            if (picked.length > 0) {
              picked.reverse(); // 旧→新，trim 时才从最老的开始移
              const block = marker + '\n' + picked.map((text) => `【轮记】${text}`).join('\n');
              appendText(cpMsg, block);
              notesBlockInjected += picked.length;
              notesBlockChars += Buffer.byteLength(block, 'utf8');
              changed = true;
            }
          }
        }
      }
    } catch {
      // 历史轮记块失败不能影响折叠与转发
    }
  }

  // ⑩ 轮记预算（2026-11-26 用户定口径：**最多占 prompt 的 33%**）
  //
  // 背景：轮记是唯一"永久不折"的内容（9 轮以后整轮清空但轮记行留着，见 ⑨），
  // 于是它随会话单调增长。2026-11-26 实测某会话 136 轮轮记 = 27,185 tokens，
  // 占上游真实 prompt 19.2% —— 而且那是平均 329 字/轮的量。
  //
  // 用户口径原话：「定为最多但上游真实 33%」「更早之前的轮记，只是从上下文里面
  // 去掉了，在 UI 里、在记录的地方都要存在，方便模型回去查」。
  //
  // 所以这里**只做上下文侧**的移除：
  //   · 落盘 (`round-notes.json`) 与面板**一个字都不动** —— 本函数只改写待发请求体；
  //   · 被移走的轮记换成一行指针，告诉模型去哪儿回查（`round_note_read`）。
  const noteBudget = typeof opts.noteBudgetRatio === 'number'
    ? opts.noteBudgetRatio
    : NOTE_BUDGET_RATIO;
  let noteTrim = { dropped: 0, keptTokens: 0, promptTokens: 0, budget: 0 };
  if (noteBudget > 0) {
    try {
      noteTrim = trimRoundNotesByBudget(messages, noteBudget, { hostTurn: currentHostTurn });
      if (noteTrim.dropped > 0) changed = true;
    } catch {
      // 裁轮记失败不能影响折叠与转发（大不了这一轮留着）
    }
  }

  // ⑪ 思考占比二次校准（2026-12-08 用户定：**思考最多 30%**）。
  //
  // 为什么①.5 那次不够：cap 是按**折前**正文算的，而正文随后被折短了
  // —— 分母缩水会让占比被动回升。实测样本折前 40%、只留当前轮仍报 35.8%。
  // 所以这里按**最终**正文再算一次，从最老的思考往外清，直到达标。
  // 当前轮（a ≤ 1）始终不动：那是模型下一步推理要用的，砍它等于砍质量。
  // 若当前轮单独就超 30%，就此打住并把 overCap 标出来（如实反映，不假装达标）。
  // 【2026-12-08 用户定】不再按占比折思考/工具参数。
  // 理由：占比上限管不住"一轮写多长"，而且折参数会同步缩小分母，
  // 越折占比越难看；改成"只保当前轮、更早轮次直接清空"，规则简单且可解释。
  // 空值只为让 LAST_FOLD 字段保持稳定（下游面板读它们）。
  const argsCapNote = '';

  // 【2026-12-09 用户纠正】那次「不再按占比折」取消的是**工具参数**，思考仍按占比。
  //   证据：本轮真机 thinkShare=83.2%（reasoning 774,594B / 正文 156,793B），
  //   只保当前轮管不住「一轮写多长」——当前轮几十步、每步几 KB。
  //   口径与量尺一致：统计走 reasoningKeysOf 三个键，量到哪几个就清哪几个。
  //
  // 【2026-12-18 轮首闸】普通思考恢复保 9 轮后，历史思考重新成为候选池。
  //   `think` 也把当前轮自己越写越长的思考算进去：若每步都按占比重算并去清历史，
  //   同一轮里可能跨过 30% 多次、每次改一段历史 → 轮内改写中段，前缀缓存全废。
  //   所以占比校准只在**轮首第一笔请求**（当前轮还没有任何 assistant 回答）执行；
  //   轮内即便占比抬过 30% 也只如实写进 thinkCapNote，不动任何消息，下一个轮首再校准。
  let thinkCapNote = '';
  {
    let think = 0;
    let text = 0;
    for (const m of messages) {
      if (m === null || typeof m !== 'object') continue;
      if (m.role === 'assistant') {
        for (const k of reasoningKeysOf(m)) {
          const v = m[k];
          if (typeof v === 'string' && v !== '') think += Buffer.byteLength(v, 'utf8');
        }
      }
      const c = m.content;
      if (typeof c === 'string') text += Buffer.byteLength(c, 'utf8');
      else if (Array.isArray(c)) {
        for (const part of c) {
          if (typeof part?.text === 'string') text += Buffer.byteLength(part.text, 'utf8');
        }
      }
    }
    const body = think + text;
    const cap = text * (THINK_SHARE_CAP / (1 - THINK_SHARE_CAP));
    const atRoundStart = !messages.some((m, i) => m?.role === 'assistant' && (age.get(i) ?? 0) <= ROUND_CURRENT);
    const sidNow = sessionTagOf(messages);
    if (!atRoundStart && sidNow !== '') {
      // 轮内：只重放轮首那次决定（不重算阈值）。这样轮首清掉的历史思考不会在下一笔复活，
      // 当前轮继续长思考也不会触发新的中段改写。
      // 【2026-12-18 二版修正】第一版按 {index,key} + 末尾锚点校验；实机 pid26484 第二笔
      // 宿主重发出的历史形状略变（首笔 folded576→次笔384、thinkShare 69.6%），校验整份作废，
      // 清掉的思考又复活。改为**按原思考文本的指纹重放**：不看下标、不看锚点，只认真值。
      // 同一段文本出现多次时按轮首清掉的次数计数，只清对应份数；当前轮思考一律不碰。
      const st = THINK_ROUND_FREEZE.get(sidNow);
      if (st && Array.isArray(st.cleared) && st.cleared.length > 0) {
        const want = new Map();
        for (const sig of st.cleared) want.set(sig, (want.get(sig) || 0) + 1);
        for (let i = 0; i < messages.length; i += 1) {
          const m = messages[i];
          if (m?.role !== 'assistant' || (age.get(i) ?? 0) <= ROUND_CURRENT) continue;
          for (const k of reasoningKeysOf(m)) {
            const v = m[k];
            if (typeof v !== 'string' || v === '' || v.startsWith(THINK_MARK)) continue;
            const sig = thinTextSig(v);
            const left = want.get(sig) || 0;
            if (left <= 0) continue;
            const n = Buffer.byteLength(v, 'utf8');
            think -= n;
            m[k] = '';
            changed = true;
            folded += 1;
            saved += n;
            want.set(sig, left - 1);
          }
        }
      }
    }
    if (body >= THINK_CAP_MIN_BODY && cap > 0 && think > cap) {
      if (atRoundStart) {
        // 从**最新**往回数，最近 THINK_KEEP_STEPS 条思考不动；再往前按需清。
        // 只在轮首决策：按**最终**正文算占比，把历史普通思考清到 ≤30%（或候选耗尽）。
        const cand = [];
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (m?.role !== 'assistant') continue;
          if ((age.get(i) ?? 0) <= ROUND_CURRENT) continue;
          for (const k of reasoningKeysOf(m)) {
            const v = m[k];
            if (typeof v === 'string' && v !== '' && !v.startsWith(THINK_MARK)) {
              cand.push({ i, m, k, n: Buffer.byteLength(v, 'utf8') });
            }
          }
        }
        const cleared = [];
        let seen = 0;
        for (const x of cand) {
          seen += 1;
          if (seen <= THINK_KEEP_STEPS) continue;
          if (think <= cap) break;
          // 记的是"轮首清掉的那几条思考的原文指纹"，轮内按指纹重放（不按数组下标，宿主重发时形状可能变）。
          cleared.push(thinTextSig(x.m[x.k]));
          think -= x.n;
          x.m[x.k] = '';
          changed = true;
          folded += 1;
          saved += x.n;
        }
        if (sidNow !== '') {
          if (THINK_ROUND_FREEZE.size >= 200 && !THINK_ROUND_FREEZE.has(sidNow)) {
            const oldest = THINK_ROUND_FREEZE.keys().next().value;
            THINK_ROUND_FREEZE.delete(oldest);
          }
          THINK_ROUND_FREEZE.set(sidNow, { cleared });
        }
        const pct = Math.round((think / Math.max(1, think + text)) * 1000) / 10;
        thinkCapNote = think > cap
          ? `思考占比 ${pct}% 仍超 ${Math.round(THINK_SHARE_CAP * 100)}%（当前轮思考不折以保前缀缓存；历史轮已清到最近 ${THINK_KEEP_STEPS} 条，仍超就如实返回）`
          : `思考按占比折到 ${pct}%（上限 ${Math.round(THINK_SHARE_CAP * 100)}%）`;
      } else {
        // 轮内当前轮思考涨过 30%：只报数，不动消息；本轮的轮首掩码已在上面重放。
        const pct = Math.round((think / Math.max(1, think + text)) * 1000) / 10;
        thinkCapNote = `思考占比 ${pct}% 超 ${Math.round(THINK_SHARE_CAP * 100)}%（轮内不改历史思考以保前缀缓存；下一个轮首再校准）`;
      }
    } else if (atRoundStart && sidNow !== '') {
      // 轮首但没超标（或太短不启用）：也要覆盖上一轮的掩码，记一份空决定。
      if (THINK_ROUND_FREEZE.size >= 200 && !THINK_ROUND_FREEZE.has(sidNow)) {
        const oldest = THINK_ROUND_FREEZE.keys().next().value;
        THINK_ROUND_FREEZE.delete(oldest);
      }
      THINK_ROUND_FREEZE.set(sidNow, { cleared: [] });
    }
  }

  // 出口兜底：所有改写做完之后，再确保每一条 tool_call 的入参都是合法 JSON。
  const argsFixed = normalizeToolArgs(messages);
  if (argsFixed > 0) changed = true;

  // ⑫ 轮内工具折叠（2026-12-27 用户定）：
  //   轮首折叠后记录基线 B；同一「真人轮」内（包括跨自动唤醒/重启，因为通知类 user
  //   不算新轮）当前请求涨到 3.33×B 以上时，把保护带之外的旧工具参数/结果折一次，
  //   折后量记为新的 B；再涨到 3.33×B' 再折。
  //   · 跨重启靠 MODES_DIR/in-turn-fold-state.json 持久化；
  //   · 最新一批（最后一条 assistant 及之后）整段保护，模型下一步要读；
  //   · 失败/读坏/写坏一律吞掉，不影响转发。
  //   直接调 foldBody 的旧测试不传 inTurnFold，默认关闭，保持原语义。
  let inTurnFold = null;
  let inTurnStateFile = '';
  let inTurnSid = '';
  try {
    const rawCfg = opts.inTurnFold;
    const cfgOn = rawCfg === true
      || (rawCfg !== null && typeof rawCfg === 'object' && rawCfg.enabled !== false);
    if (cfgOn && typeof sidTag === 'string' && sidTag !== '') {
      const factor = Number(rawCfg?.factor) > 1 ? Number(rawCfg.factor) : IN_TURN_FOLD_FACTOR;
      const stateFile = rawCfg !== null && typeof rawCfg === 'object'
        && typeof rawCfg.stateFile === 'string' ? rawCfg.stateFile : '';
      if (stateFile !== '') {
        inTurnStateFile = stateFile;
        inTurnSid = sidTag;
        const atRoundStartNow = !messages.some((m, i) => m?.role === 'assistant'
          && (age.get(i) ?? 0) === ROUND_CURRENT);
        const curInfo = roundInfo.get(ROUND_CURRENT);
        const ask = typeof curInfo?.user === 'string' ? curInfo.user : '';
        const roundKey = currentHostTurn > 0
          ? `h${currentHostTurn}`
          : (ask !== '' ? `a${askKey(ask)}` : '');
        if (roundKey !== '') {
          const beforeChars = measureRequestChars(body);
          const state = loadInTurnState(stateFile);
          const prev = getInTurnSession(state, sidTag);
          const plan = planInTurnFold(prev, {
            // 「开启新内容」把旧轮整个折掉的那一趟：当场把基线追到折后量（等价于轮首重新建档），
            // 不然旧的 3.33× 门槛还悬在旧体积上，这一轮后面永远触发不了。
            roundKey, atRoundStart: atRoundStartNow || phaseChanged, before: beforeChars, factor,
          });
          if (plan.trigger) {
            // 2026-12-28：轮内折叠把大工具输出的原文存到本地文件，原处只留一行带路径的回执
            // （模型需要时能 read 回来）。存哪儿走同一个 fold store（未折叠原件/）。
            const archiveOf = (text) => {
              try {
                const store = opts.store === false ? undefined : (opts.store ?? FOLD_STORE);
                if (typeof store !== 'function') return '';
                const rel = store(text);
                if (typeof rel !== 'string' || rel === '') return '';
                return typeof store.abs === 'function' ? store.abs(rel) : rel;
              } catch {
                return '';
              }
            };
            const fr = foldInTurnTools(messages, {
              age, roundCurrent: ROUND_CURRENT, cutIndex: window.start,
              archive: archiveOf,
            });
            if (fr.folded > 0) {
              folded += fr.folded;
              saved += fr.saved;
              changed = true;
            }
            const afterChars = fr.folded > 0 ? measureRequestChars(body) : beforeChars;
            const next = finishInTurnFold(plan.next, { after: afterChars, before: beforeChars });
            setInTurnSession(state, sidTag, next);
            saveInTurnState(stateFile, state);
            inTurnFold = {
              crossed: true,
              triggered: fr.folded > 0,
              beforeChars,
              afterChars,
              prevBaseline: Number(prev?.baseline) || 0,
              baselineChars: next.baseline,
              factor,
              folded: fr.folded,
              saved: fr.saved,
              archived: fr.archived ?? 0,
              roundKey,
            };
          } else if (plan.changed) {
            setInTurnSession(state, sidTag, plan.next);
            saveInTurnState(stateFile, state);
            inTurnFold = {
              crossed: false,
              triggered: false,
              beforeChars,
              afterChars: beforeChars,
              prevBaseline: Number(prev?.baseline) || 0,
              baselineChars: plan.next.baseline,
              factor,
              folded: 0,
              saved: 0,
              roundKey,
              reason: plan.reason,
            };
          }
        }
      }
    }
  } catch {
    /* 轮内折叠失败不能影响主折叠与转发 */
  }

  // ⑬ 清壳（2026-12-29 用户定）：**要折就尽量不留能被模仿的痕迹**。
  //   两个占位形状——入参 `{"__folded":"N 字"}`、结果 `〔已折叠〕`（含轮内折叠的
  //   `〔已折叠：全文 …〕` 回执）——都会被模型照着抄（turn547 step1 真的抄成了 pwsh 入参）。
  //   所以这里把它们**整条删掉**，不留在上下文里：
  //     · 被折过的 tool 结果 → 整条 tool 消息删，配套 tool_call 一并删；
  //     · 入参是 __folded 占位 → 那条 tool_call 删；
  //     · 删完只剩空壳（没正文 / 没调用 / 没思考）的 assistant 整条删；
  //     · 删除后相邻的 assistant 正文合并成一条（有的上游不喜欢连续同角色）。
  //   当前轮只动"被轮内折叠折过"的占位，真正的空结果不动。
  //   ⚠️ 必须放在所有按下标读 age 的逻辑之后（轮记挂载、轮内折叠都跑完了）。
  try {
    if (changed) {
      const dropMsg = new Set();
      const dropCallIds = new Set();
      let dropAny = false;
      for (let i = 0; i < messages.length; i += 1) {
        const mm = messages[i];
        if (mm?.role !== 'tool' && mm?.role !== 'tool_result') continue;
        const t = textOfMessage(mm);
        const old = (age.get(i) ?? 0) > ROUND_CURRENT;
        const placeholder = t === '' || t.startsWith(FOLD_MARK);
        if (!placeholder || (!old && t === '')) continue; // 当前轮真正的空结果不动
        dropMsg.add(i);
        dropAny = true;
        const id = String(mm.tool_call_id ?? mm.toolCallId ?? '');
        if (id !== '') dropCallIds.add(id);
      }
      if (!dropAny) {
        // 只折了入参、没删结果的情况（例如结果被保护期留着）也要处理 __folded 占位。
        for (const mm of messages) {
          if (mm?.role !== 'assistant') continue;
          for (const list of [mm.tool_calls, mm.toolCalls]) {
            if (!Array.isArray(list)) continue;
            for (const c of list) {
              const h = c?.function ?? c?.fn;
              if (typeof h?.arguments === 'string' && h.arguments.startsWith(FOLDED_ARGS_HEAD)) dropAny = true;
            }
          }
        }
      }
      if (dropAny) {
        const trimmedCalls = new Set();
        for (let i = 0; i < messages.length; i += 1) {
          const mm = messages[i];
          if (mm?.role !== 'assistant') continue;
          for (const key of ['tool_calls', 'toolCalls']) {
            const list = mm[key];
            if (!Array.isArray(list) || list.length === 0) continue;
            const kept = [];
            for (const c of list) {
              const holder = c?.function ?? c?.fn;
              const args = holder?.arguments;
              const cid = typeof c?.id === 'string' ? c.id : '';
              const placeholderArgs = typeof args === 'string' && args.startsWith(FOLDED_ARGS_HEAD);
              if (placeholderArgs || (cid !== '' && dropCallIds.has(cid))) {
                if (typeof args === 'string') saved += args.length;
                folded += 1;
                changed = true;
                if (cid !== '') dropCallIds.add(cid);
              } else {
                kept.push(c);
              }
            }
            if (kept.length === 0) { delete mm[key]; trimmedCalls.add(mm); }
            else if (kept.length !== list.length) { mm[key] = kept; trimmedCalls.add(mm); }
          }
        }
        // 真正过滤：丢掉被折的 tool 消息 / 失去调用的孤儿 tool / 空壳 assistant。
        const live = new Set();
        for (const mm of messages) {
          for (const list of [mm?.tool_calls, mm?.toolCalls]) {
            if (!Array.isArray(list)) continue;
            for (const c of list) {
              const cid = typeof c?.id === 'string' ? c.id : '';
              if (cid !== '') live.add(cid);
            }
          }
        }
        const kept = [];
        for (let i = 0; i < messages.length; i += 1) {
          const mm = messages[i];
          if (dropMsg.has(i)) continue;
          const role = mm?.role;
          if (role === 'tool' || role === 'tool_result') {
            const id = String(mm.tool_call_id ?? mm.toolCallId ?? '');
            // 只删**旧轮**的孤儿（配套调用被删后留下的）；当前轮原样不动。
            if (id !== '' && !live.has(id) && (age.get(i) ?? 0) > ROUND_CURRENT) continue;
          }
          if (role === 'assistant') {
            const lists = [mm.tool_calls, mm.toolCalls].filter(Array.isArray);
            const hasCalls = lists.some((l) => l.length > 0);
            if (!hasCalls) {
              const txt = textOfMessage(mm).trim();
              const hasThink = reasoningKeysOf(mm).some((k) => String(mm[k] ?? '').trim() !== '');
              // 空壳 assistant：没正文、没调用。思考还在的也丢——它刚被我们摘掉了调用，
              // 只剩一段"想了但什么也没做"的原料（留着也只是噪声）。
              if (txt === '' && (!hasThink || trimmedCalls.has(mm))) continue;
            }
          }
          kept.push(mm);
        }
        // ⚠️ 不合并相邻 assistant 正文：合并会把几条 300 字的短正文拼成一条更长的，
        //   下一次请求的「正文折叠」判据（折完是否更短）就会翻面 ⇒ 幂等性被打破、
        //   每轮前缀缓存全废。连续同角色消息 OpenAI 兼容上游本来就接受（实测 deepseek 也是）。
        if (kept.length !== messages.length) {
          messages.length = 0;
          for (const mm of kept) messages.push(mm);
        }
      }
    }
  } catch {
    /* 清壳失败不能影响主折叠与转发 */
  }

  // ⑭ 「看一眼」read（2026-12-31）：read_type=glance 的读取，在模型看完并想过之后
  //   （结果之后已经出现 assistant 消息）的那次请求里，把 tool_call 与结果**整条删掉**。
  //   判据/删法都在 lib/glance-read.js 的 dropGlanceReads 里；这里只管调它、记数字。
  //   ⚠️ 放在清壳之后、轮内折叠追基线之前：删完的最终体积才是真基线。
  let glanceRemoved = 0;
  try {
    const glance = dropGlanceReads(messages);
    if (glance.removed > 0) {
      glanceRemoved = glance.removed;
      changed = true;
      folded += glance.removed;
      saved += glance.saved;
    }
  } catch {
    /* 看一眼删除失败不能影响主折叠与转发 */
  }

  // 轮内折叠记的「折后基线」是在清壳之前量的（那时还带着占位）；
  // 清壳把整条删掉后实际量更小 —— 不追上去，下一次请求会被判成「缩水」重设基线（reason=shrink），
  // 等于白丢一次阈值。这里按最终体积把基线补成真实值。
  if (inTurnFold && inTurnFold.triggered && inTurnStateFile !== '') {
    try {
      const after = measureRequestChars(body);
      if (Number.isFinite(after) && after > 0) {
        inTurnFold.afterChars = after;
        inTurnFold.baselineChars = after;
        const st = loadInTurnState(inTurnStateFile);
        const cur = getInTurnSession(st, inTurnSid);
        if (cur) {
          setInTurnSession(st, inTurnSid, { ...cur, baseline: after, updatedAt: new Date().toISOString() });
          saveInTurnState(inTurnStateFile, st);
        }
      }
    } catch { /* 追基线失败不影响折叠结果 */ }
  }

  if (changed) {
    // 数字只进日志，供事后核对"这轮到底省了多少"。
    LAST_FOLD = {
      folded, saved, bodyFolded, injected, injectedChars, injSrc, reminders, currentRoundFolded,
      glanceRemoved,
      // 轮记预算：这一轮移走了几条、移完还剩多少 token、当时 prompt 多大。
      // 有它才能回答"轮记是不是被裁了、裁得对不对"，别让它无声。
      noteDropped: noteTrim.dropped,
      noteKeptTokens: noteTrim.keptTokens,
      notePromptTokens: noteTrim.promptTokens,
      noteBudget: noteTrim.budget,
      noteSealed: noteTrim.sealed === true,
      notesBlockInjected,
      // 思考占比：达标不了时的原因（空串＝正常达标或无需处理）
      thinkCapNote,
      inTurnFold,
    };
  }
  return {
    changed: changed || teamPolicy.hit || leakFixed > 0,
    leakFixed,
    injected, injectedChars, injSrc, reminders, teamPolicy,
    // 当前轮被"病态兜底"破了例的条数：>0 就说明这一步注定掉缓存，别去别处找原因。
    currentRoundFolded,
    // 新增窗分类体积：只用于量出"一步涨的到底是哪类内容"，不参与任何判定。
    window, windowChars,
    // 轮记预算这一轮的实际结果（供调用方打日志／界面显示）
    noteTrim,
    notesBlockInjected,
    notesBlockChars,
    // 思考占比：达标不了时的原因（空串＝正常达标或无需处理）。
    // 两条 return 都要带上，否则调用方拿到的是"看着没问题"的假象。
    thinkCapNote,
    inTurnFold,
    glanceRemoved,
  };
}

/** 最近一次折叠的统计（供代理层打日志）。 */
let LAST_FOLD = { folded: 0, saved: 0 };

/** 读走最近一次折叠统计，读完清零。 */
export function takeFoldStats() {
  const s = LAST_FOLD;
  LAST_FOLD = { folded: 0, saved: 0 };
  return s;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

/** Connection 可额外声明本消息中的逐跳头，正反向都必须一并剔除。 */
function connectionTokens(headers) {
  const value = headers?.connection;
  const raw = Array.isArray(value) ? value.join(',') : value;
  return new Set(typeof raw === 'string'
    ? raw.split(',').map((name) => name.trim().toLowerCase()).filter(Boolean)
    : []);
}

/** 从上游响应头中剔除逐跳头与本层重算的长度。响应字节不解压，所以保留 content-encoding。 */
function downstreamHeaders(upstream) {
  const out = {};
  const connection = connectionTokens(upstream);
  for (const [k, v] of Object.entries(upstream)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || connection.has(key)) continue;
    if (key === 'content-length') continue;
    out[key] = v;
  }
  return out;
}

/**
 * 处理一条代理请求。
 *
 * 设计取舍：**先收全请求体再转发**，因为折叠必须在发出去之前完成；
 * 响应侧绝不缓冲，`pipe` 直通，SSE 才不会卡。
 */
async function handle(req, res, config, log) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const route = resolveRoute(url.pathname, config, process.env, url.search);
  if (!route) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no proxy route for ' + url.pathname }));
    return;
  }

  // 本次请求的统计快照。响应侧的 usage 只校准这一份，结束时再统一发布到 LAST_CALL，
  // 避免并发请求之间互相覆盖（详见下方请求侧的说明）。
  let callStats = null;

  let bodyBuf;
  try {
    bodyBuf = await readBody(req);
  } catch (error) {
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(error?.message ?? error) }));
    return;
  }

  // 能当 JSON 解析才改；解析不了（比如 GET /models）就纯透传。
  let outgoing = bodyBuf;
  let parsed = null;
  if (bodyBuf.length > 0) {
    try {
      parsed = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      parsed = null;
    }
  }
  if (parsed !== null) {
    // 2026-12-28 事故防线：宿主 pi-ai 的 clampMaxTokensToContext 会在「输入估算越过窗口」时
    // 把 max_tokens 压到下限 1（body 里就是 1）——那种请求只回 1 个 token，什么也干不成。
    // 看到就在 boot.log 里明说一句，别再被当成"模型坏了/上游故障"。只报警，不改请求。
    try {
      const mt = Number(parsed.max_tokens ?? parsed.max_completion_tokens);
      if (Number.isFinite(mt) && mt === 1) {
        log?.('warn', '[max_tokens 告警] 请求 max_tokens=1（窗口被估满 → 宿主 clamp 到了下限；先看自动压缩是否又失效、估算是否失真）');
      }
    } catch {
      /* 告警失败不影响转发 */
    }
    // 【采样】第一次见到真实请求时，把结构记下来：折叠一条没触发，
    // 最可能就是字段名跟预期不同（role 不叫 tool、调用不叫 tool_calls）。
    // 用 warn 级写进 boot.log（info 只进宿主日志，事后查不到）。
    if (!SAMPLED && Array.isArray(parsed.messages)) {
      SAMPLED = true;
      try {
        const roles = parsed.messages.map((m) => (typeof m?.role === 'string' ? m.role : '?'));
        const firstTool = parsed.messages.find((m) => m?.role === 'tool' || m?.role === 'tool_result');
        const firstAsst = parsed.messages.find((m) => m?.role === 'assistant' && (m?.tool_calls || m?.toolCalls));
        log?.('warn', `[采样] 消息数=${roles.length} roles=${roles.slice(-12).join(',')}`
          + ` | tool 消息字段=${firstTool ? Object.keys(firstTool).join('/') : 'none'}`
          + ` | assistant 调用字段=${firstAsst ? Object.keys(firstAsst).join('/') : 'none'}`);
      } catch {
        /* 采样失败不影响转发 */
      }
    }

    // notesFor：用户手改过的轮记（由插件侧注入；代理这一层不知道是哪个会话）
    // noteSink：把看到的模型原文轮记交回去存盘（宿主不发 assistant 事件，只有这里有全文）
    const result = foldBody(parsed, route.name, {
      onScan: config?.onScan,
      ...(config?.fold ?? {}),
      notesFor: config?.notesFor,
      roundNotesBlockFor: config?.roundNotesBlockFor,
      roundAnchorsFor: config?.roundAnchorsFor,
      noteSink: config?.noteSink,
      injectionFor: config?.injectionFor,
      // 少了这一行，开关开了也只会静默不生效 —— 单测直接调 foldBody 传参，
      // 测不出"代理这一层忘了往下传"。2026-11-25 真机实测踩到，见错题本。
      teamRecommendFor: config?.teamRecommendFor,
      inTurnFold: config?.inTurnFold,
      // 「开启新内容」分界锚（2026-12-28）：apply 侧按会话读 phase-anchor.json 给出来。
      phaseAnchorFor: config?.phaseAnchorFor,
    });
    // 「看一眼」read（2026-12-31）：给**发出去**的 read 工具 schema 补 read_type。
    // parsed 每次都是新解析的，所以每个请求都要补；补了就必须重新序列化（哪怕折叠没改东西）。
    let readTypePatched = 0;
    try {
      readTypePatched = applyReadTypeSchema(parsed);
      if (readTypePatched > 0 && READ_TYPE_SCHEMA_LOGGED === false) {
        READ_TYPE_SCHEMA_LOGGED = true;
        log?.('info', `[看一眼] read 工具 schema 已补 read_type（keep/glance）×${readTypePatched}`);
      }
    } catch {
      readTypePatched = 0;
    }
    // 批处理提示（2027-01-01 学 MiniMax Code）：把「多个互不依赖的 read / quick_ref_read 可并批」
    // 写进每次请求都会重发的工具描述里；半途变回单调用时，模型最近读到的工具说明仍带这句。
    let batchHintPatched = 0;
    try {
      batchHintPatched = applyBatchHintSchema(parsed);
      if (batchHintPatched > 0 && BATCH_HINT_SCHEMA_LOGGED === false) {
        BATCH_HINT_SCHEMA_LOGGED = true;
        log?.('info', `[批处理] read / quick_ref_read 工具描述已补并行批处理提示 ×${batchHintPatched}`);
      }
    } catch {
      batchHintPatched = 0;
    }
    // 请求侧泄露归一的可观测日志：foldBody 里拿不到代理这一层的 log，改在这里打。
    if ((result.leakFixed ?? 0) > 0) {
      log?.('info', `[ocg-think-fix] 请求侧纠正 ${result.leakFixed} 条泄露正文（content→reasoning_content）`);
    }
    // ⚠️ 统计先写**本次请求自己的** callStats，不直接写全局 LAST_CALL。
    // 代理并发处理多个会话：早先直接写全局时，A 请求的 usage 会被 B 请求覆盖，
    // 徽标上的数字就会"一会比宿主大、一会差不多"地跳（2026-11-22 用户实测）。
    // ⚠️ 诊断：不加任何条件、不依赖 traceChange，直接写死。
    // 排查「开关开了但什么都没发生」时，先确认这几件事才能往下走：
    //   ① 开关函数到底有没有传到这一层（fn=function / fn=undefined）
    //   ② 请求体顶层有哪些字段、system 装在哪（keys= / sys=）—— 2026-11-25 的坑就在这里：
    //      DSH 的 messages 里没有 system 角色，系统提示词在 body.system
    //   ③ foldBody 回传的 teamPolicy 长什么样（含命中位置 where）
    // 用 warn 级别，避免任何 info 级过滤把它吞掉。
    try {
      const bodyKeys = parsed !== null && typeof parsed === 'object' ? Object.keys(parsed).join(',') : typeof parsed;
      const sysKind = parsed?.system === undefined ? 'none' : Array.isArray(parsed.system) ? 'array' : typeof parsed.system;
      /*
       * 系统提示词真实大小（2026-12-03）：本项存在的唯一理由是"把猜测变成读数"。
       *
       * 此前所有"提示词占多少"的说法都是**静态统计**（读源码里的长字符串），
       * 会把注释、错误消息、甚至压缩后的源码一起算进去 —— 我因此得出过 664,100 字符这种
       * 明显荒谬的数字，只能否掉。真正上行的只有这一次请求体里的那一份。
       *
       * DSH 把系统提示词以 `role:"developer"` 的第 0 条消息发出（`sys=none`、`body.system` 不存在），
       * 所以这里两个位置都要看，谁有取谁。
       */
      const textOf = (node) => {
        if (typeof node === 'string') return node;
        if (Array.isArray(node)) return node.map(textOf).join('');
        if (node !== null && typeof node === 'object') {
          if (typeof node.text === 'string') return node.text;
          if (typeof node.content === 'string') return node.content;
          if (Array.isArray(node.content)) return textOf(node.content);
        }
        return '';
      };
      let promptChars = 0;
      let promptWhere = 'none';
      if (parsed?.system !== undefined) {
        promptChars = textOf(parsed.system).length;
        promptWhere = 'body.system';
      } else {
        // 2026-12-04 修正：这里以前与上面同款"只看 messages[0]"，于是真机里读到的是
        // **421 字符的 DHC 纪律注入块**，把统一提示词（developer/5050，在 #1）整个漏掉，
        // 报出"系统提示词=421字符"这种一眼不合常理、却查不出所以然的数。
        // 现在直接复用 findSystemSlot —— 一个定位器、两条日志，不许各写一套判据。
        const slot = findSystemSlot(parsed);
        if (slot !== null) {
          promptChars = slot.read().length;
          promptWhere = slot.kind;
        }
      }
      // 工具说明同样按"这次真的发了多少"算，而不是按注册表里有多少。
      // ⚠️ 两种形状都要认：Anthropic 风格 `{name,description,input_schema}`；
      //    OpenAI 兼容风格 `{type:'function', function:{name,description,parameters}}`。
      //    2026-12-04 第一次写只认前者，在 opencode-go 这条 OpenAI 兼容路由上量出
      //    "59 条工具 描述=0 参数=118"，等于把 5.7 万字符的声明当成了没有。
      const toolArr = Array.isArray(parsed?.tools) ? parsed.tools : [];
      const shapeOf = (t) => (t && typeof t === 'object' && t.function && typeof t.function === 'object')
        ? t.function
        : (t ?? {});
      const toolDescChars = toolArr.reduce((n, t) => n + textOf(shapeOf(t).description).length, 0);
      const toolParamChars = toolArr.reduce((n, t) => {
        const f = shapeOf(t);
        try { return n + JSON.stringify(f.input_schema ?? f.parameters ?? {}).length; } catch { return n; }
      }, 0);
      // 读数：正常信息，用 info。曾用 warn，结果每请求刷一条 warn，界面/日志里
      // 跟真事故混在一起分不清（2026-12-12 用户报「这条告警一直在刷」）。
      log?.('info', `[规模] 系统提示词=${promptChars}字符(${promptWhere})`
        + ` 工具=${toolArr.length}条 描述=${toolDescChars} 参数=${toolParamChars}`
        + ` 合计上行=${promptChars + toolDescChars + toolParamChars}`);
      log?.('info', `[团队诊断] fn=${typeof config?.teamRecommendFor} keys=${bodyKeys} sys=${sysKind}`
        + ` tp=${result?.teamPolicy ? JSON.stringify(result.teamPolicy) : String(result?.teamPolicy)}`);
      // ④ 原文探针：只在"开关开着但没命中"时跑，且**每个进程只跑一次**（body 可达 5MB）。
      // 目的不是修，而是回答"它到底在哪个字段"——把猜测变成读数。
      if (result?.teamPolicy?.on === true && result?.teamPolicy?.hit !== true && PROBE_DONE === false) {
        PROBE_DONE = true;
        log?.('info', `[团队诊断·探针] ${probeTeamPolicy(parsed)}`);
      }
      // ⑦ 前缀结构探针（2026-12-04）：宿主提示词到底在哪条消息里、有多长、工具声明长什么样。
      //   起因：`[规模]` 量出"系统提示词=421字符、59 条工具描述=0"，两个数都不合常理——
      //   与其猜，不如把前 5 条消息的 role/长度/开头直接打出来，每进程一次。
      if (SHAPE_PROBED === false) {
        SHAPE_PROBED = true;
        try {
          const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
          const brief = msgs.slice(0, 5).map((m, i) => {
            const txt = textOf(m?.content);
            return `#${i}:${m?.role ?? '?'}/${txt.length}${txt ? '「' + txt.slice(0, 40).replace(/\s+/g, ' ') + '」' : ''}`;
          }).join(' | ');
          const t0 = toolArr[0];
          const slot = findSystemSlot(parsed);
          log?.('warn', `[前缀结构] 共${msgs.length}条 ${brief}`
            + ` ｜ tools[0]键=${t0 && typeof t0 === 'object' ? Object.keys(t0).join(',') : '无'}`
            // 2026-12-04：把"哪条被认成提示词正文"直接印在结构行上。
            // 少了这半句，`#0:system/421` 会被读成"提示词只有 421 字符"（我真这么误读过）——
            // 同一个数字有了归属，才不用再猜。
            + ` ｜ 正文槽位=${slot === null ? 'none' : slot.kind}`
            // ⚠️ 2026-12-04 补：只有"正文槽位"还不够。真机出现过这种情况——
            // 宿主把统一提示词**组装**成了 6803 字符（`host-prompt` 行有证据），
            // 但代理层看到的请求里系统位只有 421 字符的信封，`body.system` 又是空的。
            // 于是"到底发出去没有"变成悬案：`[规模]` 报 421，可能量错对象，
            // 也可能提示词真没发。两者后果天差地别，不能靠猜。
            // 这里把**请求体顶层有哪些字段、每个有多长**直接印出来，
            // 再加上"消息条数 / 空消息数"，一眼就能分辨是"压缩请求"还是"主请求丢了提示词"。
            + ` ｜ 体键=${bodyKeyBrief(parsed)}`);
        } catch (e) {
          log?.('warn', `[前缀结构] 探针失败：${e?.message ?? e}`);
        }
      }
      // ⑥ 注入核查（2026-11-27）：把"提示词到底进没进请求"从猜测变读数。
      //   ⚠️ 必须用**独立**开关：⑤ 的 PROBE_DONE 在团队探针跑过之后就是 true，
      //   复用它会让这一行永远不打印（等于没加）。
      //
      //   ⚠️ 2026-12-04 修正：以前是 `JSON.stringify(parsed)` 全包搜 —— 于是**历史里出现过
      //   这些字**就会被读成"注入了"。事故现场正是这样：统一提示词把派活段顶掉后，
      //   日志照样 guide=Y（因为上一轮的探针日志/回复正文把那些字写进了历史），
      //   三重假象叠在一起，人看不出功能已经没了。现在只搜**系统位**（那条唯一的提示词），
      //   历史一律不算。`hist=` 单独给一行，专报"历史里有、系统位没有"这种骗人的情形。
      if (GUIDE_PROBED === false) {
        GUIDE_PROBED = true;
        try {
          const slot = findSystemSlot(parsed);
          const sysText = slot === null ? '' : (slot.read() ?? '');
          const mark = (m) => (sysText.includes(m) ? 'Y' : 'N');
          const histText = Array.isArray(parsed?.messages)
            ? parsed.messages.filter((m) => m !== undefined && typeof m === 'object'
              && m !== (slot?.owner ?? null)).map((m) => textOf(m?.content)).join('\n')
            : '';
          // 信封单独搜**全部**消息：它就是被上面那段 `m !== slot.owner` 排除掉的那条 system 消息，
          // 用 histText 判它必然永远是"无"（我刚写错过一次）。
          const allText = Array.isArray(parsed?.messages)
            ? parsed.messages.map((m) => textOf(m?.content)).join('\n')
            : '';
          // 2026-12-27：新子代理系统的派活段改名为「子代理（新系统）· 两档派活口径」；
          // 兼容旧标题（老构建/旧测试夹具仍可能塞旧段）。
          const guidePresent = mark('【子代理（新系统）') === 'Y' || mark('【派活（子智能体）') === 'Y';
          log?.('warn', '[注入核查] guide=' + (guidePresent ? 'Y' : 'N')
            + ' plan=' + mark('【动手前先规划')
            + ' quickref=' + mark('速查记忆')
            + ' sid=' + mark('dhc-sid:')
            + ' ｜ 自检tail=' + JSON.stringify(sysText.slice(-70))
            // ⚠️ `envelope` 不在这里判：`<<<DHC:BEGIN>>>` 是代理层在 **system-end 单独插入的
            // 一条 system 消息**（见 fold-sid 的 inject 日志），整段替换管不到它，正文里没有它是**正常**的。
            // 以前把它当"该有却没有"记一个 `envelope=N`，等于每轮都自带一条假警报。
            + ' ｜ 信封=' + (allText.includes('DHC:BEGIN') ? '在场(独立system消息)' : '无')
            + ' ｜ 系统位=' + (slot === null ? 'none' : `${slot.kind}/${sysText.length}`)
            + ' ｜ 历史误报=' + (['【子代理（新系统）', '【派活（子智能体）', '【动手前先规划']
              .filter((m) => !sysText.includes(m) && histText.includes(m)).length === 0
              ? '无' : '有（系统位没有但历史里有，别当成注入成功）'));
        } catch { log?.('warn', '[注入核查] stringify 失败，跳过'); }
      }
      // ⑤ 锚点消失告警：开关开着、却没注入成功、且原因就是锚点不在。
      //
      // ⚠️ 2026-12-12 更正：原来一律喊「宿主改了措辞、快更新 TEAM_POLICY_HEAD」——
      // 那是**误报**。宿主源码 `dsh-tool-agent-team/src/index.ts:115` 是
      // `text: ({ agent }) => enabled(agent) ? TEAM_POLICY : ''`：这段只有 agent 被标成
      // team 的 lead/teammate 时才注入。所以「没有这段」有两种完全不同的原因：
      //   ① 本会话没启用 Agent Team（上门那句直接是空串）——正常，什么都不用改；
      //   ② 启用了、段落却不在 messages 里——这才是注入位置被搬走，值得查。
      // 判据：请求体 `tools` 里有没有 **team_task_* 系列**（由 dsh-tool-agent-team 注册）。
      // 有 ⇒ ②，报 warn；没有 ⇒ ①，报 info，并且**明说别去改锚点**（2026-11-26 盲改锚点的教训）。
      // ⚠️ 别用 list_agents / send_message / wait_agent 当判据——它们由 dsh-tool-subagent-control
      //    注册，任何会话都有，判据会恒真（2026-12-12 真机上就是这么刷了一整轮假 warn）。
      if (result?.teamPolicy?.on === true && result?.teamPolicy?.skip === 'anchor-absent' && ANCHOR_WARNED === false) {
        ANCHOR_WARNED = true;
        if (anchorAbsentLevel(toolArr) === 'warn') {
          log?.('warn', '[团队诊断] ⚠️ 本会话有 team_task_* 工具、却没有 team:policy 段：'
            + '宿主把该段挪走了，我方「默认派活」口径当前没有注入。'
            + '先照 app.asar 核对现行原文，确认真的变了再动锚点，不要盲改。');
        } else {
          log?.('info', '[团队诊断] 本会话未启用 Agent Team（tools 里无 team_task_*），'
            + 'team:policy 不出现属正常，不注入也不改锚点。');
        }
      }
    } catch (diagError) {
      // 诊断自己绝不能拖垮转发；但也别静默，写一行逃逸痕迹
      log?.('warn', `[团队诊断] 自身异常: ${diagError instanceof Error ? diagError.message : String(diagError)}`);
    }

    // 团队提示词改写的留痕：**四种状态全部可辨**，稳态只记一次。
    // 之前的写法是"只有 on 且命中才记"，于是"开关没传进来"和"开关关着"
    // 在日志里长得一模一样——都是什么都没有。这种不可区分正是最难查的那类 bug。
    const tp = result.teamPolicy;
    if (tp !== undefined) {
      const state = tp.fn !== 'function'
        ? 'fn=missing（开关函数没传到 foldBody，查接线）'
        : tp.on !== true
          ? 'off（开关关着）'
          : `on hit=${tp.hit ? 'YES' : 'NO'} present=${tp.present ? 'YES' : 'NO'} replaced=${tp.replaced}`;
      traceChange('team-recommend', state, log);
    }

    // 轮记预算的留痕（2026-11-26）：**上线时要能自证"我通电了"**。
    // 只记"裁了几条"是不够的 —— 会话没超预算时它永远静默，于是
    // "功能没接上"和"还没超预算"在日志里长得一样。所以：
    //   ① 每个进程第一条请求记一次 armed 行（证明预算这趟真的在跑）；
    //   ② 真裁了才记 drop 行（含比例，方便和第 33% 对照）。
    if (NOTE_BUDGET_ARMED === false) {
      NOTE_BUDGET_ARMED = true;
      log?.('info', `[轮记预算] armed ratio=${NOTE_BUDGET_RATIO} keepNewest=${NOTE_KEEP_NEWEST}`
        + `（超预算时只从最早的移出，落盘与面板不动）`);
    }
    if ((result.noteTrim?.dropped ?? 0) > 0) {
      const nt = result.noteTrim;
      // sealed=true 表示"沿用本轮开头定下的裁员数"，false 表示"这次就是开头那次"。
      // 两者都要能看出来：否则"整轮封存在起作用"和"每步都在重算"在日志里一样。
      log?.('info', `[轮记预算] drop=${nt.dropped} sealed=${nt.sealed === true ? 'YES' : 'NEW'}`
        + ` keptTokens=${nt.keptTokens}`
        + ` prompt=${nt.promptTokens} budget=${Math.round(nt.budget)}`
        + ` 占比=${((nt.promptTokens > 0 ? nt.keptTokens / nt.promptTokens : 0) * 100).toFixed(1)}%`);
    }

    // 给状态栏的 OpenCode Go 用量徽标定位「当前对话在用的模型」。
    // routeName 是代理路由名（opencode-go/…），parsed.model 是宿主实际发来的模型 id；
    // 两者一起存进本会话统计，切换模型后下一次请求自然刷新。
    const reqModel = parsed !== null && typeof parsed === 'object' && typeof parsed.model === 'string'
      ? parsed.model : '';
    const reqProvider = typeof route?.name === 'string' ? route.name : '';
    if (result.changed || readTypePatched > 0 || batchHintPatched > 0) {
      outgoing = Buffer.from(JSON.stringify(parsed), 'utf8');
    }
    if (result.changed) {
      const st = takeFoldStats();
      log?.('info', `[长任务加强·代理] ${route.name} 折了 ${st.folded} 段（其中正文 ${st.bodyFolded ?? 0} 段），省 ${st.saved} 字符（${bodyBuf.length} → ${outgoing.length} 字节）· 重复提醒折=${result.reminders ?? 0} · 注入源=${st.injSrc ?? '?'} 注入=${result.injected ?? 0} 条${(result.injected ?? 0) > 0 ? `（${result.injectedChars} 字符）` : ''}${(result.notesBlockInjected ?? 0) > 0 ? ` · 轮记块=${result.notesBlockInjected}条/${result.notesBlockChars}字符` : ''}${(result.currentRoundFolded ?? 0) > 0 ? ` · ⚠️当前轮破例折=${result.currentRoundFolded}（病态长轮兜底，这一步会掉缓存）` : ''}${result.window ? ` · 新增窗=${result.windowChars} 字符（入参 ${result.window.args} / 结果 ${result.window.results} / 思考 ${result.window.think} / 正文 ${result.window.text} / 用户 ${result.window.user}）` : ''}`);
      const itf = result.inTurnFold;
      if (itf && itf.crossed === true) {
        log?.('info', `[轮内折叠] 触发=${itf.triggered ? 'Y' : 'N'} 折=${itf.folded} 段 省=${itf.saved} 字符 归档=${itf.archived ?? 0} 个`
          + `（${itf.beforeChars} → ${itf.afterChars}，上一基线 ${itf.prevBaseline}，×${itf.factor}，新基线 ${itf.baselineChars}）`
          + ` · 只折旧工具参数/结果（最新一拍保护） · roundKey=${itf.roundKey}`);
      } else if (itf && typeof itf.reason === 'string') {
        log?.('info', `[轮内折叠] 记录基线=${itf.baselineChars}（reason=${itf.reason}，上一基线 ${itf.prevBaseline}，×${itf.factor}，roundKey=${itf.roundKey}）`);
      }
      if ((result.glanceRemoved ?? 0) > 0) {
        log?.('info', `[看一眼] 删掉已看过的 read 调用与结果 ${result.glanceRemoved} 对（下次请求起不再带它们）`);
      }
      callStats = {
        originalBytes: bodyBuf.length,
        sentBytes: outgoing.length,
        folded: st.folded,
        saved: st.saved,
        model: reqModel,
        provider: reqProvider,
        at: Date.now(),
        rawTokens: estimateTokens(bodyBuf.toString('utf8')),
        tokens: estimateTokens(outgoing.toString('utf8')),
        exact: false,
        cacheHit: 0,
        cacheMiss: 0,
        // 思考占比：量的是**发出去这一份**的构成，不是原始历史。
        ...measureComposition(parsed),
        ...probePrefixDiff(parsed),
      };
      const comp = callStats;
      if (comp.bodyBytes > 0) {
        log?.('info', `[长任务加强·代理] 发出去这一份：思考 ${comp.thinkBytes} 字节 / 正文 ${comp.textBytes} 字节（思考占 ${comp.thinkShare}%）`);
      }
    } else {
      const rawT = estimateTokens(bodyBuf.toString('utf8'));
      const sentT = outgoing.length === bodyBuf.length ? rawT : estimateTokens(outgoing.toString('utf8'));
      callStats = {
        originalBytes: bodyBuf.length, sentBytes: outgoing.length, folded: 0, saved: 0,
        model: reqModel,
        provider: reqProvider,
        at: Date.now(), rawTokens: rawT, tokens: sentT, exact: false, cacheHit: 0, cacheMiss: 0,
        ...measureComposition(parsed),
        ...probePrefixDiff(parsed),
      };
    }
    // ⚠️ 请求发出时**不发布**到 LAST_CALL。
    // 这一刻的 tokens 是估算（中文按 1 字=1 token，实测 29k），
    // 而响应回来后上游报的精确值是 235k。前端每 2 秒轮询一次，
    // 正好卡在两次写入之间来回读 —— 用户看到"一会 200 多 K、一会突然 29k"。
    // 现在只在响应侧（usage 到达 / 流结束）发布**一次完整快照**，
    // 请求进行中 UI 保持上一次的稳定数字，不再跳。
  }

  // 组装上游请求头：透传端到端头，剔除逐跳头与旧长度，补 key 与路由头。
  const headers = {};
  const requestConnection = connectionTokens(req.headers);
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (key === 'host' || key === 'content-length') continue;
    if (HOP_BY_HOP_HEADERS.has(key) || requestConnection.has(key)) continue;
    // 让上游自己决定压缩：我们不解压，只透传字节。
    if (key === 'accept-encoding') continue;
    headers[key] = Array.isArray(v) ? v.join(', ') : v;
  }
  if (route.apiKey) headers.authorization = `Bearer ${route.apiKey}`;
  Object.assign(headers, route.headers);
  if (outgoing.length > 0) headers['content-length'] = String(outgoing.length);

  const target = new URL(route.target);
  const isHttps = target.protocol === 'https:';
  const requester = isHttps ? httpsRequest : httpRequest;

  /**
   * 预备模型：上游报错（限流 / 额度耗尽 / 服务故障）时自动换一个模型重发。
   *
   * 为什么放这一层：宿主那边只看到"这次请求成功了"，换模型的事它完全无感，
   * 也不用改任何 provider 配置。只在同一个 provider 内换 model 字段，
   * 所以 baseURL、鉴权头、路由全部复用，不会跨服务商泄漏 key。
   */
  // 预备模型优先用设置页里选的那个（存在 session-modes.json），没选才退回配置文件。
  // 设置页那个开关（fallback.enabled）关掉就整套不用，选好的模型留着不丢。
  let chosen = null;
  let fallbackEnabled = true;
  try {
    if (typeof config?.dataDir === 'string' && config.dataDir !== '') {
      const st = storeCached(config.dataDir);
      if (st?.fallback?.enabled === false) fallbackEnabled = false;
      if (fallbackEnabled && typeof st?.fallback?.model === 'string' && st.fallback.model !== '') {
        // provider 也要带上：下面判跨供应商要用它，早先漏了导致那个判断永远不成立
        chosen = { provider: st.fallback.provider, model: st.fallback.model, effort: st.fallback.effort };
      }
    }
  } catch {
    chosen = null;
  }
  // 跨供应商换模型需要有对方 provider 的 target 与 key，本代理只配了当前这一条路由，
  // 所以这种选择先不生效——明确警告一次，别让它静默失效让人以为切了。
  const crossProvider = chosen !== null
    && typeof chosen.provider === 'string' && chosen.provider !== '' && chosen.provider !== route.name;
  if (crossProvider && !WARNED.has(chosen.provider)) {
    WARNED.add(chosen.provider);
    log?.('warn', `[长任务加强·代理] 预备模型在 ${chosen.provider} 上，但本代理只配了 ${route.name} 的路由，暂不跨供应商切换`);
  }
  const fb = !fallbackEnabled
    ? null
    : (chosen === null || crossProvider
      ? config?.fallback
      : { ...(config?.fallback ?? {}), model: chosen.model, enabled: true });
  const fbEffort = chosen?.effort ?? '';
  const fbOn = Boolean(fb) && fb.enabled !== false && typeof fb.model === 'string' && fb.model !== '';
  const fbStatus = Array.isArray(fb?.onStatus) && fb.onStatus.length > 0
    ? new Set(fb.onStatus.map(Number))
    : new Set([429, 500, 502, 503, 504]);
  const fbMax = Number.isInteger(fb?.maxAttempts) && fb.maxAttempts > 0 ? fb.maxAttempts : 2;

  /** 发一次。`done:false` 表示"这次失败但还能换模型再试"。 */
  const forward = (payload, model) => new Promise((resolve) => {
    let body = payload;
    if (typeof model === 'string' && model !== '' && parsed !== null) {
      const next = { ...parsed, model };
      // 思考强度只在换模型时指定：主模型那档由宿主自己管，别覆盖
      if (fbEffort !== '') next.reasoning_effort = fbEffort;
      body = Buffer.from(JSON.stringify(next), 'utf8');
    }
    const h = { ...headers };
    if (body.length > 0) h['content-length'] = String(body.length);

    const upReq = requester({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method,
      headers: h,
    }, (upRes) => {
      const code = upRes.statusCode ?? 0;
      if (fbOn && fbStatus.has(code)) {
        // 错误响应很小：收完丢掉即可，不能直接 pipe（pipe 之后就没法重试了）
        upRes.resume();
        upRes.on('end', () => resolve({ done: false, status: code }));
        return;
      }
      resolve({ done: true, upRes });
    });
    upReq.on('error', (error) => resolve({ done: false, error }));
    upReq.end(body);
  });

  const models = [null];
  if (fbOn && parsed !== null) {
    for (let i = 0; i < fbMax; i += 1) models.push(fb.model);
  }

  let result = null;
  for (let i = 0; i < models.length; i += 1) {
    result = await forward(outgoing, models[i]);
    if (result.done === true) {
      if (i > 0) log?.('info', `[长任务加强·代理] ${route.name} 已切到预备模型 ${models[i]}`);
      break;
    }
    const why = result.error !== undefined ? result.error.message : `HTTP ${result.status}`;
    const next = models[i + 1];
    log?.('warn', `[长任务加强·代理] ${route.name} 第 ${i + 1} 次失败（${why}）${typeof next === 'string' ? `，换 ${next} 重试` : '，无备选'}`);
  }

  if (result === null || result.done !== true) {
    // 上游彻底失败（没有响应可校准）时把估算版发布出去，
    // 免得 UI 一直停在更早一次请求的老数字上。
    publishCallStats(callStats, parsed);
    const status = result?.status ?? 502;
    const detail = String(result?.error?.message ?? (result?.status !== undefined ? `HTTP ${result.status}` : 'no attempt'));
    if (!res.headersSent) {
      res.writeHead(status >= 400 ? status : 502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'all attempts failed', detail }));
    } else {
      res.destroy();
    }
    return;
  }

  const upRes = result.upRes;

  // 截获上游报的用量：`usage.prompt_tokens` 是它自己分词算的，比任何估算都准。
  // 流式与非流式都适用 —— 流式下它出现在末帧（网关开了 include_usage 才有）。
  // 边转发边扫最后 8KB，不缓存整条流，也不影响下面的 pipe。
  let usageTail = '';
  // 校准只作用于**本次请求**的快照，绝不碰其它并发请求的 LAST_CALL。
  // 若这条请求没有 JSON body（GET /models 等），callStats 为 null —— 不校准、也不发布。
  const commit = () => {
    publishCallStats(callStats, parsed);
  };
  upRes.on('data', (chunk) => {
    usageTail = (usageTail + chunk.toString('utf8')).slice(-8192);
    const m = usageTail.match(/"prompt_tokens"\s*:\s*(\d+)/);
    if (m !== null && callStats !== null) {
      const n = Number(m[1]);
      // 一次响应可能多次 data、usage 也可能重复出现；
      // applyUsage 内部有 exact 幂等保护，不会重复缩放。
      callStats = applyUsage(callStats, n);
      commit();
    }
    // 缓存命中数：三种写法都认（见 `parseCacheFields` 的说明）。
    const { hit, miss } = parseCacheFields(usageTail);
    if ((hit !== null || miss !== null) && callStats !== null) {
      callStats = {
        ...callStats,
        cacheHit: hit === null ? callStats.cacheHit : hit,
        cacheMiss: miss === null ? callStats.cacheMiss : miss,
      };
      commit();
    }
  });
  // 流结束后再提交一次：某些网关只在末帧报 usage，data 里扫到就更新，
  // end 时把最终结果定稿（同时避免请求还没回来时 UI 读到别的请求的半成品）。
  // 顺手落一行缓存计量：命中率必须能跨重启回看，否则"改完有没有变好"永远无据可依。
  //
  // ⚠️ `end` 与 `close` 都要挂（2026-11-26）：客户端（宿主）拿到它要的内容后
  // 可能提前断开，这时可读流是被 `destroy()` 掉的，`end` 不会触发 —— 只挂
  // `end` 就等于"正常结束才记一笔"，而实测里大量请求正是提前断开的。
  // `recorded` 保证一次请求只落一行。
  let recorded = false;
  const finish = () => {
    if (recorded) return;
    recorded = true;
    commit();
    recordCacheUsage(callStats, route?.name ?? '');
  };
  upRes.on('end', finish);

  res.writeHead(upRes.statusCode ?? 502, downstreamHeaders(upRes.headers));
  upRes.pipe(res);
  // 客户端提前断开时，别让上游继续空转
  res.on('close', () => {
    if (!res.writableFinished) upRes.destroy();
    finish();
  });
}

/**
 * 起代理（幂等）。
 *
 * @param {object} config 见 resolveRoute 的说明，另含 port
 * @param {(level: string, msg: string) => void} [log]
 * @returns {Promise<{port: number, started: boolean, close: () => Promise<void>}>}
 */
export async function startProxy(config, log) {
  // 起代理前先把 DSH 凭据库 refs 灌进 process.env：非系统级密钥（只存在凭据库里的）
  // 这样 resolveRoute 才取得到，否则上游 401。幂等——已存在的环境变量不覆盖。
  try {
    const cr = loadCredentialRefs(process.env);
    if (cr.loaded.length > 0) {
      log?.('info', `[长任务加强·代理] 从凭据库载入 ${cr.loaded.length} 个密钥环境名：${cr.loaded.join(', ')}`);
    }
  } catch (error) {
    log?.('warn', `[长任务加强·代理] 载入凭据 refs 失败：${error?.message ?? error}`);
  }
  if (SERVER) return { port: SERVER_PORT, started: false, close: closeProxy };
  // 并发调用复用同一次启动；告诉后来者"不是我起的"，日志才不重复刷 listening。
  if (STARTING) {
    const r = await STARTING;
    return { port: r.port, started: false, close: r.close };
  }
  // 端口 0 仅由测试使用：让系统分配空闲端口，避免固定端口占用导致假失败。
  const requestedPort = Number(config?.port);
  const port = Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
    ? requestedPort
    : DEFAULT_PORT;

  STARTING = (async () => {
    const server = createServer((req, res) => {
      handle(req, res, config, log).catch((error) => {
        log?.('warn', `[长任务加强·代理] 处理失败：${error?.message ?? error}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'proxy internal error' }));
        } else {
          res.destroy();
        }
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      // 只监听回环：这是本机进程间通道，不对外暴露。
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    SERVER = server;
    SERVER_PORT = server.address()?.port ?? port;
    SERVER_ROUTES = Object.keys(config?.providers ?? {});
    log?.('info', `[长任务加强·代理] 已监听 http://127.0.0.1:${SERVER_PORT}（路由 ${Object.keys(config?.providers ?? {}).join(', ') || '无'}）`);
    return { port: SERVER_PORT, started: true, close: closeProxy };
  })();

  try {
    return await STARTING;
  } finally {
    STARTING = null;
  }
}

/** 关代理（幂等）。 */
export async function closeProxy() {
  const server = SERVER;
  SERVER = null;
  SERVER_PORT = 0;
  if (!server) return;
  // `close()` 只是不再接受新连接 —— 已建立的 keep-alive 会继续挂着，
  // 宿主退出时就会认为"还有任务在跑"。必须把它们一起断掉。
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    else if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  } catch {
    /* 老 Node 没有这两个方法，忽略 */
  }
  await new Promise((resolve) => server.close(() => resolve()));
}

/** 供测试读取当前端口（0 = 没起）。 */
export function proxyPort() {
  return SERVER_PORT;
}

/** 仅供测试：重置单例。 */
export function resetProxyForTest() {
  SERVER = null;
  SERVER_PORT = 0;
}
