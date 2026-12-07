# Changelog

## Unreleased (M1.1 / M1.1b / M1.2 / M1.3, 2026-12-05 ~ 2026-12-07)

### Added

* citation 启发式校验：`answer.citationCheck=off|heuristic|strict`，默认 heuristic；token 覆盖 + 文件/代码锚点 + 数字一致性；strict 三档（低分丢/高分留/中间 LLM verifier）；`citationMinSupport` / `citationKeepSupport` 可配。
* 通用 answerability 门禁：`answer.answerability=off|heuristic`，默认 heuristic；top1 lexical/score 过低直接弃权，返回 `abstain` 且不标 degraded。
* deep 工具治理：单工具 8s 超时、agent 创建/`whenIdle` 各 15s 上限、同 query search 缓存、search 结果上限 10、degraded 结果不缓存。
* 多跳答案预算：`sectionTextLimit=2400`、`promptCharLimit=40000`、`maxAnswerChars=900`、`multiHopPrompt=true`；prompt 增加多子问题拆分/每条单 section 引用。
* 评测集：`eval/kb-qa/queries.m1.jsonl`（20 非“是否记录”负样本 + 10 多跳/综合）与 `dataset.m1.json`；`answer-score.mjs` 增加 mode/延迟/degraded 指标；新增可见性脚本与 judge 逐点诊断。
* 抽取式 fallback 也做 citation 结构校验，悬空 citation 归零。

### Changed

* `synaptex init` 不再把 `citationCheck` 写进 config，保证旧 `verifyCitations=true` 仍映射 strict。
* citation 默认从“结构校验”升级为“启发式过滤”；strict 不再是全量 LLM 校验，而是三档分流。

### Known limits

* 默认 heuristic citation 约 82.8%（74 点回放）/ 84.6%（M1 30 条，修复后；修复前对照 88.9% 含 1 条 missing）；strict 93.9%、missing 0，平均延迟约 4.6s（可回答题口径）。
* M1.1b 多跳 judge 覆盖 mean 0.57（目标 0.60，未达）；旧 80 judge 0.610→0.582（-0.028）；30 条 m1 全量 p95 8214ms（触发回退条件 #2，Lead 豁免并跟踪）。M1.1c 可选。
* 20 条新负样本答案级 FP 10%（2/20 进入答案生成）。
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
* live 80 条检索回归已于 2026-12-06 跑通（真实旧库迁移 + 真实 OpenViking，80 行 / 0 error / 0 degraded）：docRecall@5 **0.851**（baseline 0.811）、sectionRecall@5 **0.703**（0.622）、p95 **625ms**（955ms）、负样本 FP **0%**（0/6），四项门禁全 PASS。对照的是 2026-12-04 旧 baseline，期间夹有 M1.1 提交与 KB 于 2026-12-05 重新 ingest，+4.0 点不全部归因 M1.2，本门禁只判“不显著回退”。
* 真实旧库（`.tmp/eval-base`，`user_version=0` / 197 docs / 2252 sections）在 live 启动时自动迁移到 v2，计数不变、197 篇全部 `source_id='default'`/`project=''`，`retrieval_log` 1202→1282，未手工重建索引。
* 评测跨项目 `must_not` 标注**未补**。
* 单显式 global source 也乘 `globalWeight=0.9`；“单 source 输出逐字不变”只对旧 project source 成立。
* `globalQuota` 在有成功 project source 时限额；project 成功但 0 命中仍限额，topK=50 时 over-fetch cap 生效，global 密集时可能欠填。
* `AnswerResult` 不携带 `partial` 标志与 `sources`；`partial:true + error` 时已透传 `error`（弃权/空结果/fast/deep 均带，task-9 已修）；`sources` 在 partial/degraded 时含失败 source；超时只 race、不 abort 底层请求。
* 多 source 配置下 `synaptex start` 横幅与 `/health` 仍只报旧 `openviking` 字段、`/api/config` 不含 `defaultProject`。
* HTTP 与 MCP 对 `scopes: []` 口径不同（HTTP 400 / MCP 视为未提供；MCP 对空白 `project` 同样容错）。
* disabled source 的文档保留不 prune，`/api/index/status` 的 `sources` 计数包含它们；CLI 多 source 集成测试未入库。

### Tests / Safety

