# Synaptex 后续开发计划

> 状态：M0 已完成（2026-12-05）；M1.1 完成（有偏差）、M1.1b 部分达成、M1.2 部分完成、M1.3 完成、M1.4 部分完成（发布 blocked，2026-12-07）；本计划覆盖 M1
> 基线：[architecture.md](architecture.md)、`eval/kb-qa/final-conclusion-2026-12-04.md`
> 原则：先补质量与可信度，再扩范围与来源，最后发布；每个里程碑必须有可复跑的验收。

## 1. 起点：M0 已经证明什么

**已证明：**

* 章节级检索有效：80 条 mlbb 探针上 docRecall@5 从 0.662 提到 **0.811**，sectionRecall **0.622**，MRR **0.566**，p95 **752ms**（评测原型；产品 HTTP 955ms）。
* 存在性 gate 对“KB 是否记录…”类问题有效：6 条负样本 FP 从 100% 降到 **0%**。
* 最小答案成立：KB 直接 top-5 + LLM 覆盖 **0.320**；章节网关 + DSH deep **0.764**（约 2.4 倍），输出平均 329 字、比 top-15 section 正文压缩约 89%。
* 工程闭环：47 项测试、MCP 三工具、`npm pack` 干净安装、Node 24 `init/check` 通过。

**尚未解决：**

| 问题 | 现状 | 影响 |
| :--- | :--- | :--- |
| citation 支持率 | 默认 78.4%；strict 93.4% 但 p95 20.3s | 答案可能“像对的”，引用不支撑 |
| auto 质量 | fast-first 覆盖 0.610，低于 deep 0.764 | 简单问题快，但复杂问题可能停在 fast |
| 通用拒答 | 只覆盖“是否记录…”形式 | 0% FP 不能外推到一般无答案问题 |
| 范围 | 单 KB、单项目 | 无法同时服务多个项目/公共知识 |
| 来源 | 只有 KB | 记忆工具里的条目无法参与检索 |
| 发布 | `private: true`，未上 registry | 只能源码/本地 tarball 使用 |

## 2. 目标与路线

**M1 目标：** 让最小答案在**多项目、多来源**下仍然“短、准、可引用”，并具备可发布、可回归的工程形态。

```mermaid
flowchart LR
    A["M1.1 答案质量<br/>citation / 拒答 / 延迟"] --> B["M1.2 多 KB 与范围<br/>project / global + 路由"]
    B --> C["M1.3 记忆工具联邦<br/>只读适配器"]
    C --> D["M1.4 发布与运维<br/>npm / CI / 升级门禁"]
    A -. 可并行 .- B
```

执行顺序：**M1.1 → M1.2 → M1.3 → M1.4**。M1.1 先解决所有接口共用的可信度问题；M1.2 会改 gateway/index 数据模型，放在 M1.3 之前；发布会把前三步的验收固化成门禁。

**里程碑状态（2026-12-07）：**

| 里程碑 | 状态 | 说明 |
| :--- | :--- | :--- |
| M1.1 | 完成（有偏差） | citation heuristic 82.8% 未达 90%、deep 成功率未测、否定词一致性未实现（§3.4） |
| M1.1b | 部分达成 | 多跳 judge 0.57 < 0.60；30 条 p95 8214ms 触发回退条件 #2，Lead 豁免（§3.5） |
| M1.2 | 部分完成 | 代码/接口/单测完成，live 80 条回归四项门禁 PASS（2026-12-06）；第二真实 KB 与跨项目 `must_not` blocked（§4.4） |
| M1.3 | 完成 | 6 任务全完成；独立审查 3 条 should-fix 已修；live 延迟不设自动门禁（§5.5） |
| M1.4 | 部分完成 / 发布 blocked | 6 任务交付：发布面/CI/发布检查/升级门禁/迁移备份/可观测性/文档；publish、CI 首跑、Node 24 本机验证未完成（§6.4） |

## 3. M1.1 答案质量与引用可信度

### 3.1 范围

1. **低成本 citation 校验**：默认路径不再全量调 LLM verifier，而是用确定性启发式判断“答案点是否被引用 section 支持”，只对低支持点做可选 LLM 复核。
2. **通用 answerability**：把“是否记录…”的存在性 gate 扩展为更一般的“检索结果是否足以回答”，并补充混合负样本。
3. **deep 延迟与稳定性**：限制 deep 总时长、单工具时长、重复查询；记录工具调用与模式分布。
4. **答案契约测试**：citation 不存在、空答案、超长、点数超限、非法 JSON 全部有测试。

### 3.2 任务

| # | 任务 | 产出 | 验收 |
| :--- | :--- | :--- | :--- |
| 1 | 实现 point-level citation 启发式检查：答案点与 cited section 的 token 覆盖、文件/符号锚点一致性、数字/否定词一致性 | `src/answer/citation-check.ts`；`AnswerService` 接入 | 对已有 citation 报告复算，能识别大部分不支持点 |
| 2 | 配置化校验强度：`off / heuristic / strict`；保留 `verifyCitations=true` 作为 strict | `types.ts`、`config.ts`、README | 三种模式可切换，默认 heuristic |
| 3 | 只对低支持点调用 LLM verifier；记录 verifier 调用数与耗时 | `citation-verifier.ts`、日志 | 支持率达到 ≥90%，同时 p95 ≤8s |
| 4 | answerability v2：检索分数 + 主体覆盖 + LLM `answerable=false` 组合判据；泛化到非“是否记录”问题 | `src/answer/service.ts`、`gateway` gate | 新增 20 条混合负样本 FP ≤10%；可回答题覆盖不下降 >2 点 |
| 5 | deep 工具治理：单次 search/expand 超时、deep 创建/`whenIdle` 各 15s 上限、同 query 结果复用、结果条数上限 | `dsh-answerer.ts`、`tool-state.ts` | auto p95 ≤8s；deep 成功率 ≥95% |
| 6 | 评测扩展：新增 20 条负样本 + 10 条多跳/综合题；补 answer 指标脚本 | `eval/kb-qa/queries.jsonl`、`answer-score.mjs` | 100+ 条可复跑；报告含模式/延迟/工具调用 |

### 3.3 验收

* citation 支持率（80 条抽检口径）从 78.4% 提到 **≥90%**，citation 缺失保持 **0**；p95 **≤8s**。
* 新增负样本 FP **≤10%**；可回答题语义覆盖不低于当前 auto 的 0.610（目标 0.65+）。
* deep 成功率 ≥95%，auto p95 ≤8s。
* `npm test` 新增 citation/answerability 测试全过。

### 3.4 M1.1 完成情况（2026-12-05）

状态：**已完成代码与评测集，103 项测试全过**。实际结果与目标有多项偏差/未测项，后续按实测口径执行：

