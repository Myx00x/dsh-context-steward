/**
 * 工作区文件搜索（2026-12-29 用户定：把 DSH 原生的搜索工具融进 `quick_ref_read`）。
 *
 * 为什么要它：
 *   turn 556 开头的 grep 调用把折叠占位当参数抄了出来（`{"__folded":"455 字"}`）——
 *   用户问「为什么不用我们的专属工具」。答案是：我们的 quick_ref_read 只索引**记忆树**
 *   （`记忆/`），不搜项目代码，所以模型只能用宿主的 `grep`。
 *   用户口径：那把原生搜索也融进来，文件内容搜索也走本插件，原生 `grep` 隐藏。
 *
 * 两路：
 *   ① 词法：按行做正则/字面匹配（等价于原来的 grep：给行号、给行文本）；
 *   ② 语义：工作区文件按行窗口切块 → 本地小向量模型（bge-small-zh）——与记忆树同一套。
 *   结果分三组（`double` 两路都中 / `lexical` 仅词法 / `semantic` 仅模型），每条只出现一次。
 *
 * 索引与记忆树**分片隔离**：分片键是 `sha1('files|' + 工作区根)`，不与记忆语料打架。
 */
import { readFileSync, statSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { createLocalSearch, walkCodeFiles } from './local-search.js'
import { shardKey, defaultDataDir, pluginRootOf } from './retrieval.js'

const toPosix = (p) => String(p).split('\\').join('/')

/**
 * 一个文件名 glob → RegExp（`*`、`**`、`?`、`{a,b}`）。
 * 没有 `/` 的 glob 只匹配基名（与 ripgrep 的 --glob 行为一致），有 `/` 的匹配相对路径。
 */
export function globToRegExp(glob) {
  const g = String(glob ?? '').trim()
  if (g === '') return null
  let out = ''
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i]
    if (c === '*') {
      if (g[i + 1] === '*') { out += '.*'; i += 1 } else out += '[^/]*'
      continue
    }
    if (c === '?') { out += '[^/]'; continue }
    if (c === '{') {
      const end = g.indexOf('}', i)
      if (end > i) {
        const alts = g.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$|()[\]\\*?]/g, '\\$&'))
        out += '(?:' + alts.join('|') + ')'
        i = end
        continue
      }
    }
    out += c.replace(/[.+^$|()[\]\\{}]/g, '\\$&')
  }
  return new RegExp('^' + out + '$', 'i')
}

/**
 * 把查询串变成"这一行算不算命中"的判据。
 *
 *  · 像正则（含 | ( ) [ ] { } ^ $ * + ? \ 之一）且能编译 → 当正则用（grep 的老用法）；
 *  · 其余按空白切词，**每个词都要出现**（不分大小写）——自然语言式查询（"折叠 占位"）也能用。
 */
export function makeLineMatcher(query) {
  const q = String(query ?? '').trim()
  if (q === '') return null
  if (/[|()[\]{}^$*+?\\]/.test(q)) {
    try {
      const re = new RegExp(q)
      return (line) => re.test(line)
    } catch { /* 正则写坏了当字面词用 */ }
  }
  const terms = q.split(/\s+/).filter((t) => t !== '').map((t) => t.toLowerCase())
  if (terms.length === 0) return null
  return (line) => {
    const l = line.toLowerCase()
    return terms.every((t) => l.includes(t))
  }
}

/** path 参数 → 相对工作区的目录前缀；越界时 err 非空。 */
export function resolveScope(rootDir, pathArg) {
  if (typeof pathArg !== 'string' || pathArg.trim() === '') return { scopeRel: '', err: '' }
  const abs = isAbsolute(pathArg) ? pathArg : join(rootDir, pathArg)
  const rel = toPosix(relative(rootDir, abs)).replace(/^\.\//, '')
  if (rel.startsWith('..')) return { scopeRel: '', err: `path 在工作区外：${pathArg}` }
  return { scopeRel: rel === '.' ? '' : rel.replace(/\/+$/, ''), err: '' }
}

/** include 参数 → 文件名测试器（没有 `/` 的 glob 只配基名，与 ripgrep --glob 一致）。 */
export function makeIncludeTester(include) {
  const incRe = typeof include === 'string' && include.trim() !== '' ? globToRegExp(include) : null
  const hasSlash = typeof include === 'string' && include.includes('/')
  return (rel) => {
    if (!incRe) return true
    const base = rel.slice(rel.lastIndexOf('/') + 1)
    return incRe.test(hasSlash ? rel : base)
  }
}

/**
 * 词法这一路：按行匹配（原 grep 的替身）。
 *
 * @returns {{matches: Array<{path:string,line:number,text:string}>, filesScanned:number, truncated:boolean, note:string}}
 */
export function grepFiles(rootDir, query, { path: pathArg = '', include = '', maxMatches = 80 } = {}) {
  const matcher = makeLineMatcher(query)
  if (!matcher) return { matches: [], filesScanned: 0, truncated: false, note: '查询为空' }
  if (typeof rootDir !== 'string' || rootDir === '') return { matches: [], filesScanned: 0, truncated: false, note: '拿不到工作区目录' }

  const scope = resolveScope(rootDir, pathArg)
  if (scope.err !== '') return { matches: [], filesScanned: 0, truncated: false, note: scope.err }
  const scopeRel = scope.scopeRel
  const takeFile = makeIncludeTester(include)

  const files = walkCodeFiles(rootDir)
  const matches = []
  let filesScanned = 0
  let truncated = false
  for (const f of files) {
    const rel = toPosix(relative(rootDir, f))
    if (scopeRel !== '' && rel !== scopeRel && !rel.startsWith(scopeRel + '/')) continue
    if (!takeFile(rel)) continue
    let raw
    try { raw = readFileSync(f, 'utf8') } catch { continue }
    filesScanned += 1
    const lines = raw.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      if (!matcher(lines[i])) continue
      matches.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 240) })
      if (matches.length >= maxMatches) { truncated = true; break }
    }
    if (truncated) break
  }
  return { matches, filesScanned, truncated, note: '' }
}

