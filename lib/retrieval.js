/**
 * 会话级检索服务：把「该查哪个项目的记忆」与「检索本身」绑在一起。
 *
 * 为什么要有这一层（2026-12-12 用户实测串味）：
 *   `search_local` 原来用 `memoryRootOf(config)` 解析记忆根，顺序是
 *   「config.archiveRoots 优先 → process.cwd() → pluginRoot()」。
 *   而用户同时在开多个项目（车万女仆、播放量监测、开山试水、本插件目录…），
 *   config.archiveRoots 里可能挂着别的项目，于是**A 项目里一搜，命中的是 B 项目的记录**。
 *   截图实证：插件项目里查「装饰 字幕 导出 码率」命中的是
 *   `…\剪辑配音插件\记忆\速查记忆.md` 里的一条。
 *
 * 本层的两条硬规矩：
 *   ① **会话优先**：先问"这个会话自己声明的归档根"，绝不拿别的项目兜底；
 *      会话认不出来（拿不到 sid 与 cwd）才退回配置档，且结果要标明来源。
 *   ② **索引分片**：向量/词法索引按记忆根分目录存（`<sha1(根)8位>`），
 *      绝不共用一个库——否则切项目后缓存整库作废、还会互相覆盖。
 *
 * 「根为空」时的行为是**明确失败**（返回 null），不再是"偷偷换个项目查"。
 */

import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createLocalSearch } from './local-search.js';

export const MEMORY_SUBDIR = '记忆';

/** 记忆根下的判据文件——有它才算「这个根是本项目的记忆根」。 */
const MEMORY_MARKERS = ['速查记忆.md'];

/** 索引分片键：同一个根永远落在同一个目录，换个根就是另一片。 */
export function shardKey(root) {
  const s = String(root ?? '').trim().toLowerCase().replace(/\\/g, '/');
  if (s === '') return '';
  return createHash('sha1').update(s).digest('hex').slice(0, 8);
}

/** 插件自身目录（lib/ 的上一级）。 */
export function pluginRootOf(importMetaUrl = import.meta.url) {
  try { return join(fileURLToPath(new URL('.', importMetaUrl)), '..'); } catch { return ''; }
}

/** 数据目录（索引缓存的家）。DHC_DATA_DIR 可覆盖，便于测试与多副本隔离。 */
export function defaultDataDir() {
  const base = typeof process.env.DHC_DATA_DIR === 'string' && process.env.DHC_DATA_DIR.trim() !== ''
    ? process.env.DHC_DATA_DIR.trim()
    : join(homedir(), '.dsh', 'plugin-data', 'hard-constraints');
  return join(base, 'search-index-cache');
}

/**
 * 判断一个路径是不是"装着本项目记忆的根"。
 *
 * 两种布局都认（和 `resolveLiveMemoryFile` 一致）：
 *   · `<根>/记忆/速查记忆.md`
 *   · `<根>/速查记忆.md`
 */
export function looksLikeMemoryRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  for (const marker of MEMORY_MARKERS) {
    if (existsSync(join(root, MEMORY_SUBDIR, marker))) return true;
    if (existsSync(join(root, marker))) return true;
  }
  return false;
}

/**
 * 解析「这个会话该读哪个记忆根」。
 *
 * @param {object} p
 * @param {object} p.config - 归一化配置（可能含 archiveRoots）
 * @param {object} [p.session] - 会话状态；可为空
 * @param {string} [p.sid] - 会话 id（已归一化）
 * @param {string} [p.cwd] - 会话工作目录
 * @param {(root:string)=>boolean} [p.isMemoryRoot] - 判据，测试可注入
 * @param {function} [p.boundOf] - (config, {sessionId,cwd}) => {root,source} | undefined
 * @param {function} [p.storedOf] - (store, {sessionId,cwd}) => {root,source} | undefined
 * @param {function} [p.loadStore] - () => store
 * @returns {{root:string, roots:string[], source:string, sid:string, cwd:string}}
 *          找不到时 root 为空串、source 说明原因。
 */
