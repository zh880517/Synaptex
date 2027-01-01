# 用户目录部署与更新

## 用户目录安装需要现有 Node

`@synaptex/cli` 只支持 `package.json#engines` 声明的 `>=24.9.0 <25` 或 `>=26.0.0 <27`。安装前用 `node --version` 检查现有运行时，npm 包和更新脚本都不会下载、安装或切换 Node。

Windows 默认使用 npm 配置的标准全局前缀，通常是 `%APPDATA%\npm`。有可用 registry 包时运行 `npm install --global --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs @synaptex/cli`，npm 会生成并管理 `synaptex` shim，同时执行原生依赖的必要安装脚本。只有拿到本地 tgz 时才使用 `scripts/update-user-install.ps1 -PackagePath <tgz>`，脚本同样默认使用 npm 的全局前缀并携带相同 allowlist。

## 服务入口和数据目录保持分离

安装包的用户命令是 `synaptex`，根 shim 会调用包内 `dist/src/cli.js`，服务进程入口是 `dist/src/server/main.js`。服务数据目录按 `SYNAPTEX_HOME`、Windows `%APPDATA%\Synaptex`、其他系统 `~/.synaptex` 的顺序解析，包文件留在 npm 前缀中，工作区文档继续留在项目目录。

服务默认监听 `127.0.0.1:4318`，没有登录认证。修改 `config.json#server.port` 后重启服务，健康地址和浏览器地址都要使用新端口，不要把端口公开到非回环地址。

## Windows 登录后自启动只属于当前用户

`synaptex autostart enable` 创建当前用户的隐藏登录任务，并在数据目录写入 VBS 启动器。启动器直接调用现有 `node.exe` 和当前 npm 前缀中的 CLI JS，任务使用 `Limited` 权限并配置有限次数的异常重启。`status` 只读查看任务，`disable` 只删除任务，不删除包和业务数据。

标准安装无需设置额外变量。只有使用自定义 npm 前缀时，才设置 `SYNAPTEX_NPM_PREFIX` 再执行 `autostart enable`，否则任务使用 npm 的标准全局前缀 `%APPDATA%\npm`。`enable` 会把当时的 `SYNAPTEX_HOME` 写入启动器，目录迁移后要重新执行 `autostart enable`，否则任务仍指向旧目录。

## 更新脚本先验证包再替换服务

维护者从仓库根目录运行 `scripts/update-user-install.ps1`。脚本校验现有 Node，默认构建并把 tgz 写入仓库 `.tmp\deploy`，检查包名、`bin.synaptex`、CLI、服务入口和 Web 入口，再匹配所有 Synaptex npm 安装的服务进程，因此从旧自定义前缀迁移到标准前缀时不会留下旧监听。停止服务时先请求 `POST /api/shutdown`，十秒内未退出才强制结束匹配进程，随后按 npm 标准全局前缀安装包、重新生成登录任务并检查 `/health`。

`-PackagePath` 可跳过构建并使用已有 tgz，`-Prefix` 仅用于显式指定自定义 npm 前缀，脚本会把该前缀同步到自启动任务。未传 `-HealthUrl` 时从当前数据目录的 `config.json` 读取 host 和 port，端口配置无法读取时回退到 `127.0.0.1:4318`。`-WhatIf` 只打印计划，不停止进程、不安装包、不启动任务。

更新失败不会自动恢复旧 tgz 或旧任务。先查看 `/health` 和设置日志，必要时重新安装上一个已验证的 tgz，再运行 `synaptex autostart enable` 和 `synaptex autostart status`。

## 旧配置迁移保持最小边界

当前包只迁移通过校验的业务配置、可读索引、工作区登记和授权关联。旧运行时、日志、锁文件、发布缓存、服务账户密文和旧 EXE 本体不作为安装输入。项目配置中仍可识别 `Synaptex.exe mcp` 这一旧 stdio 条目，服务台只在确认命令完全匹配时提供迁移到 `synaptex mcp` 的操作，其他同名冲突必须人工处理。