* 测试临时目录工作区化 + 收紧：新增 `tests/helpers/tmp.ts`，7 个测试文件改用 `makeTempDir` / `cleanupTempDir`；`makeTempDir` / `cleanupTempDir` 现在**只允许 `<repo>/.tmp/tests` 严格之下**（`TEMP_ROOT` 本身也拒绝），`prefix` 做非空/无分隔符/非 `..`/无 NUL 净化，`parent` 必须严格在 `TEMP_ROOT` 之下，运行期临时文件全部落 `.tmp/tests`。
* 路径守卫与拒绝删除用例：`isInsideWorkspace` / `assertInsideWorkspace` 保留为纯判定；`cleanupTempDir` 增加可注入 `TempDirRemover`，回归用例用 spy 断言“对真实用户目录/系统临时目录/仓库内目录**未发起任何删除**”，不再把真实路径交给删除函数；对齐 2026-12-05 误删用户目录事故根因。
* 新增 `scripts/cli-probe.mjs`（`npm run probe:cli`）替代内联 PowerShell 探针：创建/候选/清理三处严格限 `<repo>/.tmp/cli-probe`，`--self-test` 增加对 `<repo>/src` 与探针根本身的拒绝断言且零副作用。新增 `tests/temp-safety.test.ts`：扫描逻辑抽为纯函数 `scanSourceText` 并补正例（危险样本必须报 `文件:行号`、干净样本 0 命中），扩展模式（`$home =`、参数乱序的 `Remove-Item`、`rm -rf ~`、`$env:TEMP`、`process.env.TEMP/HOME`）与扫描范围（`src/tests/scripts/eval/web/profiles`，`.ts/.mjs/.js/.ps1/.sh/.cmd/.bat`）；`initConfig` 用例内隔离 `SYNAPTEX_HOME` 避免写默认数据目录；同步 `AGENTS.md`、`docs/testing-safety.md` 规约并修正夸大表述。

### Added

M1.3 记忆工具只读联邦（2026-12-07，默认关闭）：

* 配置：`memoryTools[]`（`transport: http|mcp`、`url`/`command/args/env`、`targetUri`、`scopeMap`、`timeoutMs`、`quota`、`snippetChars`、`apiKeyEnv` 等）与 `federation.{enabled,maxRefs,perToolLimit,timeoutMs}`；`resolveMemoryTools` / `validateMemoryTools` 派生默认值、非法配置 `loadConfig` fail fast；`synaptex init` 不写新键、旧配置行为不变（`src/types.ts`、`src/config.ts`）。
* 只读适配器：`HttpMemorySource`（`POST /api/v1/search/find`，请求体固定 `read_content:false`，超时用 `AbortController` 真中止，错误映射为源级错误）；`McpMemorySource`（streamable HTTP 或 stdio，懒连接/单 Client 复用/`close()` 幂等，结构化 → 文本 JSON → 人读文本三级容错解析）。
* 联邦合并 + 外层 wrapper：`Federation`（工具间并行、单源 `withTimeout`、`toolId+entryId` 去重保留高分、per-tool quota、总上限 3）与 `FederatedGateway`（默认关闭；KB 完成且可用后才调用记忆工具；记忆源失败只降级 `federation`，不改 KB 三态）。
* 接口：HTTP `POST /api/search` body `federation?`（非布尔 400）、MCP `synaptex_search` 参数 `federation?`、CLI `search --federation/--no-federation`（非法值 exit 2）；响应新增可选 `toolRefs`（≤3 条）与 `federation` 状态；`/api/answer`、`synaptex_answer`、`synaptex_expand` 不接联邦。
* 评测：`eval/kb-qa/adapters/federation-latency.mjs`（零依赖，mock 记忆 HTTP 源）与报告 `eval/kb-qa/reports/federation-latency-2026-12-07.*`；mock 门禁 PASS（30 条：p95 增量 **216.7ms ≤ 300ms**、`resultsIdentical=true`、超时用例 10/10 记录、KB 字段不变）。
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
* live 真实延迟**不设自动门禁**：2026-12-07 手工观测两轮（10 条/轮，OpenViking 0.5.5，真实记忆 find）：首轮 on p95 636ms / `degraded=0`，复跑 on p50 449ms / p95 802ms / `degraded=1`（1 条约 800ms 超时）；真实记忆 find 平时 438~528ms、冷启可 >800ms，默认 800ms 超时可能频繁触发降级（`timeoutMs` 可调）。
* 跨 peer 条目级过滤未做：`scopeMap` 只把 project 收窄到目标根，OpenViking 默认 peer scope=all 时仍可能召回 peer 记忆（残余风险）。
* MCP 记忆结果依赖人读文本解析，OpenViking 升级/代理差异可能导致该源降级（不返回半成品）；HTTP 适配器为首选。跨工具 `score` 不可直接比较，`toolRefs` 只作补充候选（不作 citation）。
* 无独立 DSH 记忆 HTTP API：DSH 记忆即 OpenViking 插件（MCP 代理），真实源走 OpenViking HTTP/MCP。
* mock 评测只覆盖“联邦自身开销”（固定延迟），不覆盖真实 embedding/限流/冷启与 MCP transport 抖动。
* 安全（整体审查 S-1/S-2/S-3 已修，2026-12-07）：`memoryTools[].url` 含 userinfo 凭据（如 `http://user:pass@host`）现在**配置期直接拒绝**（错误只给半脱敏 URL，不回显凭据），请改用 `apiKeyEnv`/`headers`/stdio `env`；运行期 HTTP/MCP 连接与 HTTP 状态错误统一脱敏，`federation.errors` 不含凭据或完整 URL；MCP `scopeMap` 查找改为只认自有键（原型键防御）；CLI 自建 wrapper 路径补 3 例 `spawn` 端到端测试，启动横幅仍不单测。
* 安全口径未完全统一（M1.2 既有）：`openviking.baseUrl`/`sources[].baseUrl` 仍允许 userinfo，其 fetch 错误原文可能进入 `SearchResponse.error`；M1.4 统一处理（本次只覆盖 `memoryTools[]`）。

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
