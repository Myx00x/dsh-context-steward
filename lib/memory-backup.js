/**
 * 记忆临时备份：每轮把几本关键记忆复制一份，最多留 3 轮，供"写坏了"时回滚。
 *
 * 用户 2026-11-25 提的动机很具体：一次 `write` 覆盖把 `35-…md` 前八节抹掉，
 * 项目没有 git、没有备份目录、覆盖还不进回收站 —— 记录规范管"记什么"，
 * 管不住"写坏了怎么恢复"。这个模块补的就是那一环。
 *
 * ## 三条高危，以及这里的对策
 *
 * 1. **备份到坏版本**：若某轮已把文件写坏，轮末快照就是坏的。
 *    对策：复制前比对"行数是否骤降 >50%"，骤降就**不覆盖**已有备份并留痕。
 *    再配合保留 3 轮，坏一轮还能退回前两轮。
 * 2. **轮号取不到**：`hostTurn` 缺失时若退回 0，所有轮会挤进 `round-0` 互相覆盖。
 *    对策：`turn <= 0` **直接不备份**并留痕，绝不写 `round-0`。
 * 3. **备份被误读**：备份目录在 `记忆\` 下面，扫描/统计若递归进来，
 *    会把旧版本当现役记忆（误报乱码、误判失效）。
 *    对策：本模块只写不读；**凡是扫 `记忆\` 的地方都必须排除 `临时备份`**
 *    （`isBackupPath()` 给外部复用）。
 *
 * ## 另外几条容易踩的
 *
 * - **字符串排序**：`"10" < "9"`。清理必须按数字比较，否则删错轮次。
 * - **一轮内多次写记忆**：同轮重复备份要有幂等判断（内容相同跳过）。
 * - **提示词与事实脱节**：提示词那侧永远**现场扫目录**，不看内存标志
 *   —— 进程重启内存就没了，而磁盘上的备份还在。
 * - **off-by-one**：本项目轮号有 `hostTurn - 2` 的历史坑。
 *   所以这里**只报实测存在的轮号**，绝不自己去推"上一轮是第几轮"。
 */

import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import { MEMORY_SUBDIR } from './core.js';

/** 备份目录名（放在记忆根下）。 */
export const BACKUP_DIR_NAME = '临时备份';

/**
 * 冷存档目录名（放在记忆根下）：超出保留数的「未压缩完整档」搬到这里。
 *
 * ⚠️ 它和 `临时备份` 是**同一类东西**（都是旧版副本），2026-12-05 真机踩到：
 * 读取端只排除了 `临时备份`，于是 `quick_ref_read` 的 detail 下钻
 * 从 `留档` 里翻出一份两个月前的旧速查当正文返回。
 * 任何"扫记忆找现役"的地方都必须同时跳过这两个目录（用 `isColdStoragePath`）。
 */
export const ARCHIVE_DIR_NAME = '留档';

/** 默认保留轮数（含当前这轮）。 */
export const KEEP_ROUNDS = 3;

/** 单文件上限：超过就跳过并留痕（速查正常在 500KB 量级，2MB 已很宽）。 */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** 行数骤降阈值：备份内容比已有备份少一半以上，视为"疑似写坏"。 */
export const SHRINK_RATIO = 0.5;

/**
 * 要备份的文件（**最重要**的几本，按此顺序）。
 *
 * 详解层不整份复制：它文件多、正文长，且真正的"会丢就心疼"的是这四本。
 * 需要更深的历史时，`功能详解` 本身也该由用户自己管版本。
 */
export const BACKUP_FILES = [
  '速查记忆.md',
  '专属错题本.md',
  '铁律记录本.md',
  join('功能详解', '00-项目演进与状态.md'),
];

/** 路径是否落在备份目录内（外部扫描时用来排除）。 */
export function isBackupPath(p) {
  const parts = String(p).split(/[\\/]+/);
  return parts.includes(BACKUP_DIR_NAME);
}