| 项 | 目标 | 实测 | 说明 |
| :--- | :--- | :--- | :--- |
| citation heuristic | ≥90% | **82.8% precision / 82.8% recall**（74 点回放） | 单靠词面无法到 90%；默认保留 heuristic、不额外调 LLM |
| citation strict | ≥90% / p95≤8s | **46/49 = 93.9%**，missing 0；平均延迟 **4.6s** | 三档分流；target 达成，延迟留待 M1.2 前复测 |
| answerability | 负样本 FP ≤10% | **18/20 弃权 = FP 10%**；旧 74 正 0 误弃；新 10 多跳 0 误弃 | 阈值 0.045/0.355，按 104 条（20 新负 + 74 旧正 + 10 新多跳）校准 |
| citation 缺失 | 0 | fallback 修复后 **0**（kbq-0106 的 1 条悬空 citation 已修） | 抽取式降级现在也走结构校验 |
| 多跳答案 | 覆盖 0.65+ | LLM judge **0.44~0.53 / precision 0.94~1.0**（10 条，2 轮）；token 口径 0.15~0.23 | 答案能覆盖 2~4/4~5 个要点，但多跳题标签长、词面口径低估 |
| 延迟/模式 | auto p95≤8s | 可回答题 10 条平均 **3.3~3.7s**；fast 7~8 / deep 2~3；degraded 0（可回答题口径） | 有 2 条负样本进入答案生成，答案级 FP 10% |
| 30 条 citation | ≥90% | heuristic **84.6%（修复后；修复前 88.9% 含 1 missing）**；strict **93.9% / missing 0** | strict 可回答题平均 4.6s |
| answerability 实现 | v2（分数 + 主体覆盖 + LLM） | 简化为 **top1 lexical/score 双阈值** | 按 Lead 裁决；无主体覆盖/LLM 判据 |
| deep 成功率 | ≥95% | **未测**（deep 仅 2~3 条；strict run 0 条 deep） | 留待 M1.1b |
| 否定词一致性 | 计划任务 1 | **未实现**（只有 token/锚点/数字） | 留待 M1.1b |
| 旧 80 条覆盖 0.610 | 不低于 0.610 | **未在 M1.1 默认下复测** | 与 30 条跨集不可直接比较 |

**结论**：citation 默认 heuristic 不承诺 90%，90% 目标只在 strict 成立；answerability 按裁决简化为启发式；deep 成功率、否定词一致性、旧 80 条 0.610 基线均未测/未实现，需在 M1.1b 补；多跳答案覆盖不足。建议在 M1.2 前补 **M1.1b（多跳答案质量，0.5~1 天）**：优化 deep prompt 的“按子问题给点”、调 answer_points 粒度、补语义 judge，目标 judge coverage ≥0.60；其余 M1.1 项进入 M1.2 基线。

### 3.5 M1.1b 完成情况（2026-12-05，部分达成）

**改动**：答案输入每 section 预算 900→2400、prompt 总护栏 40000、输出预算 600→900；prompt 增加“多子问题先拆分、每子问题至少 1 点、每条只引用一个 section”的自条件化指令；`buildPrompt`/parse options 可测；评测增加可见性脚本与 judge 逐点诊断。

| 指标 | 结果 | 判定 |
| :--- | :--- | :--- |
| 10 条多跳 LLM judge coverage | 3 轮 0.62 / 0.56 / 0.53，mean **0.57** | 未达 0.60，高于 0.55 底线（较基线 ~0.49 +0.08） |
| 10 条多跳 precision | mean 0.95 | 达成 |
| 30 条 m1 负样本空答案 | 18/20（FP 10%） | 保持 |
| 30 条 m1 citation | 46/50 = 92%，missing 0 | 保持 |
| 旧 80 judge coverage | 0.582（M0 0.610，-0.028） | 高于 0.55 底线，但有取舍 |
| 30 条 m1 延迟 | 可回答题 3.1s；全 30 p50/p95/max = 504/8214/10528ms | p95 >8s，回退条件 #2 触发，Lead 豁免 |
| 测试 | 125/125 | 达成 |

**结论**：M1.1b 部分达成（0.57 vs 0.60），旧 80 -0.028；30 条 p95 8214ms 触发回退条件 #2。Lead 裁决保留 E2 默认（多跳 +0.08 的主要收益），p95 长尾与旧 80 回归列入 M1.1c/M1.2 跟踪；不标“完成”。后续 **M1.1c（可选）**：两遍生成/按子问题独立检索、`judge --details` 逐点诊断、或更强模型；先不做。

## 4. M1.2 多 KB 与项目/global 范围

### 4.1 设计

采用**增量方案**，不先拆多库：

* 配置新增 `sources[]`：`id / baseUrl / kbUri / project / scope / enabled` 与可选 `defaultProject`；缺省时由现有 `openviking` 派生一个 project source，保持向后兼容；同 `(baseUrl,kbUri)` 拒绝重复，非法配置启动 fail fast。
* `index.db` 增加 `source_id`（文档级）与 `project` 映射；迁移用 `PRAGMA user_version=2`，旧库自动补默认 source。
* 索引构建按 source 循环；`deleteMissing` 只在同一 source 内删除，避免多 KB 互相误删。
* Gateway 对启用的 source 并行 `find`，合并候选、按 `uri` 去重；项目条目优先，global 条目权重 ×0.9、配额 ≤2 条。
* 检索/答案接口增加可选 `project` / `scopes`；默认 = 当前项目 + global。没有项目上下文时只查 global。
* MCP `synaptex_search` / `synaptex_answer` schema 与 HTTP `/api/search`、`/api/answer` 均接受 `project` / `scopes`；CLI 对应 `--project` / `--scopes`。

```mermaid
flowchart LR
    Q["query + project/scopes"] --> R["按 scope 选 source"]
    R --> F1["KB A find"]
    R --> F2["KB B find"]
    R --> F3["global find"]
    F1 --> M["合并候选<br/>去重 / 项目优先 / global 配额"]
    F2 --> M
    F3 --> M
    M --> S["rankSections<br/>section 指针"]
```

### 4.2 任务

