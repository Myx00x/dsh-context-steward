/**
 * 「本子摘要」——把错题本／铁律本／速查置顶里**最近、最关键**的几条抽出来，
 * 供插件每一轮注入提示词。
 *
 * ## 为什么需要这个文件
 *
 * 2026-12-08 用户提出一个尖锐的问题：错题本、铁律本、速查置顶这些"写了是要模型
 * 轮轮都看"的东西，**实际上模型从来没看过**。
 *
 * 查证结论（不是猜测）：`lib/apply.js` 里 `专属错题本.md` 只出现 1 次（一句注释里），
 * `铁律记录本.md`、`常识记忆本.md` 出现 **0 次**——插件从头到尾没读过这三个文件。
 * 提示词里只写了"这四个本子必须存在"，**从没写"每轮要看"**。
 * 所以模型不读它们，是**按提示词正确执行的结果**，不是模型不听话。
 *
 * 全量注入不可能：错题本 342 KB / 211 节，铁律本 170 KB / 303 条。
 * 所以这里只抽**标题行**（一条一行），把正文留给 `memory` 工具按需读取。
 *
 * ## 体积预算
 *
 * 每轮注入总量硬顶 `MAX_DIGEST_CHARS`（默认 1200 字符 ≈ 不到 1 KB 中文）。
 * 这是拿上下文换"想得起有这些雷"，所以必须**可预测、有上限**，不能随本子增长而膨胀。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 每轮注入的硬顶（字符）。超了就截断，宁可少一条也不许膨胀。 */
export const MAX_DIGEST_CHARS = 1200;

/** 各本子默认取几条。铁律本多取几条，因为它最短最硬。 */
export const DEFAULT_QUOTAS = { mistake: 3, iron: 5 };

const OPENERS = /^(\s*)([-*]\s+|\d+[.、]\s+|#{2,4}\s+)/;

/**
 * 从 Markdown 里抽「最近 N 条」的标题行。
 *
 * 两类结构都认（真机两种都有）：
 *   - `## 小节标题`  —— 错题本用这个（211 节，一节一条错）
 *   - `12. **要点**：…` —— 铁律本用这个（编号条目）
 *
 * @param {string} text - 文件全文
 * @param {number} limit - 最多取几条
 * @returns {string[]} 每条一行，已去掉 Markdown 重标记
 */
export function recentEntries(text, limit) {
  if (typeof text !== 'string' || text.length === 0 || limit <= 0) return [];

  const lines = text.split(/\r?\n/);

  // ⚠️ 这里踩过两个真 bug，都记下来防止回退：
  //
  //  坑 1（"两种都收"）：错题本正文里有 `1. 2. 3.` 列表，那些**正文列表项**
  //    被当成条目，把真正的 `## 小节标题` 顶掉了（回归红成 ["第二…","…"]）。
  //  坑 2（"有 ## 就只认 ##"）：铁律本里**两种结构并存** ——
  //    前面 73 条是 `## 108. xxx` 形式，最后 149–161 却是纯编号 `149. xxx`。
  //    一刀切成"只认 ##"，就把最新的十几条全丢了（真机实测：抽到 122–127，
  //    而文件其实已经到 161）。**最新的恰恰最该被看到**，这是个危险的漏。
  //
  // 现在：两种都收集，但**各自加严**，避免正文列表混入：
  //   - `## ` 标题：一律收（章节标题不会是正文列表）。
  //   - 顶层编号行 `123. xxx`：要求**行首无缩进**（正文列表通常缩进），
  //     且该行**内容非空、不以冒号结尾**（"1. " 后面跟冒号的多半是引导语）。
  // 最后按文件顺序取末尾 N 条 —— 位置本身就是"新旧"，不用猜。
  const entries = [];
  for (const raw of lines) {
    // 行首缩进的行不可能是顶层条目（正文列表、引用块都在这里被排除）
    if (/^\s/.test(raw)) continue;
    const line = raw.trimEnd();

    if (/^##\s+/.test(line)) {
      const title = line.replace(/^##\s+/, '').trim();
      if (title) entries.push(title);
      continue;
    }

    const numbered = line.match(/^(\d{1,3})[.、]\s+(.+)$/);
    if (numbered) {
      const body = numbered[2].trim();
      if (body && !/[:：]$/.test(body)) entries.push(body);
    }
  }

  // 取最后 limit 条（"最近"= 文件末尾，因为本子都是追加写）
  //
  // ⚠️ 必须写成 `map((e) => shorten(e))`，不能写 `map(shorten)`：
  // `Array.map` 会把**索引**当成第二个参数传进去，于是 `shorten(text, 1)`、
  // `shorten(text, 2)`……把每条截成 1 个字、2 个字。
  // 2026-12-08 回归第一次跑就红成 `["第二…","…"]`，是这个坑。
  return entries.slice(-limit).map((e) => shorten(e));
}

/**
 * 把一条压成一行：去掉 `` ` `` `**` 等标记，截到 90 字。
 *
 * 90 字是实测折中：铁律本条目平均 40~60 字，90 能保住"结论 + 一点理由"，
 * 又不会让 8 条加起来超过预算。
 */
export function shorten(text, max = 90) {
  const clean = String(text)
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1) + '…';
}

/**
 * 从速查文件里抽「置顶」段：文件开头到第一个 `## ` 之间的内容。
 *
 * 速查置顶是"每个项目自己写的最要紧的几句话"，但真机速查 480 行里
 * 置顶往往只有几行、且夹在一堆条目里。这里只取开头，且**硬截 3 行**，
 * 因为置顶一旦变长就说明它该被拆出去，不该靠自动注入兜着。
 */
export function quickTop(text, maxLines = 3) {
  if (typeof text !== 'string') return [];
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('## ')) break;
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('>') || line.startsWith('---')) continue;

    // ⚠️ 真机踩到的问题：速查开头紧跟着就是「关键词命中表」的条目行
    // （`- xxx（关键词：…） → 指针`，动辄 160 字）。那些**不是置顶**，
    // 抽进来会占满预算、还把真正的置顶挤掉，而且对模型毫无"警示"价值。
    // 判据：带「关键词：」或「→ 」的，是索引行；置顶一般是短句。
    if (/关键词[:：]/.test(line) || /→/.test(line)) continue;
    if (line.length > 60) continue;   // 置顶应当是短句；太长说明是索引行

    out.push(shorten(line.replace(/^[-*]\s+/, ''), 60));
    if (out.length >= maxLines) break;
  }
  return out;
}

