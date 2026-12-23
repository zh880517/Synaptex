# Changelog

## Unreleased

* Windows 独立服务版新增安装器、卸载入口和「关于与更新」。支持签名清单、组件增量下载、空闲时切换后台与失败恢复，可手动回退到最近两个历史版本。新增 Windows 标签发布工作流。

* 新增 Windows x64 独立服务版，单个 `Synaptex.exe` 内置 Node、DSH 和 CodeGraph。已有系统服务可原地升级。MCP 客户端通过 stdio 和本机命名管道连接后台，旧 HTTP MCP 地址返回 410。请在概览迁移旧配置后重新打开客户端。

* MCP 默认使用 stdio，按客户端启动目录自动匹配最近的已登记工作区，多个客户端共享后台。托盘版保留项目 HTTP 地址。

* 更新 `synaptex_answer` 的调用说明，已有信息足够时跳过重复查询。文档工作区可按聊天短期复用等价问题的答案，相关追问可沿用 DSH 会话。切换工作区、文档快照失效或代码证据变化时重新查证。单轮输入峰值超过 400,000 个 token 后不再保留该会话。

* 工作区 DSH 首轮回答多部分问题时保留原有前五条，后续可补充同篇文档中的具体章节。服务台检索与工具补查保持原排序。

* 工作区支持多个 Markdown 来源和经本机授权的外部目录，统一排名、增量索引并区分同名文件。自动生成的文档可按批发布，无需监听目录。项目 MCP 保留 `synaptex_answer` 单入口，可用 `source` 限定 DSH 的知识来源。

* MCP 改为项目级接入，旧全局地址返回 410。在侧栏添加工作区后，从概览为 Codex、Claude Code 或支持 `.agents/mcp.json` 的客户端写入本项目配置。概览支持初始化 CodeGraph 和设置文档目录。

* Windows 安装和更新支持系统 Node 26.x，保留 Node 24.9+ 的 24.x 兼容性。只需安装其中一个版本。

* MCP 支持按工作区独立索引 Markdown。根目录配置 `.synaptex/config.json` 后，首次访问自动建立本地数据库并监听文件变化。不同分支目录互相隔离，未配置的项目沿用已有映射和代码查证。

* 新增内嵌 Markdown 知识源。支持从控制台选择本机目录，与 OpenViking 混合使用。重建时增量更新 SQLite 全文和语义索引，使用本机 Ollama bge-m3，模型不可用时自动使用全文检索。只管理当前内容。

* 服务台和检索页共用 Light / Dark 中性灰阶主题，可在非全屏设置弹框切换。修复重建时刷新后的分区恢复，保留表单草稿和备份列表刷新行为。
* 控制台拆为原生 ES 模块，发布检查逐个验证静态依赖。新增 Windows PowerShell 5.1 安装包和浏览器回归，覆盖 HTTP、MCP、双主题及设置冲突。
* 内嵌 DSH 复用运行时，每轮独立分配工具预算。修复启动悬挂、创建超时后未释放、过期实例重新启动和清理阻塞，工作区工具超时保持纯文本回答要求。
* 修复抽取式摘要丢失代码符号、负号和数字。加入 80 题离线评测、FTS5 和多跳对照，默认召回和回答策略保持不变。
* Windows 安装和更新在切换暂存目录时会短暂重试文件占用错误，拒绝覆盖已有目标。修复非中文系统无法保存中文自启快捷方式的问题，源码托盘与部署脚本共用快捷方式归属检查。

## 0.2.0 (2026-12-21)

### Added — 本地部署与更新工具（2026-12-21）

* Windows 用户级部署工具随包交付：`deploy/install.ps1`（在 staging 安装 npm 运行依赖、用隔离数据目录做真实健康检查、写安装标记、创建开始菜单/可选桌面与自启快捷方式）；`deploy/update.ps1`（staging 预检 → 停托盘/服务 → 备份旧安装与数据 → 替换 → 实际数据健康检查 → 失败自动回滚）；`deploy/status.ps1`（只读状态/快捷方式归属/运行态）；`deploy/uninstall.ps1`（默认保留数据，`-PurgeData` 才删）；`deploy/README.md`（操作与安全边界）。
* `package.json#files` 与 `scripts/release.mjs` 白名单新增 `tray-host`、`deploy`：npm 包开始携带托盘四件套与部署脚本；T9 的 R-61「`tray-host/` 不随 npm 包发布」在本版本废止（下方历史里程碑中的旧口径由本节覆盖）。
* 新增 `tests/deploy-tools.test.ts`（9 例）：脚本 BOM / PowerShell 5.1 解析 / 安全边界静态契约，以及 Windows 下点源函数行为（路径与根目录守卫、数据目录优先级、快捷方式归属/拒绝覆盖与删除、发布包布局校验、真实健康检查退出码 0）。
* 新增 `docs/deployment-acceptance.md`：记录 2026-12-21 本机部署/更新/回滚/卸载验收证据与仍需人工/密钥的项。

### Fixed

* `POST /api/shutdown` 后入口顶层 `await` 未决、进程以退出码 **13** 结束：`StartServiceOptions` 新增 `onShutdownRequested`；`main.ts` 通过 `waitForShutdownSignals(..., { register })` 把 HTTP 关闭请求与 SIGINT/SIGTERM 汇入同一关闭路径（重复触发只关闭一次）。`/api/shutdown` 现为 202 后优雅退出码 **0**（Node 24.24.0 / 26.13.1 均验证；回归见 `tests/server-entry.test.ts`、`tests/server-shutdown.test.ts`、`tests/tray-host-independent.test.ts`）。
* `npm test` 的 `node --test dist/tests` 在目标运行时 Node 24.24.0 下被当作模块路径而失败（`Cannot find module ...dist\tests`）：`package.json#scripts.test` 改为显式 `node --test "dist/tests/**/*.test.js"`（Node 24.24.0 与 26 均通过；Docker/CI 的 Node 24.x 不再断在测试入口）。
* workspace 单一 deadline 竞态：等待超时改用专用 `WorkspaceDeadlineError` 并置 `deadlineExceeded`；KB/CodeGraph 阶段超时后即使 `Date.now()` 整数毫秒让 `remaining()` 仍显示 >0，也不再误入下一阶段/DSH（新增确定性回归用例：`tests/answer-workspace.test.ts`「预算到点但时钟仍显示 remaining>0」）。
* MCP `serverInfo.version` 硬编码 `0.1.0`：抽出 `src/package-version.ts` 作为 HTTP 概览与 `createMcpServer` 的唯一版本读取点，0.2.0 握手现在回 `0.2.0`；`tests/mcp-http-independent.test.ts` 改为对照 `packageVersion()`（不再写死旧版本）。

### Changed