| # | 任务 | 产出 | 验收 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `sources[]` 配置 + 旧配置迁移；`source_id/project` 写入 index | `config.ts`、`index/store.ts`、`index/build.ts` | 旧 `index.db` 可直接打开并补列 | 完成（A；`tests/sources` 22 例、`index-sources` 13 例） |
| 2 | 多 source 索引：逐个 listFiles/readContent、按 source 删除 | `buildIndex` | 两个 KB 索引总数正确，单 source 删除不误伤 | 完成（A；CLI 多 source 冒烟仅仓库外脚本，未入库） |
| 3 | Gateway 扇出/合并：并行 find、去重、项目优先、global 权重与配额 | `gateway.ts`、`types.ts` | 双 KB 查询可命中各自 section | 完成（B；`tests/gateway-sources` 21 例，fake 双 KB） |
| 4 | 接口透传 `project/scopes`：HTTP、MCP、CLI | `http.ts`、`mcp.ts`、`cli.ts` | 指定 project 只返回该项目 + global | 完成（C；`tests/http`、`http-index`、`mcp`） |
| 5 | 索引状态按 source 展示；检索日志记录 project | `/api/index/status`、`retrieval_log` | 状态/日志可复盘 | 完成（C） |
| 6 | 评测：补 `must_not` 跨项目标注，跑 80 条回归 | `eval/kb-qa/` | 项目串味 0；docRecall 下降 ≤2 点 | **部分完成**：live 80 已跑（2026-12-06，docRecall 0.851 / sectionRecall 0.703 / p95 625ms / 负样本 FP 0%，四项门禁全 PASS）；真实第二 KB 与 must_not 仍 blocked/未补 |

### 4.3 验收

* 两个真实 KB（如 `mlbb/battle` + `dsh_plugins`）可同时索引、检索。
* 指定项目查询不返回其它项目条目；global 条目按配额参与。
* 80 条回归 docRecall 不低于 0.79；p95 ≤1.2s。
* 旧数据目录升级不需要手工重建（或一条 `synaptex index` 自动补全）。

### 4.4 M1.2 完成情况（2026-12-05，2026-12-06 补 live 门禁）

状态：**代码与单测/集成测试完成；live 80 条回归已跑并四项门禁全 PASS（2026-12-06）；真实第二 KB 与评测跨项目 `must_not` 仍 blocked/未补**。基线 commit `1edba1f`，改动仍在工作区未提交；`npm run build` 通过、`npm test` **214/214**（22 个测试文件，M1.2 新增 81 例）。

**已达成：**

| 项 | 结果 | 判定 |
| :--- | :--- | :--- |
| 配置 `sources[]` / `defaultProject` | `resolveSources` 派生旧配置、`validateSources` 校验（id / 同 `(baseUrl,kbUri)` / scope / enabled）、`resolveDefaultProject` 派生与 fail fast；非法配置启动报错 | 完成（`tests/sources.test.ts` 22 例） |
| index.db v2 迁移 | `documents.source_id/project`、`retrieval_log.project/scopes_json`、`user_version=2` 事务迁移、`idx_documents_source`；按 source 的 `deleteMissing`/`touchOwnership`/`deleteSourcesNotIn`/`countsBySource` | 完成（`tests/index-sources.test.ts` 13 例；A 审查另用真实 `user_version=0` 旧库验证迁移） |
| Gateway 多 source | 按 project/scopes 选源、并行 find + 单 source 5s 超时、三态（degraded/partial/ok）、uri 去重（project 优先）、`globalWeight=0.9`、`globalQuota=2`、`over-fetch=min(50, topK*3)` | 完成（`tests/gateway-sources.test.ts` 21 例，fake 双 KB） |
| 接口接线 | HTTP `/api/search`、`/api/answer` 的 `project/scopes` 与 400；`/api/config`、`/api/index/status` 条件 `sources`；MCP schema；CLI `--project/--scopes`；`AnswerService`/`DshAnswerer` 请求级 context 闭包；`retrieval_log` 写 project/scopes | 完成（`tests/http` +5、`http-index` +6、`mcp` +6、`answer` +7、`cli` +1） |
| 兼容 | 单 source 响应/旧 JSON 逐字不变；旧配置派生单 source；旧 4 参 `logRetrieval` 兼容；旧 125 例零回归 | 完成（A/B/C 三段独立审查均 PASS_WITH_MINOR、0 must-fix） |
| live 80 条检索回归 | 真实旧库（`user_version=0` → 启动时自动迁移 v2，197 docs/2252 sections 不变）+ 真实 OpenViking 跑 product-gateway 80 条（80 行 / 0 error / 0 degraded / 41.5s），对照 2026-12-04 baseline：docRecall@5 0.851（0.811，+4.0 点）、sectionRecall@5 0.703（0.622，+8.1 点）、p95 625ms（955ms）、负样本 FP 0%（0/6） | **PASS**（报告 `eval/kb-qa/reports/m1.2-full80-2026-12-06.md`） |
| 门禁 | `npm run build` 通过；`npm test` 214/214（0 fail，22 文件）；`npm run probe:cli` 3/3 | 达成 |

**部分达成 / blocked / 未做：**

| 项 | 现状 | 说明 |
| :--- | :--- | :--- |
| 第二真实 KB | **blocked/partial** | 本机只有 `mlbb/battle`（2026-12-06 复核 `viking://resources` 下仍只有 `mlbb`）；双 source 逻辑用 fake clients 覆盖，不用同 KB 双 project 冒充（M1.2 设计稿 §8） |
| live 80 条回归 | **已完成（2026-12-06）** | 真实旧库迁移 + 真实 OpenViking，四项门禁全 PASS：docRecall@5 0.851（baseline 0.811）、sectionRecall@5 0.703（0.622）、p95 625ms（955ms）、负样本 FP 0%；对照的是 2026-12-04 旧 baseline，期间夹有 M1.1 提交与 KB 重新 ingest，+4.0 点不全部归因 M1.2 |
| 评测跨项目 `must_not` | **未补** | `eval/kb-qa/` 未加多项目标注与回归；第二真实 KB 缺失期间无法做真实跨项目串味验证 |
| C 段独立审查 | **完成**（本轮补做） | HTTP/MCP/CLI/Answer 接线：PASS_WITH_MINOR（0 must-fix / 2 should-fix / 6 nit）；**2 条 should-fix 已处理（task-9 完成）**：CLI `--project/--scopes` 缺值不再吞下一个 flag（exit 2）、`AnswerResult` 在 `partial + error` 时透传 `error`；`tests/cli.test.ts` / `tests/answer.test.ts` 锁定；nit 6 项留 backlog |

**live 门禁取证（2026-12-06）**：工作区旧库副本 `<repo>/.tmp/eval-base`（`user_version=0`，无 `source_id` 列，197 docs / 2252 sections）在真实 `synaptex start` 启动时自动迁移到 `user_version=2`；迁移后计数不变、197 篇全部 `source_id='default'`/`project=''`，`retrieval_log` 1202→1282（80 条 live 请求各 1 行），未手工重建索引。live project/scopes：`--project mltrunk --scopes project "技能施法"` 返回 5 条结果（exit 0），`--project unknown-project --scopes project` 返回 `no source for project/scopes` 错误 JSON（exit 0）。取证与命令见 `eval/kb-qa/README.md`「M1.2 live 门禁（2026-12-06）」与 `.tmp/team/reports/eval-m1.2.md`。

**已知限制与后续跟进**（A/B 审查已记录，不阻塞 M1.2 代码合并）：

