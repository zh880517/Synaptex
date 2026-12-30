# Node 运行环境与用户目录部署

## 支持的 Node 版本

`@synaptex/cli` 只支持 `package.json#engines` 声明的 Node 版本。部署前使用现有 `node --version` 检查范围，包安装不会替用户获取或切换 Node。

## Windows 用户前缀安装

用户 npm 前缀示例为 `%LOCALAPPDATA%\Synaptex\npm`。使用本地或发布的 `@synaptex/cli` 包安装后，把前缀加入当前会话的 PATH，再运行 `synaptex --help` 和 `synaptex serve`。安装、服务进程和业务数据都属于当前用户。

## 数据目录解析

服务数据目录按 `SYNAPTEX_HOME`、Windows `%APPDATA%\Synaptex`、其他系统 `~/.synaptex` 的顺序解析。目录内的 `config.json`、`index.db`、`workspace-config.json`、授权、日志、锁文件和运行时 profile 由当前包管理。

## 登录后自启动

`synaptex autostart enable` 注册当前用户的隐藏登录任务。任务通过当前用户数据目录中的 VBS 启动器，以零窗口方式直接调用现有 `node.exe` 和用户前缀中的 CLI JS，绕过 `.cmd` 包装器。启动器按用户和机器在启用时生成，权限级别为 `Limited`，并设置有限次数的异常重启。`status` 可核对任务状态、命令路径和最近结果，`disable` 只删除任务。

## npm 升级和服务停止

升级前停止当前服务进程，再用 npm 在相同用户前缀安装新版本。升级不会复制包外运行时，也不会自动下载 Node。服务异常时先访问 `/health`，再查看设置日志和用户数据目录。

## 旧数据迁移边界

迁移只转换经过新包校验的 `config.json`、可读 `index.db`、工作区登记和授权。旧备份、日志、锁文件、运行时 profile、发布缓存和密钥密文不迁移，无法校验的索引由新服务重建。
