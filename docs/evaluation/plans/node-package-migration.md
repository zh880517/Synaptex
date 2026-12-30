# Node 包迁移任务方案

## 任务边界和目标

本任务只规划迁移，不在当前会话执行卸载、删除、安装或源码开发。目标是把 Synaptex 的发布形态改为用户目录中的 Node 包，彻底移除 Windows EXE 宿主、系统服务、`Program Files` 安装目录和 `ProgramData` 运行时目录。

迁移完成后，用户安装支持的 Node 版本和 `@synaptex/cli`，通过 `synaptex serve` 启动本机服务，通过 `synaptex mcp` 提供 MCP stdio 入口。服务数据默认放在 `%APPDATA%\Synaptex`，包文件和命令入口放在用户 npm 前缀下。需要自启动时注册当前用户的任务计划程序登录任务，登录后以当前用户身份运行 `synaptex serve`，整个流程不注册 Windows 系统服务，也不请求管理员权限。

## 按依赖关系执行的任务文档

以下任务文档必须按编号执行。每一步完成并通过自己的验收后，才能进入下一步。任务 01 依赖任务 00，任务 02 依赖任务 01，任务 03 依赖任务 02，任务 04 依赖任务 02 和任务 03，任务 05 依赖任务 04。

1. [00 基线、范围和数据契约](node-package-migration/00-baseline-and-contract.md)
2. [01 Node 包入口和用户目录基础](node-package-migration/01-node-package-foundation.md)
3. [02 用户进程服务和 MCP 接入](node-package-migration/02-user-process-and-mcp.md)
4. [03 移除 EXE、系统服务和旧更新链](node-package-migration/03-remove-exe-chain.md)
5. [04 卸载旧版、迁移业务数据和清理残留](node-package-migration/04-data-migration-and-cleanup.md)
6. [05 文档、测试、打包和发布验收](node-package-migration/05-docs-tests-and-release.md)

任务文档只描述后续执行内容，本会话不执行其中的卸载、删除、安装或源码修改动作。

## 迁移顺序

迁移必须按以下顺序执行，避免旧服务继续占用文件或把旧运行时带入新目录。

1. 关闭正在使用 Synaptex 的客户端，确认当前服务和端口状态。
2. 卸载旧 Windows 服务 `Synaptex`，删除服务注册、`Program Files\Synaptex` 下的 EXE 和安装文件。卸载阶段只移除服务和安装载体，暂时保留旧数据目录作为迁移来源。
3. 在用户账户下创建新的包目录 `%LOCALAPPDATA%\Synaptex\npm`，使用 npm 的用户前缀安装 `@synaptex/cli`，并把该目录加入当前用户的 PATH。
4. 将旧数据目录中允许迁移的用户数据写入 `%APPDATA%\Synaptex`。迁移过程使用临时目标目录，完成文件校验、配置解析和索引可读性检查后再原子切换到目标目录。
5. 重新生成运行时 profile、服务锁和日志。旧服务身份、旧 EXE 环境变量、旧发布清单和旧运行时缓存均不进入新目录。
6. 将两个项目的 MCP 配置重写为 `synaptex` 命令形式，删除旧的 EXE、Node 绝对路径、URL、命名管道和服务启动字段。
7. 启动 `synaptex serve`，验证 `/health`、管理页面、索引、工作区登记和 MCP stdio。验证通过后删除旧的 `%ProgramData%\Synaptex`，不保留旧版本残留。

## 数据迁移边界

这里的“迁移数据”仅指用户业务状态，不代表保留旧版实现。所有保留项都要由新包重新校验、转换并写入新的用户目录结构，旧目录结构、服务身份、运行时和部署元数据全部丢弃。无法转换或无法通过新包校验的项目直接丢弃，并在迁移报告中要求重新配置或重建。

