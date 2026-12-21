/**
 * 删除闸门「代移回收站」的第二层：把被拦 PowerShell 里的简单字面量变量算清楚。
 *
 * 第一层 extractDeletePaths 只认直接写死的路径；真实拦截里大量是
 *   $tmp = "$env:TEMP\x"; if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
 * 或 `Remove-Item $a,$b`。第一层认不出变量，全回退成旧文案，代移几乎从不发生。
 *
 * 这一层是一个故意很小的静态求值器，**不执行命令、不展开任意表达式**：
 *   - 只认字符串/双引号里的普通变量插值、$env:名字、@('a','b')、Join-Path 两个参数；
 *   - 只认顺序赋值，以及 `if (Test-Path X) { Remove-Item X … }` 这种存在性守卫；
 *   - 遇到未解析变量、属性/方法/子表达式、管道、循环、未知参数、重赋值之外的控制流一律拒绝；
 *   - 与第一层同一语义：只要显式删除目标能静态算清，即使脚本里还有别的步骤，也可以先把它移走；
 *     原命令整条仍不执行，文案明确提醒“其余步骤没执行”。不尝试推算管道枚举出的文件集合。
 *
 * 返回与第一层相近；调用方必须把 ok:false 当作「一项都没动」。
 */
import nodePath from 'node:path';
import os from 'node:os';

const PS_DELETE = new Set(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir']);
const DOTNET_DIRECTORY_DELETE = /^\[(?:system\.)?io\.directory\]::delete$/i;
const DOTNET_FILE_DELETE = /^\[(?:system\.)?io\.file\]::delete$/i;
function deleteHead(token) {
  if (token?.k !== 'word') return '';
  const lower = token.text.toLowerCase();
  if (PS_DELETE.has(lower)) return 'cmdlet';
  if (DOTNET_DIRECTORY_DELETE.test(lower)) return 'directory';
  if (DOTNET_FILE_DELETE.test(lower)) return 'file';
  return '';
}
const PS_SWITCHES = new Set(['recurse', 'force', 'confirm', 'verbose', 'debug', 'passthru']);
const PS_VALUE_PARAMS = new Set(['erroraction', 'warningaction', 'informationaction', 'outbuffer', 'stream', 'credential']);
function fail(code, reason) {
  return { ok: false, code, reason };
}

/** PowerShell 的小词法器：只保留求值需要的结构；这里不执行任何东西。 */
function lexPowerShell(source) {
  const tokens = [];
  const n = source.length;
  let i = 0;
  const push = (k, text, extra = {}) => tokens.push({ k, text, ...extra });
  while (i < n) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\f') { i += 1; continue; }
    if (ch === '`' && (source[i + 1] === '\n' || source[i + 1] === '\r')) {
      i += source[i + 1] === '\r' && source[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      i += 1;
      push('sep', ';');
      continue;
    }
    if (ch === '<' && source[i + 1] === '#') {
      const close = source.indexOf('#>', i + 2);
      if (close < 0) return null;
      i = close + 2;
      continue;
    }
    if (ch === '#') {
      while (i < n && source[i] !== '\n' && source[i] !== '\r') i += 1;
      continue;
    }
    // here-string：里面全是文本，绝不能把正文里的 Remove-Item/erase 当命令。
    if (ch === '@' && (source[i + 1] === "'" || source[i + 1] === '"')
      && (source[i + 2] === '\r' || source[i + 2] === '\n')) {
      const quote = source[i + 1];
      let p = i + 2;
      if (source[p] === '\r' && source[p + 1] === '\n') p += 2; else p += 1;
      const bodyStart = p;
      let end = -1;
      while (p < n) {
        if ((source[p] === '\n' || (source[p] === '\r' && source[p + 1] === '\n'))) {
          let q = source[p] === '\r' ? p + 2 : p + 1;
          if (source[q] === quote && source[q + 1] === '@') { end = q; break; }
        }
        p += 1;
      }
      if (end < 0) return null;
      const raw = source.slice(bodyStart, end).replace(/\r?\n$/, '');
      push('string', raw, { here: true, quote });
      i = end + 2;
      continue;
    }
    if (ch === "'") {
      let value = '';
      i += 1;
      let closed = false;
      while (i < n) {
        if (source[i] === "'") {
          if (source[i + 1] === "'") { value += "'"; i += 2; continue; }
          i += 1; closed = true; break;
        }
        value += source[i]; i += 1;
      }
      if (!closed) return null;
      push('string', value);
      continue;
    }
    if (ch === '"') {
      const parts = [];
      let lit = '';
      let dynamic = false;
      i += 1;
      let closed = false;
      const flush = () => { if (lit !== '') { parts.push({ lit }); lit = ''; } };
      while (i < n) {
        const c = source[i];
        if (c === '"') { i += 1; closed = true; break; }
        if (c === '`') {
          const next = source[i + 1];
          if (next === undefined) break;
          i += 2;
          if (next === '\n') continue;
          if (next === '\r') { if (source[i] === '\n') i += 1; continue; }
          lit += ({ n: '\n', r: '\r', t: '\t', '0': '\0', a: '\x07', b: '\b', f: '\f', v: '\v' })[next] ?? next;
          continue;
        }
        if (c === '$') {
          const v = readVariable(source, i);
          if (v !== null && v.dynamic === true) { dynamic = true; i = v.end; continue; }
          if (v !== null) { flush(); parts.push({ var: v.name }); i = v.end; continue; }
        }
        lit += c; i += 1;
      }
      if (!closed) return null;
      flush();
      push('dstr', source.slice(0, 0), { parts, dynamic });
      continue;
    }
    if (ch === '@' && source[i + 1] === '(') { push('sym', '@('); i += 2; continue; }
    if (ch === ';') { push('sep', ';'); i += 1; continue; }
    if ('(){};,=|&'.includes(ch)) { push('sym', ch); i += 1; continue; }
    if (ch === '$') {
      const v = readVariable(source, i);
      if (v !== null && v.dynamic === true) { push('dynamic', '$'); i = v.end; continue; }
      if (v !== null) { push('var', v.name); i = v.end; continue; }
      push('dynamic', '$'); i += 1; continue;
    }
    let word = '';
    while (i < n) {
      const c = source[i];
      // 开关的内联布尔值：-Confirm:$false / -Recurse:$true（只认这两个字面量）。
      if (c === '$' && word.startsWith('-')) {
        const m = /^\$(?:true|false)(?=$|[\s;,)])/i.exec(source.slice(i));
        if (m !== null) { word += m[0]; i += m[0].length; continue; }
      }
      if (/\s/.test(c) || `'"$(){};,=|&`.includes(c)) break;
      if (c === '`' && i + 1 < n) { word += source[i + 1]; i += 2; continue; }
      word += c; i += 1;
    }
    if (word !== '') push('word', word);
    else { push('dynamic', source[i] ?? ''); i += 1; }
  }
  return tokens;
}