* 版本 **0.2.0**：原 `Unreleased` 的 M1.1～M2 Phase 2 与工作区代码增强记录整体折入本版本，CHANGELOG 不再留 Unreleased 段。
* 文档与发布面同步：README 安装/升级/回滚/发布改为部署/更新工具优先；架构 §13/§20 与 `tray-host/README.md` 改为「随 npm 包发布」；`AGENTS.md` 门禁命令更新为测试 glob。

### Added

* citation 启发式校验：`answer.citationCheck=off|heuristic|strict`，默认 heuristic；token 覆盖 + 文件/代码锚点 + 数字一致性；strict 三档（低分丢/高分留/中间 LLM verifier）；`citationMinSupport` / `citationKeepSupport` 可配。
* 通用 answerability 门禁：`answer.answerability=off|heuristic`，默认 heuristic；top1 lexical/score 过低直接弃权，返回 `abstain` 且不标 degraded。
* deep 工具治理：单工具 8s 超时、agent 创建/`whenIdle` 各 15s 上限、同 query search 缓存、search 结果上限 10、degraded 结果不缓存。
* 多跳答案预算：`sectionTextLimit=2400`、`promptCharLimit=40000`、`maxAnswerChars=900`、`multiHopPrompt=true`；prompt 增加多子问题拆分/每条单 section 引用。
* 抽取式 fallback 也做 citation 结构校验，悬空 citation 归零。

### Changed

* `synaptex init` 不再把 `citationCheck` 写进 config，保证旧 `verifyCitations=true` 仍映射 strict。
* citation 默认从“结构校验”升级为“启发式过滤”；strict 不再是全量 LLM 校验，而是三档分流。
* 管理页 `/settings` 改为服务台壳：顶部栏左侧品牌 + 折叠，右侧搜索（功能跳转）/ 状态 / 设置；左侧可收起服务入口（概览 / 检索 / 会话）在主区切换，检索入口提供快速检索并保留完整检索页链接。状态与设置打开非全屏弹框（弹框内部左侧为设置分区，含 MCP 接入）。URL hash 可直达设置分区，panel 内锚点自动归到所属分区。
* MCP 接入分区新增 Agent 接入方式：手动接入提示词（复制给任意 Agent 自接入）+ 本机 DSH / Claude Code / Codex 目录只读检测；检测到目录后显示“接入”向导，提供 YAML / JSON / TOML 配置片段与复制按钮，不自动改写外部工具配置。
* 清理服务台残留：移除 DOM 中隐藏的旧顶部导航与「打开会话占位页」按钮，会话占位内容直接放在服务台 `#sessions` 视图；删除独立 `web/sessions.html`，`/sessions` 改为 302 跳转 `/settings#sessions`；检索页会话入口与托盘会话菜单同步指向新视图。
* 服务台去掉每个视图重复的“服务台”全局页头；MCP 接入从左侧服务导航移入“状态与设置”弹框，成为第 6 个设置分区（`#mcp` 可直达，首次打开时加载检测），服务入口收敛为概览 / 检索 / 会话，命令面板与概览文案同步。

### Known limits

* 默认 heuristic citation 为启发式过滤、不承诺 90%；strict 支持率更高但平均延迟明显增加（可回答题口径）。
* M1.1b 多跳 judge 覆盖未达 0.60 目标；旧基集 judge 略降；全量 p95 超 8s（触发回退条件 #2，Lead 豁免并跟踪）。M1.1c 可选。
* 仍单 KB、单项目，未接记忆工具联邦。
* 已知延后：MCP `synaptex_answer` 未透传 `abstain`；search 缓存 key 不含 topK；expand 的 section 查找是同步的，超时防护有限；`citationCheck`/`answerability` 枚举与阈值未做运行时 clamp。

### Added

M1.2 多 KB / 项目范围（2026-12-05）：

* `config.sources[]`（`id / baseUrl / kbUri / project / scope: project|global / enabled`）与 `defaultProject`；旧配置无 `sources` 时由 `openviking` 派生单 `default` project source；`resolveSources` / `validateSources` / `resolveDefaultProject` 校验（id 唯一、同 `(baseUrl,kbUri)` 拒绝重复、scope 枚举、`enabled` 缺省 true）；非法配置 `loadConfig` fail fast。
* index.db v2：`documents.source_id/project`、`retrieval_log.project/scopes_json`、`PRAGMA user_version=2` 事务迁移、`idx_documents_source`；`touchOwnership`、按 source 的 `deleteMissing` / `deleteSourcesNotIn`（prune）、`countsBySource()`。
* Gateway 多 source 扇出：按 `project/scopes` 选源（`enabled !== false` 才参与）、并行 `find` + 单 source 5s 超时、全失败 `degraded` / 部分失败 `partial` 三态、uri 去重 project 优先、`globalWeight=0.9`、`globalQuota=2`、`over-fetch=min(50, topK*3)`。
* 接口：HTTP `/api/search`、`/api/answer` 接受 `project`/`scopes`（非法值/空数组 400）；`/api/config` 与 `/api/index/status` 多 source 时追加脱敏 `sources`；MCP `synaptex_search` / `synaptex_answer` schema 加 `project`/`scopes`；CLI `search`/`answer` 加 `--project`/`--scopes`。
* Answer 上下文：`AnswerService.answer(..., context)` 透传；`DshAnswerer` 在每次请求的闭包内把 context 传给 `knowledge_search`，不使用实例字段；`retrieval_log` 记录请求 project/scopes。
* 测试：新增 `tests/sources.test.ts`（22 例）、`tests/index-sources.test.ts`（13 例）、`tests/gateway-sources.test.ts`（21 例）、`tests/mcp.test.ts`（6 例）、`tests/cli.test.ts`（1 例），扩展 `http`/`http-index`/`answer`；`npm test` **214/214**（22 个测试文件）。

### Changed

M1.2：

* `synaptex index` 遍历 enabled source、每 source 独立 client；全部成功后才 prune 未配置 source，任一失败 exit 1 且不 prune。`buildIndex` 的 `documents/sections` 改为本 source 计数（单 source 数值不变）。
* 单 source（旧配置或过滤后实际只剩 1 个）的 HTTP/CLI/MCP 输出与 M1.1 逐字一致；`SearchHit.source/project/scope` 与 `SearchResponse.partial/sources` 仅多 source 时出现。
* CLI/HTTP/MCP/Answer 统一用 `sources` 构造 Gateway；旧 `client` 构造分支保留但不再用于入口（它忽略 project/scopes）。
* `logRetrieval` 增加可选 context（旧 4 参调用兼容）。
* `AnswerService` 在 gateway `partial:true + error` 时把 `error` 透传进 `AnswerResult`：弃权、空结果、fast/deep 正常结果路径均带出；不新增 `partial` 字段，`degraded`/`abstain` 语义不变（C 审查 SF-2）。
* CLI `search`/`answer` 的 `--project`/`--scopes` 在空格分隔形式下缺值（后接另一个 `--flag` 或已到末尾）不再吞掉下一个 flag，改为 stderr 报错 + exit 2；`--flag=value` 等号形式行为不变（C 审查 SF-1，新增 `tests/cli.test.ts` 真实进程用例）。