/**
 * 组装一段注入文本。返回 `undefined` 表示"什么都没抽到，不要注入"。
 *
 * 注意：这里**只出标题/要点，不出正文**——正文让模型用
 * `memory({ mode: 'read', id })` 自己取。理由见文件头。
 *
 * 两种调用方式（都支持）：
 *   1. 传 `memoryRoot`：内部按文件名去读三个本子（测试/独立脚本用）。
 *   2. 直接传 `quickText` / `mistakeText` / `ironText`：调用方负责定位文件
 *      （插件里必须这么做——定位要走 `findMemoryFile`，它认得备份/留档，
 *       自己拼路径会读到两个月前的旧档，2026-12-05 真机踩过）。
 *
 * @param {object} o
 * @param {string} [o.memoryRoot] - 记忆目录（方式 1）
 * @param {string} [o.mistakeText] - 错题本全文（方式 2）
 * @param {string} [o.ironText] - 铁律本全文（方式 2）
 * @param {string} [o.quickText] - 速查全文（方式 2，用来抽置顶）
 * @param {number} [o.mistakeQuota] - 错题本取几条
 * @param {number} [o.ironQuota] - 铁律本取几条
 * @returns {string|undefined}
 */
export function buildDigest(o) {
  if (o === null || typeof o !== 'object') return undefined;

  const root = o.memoryRoot;
  const useRoot = typeof root === 'string' && root.length > 0;

  const read = (name) => {
    if (!useRoot) return '';
    const p = join(root, name);
    try {
      return existsSync(p) ? readFileSync(p, 'utf8') : '';
    } catch {
      return '';
    }
  };

  const mistakeQuota = Number.isFinite(o.mistakeQuota) ? o.mistakeQuota : DEFAULT_QUOTAS.mistake;
  const ironQuota = Number.isFinite(o.ironQuota) ? o.ironQuota : DEFAULT_QUOTAS.iron;

  const mistakeText = typeof o.mistakeText === 'string' ? o.mistakeText : read('专属错题本.md');
  const ironText = typeof o.ironText === 'string' ? o.ironText : read('铁律记录本.md');

  const mistakes = recentEntries(mistakeText, mistakeQuota);
  const irons = recentEntries(ironText, ironQuota);
  const tops = typeof o.quickText === 'string' ? quickTop(o.quickText) : [];

  if (mistakes.length === 0 && irons.length === 0 && tops.length === 0) return undefined;

  const parts = ['【记忆摘要 · 不用回话，看到就知道有这些雷】'];

  if (tops.length > 0) {
    parts.push(`速查置顶（${tops.length} 条）：`);
    for (const t of tops) parts.push('  · ' + t);
  }
  // 注意：置顶为空时**什么都不输出**，不写"（无置顶）"——
  // 真机速查开头就是关键词命中表、没有短句置顶，这是项目的真实状态，
  // 不必每天提醒一次"你没有置顶"（那是噪声，不是警示）。
  if (irons.length > 0) {
    parts.push(`铁律本最近 ${irons.length} 条（要细节就 memory({ mode: "read", id: "…" })）：`);
    for (const t of irons) parts.push('  · ' + t);
  }
  if (mistakes.length > 0) {
    parts.push(`错题本最近 ${mistakes.length} 条：`);
    for (const t of mistakes) parts.push('  · ' + t);
  }

  let text = parts.join('\n');
  if (text.length > MAX_DIGEST_CHARS) {
    text = text.slice(0, MAX_DIGEST_CHARS - 1) + '…';
  }
  return text;
}