/**
 * 路径是否是**冷存档**：`临时备份` 或 `留档` 之内。
 *
 * 这是"扫记忆找现役正文"唯一该用的判据。`isBackupPath` 只认前者，
 * 保持原样是因为既有测试锁了它的语义；新增扫描一律用这个。
 */
export function isColdStoragePath(p) {
  const parts = String(p).split(/[\\/]+/);
  return parts.includes(BACKUP_DIR_NAME) || parts.includes(ARCHIVE_DIR_NAME);
}

/**
 * 文件名是否是「未压缩完整档」这类快照。
 *
 * 双保险：即使某个完整档被人拷到了备份目录之外（真实现象：
 * `记忆\08-先读速查闸门-未压缩完整档-*.md` 就躺在记忆根下），
 * 也不能被当成现役正文读出来。
 *
 * @param name - 文件名（可含路径，只看 basename）。
 * @param marker - 备份标记（`config.memoryBackupMarker`，默认「未压缩完整档」）。
 */
export function isSnapshotName(name, marker = '未压缩完整档') {
  const tag = typeof marker === 'string' ? marker.trim() : '';
  if (tag === '') return false;
  return basename(String(name ?? '')).toLowerCase().includes(tag.toLowerCase());
}

/**
 * 在若干归档根里找出**现役正文**文件。
 *
 * 与"按根序取第一个命中"的旧做法不同，这里：
 * ① 跳过冷存档目录（`临时备份`／`留档`）与快照文件名；
 * ② 同一文件名的多个候选**按 mtime 取最新** —— 旧副本不能顶包。
 *
 * 只在两个规范位置找（`<根>/<名字>` 与 `<根>/记忆/<名字>`），不递归，
 * 免得把别的同名文件也算成这本记忆。
 *
 * @param roots - 归档根数组（按优先级；单根时与旧行为等价）。
 * @param name - 记忆文件名（如 `速查记忆.md`）。
 * @param marker - 备份标记。
 * @returns 现役文件路径；一个都没有返回空串。
 */
export function resolveLiveMemoryFile(roots, name, marker = '未压缩完整档') {
  const fileName = typeof name === 'string' ? name.trim() : '';
  if (fileName === '') return '';
  const list = Array.isArray(roots) ? roots : [roots];
  // 跨根：**只认配置顺序**，前面的根有现役就用它，不再看后面的根。
  // 2026-12-05 真机教训：早先写成"全局取 mtime 最新"，结果是本项目排配置第一，
  // 却因为另一个项目的本子更新时间更晚而被选中——读取工具串项目。
  // mtime 只用于**同一个根内部**（`root/名` 与 `root/记忆/名` 都在时）取最新。
  for (const root of list) {
    if (typeof root !== 'string' || root.trim() === '') continue;
    let best = '';
    let bestMtime = -1;
    for (const candidate of [join(root, fileName), join(root, MEMORY_SUBDIR, fileName)]) {
      if (isColdStoragePath(candidate) || isSnapshotName(candidate, marker)) continue;
      let mtime = -1;
      try {
        if (!existsSync(candidate)) continue;
        mtime = statSync(candidate).mtimeMs;
      } catch {
        continue;
      }
      if (mtime > bestMtime) {
        best = candidate;
        bestMtime = mtime;
      }
    }
    if (best !== '') return best;
  }
  return '';
}

/** 备份根目录。 */
export function backupRootOf(memoryRoot) {
  return join(memoryRoot, BACKUP_DIR_NAME);
}

/** 某轮的备份目录。 */
export function roundDirOf(memoryRoot, turn) {
  return join(backupRootOf(memoryRoot), `round-${turn}`);
}

/** 数一个文件的行数；读不到返回 -1。 */
function lineCountOf(file) {
  try {
    const text = readFileSync(file, 'utf8');
    let n = 1;
    for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) n += 1;
    return n;
  } catch {
    return -1;
  }
}