* 单显式 global source 也乘 `globalWeight`（0.9），所以“单 source 逐字不变”只对旧 project source 成立；live 回归必须用旧单 project 配置（B 审查 P7/M-6）。
* `globalQuota` 仅在本轮有成功返回的 project source 时施加（B 审查 I-1 已修）；project 成功但 0 命中仍会限额，topK=50 时 over-fetch 不放大，global 密集时可能欠填。
* `AnswerResult` 不携带 `partial` 标志与 `sources`，HTTP `/api/answer` 调用方仍看不到“尝试过哪些 source”；但 `partial:true + error` 时 `error` 已透传（弃权、空结果、fast/deep 正常结果均带，C 审查 SF-2 已修，task-9）。HTTP `scopes: []` 为 400，MCP 视为未提供（`project` 空/空白同样容错，C 审查 N-1）。
* 多 source 配置下 `synaptex start` 横幅与 `/health` 仍只报旧 `openviking` 字段、`/api/config` 不含 `defaultProject`（C 审查 N-6，nit，单 source 旧 JSON 不受影响）。
* 超时只 `Promise.race`、不 abort 底层请求；`sources` 在 partial/degraded 时含失败 source（B 审查 M-2/M-3）。
* disabled source 的文档保留不 prune，`/api/index/status` 的 `sources` 计数含这些文档（A 审查 I2）。
* CLI 多 source `index` 的 prune-on-success / no-prune-on-failure 仅仓库外冒烟，未入库（A 审查 I3）；建议后续固化为 `tests/cli-index.test.ts`。
* 单 source 失败路径输出行序与 M1.1 略有差异、`touchOwnership` 未包事务、超时 0 被兜底为 5000ms 等 Minor 记入 backlog（A/B 审查）。

**结论**：M1.2 的配置/索引/Gateway/接口/上下文接线已完成，单 source 兼容与 214 项测试门禁成立，A/B/C 三段独立审查均 PASS_WITH_MINOR（0 must-fix），C 审查 2 条 should-fix 已处理（task-9）；**live 80 条检索回归已于 2026-12-06 在真实旧库迁移 + 真实 OpenViking 上跑通，四项门禁全部 PASS**。剩余验收项“两个真实 KB 可同时索引检索”（第二真实 KB）与“eval 跨项目 `must_not` 标注”仍 blocked/未补，不能用 fake 双 KB 或同 KB 双 project 冒充，因此 task 6 记**部分完成**，M1.2 整体**部分完成**。下一步：接入第二真实 KB 后按其设计稿 §8 补跑双 KB 检索与 `must_not` 标注。

## 5. M1.3 记忆工具联邦

### 5.1 范围

只读接入其它记忆工具（先 OpenViking 记忆 / DSH 记忆），作为 **toolRef** 参与检索；不写入、不复制正文、不改变 KB 指针的优先级。联邦结果默认只做“补充候选”，答案 citation 仍以 KB 为准。

### 5.2 设计

```text
MemoryToolSource
  id
  search(query, { project?, limit, timeoutMs }): Promise<ToolHit[]>
  get?(entryId): Promise<ToolEntry>          // 后续 expand 用
```

* 适配器：HTTP 或 MCP；配置 `memoryTools[]`（transport/url/command、timeoutMs、scopeMap）。
* 查询时并行调用，单源超时 800ms，失败/超时只降级该源，不影响 KB 检索。
* 结果标准化为 `{ toolId, entryId, title, snippet, score, project }`；按 `toolId+entryId` 去重，最多 3 条。
* `SearchResponse` 增加 `toolRefs`；MCP `synaptex_search` 返回同样字段；`synaptex_expand` 后续支持 toolRef。
* 不实现 Agent 写入工具；不在本项目存记忆正文。

### 5.3 任务

| # | 任务 | 产出 | 验收 |
| :--- | :--- | :--- | :--- |
| 1 | 定义 `MemoryToolSource` 接口与 `toolRefs` 类型 | `types.ts`、`src/sources/` | 类型可被 gateway/HTTP/MCP 复用 |
| 2 | 两个只读适配器（HTTP memory / MCP memory），含超时与错误映射 | `src/sources/*.ts` | mock server 下单源超时不影响整体 |
| 3 | 联邦合并：并行、去重、配额、项目过滤 | `src/federation.ts` | 双源结果无重复、最多 3 条 |
| 4 | 接口透传：HTTP/MCP 返回 toolRefs；`sources` 参数开关 | `http.ts`、`mcp.ts` | 关闭联邦时输出与 M0 一致 |
| 5 | 评测：补 memory-tool mock 与延迟/超时用例 | `eval/kb-qa/`、tests | p95 增量 ≤300ms；超时率有记录 |

### 5.4 验收

* 联邦开启时，KB 结果保持原有排序与质量；toolRefs 只占尾部配额。
* 单源超时 800ms 触发降级，整体 p95 ≤1.5s。
* 无任何写入路径；工具侧删除/变更不会让本地存正文。
* 关闭联邦时，行为与 M0 完全一致。

### 5.5 M1.3 完成情况（2026-12-07）

状态：**6 个任务（T1~T6）全部完成；代码 + 单测/集成测试 + mock 评测门禁 + 文档同步已完成；独立整体审查 PASS_WITH_MINOR（0 must-fix）的 3 条 should-fix 已修复并补测试，改动在工作区未提交，待独立测试复核与 Lead 收口**。基线 commit `2af0938`（M1.2），`npm run build` exit 0、`npm test` **351/351**（27 个测试文件，M1.3 新增 137 例：T1 35 + T2 21 + T3 16 + T4 33 + T5 20 + 审查修复 12；T6 评测脚本不进 `npm test`）。

**任务状态：**

| # | 任务 | 产出 | 状态 |
| :--- | :--- | :--- | :--- |
| T1 | 类型 + 配置 + 超时工具 | `src/types.ts`、`src/config.ts`、`src/sources/timeout.ts`、`tests/memory-config.test.ts` | **完成**（+35 例） |
| T2 | HTTP 记忆适配器（只读、结构化） | `src/sources/http-memory.ts`、`tests/sources-http.test.ts`、`tests/helpers/mock-memory-http.ts` | **完成**（+21 例） |
| T3 | MCP 记忆适配器（url / stdio，容错文本解析） | `src/sources/mcp-memory.ts`、`tests/sources-mcp.test.ts`、`tests/helpers/mock-mcp-server-stdio.ts` | **完成**（+16 例） |
| T4 | 联邦合并 + `FederatedGateway` 外层 wrapper | `src/federation.ts`、`tests/federation.test.ts` | **完成**（+33 例） |
| T5 | HTTP/MCP/CLI 接线 + 请求级开关 + 生命周期 | `src/sources/index.ts`、`src/http.ts`、`src/mcp.ts`、`src/cli.ts`、`tests/federation-wiring.test.ts` | **完成**（+20 例） |
| T6 | mock 延迟/超时评测 + 全量文档同步 | `eval/kb-qa/adapters/federation-latency.mjs`、`eval/kb-qa/reports/federation-latency-2026-12-07.*`、architecture/plan/CHANGELOG/README | **完成**（评测 PASS，文档已同步） |

