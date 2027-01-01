# 构建、测试与 npm 发布维护

## 运行项目门禁

改动代码后在仓库根目录运行 `npm run build`、`npm test` 和 `node scripts/cli-probe.mjs --self-test`。测试和探针的运行期文件只能落在仓库 `.tmp/`，不得写入用户目录或系统目录。

## 检查 npm 包面

使用 `npm run release:check` 检查版本元数据、构建结果和 npm 包清单。发布面包含 `dist`、`profiles`、`web`、根目录 `npm-shim.js`、README、变更记录、许可和声明文件，且必须提供 `bin.synaptex = npm-shim.js`。发布面不能包含测试、旧安装脚本或签名资产。

## 发布和用户更新

发布脚本只做检查和 dry-run，不执行 `npm publish`。发布前应人工确认 registry、凭据和 CHANGELOG。用户前缀安装、Windows 自启动、更新脚本的包校验、健康检查、优雅停机和失败恢复边界统一见[用户目录部署](deployment.md)。

## 升级 DSH 依赖组

DSH 依赖必须作为整组升级。当前锁定 Cordis 4.3.0、Cordis 插件 1.3.0、DSH 0.4.0-rc.2 及其 peer 包、Zod 4.6.6。工具注册表统一使用 DSH 0.4 的 `getAll()`，会话复用也必须走同一接口。升级后至少运行 `npm test`、`synaptex dsh-check`、真实 `/mcp` 的 DSH 客户端探针，以及带同一会话标识的两次 workspace MCP 工具调用，不能只检查 TypeScript 编译。

安全补丁使用根 `package.json` 的 `overrides` 固定 `tar`、`hono`、`@modelcontextprotocol/client` 和 `@modelcontextprotocol/core` 版本。修改 overrides 后要重新生成锁文件并复跑上述 DSH/MCP 兼容测试，不能使用 `npm audit fix --force` 让 npm 自行替换 DSH 主版本。

## 复核生产依赖安全版本

`package.json#overrides` 固定 `hono@4.13.28`、`tar@8.2.4` 和 `@modelcontextprotocol/client`/`core@2.6.0`，用于覆盖 DSH 0.4 依赖树中的已知漏洞。升级依赖后运行 `npm audit --omit=dev`，结果必须为零漏洞，再运行完整兼容测试。

## 文档收口

稳定的当前行为写入 `docs/knowledge/`，未完成计划和复测事项写入 `docs/evaluation/`，已完成的原始验收记录放入 `archive/verification/`。修改知识文档后先构建，再运行 `node .agents/skills/synaptex-docs/scripts/check.mjs <文档路径>`。PowerShell 需要显式枚举文件，例如 `$docs = (Get-ChildItem docs/knowledge -Filter *.md).FullName; node .agents/skills/synaptex-docs/scripts/check.mjs $docs`，随后运行 `node tests/workspace-doc-quality.mjs --evidence`。

## 运行浏览器和集成检查

浏览器脚本使用仓库 `.tmp/` 沙箱，并通过 `SYNAPTEX_HOME` 指向沙箱目录。项目集成检查应从临时工作区启动，不要覆盖用户的 MCP 配置或业务索引。