### Known limits

M1.2：

* 本机只有 `mlbb/battle` 一个真实 KB（2026-12-06 复核 `viking://resources` 下仍只有 `mlbb`）；双 source 只用 fake clients 验证逻辑，第二真实 KB 未验证（blocked/partial）。
* live 检索回归已于 2026-12-06 跑通（真实旧库迁移 + 真实 OpenViking 单 source）：PASS，未发现显著回退（数字与报告随历史产物移除，结论见 git 历史）。
* 真实旧库（`user_version=0` / 197 docs / 2252 sections）在 live 启动时自动迁移到 v2，计数不变、197 篇全部 `source_id='default'`/`project=''`，未手工重建索引。
* 跨项目 `must_not` 串味标注**未补**。
* 单显式 global source 也乘 `globalWeight=0.9`；“单 source 输出逐字不变”只对旧 project source 成立。
* `globalQuota` 在有成功 project source 时限额；project 成功但 0 命中仍限额，topK=50 时 over-fetch cap 生效，global 密集时可能欠填。
* `AnswerResult` 不携带 `partial` 标志与 `sources`；`partial:true + error` 时已透传 `error`（弃权/空结果/fast/deep 均带，task-9 已修）；`sources` 在 partial/degraded 时含失败 source；超时只 race、不 abort 底层请求。
* 多 source 配置下 `synaptex start` 横幅与 `/health` 仍只报旧 `openviking` 字段、`/api/config` 不含 `defaultProject`。
* HTTP 与 MCP 对 `scopes: []` 口径不同（HTTP 400 / MCP 视为未提供；MCP 对空白 `project` 同样容错）。
* disabled source 的文档保留不 prune，`/api/index/status` 的 `sources` 计数包含它们；CLI 多 source 集成测试未入库。

### Tests / Safety

* 测试临时目录工作区化 + 收紧：新增 `tests/helpers/tmp.ts`，7 个测试文件改用 `makeTempDir` / `cleanupTempDir`；`makeTempDir` / `cleanupTempDir` 现在**只允许 `<repo>/.tmp/tests` 严格之下**（`TEMP_ROOT` 本身也拒绝），`prefix` 做非空/无分隔符/非 `..`/无 NUL 净化，`parent` 必须严格在 `TEMP_ROOT` 之下，运行期临时文件全部落 `.tmp/tests`。
* 路径守卫与拒绝删除用例：`isInsideWorkspace` / `assertInsideWorkspace` 保留为纯判定；`cleanupTempDir` 增加可注入 `TempDirRemover`，回归用例用 spy 断言“对真实用户目录/系统临时目录/仓库内目录**未发起任何删除**”，不再把真实路径交给删除函数；对齐 2026-12-05 误删用户目录事故根因。
* 新增 `scripts/cli-probe.mjs`（`npm run probe:cli`）替代内联 PowerShell 探针：创建/候选/清理三处严格限 `<repo>/.tmp/cli-probe`，`--self-test` 增加对 `<repo>/src` 与探针根本身的拒绝断言且零副作用。新增 `tests/temp-safety.test.ts`：扫描逻辑抽为纯函数 `scanSourceText` 并补正例（危险样本必须报 `文件:行号`、干净样本 0 命中），扩展模式（`$home =`、参数乱序的 `Remove-Item`、`rm -rf ~`、`$env:TEMP`、`process.env.TEMP/HOME`）与扫描范围（`src/tests/scripts/web/profiles`，`.ts/.mjs/.js/.ps1/.sh/.cmd/.bat`）；`initConfig` 用例内隔离 `SYNAPTEX_HOME` 避免写默认数据目录；同步 `AGENTS.md`、`docs/testing-safety.md` 规约并修正夸大表述。

### Added

M1.3 记忆工具只读联邦（2026-12-07，默认关闭）：

* 配置：`memoryTools[]`（`transport: http|mcp`、`url`/`command/args/env`、`targetUri`、`scopeMap`、`timeoutMs`、`quota`、`snippetChars`、`apiKeyEnv` 等）与 `federation.{enabled,maxRefs,perToolLimit,timeoutMs}`；`resolveMemoryTools` / `validateMemoryTools` 派生默认值、非法配置 `loadConfig` fail fast；`synaptex init` 不写新键、旧配置行为不变（`src/types.ts`、`src/config.ts`）。
* 只读适配器：`HttpMemorySource`（`POST /api/v1/search/find`，请求体固定 `read_content:false`，超时用 `AbortController` 真中止，错误映射为源级错误）；`McpMemorySource`（streamable HTTP 或 stdio，懒连接/单 Client 复用/`close()` 幂等，结构化 → 文本 JSON → 人读文本三级容错解析）。
* 联邦合并 + 外层 wrapper：`Federation`（工具间并行、单源 `withTimeout`、`toolId+entryId` 去重保留高分、per-tool quota、总上限 3）与 `FederatedGateway`（默认关闭；KB 完成且可用后才调用记忆工具；记忆源失败只降级 `federation`，不改 KB 三态）。
* 接口：HTTP `POST /api/search` body `federation?`（非布尔 400）、MCP `synaptex_search` 参数 `federation?`、CLI `search --federation/--no-federation`（非法值 exit 2）；响应新增可选 `toolRefs`（≤3 条）与 `federation` 状态；`/api/answer`、`synaptex_answer`、`synaptex_expand` 不接联邦。
* 测试：新增 `tests/memory-config`（35）、`sources-http`（21）、`sources-mcp`（16）、`federation`（33）、`federation-wiring`（20）共 125 例；审查修复轮再 +12（配置期 URL 凭据拒绝、适配器错误脱敏、MCP 原型键防御、CLI 端到端），`npm test` **351/351**（27 个测试文件）。

### Changed

M1.3：

* 未配置 `memoryTools` 时不安装联邦 wrapper、零网络；关闭态 HTTP/MCP 输出与 M1.2 **逐字一致**（整段 JSON 字符串 + deepEqual 断言），`results` 不因联邦改变。
* 启动诊断行 `[federation] tools=<id:transport,...> enabled=<bool>` 仅在配置了 `memoryTools` 时出现（`synaptex start` → stdout；`synaptex mcp` → stderr，避免污染 JSON-RPC；`search`/`answer` 不打印）。
* `synaptex start` server close、`synaptex mcp` shutdown、`synaptex search` finally 统一关闭记忆工具（MCP Client/子进程不泄漏，幂等）。
* 请求级开关优先于配置：`federation:true/false` 只影响本次请求；关闭显式关闭时返回内层同一响应对象（零额外键）。