/**
 * 列出已存在的备份轮次，**按轮号数字降序**。
 *
 * 只认 `round-<正整数>` 形态的目录；别的一律忽略（用户手动放的东西不碰）。
 * 排序用数字，不用字符串 —— `"10" < "9"` 是这套机制最容易踩的坑之一。
 *
 * @returns {Array<{ turn: number, dir: string, files: string[] }>}
 */
export function listBackupRounds(memoryRoot) {
  const root = backupRootOf(memoryRoot);
  let names = [];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const rounds = [];
  for (const name of names) {
    const m = /^round-(\d+)$/.exec(name);
    if (m === null) continue;
    const turn = Number(m[1]);
    if (!Number.isInteger(turn) || turn <= 0) continue;
    const dir = join(root, name);
    let files = [];
    try {
      if (!statSync(dir).isDirectory()) continue;
      files = readdirSync(dir);
    } catch {
      continue;
    }
    rounds.push({ turn, dir, files });
  }
  rounds.sort((a, b) => b.turn - a.turn);
  return rounds;
}

/**
 * 删掉超额的旧备份（保留最新 `keep` 轮）。
 *
 * @returns {{ removed: number[] }}
 */
export function pruneBackups(memoryRoot, keep = KEEP_ROUNDS) {
  const rounds = listBackupRounds(memoryRoot);
  const removed = [];
  for (let i = keep; i < rounds.length; i += 1) {
    try {
      rmSync(rounds[i].dir, { recursive: true, force: true });
      removed.push(rounds[i].turn);
    } catch {
      /* 删不掉就算了，下一轮再试；不因为清理失败而中断备份 */
    }
  }
  return { removed };
}

/**
 * 给某一轮做备份。
 *
 * **幂等**：同一轮重复调用，内容没变就跳过（`skipped` 会列出来）。
 * **防坏版**：已有同轮备份且新内容行数骤降过半时，**不覆盖**并标记 `suspicious`。
 *
 * @param {string} memoryRoot 记忆根目录（`记忆`）
 * @param {number} turn 轮号（与轮记同一口径：`hostTurn - 2`）
 * @param {{ log?: (level: string, text: string) => void, keep?: number }} [opts]
 * @returns {{
 *   ok: boolean, reason: string, turn: number, dir: string,
 *   copied: string[], skipped: string[], suspicious: string[],
 *   removed: number[],
 * }}
 */
