/**
 * 删除闸门「自动代移回收站」的路径解析（纯函数，不碰文件系统）。
 *
 * 由来（2026-12-17 用户要求）：
 *   删除闸门只拦不动手 —— 模型被拦后还得再写一次 `recycle_bin_delete` 才把文件移走，
 *   白跑一整步。既然目标本来就是「移进回收站」，闸门拦下时直接替它移，并在拒绝文案里
 *   写明「已经替你移进回收站」，这一步就省了。
 *
 * 取舍：**宁可放过，不可代移错**。
 *   只有能直白说清的简单删除语句才解析：
 *     - PowerShell：`Remove-Item` / `ri` / `rm` / `del` / `erase` / `rd` / `rmdir`
 *     - bash：`rm` / `rmdir`
 *   只要出现变量（$ / %）、通配符（* ? [ ]）、管道、逗号列表、未知参数、
 *   子表达式、POSIX 绝对路径（在 Windows 上语义不明）—— 一律不代移，
 *   让上层退回原文案（模型自己调工具）。
 *   真正移动走 apply.js 的 recycleOne（它自己拒绝盘根与系统目录）。
 *

 * 返回值：`{ ok: true, paths: string[], hasOther: boolean }` 或 `{ ok: false, reason: string }`。
 *   - `paths` 已按 cwd 解析成绝对路径去重；
 *   - `hasOther` = 命令里还有别的语句（非删除）—— 上层文案要说明「其余步骤也没执行」。
 */

import nodePath from 'node:path';

const PS_DELETE = new Set(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir']);
const BASH_DELETE = new Set(['rm', 'rmdir']);

/** PowerShell 里无害的开关（值形如 -Confirm:$false 也认）。 */
const PS_SWITCHES = new Set(['recurse', 'force', 'confirm', 'verbose', 'debug', 'passthru']);
/** PowerShell 里带值的参数（消费下一个 token，不当路径）。 */
const PS_VALUE_PARAMS = new Set(['erroraction', 'warningaction', 'informationaction', 'outbuffer', 'stream', 'credential']);
/** bash rm 的长/短选项。 */
const BASH_LONG = new Set(['recursive', 'force', 'dir', 'verbose', 'interactive', 'one-file-system']);
const BASH_SHORT = new Set(['r', 'R', 'f', 'i', 'v', 'd']);
/** 一条 token 里出现这些字符就不当路径（有歧义 → 不代移）。 */
const UNSAFE_PATH_CHARS = /[*?[\]{}()<>|&;`$%"']/;

/** 语句切分：按换行、`;`、`&&`、`||` 切开（引号内不切）。 */
function splitStatements(command) {
  const parts = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote !== '') {
      cur += ch;
      if ((quote === '"' && (ch === '`' || ch === '\\')) && i + 1 < command.length) {
        cur += command[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '\n' || ch === '\r' || ch === ';') { parts.push(cur); cur = ''; continue; }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      parts.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((s) => s.trim()).filter((s) => s !== '');
}

/**
 * 词法切分：按空白切 token，支持单/双引号（引号内不当分隔，引号本身剥掉）。
 * 引号未闭合 → null（上层不代移）。
 */
function tokenize(segment) {
  const out = [];
  let cur = '';
  let quote = '';
  let active = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote !== '') {
      if (quote === "'") {
        if (ch === "'") {
          if (segment[i + 1] === "'") { cur += "'"; i += 1; continue; }
          quote = '';
          continue;
        }
        cur += ch;
        continue;
      }
      if (ch === '`' && i + 1 < segment.length) { cur += segment[i + 1]; i += 1; continue; }
      if (ch === '"') { quote = ''; continue; }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; active = true; continue; }
    if (/\s/.test(ch)) {
      if (active) { out.push(cur); cur = ''; active = false; }
      continue;
    }
    cur += ch;
    active = true;
  }
  if (quote !== '') return null;
  if (active) out.push(cur);
  return out;
}

/** 命令名 → 小写裸名（去目录、去 .exe）。 */
function baseCommandName(token) {
  const noDir = String(token).split(/[\\/]/).pop() ?? '';
  return noDir.toLowerCase().replace(/\.exe$/, '');
}

/** 校验并解析一条路径 token；不安全/解析不了 → null。 */
function resolvePathToken(raw, cwd) {
  const token = String(raw);
  if (token === '' || token === '.' || token === '..') return null;
  if (UNSAFE_PATH_CHARS.test(token)) return null;
  if (token.startsWith('~')) return null;
  if (token.startsWith('/')) return null; // POSIX 绝对路径：Windows 上语义不明
  if (/^[A-Za-z]:$/.test(token)) return null; // 只有盘符
  if (/^[A-Za-z]:[\\/]/.test(token) || token.startsWith('\\\\')) return nodePath.resolve(token);
  if (cwd === '') return null; // 相对路径必须能拿到会话 cwd
  const abs = nodePath.resolve(cwd, token);
  if (abs.toLowerCase() === nodePath.resolve(cwd).toLowerCase()) return null; // 不许把 cwd 自己移走
  return abs;
}