/** 从 `$` 起读一个 PowerShell 变量名；只支持普通名、env:名、${普通名}。 */
function readVariable(source, at) {
  if (source[at] !== '$') return null;
  const next = source[at + 1];
  if (next === undefined) return null;
  if (next === '(') {
    let depth = 0;
    let i = at + 1;
    for (; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') { depth -= 1; if (depth === 0) { i += 1; break; } }
    }
    return { dynamic: true, end: i };
  }
  if (next === '{') {
    const close = source.indexOf('}', at + 2);
    if (close < 0) return null;
    const name = source.slice(at + 2, close);
    if (/^(?:env:)?[A-Za-z_][A-Za-z0-9_]*$/i.test(name)) return { name, end: close + 1 };
    return { dynamic: true, end: close + 1 };
  }
  const m = /^(?:env:)?[A-Za-z_][A-Za-z0-9_]*/i.exec(source.slice(at + 1));
  if (m === null) return null;
  return { name: m[0], end: at + 1 + m[0].length };
}

function varValue(name, env) {
  const lower = name.toLowerCase();
  if (lower.startsWith('env:')) {
    const want = lower.slice(4);
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase() === want) return process.env[key];
    }
    return undefined;
  }
  if (lower === 'home') return os.homedir();
  return env.get(lower);
}

function isSym(token, text) {
  return token !== undefined && token.k === 'sym' && token.text === text;
}

function matchingClose(tokens, open) {
  const opener = tokens[open]?.text;
  if (!isSym(tokens[open], '(') && !isSym(tokens[open], '@(')) return -1;
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (isSym(tokens[i], '(') || isSym(tokens[i], '@(')) depth += 1;
    else if (isSym(tokens[i], ')')) { depth -= 1; if (depth === 0) return i; if (depth < 0) return -1; }
  }
  return -1;
}

