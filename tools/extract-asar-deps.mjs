/**
 * 从 app.asar 抽「插件运行时真正需要」的最小包闭包到插件自己的 node_modules 目录。
 *
 * 什么时候需要它：有些 DSH 是**统一包形态** —— `@deepseek-ai/*` 全在 `app.asar` 里，
 * `profiles\node_modules` 下根本没有可联接的真实目录。此时安装指南里那个
 * 「把插件目录的 node_modules\@deepseek-ai 联接到 profile 依赖」的做法**做不到**：
 * Windows 的 Junction 指不进 asar（只有 Electron 进程能看见 asar 虚拟文件系统，
 * PowerShell 的 Test-Path 直接 false，New-Item 甚至会“假装成功”）。
 *
 * 而且**必须**解决它：Node 会把联接规范化成真实路径，于是 `lib/apply.js` 的 importer
 * 变成插件目录下的路径，它 import 的 `@deepseek-ai/*` 要从**插件目录**向上找 node_modules，
 * 找不到就报 `failed to import`（插件整条行激活失败）。
 *
 * 用法（在本插件目录下跑）：
 *   node tools/extract-asar-deps.mjs                       # 自动：扫描 lib/ 的裸依赖，按闭包抽全
 *   node tools/extract-asar-deps.mjs --all                 # 把 asar 里整份 @deepseek-ai 都抽出来（大）
 *   node tools/extract-asar-deps.mjs --asar "<app.asar 路径>"
 *   node tools/extract-asar-deps.mjs --entry @deepseek-ai/dsh-llm --entry @deepseek-ai/schemastery
 *
 * 只落地 `package.json` 与 `lib/**`（以及 dist/esm/cjs/LICENSE），跳过 src/docs/tests，体积可控。
 * 幂等：已存在的文件不重写，可以反复跑。
 *
 * @module dsh-hard-constraints/tools/extract-asar-deps
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 本插件根目录。 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 找一个可用的 app.asar（可用 DSH_ASAR 覆盖，或 --asar 指定）。 */
function detectAsar() {
  const candidates = [
    process.env.DSH_ASAR,
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'DeepSeek Harness\\resources\\app.asar') : undefined,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs\\DeepSeek Harness\\resources\\app.asar') : undefined,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs\\ds-harness-desktop\\resources\\app.asar') : undefined,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs\\ds-harness-desktop\\runtime\\app.asar') : undefined,
  ].filter((p) => typeof p === 'string' && p !== '');
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[0];
}

/** 命令行解析。 */
const argv = process.argv.slice(2);
const entries = [];
let all = false;
let asarPath;
let outPath;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--entry') entries.push(argv[i + 1]);
  else if (argv[i] === '--all') all = true;
  else if (argv[i] === '--asar') asarPath = argv[i + 1];
  else if (argv[i] === '--out') outPath = argv[i + 1];
}
const ASAR = asarPath ?? detectAsar();
const OUT = outPath ?? process.env.DSH_DEPS_OUT ?? join(REPO, 'node_modules');
const SCOPE_DIR = join(OUT, '@deepseek-ai');

// ⚠️ 安全闸门（2026-10-12 加）：如果目标已经是一个**联接/符号链接**，
// 往里面写文件会**穿透到链接源**（例如写进 profile 的真实依赖目录，污染别人的依赖）。
// 这时必须停下来让人做决定，而不是“假装成功”。
if (existsSync(SCOPE_DIR)) {
  if (lstatSync(SCOPE_DIR).isSymbolicLink()) {
    console.error('目标已存在且是联接：' + SCOPE_DIR);
    console.error('往联接里写文件会穿透到它指向的真实目录（会污染别人的依赖）。');
    console.error('要么先摘掉这个联接，要么用 --out "<一个空目录>" 另选落点。');
    process.exit(3);
  }
  if (!statSync(SCOPE_DIR).isDirectory()) {
    console.error('目标存在但不是目录：' + SCOPE_DIR);
    process.exit(3);
  }
}

if (!existsSync(ASAR)) {
  console.error('找不到 app.asar：' + ASAR);
  console.error('用 --asar "<路径>" 或环境变量 DSH_ASAR 指定。');
  process.exit(2);
}

