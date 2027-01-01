/**
 * 本地混合检索（词法 FTS5 风格 trigram + bge-small-zh-v1.5 向量兜底）
 *
 * 设计约束（用户 2026-12-11 定）：
 *   1. 任何时候都跑 —— 不设"只在词法搜不到时才跑"的门槛，向量每次都参与，
 *      用于**补充**关键词检索（词法能命中的词面，向量往往也命中，标"双重命中"）。
 *   2. 平时尽量不占性能 —— onnx session 惰性创建、闲置 RELEASE_IDLE_MS 后释放；
 *      词法索引纯内存常驻（约 8~20MB，构建 1~2 秒），向量常驻约 16MB Float32。
 *   3. 模型/依赖缺失时**静默降级**为纯词法，不影响 DSH 启动。
 *
 * 分块口径与 memory 工具保持一致：按 `# / ## / ###` 标题切，块正文超过 MIN_CHUNK 字才算一块。
 * 同一 title 在多份文件里重复（速查 vs 完整本）时，结果按 title 去重，优先留在 `速查记忆.md`／功能详解目录下的那份。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const MODEL_DIR_NAME = 'bge-small-zh-v1.5'
const MIN_CHUNK_CHARS = 40
const HEAD_CHARS_FOR_EMBED = 600        // 送向量时只取标题 + 正文前若干字，够表达主题即可
const DEFAULT_LIMIT = 6
/**
 * 语义命中的最低余弦。bge-small 在本项目的技术语料上区分度偏低：
 * 真机实测同主题块 0.49~0.57、无关块也能到 0.33~0.35，所以门槛定 0.45 ——
 * 低于它基本是"词面沾点边"，列出来只会把真命中挤下去。
 */
const SEM_MIN = 0.45
const RELEASE_IDLE_MS = 10 * 60 * 1000  // 10 分钟没查询 → 释放 onnx session
/**
 * 缺多少块以内值得"同步补算"。每轮写记录只新增几十块，补算实测 76 ms；
 * 超过这个数（比如换模型、首次安装）就是整库重算，必须丢后台，不能让查询干等 50 秒。
 */
const INLINE_TODO_MAX = 512
/**
 * 向量这一路正在后台建时，**还差多少秒以内才值得等**（2026-12-12 第二轮定案）。
 *
 * 三种做法都试过，这个参数是第三条：
 * ① 死等整库（原 90 秒上限）→ 用户报「刚启动搜一次要等一分多钟」，白等 63 秒只多换回 11 条。
 * ② 死不等（1.5 秒上限）→ 首查快，但**建库窗口内那次查询永久只拿到词法**：
 *    向量能捞回的那批块（比如"剪辑配音"这种词法零命中、纯靠语义的）就漏了，
 *    而且代码里**不会**在建完后自动补投一次结果 —— 只能靠 note 提示模型重查，模型不一定重查。
 * ③ 按 ETA 等（现在这条）→ 还差 ≤8 秒就等到建完给 hybrid；差得远就先给词法并**写明还差多少秒**，
 *    让调用方自己决定要不要等几十秒后再查一次。
 *
 * 真机整库 92 秒（pid=24604，23:07:55→23:09:27，3301 块）；bench 独占进程 34-35 秒，
 * 差 2.6 倍的差距没查透（宿主 CPU 竞争 + 真实块长更散），所以 ETA 估值要留余量。
 */
const VECTOR_ETA_WAIT_MS = 8000
/**
 * 语料块数上限（2026-12-31 两次 host OOM 崩溃后加）。
 *
 * 事故：2026-12-31 18:28 神临工作区（14486 文件/310MB）建出 355030 块、20:07 新连点器
 * 工作区（19059 文件/166MB，其中 venv 2.7 万文件 547MB）建出 257330 块；块对象 + 词法倒排
 * + 向量（512×4B/块）把 JS 堆顶到 3.7GB → `FATAL ERROR: CALL_AND_RETRY_LAST ... heap out of memory`
 * → host exit 134。
 *
 * 取值依据：常用语料是「本会话记忆 3810 块 / 本会话代码 6407 块」，其余分片基本 <200 块。
 * 文件语料 12000 块 ≈ 常用量的 2~3 倍留容错；记忆语料 16000 块 ≈ 常用量的 4 倍。
  * 超限取前 N 块（**源码目录优先、同档按最近修改**，见 build()），并在 status()/检索 note 里
  * 明确说「封顶了、结果可能不全」。
 */
const MAX_FILE_CHUNKS = 12000
const MAX_MEMORY_CHUNKS = 16000

/**
 * 建库进度 → 剩余毫秒（纯函数，便于单测；progress 为 null 表示还没报过首批）。
 * 用「已花时间 / 已完成数」反推每块成本，再乘剩余块数。
 * done=0 时返回 Infinity：一次都没报过，任何估值都是瞎猜，交给调用方当"差得远"处理。
 */
export function etaMsFrom(progress, now) {
  if (!progress || !Number.isFinite(progress.done) || progress.done <= 0) return Infinity
  const total = Number.isFinite(progress.total) ? progress.total : 0
  const remain = Math.max(0, total - progress.done)
  if (!remain) return 0
  const elapsed = Math.max(0, now - progress.t0)
  return (elapsed / progress.done) * remain
}
// 2 = 2026-12-12 修掉「batch 内除第一条外向量错位」后强制作废旧缓存：
// 旧 vec.bin 里每批只有第 0 条是对的，其余是上一条的 token 向量（语义检索等于噪音）。
// 作废一次要各项目后台重算 ~45 秒（不阻塞查询），但留着错向量比慢更糟。
// 3 = 2026-12-19 向量空间可按推理后端切换：GPU DirectML FP16 与 CPU INT8 的缓存 stamp 不同，
// 两者绝不能混用（对应向量只在同一后端/精度下计算）。旧 v2 由 stamp 变化自然判为不可复用。
const INDEX_VERSION = 3
const GPU_MODEL_FILE_NAME = 'model_fp16.onnx'
const CPU_MODEL_FILE_NAME = 'model_int8.onnx'
const SKIP_DIRS = ['留档', '未折叠原件', 'node_modules', 'models', 'dist', '临时备份', '未压缩完整档', '不可压缩']