**已达成：**

| 项 | 结果 | 判定 |
| :--- | :--- | :--- |
| 类型/配置契约 | `memoryTools[]` + `federation.*` 全字段类型（`src/types.ts:220-340`）；`resolveMemoryTools` 派生默认（enabled=false、maxRefs=3、timeoutMs=800）、`validateMemoryTools` fail fast（id 唯一、http/mcp 互斥、范围校验）、`loadConfig` 加载期校验；`init` 不写新键 | 完成（`tests/memory-config.test.ts` 37 例） |
| 两个只读适配器 | HTTP：`POST /api/v1/search/find` 固定 `read_content=false`，超时真 abort（`AbortController`），错误映射到源级；MCP：`url`（streamable HTTP）与 `command/args/env`（stdio）双形态，懒连接/单 Client 复用/close 幂等，结构化→文本 JSON→人读文本三级解析 | 完成（`tests/sources-http.test.ts` 24 例 + `tests/sources-mcp.test.ts` 19 例，含真 HTTP/真子进程/超时真计时） |
| 联邦合并 + wrapper | 工具间并行、单源 `withTimeout`、`toolId+entryId` 去重保留高分、score 降序（同分工具序/entryId）、per-tool quota、总上限 3；KB 失败/空查询/关闭态返回内层**同一对象**；`partial+error` 仍可用 | 完成（`tests/federation.test.ts` 33 例） |
| 接口接线与开关 | HTTP `/api/search` body `federation?`（非布尔 400）；MCP `synaptex_search` 参数 `federation?`；CLI `--federation/--no-federation`（非法 exit 2）；请求显式值 > 配置；`/api/answer`、`synaptex_answer`、`synaptex_expand` 不接联邦；启动横幅仅配置工具时打印 | 完成（`tests/federation-wiring.test.ts` 24 例） |
| 关闭态与 M0 逐字兼容 | 无 `memoryTools` 不装 wrapper；HTTP/MCP 响应整段 JSON 字符串逐字断言、`results` deepEqual、fake 记忆源零调用 | 完成（旧 214 例零回归；新增用例锁定） |
| 只读边界 | 固定 `read_content:false`；snippet 仅 abstract 前 240 字符；不写 `index.db`/`retrieval_log`/用户目录；无写入接口 | 完成（单测断言请求体 + 只发搜索路径） |
| mock 延迟门禁 | 30 条、mock 记忆固定 200ms、每 5 条注入 HTTP 500：off p95 0ms / on p95 216.7ms、**p95 增量 216.7ms ≤300ms**、`resultsIdentical=true`、KB 其它字段不变、`toolRefs` 非空 24/30；独立超时用例（50ms 超时 vs 1000ms 延迟）**10/10 超时**、KB 不变 | **PASS**（`eval/kb-qa/reports/federation-latency-2026-12-07.md`/`.json`） |
| 门禁 | `npm run build` exit 0；`npm test` **351/351**（0 fail，27 文件）；`node scripts/cli-probe.mjs --self-test` OK；`tests/temp-safety.test.ts` 静态扫描 0 命中 | 达成 |

**部分达成 / blocked / 未做：**

| 项 | 现状 | 说明 |
| :--- | :--- | :--- |
| 真实 DSH 记忆端点 | **无独立 HTTP API（blocked/限定）** | 本机取证：DSH 的“记忆”是 `@openviking/dsh-memory-plugin`（MCP 代理指向 `${baseUrl}/mcp`），没有 DSH 原生记忆服务/HTTP API；真实记忆搜索 = OpenViking `POST /api/v1/search/find`（HTTP 适配器首选）或 `/mcp`（MCP 适配器）。因此 M1.3 用 OpenViking 记忆作为真实源，未接“DSH 专属记忆 API”。 |
| live 延迟纳入自动门禁 | **未纳入（有意）** | 真实记忆 find 实测 438~528ms、冷启可 >800ms，远端 embedding 抖动大，不适合 CI 门禁。2026-12-07 手工 live 观测两轮（10 条/轮，OpenViking 0.5.5）：首轮 on p95 636ms、`toolRefs` 10/10、`degraded=0`；复跑 on p50 449ms / p95 802ms、`degraded=1`（1 条约 800ms 超时）。只作发布前人工判断，mock 门禁为验收口径（Q8/Q13）。 |
| 跨 peer / 项目串味 | **条目级未做（残余风险）** | OpenViking 默认 peer scope=all；`scopeMap` 只把 `project → target_uri` 收窄到目标根，不做条目级 peer 过滤；未映射项目且无 `targetUri` 时 skip 该源（不跨项目查）。真实跨 peer 验证需第二真实 KB/多 peer 数据，目前 blocked。 |
| MCP 人读文本格式漂移 | **已知风险，未消除** | 解析失败/条数不一致时该源显式降级（`federation.degraded/errors`），不返回半成品；HTTP 适配器为首选。M1.4 升级门禁建议加“记忆搜索契约探针”。 |
| 答案路径接联邦 | **未做（设计约束）** | `/api/answer`、`synaptex_answer`、`synaptex_expand` 仍只看 KB（Q11）；`toolRef` 展开/`expand` 留给后续。 |
| 默认开关 | **默认关闭** | 无质量评测证明收益前不默认开启（DoD 第 5 条）；配置/请求显式开启。 |

**审查修复（2026-12-07，M1.3 整体审查 PASS_WITH_MINOR：0 must-fix / 3 should-fix）：**

| 项 | 等级 | 修复 | 状态 |
| :--- | :--- | :--- | :--- |
| S-1 URL 凭据/内部地址进入 `federation.errors` | should-fix（安全） | 配置期 `memoryTools[].url`（http/mcp）含 userinfo 一律 `loadConfig`/`resolveMemoryTools` fail fast，错误只给半脱敏 URL；运行期 HTTP/MCP 连接/HTTP 状态错误统一脱敏（userinfo→`***`、http(s) URL 收敛为 origin），网络/URL 构造错误只给稳定类别文案；`docs/architecture.md` §11.2/§11.6/§11.9 已同步 | **已修**（`src/config.ts:273-274,474-486`、`src/sources/http-memory.ts:259-285,308-341`、`src/sources/mcp-memory.ts:254,262,325,568-582`；+8 例：配置拒绝 http/mcp、loadConfig、适配器凭据/非法 URL/错误体脱敏、HTTP 端到端复现） |
| S-2 MCP `scopeMap` 原型链取值 | should-fix（防御性） | `resolveTarget` 改 `Object.hasOwn` + 仅接受非空字符串（与 HTTP 适配器一致），`project=__proto__/constructor/toString` 不命中 → `[]` 零请求 | **已修**（`src/sources/mcp-memory.ts:298-313`；+1 例） |
| S-3 CLI 级联邦端到端测试缺失 | should-fix（验证缺口） | 补 `spawn` CLI search + 进程内 mock OpenViking/记忆 HTTP server 3 例：配置开启 → `toolRefs`/`federation.tried` 且记忆请求 `read_content=false`；`--no-federation` → 零记忆请求且无两键；无 `memoryTools` + `--federation` → 零记忆请求、旧形状 | **已补**（`tests/federation-wiring.test.ts` 第 5 组；启动横幅仍不单测，长驻进程） |