export function backupMemory(memoryRoot, turn, opts = {}) {
  const out = {
    ok: false, reason: '', turn, dir: '',
    copied: [], skipped: [], suspicious: [], removed: [],
  };

  // 风险 2：轮号无效时绝不落 `round-0`，否则每一轮都往同一个目录里叠。
  if (!Number.isInteger(turn) || turn <= 0) {
    out.reason = 'invalid-turn';
    return out;
  }

  const dir = roundDirOf(memoryRoot, turn);
  out.dir = dir;
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    out.reason = `mkdir-failed:${error instanceof Error ? error.message : String(error)}`;
    return out;
  }

  for (const rel of BACKUP_FILES) {
    const src = join(memoryRoot, rel);
    let size = -1;
    try {
      if (!existsSync(src)) { out.skipped.push(`${rel}(missing)`); continue; }
      size = statSync(src).size;
    } catch {
      out.skipped.push(`${rel}(stat-failed)`);
      continue;
    }
    // 风险 14：单文件过大时不复制，但要留痕（不给"悄悄少备份"留空间）。
    if (size > MAX_FILE_BYTES) {
      out.skipped.push(`${rel}(too-big:${size})`);
      continue;
    }

    const flat = rel.replace(/[\\/]+/g, '__');
    const dst = join(dir, flat);

    // 风险 1：已有同轮备份时，新内容行数骤降 >一半 ⇒ 判定疑似写坏，不覆盖。
    if (existsSync(dst)) {
      try {
        const same = readFileSync(src).equals(readFileSync(dst));
        if (same) { out.skipped.push(`${rel}(same)`); continue; }
      } catch {
        /* 比不了就继续走覆盖流程，下面还有行数保护 */
      }
      const before = lineCountOf(dst);
      const after = lineCountOf(src);
      if (before > 20 && after >= 0 && after < before * SHRINK_RATIO) {
        out.suspicious.push(`${rel}(${before}->${after} 行)`);
        continue;
      }
    }

    try {
      copyFileSync(src, dst);
      out.copied.push(rel);
    } catch (error) {
      out.skipped.push(`${rel}(copy-failed:${error instanceof Error ? error.message : String(error)})`);
    }
  }

  // 风险 12：保留含当前轮在内共 keep 轮。
  out.removed = pruneBackups(memoryRoot, opts.keep ?? KEEP_ROUNDS).removed;

  // `ok` 只看"真的复制了没有"，外加"全部内容没变"这一种合法的幂等空转。
  // **不能**用 `skipped.length > 0` 当成功依据 —— 源文件全缺失时 skipped 也非空，
  // 那会把"一本都没备到"报成成功（第一次跑测试就是这么翻车的）。
  const allSame = out.skipped.length > 0 && out.skipped.every((s) => s.endsWith('(same)'));
  out.ok = out.copied.length > 0 || allSame;
  out.reason = out.copied.length > 0 ? 'done' : (allSame ? 'unchanged' : 'nothing-copied');

  const log = opts.log;
  if (typeof log === 'function') {
    try {
      if (!out.ok) {
        log('warn', `[记忆备份] turn=${turn} 什么都没复制（${out.reason}）`);
      } else {
        log('info', `[记忆备份] turn=${turn} 复制 ${out.copied.length} 份`
          + (out.skipped.length > 0 ? `，跳过 ${out.skipped.length}（${out.skipped.join(',')}）` : '')
          + (out.suspicious.length > 0 ? ` ⚠疑似写坏未覆盖：${out.suspicious.join(',')}` : '')
          + (out.removed.length > 0 ? `，清理旧轮 ${out.removed.join(',')}` : ''));
      }
    } catch {
      /* 留痕失败不影响备份 */
    }
  }
  return out;
}

/**
 * 生成注入提示词里的那"一句"提醒。
 *
 * **不猜"上一轮是第几轮"**：直接报磁盘上实测存在的最近几轮。
 * 项目在轮号上吃过 `hostTurn - 2` 的 off-by-one 亏，这里不再引入同类推理。
 *
 * @param {string} memoryRoot
 * @param {number} [currentTurn] 当前轮（仅用于文案里点明"这是哪一轮的备份"）
 * @returns {string} 空串表示不注入
 */
export function backupNoticeText(memoryRoot, currentTurn = 0) {
  const rounds = listBackupRounds(memoryRoot);
  if (rounds.length === 0) return '';
  const listed = rounds.slice(0, KEEP_ROUNDS).map((r) => `第 ${r.turn} 轮`).join('、');
  const latest = rounds[0];
  const self = Number.isInteger(currentTurn) && currentTurn > 0 && latest.turn === currentTurn
    ? '（最新一份就是本轮之前的状态）'
    : '';
  return `记忆备份（仅回滚用，别当记忆正文读）：现存 ${listed}${self}；`
    + `最近一份在 \`${latest.dir}\`。`
    + '写坏了某个本子时，从这里复制回去即可；平时不要读它，也不要把它写进任何索引。';
}

/** 备份根目录是否存在（给自检用）。 */
export function hasBackups(memoryRoot) {
  return existsSync(backupRootOf(memoryRoot));
}

/** 只给测试用：确保目录在（不写内容）。 */
export function ensureBackupDir(memoryRoot) {
  const dir = backupRootOf(memoryRoot);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 只给测试用：写一个假记忆文件进去。 */
export function writeFakeMemory(memoryRoot, rel, text) {
  const file = join(memoryRoot, rel);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text, 'utf8');
  return file;
}