| 数据 | 处理方式 |
| --- | --- |
| `config.json` | 迁移到 `%APPDATA%\Synaptex\config.json`，按新包配置校验规则重新写入 |
| `index.db` | 迁移后先做 SQLite 可读性检查，失败时在新服务中重建，不复制损坏文件 |
| `workspace-config.json` | 迁移工作区登记、映射和授权 |
| `projects.json`、`workspaces.json` | 只作为一次性输入合并到 `workspace-config.json`，目标目录不保留旧文件名 |
| `workspace-grants` | 迁移授权内容并重新检查路径 |
| `config.json.bak-*` | 不迁移旧备份，避免把旧版本配置重新带回新包 |
| `secrets/*.bin` | 不直接迁移。旧服务使用服务账户的 Windows DPAPI，新用户进程无法可靠解密，迁移后在设置页重新录入 API Key |
| `dsh-profile`、`synaptex.lock`、`service.log` | 不迁移，由新 Node 进程重新生成 |
| `bin`、`releases`、`host.exe`、签名清单和更新状态 | 全部丢弃，不属于用户数据 |

迁移完成后，旧 `%ProgramData%\Synaptex` 整目录必须删除。任何失败都停在校验阶段，不得以复制旧目录或保留旧服务作为回退方案。

## 用户目录安装和运行

Windows 安装使用用户 npm 前缀，不使用 `Program Files` 或 `ProgramData`。示例流程如下，实际发布命令以包名和版本为准。

```powershell
$prefix = Join-Path $env:LOCALAPPDATA 'Synaptex\npm'
npm install --global --prefix $prefix @synaptex/cli
$env:Path = "$prefix;$env:Path"
synaptex serve
```

`package.json` 需要提供用户命令入口 `synaptex`，指向编译后的 CLI。CLI 保留 `serve`、`mcp`、`index`、`search`、`answer` 和维护检查命令，服务入口直接运行 Node，不再通过 EXE、Windows 服务、`sc.exe`、命名管道或宿主环境变量启动。

服务数据目录解析顺序固定为 `SYNAPTEX_HOME`、Windows 用户目录 `%APPDATA%\Synaptex`、其他系统的 `~/.synaptex`。迁移文档和部署脚本不得出现 `%ProgramFiles%\Synaptex` 或 `%ProgramData%\Synaptex` 作为新安装目标。

## 两个项目的 MCP 配置

迁移完成后，两个项目的 MCP 配置都使用命令名调用，不写 Node 路径、包内脚本路径或 EXE 路径。JSON 配置使用以下形状。

```json
{
  "mcpServers": {
    "synaptex": {
      "command": "synaptex",
      "args": ["mcp"]
    }
  }
}
```

使用 TOML 的项目使用以下形状。

```toml
[mcp_servers.synaptex]
command = "synaptex"
args = ["mcp"]
```

两个项目的服务名统一为 `synaptex`。客户端只需要按项目目录启动 MCP 配置，工作区绑定由 `synaptex mcp` 根据当前目录和新数据目录中的登记完成。旧 `Synaptex.exe mcp`、`node ... mcp-stdio.js`、本机 HTTP URL、`cwd`、命名管道和自动启动系统服务字段全部删除，不做旧条目兼容识别。

## 旧版遗留内容逐项清理清单

实现阶段必须逐项完成以下清理。每一项都要有对应的文件删除、代码改写或测试替换，不能用一句“删除旧链路”代替。

### Windows 安装和发布脚本

| 路径 | 处理 |
| --- | --- |
| `scripts/windows/build.ps1` | 删除 EXE 编译、资源嵌入、`.tmp/windows` 输出和管理员安装前置检查 |
| `scripts/windows/Pack.cs` | 删除运行时 ZIP、应用 ZIP、CodeGraph 打包和 `.bin` 过滤逻辑 |
| `scripts/windows/Release.cs` | 删除 Windows 发布清单、组件摘要、RSA 验签和 `host.exe` 描述 |
| `scripts/windows/Activation.cs` | 删除固定宿主的版本切换、回退、进程重启和健康检查 |
| `scripts/windows/UpdateHost.cs` | 删除从 `releases` 解包到 `bin` 的更新宿主 |
| `scripts/windows/Setup.cs` | 删除 `Program Files` 安装、Windows 服务注册、卸载注册表、ACL 和管理员提权 |
| `scripts/windows/Synaptex.cs` | 删除 SCM 宿主、命名管道、内置 Node 启动和服务监督 |
| `scripts/windows/sign.mjs` | 删除 Windows EXE 签名和发布资产签名 |
| `scripts/windows/upgrade.ps1` | 删除旧服务停机、EXE 替换、哈希校验、服务重启和 `ProgramData` 健康检查 |
| `.github/workflows/windows-release.yml` | 删除 Windows EXE 构建、签名、资产上传和安装冒烟工作流 |

