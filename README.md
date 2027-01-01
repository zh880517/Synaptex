# Synaptex

Synaptex 在本机按章节检索 Markdown 和 OpenViking 知识库。浏览器可查看原文，Codex、Claude Code 等客户端可通过项目 MCP 提问。

## Windows 用户目录安装

请先准备符合 `package.json#engines` 的 Node。安装使用 npm 的标准全局前缀，只写当前用户的 npm 目录，不需要管理员权限。

```powershell
npm install --global --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs @synaptex/cli
synaptex --help
synaptex serve
```

命令使用当前 npm 配置的包源，内部 registry 需要先配置到 npm。`--allow-scripts` 只放行当前包依赖声明的四个安装脚本，避免 npm 11 跳过原生依赖准备。Windows 的标准全局 bin 目录通常是 `%APPDATA%\npm`，由 npm 安装时自动生成并管理。没有 registry 包时，使用仓库维护者提供的 `.tgz`，运行 `scripts/update-user-install.ps1 -PackagePath <tgz>`，不要把源码目录直接当成已安装包。

服务默认只监听 `127.0.0.1:4318`，没有登录验证，请勿公开端口。要让服务在当前用户登录时启动，可运行 `synaptex autostart enable`，查看任务状态使用 `synaptex autostart status`，停用使用 `synaptex autostart disable`。

回答模型的 API Key 在设置页提交后由当前用户的 DPAPI 安全保存，CLI 和项目 MCP 会复用这份密钥，不需要手动设置 `LITLLM_API_KEY` 环境变量。

## 首次接入项目

1. 打开 `http://127.0.0.1:4318/settings`，在概览中登记可信的工作区根目录。
2. 在工作区配置本地文档目录或外部知识源，然后重建索引。
3. 在项目目录启用 MCP 接入。JSON 配置使用以下形状。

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

Codex TOML 使用 `[mcp_servers.synaptex]`，字段同样只有 `command = "synaptex"` 和 `args = ["mcp"]`。从项目根目录或子目录启动客户端，配置中的 mcp 子命令会按当前目录绑定最近的已登记工作区。

只查文档无需配置回答模型。回答模型、向量模型和检索策略分别在设置中配置，工作区文件规则见[工作区文档](docs/knowledge/workspace-documents.md)。

## 文档导航

| 要解决的问题 | 仓库指南 |
| --- | --- |
| 安装、数据目录、升级和自启动 | [用户目录部署](docs/knowledge/deployment.md) |
| 运行架构和进程边界 | [运行架构](docs/knowledge/architecture.md) |
| 工作区登记和 MCP 接入 | [项目接入](docs/knowledge/project-access.md) |
| 配置、状态、日志和故障排查 | [运行操作](docs/knowledge/operations.md) |
| 构建、测试、打包和发布 | [维护指南](docs/knowledge/maintenance.md) |
| 配置与知识源 | [配置与知识源](docs/knowledge/configuration.md) |
| HTTP 与 MCP 接口 | [HTTP 与 MCP 接口](docs/knowledge/http-api.md) |
| 工作区文档、索引和检索 | [工作区文档](docs/knowledge/workspace-documents.md) |
| 本地索引和搜索排序 | [检索说明](docs/knowledge/retrieval.md) |
| 全局知识源和项目映射 | [知识源](docs/knowledge/knowledge-sources.md) |
| 服务台浏览和项目自动化 | [服务台与自动化](docs/knowledge/console-project-automation.md) |
| 回答模型与引用 | [生成回答](docs/knowledge/answers.md) |

本仓库只同步 `docs/knowledge/`。未完成计划和当前验收放在[评测目录](docs/evaluation/README.md)，历史记录放在 `archive/verification/`。

## 数据目录

服务数据目录解析顺序固定为 `SYNAPTEX_HOME`、Windows `%APPDATA%\Synaptex`、其他系统 `~/.synaptex`。包文件和命令入口位于用户 npm 前缀，索引、工作区登记、日志和运行时 profile 位于服务数据目录。

## 升级和恢复

升级通过 npm 安装新版本，升级前先停止当前 `synaptex serve` 进程并保留工作区文档。配置、索引和工作区登记由新包按当前格式读取，无法校验的索引会在服务中重建。API Key 不从旧服务账户密文迁移，迁移后在设置中重新录入。

服务异常时先运行 `synaptex autostart status`、访问 `/health`，再查看设置中的运行日志。需要恢复时可从备份的业务数据重建用户目录，不能复制旧运行时或发布缓存。

## 源码开发

在仓库根目录运行 `npm ci`、`npm run build` 和 `npm run serve`。服务入口是 `dist/src/server/main.js`，npm 用户入口是根目录隐藏窗口 shim `npm-shim.js`，实际 CLI 实现在 `dist/src/cli.js`。构建、测试和发布检查见[维护指南](docs/knowledge/maintenance.md)。

## 测试与探针安全

临时文件仅限仓库 `.tmp/`。测试使用 `makeTempDir` 和 `cleanupTempDir`，探针统一运行 `scripts/cli-probe.mjs`。详见 [AGENTS.md](AGENTS.md) 和[安全规程](docs/knowledge/testing-safety.md)。

## 内部维护命令

**内部维护，非用户入口**。这些命令用于开发和排障，用户服务应使用包命令。

```powershell
node dist/src/cli.js index
node dist/src/cli.js search 示例问题
node dist/src/cli.js answer 示例问题
node dist/src/cli.js mcp
node dist/src/cli.js dsh-check
```
