# Changelog

## Unreleased (M1.1 / M1.1b, 2026-12-05)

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
