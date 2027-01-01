/**
 * 记忆树的**写入层**：编号注册表、挂载校验、叶子模板、会话链接。
 *
 * 为什么单独一层（2026-12-07 用户的设计）：让工具接管"结构"，而不是接管"正文"。
 *   · 工具管：编号 ↔ 路径的对应、挂载位置是否合法、别名是否齐、来源对话是否存在；
 *   · 人管（也允许工具写）：正文内容、措辞、结论。
 *
 * 这条线很关键：如果工具"完全接管" markdown 文件格式，一旦工具出 bug，
 * 人就失去手工修复这条退路。所以文件永远是**纯 markdown、可手改、可 diff**，
 * 工具只维护其中"结构性的那几行"。
 *
 * ## 编号为什么不改文件名
 *
 * 实测（2026-12-07）：文件名前缀是**分类内编号**，跨类重复 29 组；但**类内 0 冲突**。
 * 所以全局唯一编号 = `大类号.类内号`（如 `02.10`），**不需要重命名任何文件**，
 * 也就不需要改任何已有指针。编号只是注册表里的一行，坏了还能从目录重建。
 *
 * ## 会话链接为什么做成"能指认"而不是"能跳转"
 *
 * 会话 id 只有宿主管着（`agent.session.id`），插件拿到的只是一份快照；
 * 会话会删、会改名，别名稳定性低于 uuid，而 uuid 又可能变。
 * 所以链接要能**指认**（别名 + 原话摘要 + 日期），不要承诺能一键跳回去 ——
 * 宿主接口一变，跳转就断，断了还不如没有。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DETAIL_DIR_NAME, buildTree, extractAliases } from './memory-tree.js';

/** 叶子模板的五个必备节（用户 2026-12-07 定的，体检实测"牵连"只有 9%）。 */
export const LEAF_SECTIONS = Object.freeze([
  { key: 'oneLine', title: '一句话', hint: '这个功能／这件事是什么，一句话。也用来抽别名。' },
  { key: 'how', title: '具体怎么做', hint: '关键函数、文件:行号、机制。**写清"改哪里"**。' },
  { key: 'touches', title: '牵连', hint: '**改这里会动到谁**：谁调用它、谁依赖它的行为、别处有哪些约定与它耦合。' },
  { key: 'verify', title: '怎么验证', hint: '跑什么命令／看哪一行日志／什么现象算成功。' },
  { key: 'unsure', title: '没把握', hint: '没验证过的部分、已知坑、还欠什么。别把推断写成结论。' },
]);

/**
 * 校验一片叶子是否符合五节模板。
 *
 * 为什么用"软提醒"而不是拒写：新规矩立刻硬拦，会把正在干活的人卡死
 * （本项目已有多起"闸门拦到死锁"的教训）。所以缺节只提醒，不失败。
 *
 * @param {string} text 叶子正文。
 * @returns {{missing: string[], present: string[], ok: boolean}}
 */
