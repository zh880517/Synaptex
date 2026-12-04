# Changelog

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