/** 解析 PowerShell 删除语句的参数部分；返回 { paths } 或 { uncertain: true, reason }。 */
function parsePowerShellArgs(tokens, start, cwd) {
  const paths = [];
  for (let i = start + 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.includes('|') || t.includes('&')) return { uncertain: true, reason: `有管道/子表达式：${t}` };
    if (t.startsWith('/')) return { uncertain: true, reason: `像 cmd 开关但不是 PS 参数：${t}` };
    if (!t.startsWith('-')) {
      if (t.includes(',')) return { uncertain: true, reason: `逗号列表：${t}` };
      const abs = resolvePathToken(t, cwd);
      if (abs === null) return { uncertain: true, reason: `路径无法安全解析：${t}` };
      paths.push(abs);
      continue;
    }
    const m = /^-([A-Za-z][\w]*)(?::(.*))?$/.exec(t);
    if (m === null) return { uncertain: true, reason: `不认识的参数：${t}` };
    const name = m[1].toLowerCase();
    const inline = m[2];
    if (name === 'whatif') return { uncertain: true, reason: '-WhatIf 不会真删（不能代移）' };
    if (name === 'path' || name === 'literalpath') {
      let value;
      if (inline !== undefined) { value = inline; } else {
        i += 1;
        if (i >= tokens.length) return { uncertain: true, reason: '参数缺值' };
        value = tokens[i];
      }
      if (value === '' || value.includes(',')) return { uncertain: true, reason: `路径列表：${value}` };
      const abs = resolvePathToken(value, cwd);
      if (abs === null) return { uncertain: true, reason: `路径无法安全解析：${value}` };
      paths.push(abs);
      continue;
    }
    if (PS_SWITCHES.has(name)) {
      if (inline !== undefined) {
        const flag = inline.toLowerCase();
        const safeInline = (name === 'confirm' && flag === '$false')
          || (name !== 'confirm' && flag === '$true');
        if (!safeInline) return { uncertain: true, reason: `开关值不保证会执行删除：${t}` };
      }
      continue;
    }
    if (PS_VALUE_PARAMS.has(name)) {
      if (inline === undefined) i += 1; // 吃掉它的值
      continue;
    }
    return { uncertain: true, reason: `不认识的参数：${t}` };
  }
  if (paths.length === 0) return { uncertain: true, reason: '没有解析到路径' };
  return { paths };
}

/** 解析 bash rm/rmdir 的参数部分。 */
function parseBashArgs(tokens, start, cwd) {
  const paths = [];
  let endOpts = false;
  for (let i = start + 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.includes('|')) return { uncertain: true, reason: `有管道：${t}` };
    if (!endOpts && t === '--') { endOpts = true; continue; }
    if (!endOpts && t.startsWith('--')) {
      if (!BASH_LONG.has(t.slice(2).split('=')[0])) return { uncertain: true, reason: `不认识的参数：${t}` };
      continue;
    }
    if (!endOpts && t.startsWith('-') && t.length > 1) {
      for (const ch of t.slice(1)) if (!BASH_SHORT.has(ch)) return { uncertain: true, reason: `不认识的参数：${t}` };
      continue;
    }
    const abs = resolvePathToken(t, cwd);
    if (abs === null) return { uncertain: true, reason: `路径无法安全解析：${t}` };
    paths.push(abs);
  }
  if (paths.length === 0) return { uncertain: true, reason: '没有解析到路径' };
  return { paths };
}

/**
 * 从被删除闸门拦下的命令里，抽出「可以高置信代移」的绝对路径。
 *
 * @param {string} command - shell 工具拿到的 command 文本。
 * @param {{ shell?: 'pwsh'|'bash', cwd?: string }} [options]
 * @returns {{ ok: true, paths: string[], hasOther: boolean } | { ok: false, reason: string }}
 */
export function extractDeletePaths(command, options = {}) {
  const shell = options?.shell === 'bash' ? 'bash' : 'pwsh';
  const cwd = typeof options?.cwd === 'string' ? options.cwd : '';
  if (typeof command !== 'string' || command.trim() === '') return { ok: true, paths: [], hasOther: false };

  const statements = splitStatements(command);
  const found = [];
  let hasOther = false;

  for (const statement of statements) {
    if (statement.startsWith('#')) continue; // PowerShell 注释行
    const tokens = tokenize(statement);
    if (tokens === null) return { ok: false, reason: '命令里有未闭合的引号' };
    if (tokens.length === 0) continue;
    let i = 0;
    while (i < tokens.length && (tokens[i] === '&' || tokens[i] === '.')) i += 1;
    if (i >= tokens.length) continue;
    const head = baseCommandName(tokens[i]);
    const table = shell === 'bash' ? BASH_DELETE : PS_DELETE;
    if (!table.has(head)) { hasOther = true; continue; }
    const parsed = shell === 'bash'
      ? parseBashArgs(tokens, i, cwd)
      : parsePowerShellArgs(tokens, i, cwd);
    if (parsed.uncertain !== undefined) return { ok: false, reason: parsed.reason };
    for (const p of parsed.paths) found.push(p);
  }

  const seen = new Set();
  const paths = [];
  for (const p of found) {
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(p);
    if (paths.length > 20) return { ok: false, reason: '一次要移的路径太多（>20）' };
  }
  return { ok: true, paths, hasOther };
}
