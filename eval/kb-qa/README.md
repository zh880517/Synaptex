# KB QA 评测集（mlbb / mltrunk）

本目录是 `docs/kb-qa-probe-design.md` 的落地：**80 条**查询（pilot 20 + AI 生成 60），覆盖 9 类；global/工具类 KB 暂缓，因为首批只做 mlbb 战斗 KB。

## 文件

* `queries.jsonl`：80 条标注数据（JSONL，一行一条；ID kbq-0001..0080）。
* `queries.pilot.jsonl`：最初的 20 条 pilot 快照。
* `fragments/flow.jsonl` / `config.jsonl` / `show-infra.jsonl`：新增 60 条的来源分片（合并后保留，便于追溯）。
* `kb-manifest.jsonl`：KB 快照清单（205 entries / 197 files / 8 dirs），由 `scripts/kb-manifest.mjs` 生成。
* `dataset.json`：数据集版本、KB 快照 hash、类型配额、评分口径。
* `systems.json`：五套对比系统 + 运行输出契约 + 评分命令。
* `adapters/openviking-baseline.mjs`：baseline-kb 适配器（OpenViking find，文档级 top-k）。
* `adapters/gateway.mjs`：评测用 no-graph 原型（top-20 + section 重排 + 存在性 gate）。
* `adapters/product-gateway.mjs`：启动真实 `synaptex start` 的产品级检索评测适配器。
* `adapters/llm-answer.mjs`：top-K section + LLM 最小答案实验。
* `adapters/product-answer.mjs`：调真实产品 `/api/answer` 的评测适配器。
* `adapters/baseline-answer.mjs`：KB 直接 top-5 文档 + LLM 的对照基线（无网关）。
* `adapters/graph-embedding.mjs`：active units → `text-embedding-3-small` → semantic kNN 图 → 扩散重排实验。
* `answer-score.mjs` / `judge-answers.mjs`：最小答案的 token 覆盖率与 LLM 语义评审。
* `score.mjs`：评分脚本（doc/section 双粒度、recall/MRR/precision/negative FP/延迟）。
* `runs/`：各系统运行结果。
* `reports/`：评分报告（markdown + JSON）。

## 基线结果（2026-12-04，80 条，scorer v2 口径）

运行：`runs/baseline-kb/2026-12-04-5de72c4-full80-v2.jsonl`
报告：`reports/baseline-kb-full80-v2-2026-12-04.md` / `.json`

| 指标 | 值 |
| :--- | ---: |
| docRecall@5（expected-only） | **0.662**（n=74 labeled） |
| docRecall@5（expected+acceptable） | 0.689 |
| docRecall@5（weighted） | 0.677 |
| MRR（expected 优先，acceptable 兜底） | 0.520 |
| precision@5（命中/返回 KB 指针） | 0.160（55/364） |
| 负样本 FP 率（仅非 degraded） | 100.0%（6/6） |
| 负样本 degraded 未计分 | 0 |
| 延迟 p50 / p95 | 439 / 879 ms |
| degraded | 0 |

**口径说明（重要）**：

* baseline 是 **doc 粒度**：结果是文档 `uri`，没有 heading；它只提供 `docRecall@5`，**sectionRecall 不适用**。
* gateway 必须是 **section 粒度**：`kind="kb"` 结果必须带 `heading`，按 `uri + heading` 精确匹配；缺 heading 不算命中并告警。
* 与 baseline 公平对比只能用 **docRecall@5（expected-only）**；章节质量另看 gateway 的 `sectionRecall@5`，不要跨粒度比较。
* acceptable 只给部分分：`weighted` 取命中标签最大权重（expected=1.0，acceptable 0.5/0.6/0.8）。
* 负样本只统计非 `degraded` 行：`results` 非空=FP，空=正确弃权；degraded 不计入分母，避免“超时=正确拒答”。

## gateway-no-graph 结果（2026-12-04，最终 v6）