### Known limits

M1.3：

* 默认 `federation.enabled=false`，需配置或请求显式开启；答案路径（`/api/answer`、`synaptex_answer`、`synaptex_expand`）不接联邦，`toolRef` 展开留后续。
* live 真实延迟**不设自动门禁**：2026-12-07 手工观测两轮（真实记忆 find），两轮差异说明抖动明显；真实记忆 find 平时数百 ms、冷启可 >800ms，默认 800ms 超时可能触发降级（`timeoutMs` 可调）。
* 跨 peer 条目级过滤未做：`scopeMap` 只把 project 收窄到目标根，OpenViking 默认 peer scope=all 时仍可能召回 peer 记忆（残余风险）。
* MCP 记忆结果依赖人读文本解析，OpenViking 升级/代理差异可能导致该源降级（不返回半成品）；HTTP 适配器为首选。跨工具 `score` 不可直接比较，`toolRefs` 只作补充候选（不作 citation）。
* 无独立 DSH 记忆 HTTP API：DSH 记忆即 OpenViking 插件（MCP 代理），真实源走 OpenViking HTTP/MCP。
* 安全（整体审查 S-1/S-2/S-3 已修，2026-12-07）：`memoryTools[].url` 含 userinfo 凭据（如 `http://user:pass@host`）现在**配置期直接拒绝**（错误只给半脱敏 URL，不回显凭据），请改用 `apiKeyEnv`/`headers`/stdio `env`；运行期 HTTP/MCP 连接与 HTTP 状态错误统一脱敏，`federation.errors` 不含凭据或完整 URL；MCP `scopeMap` 查找改为只认自有键（原型键防御）；CLI 自建 wrapper 路径补 3 例 `spawn` 端到端测试，启动横幅仍不单测。
* 安全口径未完全统一（M1.2 既有）：`openviking.baseUrl`/`sources[].baseUrl` 仍允许 userinfo，其 fetch 错误原文可能进入 `SearchResponse.error`；M1.4 统一处理（本次只覆盖 `memoryTools[]`）。

### Added

M1.4 发布与运维（2026-12-07）：

* 发布面：`package.json` 增加 `license: UNLICENSED`、`repository`/`homepage`/`bugs`、`private:false`、`files` 白名单（`dist` / `!dist/tests` / `profiles` / `web` / `README.md` / `CHANGELOG.md` / `LICENSE` / `NOTICE`）；新增 `LICENSE`（内部专有许可）与 `NOTICE`（16 个直接运行依赖均 MIT，第三方按自身条款）；`npm pack` 实测 **61 项 / 约 137KB 压缩 / 约 538KB 未压缩**（实验模块移除后复测；T1 收口时为 79 项 / 约 152KB / 约 632KB）。
* 发布检查脚本 `scripts/release.mjs`（零依赖）：`--check` 12 项（package.json/version/private/license/files、LICENSE/NOTICE、CHANGELOG 可发布性、`npm pack` 清单、git 状态、build）、`--dry-run` 只打印发布步骤；`--strict` 把 dirty 升 FAIL；脚本**绝不执行 `npm publish`**。`package.json` 新增 `release:check`（`--check --skip-build`）与 `prepublishOnly`（`--check`，含 build）（T3）。
* GitHub Actions CI `.github/workflows/ci.yml`：Node 24.x 矩阵，`npm ci` → build → test → `cli-probe --self-test` → `npm pack --dry-run` → `$RUNNER_TEMP` 干净目录安装冒烟（断言 `dist/src/cli.js`、`--help` 用法输出、`init` exit 0；不跑 live `synaptex check`）；`permissions: contents: read`，无 secrets/publish（T2）。
* 索引迁移前自动备份（`src/index/store.ts`）：旧库（`user_version<2` 且已有用户表）在 schema 迁移写入前，先 WAL checkpoint 再复制为同目录 `<db>.bak-<UTC yyyyMMddHHmmss>`（同秒冲突 `-2`、`-3`…，上限 100）；备份失败 fail fast、不迁移；迁移失败保留备份并在错误消息给出路径；已 v2 库/全新空库不备份。新增 `tests/index-backup.test.ts` 7 例（含 WAL 未 checkpoint 崩溃恢复、备份失败不写 schema、同秒序号）（T5a）。
* 可观测性（`src/http.ts`、`src/index/store.ts`）：`GET /api/stats[?since=]` 只读汇总检索量 / degraded / p50 / p95（最近秩）/ byProject / byScopes 与反馈 count/negative/withQuery，`since` 支持 Unix ms 与 ISO 8601、含边界，无索引返回稳定零值；`/api/search`、`/api/answer` 成功请求各输出一条单行 JSON 结构化日志到 stderr（`event/query/queryChars/project/scopes/degraded/partial/latencyMs/resultCount/toolRefs`；answer 另含 `mode/answerChars/citations/abstain`），query 截断 120 字符、不打印密钥，`log:null` 可关闭。新增 `tests/http-stats.test.ts` 11 例；schema 零变更、旧端点 JSON 逐字不变（T5b）。
* 文档：README 新增「安装 / 升级 / 回滚 / 发布」，`docs/architecture.md` 新增 §14（`/api/stats`、结构化日志、迁移备份、发布检查脚本职责）并修正过期打包描述，`docs/development-plan.md` 新增 §6.4 M1.4 完成情况（T6）。

### Changed

M1.4：

* `package.json#files` 由 `["dist","profiles","web","README.md","CHANGELOG.md"]` 扩为白名单并排除 `dist/tests`：包清单 137 → **61** 项、压缩 271KB → 约 137KB（T1 收口时为 79 项 / 约 152KB；实验模块移除后复测；编译测试 JS/map 不再入包）。
* `package.json#private` 由 `true` 改为 `false`，允许发内网 registry（本地仍只 dry-run；发布须人工）。
* `package.json#scripts` 新增 `release:check`、`prepublishOnly`；`npm run build`/`npm test`/版本号未改。
* `npm test` 361/361（25 个测试文件；M1.4 新增 19 例：`index-backup` 7 + `http-stats` 12；其中 http-stats 12 例含审查修复轮补充的 byScopes 归一化用例。实验模块移除后 -4 个测试文件 / -9 例，原 370/370（29 个测试文件））。

### Known limits

M1.4：

