# 01 Node 包入口和用户目录基础

## 任务目的

先建立可独立安装和启动的 Node 包基础，使后续删除 EXE 链时始终有可运行的新入口。

## 前置任务

完成 [00 基线、范围和数据契约](00-baseline-and-contract.md)。

## 修改范围

- `package.json` 增加 `bin.synaptex`，指向编译后的 CLI，并更新包面白名单。
- `src/cli.ts` 提供公开的 `serve`、`mcp`、`index`、`search`、`answer` 和维护检查命令，移除“仅内部维护入口”的产品文案。
- `src/config.ts` 明确用户目录优先级，禁止把 `Program Files` 或 `ProgramData` 作为默认值。
- `README.md` 只在本步骤补充 Node 包的基础安装示例，完整文档在任务 05 统一收口。
- `tests/package-surface.test.ts` 和 CLI 测试改为验证 `bin.synaptex` 与用户命令。

## 安装契约

Windows 使用用户 npm 前缀安装。包安装和运行都不需要管理员权限。

```powershell
$prefix = Join-Path $env:LOCALAPPDATA 'Synaptex\npm'
npm install --global --prefix $prefix @synaptex/cli
$env:Path = "$prefix;$env:Path"
synaptex --help
```

## 用户登录后自启动

自启动使用 Windows 任务计划程序的当前用户登录触发器，不使用 Windows 系统服务。包需要提供 `synaptex autostart enable`、`synaptex autostart disable` 和 `synaptex autostart status`，由命令创建或删除当前用户的 `Synaptex` 任务。任务动作使用用户 npm 前缀中的 `synaptex` 命令路径，运行参数为 `serve`，运行身份是当前用户，权限级别保持最低，不请求管理员权限。

任务设置需要在用户登录后启动，允许服务异常退出后按有限次数重启，并支持 `autostart status` 报告任务状态、命令路径和最近运行结果。禁用自启动只删除该用户的 `Synaptex` 任务，不删除包文件和服务数据。

## 完成条件

- `npm pack --dry-run` 能看到 `synaptex` 入口和所需运行文件。
- 用户前缀安装后 `synaptex --help` 能运行。
- `synaptex serve` 的数据目录只来自 `SYNAPTEX_HOME` 或用户目录默认值。
- `synaptex autostart enable` 创建的是当前用户登录任务，不创建系统服务。
- 本步骤不删除旧 EXE 文件，避免在新入口尚未稳定前切断旧链路。
