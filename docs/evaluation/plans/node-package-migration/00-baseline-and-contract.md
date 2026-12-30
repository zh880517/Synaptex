# 00 基线、范围和数据契约

## 任务目的

冻结 Node 包迁移的目标、路径、命令和数据边界，为后续修改提供唯一依据。此步骤不删除文件，不停止服务，不安装新包。

## 前置条件

无。开始前确认当前仓库干净，旧 Windows EXE 方案仍可被完整盘点。

## 必须冻结的产品决定

- 发布形态为 npm Node 包，不再发布 `Synaptex.exe`、`Synaptex-Setup.exe` 或 Windows 服务安装器。
- 安装前缀使用用户目录，例如 `%LOCALAPPDATA%\Synaptex\npm`。
- 服务数据默认使用 `%APPDATA%\Synaptex`，`SYNAPTEX_HOME` 仍可覆盖。
- 用户命令只有包名形式，例如 `synaptex serve` 和 `synaptex mcp`。
- MCP 配置不写 EXE、Node 绝对路径、包内脚本路径、HTTP URL、`cwd` 或命名管道字段。
- 旧版实现文件和部署元数据全部丢弃。可以迁移用户业务状态，但必须转换为新目录和新配置格式。

## 盘点输出

以下是 2026-12-30 在仓库基线上的盘点结果，作为后续任务输入。仓库当前分支为 `main`，基线没有已跟踪的迁移实现改动，迁移计划文件本身是新加入的未跟踪内容。

### 旧发布和运行链文件

| 类别 | 基线文件 |
| --- | --- |
| Windows 构建与安装 | `scripts/windows/build.ps1`、`scripts/windows/Setup.cs`、`scripts/windows/Synaptex.cs` |
| 发布、更新和签名 | `scripts/windows/Pack.cs`、`scripts/windows/Release.cs`、`scripts/windows/Activation.cs`、`scripts/windows/UpdateHost.cs`、`scripts/windows/sign.mjs`、`scripts/windows/upgrade.ps1` |
| 发布工作流 | `.github/workflows/windows-release.yml` |
| 服务和命名管道 | `src/service/service.ts`、`src/service/updates.ts`、`src/server/windows-pipe.ts`、`src/server/mcp-stdio.ts` |
| 版本和 HTTP 分叉 | `src/package-version.ts`、`src/mcp-http/handler.ts` |
| 控制台更新 | `src/server/console-types.ts`、`src/server/http.ts`、`src/server/routes-console.ts`、`web/updates.js`、`web/settings.html`、`web/shell.js`、`web/console.js` |
| 旧行为测试 | `tests/windows-installed.mjs`、`tests/windows-update-live.mjs`、`tests/windows-upgrade-entry.test.ts`、`tests/windows-pipe.test.ts`、`tests/updates.test.ts` |

### 旧环境变量和路径引用

源码和测试基线仍引用 `SYNAPTEX_WINDOWS_EXE`、`SYNAPTEX_RELEASE`、`SYNAPTEX_RELEASE_VERSION`、`SYNAPTEX_MODULUS`、`SYNAPTEX_FEED`。旧安装和服务链使用 `%ProgramFiles%\Synaptex`、`%ProgramData%\Synaptex`、`Synaptex.exe`、`SynaptexService.exe`、`sc.exe` 和命名管道。`SYNAPTEX_HOME` 是需要保留的用户数据目录覆盖项，`SYNAPTEX_RELEASE_ACTIVE` 只属于仓库发布脚本的递归保护，不是运行时部署契约。

### 路径、命令和迁移数据边界

| 对象 | 基线或目标 |
| --- | --- |
| 旧数据来源 | `%ProgramData%\Synaptex`，迁移时只读 |
| 新数据目录 | `%APPDATA%\Synaptex`，由 `SYNAPTEX_HOME` 覆盖 |
| 新包前缀 | `%LOCALAPPDATA%\Synaptex\npm` |
| 用户入口 | `synaptex serve`、`synaptex mcp`、`synaptex index`、`synaptex search`、`synaptex answer` |
| 运行时配置 | `config.json`、可读的 `index.db`、`workspace-config.json`、授权内容 |
| 一次性转换输入 | `projects.json`、`workspaces.json`，转换后不得保留旧文件名 |
| 丢弃项 | `config.json.bak-*`、`secrets/*.bin`、`dsh-profile`、`synaptex.lock`、`service.log`、`bin`、`releases`、`host.exe`、签名清单和更新状态 |

`index.db` 必须先通过 SQLite 可读性检查，失败时由新服务重建。`secrets/*.bin` 不迁移，因为它们由旧服务账户的 Windows DPAPI 加密，迁移后要求在设置页重新录入 API Key。

### MCP 配置盘点

仓库内实际发现的项目级配置是 `.agents/mcp.json`，当前条目为 JSON `mcpServers.synaptex`，命令指向 `C:\Program Files\Synaptex\Synaptex.exe`，参数为 `mcp`。当前仓库没有第二个项目目录或可迁移的 TOML MCP 文件，`src/integration/project-files.ts` 和 `web/integration.js` 同时支持 JSON `mcpServers` 与 Codex TOML `[mcp_servers]`，因此任务 02 必须为这两种格式生成同一条 `synaptex mcp` 配置，并在实际发现第二个项目配置时一并重写。

### 后续阶段不可回退的约束

任务 01 之后不得把 `Program Files` 或 `ProgramData` 作为新安装目标。任务 02 之后不得重新识别旧 EXE、绝对 Node 路径、HTTP URL、`cwd` 或命名管道。任务 03 删除旧链后，任务 04 只能从只读旧数据源转换 allowlist，不能复制旧目录作为回退。

## 完成条件

路径、命令、数据 allowlist 和清理清单已经写入总方案。任何后续任务不得重新引入 EXE、系统服务、`Program Files` 或 `ProgramData` 作为新安装目标。