* **publish 未执行（blocked/人工）**：仓库无内网 registry 地址与凭据，`npm publish` 必须人工在具备凭据的环境执行；release 脚本与 CI 都明确不 publish。
* **CI 未在 GitHub Actions 真跑（partial）**：workflow 仅通过本地 YAML/结构校验（43/43）与安装冒烟语义模拟（9/9）；Node 24/ubuntu 的 `npm ci`、单测、安装冒烟待 push 后首跑；「PR 必过」还需仓库 branch protection 设置。
* **Node 24 未本机验证（partial）**：开发机 Node v26.13.1；engines 声明 `>=24.9.0 <25`，Node 24 的 answer 与安装冒烟由 CI 覆盖（未跑）。
* 当前 CLI 无独立 `--help` 子命令：`--help` 打印用法到 stderr 且 **exit 2**（CI 断言容忍 0|2，不允许 1）；若要求 exit 0 需另开任务改 CLI。
* 版本仍 `0.1.0` 未 bump，CHANGELOG 仍有未折段 Unreleased：release check 报 2 个 WARN（Unreleased 未折段、git dirty）；正式发布前应 bump 版本并整理 CHANGELOG。
* `npm install <tgz>` 安装冒烟依赖公共 registry 拉 `@deepseek-ai/dsh-* 0.2.2-rc.5` 等 rc 包（本机离线 `--offline` 失败 ENOTCACHED、联网成功）；内网隔离环境需镜像/内网 registry。
* 迁移备份为文件级快照（与 db 同目录等大）：磁盘不足时启动 fail fast；迁移反复失败会累积多个备份需人工清理；并发打开同一 v1 旧库时 WAL checkpoint busy 会拒绝启动（宁可不启动也不产出坏备份）。回滚为人工步骤（停服务→复制 bak→删 `-wal`/`-shm`→check/检索），未实现自动回滚代码。
* `/api/stats` 的 `created_at` 无索引：`?since=`/分位数在大日志上为全表扫描；日志长期只增不减的清理策略在 M1.4 范围外。结构化日志只覆盖 HTTP 入口，CLI `search`/`answer` 未加 JSON 行；query 按 UTF-16 code unit 截断 120 字符。

### Removed

Engram 实验移除（2026-12-07，`b3b1b01` 之后）：

* 删除 `src/graph/`（Engram 图构建/信号/存储）与 `src/units/`（unit staging、rule/LLM 提纯、unit rerank 信号）；检索不再有 unit/graph 加成分支（`src/gateway.ts` 去掉 `unitBoosts`/`graphBoosts`/`mergeBoosts`，`src/kb/section.ts` 去掉 `rankSections` 的 `boosts` 参数与 `sectionKey`）。
* 删除 CLI `synaptex graph build`、`synaptex extract`、`synaptex units list|activate|reject` 与 `package.json` 的 `extract`/`units` scripts；`buildGateway(...)` 不再接收 units/graph，`start`/`search`/`answer`/`mcp`/`check` 不再打开/打印 units/graph。
* 删除配置 `gateway.unitWeight` / `gateway.graphWeight`（`src/config.ts`、`src/types.ts`）与其注释。
* 删除测试 `tests/graph.test.ts`、`tests/units.test.ts`、`tests/llm-extractor.test.ts`、`tests/unit-signals.test.ts`；Engram 相关离线评测适配器/报告与 `systems.json` 条目已随评测目录整体移除。
* 文档同步清理 Engram/units 引用；历史设计文档（`docs/engram-memory-design.md`、`docs/dev/*.snapshot.md`）仅保留在 git 历史，`0.1.0` 已发版段不重写。
* 门禁：`npm test` 370/370（29 个测试文件）→ **361/361（25 个测试文件）**；`npm pack` 79 项 / 约 152KB → **61 项 / 约 137KB 压缩**。

评测目录与历史移除（2026-12-07，本次）：

* 移除评测目录 `eval/`（数据集、runs、reports、adapters、评分/judge/gate 脚本与评测 README）及工作区 `.tmp/` 评测/团队临时数据；这些是评测阶段产物，不参与运行时与正常开发门禁，相关历史结论仅保留在 git 历史。
* 同步清理 README / 架构 / 开发计划中的评测入口、命令、门槛、结果与报告链接；升级/发布前改按人工回归清单执行（build/test、check/search/answer/citation 抽检、迁移前备份与回滚）。

### Added

M2 Phase 1：常驻服务 + Web 控制台 + HTTP MCP + 托盘（2026-12-07 ~ 2026-12-08）：

* **单进程常驻服务**（T1）：`startService()` 是唯一装配路径（config → 单实例锁 → 运行时 DSH profile → 密钥注入 → IndexStore → Gateway（单层联邦）→ AnswerService → Settings → HTTP → listen），`close()` 幂等且按序释放；`src/http.ts` 拆为 `src/server/**`（路由/静态/错误映射）。
* **Settings 服务**（T2）：统一配置模型（LLM / sources / answer）+ 校验 / 备份 / 原子写 / 热应用；启动与热应用共用 `assembleComponents()` 一条构造路径。
* **LLM 设置 + DPAPI**（T3）：`baseUrl` / `api` / `model` / `reasoningEffort`（缺省 `auto`，按模型能力校验并给可选档位）/ `apiKeyEnv` / key、测试连接、保存与清除；key 用 Windows DPAPI 存 `<dataDir>/secrets/llm.bin`，不回显、不落 `config.json` 明文、不进日志；运行时 DSH profile 由 settings 渲染到 `<dataDir>/dsh-profile/`。
* **OpenViking 源配置**（T4）：单源旧配置兼容 + 多 `sources[]` 新增/编辑/删除/启停、测试连接（`/health` + `fs/ls`）、热应用、按 source 重建索引与计数展示；损坏 `index.db` 时视图降级为 warning 而不是 500。
* **Web 控制台**（T5）：`/settings` 四区块（服务状态 / LLM / OpenViking 源 / 日志路径）、`/sessions` 占位、`/` 检索页保留；统一导航与样式；写接口 CSRF 三条件（Content-Type / `X-Synaptex-Request` / 同端口回环 Origin）；静态服务扩展名白名单 + `WEB_ROOT` 前缀断言。
* **HTTP MCP**（T6）：`POST /mcp` Streamable HTTP（无状态、JSON 响应、无 `Mcp-Session-Id`），复用 `synaptex_search` / `synaptex_answer` / `synaptex_expand`，工具在进程内执行；stdio 仅内部兼容。
* **Windows 原生托盘宿主**（T8）：`tray-host/` 四件套（VBS 无控制台启动 + PowerShell `NotifyIcon` + `install.ps1` 自启 + README）；`Global\SynaptexTray` 单实例、attach 只读托管、优雅退出、崩溃退避重启（1/2/5s，60s 内最多 3 次）；**不随 npm 包发布**（R-61）。

### Changed

