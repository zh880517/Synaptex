# 用户目录部署验收

## 阶段 04 已完成的无提权步骤

现有 Node `v26.13.1` 满足项目引擎范围，未安装或获取其他 Node 版本。工作区构建产物已通过 `npm pack --dry-run` 检查，`@synaptex/cli` 已使用本地 tarball 安装到当前用户前缀 `%LOCALAPPDATA%\Synaptex\npm`，`synaptex --help` 可运行。

旧版来源 `%ProgramData%\Synaptex` 已只读盘点，包含配置、索引数据库、工作区登记和授权目录，同时包含旧运行时、日志、备份和发布缓存。迁移切换尚未执行，避免在旧服务仍运行时改写或删除来源。

## 阶段 04 尚未完成的清理步骤

当前 `Synaptex` Windows 服务仍在运行，服务入口指向旧安装目录。此会话为中等完整性令牌，停止和删除服务均返回 `Access denied`，因此不能安全删除旧服务、`%ProgramFiles%\Synaptex` 或 `%ProgramData%\Synaptex`，也不能启用新用户登录任务或把旧服务的健康响应当作新服务验收。

获得管理员清理权限后，必须先停止并删除旧服务，再将允许迁移的数据写入 `%APPDATA%\Synaptex` 的临时目录并完成配置、SQLite 索引和工作区登记校验。健康检查、管理页面、索引、工作区绑定和 MCP stdio 全部通过后，才可删除旧 `ProgramData` 目录并启用当前用户的 `Synaptex` 登录任务。
