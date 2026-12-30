# 04 卸载旧版、迁移业务数据和清理残留

## 任务目的

按“先卸载服务和安装文件，再迁移业务数据，最后清理旧目录”的顺序完成切换。此任务在代码和文档完成后执行，当前会话不执行。

## 前置任务

完成 [02 用户进程服务和 MCP 接入](02-user-process-and-mcp.md) 与 [03 移除 EXE、系统服务和旧更新链](03-remove-exe-chain.md)。

## 执行步骤

1. 关闭两个后台项目的客户端和旧 Synaptex 进程。
2. 停止并删除旧 `Synaptex` Windows 服务，删除 `Program Files\Synaptex` 中的 EXE 和安装文件。
3. 以 `%ProgramData%\Synaptex` 为只读迁移来源，以 `%APPDATA%\Synaptex` 为新数据目标，以 `%LOCALAPPDATA%\Synaptex\npm` 为新包目标。
4. 只转换任务总方案中列出的用户业务数据，写入临时用户目录并验证配置、索引和工作区登记。
5. 重新生成新服务的 profile、锁文件和日志。旧服务身份、`bin`、`releases`、签名清单、更新状态、旧日志和 DPAPI 密文不迁移。
6. 重写两个项目的 MCP 配置为 `synaptex mcp`，确认不再含 EXE、绝对路径、URL、`cwd` 或服务启动字段。
7. 启动 `synaptex serve`，检查 `/health`、管理页面、索引、工作区绑定和 MCP。
8. 健康检查通过后启用当前用户的 `Synaptex` 登录任务，使用户下次登录自动运行 `synaptex serve`。
9. 只有全部检查通过后，删除 `%ProgramData%\Synaptex` 整目录和任何旧安装残留。

## 数据规则

迁移的是用户业务状态，不是旧版实现。`config.json`、可读的 `index.db`、工作区登记和授权需要按新包格式重写。旧 `projects.json`、`workspaces.json` 只能作为转换输入，目标目录不得保留旧文件名。服务账户 DPAPI 密钥不复制，迁移后重新录入 API Key。无法转换或校验失败的内容直接丢弃并要求重建。

## 完成条件

- `Get-Service Synaptex` 查不到旧服务。
- `Program Files\Synaptex`、`ProgramData\Synaptex\bin` 和 `ProgramData\Synaptex\releases` 不再存在。
- 新包、数据和日志都位于用户目录。
- 两个项目均能使用 `synaptex mcp` 完成工作区绑定和问答。
- 当前用户登录任务已启用，任务运行身份和命令路径指向新用户 Node 包。
- 没有创建旧版备份、回退目录或旧安装副本。