本修复轮新增测试 **+12**（memory-config +2、sources-http +3、sources-mcp +3、federation-wiring +4），全量 `npm test` 339→**351/351**（0 fail），`npm run build` exit 0，`cli-probe --self-test` OK。

**live 手工观测取证（2026-12-07）**：本机 OpenViking `0.5.5`（`http://127.0.0.1:1933`，dev 模式）可用；`--live` 用真实 `HttpMemorySource`（`target_uri=viking://user/default/memories`）+ fake KB 跑 10 条真实 queries，两轮：首轮 on p95 636ms、`resultsIdentical=true`、`toolRefs` 10/10、`degraded=0`；复跑 on p50 449ms / p95 802ms、`toolRefs` 9/10、`degraded=1`（1 条约 800ms 超时）。两轮差异说明真实抖动明显，**不设自动门禁**（数字写入 `.tmp/team/m1.3/t6-eval-live.md`）。

**已知限制与后续跟进**（详见 `docs/architecture.md` §11.9）：

* mock 只验证“联邦自身开销”（串行调用、固定延迟）；不覆盖真实 embedding/限流/冷启、MCP transport 抖动。
* 真实延迟下默认 800ms 超时可能频繁触发 `degraded`，`federation.timeoutMs`/工具级 `timeoutMs` 可调；live 只观测。
* 跨工具 `score` 不可直接比较；`toolRefs` 只作补充候选（≤3 条），不参与 KB 排序与答案 citation。
* 第 5 条验收“整体 p95 ≤1.5s”在 mock 口径下成立（on p95 216.7ms）；真实 live p95 636~802ms 也在 1.5s 内，但**未**作为自动门禁长期跟踪。
* 默认关闭可能出现“实现了但没人用”的风险；README 已给配置示例，M1.4 发布前再决定是否默认开。
* **M1.2 既有 URL 凭据口径未统一**：`openviking.baseUrl`/`sources[].baseUrl` 仍允许 userinfo，其 fetch 错误原文可能进入 `SearchResponse.error`；M1.4 统一安全口径时复用 `assertUrlHasNoCredentials` 或对 `OpenVikingClient` 错误脱敏（M1.3 只覆盖 `memoryTools[]`）。

**结论**：M1.3 的类型/配置、两个只读适配器、联邦合并与 wrapper、HTTP/MCP/CLI 接线与请求级开关、mock 延迟/超时评测与文档同步均已完成；独立整体审查 PASS_WITH_MINOR（0 must-fix）的 3 条 should-fix（S-1 凭据/错误脱敏、S-2 原型键防御、S-3 CLI 端到端测试）已全部修复/补齐；`npm test` **351/351**（0 fail）、mock 门禁 PASS（p95 增量 216.7ms ≤300ms、`resultsIdentical=true`、timeoutsRecorded=10）；真实 OpenViking live 手工观测两轮（p95 636→802ms、`degraded` 0→1），说明真实抖动明显、**不设自动门禁**。剩余为**有意的设计边界/已知残余风险**（答案路径不接、跨 peer 条目级过滤、MCP 文本漂移、live 不设自动门禁），不影响 M1.3 代码合并。下一步：独立测试复核 + Lead 统一收口提交。

## 6. M1.4 发布与运维

### 6.1 范围

* 发布 npm 全局包（先 dry-run + 内网 registry），补 LICENSE/NOTICE/仓库元数据。
* CI：Node 24 上 `npm ci`、`npm test`、`npm pack --dry-run`、干净目录安装冒烟。
* 升级门禁：DSH 升级、KB 大版本、schema 迁移必须跑 80 条检索 + 答案 + citation 回归。
* 可观测性：`/api/stats` 汇总检索量、延迟、degraded、反馈；日志不打印密钥。

### 6.2 任务

| # | 任务 | 产出 | 验收 |
| :--- | :--- | :--- | :--- |
| 1 | 包元数据：`private:false`、license、repository、files 校验 | `package.json`、`LICENSE`、`NOTICE` | `npm pack --dry-run` 清单正确 |
| 2 | GitHub Actions：Node 24 matrix + test + pack + install smoke | `.github/workflows/ci.yml` | PR 必过 |
| 3 | 发布脚本：`prepublishOnly` 构建、版本/CHANGELOG 检查 | `scripts/release.mjs` | 本地 dry-run 可跑 |
| 4 | 升级门禁脚本：读 recorded run 复算分数；live 回归清单 | `eval/kb-qa/gate.mjs` | 门槛不达标退出码非 0 |
| 5 | `/api/stats` + 结构化日志 | `http.ts`、`index/store.ts` | 可查看检索量/延迟/反馈 |
| 6 | 安装/升级/回滚文档 | README、CHANGELOG | 新机器按文档可完成 |

### 6.3 验收

* `npm pack` + 干净目录安装 + `synaptex check` 通过；Node 24 下 `answer` 通过。
* CI 绿色；release dry-run 通过。
* DSH 升级流程有清单：bump → dsh-check → 80 条回归 → citation 抽检 → 发布。
* 数据迁移前自动备份，失败可回滚。

### 6.4 M1.4 完成情况（2026-12-07）

状态：**6 个任务全部交付（T2 为 partial）；文档收口完成；发布（publish）、CI 首跑、Node 24 本机验证仍 blocked/partial**。基线 HEAD `4bfb7a8` + 未提交 M1.4 改动；版本仍 `0.1.0` 未 bump。本机门禁（2026-12-07）：`npm run build` exit 0；`npm test` **370/370**（29 个测试文件）；`node scripts/release.mjs --check`（含 build）exit 0（10 PASS / 2 WARN / 0 SKIP）、`npm run release:check`（`--skip-build` 本地演练）exit 0（9 PASS / 2 WARN / 1 SKIP）、`--dry-run --skip-build` exit 0；`node eval/kb-qa/gate.mjs --report eval/kb-qa/reports/m1.2-full80-2026-12-06.json --baseline eval/kb-qa/reports/product-base-2026-12-04.json` exit 0（4/4 PASS）。

**任务状态：**

