# 兼容性与适配说明

本文档补充 [README](README.md) 的兼容性章节，面向想升级 DSH 或移植到其他平台的维护者。

## 1. 支持的基线

| 维度 | 基线 | 证据 / 备注 |
| --- | --- | --- |
| DSH | **0.3.0-rc.3**（Windows desktop） | 实机验证：加载 profile bundle、插件设置页、历史预加载/激活/常驻、进程防节流与提示音相关日志正常 |
| Node.js | **24.20.0**（最低声明 `>=22`） | `node:test` 与 ESM 模块加载；无旧版本 CI 覆盖 |
| OS | **Windows x64** | 3 个预编译 `assets/bin/*.exe`，PowerShell 回收站/安装脚本，Windows 进程优先级、DirectML |
| DSH 形态 | 桌面版 `app.asar` + `~/.dsh/profiles/<profile>` | 依赖 `@deepseek-ai/*` 的 profile bundle / client 注入机制 |
| 插件名称 | `dsh-context-steward`（历史名 `dsh-hard-constraints`） | `package.json` 的 `name` 与 `dsh.bundle.patch`；旧名仅保留兼容链接 |

`package.json` 的 peerDependencies 写有 `^0.2.0-rc.2 || ^0.3.0-rc.1`，这是历史安装范围声明，**不是当前完整回归矩阵**。0.2.x 没有 Agent 预设等后续机制；其他 0.3 nightly 构建也可能因内部结构变化而行为不同。

## 2. 宿主内部接口依赖

本插件不是只使用公开 API。升级前请先从实际 DSH 安装包的 `app.asar` 中核对下列对象是否仍存在、签名是否一致：

- 宿主服务/事件：`systemPrompt`、`tools`（含 `tools.guard`）、`agents`、`sessionQuery`、`sessionController`、`webServer`、`agent/*`、`session/event`、`llm/*` 等。
- 消息注入准入：插件发出的消息使用自有的 `source.kind`；DSH 的会话格式（例如 v4）对 `source.kind` 有准入限制，变化会导致输入被拒或整轮失败。
- 会话持久化：`sessionQuery.observeSession` 返回的对象需要提供 `header`、`events`、`source`、`revision`、`retain()`、`[Symbol.dispose]()`；`source` 的 `prepared` / `live` 语义直接影响预热复用判定。
- Agent 提升：`sessionController.resolveAgent(sessionId)` 用于把已预热的会话提升为 live Session；它的返回值和会话所有权约束随版本可能变化。
- Web 客户端：`window.__ModuleLoader__` 注入入口、`require` 得到的 React、`@deepseek-ai/dsh-api-remotes`、会话接口 `sessions.retain(..., { facets: { conversation: true } })` 以及侧栏 DOM `[data-row-key]`、`aria-expanded`、`aria-selected`、`[data-chat-flow-key]`。
- Provider 代理：响应/请求是 OpenAI 兼容 JSON/SSE，但 reasoning/思考、工具调用增量、usage/cache 字段并非统一标准。

## 3. 分模块适配难度

| 模块（大致位置） | 难度 | 说明 |
| --- | --- | --- |
| 纯逻辑与提示/记忆（`lib/core.js`、`lib/unified-prompt.js`、`lib/memory-*.js`） | 中 | 大部分是普通 JS；难在事件触发与消息准入。可先跑纯逻辑测试，再验证宿主装配 |
| 闸门与工具（`lib/apply.js`、`lib/our-tool.js`、`lib/tool-*.js`） | 中高 | 依赖工具运行时 guard 返回约定、中文纠正所需 steer/cancel/followup；功能多，回归面广 |
| 折叠代理（`lib/proxy-fold.js`、`lib/auto-providers.js`、`lib/ocg-think-fix.js`） | 高 | 419KB 级的请求/响应改写；对上游流式结构、思考和工具调用字段敏感，必须用真实 provider 样本回归 |
| 本地检索（`lib/local-search.js`、`lib/retrieval.js`） | 中 | 词法检索无平台依赖；向量检索需要可选 `onnxruntime-node` 与 Windows DirectML，ONNX 权重已随仓库附带（`models/bge-small-zh-v1.5/`，约 68 MB）；缺运行库时 fail-open 到词法 |
| 历史预加载/常驻（`lib/history-prewarm.js`、`src/client.js` 的 prewarm/retain 段） | **高** | Host 缓存、revision、lease 释放、resolveAgent 晋升、renderer 侧 retain 与 DOM 选择器同时耦合。需同时看 `history-observe`、`history-prewarm`、`client-retain` 与真实切页耗时 |
| Web UI（`src/client.js` → `build-client.mjs` → `lib/client.js`） | 高 | React 注入 + DOM 选择器 + remote RPC；前端改版时容易失效，且必须重启 DSH 验证 |
| 原生辅助（`lib/cpu-governor.js`、`lib/process-keeper.js`、`lib/native-sound.js`、`lib/task-end-sound.js`、`lib/delete-autorecycle*.js`） | 高（跨平台需重写） | Win32 API / PowerShell / `winmm` / .NET 编译；非 Windows 只能降级 |
| 邮件（`lib/task-end-mail.js`） | 中 | SMTP 仅支持 QQ/Foxmail 直发；凭据本机加密/脱敏要保留，不允许日志泄漏 |

