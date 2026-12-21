/**
 * 记忆树的**读取层**（纯函数，不碰宿主流、不写盘）。
 *
 * 用户的诊断（2026-12-07）：
 *   ① 关键词是"整串字面匹配"，口径一偏就 0 命中 —— 而 0 命中会被当成"没有记录"，
 *      模型从此连代码都不看了（这是最毒的一环）；
 *   ② 原设想是"速查→分类→多层→详解"的关系树，实际退化成了关键词搜索；
 *   ③ 记录里只写了"怎么做"，几乎不写"有哪些牵连"。
 *
 * 实测证据（同一个测量脚本产出，见 27/28 号叶子）：
 *   - 速查 7662 行里 7217 行（94.2%）是流水账，真索引只有 435 行；
 *   - 91 个叶子只有 49 个被索引表引用（46% 是孤儿）；
 *   - 全部叶子 1,198 KB，命中后"返整条枝干全部内容"会灌 200 KB+，不可行；
 *   - 叶子标题全量只有 4.3 KB —— 所以**地图可以整份给**。
 *
 * 本模块只做四件事，各自对应一条病根：
 *   A. `buildTree`     —— 把 `记忆/功能详解` 扫成树（含全局唯一编号 `大类.序号`）
 *   B. `searchMemory`  —— 分词＋同义词＋打分，**命中理由要能看**，0 命中给近似
 *   C. `renderMap`     —— 全量地图（4.3 KB 量级），替代"猜词"这条必经之路
 *   D. `extractAliases` —— 从叶子标题/正文抽别名，补齐"以后真会搜的词"
 *
 * ## 为什么编号不改文件名
 *
 * 实测：文件名前缀是**分类内编号**，跨类重复 29 组（#15 出现过 3 次、#17 也是 3 次）。
 * 但**类内没有一组重复**（0 组）。所以全局唯一编号可以由 `大类号 + 类内号` 合成，
 * 例如 `02.10`。这样：
 *   · 拿到全局唯一 id，不需要重命名 90 个文件、不需要改 129 处引用；
 *   · 用户仍然能用资源管理器看到、能手改；
 *   · 编号只是**注册表里的一行**，文件系统出问题时还能重建。
 *
 * 反过来若"编号 = 文件名"，一次重命名就要动全站指针，那才是灾难。
 *
 * ## 为什么不上向量检索
 *
 * 工具执行路径里不能调模型（成本、网络、不确定性），而这里是纯确定性计算。
 * 规则（同义词表 + 分词 + 打分）足够把"口径偏差"这一类失败压下去，
 * 而且**可解释**——每条命中都报"命中了哪个词"，模型能当场判断可信不可信。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, sep } from 'node:path';

/** 详解目录名（相对记忆根）。 */
export const DETAIL_DIR_NAME = '功能详解';

/** 冷存档目录名 —— 扫描时**必须**跳过（旧版本混进来会被当现役正文）。 */
const COLD_DIRS = ['临时备份', '留档'];

/** 地图里每个大类最多列多少叶（防止极端情况把地图撑成正文）。 */
export const MAP_MAX_LEAVES = 200;

/**
 * 同义词组：把"用户随口说的口径"映射到"记录里真用的词"。
 *
 * ⚠️ **只用收窄的、语义几乎等价的组**，不要放大概念（"设置"不该拉到"配置"，
 * 那会把一堆无关条目顶上来）。误命中比漏命中更浪费：模型会以为自己找到了。
 *
 * 每组的第一个词当作"规范词"，只用于显示，不参与匹配权重。
 */
export const SYNONYM_GROUPS = Object.freeze([
  ['消失', '没了', '不见了', '看不到', '不可见', '没出现', '不显示'],
  ['报错', '出错', '挂了', '失败', '异常', '崩溃', '报错原文'],
  ['搜不到', '查不到', '找不到', '搜不出来', '定位不到', '没找到'],
  ['空白', '空', '没内容', '不显示内容', '白屏'],
  ['串', '串了', '串味', '串对话', '混了', '互相污染', '错乱'],
  ['卡', '卡住', '卡死', '无响应', '不动了'],
  ['慢', '变慢', '很慢', '延迟', '卡顿'],
  ['重复', '重折', '冗余', '翻倍', '重来一遍'],
  ['牵连', '影响', '会动到', '波及', '连带', '影响面', '依赖'],
  ['删除', '删掉', '移除', '清掉', '回收站'],
  ['记录', '记忆', '写下', '落盘', '归档'],
  ['编号', 'id', '标识', '编号冲突'],
  ['速查', '索引', '目录', '索引文件'],
  ['详解', '叶子', '本子', '功能详解'],
  ['会话', '对话', 'sid', 'session', '会话id'],
]);

