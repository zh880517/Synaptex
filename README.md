# Synaptex

Synaptex 在本机按章节检索 Markdown 和 OpenViking 知识库。可以在浏览器中查看原文，也可以让 Codex、Claude Code 等客户端通过项目 MCP 提问。只查文档无需配置回答模型。

## Windows 安装和启动

Windows x64 独立服务版使用 `Synaptex-Setup.exe`。从可信的发布渠道获取签名安装包，双击并批准管理员权限。安装器会注册开机自动启动的 Synaptex 服务，首次启动解包内置运行时，无需另装 Node。已经运行托盘版时，先退出托盘，避免占用同一端口。托盘版的数据和配置不会自动迁移到系统服务。

独立版 MCP 客户端通过 stdio 启动 `Synaptex.exe mcp`，经本机命名管道连接后台。升级后在[服务台](http://127.0.0.1:4318/settings)的「概览 → MCP 接入」将旧 Node 代理切换到 EXE，或将旧 HTTP 配置切换到 stdio。重新打开客户端后生效。

### 当前用户托盘版

使用一套系统 Node.js 26.x 即可，也支持 24.9.0 及以上的 24.x。确认 `node.exe` 和 `npm.cmd` 在 PATH 中，从包含部署脚本的目录运行下列命令，将包名换成实际文件名。

```powershell
$pkg = (Resolve-Path .\synaptex-cli-0.2.0.tgz).Path
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\install.ps1 -Package $pkg
```

从开始菜单启动 Synaptex，单击托盘图标进入[服务台](http://127.0.0.1:4318/settings)。也可双击已安装包内的 `tray-host/synaptex-tray.vbs` 无控制台启动。默认仅监听本机回环地址，服务没有登录验证，请勿公开端口。

## 首次接入项目

1. 从服务台侧栏点「+」，选择可信的工作区根目录。不同分支分别登记各自的检出目录。
2. 在概览的「本地工作区知识库」选择文档文件夹并启用。可用「添加来源」同时收录外部成稿目录。已有配置时确认外部授权即可，工作区会自动同步。
3. 打开「知识库」浏览已授权来源、文档和章节原文。页面只读，不提供编辑或问答提交。
4. 需要 Agent 提问时，在概览中为相应客户端「一键接入」。默认使用 stdio，从项目根目录或子目录重新启动客户端，调用 `synaptex_answer` 时自动匹配最近的已登记工作区。「手动接入」可复制本机通用配置。托盘版另支持固定工作区的 HTTP 地址。

按批发布的工作区需要配置[回答模型](docs/knowledge/answers.md)，可选 OpenCode Go 或本机 Strata 等服务。[向量模型和检索策略](docs/knowledge/retrieval.md)在设置中独立配置，默认使用本机 Ollama 的 `bge-m3`。需要查证项目代码时再启用 CodeGraph。

已有共享资料库可在「概览 → 全局知识源 → 配置来源」配置本地目录或 OpenViking，保存后在「索引管理」重建索引。独立[检索页](http://127.0.0.1:4318/)使用全局库。

## 文档导航

| 要解决的问题 | 仓库指南 |
| --- | --- |
| 首次安装、自动更新、版本回退和卸载 | [运行环境与部署](docs/knowledge/node-runtime.md) |
| 构建测试版、配置发布签名和发布通道 | [Windows 发布指南](docs/development/windows-exe.md) |
| 工作区登记、MCP 地址与 CodeGraph | [项目接入](docs/knowledge/project-access.md) |
| 选择文档、监听、排除规则与预览 | [工作区文档](docs/knowledge/workspace-documents.md) |
| 全局 Markdown、OpenViking 与多源检索 | [知识源与范围](docs/knowledge/knowledge-sources.md) |
| 检索排序、向量模型、编写可检索的章节 | [索引与检索](docs/knowledge/retrieval.md) |
| LLM 密钥、回答模式、引用与回退 | [生成回答](docs/knowledge/answers.md) |
| 服务状态、日志、备份与记忆查询 | [服务台与数据](docs/knowledge/operations.md) |
| 服务台知识库、会话历史与项目自动化 | [服务台浏览与项目自动化](docs/knowledge/console-project-automation.md) |
| 调用 HTTP 搜索和预览 | [接口用法](docs/knowledge/http.md) |

本仓库只同步 `docs/knowledge/`。设计、计划、测试与验收记录归入 [开发资料](docs/development/README.md)，不参与工作区知识检索。安装包随附[部署手册](deploy/README.md)和[托盘手册](tray-host/README.md)。

## 数据目录

Windows 独立服务版使用 `%ProgramData%\Synaptex`。托盘版和源码运行可用 `SYNAPTEX_HOME` 指定服务数据目录，Windows 默认使用 `%APPDATA%\Synaptex`，其他系统使用 `~/.synaptex`。升级前备份整个服务数据目录，另行保留工作区的文档和配置。托盘日志在数据目录下的 `logs\tray.log`。

## 更新与恢复

正式独立服务版在[设置 → 关于与更新](http://127.0.0.1:4318/settings#updates)管理稳定版、预览版和版本回退。默认每 6 小时检查，按组件下载并等待空闲后安装。新后台启动或健康检查失败时尝试恢复旧版。

本机测试版不连接发布源，切换到正式版或更换签名公钥需安装完整签名包。仍使用旧宿主 `SynaptexService.exe` 的机器请按[旧服务迁移说明](docs/development/windows-exe.md#更新现有-windows-服务)操作。

托盘版用 `deploy/status.ps1` 确认安装位置，再用 `deploy/update.ps1 -Package <新版包路径>` 更新。自定义安装位置时一并传入 `-InstallDir`。更新成功后从开始菜单重新启动。备份位置、回滚与卸载选项见[部署手册](deploy/README.md)。

## 源码开发

依次运行 `npm ci`、`npm run build` 和 `npm run serve`。服务入口为 `dist/src/server/main.js`，包内无用户可执行入口。构建、测试和升级回归见[维护指南](docs/development/maintenance.md)。内部使用许可及第三方声明见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。

## 测试与探针安全

临时文件仅限仓库 `.tmp/`。测试通过 `makeTempDir` 和 `cleanupTempDir` 管理目录，探针统一用 `scripts/cli-probe.mjs`。只读审查角色不得执行写入或删除探针。详见 [AGENTS.md](AGENTS.md) 和[安全规程](docs/development/testing-safety.md)。

## 内部维护命令

**内部维护，非用户入口**。仅供开发与排障，命令参数见源码。

```powershell
node dist/src/cli.js index
node dist/src/cli.js search 示例问题
node dist/src/cli.js answer 示例问题
node dist/src/cli.js mcp
node dist/src/cli.js dsh-check
```
