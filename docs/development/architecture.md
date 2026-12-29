# Synaptex 运行架构

## 用户入口与内部维护

Windows 独立服务版由系统服务管理内置 Node 进程。HTTP、Web 和项目 MCP 共用检索与回答组件。源码开发用 `npm run serve` 启动 `dist/src/server/main.js`。HTTP 服务只监听本机回环地址，系统没有独立的用户认证层。

### Windows 服务在线更新

`src/service/updates.ts` 仅在独立版宿主启动的 Windows 后台中启用。完整安装包提供固定启动器、内置基线和清单验签公钥。更新管理器按通道读取签名清单，检查发布序号，流式校验并缓存发生变化的组件。设置入口和状态字段见[接口参考](reference.md)。

安装请求先进入等待状态。HTTP 非只读请求、管道问答及全局索引重建结束后，宿主调用独立的 `host.exe` 准备文件，随后重启后台。`Activation.cs` 检查进程锁、PID 和健康响应，通过后切换版本指针并恢复管道绑定。失败恢复与手动回退都不会降低已处理的最高发布序号。更新和数据恢复的边界见[Windows 发布指南](windows-exe.md)。

### 旧命令迁移

安装包不声明 `bin`。用户通过 `/settings` 管理项目、设置模型及重建全局索引，通过 `/` 检索全局库。旧全局 MCP 入口返回 410，需按[项目接入说明](../knowledge/project-access.md)迁移。`dist/src/cli.js` 仅供内部维护。

## 工作区和全局检索

### 项目 MCP 请求边界

Windows 独立服务版的客户端启动 `Synaptex.exe mcp`。宿主验证命名管道的服务进程身份，把每条连接的工作目录和消息通过私有标准流传给共享后台。`src/server/windows-pipe.ts` 按连接创建 SDK 传输，逐次复核项目 ID 和路径并取最新服务快照。HTTP MCP 返回 410，控制台保留 HTTP。详见[独立版构建与升级](windows-exe.md)。

开发环境默认按 `command` 和 `args` 启动包内的 `dist/src/server/mcp-stdio.js`。代理按启动目录选最近的已登记项目，首次调用后固定 ID 与路径，逐次复核。用户安装按数据目录读取服务锁，只用监听成功后发布的本机地址，必要时拉起共享服务。旧 Windows 服务宿主仍可通过本机 HTTP 提问。

`src/integration/agents.ts` 管理服务数据目录 `workspace-config.json` 中的 ID、名称、根路径、知识库组映射和外部目录授权摘要。启用 HTTP MCP 时，`POST /mcp/<工作区ID>` 为每次请求创建无状态传输和工具实例。项目 MCP 只提供 `synaptex_answer`，接受 `query`、可选的 `source`、`topK` 和兼容字段 `workspace`，后者必须匹配绑定目录。移出登记后旧地址失效。

`src/answer/workspace.ts` 先解析工作区文档配置。有效时只使用独立库，配置错误时停止，缺失时才尝试同根映射。项目检索不追加共享源和联邦结果。指定来源时，首轮检索和 DSH 后续工具共用同一来源范围。指定来源或包含发布型目录的工作区要求 DSH 生成答案，失败时返回错误。其他项目保留失败时返回选定范围知识命中的行为。

### 工作区同步与存储

`WorkspaceKnowledge` 以规范化的工作区路径复用监听器和 SQLite 连接。普通目录首次激活和显式同步核对内容摘要，日常合并文件事件并定期校验清单。仅完整扫描可以删除缺失文档。配置范围变化后关闭旧连接并重新选择索引，旧请求不能借用新连接。

`sync: "publish"` 目录不注册文件监听，也不参与周期清单检查。访问时比较 `.synaptex-revision` 与 SQLite 中保存的目录指纹、收录范围和批次。仅在成功核对完整目录后更新标记。中断、标记变化或内容读取失败时，后续请求会重新核对。