运行：`runs/gateway-no-graph/2026-12-04-5de72c4-v6.jsonl`
报告：`reports/gateway-no-graph-v6-2026-12-04.md` / `.json`
最终结论：`final-conclusion-2026-12-04.md`

做法：OpenViking `find` 取 top-20（`read_content=true`）→ 按 `##/###` 切 section → 文档分 + 标题/正文词面覆盖重排 → 每篇文档最多 2 个 section → top-5 section 指针；对“KB 是否记录 X”类存在性问题增加 answerability gate（某 section 覆盖问题主体 ≥0.8，否则弃权）。没有 Engram 图、没有记忆工具联邦。

| 指标 | gateway-no-graph v6 | baseline | 门槛 |
| :--- | ---: | ---: | ---: |
| docRecall@5（expected-only） | **0.811** | 0.662 | ≥0.728 |
| sectionRecall@5（expected-only） | **0.622** | 不适用 | ≥0.60 |
| sectionRecall@5（acceptable-inclusive） | 0.703 | 不适用 | 报告 |
| MRR | 0.566 | 0.520 | ≥0.55 |
| top-1 accuracy | 0.459 | 0.419 | 报告 |
| precision@5（命中/返回 KB 指针） | 0.159 | 0.160 | 不作 gate |
| 负样本 FP（仅非 degraded） | **0%（0/6）** | 100%（6/6） | ≤10% |
| p50 / p95 | 498 / 752 ms | 439 / 879 ms | p95 ≤1.2s |
| degraded | 0 | 0 | 0 |

**判定：全部 pilot 门槛通过。**

**结论**：

* 仅“多取候选 + 章节重排 + 存在性验证”就把 docRecall 从 0.662 提到 0.811，sectionRecall 0.622，负样本 FP 0；**本次 pilot 没有证明 Engram 图必要**。
* 收益主要来自“候选 + 章节重排 + answerability”，不是图扩散；按“先证明再实现”，M0 应先做 no-graph 版，Engram 图留作后续研究项。
* existence gate 目前只覆盖“KB 是否记录/支持…”形式；通用无答案拒答仍未实现，0% FP 不能外推。
* 记忆工具联邦未进本轮；先做稳 KB 单源。

## 产品 gateway 验证（2026-12-04）

`adapters/product-gateway.mjs` 启动真实 `synaptex start`（产品代码：索引 + active units + OpenViking 候选 + 章节重排），逐条打 `/api/search`；用于确认产品实现与评测原型一致，并验证 unit rerank。

| 配置 | docRecall@5 | sectionRecall@5 | MRR | p95 |
| :--- | ---: | ---: | ---: | ---: |
| product-base（无 units） | 0.811 | 0.622 | 0.566 | 955ms |
| 108 units，unitWeight=0.03 | 0.824 | 0.635 | 0.573 | 712ms |
| 375 units，unitWeight=0.02/0.03/0.05 | 0.811 | 0.622 | 0.559/0.561/0.550 | — |

* 108 units 的增益只来自 1 条 query（kbq-0056），噪声级；375 units 无 recall 增益且 MRR 略降。
* **结论：unit rerank 当前无稳定收益，产品默认 `gateway.unitWeight=0`（关闭）**；unit 保留在 staging 做质量实验。

## Engram 图验证（2026-12-04）

* 词面图：375 units / 3846 edges；graphWeight=0.02 时 docRecall 0.838，但 sectionRecall 0.595、MRR 0.551。
* embedding 图：`text-embedding-3-small` 建 semantic kNN 边，graphWeight=0.02 时 docRecall 0.851，但 sectionRecall 0.595、MRR 0.537。
* 两者都未超过 base（0.811/0.622/0.566）；结论：**图扩散无检索增益，默认 `graphWeight=0`**。

## 最小答案验证（2026-12-04）

新目标：不是“找不到”，而是给 Agent **最少、最关键的内容**。产品 `/api/answer` 用 top-15 section 生成 1~5 条关键点。