* **无用户 CLI**（T7）：删除 npm `bin` 与 `synaptex` 可执行入口；命令集 8 → 5（`index` / `search` / `answer` / `mcp` / `dsh-check` 降为**内部维护命令**，`node dist/src/cli.js <cmd>`）；用户入口 = 托盘 + Web 控制台 + `POST /mcp`；`package.json` 删 `bin` / `scripts.check` / `scripts.start`、保留并新增 `serve`。
* 服务入口收敛为 `node dist/src/server/main.js`（`npm run serve`）；CI 安装冒烟改为「服务入口存在 + 无 `.bin/synaptex` + `/health` 200 + SIGTERM 退出 0 + 端口可重绑」。
* 删除死导出 `buildClientForSource`（`src/service/assemble.ts`，T9/R-38），`createOpenVikingClient` 仍是唯一实现。

### Fixed

* **R-48 损坏 `index.db` 不再崩**：`<dataDir>/index.db` 存在但不是 SQLite 时，`startService` 的三处索引读取（启动装配 / 每请求快照 / 启动统计）统一降级为「无索引」，只打一条 `[service] 索引库不可读（…）` 日志；`/health`、`/`、`/api/index/status`、`/api/settings/overview`、`/api/search`、`/mcp` 照常，`/api/answer` 503（无 sections ⇒ answer 关闭），`POST /api/index/rebuild` 仍 `500 EINDEX`。新增 `tests/service-corrupt-index.test.ts`（9 例，含 `http.ts` 防御分支）。
* 按 source 重建时某个 source 连不上 → `POST /api/index/rebuild` 返回 `200 + ok:false + errors[]`（不再被当作基础设施错误），`created:true` 仍保留一个诚实的空索引库。
* 控制台 `PUT /api/settings/sources` 请求体 > 256KB → `413 ETOOLARGE`（与 llm 路由同一道闸，补用例）。
* 静态服务真逃逸载荷（`%2e%2e%2f` 解码出 `/../`，扩展名在白名单且文件真实存在）由 `WEB_ROOT` 前缀断言拦下（补 A16d 用例）。

### Known limits

* `tray-host/` 不随 npm 包发布（随仓库使用）；publish、CI 首跑、Node 24 本机验证仍 blocked/partial（见 `docs/development-plan.md` §6.4）。
* 24 条已登记残余风险 + 8 条手工验收项（其中 R-13 已有 T3 手工证据、其余 7 条待人工）见 `docs/m2-phase1-acceptance.md` §4 与 `docs/architecture.md` 各节「已知限制」。
* 托盘使用系统默认图标、日志不轮转（T9 裁决：不做，记残余）。
* CLI 仍是第二套装配序列（`src/cli.ts` 的 `search`/`answer`/`mcp`），内部维护面、不进产品面（T9 裁决 D-T9-2：记残余）。

### Added

P2 · OpenViking 记忆查询开关（Phase 2，2026-12-09）：

* 门面 `src/settings/openviking-memory.ts`：只读视图（插件安装探测 + `plugin.dsh` > `plugin` > 默认的四键解析 + `on/off/mixed` 派生 + 备份列表）、写事务、恢复；依赖全可注入（路径/DSH 根/home/env/fs/时钟），**构造期零 IO**。
* HTTP：`GET/HEAD /api/settings/openviking-memory`（视图，永不 500）、`POST` 同路径（`{queryAccess:'on'|'off', expectedDigest?}`）、`POST /api/settings/openviking-memory/restore`（`{name|backup, expectedDigest?}`）；沿用控制台 CSRF 三条件与 `{error:{code,message,fields?}}` 错误体。
* 新增错误码 `EUNAVAILABLE` → **503**（配置文件缺失/不可读）；`src/service/service.ts` 装配 `openvikingMemory`（`StartServiceOptions.openvikingMemory` 注入项）并放入 `consoleDeps`/`ServiceHandle`。
* 管理页 `/settings` 新增 `#memory` 区块（四键/采集两键只读/开关/备份/应用/恢复/重启提示）；测试 5 个文件共 **114 例**。

### Changed

* 记忆查询开关的「开」把插件四键默认值显式 **pin 到 `plugin.dsh`**（`mcpEnabled:true, autoRecall:true, noAutoInject:false, sessionHistoryPointer:true`）；「关」= 四键取反。`enabled`/`autoCapture` 永不写（采集恒定）。

### Fixed

* 记忆查询写入不再有「只关召回却仍注入 profile / 指针指向已卸载工具」的断层：`off` 四键同关，且写入经白名单 diff + 读回校验 + 失败回滚。
* restore **采集守卫**：备份会改变 `enabled`/`autoCapture` 时一律 `ERESTORE` 拒绝、不写盘（采集恒定）；写后读回改为**重新解析 JSON** 校验四键 == 目标、采集键 == 写前基线。
* 坏 JSON / 形状非法的 `ovcli.conf` 可从备份恢复：页面在该状态下**只启用「恢复」**（应用与开关禁用），恢复前先备份坏字节可再回退。

### Known limits

* 记忆查询：无浏览器自动化（页面仅静态锁 + 真实 HTTP 200）；跨进程同时写 `ovcli.conf` 时最后写入者胜出（旧值可从 `.bak-*` 恢复）；插件探测只认默认 `~/.dsh`（不读 `DSH_HOME`）；视图是文件层解析值（env / 工作区配置可覆盖）。详见 `docs/architecture.md` §21.5。
* `off` 会连带隐藏 OpenViking 的 MCP 工具与随包 skills，并停止自动召回/注入（`autoRecall:false`、`noAutoInject:true`）；采集与写入不受影响（`enabled`/`autoCapture` 不在写入白名单里）。

### Added

P3 · 索引重建进度/历史（Phase 2，2026-12-09）：

* 门面 `src/settings/rebuild-monitor.ts`：状态机（`begin/sourceStart/progress/sourceDone/sourceFailed/pruning/succeed/fail`）+ `status()` 纯内存快照 + `history(limit)` 读文件 + `<dataDir>/index-history.json` 读写与脱敏；依赖全可注入（历史路径/fs/时钟/上限），**构造期零 IO**。
* HTTP（只读、无需 CSRF）：`GET/HEAD /api/index/rebuild/status`（`RebuildStatusView` 12 键）、`GET/HEAD /api/index/rebuild/history?limit=`（缺省 20、钳位 1..50；坏历史 → 200 + `warnings`）。
* 接线：`src/index/build.ts` 新增可选 `onPruneStart`（真实 prune 前触发）；`sources.rebuild()` 驱动监控（`EBUSY`/参数错误不进状态机、不写历史）；`startService({ rebuildMonitor })` 装配并暴露 `ServiceHandle.rebuildMonitor`。
* 管理页 `/settings` 的 `#sources` 内新增 `#rebuild-status`/`#rebuild-history` 两个小节 + **1s 轮询**（`POST` 返回后终态才停、失败只落本区块）；历史表 6 列（完成时间（本地时区）/耗时/结果/范围/文档/失败摘要，其余错误 ≤5 条折叠）+ 历史 warning 独立展示；测试 4 个文件共 **95 例** + 独立测试 6 例（全量 1251）。

