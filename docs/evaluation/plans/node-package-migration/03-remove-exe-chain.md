# 03 移除 EXE、系统服务和旧更新链

## 任务目的

在 Node 包入口和 MCP 已经可用后，删除全部 EXE、Windows 服务、签名更新和命名管道实现，不留下半兼容部署链。

## 前置任务

完成 [02 用户进程服务和 MCP 接入](02-user-process-and-mcp.md)，并通过 Node 服务和 MCP 验收。

## 必须删除的脚本和工作流

删除 `scripts/windows/build.ps1`、`Pack.cs`、`Release.cs`、`Activation.cs`、`Setup.cs`、`Synaptex.cs`、`UpdateHost.cs`、`sign.mjs`、`upgrade.ps1`，以及 `.github/workflows/windows-release.yml`。

## 必须删除的源码链路

- 删除 `src/service/updates.ts` 及 `UpdateManager` 的所有装配、关闭、排空和控制台依赖。
- 删除 `src/server/windows-pipe.ts` 和 `attachWindowsPipe` 引用。
- 删除 `src/server/mcp-stdio.ts` 中的服务托管分支和 `sc.exe` 调用。
- 删除 `src/mcp-http/handler.ts` 中基于 `SYNAPTEX_WINDOWS_EXE` 的独立版 410 分支。
- 删除 `src/package-version.ts` 中由 EXE 宿主注入版本的环境变量覆盖。
- 删除 `SYNAPTEX_WINDOWS_EXE`、`SYNAPTEX_RELEASE`、`SYNAPTEX_MODULUS`、`SYNAPTEX_FEED` 的所有代码、测试、示例和文档引用。
- 删除更新页面、更新页签、`/api/updates`、更新排空逻辑和对应类型定义。涉及 `web/updates.js`、`web/settings.html`、`web/shell.js`、`web/console.js`、`src/server/console-types.ts`、`src/server/http.ts` 和 `src/server/routes-console.ts`。

## 必须删除或改写的测试

删除 `tests/windows-installed.mjs`、`tests/windows-update-live.mjs`、`tests/windows-upgrade-entry.test.ts`、`tests/windows-pipe.test.ts` 和 `tests/updates.test.ts`。涉及页面或包面的测试改为验证 Node 包没有旧入口。

## 完成条件

- `rg` 检查不再出现 `Synaptex.exe`、`Synaptex-Setup.exe`、`SynaptexService.exe`、`scripts/windows`、`SYNAPTEX_WINDOWS_EXE`、`SYNAPTEX_RELEASE` 和 `sc.exe` 的 Synaptex 部署引用。
- `npm run build` 通过，且新 Node 包入口和 MCP 测试仍然通过。
- 保留的 Windows 代码只能是通用功能，例如 DPAPI、路径处理和系统 PowerShell 探测，不得包含安装器或服务注册逻辑。