/** 常见中文停用词：分词时丢掉，避免"的/了/是"这种把什么都匹配上。 */
const STOP_WORDS = new Set([
  '的', '了', '是', '在', '和', '与', '就', '都', '也', '而', '及', '或',
  '这', '那', '个', '有', '会', '要', '把', '被', '给', '让', '吗', '呢',
  'the', 'a', 'an', 'is', 'of', 'to', 'in', 'and', 'or', 'for', 'on',
]);

/**
 * 常见双字噪声词：中文滑窗会产生它们，但它们几乎出现在任何文档里，
 * 留着会让"什么查询都能命中"，0 命中路径变成死代码。
 *
 * 2026-12-07 真机教训：加了滑窗之后，`这个词速查里绝对没有xyzzy` 也能命中 6 条
 * —— 因为切出了 这个/没有/绝对 这些到处都有的双字词。
 * 后果有两个：① 真正"搜不到"的场景反而报"有命中"，模型被引到无关条目；
 * ② `nearMisses`（0 命中兜底）永远不会被触发。
 */
const NOISE_BIGRAMS = new Set([
  '这个', '那个', '一个', '一些', '什么', '怎么', '这样', '那样', '就是', '还是',
  '没有', '可以', '不能', '因为', '所以', '但是', '然后', '已经', '现在', '时候',
  '我们', '你们', '他们', '自己', '如果', '虽然', '而且', '或者', '以及', '进行',
  '只是', '不过', '这么', '那么', '不是', '一样', '这里', '那里', '有些', '还有',
  '绝对', '非常', '特别', '真的', '确实', '应该', '需要', '可能', '一般', '直接',
]);

/**
 * 一次命中的**最低分**：低于它就不算命中，只算"沾边"（走 nearMisses）。
 *
 * 为什么需要门槛：没有门槛时，只要查询里有一个噪声双字词，
 * 218 KB 的日志文件也会拿到一个极小的正分，于是"永远有命中"。
 * 2 分 ≈ 正文命中两个独立词（或一条结构命中）。
 */
export const MIN_HIT_SCORE = 2;

/**
 * 覆盖度门槛：**保留常量但不参与过滤**（2026-12-08 起的决定）。
 *
 * 试过四种覆盖率/主词判据，全部失败并误伤正常查询，理由见 `searchMemory` 里的长注释。
 * 结论：词法层分不出"用户编的假句子"和"真问题"（假句子用的也是真词）。
 * 这个常量留给导出与外部参考，但 `searchMemory` 不再用它做过滤。
 */
export const MIN_COVERAGE = 1 / 3;

