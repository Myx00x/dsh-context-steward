import z from '@deepseek-ai/schemastery'
import { ourTool, registerToolSafe } from './our-tool.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createLocalSearch } from './local-search.js'

export const SEARCH_LOCAL_TOOL_NAME = 'search_local'

/** 单例登记表：多实例 apply 时同名工具重复注册会让它彻底不可见（见 apply.js 的 claimToolOwner）。 */
let SEARCH_TOOL_OWNER = null

function dataDir() {
  const base = typeof process.env.DHC_DATA_DIR === 'string' && process.env.DHC_DATA_DIR.trim() !== ''
    ? process.env.DHC_DATA_DIR.trim()
    : join(homedir(), '.dsh', 'plugin-data', 'hard-constraints')
  return join(base, 'search-index-cache')
}

/** 插件自身的根目录（lib/ 的上一级）——记忆就在它下面。 */
function pluginRoot() {
  try { return join(fileURLToPath(new URL('.', import.meta.url)), '..') } catch { return '' }
}

/**
 * 记忆根：三级兜底。
 * ① 归档根（`config.archiveRoots`，用户在设置页选的）；
 * ② 进程工作目录（用户常把归档根设成项目目录，这条是同义兜底）；
 * ③ **插件自身目录**——本项目是"插件＝源码目录"的打包方式，`记忆/` 就在 `lib/` 旁边。
 *   这条最可靠：不依赖任何配置，也不会拿别的项目的记忆冒充本项目的。
 */
function memoryRootOf(config) {
  const roots = [...(config?.archiveRoots ?? []), process.cwd(), pluginRoot()]
  for (const r of roots) {
    if (typeof r !== 'string' || r.trim() === '') continue
    const p = join(r, '记忆')
    if (existsSync(p)) return p
  }
  return ''
}

const TAG_LABEL = { double: '双重命中', lexical: '词法命中', semantic: '模型命中' }

/** 把检索结果排成人读的文本（导出是为了让测试直接打格式，不用起真模型）。 */
export function renderAsText(r) {
  const lines = []
  lines.push(`模式：${r.mode}｜总计 ${r.total} 条${r.limited ? '（超出上限已截断）' : ''}${r.note ? '｜' + r.note : ''}`)
  for (const g of ['double', 'lexical', 'semantic']) {
    const items = r[g] ?? []
    if (!items.length) continue
    lines.push('')
    lines.push(`【${TAG_LABEL[g]}】${items.length} 条`)
    for (const it of items) {
      const score = g === 'semantic' ? it.score.toFixed(3) : it.score.toFixed(2)
      lines.push(`· ${it.chunk.title}`)
      lines.push(`  ${it.chunk.relPath}:L${it.chunk.startLine}  (${score})`)
      const head = it.chunk.text.replace(/\s+/g, ' ').slice(0, 120)
      if (head) lines.push(`  ${head}`)
    }
  }
  if (r.double.length === 0 && r.semantic.length > 0) {
    lines.push('')
    lines.push('（词法与模型没有同时命中同一块——这些都只是模型侧的语义近似，可信度低于词法命中，用之前先核对原文）')
  }
  return lines.join('\n')
}

/**
 * 注册 `search_local`：本地语义检索（词法先行＋小向量模型补召回）。
 *
 * 为什么需要它（用户 2026-12-11 定）：现有 `quick_ref_read`/`memory` 是**关键词精确匹配**，
 * 换个说法就 0 命中（实测"卡住 不动""字太多""唤醒 失败"全灭），而"找得全"与"成本低"一直是矛盾。
 *
 * 做法：词法（FTS5 trigram，毫秒级）与向量（bge-small-zh-v1.5 int8，33M）**总是同时跑**，
 * 两路都命中的标「双重命中」并排最前；只有词法命中、模型没命中的标「词法命中」；
 * 词法漏掉但模型捞回来的单列「模型命中」。模型不重要——它只负责"补充现在漏掉的说法"。
 *
 * 性能：onnx session 惰性创建、闲置 10 分钟释放；向量索引建在后台，不阻塞首次查询。
 */
export function registerSearchTool(ctx, config, runtime) {
  let ls = null
  const get = () => {
    if (ls) return ls
    const rootDir = memoryRootOf(config)
    if (!rootDir) return null
    ls = createLocalSearch({
      rootDir,
      // ⚠️ 这里必须用 pluginRoot()：曾经写成 `typeof process.cwd === 'string' ? process.cwd() : homedir()`，
      // 而 `process.cwd` 是**函数**，`typeof` 恒为 'function'，于是每次都落到 homedir()，
      // 模型目录变成 `~/models/...`（不存在），语义检索静默退化成纯词法。
      pluginDir: pluginRoot() || process.cwd(),
      dataDir: dataDir(),
      log: (m) => ctx.logger?.('hard-constraints')?.info?.(m),
    })
    return ls
  }

  registerToolSafe(ctx, ourTool({
    name: SEARCH_LOCAL_TOOL_NAME,
    description:
      '在项目记忆（速查＋本子＋功能详解树）里做**本地检索**：词法（精确关键词）与语义（小模型）两路同时跑。'
      + '和 `quick_ref_read` 的分工：那个是"按关键词命中条目"，这个用来**找说法不一样的东西**——'
      + '你只知道"大概是什么意思"、不知道原文用了哪个词时用它。'
      + '结果分三组：`双重命中`（两路都命中，最可信，排最前）、`词法命中`（精确匹配）、'
      + '`模型命中`（词法结果里没有、由语义另捞回的，**可信度最低，用前必须核对原文**）。',
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: '要查什么，用自然语言描述即可（不用猜原文关键词，这正是它与关键词检索的区别）。',
      },
      limit: {
        type: 'number',
        description: '每组最多返回几条，默认 6，上限 20。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', required: true },
          total: { type: 'number', required: true },
          doubleHits: { type: 'number', required: true },
          lexicalHits: { type: 'number', required: true },
          semanticHits: { type: 'number', required: true },
          note: { type: 'string' },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : '（无结果）' }],
    },
    async execute(args) {
      const q = typeof args?.query === 'string' ? args.query.trim() : ''
      if (!q) {
        return { mode: 'empty', total: 0, doubleHits: 0, lexicalHits: 0, semanticHits: 0, note: 'query 为空', text: 'query 不能为空。' }
      }
      const engine = get()
      if (!engine) {
        return {
          mode: 'no-root', total: 0, doubleHits: 0, lexicalHits: 0, semanticHits: 0,
          note: '没找到 记忆/ 目录',
          text: '没找到项目的 `记忆/` 目录（归档根与工作目录下都没有），本地检索不可用。请先确认归档根设置，或改用 quick_ref_read。',
        }
      }
      const raw = typeof args?.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 6
      const limit = Math.max(1, Math.min(20, raw))
      const r = await engine.search(q, { limit })
      if (r.total === 0) {
        const st = engine.status()
        return {
          mode: r.mode, total: 0, doubleHits: 0, lexicalHits: 0, semanticHits: 0,
          note: r.note || '',
          text: `「${q}」：词法与模型都没命中（${st.vectorReady ? '模型已就绪' : '模型索引尚未建好，' + (st.degraded || '正在后台构建')}）。`
            + '换个说法，或改用 quick_ref_read（按关键词精确匹配）。',
        }
      }
      const res = {
        mode: r.mode,
        total: r.total,
        doubleHits: r.double.length,
        lexicalHits: r.lexical.length,
        semanticHits: r.semantic.length,
        note: r.note || '',
        text: renderAsText(r),
      }
      return res
    },
  }))
}
