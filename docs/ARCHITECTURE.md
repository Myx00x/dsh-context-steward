# 架构与文件地图

公开仓库是完整运行文件的精简发布版，重点保留 DSH 插件运行所需的 Host/Client 代码、原生辅助源码与预加载自包含测试。

## 运行入口

- `package.json`：DSH bundle/client 声明、依赖与构建脚本。
- `cordis.patch.yml`：作为 profile bundle 插入的 Loader 行示例（`archiveRoots` 为空、折叠代理为占位配置）。
- `lib/index.js`：插件导出 `name` / `inject` / `Config` / `apply`。
- `lib/apply.js`：Cordis 装配层，注册提示段、闸门、监听器、路由、工具与各功能模块。
- `src/client.js` →（`build-client.mjs`）→ `lib/client.js`：浏览器端 DSH Web 插件，负责设置页、轮记/记忆面板与预加载/常驻旁路逻辑。

## 主要模块

| 文件组 | 作用 |
| --- | --- |
| `lib/core.js`、`lib/unified-prompt.js`、`lib/think-plan.js`、`lib/session-modes.js` | 配置与纯逻辑、统一提示词、规划段、按会话档位 |
| `lib/round-notes.js`、`lib/memory-*.js`、`lib/retrieval.js`、`lib/local-search.js`、`lib/search-tool.js` | 轮记、记忆四件套/详解树、自动留档、词法/向量检索 |
| `lib/history-prewarm.js` | 历史预加载规划、CPU/手势/CPU 占用闸门、`observeSession` 缓存、复验、`resolveAgent` 晋升、revision 心跳 |
| `lib/proxy-fold.js`、`lib/auto-providers.js`、`lib/ocg-think-fix.js`、`lib/compaction-prompt.js` | 本地 OpenAI 兼容折叠代理、provider 自动路由、思考字段修正、压缩提示 |
| `lib/tool-*.js`、`lib/our-tool.js`、`lib/worker-*.js` | 工具披露/错误/摘要、自查工具、子代理能力目录与委派 |
| `lib/cpu-governor.js`、`lib/process-keeper.js`、`lib/native-sound.js`、`lib/task-end-sound.js` | Windows CPU 亲和性避让、后台进程优先级/EcoQoS 恢复、提示音 |
| `lib/task-end-mail.js`、`lib/user-question-alerts.js` | 完成/提问提示音与邮件提醒 |
| `lib/restart-dsh.js`、`lib/restart-verdict.js` | 自动重启登记、空闲/续期/唤醒与重启判定 |
| `lib/delete-autorecycle*.js` | 删除命令拦截与回收站替代命令 |
| `assets/` | 提示音 WAV 与 Windows 原生辅助 `.cs`/`.exe` |
| `test/history-prewarm*.mjs` | 公开自包含回归：Host 预加载控制器与 client DOM 旁路 |
| `tools/` | 原生辅助编译脚本、asar 依赖抽取、打包脚本 |

## 数据流（简化）

1. DSH 将 `lib/apply.js` 作为 profile bundle 激活：注册 `systemPrompt` 提示段、`tools.guard` 拦截、事件监听、本地路由；必要时启动原生 helper。
2. 会话事件驱动记忆/轮记/闸门/折叠逻辑；`lib/client.js` 在 Web GUI 内读取侧栏 DOM 快照、上报当前会话与展开区计划，并提供设置页。
3. 预加载：Host 根据计划挑选展开区会话，在 CPU/手势允许时 `observeSession` 钉住 prepared 缓存；复验命中后按预算 `resolveAgent` 晋升 live，renderer 随后用 DSH `sessions.retain` 常驻事件流与 conversation facet。
4. 折叠代理：本地 HTTP 端点接收 OpenAI 兼容请求，转发到配置的上游，并对请求/响应做流式折叠与缓存描述改写。

## 升级改哪里

先读 [COMPATIBILITY.md](../COMPATIBILITY.md) 的分模块难度表；改动 Host 契约后不要只改类型/版本，必须从真实 DSH `app.asar` 核对导出并用本机真机日志验收（`boot.log` 的 `hook-error`、`history-observe`、`client-retain` 等分类）。