/**
 * 文件搜索服务：一个工作区根一个引擎（分片隔离），词法（grepFiles）＋语义（小向量模型）。
 *
 * 返回：三组（double / lexical / semantic）——每条只出现一次：
 *   · double   行级词法命中落在某个语义块的行范围内（两路都中）
 *   · lexical  只有字面命中
 *   · semantic 只有语义块命中（没有字面命中）
 */
export function createFileSearchService({
  dataDir = defaultDataDir(),
  pluginDir = pluginRootOf(),
  log = () => {},
  lsFactory = createLocalSearch,
} = {}) {
  const engines = new Map()

  const engineFor = (root) => {
    const key = String(root ?? '').toLowerCase()
    const hit = engines.get(key)
    if (hit) return hit
    const shard = shardKey('files|' + key)
    const engine = lsFactory({
      rootDir: root,
      pluginDir,
      dataDir: join(dataDir, shard),
      log,
      corpusKind: 'files',
    })
    engines.set(key, engine)
    return engine
  }

  async function search(root, query, { path: pathArg = '', include = '', limit = 8, maxMatches = 80 } = {}) {
    const q = String(query ?? '').trim()
    if (q === '') return { hits: [], semantic: [], note: '查询为空', mode: '', total: 0 }
    const grep = grepFiles(root, q, { path: pathArg, include, maxMatches })
    let sem = null
    let note = grep.note
    try {
      sem = await engineFor(root).search(q, { limit })
      if (sem && typeof sem.note === 'string' && sem.note !== '') note = note ? `${note}；${sem.note}` : sem.note
    } catch (e) {
      const msg = '语义这一路出错（只给了词法结果）：' + String((e && e.message) || e).slice(0, 160)
      note = note ? `${note}；${msg}` : msg
    }
    const semAll = sem
      ? [...(sem.double ?? []), ...(sem.semantic ?? [])].sort((a, b) => b.score - a.score)
      : []
    // path / include 对语义块同样生效（否则限定目录后仍会冒出目录外的语义块）。
    const scope = resolveScope(root, pathArg)
    const takeFile = makeIncludeTester(include)
    const chunks = semAll.map((it) => ({
      path: toPosix(it.chunk?.relPath ?? ''),
      startLine: it.chunk?.startLine ?? 0,
      endLine: it.chunk?.endLine ?? 0,
      score: typeof it.score === 'number' ? it.score : 0,
      title: String(it.chunk?.title ?? '').slice(0, 120),
      head: String(it.chunk?.text ?? '').replace(/\s+/g, ' ').slice(0, 120),
    })).filter((c) => (scope.scopeRel === '' || c.path === scope.scopeRel || c.path.startsWith(scope.scopeRel + '/')) && takeFile(c.path)).slice(0, limit)
    const inChunk = (m, c) => m.path === c.path && m.line >= c.startLine && m.line <= c.endLine
    const hits = grep.matches.map((m) => {
      const c = chunks.find((ch) => inChunk(m, ch))
      return c
        ? { ...m, tag: 'double', score: c.score }
        : { ...m, tag: 'lexical' }
    })
    const semOnly = chunks.filter((c) => !grep.matches.some((m) => inChunk(m, c)))
    return {
      hits,
      semantic: semOnly,
      note,
      mode: sem?.mode ?? 'lexical-only',
      truncated: grep.truncated === true,
      total: hits.length + semOnly.length,
    }
  }

  async function warm(root, opts = {}) {
    if (typeof root !== 'string' || root === '') return null
    try { return await engineFor(root).warm?.(opts) } catch (e) {
      log('[file-search] 预热失败：' + ((e && e.message) || e))
      return null
    }
  }

  function status() {
    const out = []
    for (const [root, engine] of engines) {
      try { out.push({ root, ...engine.status() }) } catch { /* 单个引擎坏了不影响别的 */ }
    }
    return out
  }

  function dispose() {
    for (const engine of engines.values()) {
      try { engine.dispose?.() } catch { /* ignore */ }
    }
    engines.clear()
  }

  return { search, warm, status, dispose }
}

export default { createFileSearchService, grepFiles, globToRegExp, makeLineMatcher }