替代部署流程只保留 npm 包发布、用户前缀安装和 Node 进程健康检查。仓库中不得留下指向上述脚本的文档、package script、工作流或测试。

### 服务运行时代码

| 路径或符号 | 处理 |
| --- | --- |
| `src/service/service.ts` 的 `UpdateManager` 引入和初始化 | 删除签名组件更新、`SYNAPTEX_RELEASE`、`SYNAPTEX_MODULUS`、`SYNAPTEX_FEED` 依赖 |
| `src/service/service.ts` 的 `attachWindowsPipe` | 删除 EXE 条件分支、stdio 管道连接和更新排空钩子 |
| `src/service/updates.ts` | 删除整个 EXE 专用清单下载、RSA 验签、组件缓存、安装、回退和偏好存储实现 |
| `src/server/windows-pipe.ts` | 删除 Windows 命名管道协议和宿主转发实现 |
| `src/server/mcp-stdio.ts` 的 `managedProjects` | 删除 `sc.exe` 启动系统服务和 `Synaptex` 服务状态等待，统一使用用户 Node 进程和用户数据目录 |
| `src/server/mcp-stdio.ts` 的 `managed` URL 分支 | 删除独立服务地址模式，MCP 只使用用户目录中的本机 Node 服务 |
| `src/mcp-http/handler.ts` 的 `SYNAPTEX_WINDOWS_EXE` 410 分支 | 删除“独立版请通过 EXE”的协议分叉，保留新 Node 包的 MCP 路由契约 |
| `src/package-version.ts` 的 EXE/发布版本环境变量 | 删除宿主注入的版本覆盖，版本只来自 npm 包元数据 |
| `SYNAPTEX_WINDOWS_EXE`、`SYNAPTEX_RELEASE`、`SYNAPTEX_MODULUS`、`SYNAPTEX_FEED` | 从源码、测试、示例配置和文档中全部移除 |

用户目录数据解析继续使用 `SYNAPTEX_HOME` 和 `%APPDATA%\Synaptex`。Windows DPAPI、路径大小写处理和 PowerShell 文件夹选择器等通用能力可以保留，但不得再与系统服务或 EXE 安装绑定。

### 更新页面和更新 API

| 路径或符号 | 处理 |
| --- | --- |
| `src/server/console-types.ts` 的 `HttpConsoleDeps.updates` | 删除更新依赖类型 |
| `src/server/http.ts` 的更新排空逻辑 | 删除等待 EXE 切换的请求调度分支，恢复普通 Node 服务关闭流程 |
| `src/server/routes-console.ts` 的 `/api/updates` | 删除签名版检查、下载、安装、回退和 `waiting` 响应 |
| `web/updates.js` | 删除关于 EXE、外部更新器和版本切换的页面逻辑 |
| `web/settings.html` 的更新页签 | 删除“关于与更新”页面和相关按钮 |
| `web/shell.js`、`web/console.js` 的更新绑定 | 删除更新页签注册、刷新和事件绑定 |
| `tests/updates.test.ts` | 删除 EXE 更新管理器测试 |
| `tests/web-console-tabs.test.ts`、`tests/web-console-workspaces-page.test.ts` | 改写页签断言，确认新 Node 包不出现更新入口 |

Node 包升级只通过 npm 版本安装完成，服务页面不再展示旧版签名清单、在线更新、自动安装或版本回退。

### MCP 配置生成和兼容逻辑