/** 读 asar：目录表 + 数据区。 */
function readAsar() {
  const buffer = readFileSync(ASAR);
  const jsonSize = buffer.readUInt32LE(12);
  const header = JSON.parse(buffer.subarray(16, 16 + jsonSize).toString('utf8').replace(/\0+$/, ''));
  return { header, dataStart: 16 + jsonSize, buffer };
}
const ASAR_DATA = readAsar();
const SCOPE = ASAR_DATA.header.files?.dsh?.files?.node_modules?.files?.['@deepseek-ai']?.files;
if (SCOPE === undefined) { console.error('这个 asar 里没有 dsh/node_modules/@deepseek-ai'); process.exit(2); }

function nodeBytes(node) {
  const start = ASAR_DATA.dataStart + Number(node.offset);
  return ASAR_DATA.buffer.subarray(start, start + Number(node.size));
}

/** 自动模式：扫 lib/ 里的裸依赖作为入口。 */
function scanLibEntries() {
  const found = new Set();
  const walk = (dir) => {
    let list;
    try { list = readdirSync(dir); } catch { return; }
    for (const name of list) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      if (!name.endsWith('.js') && !name.endsWith('.mjs')) continue;
      const text = readFileSync(p, 'utf8');
      for (const m of text.matchAll(/from\s+'(@deepseek-ai\/[^']+)'/g)) found.add(m[1]);
      for (const m of text.matchAll(/import\s+'(@deepseek-ai\/[^']+)'/g)) found.add(m[1]);
    }
  };
  walk(join(REPO, 'lib'));
  return [...found];
}

/** 包外部依赖里属于 @deepseek-ai 的那部分。 */
function scopeDeps(manifest) {
  const names = new Set();
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      if (name.startsWith('@deepseek-ai/')) names.add(name.slice('@deepseek-ai/'.length));
    }
  }
  return [...names];
}

/** 只落地这些顶层目录（够跑即可）。 */
const KEEP_DIRS = ['lib', 'dist', 'esm', 'cjs'];
const KEEP_FILES = ['package.json', 'LICENSE'];

function writePackage(name, written) {
  const pkgNode = SCOPE[name];
  if (pkgNode === undefined) return null;
  const manifestNode = pkgNode.files?.['package.json'];
  if (manifestNode === undefined) return null;
  const manifest = JSON.parse(nodeBytes(manifestNode).toString('utf8'));
  const targetRoot = join(SCOPE_DIR, name);
  const walk = (node, relative) => {
    for (const [childName, child] of Object.entries(node.files ?? {})) {
      const childRel = relative === '' ? childName : relative + '/' + childName;
      if (child.files) {
        if (!KEEP_DIRS.includes(childRel.split('/')[0])) continue;
        walk(child, childRel);
        continue;
      }
      const top = childRel.split('/')[0];
      if (!KEEP_FILES.includes(childRel) && !KEEP_DIRS.includes(top)) continue;
      const target = join(targetRoot, ...childRel.split('/'));
      if (existsSync(target)) continue;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, nodeBytes(child));
    }
  };
  walk(pkgNode, '');
  writeFileSync(join(targetRoot, 'package.json'), nodeBytes(manifestNode));
  written.push(name);
  return manifest;
}

const entriesFinal = entries.length > 0 ? entries : scanLibEntries();
const written = [];
const visited = new Set();
const queue = all
  ? Object.keys(SCOPE)
  : entriesFinal.map((e) => e.replace(/^@deepseek-ai\//, ''));

if (queue.length === 0) {
  console.error('没有入口包：lib/ 里没扫到 @deepseek-ai/* 的裸导入，也没给 --entry。');
  process.exit(2);
}

mkdirSync(SCOPE_DIR, { recursive: true });
while (queue.length > 0) {
  const name = queue.shift();
  if (visited.has(name)) continue;
  visited.add(name);
  const manifest = writePackage(name, written);
  if (manifest === null) {
    console.log('  ！asar 里没有 @deepseek-ai/' + name + '（跳过）');
    continue;
  }
  for (const dep of scopeDeps(manifest)) if (!visited.has(dep)) queue.push(dep);
}

console.log('已抽 ' + written.length + ' 个包到 ' + SCOPE_DIR);
console.log('  ' + written.map((n) => '@deepseek-ai/' + n).join('\n  '));
console.log('');
console.log('下一步：node tools/verify-load.mjs "<DSH_HOME>\\profiles\\<profile>" 看插件能不能解析依赖。');