// ---------- 分词：WordPiece（bge 用的就是 BERT 中文词表） ----------
export function makeTokenizer(tokRaw) {
  // 词表必须是**无原型对象**，且查表一律 Object.hasOwn。
  // 普通对象上 vocab['constructor'] / ['toString'] / ['valueOf'] 会命中原型链，
  // 拿到的不是 token id 而是 Object 构造函数，塞进 BigInt() 就炸：
  // 「SyntaxError: Cannot convert function Object() { [native code] } to a BigInt」
  // —— 2026-12-12 21:53 host 进程退出（crash-...-host.log）的真因。
  const vocab = Object.assign(Object.create(null), (tokRaw && tokRaw.model && tokRaw.model.vocab) || {})
  const idCls = vocab['[CLS]']
  const idSep = vocab['[SEP]']
  const idUnk = vocab['[UNK]']

  function pieces(s) {
    const out = []
    let buf = ''
    for (const ch of s) {
      const code = ch.codePointAt(0)
      const isCjk = (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)
      const isAlnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
      if (isCjk || !isAlnum) {
        if (buf) { out.push(buf); buf = '' }
        if (isCjk) out.push(ch)
        else if (ch !== ' ') out.push(ch)
      } else buf += ch
    }
    if (buf) out.push(buf)
    return out
  }

  function encode(text, maxLen = 512) {
    const ids = [idCls]
    const s = String(text).toLowerCase().replace(/\s+/g, ' ').trim()
    for (const p of pieces(s)) {
      if (Object.hasOwn(vocab, p)) { ids.push(vocab[p]) }
      else {
        let start = 0
        let ok = true
        const sub = []
        while (start < p.length) {
          let end = p.length
          let cur = null
          while (start < end) {
            const piece = start > 0 ? '##' + p.slice(start, end) : p.slice(start, end)
            if (Object.hasOwn(vocab, piece)) { cur = piece; break }
            end -= 1
          }
          if (cur === null) { ok = false; break }
          sub.push(vocab[cur])
          start = end
        }
        if (ok) ids.push(...sub)
        else ids.push(idUnk)
      }
      if (ids.length >= maxLen - 1) break
    }
    ids.length = Math.min(ids.length, maxLen - 1)
    ids.push(idSep)
    // 最后一道闸：非整数的 id 一律丢弃。调用方（encode）会把它喂给 BigInt(),
    // 任何 undefined / 函数 / 对象混进来都会变成进程级崩溃。
    return ids.filter((v) => Number.isInteger(v))
  }

  return { encode }
}

// ---------- 分块 ----------
/** 正文指纹：向量缓存靠它判断"这块要不要重算"。 */
function textHash(text) {
  return createHash('sha1').update(text).digest('hex').slice(0, 12)
}

function splitChunks(filePath, relPath) {
  const raw = fs.readFileSync(filePath, 'utf8')
  const lines = raw.split('\n')
  const out = []
  let title = path.basename(filePath)
  let body = []
  let startLine = 1
  const flush = (endLine) => {
    const text = body.join('\n').trim()
    // hash 用于向量缓存**增量复用**：正文一字不变的块不必重算（每轮写记录都会新增几十块，
    // 没有增量的话块数一变就得整库重算 50+ 秒）。
    if (text.length >= MIN_CHUNK_CHARS) out.push({ title, relPath, filePath, startLine, endLine, text, hash: textHash(text) })
  }
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]
    if (/^#{1,4} /.test(ln)) {
      flush(i)
      title = ln.replace(/^#+\s*/, '').trim() || path.basename(filePath)
      body = []
      startLine = i + 2
    } else body.push(ln)
  }
  flush(lines.length)
  return out
}

function walkMarkdown(rootDir) {
  const files = []
  const walk = (dir) => {
    let ents
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.some((s) => e.name.includes(s))) continue
        walk(path.join(dir, e.name))
      } else if (e.name.endsWith('.md')) {
        // 留档与未压缩档是同一批内容的旧副本，进索引只会用旧内容抢新的位置
        if (SKIP_DIRS.some((s) => e.name.includes(s))) continue
        files.push(path.join(dir, e.name))
      }
    }
  }
  walk(rootDir)
  return files
}

// ---------- 工作区文件语料（2026-12-29：把 DSH 原生文件搜索融进 quick_ref_read） ----------
//
// 用户 2026-12-29 定：原生 grep 从工具清单里拿掉，文件内容搜索也走本插件（scope=files）。
// 语料 = 会话工作目录里的文本/代码文件，排除依赖、构建产物、备份与记忆树
// （记忆树另有 memory 语料，别在这里重复收录）。
export const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.mdx',
  '.yml', '.yaml', '.ps1', '.psm1', '.sh', '.bash', '.zsh', '.bat', '.cmd',
  '.txt', '.cs', '.html', '.htm', '.css', '.scss', '.py', '.rb', '.go', '.rs',
  '.java', '.c', '.h', '.cpp', '.hpp', '.sql', '.xml', '.toml', '.ini', '.cfg',
  '.vue', '.svelte', '.mjsx', '.env', '.dockerfile', '.csv',
])
export const CODE_SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.cache', 'models', '记忆',
  '留档', '临时备份', '未折叠原件', '未压缩完整档', '交付', '诊断',
  'opencode-plugin', 'dsh-boot-animation', 'dsh制作辅助插件',
  // 2026-12-31 OOM 事故：新连点器\venv 有 2.7 万文件 / 547MB，索引出 25.7 万块 —— 虚拟环境 / 缓存不算工作区源码。
  'venv', '.venv', '__pycache__', 'site-packages',
])
// 单文件上限：**不能太小** —— 本项目 lib/apply.js 就有 755KB，卡 512KB 会把它挡在语料外
// （实测：搜 FOLD_NOTE_TEXT 只命中临时脚本，apply.js 一条都没搜到）。
const CODE_MAX_FILE_BYTES = 1536 * 1024
const CODE_CHUNK_CHARS = 700

/** 列出工作区里要进文件语料的文本文件（绝对路径，字典序稳定）。 */
export function walkCodeFiles(rootDir) {
  const files = []
  const walk = (dir) => {
    let ents
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of ents) {
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || CODE_SKIP_DIRS.has(e.name)) continue
        walk(path.join(dir, e.name))
      } else if (e.isFile()) {
        if (!CODE_EXTENSIONS.has(path.extname(e.name).toLowerCase())) continue
        const full = path.join(dir, e.name)
        try { if (fs.statSync(full).size > CODE_MAX_FILE_BYTES) continue } catch { continue }
        files.push(full)
      }
    }
  }
  walk(rootDir)
  return files
}

/**
 * 代码/文本文件的分块：按行窗口切（不是按 Markdown 标题）。
 *
 * 为什么按字符窗口而不是按函数/语法：语料是任意文本文件（含 json/yml/txt），
 * 没有统一的语法可依；窗口块跟向量模型 512 token 的输入长度也对得上。
 * 每块都带 startLine/endLine —— 词法命中给的是行号，要能跟语义块对上做"双重命中"。
 */
export function splitCodeChunks(filePath, relPath) {
  let raw
  try { raw = fs.readFileSync(filePath, 'utf8') } catch { return [] }
  if (raw.trim().length === 0) return []
  const lines = raw.split(/\r?\n/)
  const out = []
  let start = 0
  let buf = []
  let len = 0
  const flush = (endIdx) => {
    const text = buf.join('\n').trim()
    if (text.length === 0) return
    const firstLine = buf.find((l) => l.trim() !== '') ?? ''
    out.push({
      title: firstLine.trim().slice(0, 80) || relPath,
      relPath, filePath,
      startLine: start + 1, endLine: endIdx,
      text: text.length > CODE_CHUNK_CHARS * 2 ? text.slice(0, CODE_CHUNK_CHARS * 2) : text,
      hash: textHash(text),
    })
  }
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]
    if (len + ln.length + 1 > CODE_CHUNK_CHARS && buf.length > 0) {
      flush(i)
      buf = []
      len = 0
      start = i
    }
    buf.push(ln)
    len += ln.length + 1
  }
  if (buf.length) flush(lines.length)
  return out
}