| 路径或逻辑 | 处理 |
| --- | --- |
| `src/integration/project-files.ts` 的 `SYNAPTEX_WINDOWS_EXE` 分支 | 删除 EXE 命令生成 |
| `src/integration/project-files.ts` 的 `SynaptexService.exe` 检测 | 删除旧宿主文件探测 |
| `src/integration/project-files.ts` 的 `isStandaloneWindowsEntry` | 删除 `Synaptex.exe mcp` 兼容识别 |
| `src/integration/project-files.ts` 的 `node-stdio` 旧绝对路径识别 | 删除旧 Node 路径和包内脚本路径兼容识别 |
| `mcpConnection` | 统一生成 `{ command: "synaptex", args: ["mcp"] }` |
| `.agents/mcp.json` | 改为 `command: "synaptex"`、`args: ["mcp"]`，移除 `C:\\Program Files\\Synaptex\\Synaptex.exe` |
| 两个项目的 JSON/TOML MCP 配置 | 使用同一 `synaptex` 服务名和命令形状，删除旧 URL、`cwd`、EXE 和 Node 绝对路径 |
| `tests/project-files.test.ts`、`tests/windows-pipe.test.ts` | 删除 EXE 和命名管道断言，新增两个配置格式只生成 `synaptex mcp` 的断言 |
| `tests/workspace-doc-quality.mjs` | 删除 EXE 迁移问题，替换为用户目录 Node 包和命令名 MCP 问题 |

配置迁移只生成新格式，不识别旧 EXE 条目，也不自动保留旧条目的自定义字段。复杂或冲突的旧配置需要在迁移阶段重写为上述最小配置。

### 测试、文档和发布面

| 路径 | 处理 |
| --- | --- |
| `tests/windows-installed.mjs` | 删除 EXE 安装检查 |
| `tests/windows-update-live.mjs` | 删除 EXE 在线更新和回退检查 |
| `tests/windows-upgrade-entry.test.ts` | 删除 PowerShell EXE 升级入口检查 |
| `tests/package-surface.test.ts`、`tests/t7-independent.test.ts` | 改写包面断言，要求存在 `bin.synaptex`，不再要求无用户 CLI |
| `README.md` | 重写安装、启动、MCP、数据目录和升级章节，删除 EXE、服务、管理员权限、`Program Files`、`ProgramData` 内容 |
| `CHANGELOG.md` | 删除或归档 EXE 唯一部署模式、服务升级和签名更新条目，新增 Node 包迁移条目 |
| `docs/knowledge/architecture.md` | 删除 Windows 服务、命名管道、宿主监督和签名更新架构，改写为用户 Node 进程架构 |
| `docs/knowledge/operations.md` | 将数据目录、启动、停止、日志和升级改为用户目录 Node 进程操作 |
| `docs/knowledge/project-access.md` | 将 MCP 接入示例改为 `synaptex mcp`，删除 EXE 和 HTTP 迁移提示 |
| `docs/knowledge/maintenance.md` | 将门禁和发布流程改为 npm 包，不再调用 `scripts/windows/*` |
| `docs/knowledge/reference.md` | 删除独立版、命名管道和旧 HTTP MCP 410 说明，更新当前接口契约 |
| `docs/knowledge/node-runtime.md`、`docs/knowledge/windows-exe.md` | 删除旧文件或重写为 Node 包安装与迁移说明，不能保留旧标题和旧路径 |
| `docs/evaluation/README.md`、`docs/evaluation/verification/deployment-acceptance.md` | 删除 Windows EXE 验收链接和结果，替换为用户 npm 前缀安装、服务健康、MCP 和迁移清理验收 |

## 验收标准

- `npm pack --dry-run` 只包含 Node 包运行所需文件，不包含 EXE、C#、PowerShell 安装器、签名清单或旧更新组件。
- 在用户 npm 前缀中安装后，`synaptex --help`、`synaptex serve` 和 `synaptex mcp` 可用，服务数据只落在用户目录。
- 服务启动不创建或读取 `Program Files`、`ProgramData`、Windows 服务注册和命名管道。
- 两个项目的 MCP 配置都只包含 `command = "synaptex"` 或 JSON 等价字段，并能从项目目录完成工作区绑定。
- 旧服务已停止并删除，旧安装目录和旧 `%ProgramData%\Synaptex` 已清理，目标用户目录中的数据通过校验后可用。
- 项目构建、相关测试、CLI 探针和文档分章检查全部通过。迁移文档完成后，将本计划从 `docs/evaluation/plans/` 提炼为稳定的 `docs/knowledge/` 安装与迁移说明，原计划文件不进入知识库。
