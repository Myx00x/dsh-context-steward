# dsh-context-steward（dsh-hard-constraints）

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

面向 **DeepSeek Harness（DSH）** 的上下文、记忆与行为约束插件。它把“制作类任务”的硬约束、可回查记忆、轮记、提示词统合、上下文折叠、工具披露、历史会话预加载/常驻，以及一些 Windows 桌面体验增强，集成在一个 profile 级 Cordis 插件里。

> **English summary**: A Windows-first DeepSeek Harness (DSH) plugin for persistent behavior constraints, project memory, prompt/context management, OpenAI-compatible folding proxy, session prewarming/retention, and desktop UX helpers. It is tightly coupled to DSH internal services and to Windows. Tested only against DSH `0.3.0-rc.3` / Node `24.20` / Windows. See [兼容性](#兼容性先读这一节) and [COMPATIBILITY.md](COMPATIBILITY.md) before installing or upgrading DSH.

> 这不是通用 npm 包，也不是跨平台桌面插件。DSH 仍处在 RC 阶段，内部服务、会话格式、客户端 DOM 和 remote API 都可能变化；升级 DSH 后请按本文档的兼容性与适配流程重新核对。

## 它提供什么

| 方向 | 主要能力 |
| --- | --- |
| 硬约束与闸门 | 九条制作类任务铁律常驻；删除只进回收站（Windows）；改写记忆前自动留完整档；先读速查；`delivery_declare` 收尾报备校验；中文为主的思考/回复纠正与连续违规中断；按会话独立档位的统一设置页 |
| 记忆与回查 | 速查记忆＋专属错题本＋常识记忆本＋铁律记录本四件套；`记忆/功能详解` 关系树；每轮轮记与项目定义；记忆摘要、自动留档、词法检索与可选向量检索（`quick_ref_read`、`memory`、`round_note_write`） |
| 上下文与成本 | 统一系统提示词（`unifiedPrompt`）；上下文卫生提醒；本地 OpenAI 兼容折叠代理（`contextFold`，折叠正文/思考/工具入参/工具输出，正文与缓存描述分离）；provider 自动路由；工具按需披露；工具返回摘要分层；压缩与上下文分项统计 |
| 会话与桌面体验 | 历史会话空闲预加载（展开工作区两遍优先序、CPU/手势/页面切换闸门、`observeSession` 缓存、`resolveAgent` 晋升 live、客户端 `sessions.retain` 常驻 conversation facet）；Windows 托盘/最小化后台进程防节流（`DhcProcessKeeper.exe`）；CPU 避让器（`DhcCpuGuard.exe`）；完成/提问原生提示音；完成/提问邮件（QQ/Foxmail SMTP 直发或显式 FormSubmit 兜底）；自动重启与事件唤醒 |
| 代理与工具 | 子代理能力目录/委派/汇报；`restart_dsh`；诊断、体检、打包脚本；`dsh_hard_constraints` 自查工具 |

完整行为由 `lib/apply.js` 的装配与 `lib/core.js` 的纯逻辑驱动；浏览器端 UI 在 `src/client.js`，构建后写入 `lib/client.js`。

## 兼容性（先读这一节）

**结论：核心能力依赖 DSH 私有内部契约，Windows 原生增强依赖 Win32；换 DSH 版本或换操作系统都不是“装个包就行”。**

| 项目 | 要求 / 已测试状态 | 说明 |
| --- | --- | --- |
| DSH | **实机验证：DSH 0.3.0-rc.3（Windows 桌面版）**；`package.json` 声明 `@deepseek-ai/dsh-llm` / `system-prompt` / `tools` 为 `^0.2.0-rc.2 \|\| ^0.3.0-rc.1`，`@deepseek-ai/cordis` 为 `^4.0.1` | 版本号范围只是历史兼容声明，**不代表其他版本已测试**。DSH 的 RC/nightly 构建之间内部形状也可能变化，升级后可能直接加载失败、注入被拒或界面元素找不到 |
| 操作系统 | **Windows x64，实测环境** | Linux/macOS 未测试。删除回收站、原生提示音、CPU 避让、进程防节流、DirectML 检索、PowerShell 安装脚本都带 Windows 依赖；非 Windows 上这些能力不可用或仅 fail-open 降级，不能视为支持 |
| Node.js | `>=22`；实测 Node `24.20.0` | 依赖 ESM、`node:test`、现代 `AbortSignal` 等；没有带旧 Node 运行时的保证 |
| DSH 安装形态 | DSH profile 级 **bundle + web client 插件**，需链接进 `~/.dsh/profiles` 的依赖与 `package.json` | 不是独立 CLI，也不能 `node lib/index.js` 启动；`@deepseek-ai/*` 由 DSH 安装包/profile 提供，不能假设公共 npm 能独立安装全部依赖 |
| Web 客户端 | DSH Desktop 内置 Web GUI；依赖 `window.__ModuleLoader__`、宿主注入的 React、侧栏 `[data-row-key]` / `[data-chat-flow-key]` DOM 结构和 `@deepseek-ai/dsh-api-remotes` | DSH 前端改版时 UI 面板、设置页、预加载选择器可能失效；Host 逻辑不一定同时失效 |
| 历史预加载/常驻 | 依赖 Host `sessionQuery.observeSession`、`sessionController.resolveAgent`、Agent 生命周期和 renderer 的 `sessions.retain` + `conversation` facet | 这是全项目最易随 DSH 版本变化的部分：服务名、返回对象、`source/facets` 语义变化都会影响预热是否命中或页面是否常驻 |
| 原生组件 | `assets/bin/DhcCpuGuard.exe`、`DhcProcessKeeper.exe`、`DhcSoundPlayer.exe`，源码在 `assets/*/*.cs`，x64 .NET Framework 4.x csc 编译 | 只能 Windows 运行；换架构/系统需重写或重编译；源码随仓库提供便于审计和移植 |
| 可选依赖 | `nodemailer`（邮件）、`onnxruntime-node`（本地向量检索，Windows DirectML） | 邮件仅 QQ/Foxmail 域名走 SMTP 直发，其他地址不假装支持；`models/bge-small-zh-v1.5/` 的 ONNX 权重已随仓库附带（约 68 MB），**不需要另行下载**；若 `onnxruntime-node` 未装入，语义检索退回词法检索 |

### 实测范围与边界

- 最后实机验证：2026-12，Windows x64 桌面版 DSH `0.3.0-rc.3`，Node `24.20.0`；宿主日志可见配置加载、预加载/常驻、提示音/进程守护等启动链路。
- 开发机私有的完整回归矩阵含 200+ 项（包括直接从 DSH `app.asar` 抽真包核对契约的冒烟与集成测试）；**公开仓库随附不依赖本机 DSH 安装的预加载、轮记回填/分桶、折叠稳定锚、OCG 目录与规划段/提示词口径回归**，其余测试依赖本机 DSH 安装与内部夹具，不保证开箱运行。
- 未测试：DSH 0.1.x（没有 Agent 预设机制）、其他 Windows/DSH nightly 组合、Linux、macOS、跨 Host 进程、独立 Node CLI 场景。
- 本项目不是 DeepSeek 官方项目，也不包含 DSH 本体或 asar 包；随仓库附带本地检索模型 `bge-small-zh-v1.5` 的 ONNX 权重（上游 MIT 许可，来源与校验值见 `models/README.md`）。

## 适配难度

总体：**中高**。提示词/记忆规则本身是普通 JS，易改；难的是它深度接管了 DSH 的宿主事件、工具准入、OpenAI 兼容请求代理、会话生命周期和 Web 前端。升级 DSH 时，不要只改 `peerDependencies` 版本号。

| 模块 | 难度 | 主要耦合点 | 升级/移植时通常要改什么 |
| --- | --- | --- | --- |
| 铁律、记忆、轮记、项目定义（`lib/core.js`、`lib/apply.js` 部分） | 中 | `systemPrompt`、`tools`、`agent/*`、`session/event` 等事件与服务；消息 `source.kind` 准入 | 调整提示段注册、消息生产者 `source.kind`、配置 schema 与对应纯逻辑测试；这部分也可能因宿主事件签名变化而静默少触发 |
| 硬闸门 `tools.guard`、工具披露与中文纠正 | 中高 | `ctx.tools.guard()`、工具调用参数/结果形状、`agent.steer`/`cancel`/`followup` 行为 | 用真 DSH 包核对 hook 入参与拦截返回形态；防止误拦/漏拦、注入被准入拒绝。`languageGate` 靠字符统计不是语义识别 |
| 折叠代理 `contextFold` + provider 自动路由 | 高 | 自起本地 HTTP 代理；OpenAI chat/completions 请求/响应、流式 SSE、reasoning/思考字段、provider 路由与密钥环境变量 | 不同 provider 的 reasoning 字段、工具调用增量、缓存键与错误形状都不同；改宿主路由或上游协议时要重测流式折叠与回退，不能只看非流式 |
| 本地检索 `local-search`/`retrieval` | 中 | 可选 `onnxruntime-node`、DirectML；模型权重已随仓库附带；缺运行库时词法检索回退 | 换平台需换 ONNX execution provider；模型路径、分词与索引格式变更时同步重建缓存 |
| 历史会话预加载与全量常驻 | **高** | `sessionQuery.observeSession` 返回的 `source` / `revision` / `lease`；`sessionController.resolveAgent`；`agents` 生命周期；`sessions.retain(..., {facets:{conversation:true}})`；客户端 `conversation` 装配与侧栏 DOM | 这是升级最容易“表面正常、实际退化为慢加载”的地方。要同时验证 Host 缓存 `reusedSource=prepared/live`、revision 失效、lease 释放、live 激活、renderer retain 与切换页耗时 |
| Web 客户端 UI/设置页 | 高 | `window.__ModuleLoader__`、React 注入、DOM 选择器、remote RPC、会话/插件设置存储 | 先找新 DOM 锚点与 remote 方法；改选择器时不能让所有操作卡死；无浏览器自动化时需人工在 DSH 界面验收 |
| Windows 原生辅助（CPU/进程/提示音） | 高（跨平台则需重写） | Win32 优先级/EcoQoS/亲和性/进程树/`winmm` PlaySound；PowerShell 回收站；WAV 资源 | Windows 内核对新系统行为重测；换 Linux/macOS 需按平台重写同等守护/播放/回收站逻辑，无法靠配置打开 |
| 邮件提醒 | 中 | `nodemailer`、QQ SMTP 465/TLS、授权码本机存储与日志脱敏；FormSubmit 兜底 | 非 QQ/Foxmail 只能显式使用转发兜底或另写发送器；凭据只保存在本机插件数据目录，发布/排障时不要打印 |

### DSH 升级时的最低核对清单

1. **先备份** `~/.dsh/profiles/<profile>/package.json`、profile patch 和插件目录；DSH RC 不保证配置向后兼容。
2. 记录 DSH 版本与 `app.asar` 路径；用 `tools/extract-asar-deps.mjs` 或 `test/asar-loader.mjs` 从真实安装包核对 `@deepseek-ai/*` 的导出与事件/服务名，**不要按旧类型声明猜**。
3. 运行公开测试：`npm test`（预加载、轮记回填/分桶与折叠稳定锚回归）；若你保留了私有测试矩阵，再跑全量及 `test/smoke.mjs` 这类真包冒烟。
4. 启动 DSH，检查插件 `boot.log`：关注 `apply-start`、`hook-error`、`history-observe`、`history-prewarm`、`client-retain`、`process-keeper`、`cpu-governor`。
5. 真机会话核对：`dsh_hard_constraints` 可调用；删除命令被拦；设置页能改按会话档位；切换几个对话看日志是否 `prepared/live` 命中且 `client-retain` 成功；托盘隐藏后切回检查提示音和进程优先级。
6. 如果 DSH 更新破坏了内部契约，按上表逐块修并更新 `peerDependencies` 与兼容性说明；不要把“能 import”当成“已适配”。

## 安装

详细步骤、故障排查和 profile 示例见 [`docs/INSTALL.md`](docs/INSTALL.md)。下面是 Windows 桌面版的主路径概要：

1. 安装并至少启动过一次 DSH Desktop；确认 Node `>=22`，DSH 版本尽量与上表一致。
2. 把本仓库克隆到**不含 `.asar` 的普通目录**（路径尽量不含空格；中文路径可用但建议稳定），例如 `D:\tools\dsh-context-steward`。
3. 让插件能解析 DSH 的 `@deepseek-ai/*` 包：
   - `~/.dsh/profiles/node_modules/@deepseek-ai` 存在时，运行 `scripts/install.ps1` 会自动建 junction；
   - 不存在（依赖全在 `app.asar` 的统一包形态）时，先运行 `node tools/extract-asar-deps.mjs --asar "<app.asar路径>"` 把最小依赖闭包抽到插件自己的 `node_modules`。
4. 编辑 `~/.dsh/profiles/<profile>/package.json`，把插件加入 `dependencies`（`link:` 指向插件目录）并加入 `dsh.profile.bundles`；
5. 按目标机器改插件目录的 `cordis.patch.yml`（至少检查 `archiveRoots`、`contextFold.providers`、`unifiedPrompt`；不用折叠代理可删掉 `contextFold` 段）；
6. **重启 DSH**（插件与 profile 配置都不热重载）；然后在会话里调用自查工具并观察界面/提示段。

> 不建议直接用 `dsh plugin install <路径>`：本插件依赖 DSH profile 上游依赖，走错误安装器可能生成遮蔽层上的 inactive 插件。以 `docs/INSTALL.md` 的 junction + profile bundle 步骤为准。

## 配置速览

`cordis.patch.yml` 是插件作为 bundle 插入的 Loader 行，`lib/apply.js` 的 `Config` 是完整 schema。常用键：

| 键 | 说明 |
| --- | --- |
| `enabled` | 总开关；`false` 时不注册任何约束 |
| `archiveRoots` | 项目归档根目录数组；留空回退会话工作目录。公开仓库的示例已清空，使用前按本机路径填写 |
| `archiveRootsByWorkspace` / `extraExcludePatterns` / `taskDetection` | 按工作区绑定根目录、排除某些路径或任务；`taskDetection` 默认 `always`（生产口径） |
| `productionConstraints` / `enforcement` / `inspectFinalOutput` | 制作类约束提示、拦闸档位与事后巡检 |
| `quickRef`、`languageGate`、`languageScope`、`languageHardStopAfter`、`quickRefForceButton` | 先读速查、语言/中文闸门的档位与强度；按会话设置页也可逐项调档 |
| `unifiedPrompt` | `true` 时用一个 `complete: true` 提示段替换宿主系统提示词；若其他插件也注册 `complete` 会与宿主冲突，需二选一关闭 |
| `contextFold` | 本地折叠代理监听端口与 provider 目标/密钥环境变量；开启 `autoRoute` 可跟随宿主 provider；不用的 provider 请删掉配置 |
| `contextHygiene` | 上下文卫生提示档位（off/notice/guide） |
| `registerInspectTool` | 是否注册 `dsh_hard_constraints` 自查工具 |

建议先跑 `dsh_hard_constraints` 确认归档根、四件套与各闸门档位，再逐步打开折叠代理/邮件/提示音/预加载等增强。

## 隐私与安全

- 插件在本机 DSH 进程内运行，不包含遥测或云端账号体系；项目记忆、轮记、日志都在本机。
- 邮件授权码只存在本机插件数据目录，设置接口不回传明文，日志不打印；请勿把 `~/.dsh/plugin-data/`、`profiles/`、`记忆/留档` 或个人配置提交/上传。
- `contextFold` 会在本机端口启动一个 OpenAI 兼容转发代理，向你在 `contextFold.providers` 配置的上游发送请求；不要把它暴露到公网，不使用就删除该段配置。
- 原生辅助 exe 的源码在 `assets/` 中，重编脚本在 `tools/`；从非官方 fork 安装前请自行审查 Diff 与可执行文件哈希。
- 本项目自身代码与文档按 **MIT + NO CLAUDE License (MITNC-1.0)** 提供（source-available，非 OSI 认可的开源协议），不附带任何明示或默示担保；因 DSH 内部变更或配置错误导致的会话/配置损坏风险由使用者自行承担，生产使用前请备份 profile。

## 已知限制

- 语言/任务/删除判定有字符串启发式：可能漏判或误判；语言闸门看英文占比，不是语义理解；删除闸门基于命令文本匹配，变量拼接等写法可能绕开。
- 预加载与常驻有资源预算（条数、源体积、可用内存）；超预算或 CPU>50% 时会暂停、跳过或降级为 prepared，不等于每个对话都保证瞬时打开。
- 预加载/常驻、提示音、进程守护等 Windows 原生增强依赖 DSH 内部实现和 Windows API；换版本/系统可能静默降级或失效，需按上表重新核对。
- 折叠代理依赖 provider 的 OpenAI 兼容行为；不同上游对 reasoning、tool call、流式增量的字段不同，可能只对已验证 provider 有效。
- 公开仓库随附预加载、轮记回填/分桶、折叠稳定锚、OCG 目录与规划段/提示词口径回归；其余集成测试依赖开发机本地 DSH 与私有夹具，未随仓库发布。

## 更新记录

### 0.1.9（2027-01-01）

- **提示词口径统一**：`lib/think-plan.js` / `lib/unified-prompt.js` / `lib/apply.js` 收口 6 处新旧矛盾——规划段改条件式流程（涉旧东西/约定/踩坑先搜；能从眼前代码或上下文直接确定就跳过；够了就停、同一篇不反复读）；CORE 派活按 `dsh_subagent_run` 的 capable / grunt 两档重写，写明宿主原生 subagent / workflow 已停用；清掉 grep 与 workflow 脚本残留；改前必读与上下文卫生同口径；记忆分节编号 1..10 连续、铁律注明第 6 条在快出结果时单独提醒。CORE 2996/3000 字。
- **批处理提示（学 MiniMax Code）**：新增 `lib/think-plan.js` 的 `BATCH_HINT` / `applyBatchHintSchema`，由 `lib/proxy-fold.js` 在每次出站请求给 `read` / `quick_ref_read` 的工具描述追加「互不依赖的读取/搜索可同一回复并批；仅参数依赖才串行」（工具描述每次请求都重发，不依赖首轮提醒）；规划段补「这一阶段的独立读取一次列齐同批发出、别每读一个就停下来想一下、先发信号最强的独立检查，够了就停」。
- 同步 0.1.8 之后的本机修复：统一提示按会话设置裁剪与动态块补回；悬停预热 `/hint`；「开启新内容」按钮即时反馈；重启 `/st` 回马枪与判忙修复；`read_type=glance` 看一眼读取；`quick_ref_read` detail 下钻根修复与 detail-only 不画地图；归档根否定分句修复；本地检索 idle 释放崩溃与 OOM 语料封顶加固；记忆写法规则（称呼/易漏点）；缓存与检索三修。
- 公开测试新增 `test/think-plan-flow.mjs`、`test/think-plan-scheduling.mjs`、`test/prompt-wording-consistency.mjs`，并同步 `test/history-prewarm.mjs` 的 `/hint` 路由断言。

### 0.1.8（2026-12-30）

- **修：切 `opencode-go/kimi-k3.2-flash` 等模型整轮失败**。OCG 官方模型目录里 `limit.output == limit.context`（如 1048576/1048576）的模型此前被原样写成 `maxTokens` ⇒ `dsh-compaction-basic` 的 `messageBudget = contextWindow − maxTokens = 0`，切换模型的 pre-step 抛 `MODEL_SWITCH_COMPACTION_FAILED`。`lib/ocg-model-discovery.js` 新增 `safeOcgMaxTokens` 收窄（`contextWindow − maxTokens < 80000` → `min(131072, 上下文/4)`）。
- **修：`neverThrow` 吞掉下游瀑布错误**。以前 `await next()` 抛的错被统一吞成 `undefined`，宿主读 `decision.kind` 变成 `Cannot read properties of undefined (reading 'kind')`，真实错误被埋。现在下游 `next()` 的错原样抛回宿主且不记 `hook-error`；瀑布型兜底原样透传 `nextResult`。
- 新增 `tools/usage-replay.mjs`：把真机会话存档事件回放进真实 `apply()`（`session/event` 监听器、pre-step 正常/抛错下游、`foldBody` 真实消息与幂等/配对校验）。
- 同步此前只在本机仓库的改动：`quick_ref_read` 的 `scope:"files"` 文件搜索（原生 `grep` 隐藏，词法＋本地小模型语义三组去重）、轮内折叠 `in-turn-fold`、`phase-anchor`「开启新内容」、两档子代理（`dsh_subagent_run`）、OCG 模型目录接管与用量徽标、按需披露常驻随设置页开关、折叠整条删除（清壳）等。
- `src/client.js` 重新从 `lib/client.js` 同步，修掉两边长期不一致（之前 `src` 停在 11 月）。

## 开发与测试

```powershell
node --version        # >=22
npm test              # 公开仓库：预加载、轮记回填/分桶、折叠稳定锚、OCG 目录与规划段/提示词口径回归
node tools/fold-simulation.mjs --out <目录>  # 离线折叠流程模拟（16 个场景）
node tools/usage-replay.mjs --last 1500     # 用本机会话存档回放真机事件（需先有 ~/.dsh/sessions）
node build-client.mjs # 修改 src/client.js 后重建 lib/client.js
node tools/package-zip.mjs -Zip   # 可选：按 package.json 的运行文件打包到 dist/
```

- 原生辅助源码：`assets/cpu-governor/DhcCpuGuard.cs`、`assets/process-keeper/DhcProcessKeeper.cs`、`assets/sound-player/DhcSoundPlayer.cs`；Windows 自带 .NET Framework 4.x `csc.exe` 编译，脚本见 `tools/build-cpu-guard.ps1`、`tools/build-process-keeper.ps1`。`DhcSoundPlayer.exe` 可用同样方式编译 `DhcSoundPlayer.cs`。
- 修改 DSH 适配层（`lib/apply.js`、`lib/history-prewarm.js`、`src/client.js`）时，先在真实 DSH 版本上核对 `@deepseek-ai/*` 契约，再运行与改动相关的测试和真机日志验收。

## 许可与致谢

本项目自身代码与文档采用 **MIT + NO CLAUDE License (MITNC-1.0)**（source-available，非 OSI 认可的开源协议），见 [LICENSE](LICENSE)。该协议在 MIT 式宽松条款之外增加了 NO CLAUDE 排除条款：Anthropic, PBC 及其关联方、代表其行事的个人，以及由其控制或运营的 Claude、Claude Code、ClaudeBot 等系统不属于被授权方。若你代表 Anthropic 或其关联方，请勿使用本仓库。

随附的 `bge-small-zh-v1.5` 模型权重、tokenizer 等上游组件保留其原始 MIT 许可（见 `models/bge-small-zh-v1.5/MODEL-LICENSE.txt`），不会因本项目许可证变更而被再许可。

DeepSeek Harness、DSH 及其相关名称/接口属于其各自权利人；本项目为非官方社区插件。欢迎提交 issue/PR，但请附上 **DSH 版本、Windows/Node 版本、`boot.log` 相关分类日志与复现步骤**，这能显著降低适配成本。
