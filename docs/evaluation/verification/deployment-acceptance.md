# 用户目录部署验收

## 用户前缀安装和服务健康检查已通过

现有 Node `v26.13.1` 满足项目引擎范围，迁移过程没有安装或获取其他 Node 版本。`@synaptex/cli` 使用本地 tarball 安装到当前用户前缀 `%LOCALAPPDATA%\Synaptex\npm`，`synaptex --help`、`synaptex serve` 和 `synaptex mcp` 均可运行。

旧 `%ProgramData%\Synaptex` 的 `config.json`、可读 `index.db`、`workspace-config.json` 和 `workspace-grants` 已复制到临时用户目录。配置重新解析通过，SQLite `integrity_check` 返回 `ok`，索引包含 182 个文档和 2878 个章节，工作区登记包含两个项目。校验后临时目录原子切换为 `%APPDATA%\Synaptex`，旧目标内容已移除。

用户 Node 服务返回 `/health` 200，管理页面 `/settings` 返回 200，概览显示数据目录为 `%APPDATA%\Synaptex`。MCP stdio 从项目目录启动后列出 `synaptex_answer` 和 `synaptex_project_configure`，工作区状态为当前项目配置。

## 旧链清理和当前用户自启动已通过

旧 `Synaptex` Windows 服务已停止并删除，`%ProgramFiles%\Synaptex` 和 `%ProgramData%\Synaptex` 已删除。迁移过程中没有复制旧 `bin`、`releases`、`host.exe`、备份、日志、锁文件、DPAPI 密文或更新状态。

`Synaptex` 登录任务已启用，运行级别为 `Limited`，触发器为当前用户登录，动作指向用户前缀中的 `synaptex.cmd serve`。任务启用命令对已存在的完全匹配任务按幂等成功处理，命令路径、`serve` 参数、登录触发器和当前用户校验不匹配时仍失败。
