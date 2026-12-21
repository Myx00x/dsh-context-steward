/**
 * 「宿主提示词逐段测量」——用来回答一个只能靠实测回答的问题：
 * **`complete: true` 整段替换掉宿主全部段之后，到底丢了多少、丢了哪些？**
 *
 * 为什么不能读源码近似：
 *   宿主每段的正文常是函数返回值、模块常量、条件表达式或字符串拼接，
 *   用正则抓"最长模板字面量"会把相邻源码吞进来，量出的数字毫无意义
 *   （2026-12-04 踩过：近似得 84,805 字符，实际正文只有几千）。
 *
 * 可靠的办法只有一个：挂 `system-prompt/assemble` waterfall。
 * 宿主在那里的顺序是**先逐段求值、再按 complete 过滤**（见 dsh-system-prompt
 * `src/index.ts` 的 assemble()），所以钩子里能拿到"被顶掉的全部原文"。
 *
 * 这个文件只放**纯函数**（可离线测），挂载在 `lib/apply.js` 里做。
 */

/** 单个段在 assembly 里的观测结果。 */
/**
 * @typedef {{ name: string, chars: number, kind: 'string' | 'function' }} SectionMeasure
 * @typedef {{ sections: SectionMeasure[], contexts: SectionMeasure[], totalChars: number }} AssemblySummary
 */

/**
 * 把宿主的一次 assembly 汇总成"每段名 + 字符数"。
 *
 * 约定：
 *   - **空正文的段照样保留并记 0**。省略它，就等于「这层不存在」和「这层是空的」
 *     在日志上不可区分 —— 本项目已经为此吃过多次亏。
 *   - `text` 是函数时**不谎报长度**：标 `kind: 'function'`、`chars: -1`。
 *     waterfall 里正常都是已求值的字符串；真出现函数说明契约变了，必须看得见。
 * @param {{ sections?: Array<{ name?: unknown, text?: unknown }>, contexts?: Array<{ name?: unknown, text?: unknown }> }} assembly 宿主传进来的 assembly
 * @returns {AssemblySummary} 汇总结果
 */
export function summarizeAssembly(assembly) {
  const measure = (list) => (Array.isArray(list) ? list : []).map((entry) => {
    const name = typeof entry?.name === 'string' && entry.name !== '' ? entry.name : '(无名)'
    const text = entry?.text
    if (typeof text === 'string') return { name, chars: text.length, kind: /** @type {const} */ ('string') }
    if (typeof text === 'function') return { name, chars: -1, kind: /** @type {const} */ ('function') }
    return { name, chars: 0, kind: /** @type {const} */ ('string') }
  })
  const sections = measure(assembly?.sections)
  const contexts = measure(assembly?.contexts)
  const totalChars = sections.reduce((sum, s) => sum + Math.max(0, s.chars), 0)
  return { sections, contexts, totalChars }
}

/**
 * 一行文本，便于 `Select-String`。
 *
 * 形如：`合计=12345 段=35 ｜ harness:identity=44 plan:policy=5214 tool:read=160 …`
 * 段按字符数从大到小排，方便一眼看出"最大的那几段"丢了什么。
 * @param {AssemblySummary} summary summarizeAssembly 的结果
 * @param {{ limit?: number }} [options] limit 只列前 N 段（默认不截断）
 * @returns {string} 单行摘要
 */
export function formatAssemblySummary(summary, options = {}) {
  const sections = [...(summary?.sections ?? [])].sort((a, b) => b.chars - a.chars)
  const limit = Number.isFinite(options.limit) ? Math.max(1, options.limit) : sections.length
  const shown = sections.slice(0, limit)
  const parts = shown.map((s) => `${s.name}=${s.chars === -1 ? 'fn' : s.chars}`)
  const more = sections.length > shown.length ? ` …另${sections.length - shown.length}段` : ''
  return `合计=${summary?.totalChars ?? 0} 段=${sections.length} ｜ ${parts.join(' ')}${more}`
}
