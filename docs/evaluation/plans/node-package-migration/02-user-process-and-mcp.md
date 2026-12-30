# 02 用户进程服务和 MCP 接入

## 任务目的

让服务和 MCP 完全通过用户 Node 进程工作，先替换运行时依赖，再允许删除旧系统服务和宿主代码。

## 前置任务

完成 [01 Node 包入口和用户目录基础](01-node-package-foundation.md)，并确认 `synaptex serve` 可启动。

## 修改范围

- `src/server/main.ts` 保持 Node 服务入口，移除任何宿主或服务账户假设。
- `src/server/mcp-stdio.ts` 删除 `sc.exe`、系统服务启动和托管 URL 分支，统一通过用户数据目录启动或连接本机 Node 服务。
- `src/integration/project-files.ts` 让 `mcpConnection` 只生成 `command: "synaptex"`、`args: ["mcp"]`。
- 删除 `Synaptex.exe`、`SynaptexService.exe`、旧 `node.exe` 绝对路径和包内 `mcp-stdio.js` 绝对路径兼容识别。
- 更新两个后台项目的 MCP 配置。JSON 使用 `mcpServers.synaptex`，TOML 使用 `[mcp_servers.synaptex]`，两者都只保留 `command = "synaptex"` 和 `args = ["mcp"]`。
- 新增项目配置测试，确认从项目目录启动时按当前目录绑定工作区。

## 完成条件

- 两种配置格式都能通过 PATH 找到 `synaptex`。
- MCP stdio 不调用 `sc.exe`，不打开命名管道，不读取 EXE 环境变量。
- 两个项目的配置已经删除旧路径和旧字段，只保留新命令形式。
- 服务关闭和重启只涉及用户 Node 进程和用户数据目录。

## 禁止事项

不得为了兼容旧配置重新加入 EXE 识别、旧 Node 路径识别、HTTP MCP 自动转换或系统服务自动启动。