### Changed

* 重建的观测从「只有同步 POST 结果」升级为「可轮询状态 + 最多 50 条历史」；`POST /api/index/rebuild` 的请求/响应/状态码**逐字不变**（监控是旁路）。

### Fixed

* 页面重建进度（P3 返修 F1–F5）：`POST` 在飞期间不再因读到上一次终态而停止轮询（重复重建看不到进度的致命问题）；页面加载/刷新发现 `running` 自动接上轮询并禁用「重建索引」；`409 EBUSY` 改为「已有重建在运行」并继续轮询；`history.warnings` 真正上屏；历史表加「范围」列、完成时间本地化、失败摘要可展开；停止轮询加代次锁，消除与在飞 tick 的竞态。
* 重建监控调用侧（P3 返修 F6–F8）：`begin` 移入 `try`（注入的 monitor 抛错也会释放互斥，不再永久 `EBUSY`）；`succeed`/`fail` 本地 catch（监控异常不会把成功改写成 `failed`）；URL userinfo 脱敏单点化为 `redactTextUserinfo`；修正只读路由里「GET 永不 500」的错误注释。

### Known limits

* 重建监控：进程重启后 `running` 不保留（`status` 回 `idle`，历史跨进程保留）；历史写失败 best-effort（可能缺一条，不影响重建）；错误摘要 ≤3（状态）/≤5（历史）条且单条 ≤300 字符；无取消/暂停/异步队列；同一 `dataDir` 多进程各持一份内存状态。详见 `docs/architecture.md` §22.5。

### Added

P4 · 日志与备份导出（Phase 2，2026-12-09）：

* `src/service/log-buffer.ts`：进程内环形缓冲（**500 条 / 256KB**，单条 ≤300 字符，FIFO 丢旧 + `dropped` 可见，深拷贝 `snapshot`、视图 ≤200 条/64KB）；`startService` 的 `info/error` **唯一 tee 点**（缓冲异常不影响原 logger，原 logger 异常照常上抛）；`redactLogText` 覆盖 URL userinfo/`sk-`/`api_key=`/`Authorization` 整段（含 Basic/Digest/短 Bearer）+ 控制字符清洗，**不采集栈**。
* `src/service/diagnostics.ts`：只读诊断门面（`logs`/`fileLog`/`exportConfig`/`backups`/`backupFile`）+ 极窄 `DiagnosticsFs`；日志目录以 `realpath(dataDir)` 为根锚定（符号链接/junction/非目录一律拒绝）、`O_NOFOLLOW` + `fstat` 复核、有界尾读（≤64KB/≤200 行、丢半行）、不存在 200 空且**不创建目录**。
* HTTP（只读、无需 CSRF）：`GET/HEAD /api/logs`（`source=buffer|file`，8 键，`limit` 钳位）；`GET/HEAD /api/settings/export?what=config`（深层脱敏、`attachment`、**不落盘**，不含 `secrets/llm.bin` 与 `ovcli.conf`）；`GET/HEAD /api/settings/backups`（裸数组，倒序、≤200、无 path/内容）；`GET/HEAD /api/settings/backups/download?name=`（原样字节，名单成员 + 路径 + ≤1MiB 守卫）。
* 管理页 `/settings` 的 `#logs` 面板：缓冲日志尾部（刷新/来源口径/`dropped`）、3 个托盘日志文件只读尾部、配置导出下载、备份列表/下载（`<a download>` 直连）、日志/备份**两路独立错误态**与空态；`#status` 提供入口链接。
* 测试：P4 六个文件 **183 例** + 独立测试 **11 例**（真实 `startService`/真实磁盘/坏文件/`node:vm` 真跑错误合并），全量 **1445 / 95 文件**；`npm pack` **162 项 / ≈346173 B**。

### Changed

* 服务启动时把 `info/error` 旁路进环形缓冲并装配只读诊断门面；热应用不重建缓冲；既有 `POST /api/index/rebuild`、14 条控制台路由与 `/nope` 404 形状**逐字不变**。

### Known limits

* P4：旁路日志（HTTP 访问日志、请求级 500、快照降级、MCP 内部、DSH boot）不进缓冲；`level` 是写入通道不是严重度；托盘日志每次启动截断；备份下载为原样字节（可能含连接凭据，页面提示勿外发）；无浏览器自动化；日志/备份文件读取存在极小 `lstat→open/read` 竞态窗口（日志侧已根锚定收窄）；**不做**配置导入与 `<dataDir>` 整包备份/回滚（backlog）。详见 `docs/architecture.md` §23.6。

### Added

工作区代码增强与 `synaptex_answer` 一站解答（2026-12-16，未 bump 版本号）：