export function checkLeafSections(text) {
  const src = String(text ?? '');
  const heads = src.split(/\r?\n/).filter((l) => /^##\s+/.test(l)).map((l) => l.replace(/^##\s+/, '').trim());
  const present = [];
  const missing = [];
  const empty = [];
  // 有了标题但正文仍是模板占位语，等于没写。
  // 但这两件事必须分开报：模板刚生成时必然全是占位语，
  // 若把它算成"缺节"，连模板本身都会被判不合格（2026-12-08 的教训）。
  // 所以 ok 只看**标题在不在**，占位单独进 empty，由体检去暴露"空壳叶子"。
  const isPlaceholder = (body) => body.includes('（还没写');
  for (const sec of LEAF_SECTIONS) {
    // 标题只要包含关键词就算（允许"## 牵连：谁会被带下水"这种自然写法）
    const hit = heads.some((h) => h.includes(sec.title));
    if (!hit) { missing.push(sec.title); continue; }
    const m = src.match(new RegExp('^##\\s+' + sec.title + '[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s+|$)', 'm'));
    if (m && isPlaceholder(m[1])) empty.push(sec.title);
    present.push(sec.title);
  }
  return { missing, present, empty, ok: missing.length === 0 };
}

/**
 * 生成一份符合五节模板的新叶子。
 *
 * 「牵连」那节的占位语是刻意写实的：它要回答的是
 * **"改这里会动到谁、哪条约定会被破"**——这类知识现在知道、以后大概率不知道，
 * 所以必须在写的时候就留下，不能等出事再回头查。
 * 占位语留着不写＝这节等于没写，因此 checkLeafSections 会把占位当"缺"（2026-12-08）。
 * @param {{title: string, oneLine?: string, how?: string, touches?: string,
 *   verify?: string, unsure?: string, sources?: string[]}} input
 * @returns {string}
 */
export function renderLeaf(input) {
  const title = String(input?.title ?? '').trim() || '未命名';
  const body = (key, fallback) => {
    const value = String(input?.[key] ?? '').trim();
    return value === '' ? fallback : value;
  };
  const parts = [
    `# ${title}`,
    '',
    '## 一句话',
    // 2027-01-01：写的时候带上用户平时的叫法/别名——下次他张口说的是这个，不是正式名。
    body('oneLine', '（还没写：这个功能一句话说清是什么；带上用户平时的叫法／别名）'),
    '',
    '## 具体怎么做',
    // 2027-01-01：凸显「后续容易漏的」，一眼能看出的简略写。
    body('how', '（还没写：关键函数、文件:行号、机制）——凸显容易漏的（反直觉的坑、约定、为什么），一眼能看出的简略写'),
    '',
    '## 牵连',
    body('touches', '（还没写：改这里会动到谁、谁依赖它、哪些约定与它耦合）'),    '',
    '## 怎么验证',
    body('verify', '（还没写：跑什么命令、看哪行日志算成功）'),
    '',
    '## 没把握',
    body('unsure', '（还没写：没验证过的部分、已知坑）'),
  ];
  const sources = Array.isArray(input?.sources) ? input.sources.filter((s) => String(s ?? '').trim() !== '') : [];
  if (sources.length > 0) {
    parts.push('', '## 来源对话', ...sources.map((s) => `- ${s}`));
  }
  return parts.join('\n') + '\n';
}

/**
 * 在树里找一片叶子：先按编号精确命中，再按路径/标题片段兜底。
 *
 * @param {ReturnType<typeof buildTree>} tree
 * @param {string} hint 编号（`02.10`）或文件名/标题片段。
 * @returns {object|undefined}
 */
export function findLeaf(tree, hint) {
  const needle = String(hint ?? '').trim();
  if (needle === '') return undefined;
  // ① 编号精确
  if (tree.byId.has(needle)) return tree.byId.get(needle);
  // ② 编号大小写/空格容错（`02.10` vs `02.10 `）
  const norm = needle.replace(/\s+/g, '');
  for (const [id, leaf] of tree.byId) {
    if (id.replace(/\s+/g, '') === norm) return leaf;
  }
  // ③ 路径或标题包含
  const lower = needle.toLowerCase();
  const byPath = tree.leaves.find((leaf) => leaf.path.toLowerCase().includes(lower));
  if (byPath !== undefined) return byPath;
  return tree.leaves.find((leaf) => String(leaf.title ?? '').toLowerCase().includes(lower));
}

/**
 * 校验"挂载位置"是否合法，并给出建议编号。
 *
 * 为什么必须有这一步：写入侧不限位置，就会出现"速查之下全都混在一起"
 * —— 那正是用户 2026-12-07 说的"最糟糕的情况"。挂载时校验，是把结构
 * 从"事后整理"变成"写入时的必填动作"。
 *
 * @param {ReturnType<typeof buildTree>} tree
 * @param {string} mountHint 大类名/编号，如 `02-闸门体系` 或 `02`。
 * @returns {{ok: boolean, major?: string, nextId?: string, error?: string, candidates?: string[]}}
 */
export function resolveMount(tree, mountHint) {
  const majors = tree.categories.filter((c) => c.kind === 'major');
  const hint = String(mountHint ?? '').trim();
  if (hint === '') {
    return { ok: false, error: '必须给挂载位置（大类名或编号，如 `02-闸门体系`／`02`）。没给位置就没法归类。' };
  }

  // ── 路径穿越防线（2026-12-13 极端情况审计）─────────────────────────────
  // `mount` 是**模型给的字符串**，而平铺项目分支会"接受任意挂载位置"当新大类名。
  // 实测（tools/_fuzz-pure.mjs 之后的专项）：`mount: "../../外面"` 会被原样接受，
  // 之后 `join(记忆根, '功能详解', '../../外面')` 就落到了记忆根**之外** ——
  // 模型一句话就能把文件写到项目里任意位置，这不是能力，是漏洞。
  // 拦法：分层用的 `/` 允许（别的项目确实会用 `人物/配角` 这种），但
  //   · 任何一段是 `..` / `.`   → 拒
  //   · 含盘符 `:` 或 UNC/绝对开头（`/` `\`）→ 拒
  //   · 净化为空                  → 拒
  const rawSegments = hint.split(/[/\\]+/).map((seg) => seg.trim());
  if (hint.startsWith('/') || hint.startsWith('\\') || hint.includes(':')) {
    return { ok: false, error: `挂载位置不能是绝对路径或盘符路径：「${hint}」。给大类名或编号就行。` };
  }
  if (rawSegments.some((seg) => seg === '..' || seg === '.')) {
    return { ok: false, error: `挂载位置里不许有「..」或「.」这类相对路径段：「${hint}」。` };
  }
  const cleanSegments = rawSegments
    .map((seg) => seg.replace(/[\\/:*?"<>|]/g, '').trim())
    .filter((seg) => seg !== '');
  if (cleanSegments.length === 0) {
    return { ok: false, error: `挂载位置里没有可用字符：「${hint}」。` };
  }
  const safeHint = cleanSegments.join('/');

  // ── 兼容平铺项目（2026-12-08）────────────────────────────────────────
  // 别的项目（如神临那边）可能根本没有"大类"这一层，`记忆/` 下就是一堆平铺 .md。
  // 此时 `majors` 为空，原先必然走到下面的"没有这个大类"，导致 `create` 永远失败
  // ——那等于"这套玩法只能给本插件自己的项目用"，与"兼容其他项目"的目标相反。
  //
  // 现在：没有大类结构时，接受任意挂载位置，按**新大类**处理（父目录＝记忆根）。
  // 也就是说，模型可以借这套工具把一个平铺项目**逐步整理成有分类的树**，
  // 而不必先手工建好目录。
  if (majors.length === 0) {
    // 平铺项目第一次建类时，目标目录还不存在，`nextNo` 从 1 开始。
    // 但**不能恒为 1**：第二次 create 会撞上 `01-xxx.md`（真机语义下必然发生）。
    // 所以这里扫一下 `功能详解/<hint>/` 里已有的编号，取最小空缺。
    let nextNo = 1;
    try {
      const dir = join(tree.memoryRoot ?? '', DETAIL_DIR_NAME, safeHint);
      if (existsSync(dir)) {
        const used = new Set();
        for (const e of readdirSync(dir)) {
          const m = e.match(/^(\d{1,2})-(?!\d)/);
          if (m) used.add(Number(m[1]));
        }
        // 取最小空缺号（与有大类分支的策略保持一致）
        nextNo = 1;
        while (used.has(nextNo)) nextNo += 1;
      }
    } catch {
      nextNo = 1;
    }
    return {
      ok: true,
      majorName: safeHint,
      majorNo: '',
      parentDir: '',
      nextNo,
      nextId: String(nextNo).padStart(2, '0'),
      flat: true,
      note: `这个项目还没有分类结构，将新建大类「${safeHint}」（目录建在记忆根下）。`,
    };
  }

  const lower = hint.toLowerCase();
  const major = majors.find((m) => m.name === hint)
    ?? majors.find((m) => m.name.startsWith(hint))
    ?? majors.find((m) => (m.name.match(/^(\d+)/) ?? [])[1] === hint)
    ?? majors.find((m) => m.name.toLowerCase().includes(lower));
  if (major === undefined) {
    return {
      ok: false,
      error: `没有这个大类：「${hint}」。现役大类：${majors.map((m) => m.name).join('、')}`,
      candidates: majors.map((m) => m.name),
    };
  }
  const majorNo = (major.name.match(/^(\d+)/) ?? [])[1] ?? '';
  // 下一个可用类内号。
  //
  // ⚠️ 2026-12-08 真机审计发现：原来取"最大号 + 1"，而实际目录里有大量空缺
  // （05 类只剩 28 个却已用到 50 号，10–49 全空）。于是新叶子会分到 `05.51`，
  // 编号一路膨胀、越来越难读，也让人误以为中间删过 20 多篇。
  // 现改为：**优先补最小的空缺号**；只有当空缺号全用完才取最大号 + 1。
  // 这不影响唯一性，也不会撞到任何已有文件（空缺号本来就没人用）。
  //
  // 编号**从路径的文件名解析**，不从 `leaf.id` 拆：
  // 大类名不含数字时（别的项目的 `人物/`），`leaf.id` 会退化成相对路径，
  // `split('.').pop()` 得到的是 `01-主角设定` 这种串、`Number()` 变 NaN 被过滤掉，
  // 于是 used 为空、每次都分配 01 ⇒ 第二次 create 撞名（2026-12-08 回归实测）。
  const used = tree.leaves
    .filter((leaf) => leaf.major === major.name)
    .map((leaf) => {
      const base = String(leaf.path).split('/').pop() ?? '';
      const m = base.match(/^(\d{1,2})-(?!\d)/);
      return m === null ? Number.NaN : Number(m[1]);
    })
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  let next;
  const usedSet = new Set(used);
  next = 1;
  while (usedSet.has(next)) next += 1;
  // 兜底：若最小空缺号离谱地小于现有规模（比如有人刻意从 40 号开始编号），
  // 仍然可用——空缺号一定是没人占的，安全。
  //
  // ⚠️ `nextNo` 必须返回**数字**，只在 `nextId` 里补前导零。
  // 2026-12-08 踩过：这里返回了字符串 `'01'`，而平铺兼容分支用
  // `while (used.has(n)) n += 1` 按数字比对，于是永远判"没被占用"、
  // 第二次 create 必然撞名（回归直接红）。
  const nextIdNo = String(next).padStart(2, '0');
  return {
    ok: true,
    major: major.name,
    nextId: majorNo === '' ? nextIdNo : `${majorNo}.${nextIdNo}`,
    nextNo: next,
  };
}

/**
 * 生成新叶子应落在的文件名（**只在需要新建文件时用**；已有编号走 modify）。
 *
 * @param {{nextNo: string, slug: string}} input
 * @returns {string}
 */
export function newLeafFileName(input) {
  const no = String(input?.nextNo ?? '').trim().padStart(2, '0');
  // 文件名里的非法字符要换掉：Windows 不允许 `\ / : * ? " < > |`
  const slug = String(input?.slug ?? '条目')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, '')
    .slice(0, 40) || '条目';
  // 连续点号收拾成单个点：`../../evil` 去掉分隔符后还剩 `....evil`，
  // 虽然只是单段文件名（不会穿越），但这种名字在部分工具/脚本里会被误当成相对路径。
  // 只清理**连续**点号，正常名字（`07-压测.复盘.md`）不受影响。
  return `${no}-${slug}.md`.replace(/\.{2,}/g, '.');
}

/**
 * 会话别名表：`记忆/会话别名.md`。
 *
 * 为什么要有（2026-12-07 体检）：91 个叶子里只有 4 个出现过 session uuid，
 * 速查里「来源对话」出现 0 次 —— 记录和对话之间**没有任何可追溯的链**。
 * 而会话本身没有标题（`session-modes.json` 只有 defaults/fallback/sessions/lastActive），
 * 因此需要一张"id → 可读别名"的本地表，由插件维护。
 *
 * 格式（人能读、机器能解析）：
 * ```
 * ## 工具全消失排查
 * - sid: 1aaff773-4919-4c6f-b4e2-647c1439c7d9
 * - 起于: 2026-12-06
 * - 首轮原话: 已重启，检验是否修理完成
 * ```
 *
 * @param {string} memoryRoot
 * @returns {string} 文件绝对路径
 */
export function aliasTablePath(memoryRoot) {
  return join(memoryRoot, '会话别名.md');
}

/**
 * 从一轮原话里生成可读别名（短、去掉标点、最多 24 字）。
 *
 * @param {string} text
 * @returns {string}
 */
export function aliasFromAsk(text) {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/[“”"'`]/g, '')
    .trim();
  if (cleaned === '') return '';
  // 用户常以「1、… 2、…」分条：**只取第一条**，否则别名会把整段用户原话吞进来。
  // （2026-12-07 踩过：`1、已重启，检验… 2、顺带一提…` 全长被当成一个别名。）
  const numbered = cleaned.match(/^(?:[\d０-９]+[、.．)）]\s*)(.*)$/);
  const stripped = numbered !== null ? numbered[1] : cleaned;
  // 取第一个自然停顿之前的部分：别名要短，长了就不叫别名了。
  // `，` 也算停顿（中文里它经常就是第一条的结尾）。
  const cut = stripped.split(/[。！？!?\n；;：:，]/)[0].trim();
  return (cut === '' ? stripped : cut).slice(0, 24);
}

/**
 * 解析别名表（供 link/read 模式复用）。
 *
 * @param {string} text
 * @returns {Array<{name: string, sid: string, since: string, firstAsk: string}>}
 */
export function parseAliasTable(text) {
  const out = [];
  let current = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const h = line.match(/^##\s+(.*)$/);
    if (h !== null) {
      if (current !== null && current.name !== '') out.push(current);
      current = { name: h[1].trim(), sid: '', since: '', firstAsk: '' };
      continue;
    }
    if (current === null) continue;
    const kv = line.match(/^\s*-\s*(sid|起于|首轮原话)\s*[:：]\s*(.*)$/);
    if (kv === null) continue;
    if (kv[1] === 'sid') current.sid = kv[2].trim();
    else if (kv[1] === '起于') current.since = kv[2].trim();
    else if (kv[1] === '首轮原话') current.firstAsk = kv[2].trim();
  }
  if (current !== null && current.name !== '') out.push(current);
  return out;
}

/**
 * 追加或更新一条会话别名（同一 sid 只保留一条，更新时原地替换，不叠加）。
 *
 * @param {string} tableText 现有全文（空串则新建）。
 * @param {{name: string, sid: string, since?: string, firstAsk?: string}} entry
 * @returns {string} 新全文
 */
export function upsertAlias(tableText, entry) {
  const sid = String(entry?.sid ?? '').trim();
  const name = String(entry?.name ?? '').trim();
  if (sid === '' || name === '') return String(tableText ?? '');
  const existing = parseAliasTable(tableText);
  const head = '# 会话别名\n\n'
    + '（插件维护：`sid` 是宿主给的会话标识，`别名` 从首轮原话自动生成。'
    + '记录叶子里的「来源对话」就指这里，便于回看"那次到底定了什么"。）\n';
  const rows = existing.filter((row) => row.sid !== sid);
  rows.push({
    name,
    sid,
    since: String(entry?.since ?? '').trim(),
    firstAsk: String(entry?.firstAsk ?? '').trim().slice(0, 80),
  });
  const body = rows.map((row) => [
    `## ${row.name}`,
    `- sid: ${row.sid}`,
    row.since === '' ? undefined : `- 起于: ${row.since}`,
    row.firstAsk === '' ? undefined : `- 首轮原话: ${row.firstAsk}`,
  ].filter(Boolean).join('\n')).join('\n\n');
  return head + '\n' + body + '\n';
}

/**
 * 给一片叶子补「来源对话」一节（已存在就不重复加）。
 *
 * 双向链接的"叶子→会话"那一半：叶子记下它是哪个对话产出的。
 *
 * @param {string} text 叶子正文
 * @param {string} source 一行来源描述（如 `工具全消失排查 · 1aaff773 · 2026-12-06`）
 * @returns {{text: string, added: boolean}}
 */
export function appendSource(text, source) {
  const line = String(source ?? '').trim();
  if (line === '') return { text: String(text ?? ''), added: false };
  const body = String(text ?? '').trimEnd();
  const idx = body.indexOf('## 来源对话');
  if (idx >= 0) {
    // 已有这一节：只要没记过同一行，就追加
    const end = body.indexOf('\n## ', idx + 4);
    const section = body.slice(idx, end < 0 ? body.length : end);
    if (section.includes(line)) return { text: body + '\n', added: false };
    const lastLine = end < 0 ? body.length : end;
    const patched = body.slice(0, lastLine).trimEnd() + `\n- ${line}\n` + (end < 0 ? '' : body.slice(end));
    return { text: patched, added: true };
  }
  return { text: body + `\n\n## 来源对话\n\n- ${line}\n`, added: true };
}

/**
 * 记忆树体检：孤儿叶子、死指针、编号重复、缺节、体积热点。
 *
 * 这些是"索引慢慢烂掉"的五种典型形态，一次全查出来，免得靠人回头看。
 *
 * @param {{memoryRoot: string, quickText?: string}} input
 * @returns {object}
 */
export function checkMemoryHealth(input) {
  const memoryRoot = String(input?.memoryRoot ?? '');
  const tree = buildTree(memoryRoot);
  const quickText = String(input?.quickText ?? '');
  const readBody = (leaf) => {
    try { return readFileSync(leaf.full, 'utf8'); } catch { return ''; }
  };

  // ① 编号重复（真机 29 组撞车，现在是硬判据）
  const idCount = new Map();
  for (const leaf of tree.leaves) idCount.set(leaf.id, (idCount.get(leaf.id) ?? 0) + 1);
  const dupIds = [...idCount.entries()].filter(([, n]) => n > 1).map(([id, n]) => ({ id, n }));

  // ② 孤儿：速查里完全没提到的叶子
  const orphans = tree.leaves.filter((leaf) => {
    // 流水账不参与"孤儿"统计：`00-演进/*`、`演进记录.md` 是搬出去的变更史，
    // 它们的"索引"在速查里本来就只写一行 `00-演进/`，逐篇要求指针没意义。
    // 真机实测（2026-12-08）：不排除的话 34 个孤儿里混进 3 个流水账。
    if (leaf.path.startsWith('00-演进/') || /(^|\/)演进记录\.md$/.test(leaf.path)) return false;
    const stem = leaf.path.replace(/\.md$/, '').split('/').pop();
    if (quickText.includes(leaf.id) || quickText.includes(stem)) return false;
    // 速查里常常只写"编号 + 标题的一部分"（标题长、带括号后缀），
    // 只比整串 stem 会把它们全判成孤儿（真机：34 个孤儿里大半是这个原因）。
    // 这里放宽到"编号出现 + 标题前 12 字出现"就算有指针。
    const noPrefix = stem.replace(/^\d{1,2}-/, '');
    const head = noPrefix.slice(0, 12);
    if (head.length >= 6 && quickText.includes(head)) return false;
    return true;
  });

  // ③ 死指针：速查里提到 `NN-文件名.md` 但文件不存在
  //
  // ⚠️ 两个真机误报/漏报（2026-12-08 重启后实测抓到），都必须防住：
  //   · 误报：`20261022-144126.md`、`26-11-23-1407.md`、`22-144126.md` 是**日期时间戳**，
  //     被 `(\d{1,2})-…\.md` 当成叶子名 ⇒ 6 个死指针里 4 个是假的。
  //     判据：主体必须是"非纯数字"，且整串里不许出现第二段连字符数字。
  //   · 漏报：速查写 `27-关键词检索的三个病灶与读取方式重构.md`，
  //     真实文件名却带 `（待议）` 后缀 ⇒ 精确比对会把它判成死指针（假）。
  //     判据：**编号相同 + 名字前缀相容**即算存在。
  const leafNames = tree.leaves.map((leaf) => leaf.path.split('/').pop());
  const deadPointers = [];
  for (const m of quickText.matchAll(/(\d{1,2})-([^\s/\\|`]+?)\.md/g)) {
    const no = m[1];
    const body = m[2];
    // 排除日期/时间戳：主体是纯数字，或本身就是 `11-23-1407` 这种
    if (/^\d+$/.test(body) || /^\d+-\d+/.test(body)) continue;
    const name = `${no}-${body}.md`;
    const hit = leafNames.some((leafName) => {
      if (leafName === name) return true;
      // 同编号 + 名字前缀相容（任一方是另一方的前缀）⇒ 指向的就是它
      const leafNo = (leafName.match(/^(\d{1,2})-(?!\d)/) ?? [])[1];
      if (leafNo !== no) return false;
      const leafBody = leafName.replace(/^\d{1,2}-/, '').replace(/\.md$/, '');
      const wantBody = body.replace(/\.md$/, '');
      const shorter = leafBody.length <= wantBody.length ? leafBody : wantBody;
      return shorter.length >= 4
        && (leafBody.startsWith(wantBody.slice(0, shorter.length))
          || wantBody.startsWith(leafBody.slice(0, shorter.length)));
    });
    if (!hit) deadPointers.push(name);
  }

  // ④ 缺节 / 空节
  // 分开报：缺节＝连标题都没有（结构坏）；空节＝标题在、正文还是模板占位语（内容欠账）。
  // 后者才是「牵连」这类知识最容易漏的地方——壳看上去齐全，实际一个字没写。
  const missingSections = [];
  const emptySections = [];
  for (const leaf of tree.leaves) {
    const res = checkLeafSections(readBody(leaf));
    if (!res.ok) missingSections.push({ id: leaf.id, path: leaf.path, missing: res.missing });
    if (Array.isArray(res.empty) && res.empty.length > 0) {
      emptySections.push({ id: leaf.id, path: leaf.path, empty: res.empty });
    }
  }

  // ⑤ 体积热点
  const big = [...tree.leaves].sort((a, b) => b.bytes - a.bytes).slice(0, 5)
    .map((leaf) => ({ id: leaf.id, path: leaf.path, kb: Math.round(leaf.bytes / 1024) }));

  return {
    leaves: tree.leaves.length,
    dupIds,
    orphans: orphans.map((leaf) => ({ id: leaf.id, path: leaf.path })),
    deadPointers: [...new Set(deadPointers)],
    missingSections,
    emptySections,
    big,
    // 一句话判据：这几项全为零才算健康
    healthy: dupIds.length === 0 && orphans.length === 0 && deadPointers.length === 0,
  };
}

/**
 * 把叶子正文按"结构段"切开，供 modify 模式的 `appendSection`／`replaceSection` 用。
 *
 * @param {string} text
 * @returns {Array<{title: string, start: number, end: number}>}
 */
export function splitSections(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const marks = [];
  lines.forEach((line, i) => {
    const m = line.match(/^##\s+(.*)$/);
    if (m !== null) marks.push({ title: m[1].trim(), i });
  });
  return marks.map((mark, k) => ({
    title: mark.title,
    start: mark.i,
    end: (k + 1 < marks.length ? marks[k + 1].i : lines.length),
  }));
}

/**
 * 在正文里追加／替换一节（纯函数，便于测试）。
 *
 * @param {string} text 原正文
 * @param {'append'|'replace'} mode
 * @param {string} title 节标题（不含 `## `）
 * @param {string} body 节正文
 * @returns {{text: string, changed: boolean, existedBefore: boolean}}
 */
export function putSection(text, mode, title, body) {
  const t = String(title ?? '').trim();
  const b = String(body ?? '').trim();
  if (t === '') return { text: String(text ?? ''), changed: false, existedBefore: false };
  const lines = String(text ?? '').split(/\r?\n/);
  const secs = splitSections(text);
  const found = secs.find((s) => s.title.includes(t));
  const block = [`## ${t}`, '', b].join('\n');
  if (mode === 'replace') {
    if (found === undefined) {
      return { text: lines.join('\n').replace(/\s*$/, '') + '\n\n' + block + '\n', changed: true, existedBefore: false };
    }
    const before = lines.slice(0, found.start);
    const after = lines.slice(found.end);
    return { text: [...before, block, ...after].join('\n'), changed: true, existedBefore: true };
  }
  // append：有同名节就接在它末尾，没有就新建在文末
  if (found !== undefined) {
    const head = lines.slice(0, found.end).join('\n').replace(/\s*$/, '');
    const tail = lines.slice(found.end);
    return { text: [head, '', b, ...tail].join('\n'), changed: true, existedBefore: true };
  }
  return { text: lines.join('\n').replace(/\s*$/, '') + '\n\n' + block + '\n', changed: true, existedBefore: false };
}

/**
 * 确保目录存在（写叶子前用）。
 *
 * @param {string} dir
 */
export function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}
