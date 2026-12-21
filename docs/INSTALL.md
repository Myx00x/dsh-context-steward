# 安装（Windows 桌面版 DSH）

> 这份说明面向 Windows 10/11 x64、DSH 桌面版 `0.3.0-rc.3`、Node `>=22`。其他版本请先读 [COMPATIBILITY.md](../COMPATIBILITY.md)。安装后必须**重启 DSH**；配置和源码不会热重载。

## 0. 安装前确认

```powershell
node --version                      # 需要 >= 22
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop"   # profile 名按实际目录调整
# 查看 DSH 安装位置（供统一包形态抽依赖用）
(Get-Process | Where-Object ProcessName -like '*DeepSeek*' | Select-Object -First 1).Path
```

把仓库放到一个普通目录（**不要放在 `.asar` 内，也不要用 `dsh plugin install <路径>`**），下文以 `$PluginDir` 表示，例如 `D:\tools\dsh-context-steward`。

## 1. 链接插件与 DSH 依赖

插件以 profile 级 bundle 运行，Loader 按包名解析，因此需要：

1. `~/.dsh/profiles/node_modules/dsh-context-steward` → `$PluginDir`（Junction）
2. `~/.dsh/profiles/node_modules/dsh-hard-constraints` → `$PluginDir`（历史兼容名，可建）
3. `$PluginDir/node_modules/@deepseek-ai` → `~/.dsh/profiles/node_modules/@deepseek-ai`（如果依赖在 profile 里）

先检查依赖形态：

```powershell
Test-Path "$env:USERPROFILE\.dsh\profiles\node_modules\@deepseek-ai"
```

- **True（依赖真实存在于 profile）**：运行本仓库的 `scripts\install.ps1` 建立联接：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -PluginDir $PluginDir -DshHome "$env:USERPROFILE\.dsh" -Profile desktop
  ```
- **False（依赖全在 `app.asar`）**：先从 DSH 安装包的 `app.asar` 抽取最小依赖闭包：
  ```powershell
  node .\tools\extract-asar-deps.mjs --asar "C:\Program Files\DeepSeek Harness\resources\app.asar"
  ```

如果系统没有 `node_modules` 中的 `nodemailer`，邮件提醒会在发信时明确失败；不使用邮件可以忽略。向量检索所需的 `bge-small-zh-v1.5` ONNX 权重已随仓库放在 `models/`，无需另外下载；只需可选依赖 `onnxruntime-node`，没有它时词法检索仍可用。

## 2. 把插件加入 profile

编辑 `~/.dsh/profiles/<profile>/package.json`（不是插件目录里的 `package.json`），加入两处；路径使用正斜杠：

```jsonc
{
  "dependencies": {
    "dsh-context-steward": "link:D:/tools/dsh-context-steward"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "…保留原有 bundles…",
        "dsh-context-steward"
      ]
    }
  }
}
```

其他依赖/已有 bundle 不要删。若用旧名 profile，可把依赖名改为 `dsh-hard-constraints` 或保持现有 link；新装建议使用 `dsh-context-steward`。

## 3. 修改插件配置 `cordis.patch.yml`

仓库里的 `cordis.patch.yml` 是**示例配置**。安装前至少检查：

| 配置 | 说明 |
| --- | --- |
| `archiveRoots` | 改成你的项目归档目录；不确定就留 `[]`（回退当前会话工作目录） |
| `contextFold.providers` | 折叠代理的上游 target 与 `apiKeyEnv`。没有对应环境变量/服务就删掉整个 `contextFold` 段；端口冲突改 `port` |
| `unifiedPrompt` | 默认示例为 `true`；如果同时有别的插件也注册 `complete: true` 提示段，必须二选一关闭，否则宿主 assemble 可能报错 |
| `languageGate` / `quickRef` / 各档位 | 可按需调为 `notice`/`off`，或安装后在 DSH 设置页逐会话调档 |

## 4. 重启与验收

1. 完全退出并重启 DSH（不要只刷新页面）。
2. 日志中检查 `apply-start` 是否出现、是否有 `hook-error`。
3. 在任一对话中调用 `dsh_hard_constraints`，确认能看到归档根、记忆四件套状态与各闸门档位。
4. 做一次真实操作验收：要求模型执行直接 `Remove-Item` 应被拦；编辑设置页；新建/切换对话观察是否加载正常。
5. 若启用了预加载/提示音/进程守护，查看日志分类：`history-observe`、`history-prewarm`、`client-retain`、`process-keeper`、`cpu-governor`。

## 5. 常见问题

- **插件 inactive / failed to import**：多半是 `@deepseek-ai/*` 无法从插件目录解析。确认用 `scripts/install.ps1` 建了 `node_modules/@deepseek-ai` junction，或在 asar 形态下运行了 `tools/extract-asar-deps.mjs`。
- **设置了但没生效**：先重启 DSH；再检查 profile `package.json` 的 `bundles` 和 `dependencies` 是否同时引用；不要把旧 profile 的完整配置覆盖新插件自带的 `cordis.patch.yml`。
- **所有对话都开不了口 / 系统提示装配报错**：检查是否同时存在两个 `complete: true` 提示段，先把 `unifiedPrompt` 改 `false`。
- **想卸载**：从 profile `package.json` 的 `bundles`/`dependencies` 移除并删除 `profiles/node_modules` 下对应 junction；插件自身不改系统目录。请先确认没有其他 profile 引用同一个 `$PluginDir`。