## 4. 典型版本变化会坏在哪

- **DSH 前端改版**：侧栏 `data-row-key` 不是 `session:` 前缀、`aria-selected` 语义改变、`[data-chat-flow-key]` 消失 → 预加载计划不上报或会话切换无法暂停/重排；Host 预热仍可能成功但 UI 不常驻。
- **会话 API 改签名**：`observeSession` 不再有 `revision` / `source`，或 `retain()` lease 语义变化 → 预加载复用检查失效、缓存提前释放或旧日志无法刷新。
- **`resolveAgent` 行为改变**：可能不再返回 `{agent}`/`{error}` 结构，或不允许插件上下文直接调用；表现为 `activate-warn`、会话始终停在 `prepared`，首次进入仍慢。
- **renderer 的 `sessions.retain` facet 改名/移除**：`client-retain` 报错，Host 虽已 live 但前端每次进入仍需重建组件，现象与“没预热”类似。
- **消息/工具准入规则变严**：注入消息被拒绝、`tools.guard` 不生效或抛错；先看 `boot.log` 的 `hook-error`/注入失败，不要只改提示词。
- **provider 接口变化**：折叠代理流式响应解析失败、工具调用丢失、缓存字段错位；需按 provider 样本更新 `ocg-think-fix` / `proxy-fold`。
- **模型目录 `maxTokens` 占满上下文窗口**：`dsh-compaction-basic` 的 `resolveCompactSpec` 用 `messageBudget = contextWindow − maxTokens`（默认 headroom 65536、retainRatio 0.16 ⇒ 这个差至少要 ~7.8 万）。目录里 `limit.output == limit.context` 的模型（如 OCG 的 `kimi-k3.2-flash` 1048576/1048576）若原样写进 DSH，切到它时 pre-step 会抛 `Cannot switch to …: context compaction failed: compaction-basic: … leaving no message budget`（外层 code `MODEL_SWITCH_COMPACTION_FAILED`）。本插件 `ocg-model-discovery` 用 `safeOcgMaxTokens` 把这种值收窄到 `min(131072, 上下文/4)`；自建 provider 的模型配置也要手动留出预算。

## 5. 跨平台移植说明

- **Windows x64 是主目标**。`assets/bin/DhcCpuGuard.exe`（CPU 亲和性避让）、`DhcProcessKeeper.exe`（清除后台 renderer Idle/EcoQoS）、`DhcSoundPlayer.exe`（winmm 提示音）都是 x64 Windows 可执行文件；对应 `.cs` 源码附在 `assets/` 下。
- 删除拦闸的回收站替代命令基于 Windows PowerShell + `Microsoft.VisualBasic`；非 Windows 需要替换回收站实现。
- 本地向量检索可选 DirectML；macOS 可考虑 CoreML/CPU，Linux 可考虑 CPU/CUDA，但当前代码只验证了 Windows DSH 环境，不应假定配置即用。
- 前端与 Host 内部契约仍需适配 DSH；Linux/macOS 版 DSH 的服务名、路径、Web GUI 可能一致，也可能不同，必须重新跑真机检查。

## 6. 升级核对记录建议

每次升级 DSH 后至少记录：DSH 版本、OS/Node、`app.asar` 关键导出检查结果、`npm test` 输出、`boot.log` 中 `hook-error`/`history-prewarm`/`client-retain`/`process-keeper` 结果、以及一次真实“切会话 + 托盘切回”的耗时。若依赖行为改变，请同时更新 `package.json` 的 peerDependencies、README 和本文件。