export function resolveSessionRoot({
  config,
  session,
  sid,
  cwd,
  isMemoryRoot = looksLikeMemoryRoot,
  boundOf,
  storedOf,
  loadStore,
} = {}) {
  const id = typeof sid === 'string' && sid !== ''
    ? sid
    : (typeof session?.id === 'string' ? session.id : '');
  const dir = typeof cwd === 'string' && cwd !== ''
    ? cwd
    : (typeof session?.cwd === 'string' ? session.cwd : '');

  const candidates = [];
  const push = (root, source) => {
    if (typeof root !== 'string' || root.trim() === '') return;
    if (candidates.some((c) => c.root.toLowerCase() === root.toLowerCase())) return;
    candidates.push({ root, source });
  };

  // ① 会话自己声明的（最强，用户刚说过的话）
  for (const root of session?.declaredRoots ?? []) push(root, 'user message');
  // ② 会话绑定的持久版本
  try {
    const bound = typeof boundOf === 'function' ? boundOf(config, { sessionId: id, cwd: dir }) : undefined;
    if (bound && typeof bound.root === 'string') push(bound.root, `bound:${bound.source ?? ''}`);
  } catch { /* 绑定表坏了就当没有 */ }
  // ③ 记住表（以前在这个会话/这个工作目录声明过）
  try {
    if (typeof storedOf === 'function' && typeof loadStore === 'function') {
      const remembered = storedOf(loadStore(), { sessionId: id, cwd: dir });
      if (remembered && typeof remembered.root === 'string') push(remembered.root, 'remembered');
    }
  } catch { /* 同上 */ }
  // ④ 会话工作目录本身（开箱即用：cwd 就是项目目录是最常见的用法）
  push(dir, 'session cwd');

  // 先挑「真的有记忆」的候选。这一层很关键：会话 cwd 往往是用户的桌面/工作区，
  // 里面没有 `记忆/`——此时不应该硬当成记忆根，也不该转头去读别的项目。
  const hitting = candidates.filter((c) => { try { return isMemoryRoot(c.root); } catch { return false; } });
  if (hitting.length > 0) {
    return { root: hitting[0].root, roots: hitting.map((c) => c.root), source: hitting[0].source, sid: id, cwd: dir };
  }

  // ⑤ 会话认不出来（连 cwd 都没有）：才允许退回配置档，并明确标注来源
  const configured = [...(config?.archiveRoots ?? [])];
  if (configured.length > 0 && candidates.length === 0) {
    const hitCfg = configured.filter((r) => { try { return isMemoryRoot(r); } catch { return false; } });
    if (hitCfg.length > 0) {
      return { root: hitCfg[0], roots: hitCfg, source: 'config.archiveRoots(无会话上下文)', sid: id, cwd: dir };
    }
  }

  return {
    root: '',
    roots: candidates.map((c) => c.root),
    source: candidates.length > 0 ? 'none-of-candidates-has-memory' : 'no-candidate',
    sid: id,
    cwd: dir,
  };
}

/**
 * 检索服务：按记忆根缓存引擎，一个根一个引擎（索引分片）。
 *
 * - `search(root, query, {limit})`：该根下的混合检索（词法＋向量）。
 * - `status()`：供诊断用。
 * - `dispose()`：释放全部引擎（onnx session 随之释放）。
 */
/**
 * 语料根：**只收记忆树，不收整个项目目录**（2026-12-12 用户报「搜索串对话」）。
 *
 * 实测证据：把项目根当 `rootDir` 时，`walkMarkdown` 会把根下所有 `*.md` 都收进索引——
 * 本项目根里挂着 `参考/`、`交付/`、`test/`、`tools/`，还有 `dsh制作辅助插件/`、
 * `dsh-boot-animation/` 这种**别的项目整份副本**。于是搜「剪辑配音 草稿目录」会捞出
 * `dsh制作辅助插件/记忆/专属错题本.md` 里的条目，看起来就像"串到别的对话去了"。
 * 真正的记忆树是 `<根>/记忆/`；只有它不存在（速查直接摆在不带 `记忆/` 的根上）时，
 * 才退回根目录本身。
 *
 * @param {string} root - 记忆根
 * @returns {string} 真正要建索引的目录
 */
export function corpusRootOf(root) {
  const r = String(root ?? '');
  if (r === '') return '';
  try {
    const mem = join(r, MEMORY_SUBDIR);
    if (statSync(mem).isDirectory()) return mem;
  } catch { /* 没有 `记忆/` 就退回根 */ }
  return r;
}