* 工作区 → 知识库组映射：`<dataDir>/workspaces.json`（`{version:1, workspaces:[{path,group}]}`，独立文件，不写入 `config.json`、不参与配置导出/备份）；`src/workspace/store.ts`/`settings.ts` 提供读取、校验（绝对路径/规范化/去重/组须为当前 source id/未知字段拒绝）、最长路径段前缀匹配（`mlbb` 不匹配 `mlbb2`）、同目录临时文件 + rename 原子写。
* 接口：`GET/HEAD/PUT /api/settings/workspaces`（PUT 需 CSRF 三条件 + `expectedDigest` 16 位小写 hex 乐观锁；400 字段级 / 409 `ECONFLICT` / 403 / 405 `allow: GET, PUT` / 503 `EUNAVAILABLE`）；`HttpConsoleDeps.workspaces` 为可选门面。
* 设置页：新增第 3 个设置分区「工作区」（位于 OpenViking 源之后；设置弹框共 7 个分区），路径/组表格、组下拉来自当前 source 列表、增删改/刷新/保存、字段级错误、409 自动刷新；只用安全 DOM API、不预渲染映射内容；MCP 分区工具表仅剩 `synaptex_answer`。
* CodeGraph：CLI 定位（`SYNAPTEX_CODEGRAPH_PATH` 优先；Windows 平台包 `node.exe + lib/dist/bin/codegraph.js`，不经 `cmd.exe`）、`status --json`（5s）与过期 `sync`（20s）、过期判定（`pendingChanges` 任一 >0 / `index.reindexRecommended===true` / `index.state` 存在且 !== `complete`，含空串）、仅内存正向缓存、并发单飞、`ensureFresh` 按请求剩余预算、失败清缓存回退 grep、永不 `init`。
* 内嵌 DSH 代码工具（不暴露为 MCP 工具）：`codegraph_search`、`codegraph_read`（>8000 字符截断）、`code_grep`（后端顺序 `rg` → `git grep` → 内置 Node 扫描，跳过 `.git`/`node_modules`/`.codegraph`/`dist`/`build`、符号链接、二进制、>1MiB）；参数校验失败与 CLI 失败区分（前者不清缓存）；工具失败返回 `CODE_TOOL_ERROR` 不抛异常；请求级 workspace 闭包、无 `workspace` 参数；单工具 8s + `ToolState` 额外限额。
* 带 `workspace` 的统一内嵌 DSH 流程：按组映射限定 KB 范围（组 source + 启用 global，内部 `SearchContext.workspaceScope`）；KB 空/低分/degraded/partial 不提前弃权，KB 种子交 DSH；未命中组不查 KB、不注册 KB 工具；六条规则 prompt 要求读取相关代码并在正文内用 workspace 相对路径 + 行范围引用；固定预算（总 12、search 4、expand 2、codegraph_search 4、codegraph_read 4、code_grep 3）与**单一 55s deadline**（从入口起算，覆盖 KB 检索 + CodeGraph status/sync + DSH boot/create/followup/whenIdle）；正文按 `answer.maxAnswerChars`（默认 900）截断；不读 `answer.budget`。
* 装配：`startService` 构造一次 `WorkspaceRuntime`（store + detector + codeGraph + grep）并跨热应用复用（CodeGraph 正向缓存保留）；`createWorkspacesSettings` 复用同一 store；CLI `commandMcp` 与 HTTP `/mcp` 共用同一 `createMcpServer` 契约。
* 测试：新增 12 个测试文件（store/设置 API/导出备份、CodeGraph 检测、代码工具、workspace answer 流程/并发隔离/运行期复用、MCP 工具面、设置页行为、gateway source scope 等）；全量 `npm test` **1587 tests / 1586 pass / 0 fail / 1 skipped**（109 个测试文件，较基线 1566 +21）。真实 CodeGraph 手工冒烟已执行并留证（不纳入自动门禁，见 `docs/architecture.md` §24.9/§24.10）。

### Changed

* **破坏性变更（MCP 工具面 3 → 1）**：`tools/list` 只保留 `synaptex_answer`；`synaptex_search`/`synaptex_expand` 从 MCP 撤下（HTTP `/api/search`、`/api/section`、`/api/answer` 与内嵌 DSH 内部 KB 工具保留，契约不变）；`/api/integration/agents` 的 `server.tools` 与手动接入提示词同步为仅 `synaptex_answer`。
* `synaptex_answer` 新增非必填 `workspace`（项目根绝对路径；非绝对/不存在/不是目录 → `isError`，不进入回答流程；带 `workspace` 时忽略 `mode`/`project`/`scopes`）。
* `synaptex_answer` 正常成功输出由 JSON 结构变为**纯文本答案正文**（单 text block；不传 `workspace` 时把 `answer.points[].text` 以 `\n` 连接，仅非空 points、非 degraded、未弃权且文本非空算产出；带 `workspace` 为 DSH 最终正文，代码引用内联）。
* 内嵌 DSH 不可用/未产出答案（无 LLM key、启动/调用失败、超时、空答案/弃权）是唯一回退：返回 KB 命中 JSON `{query,degraded,results:[...], error?/partial?/sources?}`（沿用原 `synaptex_search` 形状，不含 DSH 提示/代码结果/`toolRefs`/`federation`）；带 `workspace` 未命中组映射 → `results: []` 且不查 KB；非 workspace 回退的 `error` 仅保留 KB 侧错误段（剔除 `fast failed:`/`deep failed:`/`DSH` 段）。
* HTTP `/api/answer` JSON 响应契约保持不变（`src/server/router.ts` 显式白名单序列化，`AnswerResult` 新增的内部 `partial`/`sources` 元数据不外露）。

### Fixed

* F1（2026-12-16 真机冒烟发现）：`code_grep` 的 `git grep` 参数误带 rg 风格 `-s`（git 2.56.1 报 `unknown switch 's'`、exit 129，导致无 `rg` 时恒回退内置扫描）；已删除 `-s`，参数固定为 `git -C <workspace> grep --no-color -n -F -I -C <n> -e <pattern> -- <path>`，`tests/workspace-code-tools.test.ts` 增加完整参数序列严格断言并断言不含 `-s`；真机复验（无 `rg` 的 git 仓库）确认走 `git grep` 且已跟踪文件命中。语义：`git grep` 只覆盖已跟踪文件（无 `rg` 时未跟踪文件不命中）。

### Known limits

* `git grep` 仅覆盖已跟踪文件：无 `rg` 时未跟踪文件不会被 `code_grep` 命中（后端顺序 `rg` →（git 仓库）`git grep` → 内置扫描；非 git 或 `git grep` 失败才用内置扫描，会包含未跟踪文件并跳过排除目录/符号链接/二进制/>1MiB）。
* 真实内嵌 DSH/LLM 带 `workspace` 的完整模型调用、浏览器点击流、CLI stdio 端到端未在自动门禁/无 key 环境执行（待人工/有 key 验收）；无 key 的 MCP 带 `workspace` KB 回退已真实端到端验证。
* CodeGraph CLI 会从工作区路径向上解析到已索引的祖先项目；位于已索引仓库内的临时/子目录工作区可能命中祖先索引（2026-12-16 冒烟观察）。
* `docs/workspace-code-answer-plan.md`（设计依据）当前仍在工作区未入库，是否随本次提交入库由提交阶段裁决；未新建正式验收记录文档。


## 0.1.0 (2026-12-05)

首个正式 M0 版本。

### Added

* 本地章节级 KB 检索网关：OpenViking 候选 → SQLite section 索引 → 词面重排 → section 指针。
* “是否记录”类问题的存在性 gate。
* CLI：`init` / `index` / `graph build` / `check` / `search` / `answer` / `start` / `mcp` / `dsh-check`。
* HTTP API：`/health`、`/api/config`、`/api/index/status`、`/api/search`、`/api/section`、`/api/answer`、`/api/feedback`。
* MCP stdio：`synaptex_search` / `synaptex_answer` / `synaptex_expand`。
* 内嵌 DSH 最小核心（`0.2.2-rc.5`，禁用 HMR），DSH agent 可调用 KB 工具并生成最小答案。
* 最小答案：1~5 条关键点 + citations，fast/deep/auto 模式，tool-call 预算、section 缓存、超时降级、citation 结构校验。
* 实验模块：unit staging / LLM 提纯 / Engram 图（默认关闭）。

### Known limits

* 默认单 KB、单项目。
* 默认 `verifyCitations=false`；strict 模式可把 citation 支持率提到约 93%，但 p95 约 20s。
* 未接记忆工具联邦、项目/global 多库、DSH 会话路由。
* 安装依赖 DSH 最小核心，约 380 个包。