`.synaptex/config.json` 控制收录范围。v1 的来源 ID 固定为 workspace，v2 按来源分配 MarkdownClient 和独立的 URI 前缀。服务数据目录的 `workspace-config.json` 只保存工作区与绝对目录、来源 ID 和过滤条件的授权摘要。选择器返回的凭据仅供对应项目在五分钟内确认一次。移出项目或撤权时释放连接，下一次访问重新校验权限。

文档和全文索引在同一事务内更新，向量推理移出写事务。查询在工作区内按来源 ID 和目录指纹限制候选，所有目录共用一次全文和向量排名，防止每个目录的首条都得到满分。片段输入不变时复用向量，缺失时先提供全文检索。索引仅反映当前磁盘内容。具体切分与融合规则见[本地检索](../knowledge/retrieval.md)。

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

控制台写请求由 `guardWriteRequest` 在读取请求体前校验 JSON 类型、自定义请求头和来源，失败返回 403。`PUT /api/settings/workspaces` 使用 `expectedDigest` 校验集中式 `workspace-config.json` 中的映射视图。模型与知识源共享服务配置摘要。摘要过期返回 409，客户端应保留草稿并重新获取版本。

### 模型参数和连接测试

`src/settings/llm-catalog.ts` 为页面和保存逻辑提供可用的推理档位。保存不支持的档位返回 HTTP 400 和 `details.availableReasoningEfforts`。测试连接成功或失败后都应保留 URL、模型和回答参数草稿，只清空密钥输入。Windows 密钥通过 DPAPI 单独保存。

### 回答能力和热更新

`assembleComponents` 组装请求快照，`bindAnswers` 根据密钥和可读索引决定回答能力。全局 HTTP 问答需要两者，缺少任一项返回 503。项目 MCP 在全局索引不可读时仍可使用独立文档库，有密钥时还可按项目情况查证代码。无密钥时仅返回本项目检索结果，不调用代码工具。

设置事务成功后发布新快照并排空旧组件。工作区检测器与映射存储由服务持有。工作区回答总预算 55 秒，单工具 8 秒，总计最多 12 次调用，详见 `src/answer/defaults.ts`。

### DSH 生命周期和证据

`dsh-runtime.ts` 合并并发启动。单个等待者超时不影响其他等待者。全部超时后允许重试，迟到的旧实例会被释放。`dsh-session.ts` 按会话 ID 过滤消息，每轮结束时注销监听器。

`workspace.ts` 先核对授权、同步文档、检索并检查 CodeGraph。文档工作区有有效聊天标识时，`workspace-cache.ts` 按聊天、工作区、来源、候选数和查证模式查找短期答案。命中前重跑历史只读代码查询并比较结果摘要。文档快照通过 `AbortSignal` 失效，复核期间失效时在原截止时间内重取一次证据。

`dsh-continuity.ts` 只复用同范围的空闲会话。识别为追问或前五条候选与历史有共同文档时，先检查上下文占用，再复核历史代码结果。工具声明保持一致，每轮替换执行函数、检索范围、预算与截止时间。并发请求独立执行。普通问答、缺少线程标识、证据变化、超限或生成失败时不续用该轮会话。

## 诊断和发布

### 进程日志缓冲

`src/service/log-buffer.ts` 按 UTF-8 正文长度加 `LOG_ENTRY_OVERHEAD_BYTES` 计算占用，每条额外 32 字节。超过 500 条或 256 KiB 时淘汰最旧记录。直接写到标准错误的 HTTP 访问日志不进入此缓冲。

### 检索统计

`GET /api/stats` 读取全局检索和反馈汇总。`retrieval.byScopes` 把缺失或非法的 `scopes_json` 归入 `null`。合法范围按 project、global 的顺序归一化，按数量降序，数量相同时按序列化键升序排列，空键在后。

### Web 静态文件和发布清单

`scripts/release.mjs` 按文件名检查 22 个 Web 静态资源。原生浏览器模块没有打包器代为补齐依赖。增加入口或模块时同步检查发布清单。静态目录只存放项目维护的普通文件，不通过符号链接引用其他位置。