// ---------- 词法：trigram 倒排（纯内存，不依赖 node:sqlite 版本） ----------
function charTrigrams(s) {
  const norm = s.replace(/\s*·\s*/g, '').toLowerCase()
  const set = new Set()
  for (let i = 0; i + 3 <= norm.length; i++) set.add(norm.slice(i, i + 3))
  return set
}

function buildLexical(chunks) {
  const inv = new Map()   // trigram -> [chunkIdx]
  for (let i = 0; i < chunks.length; i++) {
    const head = (chunks[i].title + ' ' + chunks[i].text).slice(0, 900)
    for (const t of charTrigrams(head)) {
      let arr = inv.get(t)
      if (!arr) { arr = []; inv.set(t, arr) }
      arr.push(i)
    }
  }
  return inv
}

function lexicalSearch(inv, chunks, query, limit) {
  const q = query.trim()
  if (!q) return []
  const grams = charTrigrams(q)
  if (grams.size === 0) return []
  const hits = new Map()   // chunkIdx -> hitGramCount
  for (const g of grams) {
    const arr = inv.get(g)
    if (!arr) continue
    for (const idx of arr) hits.set(idx, (hits.get(idx) ?? 0) + 1)
  }
  // 字面整串命中的，额外加权（避免"每字都命中但整词不出现"的假高分）
  const wholeBonus = q.length >= 2 ? 1 : 0
  const scored = []
  for (const [idx, n] of hits) {
    let score = n / grams.size
    if (wholeBonus && chunks[idx].text.includes(q)) score += 0.6
    if (wholeBonus && chunks[idx].title.includes(q)) score += 0.9
    scored.push({ idx, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit * 3)
}

// ---------- 去重：同 title 多份文件只留一份 ----------
function preferRank(relPath) {
  if (relPath.endsWith('速查记忆.md')) return 0
  if (relPath.includes('功能详解')) return 1
  if (relPath.includes('错题本')) return 2
  if (relPath.includes('常识记忆本')) return 3
  if (relPath.includes('铁律')) return 4
  return 5
}

function dedupe(items) {
  const seen = new Map()
  for (const it of items) {
    const key = it.chunk.title + '|' + it.chunk.filePath.slice(-40)
    const alt = it.chunk.title
    const prev = seen.get(alt)
    if (!prev) { seen.set(alt, it); continue }
    if (preferRank(it.chunk.relPath) < preferRank(prev.chunk.relPath)) seen.set(alt, it)
  }
  return [...seen.values()]
}

/** 文件语料的去重：按块下标（同一文件会有很多块，title 可能撞名，不能按 title 去重）。 */
function dedupeByIdx(items) {
  const seen = new Set()
  const out = []
  for (const it of items) {
    if (seen.has(it.idx)) continue
    seen.add(it.idx)
    out.push(it)
  }
  return out
}

// ---------- 索引持久化 ----------
function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fallback }
}

function loadVecIndex(indexDir, expectDims) {
  const metaPath = path.join(indexDir, 'vec.json')
  const binPath = path.join(indexDir, 'vec.bin')
  try {
    const meta = readJson(metaPath, null)
    if (!meta || meta.version !== INDEX_VERSION || meta.dims !== expectDims) return null
    const buf = fs.readFileSync(binPath)
    if (buf.length !== meta.count * meta.dims * 4) return null
    const vecs = new Float32Array(meta.count * meta.dims)
    for (let i = 0; i < meta.count * meta.dims; i++) vecs[i] = buf.readFloatLE(i * 4)
    return { meta, vecs }
  } catch { return null }
}

function writeVecIndex(indexDir, chunks, vecs, dims, modelStamp) {
  fs.mkdirSync(indexDir, { recursive: true })
  const binPath = path.join(indexDir, 'vec.bin')
  const metaPath = path.join(indexDir, 'vec.json')
  const buf = Buffer.alloc(chunks.length * dims * 4)
  for (let i = 0; i < chunks.length * dims; i++) buf.writeFloatLE(vecs[i], i * 4)
  fs.writeFileSync(binPath, buf)
  fs.writeFileSync(metaPath, JSON.stringify({
    version: INDEX_VERSION, dims, count: chunks.length, modelStamp,
    chunks: chunks.map((c) => ({ relPath: c.relPath, title: c.title, startLine: c.startLine, endLine: c.endLine, hash: c.hash })),
  }, null, 0))
}

/**
 * 把旧缓存按 `relPath|hash` 重排到新 chunks 的顺序，只把没命中的块挑出来等计算。
 *
 * 为什么需要：每写一轮记录，块数就从 3209 变 3211，旧逻辑判「count 不符 → 整库重算」，
 * 于是每轮都要白烧 50 秒 CPU。实测增量复用的命中率是 99%+（新记录只新增几块）。
 *
 * 2026-12-12 补第二道键（`byHash`）：语料根一变，`relPath` 的相对基准就变
 * （`记忆/xx.md` → `xx.md`），路径全对不上但正文一字未改 —— 只按路径匹配等于整片重算。
 */
export function reuseVectors(cached, chunks, dims, modelStamp) {
  const out = new Float32Array(chunks.length * dims)
  if (!cached || cached.meta.modelStamp !== modelStamp) {
    return { out, todo: chunks.map((_, i) => i), reused: 0 }
  }
  const map = new Map()
  // 只按 hash 存的备用表：**语料根一变（relPath 的相对基准就变了）**时，路径必然对不上，
  // 但正文没变、向量也不该重算。2026-12-12 实测：把语料从「整个项目根」收窄到「记忆/」后，
  // 3000+ 块的正文一字未改，却因为 relPath 前缀变了（`记忆/xx.md` → `xx.md`）整片失效。
  const byHash = new Map()
  for (let i = 0; i < cached.meta.count; i++) {
    const c = cached.meta.chunks[i]
    if (c && c.hash) {
      map.set(c.relPath + '|' + c.hash, i)
      if (!byHash.has(c.hash)) byHash.set(c.hash, i)
    }
  }
  const todo = []
  let reused = 0
  for (let i = 0; i < chunks.length; i++) {
    let hit = map.get(chunks[i].relPath + '|' + chunks[i].hash)
    if (hit === undefined && chunks[i].hash) hit = byHash.get(chunks[i].hash)
    if (hit === undefined) { todo.push(i); continue }
    out.set(cached.vecs.subarray(hit * dims, (hit + 1) * dims), i * dims)
    reused++
  }
  return { out, todo, reused }
}

