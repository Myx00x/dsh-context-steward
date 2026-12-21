// 打包：默认只列清单（dry-run），带 -Zip 才真的生成 dist/*.zip。
//
// 为什么做成正式脚本：2026-12-08 想打包时发现「打包脚本不存在」——
// 前几次是我临时写、用完删，dist 里躺着一个 02:25 的旧包，
// 而源码已改到 03:32。没有常态脚本，分发物会悄悄过期。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// 用 fileURLToPath 而不是手撕 pathname：本项目路径含中文与空格，
// `url.pathname` 会留下百分号编码与多余前导斜杠，实测导致「文件 0 个」。
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = path.join(ROOT, 'dist');
const NAME = 'dsh-context-steward';

// 只打运行必需的东西。记忆里的大文件（演进流水账）不进包：
// 它们是本项目的研发过程记录，不是插件运行所需。
const INCLUDE = [
  'package.json',
  'cordis.patch.yml',
  'README.md',
  'lib',
  'models',
  'assets',
  'src',
];

const files = [];
for (const item of INCLUDE) {
  const p = path.join(ROOT, item);
  if (!fs.existsSync(p)) continue;
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        // 备份/临时文件不进包：lib 里躺着 _bak-mls.js(515KB)、_bak-pdef.js(506KB)
        // 与 apply.js.bak-*，它们不是运行所需，打进去只会让包臃肿、还可能被误 import。
        if (/_bak-|\.bak[-.]|\bbak\b/.test(e.name)) continue;
        if (e.isDirectory()) walk(f);
        else files.push(path.relative(ROOT, f));
      }
    };
    walk(p);
  } else files.push(item);
}

const total = files.reduce((s, f) => s + fs.statSync(path.join(ROOT, f)).size, 0);
console.log(`文件 ${files.length} 个，共 ${(total / 1024 / 1024).toFixed(2)} MB`);

if (!process.argv.includes('-Zip')) {
  console.log('（只列清单；加 -Zip 才生成）');
  for (const f of files.slice(0, 12)) console.log('  ' + f);
  if (files.length > 12) console.log(`  … 其余 ${files.length - 12} 个`);
  process.exit(0);
}

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const zip = path.join(OUT_DIR, `${NAME}-${pkg.version}.zip`);

// 用 .NET ZipFile 而不是 Compress-Archive：本机实测 `Compress-Archive` 找不到
// Microsoft.PowerShell.Archive 模块（CommandNotFoundException）。.NET 这条路不依赖模块。
const script = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipPath = '${zip.replace(/'/g, "''")}'
if (Test-Path $zipPath) { [System.IO.File]::Delete($zipPath) }
$zip = [System.IO.Compression.ZipFile]::Open($zipPath, 'Create')
try {
${files.map((f) => `  [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, '${path.join(ROOT, f).replace(/'/g, "''")}', '${f.replace(/'/g, "''").replace(/\\/g, '/')}')`).join('\n')}
} finally { $zip.Dispose() }
`;
const tmp = path.join(OUT_DIR, '_pack.zip.ps1');
// ⚠️ 必须带 UTF-8 BOM：Windows PowerShell 5.1 读无 BOM 的 .ps1 会按 ANSI 解码，
// 本项目路径是全中文 → 实测变成「妗岄潰」（桌面的乱码）并报 DirectoryNotFound。
fs.writeFileSync(tmp, '\uFEFF' + script, 'utf8');
try {
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp], { stdio: 'inherit' });
} finally {
  fs.unlinkSync(tmp);
}
console.log(`已生成 ${zip}（${(fs.statSync(zip).size / 1024 / 1024).toFixed(2)} MB，${files.length} 个文件）`);
