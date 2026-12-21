// 把 src/client.js 包成宿主能加载的浏览器包（lib/client.js）。
//
// 为什么不用打包器：这一半**不 import 任何东西**（React 由 factory 的 `require`
// 注入），没有要解析的依赖、没有要 tree-shake 的代码，外壳本身就是全部“构建”。
//
//   window.__ModuleLoader__.load({ id: "dsh-context-steward", factory: (require) => {
//   var module = { exports: {} }; var exports = module.exports;
//   <src/client.js 原样>
//   return module.exports; } });
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const id = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name

const head = `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: (require) => {\n`
  + 'var module = { exports: {} }; var exports = module.exports;\n'
const tail = '\nreturn module.exports; } });\n'

const source = readFileSync(join(root, 'src', 'client.js'), 'utf8')
if (source.includes('return module.exports; } });')) {
  throw new Error('build-client: src/client.js 里已经有外壳尾巴了，它是源码不是产物')
}

const bundle = head + source + tail
writeFileSync(join(root, 'lib', 'client.js'), bundle)
console.log(`build-client: lib/client.js 已写出（${String(bundle.length)} 字符，源 ${String(source.length)} 字符）`)