| # | 任务 | 产出 | 状态 |
| :--- | :--- | :--- | :--- |
| 1 | 包元数据：`private:false`、license、repository、files 校验 | `package.json`、`LICENSE`、`NOTICE` | **完成**。`license:UNLICENSED`（内部专有）、`repository/homepage/bugs`、`files` 白名单（含 `!dist/tests`）；`npm pack` 137 → **79 项**、约 271KB → 约 152KB 压缩；LICENSE/NOTICE 入库；负面清单断言 39/39（T1 报告） |
| 2 | GitHub Actions：Node 24 matrix + test + pack + install smoke | `.github/workflows/ci.yml` | **partial**。workflow 已落盘（Node 24.x；`npm ci`/build/test/`cli-probe --self-test`/`npm pack --dry-run`/`$RUNNER_TEMP` 安装冒烟；`contents: read`，无 secrets/publish）；本地 YAML+结构校验 43/43、安装冒烟语义模拟 9/9；**Actions 未真跑**、「PR 必过」需 branch protection 设置 |
| 3 | 发布脚本：`prepublishOnly` 构建、版本/CHANGELOG 检查 | `scripts/release.mjs`、`package.json` scripts | **完成**。`--check` 12 项（package.json/semver/private/license/files、LICENSE/NOTICE、CHANGELOG 规则 A/B、pack 清单、git、build），`--dry-run` 只打印步骤；本仓库 `--check --skip-build` exit 0，`--strict` dirty exit 1，8 组负例 fixture 全部 exit 1/2；脚本**不 publish**、不写用户目录 |
| 4 | 升级门禁脚本：读 recorded run 复算分数；live 回归清单 | `eval/kb-qa/gate.mjs`、`eval/kb-qa/README.md` | **完成**。4 项门槛（docRecall@5 ≥ max(0.79, baseline−0.02)、sectionRecall@5 ≥0.60、p95 ≤1200ms、负样本 FPR ≤10%，k=5；degraded 只报告、指标缺失 FAIL）+ `--run`/`--live-checklist`/`--self-test`（28/28）；2026-12-07 真实报告 4/4 PASS exit 0（0.8514 / 0.7027 / 625ms / 0%） |
| 5 | `/api/stats` + 结构化日志 | `src/http.ts`、`src/index/store.ts`、`tests/http-stats.test.ts` | **完成**。`GET /api/stats[?since=]`（检索量/degraded/p50/p95/byProject/byScopes + 反馈 count/negative/withQuery；`since` 支持 Unix ms 与 ISO 8601、含边界；无索引稳定零值）；`/api/search`/`/api/answer` 单行 JSON 日志（stderr，query ≤120 字符、不含密钥）；+11 例；schema 零变更、旧端点 JSON 逐字不变 |
| 6 | 安装/升级/回滚文档 | README、CHANGELOG、architecture、本计划 | **完成**。README「安装 / 升级 / 回滚 / 发布」四节；architecture §14（`/api/stats`、结构化日志、迁移备份、发布/门禁脚本职责）；CHANGELOG M1.4 段；本 §6.4 |

**§6.3 验收逐条对照：**

| 验收条目 | 结果 | 证据 / 说明 |
| :--- | :--- | :--- |
| `npm pack` + 干净目录安装 + `synaptex check` 通过 | **PASS（本机 Node 26 实测，2026-12-07）** | `.tmp/install-pack/synaptex-cli-0.1.0.tgz`（79 项 / 150,192 B，文档收口前）；`.tmp/install-smoke` 干净目录：`npm install --offline` 失败（ENOTCACHED，缓存无 rc 依赖）→ 普通 `npm install <tgz>` exit 0（490 packages，2m，公共 registry）；`node_modules/@synaptex/cli/dist/src/cli.js` 存在；`--help` exit 2 + 用法输出到 stderr；`SYNAPTEX_HOME=<repo>/.tmp/install-smoke-home init` exit 0（仅写该目录 `config.json`）；`SYNAPTEX_HOME=<repo>/.tmp/eval-base node <installed cli> check` **exit 0**（真实 OpenViking：health ok、197 docs/2252 sections、Gateway `degraded=false results=5 latency=552ms`）。证据 `.tmp/team/reports/m1.4-t6.md` |
| Node 24 下 `answer` 通过 | **未验证（partial）** | 开发机 Node v26.13.1；Node 24 由 CI 矩阵覆盖（未真跑）；`/api/answer` 依赖 LLM key，属人工冒烟 |
| CI 绿色 | **未验证（partial/blocked）** | workflow 本地静态+语义校验通过；Actions 首跑需 push；branch protection 需仓库设置 |
| release dry-run 通过 | **PASS** | `node scripts/release.mjs --check`（含 build）exit 0（10 PASS / 2 WARN / 0 SKIP）；`npm run release:check` exit 0（9 PASS / 2 WARN / 1 SKIP）；`--dry-run --skip-build` exit 0（打印 7 步、不 publish）。WARN = Unreleased 未折段、git dirty；SKIP = `--skip-build` |
| DSH 升级流程有清单 | **PASS** | `node eval/kb-qa/gate.mjs --live-checklist`（10 步：确认版本 → bump → build/test → dsh-check → 80 条检索 → 答案与 citation 抽检 → 迁移前备份 → 迁移后核对 → 发布 dry-run → publish）；检索门槛由 `gate.mjs` 自动判 |
| 数据迁移前自动备份，失败可回滚 | **PASS（自动备份）/ 回滚为人工步骤** | `src/index/store.ts`：旧库（`user_version<2` 且已有表）在迁移写入前 WAL checkpoint 后复制 `<db>.bak-<UTC yyyyMMddHHmmss>`（同秒 `-2`…，上限 100）；备份失败不迁移、迁移失败保留备份；7 例测试（含 WAL 未 checkpoint 崩溃恢复、失败不写 schema、同秒序号）。回滚步骤写入 README（停服务 → 复制 bak → 删 `-wal`/`-shm` → check/检索）；未做自动回滚代码（任务边界） |

**已知限制 / 残余风险：**

