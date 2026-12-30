# Synaptex 运行架构

## 用户 Node 进程提供统一入口

用户安装的 `@synaptex/cli` 通过 `synaptex serve` 启动 Node 服务，HTTP、Web 控制台和 MCP 共用同一组检索与回答组件。服务默认只监听本机回环地址，进程身份是当前用户，不注册系统级后台服务。

服务入口解析 `SYNAPTEX_HOME`，未设置时在 Windows 使用 `%APPDATA%\Synaptex`，其他系统使用 `~/.synaptex`。配置、索引、工作区登记、日志和运行时 profile 都位于该目录，包文件和命令入口位于用户 npm 前缀。

## 项目 MCP 按命令名启动

项目配置统一生成 `command = "synaptex"` 与 `args = ["mcp"]`。`synaptex mcp` 根据启动目录和数据目录中的工作区登记绑定项目，连接失败时返回明确错误，不读取绝对 Node 路径、包内脚本路径、HTTP 地址或额外的启动字段。

MCP 与 HTTP 使用相同的工作区回答契约。工具面提供 `synaptex_answer` 和 `synaptex_project_configure`，请求只允许访问当前绑定工作区和已授权来源。项目移出登记后，后续请求会重新检查路径和授权。

## 工作区和全局检索边界

工作区请求按项目绑定的文档来源隔离，全局检索使用服务级知识源。工作区配置保存在服务数据目录的 `workspace-config.json`，旧登记文件只作为一次性转换输入，目标目录不保留旧文件名。

`WorkspaceKnowledge` 复用规范化工作区路径的监听器和 SQLite 连接。`.synaptex/config.json` 控制收录范围，文档变化通过同步更新索引。配置范围变化会关闭旧连接并重新选择索引，旧请求不会借用新连接。

## 回答和组件生命周期

设置保存后发布新的组件快照，回答服务根据密钥、索引和工作区能力选择可用路径。项目 MCP 没有回答模型时仍返回工作区检索结果，HTTP 问答缺少必要能力时返回 503。旧组件在请求排空后释放，工作区检测器与映射存储由服务进程持有。

## Web 资源和发布清单

`scripts/release.mjs` 按文件名检查 Web 静态资源和包面入口。包发布只包含编译后的 `dist`、配置 profile、Web 资源和说明文件，升级通过 npm 版本安装完成。