export function createRetrievalService({
  dataDir = defaultDataDir(),
  pluginDir = pluginRootOf(),
  log = null,
  limit = 6,
  lsFactory = createLocalSearch,
  resolveRoot = null,
  // 2026-12-31 崩溃后加：每个引擎常驻 chunk 对象 + 词法倒排 + 向量，切过的根不能无限累积。
  maxEngines = 4,
} = {}) {
  /** root(lowercase) → { engine, root } */
  const engines = new Map();
  const logf = typeof log === 'function' ? log : () => {};

  const engineFor = (root) => {
    const key = String(root ?? '').toLowerCase();
    const hit = engines.get(key);
    if (hit) {
      // LRU：命中就挪到队尾（Map 的插入序当使用序）
      engines.delete(key);
      engines.set(key, hit);
      return hit.engine;
    }
    const corpus = corpusRootOf(root);
    // 分片键按**语料根**算，不是记忆根：语料一变（比如这次的「整项目 → 只收记忆/」），
    // 旧分片里的块就整片不再被引用，新分片从零建；若按记忆根算，根没变、分片名不变，
    // 旧 vec.json 的 hash 全对不上 → 每次升级都要白白重算一遍 3000+ 块（50 秒）。
    const shard = shardKey(corpus || root);
    const engine = lsFactory({
      // ⚠️ 语料根 ≠ 记忆根：记忆根通常是项目目录，语料只该是它的 `记忆/`。
      // 传错这一层，项目里躺着的「别的项目副本」就会混进索引（本轮用户报的串对话）。
      rootDir: corpus,
      pluginDir: pluginDir || process.cwd(),
      // ⚠️ 按根分片：曾经所有项目共用 `search-index-cache/search-index`，
      // 一切项目缓存整库作废、并且可能把别的项目的块留在索引里。
      dataDir: join(dataDir, shard || 'default'),
      log: logf,
    });
    engines.set(key, { engine, root, corpus });
    // 超上限 → 释放最久未用的那个（dispose 会释放其 onnx session 与全部索引）
    while (engines.size > Math.max(1, maxEngines)) {
      const oldestKey = engines.keys().next().value;
      const oldest = engines.get(oldestKey);
      engines.delete(oldestKey);
      try { oldest?.engine?.dispose?.(); } catch { /* 释放失败不拦新引擎 */ }
      logf(`[retrieval] 引擎数超上限(${maxEngines})，释放最久未用的根：${oldest?.root ?? oldestKey}`);
    }
    return engine;
  };

  return {
    /** 该根下的混合检索；根为空时返回 null。 */
    async search(root, query, opts = {}) {
      if (typeof root !== 'string' || root === '') return null;
      const engine = engineFor(root);
      const r = await engine.search(query, { limit: opts.limit ?? limit });
      return { ...r, root };
    },
    /** 解析「这个会话该读哪个根」；未注入 resolveRoot 时返回空根。 */
    resolveRoot(session) {
      if (typeof resolveRoot !== 'function') {
        return { root: '', roots: [], source: 'no-resolver', sid: '', cwd: '' };
      }
      return resolveRoot(session);
    },
    /**
     * 预热某个根（2026-12-12 用户要求「启动就开建」）。
     *
     * 为什么放在这里而不是 local-search：根 → 引擎 → 分片的映射只在这里有，
     * 绕过去调用方就得自己算 shard（会各算各的、分片名对不上就整库重算）。
     * 永不抛：预热失败不该影响会话。
     */
    async warm(root, opts = {}) {
      if (typeof root !== 'string' || root === '') return null;
      try {
        const engine = engineFor(root);
        return await engine.warm?.(opts);
      } catch (e) {
        logf('[retrieval] 预热失败（不影响会话）：' + ((e && e.message) || e));
        return null;
      }
    },
    status() {
      const out = [];
      for (const { engine, root, corpus } of engines.values()) {
        try { out.push({ root, corpus, ...engine.status() }); } catch { /* 单个引擎坏了不影响别的 */ }
      }
      return out;
    },
    dispose() {
      for (const { engine } of engines.values()) {
        try { engine.dispose?.(); } catch { /* 释放失败也不管 */ }
      }
      engines.clear();
    },
  };
}

/**
 * 把「词法命中条目」与「向量/词法块」合成三组结果。
 *
 * 用户 2026-12-12 明确要求：**任何查询都两路同跑**，一起命中的优先显示，
 * 而不是"词法有结果就跳过模型"。所以这里不再有"要不要跑模型"的判断，
 * 只有"怎么把两边对起来"。
 *
 * 对齐判据用**文件路径**（块的 `relPath` 对词法命中条目的 `path`），
 * 因为标题可能重复、编号可能为空；路径是唯一稳定的身份。
 *
 * @param {Array} lexHits - searchMemory 的 hits（含 path、title、id）
 * @param {{double:Array, lexical:Array, semantic:Array, mode:string, note:string}} semResult
 * @returns {{double:Array, lexOnly:Array, semOnly:Array, mode:string, note:string}}
 */
export function mergeBilingual(lexHits, semResult) {
  const lex = Array.isArray(lexHits) ? lexHits : [];
  const sem = semResult ?? { double: [], lexical: [], semantic: [], mode: '', note: '' };
  // 2026-12-29：修对齐前缀 —— 记忆树的 hit.path 是相对记忆根的
  // （`04-成本与上下文/11-…md`），而向量块的 relPath 是相对语料根的
  // （`功能详解/04-成本与上下文/11-…md`）。不剥这个前缀，"双重命中" 恒为 0
  // （实测：搜「折叠占位 被照抄」时段落级的 double 有 2 条，merge 后 0 条）。
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').toLowerCase()
    .replace(/^记忆\//, '')
    .replace(/^功能详解\//, '');

  const lexPaths = new Set();
  for (const h of lex) {
    const p = norm(h?.path ?? '');
    if (p !== '') lexPaths.add(p);
  }

  /** 语义侧：两路都命中的块 → 双重；只词法 → 词法块；只模型 → 模型块。 */
  const semDouble = [];
  const semLexOnly = [];
  const semOnly = [];
  for (const it of sem.double ?? []) {
    const p = norm(it?.chunk?.relPath ?? '');
    // 词法条目也命中了同一文件 → 升格为「双重命中」
    if (p !== '' && lexPaths.has(p)) semDouble.push(it);
    else semOnly.push(it);
  }
  for (const it of sem.lexical ?? []) {
    const p = norm(it?.chunk?.relPath ?? '');
    if (p !== '' && lexPaths.has(p)) semDouble.push(it);
    else semLexOnly.push(it);
  }
  for (const it of sem.semantic ?? []) semOnly.push(it);

  return {
    double: semDouble,
    lexOnly: lex,
    semOnly,
    mode: String(sem.mode ?? ''),
    note: String(sem.note ?? ''),
  };
}