// ---------- 主体 ----------
export function createLocalSearch(options) {
  const {
    rootDir,              // 记忆/ 目录
    pluginDir,            // 项目根（找 models/）
    dataDir,              // 缓存目录
    log = () => {},
    modelIdleMs = RELEASE_IDLE_MS,
    forceCpu = false,     // 诊断/回归可强制走 CPU INT8；生产默认在带 DirectML 的 Windows x64 用 GPU
    ortModule = null,     // 仅测试注入（模拟 DML 会话创建/首次推理失败），生产走动态 import
    gpuDeviceId = 0,
    // 'memory' = 记忆树（Markdown 按标题切块，原行为）；'files' = 工作区文件（按行窗口切块）
    corpusKind = 'memory',
    // 块数上限的测试/诊断覆盖（0 = 用按语料类型取的默认值 MAX_FILE_CHUNKS / MAX_MEMORY_CHUNKS）
    maxChunks = 0,
  } = options
  const FILES_CORPUS = corpusKind === 'files'
  // 文件块更长（一整段代码），向量输入给的空间比 Markdown 块大一点
  const HEAD_CHARS = FILES_CORPUS ? 800 : HEAD_CHARS_FOR_EMBED

  const indexDir = path.join(dataDir, 'search-index')
  const modelDir = path.join(pluginDir, 'models', MODEL_DIR_NAME)
  const onnxInt8Path = path.join(modelDir, 'onnx', CPU_MODEL_FILE_NAME)
  const onnxFp16Path = path.join(modelDir, 'onnx', GPU_MODEL_FILE_NAME)
  // 2026-12-19 真机选型（Ryzen 5 7600 / RX 9070 XT / ORT 1.21）：
  //   · 把现成 INT8 直接丢给 DirectML：合法但更慢（量化算子适配差，48 条样本 338ms vs CPU 八线程 185ms）。
  //   · 官方 Xenova 导出的 FP16 权重交给 DirectML：同批 45ms（batch32），CPU 八线程参考仍 185ms；
  //     单条短查询反而比 CPU INT8 慢几毫秒（GPU 调度开销），但整库补算的吞吐和 CPU 占用明显改善。
  // 主路 = GPU FP16；只在平台/模型不满足或 DML 创建/推理确实失败时退回 CPU INT8，并换 stamp 重算向量。
  // 环境变量 DHC_SEARCH_DEVICE=cpu 可在不卸载模型的情况下强制回 CPU（排查显卡驱动问题）。
  const gpuRequested = !forceCpu && process.env.DHC_SEARCH_DEVICE !== 'cpu'
    && process.platform === 'win32' && process.arch === 'x64' && fs.existsSync(onnxFp16Path)
  let backend = gpuRequested ? 'dml-fp16' : 'cpu-int8'
  let gpuFallbackReason = ''

  let chunks = null
  let lexInv = null
  let vecs = null
  let vecStamp = ''
  let dims = 0
  let session = null
  let ort = null          // onnxruntime 模块：只 import 一次，encode 每批都直接用它
  let tokenizer = null
  let idleTimer = null
  // 2026-12-31 崩溃回归：idle 计时器在长推理中途到点，会把正在用的 onnx session 从脚下释放
  // （run 抛 Session already disposed），而 encode 的兜底又对已释放会话调异步 release()
  // → 那次 rejection 没人接 → Node 24 unhandled rejection → host exit(1)。
  // activeEncodes 表示「正在推理」：这期间 idle 到点不算闲置（重新计时），不许释放会话。
  let activeEncodes = 0
  let building = null
  let vectorBuilding = null
  let buildProgress = null  // {done,total,t0} = 建库进度，只为查询侧估 ETA（拿不到就 null）
  let ready = false
  let degraded = ''       // 非空 = 降级原因
  let corpusCapped = false // 2026-12-31：语料超过块数上限、只索引了前 corpusCap 块
  let corpusCap = 0
  let coveredFiles = null // 2027-01-01：进了语料索引的 relPath 集合（给文件搜索判断「限定范围是否被封顶漏掉」）

  // onnxruntime 的 release() 是异步的（返回 Promise）：已释放的会话再 release 时，异常在 Promise 里，
  // 同步 try/catch 接不到。必须连 thenable 的 rejection 一起吞（只用于「释放」这种尽力而为的动作）。
  function safeRelease(s) {
    try {
      const p = s?.release?.()
      if (p && typeof p.then === 'function') p.then(() => {}, () => {})
    } catch {}
  }

  function releaseSession() {
    if (session) {
      const s = session
      session = null
      safeRelease(s)
      log('[local-search] onnx session 已释放（闲置）')
    }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
  }

  function touchIdle() {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (activeEncodes > 0) { touchIdle(); return }   // 正在推理 ≠ 闲置：作废这次到点，重新计时
      releaseSession()
    }, modelIdleMs)
    idleTimer.unref?.()
  }

  async function ensureSession() {
    if (session) { touchIdle(); return session }
    // ⚠️ `ort` 必须是闭包变量、只能 import 一次：它曾被写成 ensureSession 内的局部 let，
    // 而 encode 的每批循环里又各自 `await import('onnxruntime-node')`（3300 块 = 413 批 × 3 次 = 1239 次）。
    // 实测那点多出来的开销约 4ms/块 —— 整库累积就是 15 秒，白白浪费。
    if (!ort) {
      try {
        ort = ortModule || await import('onnxruntime-node')
      } catch (e) {
        degraded = '未安装 onnxruntime-node，退回纯词法'
        return null
      }
    }
    const tokPath = path.join(modelDir, 'tokenizer.json')
    if (!fs.existsSync(onnxInt8Path) || !fs.existsSync(tokPath)) {
      degraded = '未找到本地模型（models/' + MODEL_DIR_NAME + '/），退回纯词法'
      return null
    }
    const cfg = readJson(path.join(modelDir, 'config.json'), {})
    dims = cfg.hidden_size ?? 512
    tokenizer = makeTokenizer(readJson(tokPath, { model: { vocab: {} } }))
    const describe = (e) => ((e && e.message) || String(e)).replace(/\s+/g, ' ').slice(0, 240)
    // ── 主路：DirectML + FP16 权重 ────────────────────────────────────────
    if (backend === 'dml-fp16') {
      if (!fs.existsSync(onnxFp16Path)) {
        gpuFallbackReason = 'FP16 权重缺失'
        backend = 'cpu-int8'
        log('[local-search] GPU 权重缺失，降级 CPU INT8')
      } else {
        try {
          session = await ort.InferenceSession.create(onnxFp16Path, { executionProviders: [{ name: 'dml', deviceId: gpuDeviceId }] })
          touchIdle()
          log(`[local-search] onnx session 已创建 backend=dml-fp16 provider=directml executionProvider=dml deviceId=${gpuDeviceId} model=${GPU_MODEL_FILE_NAME}`)
          return session
        } catch (e) {
          gpuFallbackReason = describe(e)
          backend = 'cpu-int8'
          log(`[local-search] GPU 会话创建失败，降级 CPU INT8：${gpuFallbackReason}`)
        }
      }
    }
    // ── 回退：CPU INT8，保持 2026-12-12 调好的八线程 ──────────────────────
    try {
      session = await ort.InferenceSession.create(onnxInt8Path, { intraOpNumThreads: 8 })
      touchIdle()
      log(`[local-search] onnx session 已创建 backend=cpu-int8 provider=cpu intraOpThreads=8 model=${CPU_MODEL_FILE_NAME}`)
      return session
    } catch (e) {
      degraded = '向量模型加载失败：' + describe(e)
      log('[local-search] ' + degraded)
      return null
    }
  }

  // 真正的张量推理循环。外层 encode 负责 GPU 首跑失败时换 CPU 会话重算这一整批；不能把半批 GPU 输出交出去。
  async function encodeWithInner(s, texts, onProgress) {
    // CPU INT8 的实测最优仍是 8（大 batch 被长短不一的 padding 拖慢）；GPU FP16 的瓶颈是每批调度开销：
    // 48 条真实语料取样，DML batch4/8/16/32 分别 155.6/85.0/59.1/45.7ms；batch32 最优，48 更大略回升。
    // 回退到 CPU 后这里按当前 backend 自动取 8；不把 GPU 口味套给 CPU。
    const batch = backend === 'dml-fp16' ? 32 : 8
    const out = new Float32Array(texts.length * dims)
    // **按长度分桶**（2026-12-12）：块长度极不均匀（一条 600 字正文 vs 一条只有标题），
    // 不分桶时 `len = max(...seqs)` 把整批都补到最长那条 —— 短块陪着空转。
    // 排序只改"哪几条一起算"，每条结果按 `idx[r]` 写回自己的下标，与顺序无关。
    // 正确性由 test/local-search-encode-bucket.mjs 用「逐位相等」守住（不是只看不报错）。
    const order = Array.from({ length: texts.length }, (_, k) => k)
      .sort((a, b) => texts[a].length - texts[b].length)
    for (let i = 0; i < order.length; i += batch) {
      const idx = order.slice(i, i + batch)
      if (onProgress) onProgress(Math.min(i + idx.length, order.length), order.length)
      const group = idx.map((k) => texts[k])
      const seqs = group.map((t) => tokenizer.encode(t))
      const len = Math.max(1, ...seqs.map((x) => x.length))
      const n = group.length
      const ids = new BigInt64Array(n * len)
      const mask = new BigInt64Array(n * len)
      const tt = new BigInt64Array(n * len)
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < len; c++) {
          const v = c < seqs[r].length ? seqs[r][c] : null
          const hasId = Number.isInteger(v)
          ids[r * len + c] = hasId ? BigInt(v) : 0n
          mask[r * len + c] = hasId ? 1n : 0n
        }
      }
      const res = await s.run({
        input_ids: new ort.Tensor('int64', ids, [n, len]),
        attention_mask: new ort.Tensor('int64', mask, [n, len]),
        token_type_ids: new ort.Tensor('int64', tt, [n, len]),
      })
      const key = s.outputNames[0]
      const d = res[key].dims[2]
      // ⚠️ 输出是 [batch, seq, hidden]（实测 dims=[1,512,512]），**不是** [batch, hidden]。
      // 旧写法 `data[r*d+k]` 只在 n=1 时对：batch=8 时第 1 条拿到的是**第 0 条的第 1 个 token**，
      // 第 2 条拿到第 0 条第 2 个 token…… 整库除了每批第一条，向量全是错位的
      //（2026-12-12 查「分桶一致性」时抓出来的 —— 比"建库慢"严重得多）。
      const seqOut = res[key].dims[1]
      for (let r = 0; r < n; r++) {
        let norm = 0
        const base = idx[r] * dims
        const src = r * seqOut * d   // 这一条的第 0 个 token（CLS）
        for (let k = 0; k < dims; k++) {
          out[base + k] = res[key].data[src + k]
          norm += out[base + k] * out[base + k]
        }
        norm = Math.sqrt(norm) || 1
        for (let k = 0; k < dims; k++) out[base + k] /= norm
      }
    }
    touchIdle()
    return out
  }

  // 包一层在途计数：推理期间 idle 计时器到点只重新计时，不释放会话（见 activeEncodes 注释）。
  async function encodeWith(s, texts, onProgress) {
    activeEncodes += 1
    try { return await encodeWithInner(s, texts, onProgress) } finally { activeEncodes -= 1 }
  }

  /**
   * GPU 运行时也可能在创建成功之后失效（驱动更新、设备被移除、显存不足）。此时：
   *   释放坏会话 → 标记后端实际已切到 CPU → 同一批文本从头用 CPU INT8 重算 → 最大化保正确。
   * 上层 buildVectors 会发现 stamp 变了，丢弃按旧后端复用的向量并整体按 CPU 重建，绝不混合空间。
   */
  async function encode(texts, onProgress) {
    let s = await ensureSession()
    if (!s) return null
    if (backend === 'dml-fp16') {
      try {
        return await encodeWith(s, texts, onProgress)
      } catch (e) {
        const why = ((e && e.message) || String(e)).replace(/\s+/g, ' ').slice(0, 240)
        gpuFallbackReason = '推理失败：' + why
        safeRelease(s)
        if (session === s) session = null
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
        backend = 'cpu-int8'
        log(`[local-search] GPU 推理失败，降级 CPU INT8 重算：${why}`)
        s = await ensureSession()
        if (!s) return null
      }
    }
    try {
      return await encodeWith(s, texts, onProgress)
    } catch (e) {
      degraded = '向量推理失败：' + ((e && e.message) || String(e)).replace(/\s+/g, ' ').slice(0, 240)
      log('[local-search] ' + degraded)
      return null
    }
  }

  /** 建索引：先在毫秒级把词法挂上（查询立刻可用），向量在后台补，绝不阻塞首次查询 */
  async function build(reason = '') {
    if (building) return building
    building = (async () => {
      const t0 = Date.now()
      let walkedFiles = FILES_CORPUS ? walkCodeFiles(rootDir) : walkMarkdown(rootDir)
      // 2027-01-01 真机：语料封顶按路径字典序取前 12000 块 ⇒ 神临工作区先把 `_scan/` `_tmp/` `_scan/decomp`
      // 等旧转储 1336 个文件吃满，真正在改的 source/src 一个块都没进语义索引（215 次 scope=files 查询
      // 全部「仅模型 0」）。排序改三层（仍是确定性，同一文件集下稳定）：
      //   0 档 = 源码目录（src/lib/app/pkg/...）里的文件 —— 最有用，优先；
      //   1 档 = 其它普通目录；
      //   2 档 = 备份/临时/转储类目录（_ 开头、含 备份/归档/反编译/decomp/scan）—— 排最后。
      // 同档内按 mtime 降序（最近改的优先）；再按原路径序。
      // 实测神临工作区：source/src 549 个文件全进 12000 块（旧实现 0 个）。只调顺序，不删任何文件。
      if (FILES_CORPUS && walkedFiles.length > 1) {
        const CODE_DIRS = new Set(['src', 'lib', 'app', 'pkg', 'internal', 'cmd', 'include', 'source', 'modules', 'packages'])
        const tierOf = (rel) => {
          const segs = rel.toLowerCase().split('/').slice(0, -1)
          const junk = segs.some((s) => s.startsWith('_') || /备份|归档|反编译|^decomp|scan/.test(s))
          if (junk) return 2
          return segs.some((s) => CODE_DIRS.has(s)) ? 0 : 1
        }
        const stamped = walkedFiles.map((f, i) => {
          const rel = path.relative(rootDir, f).split(path.sep).join('/')
          let m = 0
          try { m = fs.statSync(f).mtimeMs } catch { m = 0 }
          return { f, i, m, tier: tierOf(rel) }
        })
        stamped.sort((a, b) => (a.tier - b.tier) || (b.m - a.m) || (a.i - b.i))
        walkedFiles = stamped.map((x) => x.f)
      }
      // 2026-12-31：语料封顶——逐文件切块、够数就停（不再把 25~35 万块一次全部造出来）。
      const cap = maxChunks > 0 ? maxChunks : (FILES_CORPUS ? MAX_FILE_CHUNKS : MAX_MEMORY_CHUNKS)
      corpusCap = cap
      const all = []
      let capped = false
      for (const f of walkedFiles) {
        const cs = (FILES_CORPUS ? splitCodeChunks : splitChunks)(
          f, path.relative(rootDir, f).split(path.sep).join('/'))
        for (const c of cs) {
          if (all.length >= cap) { capped = true; break }
          all.push(c)
        }
        if (capped) break
      }
      chunks = all
      corpusCapped = capped
      coveredFiles = new Set(all.map((c) => c.relPath))
      lexInv = buildLexical(chunks)
      const lexMs = Date.now() - t0
      ready = true
      log(`[local-search] 词法索引就绪 ${chunks.length} 块 / ${lexMs}ms${reason ? ' (' + reason + ')' : ''}`
        + (capped ? ` ⚠ 语料封顶：源码目录优先＋最近修改优先只取前 ${cap} 块（工作区语料更多，未全部索引）` : ''))
      // 缓存**同步**装上：读一个 6.5 MB 的索引文件只要几十毫秒，等它值得——
      // 这样第二次起第一次查询就是 hybrid，不会白白退化成纯词法。
      const cached = loadVecIndex(indexDir, 512)
      let todoCount = 0
      if (cached) {
        const stampNow = modelStampOf()
        const r = reuseVectors(cached, chunks, cached.meta.dims, stampNow)
        todoCount = r.todo.length
        if (!todoCount) {
          dims = cached.meta.dims
          vecs = r.out
          vecStamp = stampNow
          log(`[local-search] 向量索引命中缓存（${r.reused}/${chunks.length} 块复用）`)
        } else {
          log(`[local-search] 向量索引可复用 ${r.reused}/${chunks.length} 块，其余 ${r.todo.length} 块待补算`)
        }
      }
      // 缺的块少（每轮新增的记录通常就几十块，实测补算 76ms）→ **同步**补算完再返回，
      // 这样第一次查询就是 hybrid；缺得多（首次安装整库 50+ 秒）才丢后台，别让查询干等。
      if (!vecs) {
        if (cached && todoCount > 0 && todoCount <= INLINE_TODO_MAX) await buildVectors(cached)
        else void buildVectors(cached).catch((e) => {
          degraded = '向量建库失败：' + ((e && e.message) || e)
          log('[local-search] ' + degraded)
        })
      }
    })()
    try { return await building } finally { building = null }
  }

  /** 向量索引（后台）：能复用就复用，只补算新增块 */
  async function buildVectors(preloaded) {
    if (vectorBuilding) return vectorBuilding
    vectorBuilding = (async () => {
      if (vecs) return
      // 最多两轮足够：计划 GPU → 创建或首跑失败切 CPU（只降不升）。第三轮仅作异常保险。
      for (let pass = 1; pass <= 3; pass += 1) {
        let stamp = modelStampOf()
        // build() 刚读过缓存 → 直接传进来复用，别把整份 vec.json/vec.bin 读第二遍（大语料时是成倍内存尖峰）。
        const cached = preloaded !== undefined ? preloaded : loadVecIndex(indexDir, 512)
        preloaded = undefined
        const dimsWant = cached ? cached.meta.dims : 512
        const r = reuseVectors(cached, chunks, dimsWant, stamp)
        const t2 = Date.now()
        if (!r.todo.length) {
          dims = dimsWant
          vecs = r.out
          vecStamp = stamp
          log(`[local-search] 向量索引全部复用 ${chunks.length} 块 backend=${backend}`)
          return
        }
        const texts = r.todo.map((i) => (chunks[i].title + '\n' + chunks[i].text).slice(0, HEAD_CHARS))
        // 进度只为了**查询侧估 ETA**（见 L5xx 的「还差几秒就等」）：拿不到进度时
        // 查询只能二选一（干等整库 / 立刻给词法），两者都浪费。done/t0 每批更新，
        // total 用本次要新算的块数（复用块不用算，不算进分母）。
        buildProgress = { done: 0, total: texts.length, t0: Date.now() }
        const emb = await encode(texts, (done, total) => {
          buildProgress = { done, total, t0: buildProgress ? buildProgress.t0 : Date.now() }
        })
        if (!emb) { log('[local-search] 向量不可用：' + degraded); return }
        // GPU 在计算中失败时 encode 已重新用 CPU 算出完整结果，但这里 r.reused 可能来自 GPU 缓存：
        // 不能把两个模型的向量拼起来。检测实际后端 stamp 已变 → 整轮作废，按 CPU stamp 重来。
        if (modelStampOf() !== stamp) {
          const actualStamp = modelStampOf()
          if (r.reused === 0) {
            // 本轮没有任何旧后端向量参与复用，emb 已是回退后的 CPU 从零算出的完整结果 → 直接按实际 stamp 落盘，别白算第二遍。
            log(`[local-search] 推理后端在计算中切换（${stamp.split(':')[0]} → ${actualStamp.split(':')[0]}）；本轮复用 0 块，直接采用完整 CPU 结果`)
            stamp = actualStamp
          } else {
            vecs = null
            vecStamp = ''
            log(`[local-search] 推理后端在计算中切换（${stamp.split(':')[0]} → ${actualStamp.split(':')[0]}），丢弃 ${r.reused} 块旧后端复用向量并按 CPU 重算`)
            continue
          }
        }
        const d = emb.length / r.todo.length
        if (!Number.isInteger(d) || d <= 0) { log('[local-search] 向量维度异常，放弃本次'); return }
        dims = d
        // 维度与缓存不一致（换模型/换量化档）→ 缓存那份没法用，整库重算
        if (cached && d !== dimsWant) {
          log(`[local-search] 维度 ${dimsWant} → ${d}，缓存作废，整库重算`)
          const full = new Float32Array(chunks.length * d)
          const allEmb = r.reused ? await encode(chunks.map((c) => (c.title + '\n' + c.text).slice(0, HEAD_CHARS))) : emb
          if (!allEmb) return
          if (modelStampOf() !== stamp) { vecs = null; vecStamp = ''; continue }
          vecs = allEmb.length === chunks.length * d ? allEmb : full
          vecStamp = stamp
          writeVecIndex(indexDir, chunks, vecs, d, stamp)
          log(`[local-search] 整库向量已重算 ${chunks.length} 块 / ${Date.now() - t2}ms backend=${backend}`)
          return
        }
        for (let k = 0; k < r.todo.length; k++) {
          r.out.set(emb.subarray(k * d, (k + 1) * d), r.todo[k] * d)
        }
        vecs = r.out
        vecStamp = stamp
        writeVecIndex(indexDir, chunks, vecs, dims, stamp)
        log(`[local-search] 向量索引补齐：复用 ${r.reused} 块 + 新算 ${r.todo.length} 块 / ${Date.now() - t2}ms backend=${backend}`)
        return
      }
      throw new Error('推理后端在向量重建期间反复切换')
    })()
    // 后台建库**绝不能把异常抛出去**：调用侧是 `void buildVectors()`，
    // 未处理的 rejection 在 Node 24 下直接让 host 进程 exit(1)
    // （2026-12-12 那次崩溃的放大环节）。失败只降级成纯词法。
    try { return await vectorBuilding }
    catch (e) {
      degraded = '向量建库失败：' + ((e && e.message) || e)
      log('[local-search] ' + degraded)
      return null
    } finally { vectorBuilding = null; buildProgress = null }
  }

  function modelStampOf() {
    // stamp 标识“生成这些向量时用的权重/精度/执行后端”。FP16 GPU 与 INT8 CPU 即使同属 bge-small
    // 也不是同一张向量空间，必须在缓存复用前区分；实际回退后 backend 已改，下一次调用即得 CPU stamp。
    const gpu = backend === 'dml-fp16'
    try {
      const st = fs.statSync(gpu ? onnxFp16Path : onnxInt8Path)
      return `${gpu ? 'gpu-fp16' : 'cpu-int8'}:${st.size}:${Math.floor(st.mtimeMs)}`
    } catch { return `${gpu ? 'gpu-fp16' : 'cpu-int8'}:none` }
  }

  /** 混合检索：词法 + 向量一起跑，合并标注 */
  function estimateEtaMs() {
    return etaMsFrom(buildProgress, Date.now())
  }

  async function search(query, opts = {}) {
    const limit = opts.limit ?? DEFAULT_LIMIT
    const q = String(query ?? '').trim()
    if (!q) return { mode: 'empty', lexical: [], semantic: [], double: [], limited: false, note: '' }
    if (!ready) await build('首次查询')

    // 向量正在后台建 → **按 ETA 决定等不等**（2026-12-12 第二轮定案，取代「固定等 1.5 秒」）。
    // 用户原话「用提速过后的查询，没必要不等」= 要完整结果；但真机整库要 92 秒，
    // 无脑死等等于刚启动就白等一分半。所以：**还差几秒就等，差得远就先给词法并说明差多少**。
    // 两者都不浪费：库通常在启动后 90 秒内就建完，绝大多数查询根本走不到这个分支。
    let waitedMs = 0
    let etaSec = 0
    if (!vecs && vectorBuilding && degraded === '') {
      const etaMs = estimateEtaMs()
      // etaMs=Infinity 表示连首批都没算完（刚起步）——别把它算成 "还差约 Infinity 秒"。
      etaSec = Number.isFinite(etaMs) ? Math.round(etaMs / 1000) : 0
      // etaMs 为 Infinity = 还没报过进度（首批都没算完），只能按"差得远"处理
      if (etaMs <= VECTOR_ETA_WAIT_MS) {
        const t0 = Date.now()
        try {
          await Promise.race([
            vectorBuilding,
            new Promise((r) => {
              // 估值可能偏低：给 1.5 倍余量 + 2 秒，保证"快建完了就真等到"
              const tm = setTimeout(r, etaMs * 1.5 + 2000)
              tm.unref?.()
            }),
          ])
        } catch { /* 建库失败另有 degraded 文案，这里不吞结论 */ }
        waitedMs = Date.now() - t0
        if (vecs) log(`[local-search] 本次查询按 ETA(约${etaSec}s)等了 ${waitedMs}ms，已给 hybrid`)
      }
    }

    const lex = lexicalSearch(lexInv, chunks, q, limit)
    let sem = []
    let note = ''
    if (vecs && vecs.length) {
      let qv = await encode(['为这个句子生成表示以用于检索相关文章：' + q])
      // 最常见场景：本次从盘上复用的是 GPU FP16 向量，但闲置后重建会话时 DML 失效，encode 已切到 CPU INT8。
      // 查询向量与库向量来自不同后端时点积没有意义 → 当场作废，按实际 CPU stamp 同步重建后再算。
      if (qv && modelStampOf() !== vecStamp) {
        log(`[local-search] 向量库后端 ${vecStamp ? vecStamp.split(':')[0] : '未知'} 与当前推理 ${modelStampOf().split(':')[0]} 不一致，作废并重建`)
        vecs = null
        vecStamp = ''
        await buildVectors()
        if (!(vecs && vecs.length)) qv = null
      }
      if (qv) {
        const scored = []
        for (let i = 0; i < chunks.length; i++) {
          let s = 0
          const base = i * dims
          for (let k = 0; k < dims; k++) s += qv[k] * vecs[base + k]
          scored.push({ idx: i, score: s })
        }
        scored.sort((a, b) => b.score - a.score)
        // 池子必须是**全部块**，不能只取 top N：真机实测，词法命中的块大量排在
        // 语义第 41/52 甚至 64 名之外，只取 top 会让"双重命中"恒为 0。
        // 代价可忽略：3200 块 × 512 维的全量点积实测不到 5ms。
        sem = scored
      } else {
        // qv 为 null = 向量这一路没能跑起来（缺模型／缺依赖）。必须说出来，
        // 否则调用方只会看到一个"看起来正常"的纯词法结果，以为语义也跑了。
        note = degraded || '向量这一路本次不可用，只给了词法结果'
      }
    } else if (vectorBuilding) {
      // 走到这里 = 上面按 ETA 判过「差得远，不值得等」。必须把"差多少"说出来：
      // 一句"还在建"模型没法判断要不要重查，给个秒数它就能自己决定。
      const rest = etaSec > 0 ? `还差约 ${etaSec} 秒` : '刚起步，还差几十秒'
      note = waitedMs > 0
        ? `向量索引还在后台建（${rest}），等满了 ${Math.round(waitedMs / 1000)} 秒仍未完成，本次只给词法结果`
        : `向量索引还在后台建（${rest}），本次只给词法结果；想拿完整结果可在约 ${etaSec > 0 ? etaSec : 60} 秒后再查一次`
    } else if (degraded) {
      note = degraded
    }
    const noteBase = note
    let capNote = ''
    if (corpusCapped) {
      capNote = `语料超过块数上限（${corpusCap} 块），源码目录优先＋最近修改优先只收录前 ${corpusCap} 块——没进索引的文件语义搜不到，结果可能不全（词法命中不受影响）`
      note = note ? `${note}；${capNote}` : capNote
    }

    const lexSet = new Set(lex.map((x) => x.idx))
    const semSet = new Set(sem.filter((x) => x.score >= SEM_MIN).map((x) => x.idx))

    const mapped = (list, tag) => list.map((x) => ({
      tag, score: x.score, idx: x.idx,
      chunk: chunks[x.idx],
    }))
    const lexItems = mapped(lex.slice(0, limit * 2), 'lexical')
    const semItems = mapped(sem.filter((x) => x.score >= SEM_MIN).slice(0, limit * 2), 'semantic')

    // 合并：双重命中排在前面
    const rawMerged = [
      ...lexItems.map((it) => (semSet.has(it.idx) ? { ...it, tag: 'double' } : it)),
      ...semItems.map((it) => (lexSet.has(it.idx) ? { ...it, tag: 'double' } : it)),
    ]
    // 文件语料按块去重（一个文件很多块，title 会撞）；记忆树照旧按 title 去重（压掉留档副本）。
    const merged = FILES_CORPUS ? dedupeByIdx(rawMerged) : dedupe(rawMerged)
    merged.sort((a, b) => {
      const rank = { double: 0, lexical: 1, semantic: 2 }
      if (rank[a.tag] !== rank[b.tag]) return rank[a.tag] - rank[b.tag]
      return b.score - a.score
    })
    const cap = limit * 2
    const out = {
      mode: sem.length ? 'hybrid' : 'lexical-only',
      note,
      noteBase,
      capNote,
      capped: corpusCapped,
      cap: corpusCap,
      coveredFiles,
      double: merged.filter((m) => m.tag === 'double').slice(0, cap),
      lexical: merged.filter((m) => m.tag === 'lexical').slice(0, cap),
      semantic: merged.filter((m) => m.tag === 'semantic').slice(0, cap),
      limited: merged.length > cap,
      total: merged.length,
      ms: Date.now() - (search._t0 ?? Date.now()),
    }
    if (opts.debug) {
      // 排查用：词法各命中块在语义排序里究竟排第几、拿多少分
      out.debug = {
        semMin: SEM_MIN,
        semTop: sem.slice(0, 10).map((x, i) => ({ rank: i + 1, score: +x.score.toFixed(4), title: chunks[x.idx].title.slice(0, 40) })),
        lexDetail: lex.map((x) => {
          const inSem = sem.find((s) => s.idx === x.idx)
          return { title: chunks[x.idx].title.slice(0, 40), lexScore: +x.score.toFixed(3), semScore: inSem ? +inSem.score.toFixed(4) : null, semRank: inSem ? sem.indexOf(inSem) + 1 : null }
        }),
      }
    }
    return out
  }

  function status() {
    return {
      ready, degraded,
      vectorReady: !!(vecs && vecs.length),
      vectorBuilding: !!vectorBuilding,
      chunks: chunks ? chunks.length : 0,
      capped: corpusCapped,
      cap: corpusCap,
      session: session ? 'alive' : 'released',
      vecBytes: vecs ? vecs.length * 4 : 0,
      modelDirExists: fs.existsSync(path.join(modelDir, 'onnx', 'model_int8.onnx')),
      fp16ModelExists: fs.existsSync(onnxFp16Path),
      backend,
      provider: backend === 'dml-fp16' ? 'directml' : 'cpu',
      gpuFallbackReason,
      vectorBackend: vecStamp ? vecStamp.split(':')[0] : '',
      indexDir,
    }
  }

  function dispose() {
    releaseSession()
  }

  /** 诊断用：把最近一次 search 的原始分数摊开（只在排查"双重命中恒为 0"时用）。 */
  function explain(query, opts = {}) {
    return { chunks: chunks ? chunks.length : 0, dims }
  }

  /**
   * 预热（2026-12-12 用户提议「dsh 启动的时候自动开始建」）。
   *
   * 现在 build 是**懒的**：`retrievalService()` 在第一次工具调用时才创建引擎（apply.js:9403），
   * 所以从 DSH 启动到第一次搜索之间，索引一点没建 —— 需要整库重建时（换模型/升版本/首次安装），
   * 这段就白白浪费了。warm() 让插件在启动/会话进场时就把 build 跑起来。
   *
   * 成本：缓存完好时 500ms（读 6.4MB 索引 + 比对 hash），几乎为零；
   *      需要补算几十块时约 130ms（同步）；需要整库重建时 35~92 秒（要不要等由 waitForFullBuild 定）。
   * 幂等：内部走 build() 的 `building` 单例与 buildVectors() 的 `vectorBuilding` 单例，
   *      与并发查询共用同一次建库，不会重复算。
   *
   * `waitForFullBuild` 的两个用法（2026-12-12 才分开，之前只有"一律等"）：
   *   · 会话预热传 true —— 用户马上要用，等完才谈得上"提前建好"。
   *   · 启动预热传 false —— 启动时**不知道用户会打开哪个项目**，万一预热的是别的项目的根，
   *     等它整库重建 92 秒纯属白烧 CPU。这种只读缓存、几分之一秒就回。
   */
  async function warm(opts = {}) {
    const waitForFullBuild = opts.waitForFullBuild !== false
    const t0 = Date.now()
    await build('warm')
    // 预热的意义就是"提前把慢的那段做完"。build() 在整库场景是**丢后台**的，
    // 不在这里等它，warm 返回时向量还没好 —— 用户第一句话照样撞在建库窗口里，
    // 等于白预热（第一版就是这么漏的，被 test/local-search-warm.mjs ② 抓出来）。
    // 没人等 warm 的返回值（调用侧是 `void ...warm()`），所以这里阻塞到建完是安全的。
    if (!vecs && degraded === '' && waitForFullBuild) await buildVectors()
    const st = status()
    log(`[local-search] 预热完成 ${Date.now() - t0}ms chunks=${st.chunks} vectorReady=${st.vectorReady} building=${st.vectorBuilding} backend=${st.backend} provider=${st.provider}${st.gpuFallbackReason ? ' gpuFallback=' + st.gpuFallbackReason : ''}`)
    return st
  }

  return { build, search, status, dispose, ensureSession, explain, warm }
}

export default { createLocalSearch }