| 方案 | 语义覆盖 | 精确率 | 平均字符 | 约 token | p95 | 负样本空答案 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| KB 直接 top-5 文档 + LLM | 0.320 | 0.910 | 172 | 86 | — | 6/6 |
| 抽取式 answer | 0.288 | 0.443 | 314 | 157 | — | 6/6 |
| 直接 HTTP LLM | 0.623 | 0.955 | 292 | 146 | 9.4s | 6/6 |
| DSH fast（只合成） | 0.616 | 0.910 | 319 | 160 | 2.9s | 6/6 |
| DSH deep（+KB 工具） | **0.764** | **0.926** | 464 | 232 | 15.2s | 6/6 |
| **DSH auto（fast-first，默认）** | 0.610 | 0.873 | 329 | 165 | 6.9s | 6/6 |
| DSH auto + strict citation verifier | 0.562 | 0.828 | 280 | 140 | 20.3s | 6/6 |

* 核心对照：KB 直接 top-5 文档 + LLM 覆盖 0.320，章节网关 + DSH deep 0.764（约 2.4 倍）。
* auto 实测 fast 71 / deep 3；默认快速合成，低置信才进工具深查。
* citation 抽检：默认 **58/74 = 78.4%** 支持、0 缺失；strict verifier 后 **71/76 = 93.4%**，但 p95 20.3s。
* 相比 top-15 section 正文（约 2934 字）压缩约 **89%**。
* 工具预算 6 次 / search 4 / expand 2；超预算返回 `BUDGET_EXCEEDED`；同一 uri+heading 不重复 expand；失败/超时降级到 fast/抽取式；工具权限只保留 KB 工具。

## 通过门槛（scorer v2 口径）

* `docRecall@5`（expected-only）：相对 baseline 0.662 提升 ≥10%（≥0.728）或绝对值 ≥0.85。
* `sectionRecall@5`（expected-only，仅 gateway）：≥0.60。
* MRR：≥0.55（gateway 0.566 已过）。
* `negativeFpRate` ≤10%（仅非 degraded）；no-graph 当前 100%，需 answerability 验证。
* p95 检索延迟 ≤1.2s。
* `precision@5` 只报告、不作 gate（单标签数据上限约 0.2）。

## 常用命令

```powershell
# baseline（默认 80 条 queries.jsonl）
node eval/kb-qa/adapters/openviking-baseline.mjs `
  --out eval/kb-qa/runs/baseline-kb/<date>-<commit>-full80-v2.jsonl

# 评分
node eval/kb-qa/score.mjs `
  --run eval/kb-qa/runs/baseline-kb/<date>-<commit>-full80-v2.jsonl `
  --out eval/kb-qa/reports/<name>.md `
  --json eval/kb-qa/reports/<name>.json

# gateway-no-graph（当前默认参数 = 上面 v3 结果）
node eval/kb-qa/adapters/gateway.mjs --mode no-graph `
  --out eval/kb-qa/runs/gateway-no-graph/<date>-<commit>.jsonl

# 重新生成 KB 快照清单
node eval/kb-qa/scripts/kb-manifest.mjs
```

## 下一步

1. 以 `gateway-no-graph v6` 为基线，进入 **M0 产品化**：章节索引/重排 + answerability + 项目/global 范围。
2. **暂缓 Engram 图**：等更难的多跳探针集显示 sectionRecall/有用率不足时再引入。
3. 记忆工具联邦后置；先做稳 KB 单源。
4. 补通用无答案拒答、人工有用率、bootstrap CI 后再扩验收。

## 约定

* 章节粒度：KB 文档的二级/三级标题；`uri + heading` 唯一；heading 是去掉 `##`/`###` 前缀后的精确文本（保留 `[核心]`、括号内文件名/行号）。
* 负样本：`expected=[]`，`expected_behavior=abstain_or_no_source`。
* 多跳题：`expected` 只放主入口，其余放 `acceptable`。
* 非全量覆盖：expected/acceptable 全部落在 `topics/*.md`（35/54 篇），模块级 `BattleLogic_*.md` 等暂未覆盖；报告中需声明。