/** 词分隔符：中英文标点 + 空白。 */
const SPLIT_RE = /[\s,，、;；:：!！?？.。()（）[\]【】"'“”‘’/\\|<>]+/;

/**
 * 把一段自由文本切成可匹配的词。
 *
 * 除了按分隔符切，还会把**连续中文**再按 2 字滑窗切一遍：
 * 中文没有空格，用户说"工具全消失"而记录写"工具消失"时，
 * 整串切出来的一个词永远匹配不上；滑窗能救回来（"工具""具全""全消""消失"）。
 *
 * @param {string} text 原始文本。
 * @returns {string[]} 去重后的词（已丢停用词与噪声双字词、长度 < 2 的丢弃）。
 */
import { toText } from './core.js';

export function tokenize(text) {
  const raw = toText(text ?? '').toLowerCase();
  const out = new Set();
  for (const piece of raw.split(SPLIT_RE)) {
    if (piece === '') continue;
    if (piece.length >= 2 && !STOP_WORDS.has(piece)) out.add(piece);
    // 中文滑窗：只对含中文的片段做，纯英文/数字片段保持整体（否则 "v1" 会被切碎）
    if (/[\u4e00-\u9fff]/.test(piece)) {
      for (let i = 0; i + 2 <= piece.length; i += 1) {
        const bigram = piece.slice(i, i + 2);
        if (STOP_WORDS.has(bigram)) continue;
        // 噪声双字词不进候选：它们在几乎每篇文档里都有，进来就等于"全命中"
        if (NOISE_BIGRAMS.has(bigram)) continue;
        out.add(bigram);
      }
    }
  }
  return [...out];
}

/**
 * 把关键词扩展成"等价词集合"（含同义词组里的兄弟词）。
 *
 * ⚠️ **包含式匹配必须加长度门槛**（2026-12-07 真机实测抓到的真 bug）：
 *   原来无门槛地做 `token.includes(word) || word.includes(token)`，
 *   于是 token `不到`（2 字）命中了组里的 `看不到`（3 字）⇒ 整组 `消失/没了/不见了` 被拉进来。
 *   实测后果：搜「搜不到记录」时扩展词里混进了 `消失`，
 *   结果把一堆讲"工具消失"的条目顶上来 —— 用户要的却是"记录搜不到"这件事。
 *
 * 门槛规则：**较短的一侧至少 3 个字**才允许包含式匹配。
 *   · 中文 2 字词（"不到""工具"）太容易出现在任何词里，只认精确相等；
 *   · 英文标识符本身就长，3 字门槛不影响（"sid"→"sid" 是精确命中）。
 *
 * @param {string[]} tokens `tokenize` 的结果。
 * @returns {Set<string>} 扩展后的词集合（含原词）。
 */
export function expandSynonyms(tokens) {
  // tokens 必须是数组：旧实现直接 `new Set(tokens)`，传数字/对象就会抛
  // 「tokens is not iterable」（极端输入审计 2026-12-13 查到）。
  const list = Array.isArray(tokens) ? tokens : [];
  const out = new Set(list);
  /** 包含式匹配的长度门槛：短侧至少这么多字才允许。 */
  const MIN_CONTAIN_LENGTH = 3;
  // 命中即收组：加进去的永远是**整组**，同组后面的词／token 都不会再多加一个成员，
  // 所以「命中一次就跳到下一组」与不跳结果完全相同 —— 但少了 (组×词×token) 这层乘法。
  // 实测 20 万字符的 tokens：321ms → 个位数毫秒（`tools/_fuzz-pure.mjs` 的 SLOW 项）。
  groupLoop: for (const group of SYNONYM_GROUPS) {
    for (const word of group) {
      for (const token of list) {
        const shortSide = Math.min(word.length, token.length);
        const exact = token === word;
        const contained = shortSide >= MIN_CONTAIN_LENGTH
          && (token.includes(word) || word.includes(token));
        if (exact || contained) {
          for (const sibling of group) out.add(sibling);
          continue groupLoop;
        }
      }
    }
  }
  return out;
}

/**
 * 扫 `记忆/功能详解` 建成树。
 *
 * 编号规则：`大类号.类内号`（如 `02.10`）。
 * 为什么是这个组合（2026-12-07 实测）：
 *   · 类内编号**没有一组重复** ⇒ 前两段就能保证全局唯一；
 *   · 大类号来自目录名开头（`02-闸门体系` ⇒ `02`）；
 *   · 类内号来自文件名开头（`10-项目定义闸门.md` ⇒ `10`）；
 *   · 子类（如 `03.1-索引与检索`）不额外占号，直接拼在 id 里变成 `03.1.23`。
 *
 * @param {string} memoryRoot 记忆根目录（含 `速查记忆.md` 的那个）。
 * @returns {{categories: Array, leaves: Array, byId: Map<string, object>}}
 */
/**
 * 兼容分支：没有 `功能详解/` 目录时，把记忆根下的平铺 `.md` 当作叶子。
 *
 * 用于**别的项目**——它们的记忆树可能是"速查 + 一堆平铺详解"这种老结构，
 * 没有本插件约定的大类/子类层级。不兼容的话，`memory` 工具在那些项目里
 * 地图为空、检索永远 0 命中（2026-12-08 实测）。
 *
 * 排除项：
 *   - 记忆四件套与速查（它们不是"功能详解"，各有专门用途；当叶子会被搜出来干扰）
 *   - `_目录.md`、冷存档目录、临时文件
 *
 * 编号策略：没有大类可依，用 `00.<文件名>` 形式保证 id 非空且稳定
 * （不参与"类内号唯一"，因为平铺结构本来就没类内号）。
 *
 * @param {string} memoryRoot - 记忆目录（如 `…/记忆`）
 * @returns {{categories: Array, leaves: Array, byId: Map<string, object>}}
 */
export function buildFlatTree(memoryRoot) {
  const leaves = [];
  if (typeof memoryRoot !== 'string' || memoryRoot.length === 0) {
    return { categories: [], leaves, byId: new Map(), flat: true, memoryRoot };
  }

  // 这些文件名是"记忆四件套 + 速查"，各有专用工具，不该当叶子被检索
  const EXCLUDE = new Set([
    '速查记忆.md', '专属错题本.md', '常识记忆本.md', '铁律记录本.md',
    '_目录.md', 'README.md',
  ]);

  let entries = [];
  try {
    entries = readdirSync(memoryRoot, { withFileTypes: true });
  } catch {
    return { categories: [], leaves, byId: new Map(), flat: true, memoryRoot };
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    if (!entry.isFile()) continue;                       // 只扫一层，不递归
    if (!entry.name.endsWith('.md')) continue;
    if (EXCLUDE.has(entry.name)) continue;
    if (COLD_DIRS.some((d) => entry.name.includes(d))) continue;

    const full = join(memoryRoot, entry.name);
    const base = basename(entry.name, '.md');

    let title = base.replace(/^(\d+(?:\.\d+)?)-/, '');
    try {
      const text = readFileSync(full, 'utf8');
      const firstHeading = text.split(/\r?\n/).find((line) => /^#\s+/.test(line));
      if (firstHeading !== undefined) {
        const cleaned = firstHeading.replace(/^#\s+/, '').replace(/^(\d+(?:\.\d+)?)[-.]\s*/, '').trim();
        if (cleaned !== '') title = cleaned;
      }
    } catch {
      /* 读不到就只用文件名 */
    }

    let bytes = 0;
    try { bytes = statSync(full).size; } catch { bytes = 0; }

    leaves.push({
      id: 'flat.' + base,
      path: entry.name,
      full,
      major: '',
      majorNo: '',
      sub: '',
      title,
      bytes,
      aliases: [],
    });
  }

  const byId = new Map();
  for (const leaf of leaves) byId.set(leaf.id, leaf);
  return { categories: [], leaves, byId, flat: true };
}

export function buildTree(memoryRoot) {
  const root = join(memoryRoot, DETAIL_DIR_NAME);
  const categories = [];
  const leaves = [];

  // ── 兼容别的项目（2026-12-08 真机实测到的缺口）──────────────────────────
  // 本插件自己的记忆树是「功能详解/大类/子类/叶子」，但**别的项目不一定长这样**：
  // 老式项目往往在 `记忆/` 下平铺一堆 .md（`角色设定.md`、`世界观.md`…）。
  // 原先这里是 `if (!existsSync(root)) return 空树` —— 对那些项目树是空的，
  // 于是**地图和检索完全失效**（实测：别的项目叶子=0，搜什么都搜不到）。
  // 现在：没有 `功能详解/` 就退回扫**记忆根本身**的平铺 .md（只扫一层）。
  if (!existsSync(root)) return buildFlatTree(memoryRoot);

  const walk = (dir, relParts) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // 目录与文件都按名字排序：遍历顺序稳定，同输入必得同输出（否则地图每次都不一样）
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (COLD_DIRS.includes(entry.name)) continue;
      if (entry.isDirectory()) {
        const rel = [...relParts, entry.name];
        // 大类 = 第 0 层；子类也记进 categories 但标 kind=sub
        categories.push({ name: entry.name, path: rel.join('/'), depth: relParts.length, kind: relParts.length === 0 ? 'major' : 'sub' });
        walk(full, rel);
        continue;
      }
      if (!entry.name.endsWith('.md') || entry.name === '_目录.md') continue;
      const relPath = [...relParts, entry.name].join('/');
      const catParts = relParts;
      const majorName = catParts[0] ?? '';
      const majorNo = (majorName.match(/^(\d+)/) ?? [])[1] ?? '';
      // ⚠️ 类内号只认**「1–2 位数字 + 连字符 + 非数字」**（如 `10-项目定义闸门.md` ⇒ `10`）。
      // 不能写宽松的 `^(\d+)`：搬迁后按年月分的 `2026-10.md` 会被抽成 `2026`，
      // 于是 `00-演进/2026-10/11/12.md` 全变成同一个 id `00.2026`。
      // 2026-12-07 真机实测到过：地图里四条同名、byId 互相覆盖。
      // 真机现有编号都在 01–50 之间，四位年份必须排除在外。
      const selfNo = (entry.name.match(/^(\d{1,2})-(?!\d)/) ?? [])[1] ?? '';
      const base = basename(entry.name, '.md');

      // 子类目录（如 `03.1-索引与检索`）→ 编号里保留 `03.1`，而不是只留 `03`
      let subPart = '';
      const subName = catParts[1] ?? '';
      const subNo = (subName.match(/^(\d+(?:\.\d+)?)/) ?? [])[1] ?? '';
      if (subNo !== '') subPart = `${subNo}`.includes('.') ? subNo : `${majorNo}.${subNo}`;

      let id = '';
      if (majorNo !== '' && selfNo !== '') id = subPart !== '' ? `${subPart}.${selfNo}` : `${majorNo}.${selfNo}`;
      // 没有编号的文件（`2026-10.md` 这类按年月分的流水账、根层 `00-项目演进与状态.md`）
      // 退回"大类号＋文件名（去掉 .md）"，保证 id 非空、稳定、且能唯一定位。
      if (id === '') {
        const stem = relPath.replace(/\.md$/, '');
        id = stem;
      }

      // 标题：取正文第一个 `# ` 行；没有再退回文件名（去掉编号）
      let title = base.replace(/^(\d+(?:\.\d+)?)-/, '');
      try {
        const text = readFileSync(full, 'utf8');
        const firstHeading = text.split(/\r?\n/).find((line) => /^#\s+/.test(line));
        if (firstHeading !== undefined) {
          const cleaned = firstHeading.replace(/^#\s+/, '').replace(/^(\d+(?:\.\d+)?)[-.]\s*/, '').trim();
          if (cleaned !== '') title = cleaned;
        }
      } catch {
        /* 读不到就只用文件名，不影响树结构 */
      }

      let bytes = 0;
      try { bytes = statSync(full).size; } catch { bytes = 0; }

      leaves.push({
        id,
        path: relPath,
        full,
        major: majorName,
        majorNo,
        sub: subName,
        title,
        bytes,
        aliases: [],
      });
    }
  };

  walk(root, []);
  const byId = new Map();
  for (const leaf of leaves) byId.set(leaf.id, leaf);
  // `memoryRoot` 一并返回：写入侧（`resolveMount` 的平铺兼容分支）需要知道
  // 去哪里扫新大类的已有编号，不该让调用方再从别处传一遍。
  return { categories, leaves, byId, memoryRoot };
}

/**
 * 生成全量地图：速查章节 + 各大类的叶子编号与标题。
 *
 * 体积实测（2026-12-07）：全部 91 叶标题约 4.3 KB，整份给得起。
 * **绝不把叶子正文塞进来**（全部正文 1,198 KB，单叶最大 218 KB）。
 *
 * @param {ReturnType<typeof buildTree>} tree
 * @param {{quickSections?: Array<{title: string, line: number}>}} [opts]
 * @returns {string} 地图正文（markdown）。
 */
export function renderMap(tree, opts = {}) {
  const lines = ['## 记忆地图（不用猜词，从这里往下找）'];
  const quick = Array.isArray(opts.quickSections) ? opts.quickSections : [];
  if (quick.length > 0) {
    lines.push('', `速查章节（${quick.length} 个）：`);
    for (const sec of quick) lines.push(`  - [速查] ${sec.title}`);
  }
  lines.push('', `详解树：${tree.leaves.length} 个叶子`);
  const majors = tree.categories.filter((c) => c.kind === 'major');
  for (const major of majors) {
    const kids = tree.leaves.filter((leaf) => leaf.major === major.name);
    lines.push('', `### ${major.name}（${kids.length}）`);
    for (const leaf of kids.slice(0, MAP_MAX_LEAVES)) {
      lines.push(`  - ${leaf.id}  ${leaf.title}`);
    }
    if (kids.length > MAP_MAX_LEAVES) lines.push(`  - …另有 ${kids.length - MAP_MAX_LEAVES} 个（用 memory 工具列出该类）`);
  }
  const orphans = tree.leaves.filter((leaf) => leaf.major === '');
  if (orphans.length > 0) {
    lines.push('', `### 根层（${orphans.length}）`);
    for (const leaf of orphans) lines.push(`  - ${leaf.id}  ${leaf.title}`);
  }
  return lines.join('\n');
}

/**
 * 正文命中的权重衰减系数。
 *
 * 为什么必须有这一条（2026-12-07 真机实测发现的真坑）：
 *   `00-项目演进与状态.md` 有 218 KB，几乎什么都提一句；
 *   不加衰减时它**永远是搜索冠军** —— "卡片不出"首条命中的就是它，
 *   而真正的答案在 05 类的叶子。这就是"索引被自家体积淹掉"的第二种形态。
 *
 * 判据：文件越大，一次"正文提到"越不能说明问题。
 *   · ≤ 4 KB：权重 1（小叶子提到它，可信）
 *   · 256 KB：约 0.17（提到也不代表就是它）
 * 用 bytes/4096 的平方根做分母，衰减足够狠但不会把大文件彻底打死
 * （大文件里也可能就是答案，只是排在后面）。
 */
export function bodyWeight(bytes) {
  const kb = Math.max(0, Number(bytes) || 0) / 4096;
  return 1 / Math.max(1, Math.sqrt(kb));
}

/**
 * 检索：分词 → 同义扩展 → 打分 → 排序。
 *
 * 打分分成**结构命中**和**正文命中**两档，因为它们的可信度差一个数量级：
 *
 *   结构命中（有资格拿覆盖度加成）：
 *     · 命中**标题** +6
 *     · 命中**别名** +5
 *     · 命中**正文小标题（## / ###）** +4  ← 这一档很关键：小标题就是"这段在讲什么"
 *     · 命中**指针/路径** +3
 *     · 覆盖度加成：每命中一种结构字段 +2
 *
 *   正文命中（只能拿体积衰减后的小分，**不参与覆盖度加成**）：
 *     · +1 × `bodyWeight(bytes)`
 *
 * 为什么正文不给覆盖度加成：218KB 的日志文件能把查询里每个词都"提到一次"，
 * 一旦允许它靠覆盖度刷分，它就会永远排在真答案前面。
 *
 * @param {Array} leaves `buildTree` 的叶子（可由调用方注入正文）。
 * @param {string} keyword 用户/模型给的说法。
 * @param {{max?: number, readBody?: (leaf: object) => string}} [opts]
 * @returns {{hits: Array, query: object}}
 */
export function searchMemory(leaves, keyword, opts = {}) {
  const max = Number.isFinite(opts.max) && opts.max > 0 ? Math.floor(opts.max) : 6;
  const readBody = typeof opts.readBody === 'function' ? opts.readBody : () => '';
  const tokens = tokenize(keyword);
  const expanded = expandSynonyms(tokens);

  const scored = [];
  const weak = [];
  for (const leaf of leaves) {
    const title = String(leaf.title ?? '').toLowerCase();
    const aliases = (leaf.aliases ?? []).join(' ').toLowerCase();
    const pointer = String(leaf.path ?? '').toLowerCase();
    const body = String(readBody(leaf) ?? '').toLowerCase();
    // 正文小标题单独抽出来：它们是"这段在讲什么"的规范表达，比段落正文可信得多
    const headings = (body.match(/^#{2,3}\s+[^\n]+/gm) ?? []).join('\n');

    const matched = [];
    const where = [];
    let structScore = 0;
    let bodyScore = 0;
    const bw = bodyWeight(leaf.bytes);

    for (const word of expanded) {
      if (word === '') continue;
      let hit = false;
      if (title.includes(word)) { structScore += 6; if (!where.includes('标题')) where.push('标题'); hit = true; }
      if (aliases.includes(word)) { structScore += 5; if (!where.includes('别名')) where.push('别名'); hit = true; }
      if (headings.includes(word)) { structScore += 4; if (!where.includes('小标题')) where.push('小标题'); hit = true; }
      if (pointer.includes(word)) { structScore += 3; if (!where.includes('指针')) where.push('指针'); hit = true; }
      if (body.includes(word)) { bodyScore += 1 * bw; if (!where.includes('正文')) where.push('正文'); hit = true; }
      if (hit) matched.push(word);
    }

    const score = structScore + bodyScore + Math.min(expanded.size, where.length) * 2;
    // ⚠️ 必须有最低门槛：没有门槛时，只要查询里有一个噪声词，
    // 218 KB 的日志也会拿到极小正分，于是"永远有命中"，0 命中路径成死代码。
    // 门槛用 `structScore + bodyScore`（不含覆盖度加成）判：那个加成是"多条命中"的奖励，
    // 不该把一条若有若无的正文命中抬成真命中。
    //
    // 2026-12-08 再加一道**覆盖度**：只卡分数时，搜「新建测试条目」这种明明不存在的东西，
    // `测试` 一个词就能凑够 2 分，于是返回"命中 2 条"且**不说没搜到**——
    // 模型会以为真有记录，顺着不相干的条目前进。这比"搜不到"危险得多。
    const coverage = expanded.length === 0 ? 1 : matched.length / expanded.length;
    const okScore = (structScore + bodyScore) >= MIN_HIT_SCORE;
    // ⚠️ 这一层试过四种判据，前三种都不行，选第四种，记录在此防止回退：
    //
    //  判据 A「matched/expanded >= 1/3」：`expanded` 含同义扩展和 2 字滑窗碎片，
    //    「卡片不出」一词命中也被压成 1/4=0.25 ⇒ 正常查询被挡（实测）。
    //  判据 B「matched/tokens >= 1/3」：`tokens` 仍是一句话切出的十几个碎片，
    //    假查询靠 `不存在`/`东西` 照样过 ⇒ 命中 6 条（实测）。
    //  判据 C「主词必须命中」：长句里"最长词"就是整句，整句搜不到；
    //    短句里"最长词"仍是碎片 ⇒ 假查询仍命中 3~4 条（实测）。
    //  判据 D「必须结构命中或正文命中≥2词」：**同样挡不住**——
    //    `不存在` 被切成 `不存`/`存在`，而 `存在` 是技术文档里到处都是的真词
    //    （「是否存在」「不存在该服务」），于是假查询照样命中 6 条（实测）。
    //
    //  结论（判据 D'，现在）：**词法层面无法区分"假查询"与"真查询"**——
    //  因为用户编的假句子里用的也是真词。继续加判据只会误伤正常查询
    //  （实测 A/B/C/D 每一版都先挡掉了「卡片不出」这类真实查询）。
    //  所以这里只保留**质量门槛**：结构命中（标题/别名/小标题/指针）直接算；
    //  纯正文命中要求至少两个词，挡掉"只沾一个碎片"的最弱情形。
    //  剩下的误命中交给**排序**（结构分远高于正文分）和**0 命中文案**去兜底：
    //  模型看到"命中理由里只有正文"就该警惕，而不是当权威。
    const qualityHit = structScore > 0 || matched.length >= 2;
    if (okScore && qualityHit) {
      // 流水账（`00-演进/*`）是"什么都提一句"的变更史，几乎对任何查询都有正文命中。
      // 真机实测（2026-12-08）：搜「前缀缓存命中率上不去」，第 3 条就是
      // `00-演进/2026-11`（534 KB 流水账）——它抢走了本该给业务条目的位置。
      // 结论：**流水账一律排在业务条目后面**（不是不返回，是不占前排）。
      const isChronicle = leaf.path.startsWith('00-演进/') || /(^|\/)演进记录\.md$/.test(leaf.path);
      scored.push({
        leaf,
        score: Math.round(score * 100) / 100,
        matched,
        where,
        structScore,
        isChronicle,
        // 结构命中也按体积打折，但**只打到 50% 为止**：
        // 大文件里的小标题同样可信（它是人写的提纲），不能像正文那样被压到近乎 0；
        // 但同一个查询下，200KB 的日志和 5KB 的专题都命中标题时，专题更该在前面。
        structRank: structScore * (0.5 + 0.5 * Math.min(1, 16384 / Math.max(1, leaf.bytes))),
      });
    } else if ((structScore + bodyScore) > 0) {
      // 够不上门槛的，进"沾边"池 —— 0 命中时给方向用，不冒充命中
      weak.push({ leaf, score: Math.round(score * 100) / 100, matched, where });
    }
  }

  // 排序：业务条目永远在流水账之前，然后才比结构分、总分、编号。
  // 这一层是 2026-12-08 真机加的：不加的话，534 KB 的流水账会挤掉真正的答案。
  scored.sort((a, b) => (Number(a.isChronicle) - Number(b.isChronicle))
    || (b.structRank - a.structRank)
    // 2026-12-09 用户定：命中数量多的优先显示 —— 命中的词越多越可能有用，
    // 排在分数之前，避免"多命中但分数略低"的条目被 max 截在世界外。
    || (b.matched.length - a.matched.length)
    || (b.score - a.score) || (a.leaf.id < b.leaf.id ? -1 : 1));

  const hits = scored.slice(0, max).map((row) => ({
    id: row.leaf.id,
    path: row.leaf.path,
    title: row.leaf.title,
    score: row.score,
    matched: row.matched.slice(0, 8),
    where: row.where,
  }));

  // 近似候选：两条来源合并，0 命中时给模型一个方向，别让它空手回去。
  //   ① `weak`：分词命中了但**够不上门槛**的（更准，因为它真的匹配上了查询词）；
  //   ② `nearest`：按字符重叠挑的（兜底，用于口径完全跑偏时）。
  // 先 weak 后 nearest，去重后取 max 条。
  let nearMisses = [];
  if (hits.length === 0) {
    weak.sort((a, b) => (b.score - a.score) || (a.leaf.id < b.leaf.id ? -1 : 1));
    nearMisses = weak.slice(0, max).map((row) => ({
      id: row.leaf.id,
      path: row.leaf.path,
      title: row.leaf.title,
      overlap: Math.round(Math.min(1, row.score / MIN_HIT_SCORE) * 100) / 100,
      matched: row.matched.slice(0, 4),
    }));
    const seen = new Set(nearMisses.map((n) => n.id));
    for (const n of nearest(leaves, keyword, max)) {
      if (nearMisses.length >= max) break;
      if (seen.has(n.id)) continue;
      nearMisses.push(n);
    }
  }

  return {
    hits,
    /**
     * 够得上门槛的**全部**条数（不是截断后的）。
     *
     * 为什么要带出来：`max` 只决定"这一次显示几条"，模型看不到被截掉了多少，
     * 就会误以为"命中 6 条就是全部" —— 那是一种静默遗漏。带上 total，
     * 调用方才有办法如实说"另有 N 条没显示"。
     */
    total: scored.length,
    query: { keyword, tokens, expanded: [...expanded] },
    nearMisses,
  };
}

/**
 * 0 命中时的兜底：按**字符重叠**挑最沾边的几条。
 *
 * 为什么单独做一份而不复用 `searchMemory`：
 *   · 分词后一个词都不中时，说明口径偏得很远，得退回字面重叠；
 *   · 这一份**不参与打分排序**，只用来"给个方向"，避免虚高的分数骗人。
 *
 * @param {Array} leaves
 * @param {string} keyword
 * @param {number} max
 * @returns {Array<{id: string, path: string, title: string, overlap: number}>}
 */
export function nearest(leaves, keyword, max = 5) {
  const chars = [...new Set([...String(keyword ?? '').toLowerCase()].filter((c) => /[\u4e00-\u9fff a-z0-9]/.test(c)))];
  if (chars.length === 0) return [];
  const rows = leaves.map((leaf) => {
    const text = `${leaf.title ?? ''} ${leaf.path ?? ''}`.toLowerCase();
    let overlap = 0;
    for (const c of chars) if (text.includes(c)) overlap += 1;
    return { id: leaf.id, path: leaf.path, title: leaf.title, overlap: overlap / chars.length };
  }).filter((row) => row.overlap > 0);
  rows.sort((a, b) => (b.overlap - a.overlap) || (a.id < b.id ? -1 : 1));
  return rows.slice(0, max).map((row) => ({ ...row, overlap: Math.round(row.overlap * 100) / 100 }));
}

/**
 * 从叶子正文里抽"以后真会搜的词"。
 *
 * 为什么要机器抽（人工填的只有 13%）：
 *   · 408 条索引行里只有 52 条写了「关键词：」，87% 只有一种可搜写法；
 *   · 让人回头补 355 条不现实，模型也不会记得 —— 于是"搜不到"注定发生。
 *
 * 抽取来源按可信度排序：
 *   1. 文件名去掉编号（最稳）
 *   2. 正文里出现的 `函数名()` / `文件名.js` / `xxx.md` / `报错原文`
 *   3. 正文第一个 `## 一句话` 节里的短语
 *
 * @param {object} leaf
 * @param {string} body 正文
 * @returns {string[]} 去重后的别名（不超过 12 个）
 */
export function extractAliases(leaf, body) {
  const out = new Set();
  const add = (value) => {
    const word = String(value ?? '').trim();
    if (word.length < 2 || word.length > 30) return;
    if (STOP_WORDS.has(word.toLowerCase())) return;
    out.add(word);
  };

  add(String(leaf?.title ?? ''));
  const baseName = String(leaf?.title ?? '');
  if (baseName !== '') add(baseName);

  const text = String(body ?? '');
  // 函数名、文件名、常量名：都是"以后真会搜"的东西
  for (const m of text.matchAll(/([A-Za-z_$][A-Za-z0-9_$]{2,})\s*\(/g)) add(String(m[1]));
  for (const m of text.matchAll(/`([^`\n]{2,30})`/g)) add(String(m[1]));
  for (const m of text.matchAll(/([^\/\s]+\.[a-z]{2,4})\b/g)) add(String(m[1]));

  // 「一句话」节：往往就是最好的别名来源（它是"这个功能叫什么"的规范表达）
  const oneLine = text.match(/^##\s*(?:一句话|是什么)\s*\n+([^\n#]{4,120})/m);
  if (oneLine !== null) {
    for (const piece of String(oneLine[1]).split(SPLIT_RE)) add(piece);
  }

  return [...out].slice(0, 12);
}

/**
 * 解析"速查"的章节骨架（用于地图里的"速查章节"那一截）。
 *
 * 只取二级标题，不读正文 —— 地图要的是结构，不是内容。
 *
 * @param {string} quickText
 * @returns {Array<{title: string, line: number}>}
 */
export function parseQuickSections(quickText) {
  const out = [];
  const lines = String(quickText ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^##\s+(.*)$/);
    if (m !== null) out.push({ title: m[1].trim(), line: i + 1 });
  }
  return out;
}

/** 路径分隔符归一（Windows 下 `\` 与 `/` 混用时比较才不会假不等）。 */
export function normalizeRel(p) {
  return String(p ?? '').split(sep).join('/');
}