* **publish 未执行（blocked/人工）**：仓库无内网 registry 地址与凭据；release 脚本与 CI 都明确不 publish，`npm publish` 必须人工在具备凭据的环境执行。版本仍 `0.1.0` 且 CHANGELOG Unreleased 未折段，正式发布前应 bump 版本并整理 CHANGELOG（release check 已 WARN）。
* **CI 未在 GitHub Actions 真跑（partial）**：Node 24/ubuntu 的 `npm ci`、`npm test`、安装冒烟只做过本地静态/语义校验；「PR 必过」需 branch protection 设置。「CI 绿色」在首跑前不能宣称达成。
* **Node 24 未本机验证（partial）**：开发机 Node 26，`/api/answer`、安装冒烟均在 Node 26 上跑；Node 24 差异待 CI 首跑。安装时 npm 会输出 `EBADENGINE` warning（当前 Node 26 ≠ engines 范围）。
* **安装冒烟依赖公共 registry**：`npm install <tgz>` 需拉 `@deepseek-ai/dsh-* 0.2.2-rc.5` 等 rc 依赖（本机离线失败、联网成功）；内网隔离环境需镜像/内网 registry。CI 的 `npm ci` 同依赖。
* **CLI `--help` 契约**：当前无独立 `--help` 子命令，exit 2（用法在 stderr）；CI 断言容忍 0|2、不允许 1。若要求 exit 0 需另开任务改 `src/cli.ts`。
* **迁移备份是文件级快照**：与 db 同目录等大，磁盘不足时启动 fail fast；迁移反复失败会累积多个备份；并发打开同一 v1 旧库时 WAL checkpoint busy 会拒绝启动（宁可不启动也不产出坏备份）。
* **`/api/stats` 无 `created_at` 索引**：`?since=`/分位数在大日志上为全表扫描；`retrieval_log`/`feedback` 只增不减的清理策略不在 M1.4。结构化日志只覆盖 HTTP 入口，CLI `search`/`answer` 未加 JSON 行。
* **安全口径未完全统一（M1.3 遗留）**：`openviking.baseUrl`/`sources[].baseUrl` 仍允许 userinfo，其 fetch 错误原文可能进入 `SearchResponse.error`（M1.3 只覆盖 `memoryTools[]`）。
* **gate 只判检索门槛**：答案质量、citation 支持率、迁移计数是 `--live-checklist` 人工项，脚本无法阻止绕过（仍可手动 publish）。
* **测试/探针安全**：CI 在 GitHub runner 上执行 `cli-probe --self-test`（本地曾被会话 guard 启发式拦截，属环境策略差异）。

**审查修复（2026-12-07，M1.4 整体审查 PASS_WITH_MINOR：0 must-fix / 2 should-fix / 13 nit）：** S-1 release 检查顺序（build 先于 pack，干净 checkout 不再误报 pack 缺 dist）、S-2 CI 补 manifest 断言（`release.mjs --check --skip-build`）已修；高价值 nit 一并处理：byScopes 顺序/去重归一化、release CHANGELOG 规则收紧、pack 禁止面扩展（src/tests/eval/docs/.github/scripts 等）、gate 退出码 README 校正。修复后 `npm test` **370/370**（M1.4 新增 19 例），`release.mjs --check` 10 PASS/2 WARN/0 FAIL，gate `--self-test` 28/28、真实报告 4/4 PASS。

**结论**：M1.4 的发布面（元数据/License/CI/发布检查脚本）、升级门禁、迁移备份、可观测性与安装/升级/回滚/发布文档已交付，并通过本机门禁（build 0、370/370、release check exit 0、gate 4/4 PASS、安装冒烟 + 真实 OpenViking `check` exit 0）；**实际 publish、CI 首跑、Node 24 本机验证仍 blocked/partial**，因此 M1.4 整体记 **部分完成（发布 blocked）**。下一步：Lead 决定 bump 版本并折 CHANGELOG → push 触发 CI 首跑 → 内网 registry 人工 publish → 新机器按 README 安装并 `synaptex check` 复验。

## 7. 实验 backlog（不阻塞 M1）

| 项 | 触发条件 | 做法 | 决策规则 |
| :--- | :--- | :--- | :--- |
| Engram 图 | 新增 30+ 多跳/关联题，no-graph sectionRecall <0.55 或答案覆盖 <0.60 | 复用 `src/graph/`；词面边 + 可选 embedding 边 | 只有 sectionRecall/MRR 同时不降才考虑开启 |
| unit rerank | 提纯质量提升后 | extractor v2（更强校验、锚点、去重） | 至少 +2 点 sectionRecall 且 MRR 不降才开启 |
| embedding 语义召回 | 词面召回在 harder 集明显不足 | 远端 embedding（`text-embedding-3-small`）建向量索引 | 先离线评测，再决定是否进产品 |
| 会话/Agent 路由 | 有多个 DSH 会话/Agent 可选时 | 用查询 embedding 路由到合适会话 | 与本工具“检索网关”定位解耦，单独立项 |
| 答案/查询缓存 | deep p95 仍高 | 规范化 query + TTL 缓存 | 命中率与陈旧率可观测后再默认开 |

## 8. 排期、依赖、风险

### 8.1 排期（单人估算）

| 里程碑 | 估算 | 依赖 |
| :--- | ---: | :--- |
| M1.1 答案质量 | 4~5 天 | 无（可立即开始） |
| M1.2 多 KB/范围 | 5~7 天 | M1.1 的 answerability 接口稳定 |
| M1.3 记忆工具联邦 | 4~6 天 | M1.2 的 source/scope 模型 |
| M1.4 发布与运维 | 2~3 天 | M1.2 完成；M1.3 可后置 |
| **合计** | **约 3~4 周** | |

### 8.2 风险与处理

| 风险 | 影响 | 处理 |
| :--- | :--- | :--- |
| citation 启发式误判 | 误删好答案 / 放过坏引用 | 先离线复算 citation 报告；阈值可配置；strict 仍可兜底 |
| 通用拒答误拒 | 可回答题被弃权 | 负样本与正样本一起评；拒答阈值按类型校准 |
| 多 KB 分数不可比 | 某 KB 霸屏 | 每源配额 + 去重 + 项目优先；用双 KB 回归验证 |
| 联邦源不稳定 | 检索变慢 | 单源 800ms 超时、失败降级、总预算限制 |
| DSH 升级破坏 | answer 不可用 | 精确 pin + 升级门禁 + `dsh-check` |
| npm 包名/权限 | 无法发布 | 先 dry-run/内网 registry；包名与 LICENSE 提前确认 |
| 测试依赖真实服务 | CI 不稳定 | 单测用 fake/mock；live 评测独立脚本，不进 CI |

## 9. Definition of Done

每个里程碑完成需同时满足：

1. 代码合并，`npm test` 全过（新增测试覆盖新行为）。
2. 对应评测脚本可复跑，报告写入 `eval/kb-qa/reports/`。
3. 文档同步：`architecture.md` 的接口/数据模型/默认值、本计划的状态。
4. `git commit` 分段清晰；不提交 `dist/`、DB、`runs/`、`.codegraph/`。
5. 没有新增“默认开启但未证明收益”的实验特性。

## 10. 本计划不做什么

* 不写 KB、不做 KB 质量评估、不分析会话历史。
* 不默认开启 Engram 图或 unit rerank；没有 harder 数据集证据前保持关闭。
* 不做多用户、云端同步、公网服务。
* 不做代码符号索引（交给 CodeGraph/LSP）。
* 不在 M1 内做完整的多库拆分；先用单库 + source/scope 增量方案。