function splitTopCommas(tokens) {
  const groups = [];
  let depth = 0;
  let cur = [];
  for (const t of tokens) {
    if (isSym(t, '(') || isSym(t, '@(')) depth += 1;
    else if (isSym(t, ')')) depth -= 1;
    if (depth === 0 && isSym(t, ',')) { groups.push(cur); cur = []; } else cur.push(t);
  }
  groups.push(cur);
  return groups;
}

function evalDouble(token, env) {
  if (token.dynamic === true) return undefined;
  let out = '';
  for (const p of token.parts) {
    if (p.lit !== undefined) { out += p.lit; continue; }
    const v = varValue(p.var, env);
    if (typeof v !== 'string') return undefined;
    out += v;
  }
  return out;
}

function evalScalar(token, env) {
  if (token === undefined) return undefined;
  if (token.k === 'string') return token.text;
  if (token.k === 'dstr') return evalDouble(token, env);
  if (token.k === 'var') {
    const v = varValue(token.text, env);
    if (typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))) return v;
    return undefined;
  }
  return undefined;
}

function isJoinPath(tokens) {
  return tokens[0]?.k === 'word' && tokens[0].text.toLowerCase() === 'join-path';
}

function evalJoinPath(tokens, env) {
  let base;
  let child;
  let positional = 0;
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.k === 'word' && t.text.startsWith('-')) {
      const name = t.text.toLowerCase();
      if (name === '-path' || name === '-childpath') {
        i += 1;
        const value = evalScalar(tokens[i], env);
        if (typeof value !== 'string') return undefined;
        if (name === '-path') base = value; else child = value;
        continue;
      }
      return undefined;
    }
    const value = evalScalar(t, env);
    if (typeof value !== 'string') return undefined;
    if (positional === 0) base = value;
    else if (positional === 1) child = value;
    else return undefined;
    positional += 1;
  }
  if (typeof base !== 'string' || typeof child !== 'string') return undefined;
  return nodePath.join(base, child);
}

/** 求值一个纯字面量表达式；undefined＝无法安全确定，绝不猜。 */
function evalExpr(tokens, env, allowBareWord) {
  if (tokens.length === 0) return undefined;
  if ((isSym(tokens[0], '(') || isSym(tokens[0], '@(')) && matchingClose(tokens, 0) === tokens.length - 1) {
    const groups = splitTopCommas(tokens.slice(1, -1));
    if (groups.length > 1) return evalGroups(groups, env, allowBareWord);
    return evalExpr(groups[0], env, allowBareWord);
  }
  const groups = splitTopCommas(tokens);
  if (groups.length > 1) return evalGroups(groups, env, allowBareWord);
  if (tokens.length === 1) {
    const t = tokens[0];
    if (t.k === 'string' || t.k === 'dstr' || t.k === 'var') return evalScalar(t, env);
    if (allowBareWord && t.k === 'word' && !/^-/.test(t.text)) {
      if (/^[A-Za-z]:[\\/]/.test(t.text) || t.text.startsWith('\\\\') || t.text.startsWith('.\\') || t.text.startsWith('..\\')) return t.text;
    }
    return undefined;
  }
  if (isJoinPath(tokens)) return evalJoinPath(tokens, env);
  return undefined;
}

function evalGroups(groups, env, allowBareWord) {
  const out = [];
  for (const g of groups) {
    const v = evalExpr(g, env, allowBareWord);
    if (v === undefined) return undefined;
    if (Array.isArray(v)) out.push(...v); else out.push(v);
  }
  return out;
}

function statementEnd(tokens, from) {
  let depth = 0;
  for (let i = from; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (isSym(t, '(') || isSym(t, '@(') || isSym(t, '{')) depth += 1;
    else if (isSym(t, ')') || isSym(t, '}')) {
      depth -= 1;
      if (depth < 0) return i;
      if (depth === 0 && isSym(t, '}') && tokens[i] !== undefined) return i + 1;
    } else if (t.k === 'sep' && depth === 0) return i;
  }
  return tokens.length;
}

