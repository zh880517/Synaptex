# Synaptex 运行架构

## 用户入口与内部维护

Windows 托盘管理 Node 服务，服务进程中的 HTTP、Web 和项目 MCP 共用检索与回答组件。源码开发用 `npm run serve` 启动 `dist/src/server/main.js`。服务只监听本机回环地址，系统没有独立的用户认证层。

### 旧命令迁移

安装包不声明 `bin`。用户通过 `/settings` 管理项目、设置模型及重建全局索引，通过 `/` 检索全局库。旧全局 MCP 入口返回 410，需按[项目接入说明](../knowledge/project-access.md)迁移。`dist/src/cli.js` 仅供内部维护。

## 工作区和全局检索

### 项目 MCP 请求边界

`src/integration/agents.ts` 管理 `projects.json` 中的 ID、名称和根路径。`POST /mcp/<工作区ID>` 为每次请求创建无状态传输和工具实例。唯一工具 `synaptex_answer` 接受 `query`、可选的 `topK` 和兼容字段 `workspace`，后者必须匹配绑定目录。移出登记后旧地址失效。

`src/answer/workspace.ts` 先解析工作区文档配置。有效时只使用独立库，配置错误时停止，缺失时才尝试同根映射。项目检索不追加共享源和联邦结果。回答成功返回文本，失败时只返回所选范围的知识命中。

### 工作区同步与存储

`WorkspaceKnowledge` 以规范化的工作区路径复用监听器和 SQLite 连接。首次激活和显式同步核对内容摘要，日常合并文件事件并定期校验清单。仅完整扫描可以删除缺失文档。配置范围变化后关闭旧连接并重新选择索引，旧请求不能借用新连接。

`.synaptex/config.json` 控制收录范围。文档和全文索引在同一事务内更新，向量推理移出写事务。片段输入不变时复用向量，缺失时先提供全文检索。索引仅反映当前磁盘内容。具体切分与融合规则见[本地检索](../knowledge/retrieval.md)。

### 知识源映射的读取和匹配

`src/workspace/store.ts` 的 `readWorkspacesDocument` 在文件不存在时返回空映射和 `digestOf('')`，即 `e3b0c44298fc1c14`。遇到重复路径保留第一项，后续项跳过并警告。读权限错误会返回 503。

通用 `matchWorkspaceMapping` 按路径段边界选最长匹配，Windows 忽略大小写。项目 MCP 还会检查完全匹配，子目录不继承父路径的组。

### 全局重建与清单完整性

`src/kb/openviking.ts` 检查分页结果。重复 URI、分页无进展、达到 50 页仍有后续数据都会使清单失败。`src/index/build.ts` 只根据完整清单清理缺失行，所有来源重建成功后才清理已移除的来源。失败时保留无法确认已删除的旧记录。

### 本地索引和远端实验的区别

正式服务按需为本地 Markdown 源建立持久化 FTS5 和向量表。OpenViking 源仍使用远端召回与章节排序。[远端故障回退实验](verification/retrieval-experiments.md)使用单独的内存全文索引，默认装配不启用该实验，也不会为此升级持久库。

### CodeGraph 检测缓存

`src/workspace/detect.ts` 将同一目录的并发检测合并到一个请求。只缓存可用结果，失败时清除对应记录，下次可重新检测。即使已有缓存，请求仍检查当前索引状态。代码索引的初始化只由概览的启用操作触发。

### CodeGraph 新鲜度与同步

`status` 默认限时 5 秒。存在待处理变动、建议重新索引或已给出的状态不是 `complete` 时，尝试 `sync`，默认限时 20 秒。两步都受当前请求剩余时间限制。文档库和代码索引分别维护。

## 设置与回答

### 控制台写入与并发冲突

控制台写请求由 `guardWriteRequest` 在读取请求体前校验 JSON 类型、自定义请求头和来源，失败返回 403。`PUT /api/settings/workspaces` 使用 `expectedDigest` 校验独立的 `workspaces.json`。模型与知识源共享服务配置摘要。摘要过期返回 409，客户端应保留草稿并重新获取版本。

### 模型参数和连接测试

`src/settings/llm-catalog.ts` 为页面和保存逻辑提供可用的推理档位。保存不支持的档位返回 HTTP 400 和 `details.availableReasoningEfforts`。测试连接成功或失败后都应保留 URL、模型和回答参数草稿，只清空密钥输入。Windows 密钥通过 DPAPI 单独保存。

### 回答能力和热更新

`assembleComponents` 组装请求快照，`bindAnswers` 根据密钥和可读索引决定回答能力。全局 HTTP 问答需要两者，缺少任一项返回 503。项目 MCP 在全局索引不可读时仍可使用独立文档库，有密钥时还可按项目情况查证代码。无密钥时仅返回本项目检索结果，不调用代码工具。

设置事务成功后发布新快照并排空旧组件。工作区检测器与映射存储由服务持有。工作区回答总预算 55 秒，单工具 8 秒，总计最多 12 次调用，详见 `src/answer/defaults.ts`。

### DSH 生命周期和证据

`dsh-runtime.ts` 合并并发启动。单个等待者超时不影响其他等待者。全部超时后允许重试，迟到的旧实例会被释放。`dsh-session.ts` 为每次请求创建独立会话，按会话 ID 过滤消息并注销监听器。

`dsh-tools.ts` 为每个请求保留独立的工具状态、检索范围和缓存。检索与展开共用范围，章节指针约束来源和版本。代码引用的二次核对仅用于离线评测。

## Windows 托盘宿主

### 文件与职责

`tray-host/synaptex-tray.vbs` 无控制台启动 PowerShell 宿主，`synaptex-tray.ps1` 管理图标、菜单和服务子进程。`deploy/` 负责安装、更新、状态检查和卸载。

### 启动、健康与单实例

托盘互斥量防止重复创建图标。服务以数据目录为单位维护实例锁。启动时结合服务入口、端口和 `/health` 检查运行状态，端口冲突时不静默换端口。

### attach、退出、重启与崩溃

托盘附着到外部服务时不接管进程。自管服务退出或重启时先请求优雅停止。意外崩溃按 1、2、5 秒退避，60 秒窗口最多自动重启三次。

### 日志与安全边界

托盘事件写入 `tray.log`，服务标准输出和错误分别写入 `service.out.log`、`service.err.log`。诊断页只读限定文件的尾部。分享日志前核对其中的查询和本机路径。

### 已知限制

Windows 托盘依赖桌面会话。无桌面环境可以验证服务和安装包，菜单、气泡、重新登录后的启动行为需在桌面上另行验证。

## 诊断和发布

### 进程日志缓冲

`src/service/log-buffer.ts` 按 UTF-8 正文长度加 `LOG_ENTRY_OVERHEAD_BYTES` 计算占用，每条额外 32 字节。超过 500 条或 256 KiB 时淘汰最旧记录。直接写到标准错误的 HTTP 访问日志不进入此缓冲。

### 检索统计

`GET /api/stats` 读取全局检索和反馈汇总。`retrieval.byScopes` 把缺失或非法的 `scopes_json` 归入 `null`。合法范围按 project、global 的顺序归一化，按数量降序，数量相同时按序列化键升序排列，空键在后。

### Web 静态文件和发布清单

`scripts/release.mjs` 按文件名检查 22 个 Web 静态资源。原生浏览器模块没有打包器代为补齐依赖。增加入口或模块时同步检查发布清单。静态目录只存放项目维护的普通文件，不通过符号链接引用其他位置。