function safeResolvedPath(raw, cwd) {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0')) return null;
  if (/[*?[\]{}|&;`$%"']/.test(raw)) return null;
  if (raw.startsWith('~') || raw.startsWith('/')) return null;
  if (/^[A-Za-z]:$/.test(raw)) return null;
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\')) {
    const abs = nodePath.resolve(raw);
    if (cwd !== '' && abs.toLowerCase() === nodePath.resolve(cwd).toLowerCase()) return null;
    return abs;
  }
  if (raw === '.' || raw === '..' || cwd === '') return null;
  const abs = nodePath.resolve(cwd, raw);
  if (abs.toLowerCase() === nodePath.resolve(cwd).toLowerCase()) return null;
  return abs;
}

/** 把一段参数拆成「空白相邻的多个实参」，每个实参可以是标量/数组/括号表达式。 */
function evalArguments(tokens, env) {
  const values = [];
  for (const group of splitTopCommas(tokens)) {
    if (group.length === 0) return undefined;
    if ((isSym(group[0], '(') || isSym(group[0], '@(')) && matchingClose(group, 0) === group.length - 1) {
      const v = evalExpr(group, env, true);
      if (v === undefined) return undefined;
      if (Array.isArray(v)) values.push(...v); else values.push(v);
      continue;
    }
    if (isJoinPath(group)) {
      const v = evalJoinPath(group, env);
      if (typeof v !== 'string') return undefined;
      values.push(v);
      continue;
    }
    // 相邻 token 是 PowerShell 的多个位置实参；但 $x.FullName 这类成员访问不是。
    for (const t of group) {
      if (t.k === 'word' && (/^[.\[]/.test(t.text) || t.text.startsWith('::'))) return undefined;
      const v = evalScalar(t, env);
      if (v === undefined) return undefined;
      if (Array.isArray(v)) values.push(...v); else values.push(v);
    }
  }
  return values;
}

function normalizeForCompare(p) {
  return nodePath.resolve(p).toLowerCase().replace(/[\\/]+$/, '');
}

/**
 * @param {string} command
 * @param {{cwd?: string}} [options]
 * @returns {{ok:true,paths:string[],hasOther:boolean,resolvedBy:string}|{ok:false,code:string,reason:string}}
 */
export function resolvePowerShellLiterals(command, options = {}) {
  if (typeof command !== 'string' || command.trim() === '') return fail('no-command', '命令是空的');
  let tokens;
  try { tokens = lexPowerShell(command); } catch { tokens = null; }
  if (tokens === null || tokens === undefined) return fail('lexical', '脚本里有这里不敢猜的引号、子表达式或 here-string 结构');
  const cwd = typeof options.cwd === 'string' ? options.cwd : '';
  const env = new Map();
  const found = [];
  let consumed = 0;
  const totalDeleteWords = tokens.filter((t) => deleteHead(t) !== '').length;
  if (totalDeleteWords === 0) return fail('not-cmdlet', '命中文本不是能静态识别的 Remove-Item 语句（可能是别的删除写法或文字里的词）');

  const parseDelete = (ts, start, end, guarded) => {
    const paths = [];
    const pushValues = (vals) => {
      if (vals === undefined) return false;
      for (const raw of vals) {
        const abs = safeResolvedPath(raw, cwd);
        if (abs === null) return false;
        if (guarded !== undefined && normalizeForCompare(abs) !== guarded) return false;
        paths.push(abs);
      }
      return true;
    };
    let i = start + 1;
    while (i < end) {
      const t = ts[i];
      if (t.k === 'sep' || isSym(t, '|') || isSym(t, '&')) return null;
      if (t.k === 'word' && t.text.startsWith('-')) {
        const m = /^-([A-Za-z][\w]*)(?::(.*))?$/.exec(t.text);
        if (m === null) return null;
        const name = m[1].toLowerCase();
        const inline = m[2];
        if (name === 'whatif') return null;
        if (PS_SWITCHES.has(name)) {
          if (inline !== undefined) {
            const flag = inline.toLowerCase();
            const safeInline = (name === 'confirm' && flag === '$false')
              || (name !== 'confirm' && flag === '$true');
            if (!safeInline) return null;
          }
          i += 1; continue;
        }
        if (name === 'path' || name === 'literalpath') {
          if (inline !== undefined) {
            const vals = evalArguments([{ k: 'string', text: inline }], env);
            if (!pushValues(vals)) return null;
            i += 1; continue;
          }
          let j = i + 1;
          while (j < end && !(ts[j].k === 'word' && ts[j].text.startsWith('-') && !/^-\d/.test(ts[j].text))) j += 1;
          if (j === i + 1) return null;
          const vals = evalArguments(ts.slice(i + 1, j), env);
          if (!pushValues(vals)) return null;
          i = j; continue;
        }
        if (PS_VALUE_PARAMS.has(name)) {
          if (inline === undefined) {
            if (i + 1 >= end) return null;
            i += 2;
          } else i += 1;
          continue;
        }
        return null;
      }
      let j = i;
      while (j < end && ts[j].k !== 'sep' && !isSym(ts[j], '|') && !isSym(ts[j], '&')
        && !(ts[j].k === 'word' && ts[j].text.startsWith('-') && !/^-\d/.test(ts[j].text))) j += 1;
      if (j === i) return null;
      const vals = evalArguments(ts.slice(i, j), env);
      if (!pushValues(vals)) return null;
      i = j;
    }
    if (paths.length === 0) return null;
    return paths;
  };

  const parseDotNetDelete = (ts, start, end, guarded) => {
    const kind = deleteHead(ts[start]);
    const open = start + 1;
    if (!isSym(ts[open], '(')) return null;
    const close = matchingClose(ts, open);
    if (close < 0 || close >= end) return null;
    for (let k = close + 1; k < end; k += 1) if (ts[k].k !== 'sep') return null;
    const args = splitTopCommas(ts.slice(open + 1, close));
    if (kind === 'directory' ? args.length !== 2 : args.length !== 1) return null;
    const pathValue = evalExpr(args[0], env, true);
    if (typeof pathValue !== 'string') return null;
    if (kind === 'directory') {
      const flag = args[1];
      const isTrue = flag.length === 1 && ((flag[0].k === 'var' && flag[0].text.toLowerCase() === 'true')
        || (flag[0].k === 'word' && flag[0].text.toLowerCase() === '$true'));
      if (!isTrue) return null; // 只认明确递归删目录；非递归重载会因目录非空失败，不能替它整目录搬走。
    }
    const abs = safeResolvedPath(pathValue, cwd);
    if (abs === null) return null;
    if (guarded !== undefined && normalizeForCompare(abs) !== guarded) return null;
    return [abs];
  };

  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].k === 'sep') { i += 1; continue; }
    const t = tokens[i];
    if (t.k === 'dynamic') return fail('dynamic-target', '脚本开头有这里不敢猜的动态表达式');
    // 顶层赋值：只接受能静态求出的字面量；解析不了就把变量标成不可用（不沿用旧值）。
    if (t.k === 'var' && isSym(tokens[i + 1], '=')) {
      const end = statementEnd(tokens, i + 2);
      const rhs = tokens.slice(i + 2, end);
      const value = evalExpr(rhs, env, false);
      const name = t.text.toLowerCase();
      if (typeof value === 'string' || (Array.isArray(value) && value.every((x) => typeof x === 'string'))) env.set(name, value);
      else env.delete(name);
      i = end; continue;
    }
    if (t.k === 'word' && t.text.toLowerCase() === 'if') {
      if (!isSym(tokens[i + 1], '(')) return fail('control-flow', 'if 条件不是能确认的存在性检查');
      const closeCond = matchingClose(tokens, i + 1);
      if (closeCond < 0 || !isSym(tokens[closeCond + 1], '{')) return fail('control-flow', 'if 结构不支持（可能没有花括号）');
      // 先看这个 if 的块里到底有没有删除。纯查询/提前退出的普通 if 直接跳过，
      // 不能因为它不是 Test-Path 就把整条脚本的代移资格否掉（后面真正清理临时目录的 if 仍会单独审）。
      let preDepth = 0;
      let preClose = -1;
      for (let q = closeCond + 1; q < tokens.length; q += 1) {
        if (isSym(tokens[q], '{')) preDepth += 1;
        else if (isSym(tokens[q], '}')) { preDepth -= 1; if (preDepth === 0) { preClose = q; break; } }
      }
      if (preClose < 0) return fail('control-flow', 'if 花括号不配对');
      const hasDeleteInside = tokens.slice(closeCond + 2, preClose).some((x) => deleteHead(x) !== '');
      if (!hasDeleteInside) {
        let skipTo = preClose + 1;
        // 普通 if/else 只做查询或输出时也整段跳过；else 里若藏删除则仍交给保守拒绝。
        while (tokens[skipTo]?.k === 'word' && tokens[skipTo].text.toLowerCase() === 'else') {
          if (!isSym(tokens[skipTo + 1], '{')) return fail('control-flow', '带 else 的分支不由这里决定要不要删');
          let d2 = 0;
          let c2 = -1;
          for (let q = skipTo + 1; q < tokens.length; q += 1) {
            if (isSym(tokens[q], '{')) d2 += 1;
            else if (isSym(tokens[q], '}')) { d2 -= 1; if (d2 === 0) { c2 = q; break; } }
          }
          if (c2 < 0) return fail('control-flow', 'else 花括号不配对');
          if (tokens.slice(skipTo + 2, c2).some((x) => deleteHead(x) !== '')) {
            return fail('control-flow', '带 else 的分支不由这里决定要不要删');
          }
          skipTo = c2 + 1;
        }
        i = skipTo;
        continue;
      }
      const cond = tokens.slice(i + 2, closeCond);
      if (cond[0]?.k !== 'word' || cond[0].text.toLowerCase() !== 'test-path') return fail('control-flow', 'if 条件不是 Test-Path，可能不会执行删除');
      let condExpr = cond.slice(1);
      if (condExpr[0]?.k === 'word' && ['-path', '-literalpath'].includes(condExpr[0].text.toLowerCase())) condExpr = condExpr.slice(1);
      else if (condExpr[0]?.k === 'word' && condExpr[0].text.startsWith('-')) return fail('control-flow', 'Test-Path 带了额外参数');
      if (condExpr.length === 0) return fail('control-flow', 'Test-Path 没有可静态确认的路径');
      const condVals = evalExpr(condExpr, env, true);
      if (typeof condVals !== 'string') return fail('control-flow', 'Test-Path 的条件不是已确定的单个字面量路径');
      const guardRaw = safeResolvedPath(condVals, cwd);
      if (guardRaw === null) return fail('control-flow', 'Test-Path 的路径无法安全解析');
      const guarded = normalizeForCompare(guardRaw);
      let depth = 0;
      let closeBlock = -1;
      for (let q = closeCond + 1; q < tokens.length; q += 1) {
        if (isSym(tokens[q], '{')) depth += 1;
        else if (isSym(tokens[q], '}')) { depth -= 1; if (depth === 0) { closeBlock = q; break; } }
      }
      if (closeBlock < 0) return fail('control-flow', 'if 花括号不配对');
      if (tokens[closeBlock + 1]?.k === 'word' && ['else', 'elseif'].includes(tokens[closeBlock + 1].text.toLowerCase())) {
        return fail('control-flow', '带 else 的条件分支不由这里决定要不要删');
      }
      let q = closeCond + 2;
      while (q < closeBlock) {
        if (tokens[q].k === 'sep') { q += 1; continue; }
        const headKind = deleteHead(tokens[q]);
        if (headKind === '') return fail('control-flow', 'Test-Path 块里还有别的命令，不能只代移其中一部分');
        const end = statementEnd(tokens, q);
        const paths = headKind === 'cmdlet'
          ? parseDelete(tokens, q, Math.min(end, closeBlock), guarded)
          : parseDotNetDelete(tokens, q, Math.min(end, closeBlock), guarded);
        if (paths === null) return fail('dynamic-target', '存在性守卫里的删除目标不是同一个可解析的字面量路径');
        consumed += 1;
        found.push(...paths);
        q = end;
      }
      i = closeBlock + 1; continue;
    }
    const directKind = deleteHead(t);
    if (directKind !== '') {
      const end = statementEnd(tokens, i);
      const paths = directKind === 'cmdlet' ? parseDelete(tokens, i, end, undefined) : parseDotNetDelete(tokens, i, end, undefined);
      if (paths === null) return fail('dynamic-target', '删除目标是未解析的变量、管道结果、属性或未知写法');
      consumed += 1;
      found.push(...paths);
      i = end; continue;
    }
    // 其他可执行语句不执行、也不尝试求值；整条跳过（含脚本块），其中若藏有删除词，末尾计数会拒绝。
    let end = i;
    let depth = 0;
    for (; end < tokens.length; end += 1) {
      const x = tokens[end];
      if (isSym(x, '(') || isSym(x, '@(') || isSym(x, '{')) depth += 1;
      else if (isSym(x, ')') || isSym(x, '}')) { if (depth > 0) depth -= 1; }
      if (x.k === 'sep' && depth === 0) break;
    }
    i = Math.max(end, i + 1);
  }
  if (consumed !== totalDeleteWords) return fail('dynamic-target', '脚本里还有代移器没认全的删除语句（可能在循环、管道、函数或子表达式里）');
  if (found.length === 0) return fail('not-cmdlet', '没有找到可直接代移的 Remove-Item 语句');
  const seen = new Set();
  const paths = [];
  for (const p of found) {
    const key = normalizeForCompare(p);
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(p);
    if (paths.length > 20) return fail('too-many', '一次要移的路径太多（>20）');
  }
  return { ok: true, paths, hasOther: true, resolvedBy: 'literal-variables' };
}
