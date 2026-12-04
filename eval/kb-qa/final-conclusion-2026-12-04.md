# KB QA 评测最终结论（2026-12-04）

## 问题

在 mlbb 战斗 KB 上，Synaptex 的“Engram 关联图”是否必要？还是“章节级重排 + 可回答性验证”就足以超过 KB 直接搜索？

## 数据与方法

* 80 条查询（pilot 20 + AI 生成 60，AI 自审；逐条 heading 锚定核验 113/113）。
* KB：`viking://resources/mlbb/battle`；快照 `kb-manifest.jsonl`（205 entries，SHA256 `b63e0926…e00be`）。
* `baseline-kb`：OpenViking `find` doc 粒度 top-5（无 heading）。
* `gateway-no-graph`：OpenViking `find` top-20（`read_content=true`）→ 按 `##/###` 切 section → 文档分 + 标题/正文词面覆盖重排 → 每篇最多 2 个 section → top-5 section 指针；对“KB 是否记录 X”类存在性问题增加 answerability gate（要求某 section 覆盖问题主体 ≥0.8，否则明确弃权）。没有 Engram 图、没有记忆工具联邦。
* 评分：`score.mjs` v2 双粒度口径（doc/section 分开；negative 排除 degraded；acceptable weighted）。

## 结果

| 指标 | baseline | gateway-no-graph v6 | 门槛 | 判定 |
| :--- | ---: | ---: | ---: | :--- |
| docRecall@5（expected-only） | 0.662 | **0.811** | ≥0.728 | PASS |
| sectionRecall@5（expected-only） | —（doc 粒度） | **0.622** | ≥0.60 | PASS |
| sectionRecall@5（acceptable-inclusive） | — | 0.703 | 报告 | — |
| MRR | 0.520 | **0.566** | ≥0.55 | PASS |
| top-1 accuracy | 0.419 | 0.459 | 报告 | — |
| precision@5（KB 指针） | 0.160 | 0.159 | 不作 gate | — |
| 负样本 FP（非 degraded） | 100%（6/6） | **0%（0/6）** | ≤10% | PASS |
| p50 / p95 | 439 / 879 ms | 498 / 752 ms | p95 ≤1.2s | PASS |
| degraded | 0 | 0 | 0 | PASS |

报告：`eval/kb-qa/reports/gateway-no-graph-v6-2026-12-04.md`；运行：`eval/kb-qa/runs/gateway-no-graph/2026-12-04-5de72c4-v6.jsonl`。

## 结论

1. **仅“多取候选 + 章节重排 + 存在性验证”就通过全部 pilot 门槛**：docRecall 0.811（+22.5% 相对基线）、sectionRecall 0.622、MRR 0.566、负样本 FP 0、p95 752ms。
2. **Engram 图在本次 pilot 中没有被证明必要**：baseline→no-graph 的收益主要来自“更多候选 + 章节级重排”，不是图扩散。按“先证明再实现”的原则，不应先建完整 Engram 图。
3. **下一步应做的是产品化 no-graph 版本**：章节索引/重排 + answerability 验证 + 项目/global 范围；Engram 图留作后续研究项，只有当新的多跳/关联型探针集显示 no-graph 在 sectionRecall 或有用率上明显不足时再引入。
4. **记忆工具联邦也未进入本轮**；先把 KB 单源做稳，再接 OpenViking 记忆等工具。

## unit rerank 验证（2026-12-04，产品 HTTP 口径）

在 no-graph 产品实现上，用 LLM 提纯的 active units 给 source section 加权，跑同一 80 条：

| 配置 | docRecall@5 | sectionRecall@5 | MRR | p95 |
| :--- | ---: | ---: | ---: | ---: |
| product-base（无 units） | 0.811 | 0.622 | 0.566 | 955ms |
| 108 units，unitWeight=0.03 | 0.824 | 0.635 | 0.573 | 712ms |
| 375 units，unitWeight=0.02 | 0.811 | 0.622 | 0.559 | 901ms |
| 375 units，unitWeight=0.03 | 0.811 | 0.622 | 0.561 | 682ms |
| 375 units，unitWeight=0.05 | 0.811 | 0.622 | 0.550 | 992ms |

* 108 units 的“提升”只来自 **1 条 query**（kbq-0056），无丢失，属噪声级。
* 扩到 375 units 后无 recall 增益，MRR 还略降。
* **结论：当前 unit 质量/信号方式没有稳定检索增益；默认 `unitWeight=0`（关闭），unit 继续留在 staging 做质量实验。** 不因“有 unit”就启用。

## Engram 图核心验证（2026-12-04）

实现最小图：active unit 为节点，边类型 anchor / lexical / source；图扩散后给 source section 加权。

本轮图：**375 active units / 3846 edges**（anchor 1600、lexical 472、source 1774）。

| graphWeight | docRecall@5 | sectionRecall@5 | MRR | precision@5 |
| ---: | ---: | ---: | ---: | ---: |
| 0（base） | 0.811 | **0.622** | **0.566** | **0.159** |
| lexical 0.02 | **0.838** | 0.595 | 0.551 | 0.149 |
| lexical 0.03 | 0.838 | 0.568 | 0.511 | 0.149 |
| lexical 0.05 | 0.838 | 0.568 | 0.466 | 0.143 |
| lexical 0.15 | 0.811 | 0.324 | 0.247 | 0.092 |
| **embedding 0.02** | **0.851** | 0.595 | 0.537 | 0.146 |
| embedding 0.05 | 0.797 | 0.514 | 0.442 | 0.130 |

* embedding 版用 `text-embedding-3-small`：375 active units + 80 queries 建 semantic kNN 边，再扩散。docRecall 提到 0.851，但 sectionRecall/MRR/precision 仍下降。
* 结论：**无论是词面边还是 embedding 语义边，Engram 图在本次 80 条上都没有检索增益，默认 `graphWeight=0`（关闭）**；图实现保留，等更难的多跳/关联探针集再验证。

## 最小答案验证（2026-12-04，新目标）

用户明确目标不是“找不到”，而是**给 Agent 最少、最关键的内容**，避免长文占上下文。产品新增 `/api/answer`：top-15 section → LLM 生成 1~5 条关键点（带 citations）。

| 方案 | 语义覆盖 | 返回点精确率 | 平均字符 | 约 token | p95 | 负样本空答案 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| KB 直接 top-5 文档 + LLM（无网关） | 0.320 | 0.910 | 172 | 86 | — | 6/6 |
| 抽取式 answer（top5 句子） | 0.288 | 0.443 | 314 | 157 | — | 6/6 |
| 直接 HTTP LLM（top-15 section） | 0.623 | 0.955 | 292 | 146 | 9.4s | 6/6 |
| DSH fast（只合成） | 0.616 | 0.910 | 319 | 160 | 2.9s | 6/6 |
| DSH deep（+KB 工具） | **0.764** | **0.926** | 464 | 232 | 15.2s | 6/6 |
| **DSH auto（fast-first，默认）** | 0.610 | 0.873 | 329 | 165 | 6.9s | 6/6 |
| DSH auto + strict citation verifier | 0.562 | 0.828 | 280 | 140 | 20.3s | 6/6 |

* **核心对照**：KB 直接 top-5 文档 + 同一 LLM 只有覆盖 0.320；章节网关 + DSH deep 到 **0.764**，绝对 +0.444（约 2.4 倍），说明核心增量来自“章节级候选 + DSH 工具查询 + 最小答案”，不是单纯换 LLM。
* auto 实测 fast 71 / deep 3；fast-first 的覆盖 0.610，低于 deep 的 0.764，是当前默认策略的取舍。
* 输出约 329 字，相比 top-15 section 正文（约 2934 字）压缩约 **89%**。
* **citation 抽检**：默认 **58/74 = 78.4%** 被引用 section 支持、0 缺失；strict verifier 后 **71/76 = 93.4%**，但覆盖降到 0.562、p95 升到 20.3s。
* 工具权限已收紧（deny 29 个 base 全局工具，仅保留 KB 工具）；并发 4 请求无串话。
* 结论：**核心方案成立**——相对“KB 直接搜索 + LLM”，章节网关 + DSH 工具把答案覆盖从 0.32 提到 0.764。剩余是策略选择：默认 fast-first 还是 deep，以及 citation 默认校验强度。

## 局限（结论边界）

* 数据集只有 80 条，expected/acceptable 全在 `topics/*.md`（35/54 篇），模块级 `BattleLogic_*.md` 未覆盖；结论仅代表 topics 层。
* existence gate 目前只覆盖“KB 是否记录/支持/覆盖…”这类问题；6 条负样本全部是该形式。更一般的“问题无答案”检测未实现，不能把 0% FP 外推为通用拒答能力。
* precision@5 在单标签数据上理论上限约 0.2，不能作为质量 gate；本轮只看 sectionRecall/MRR。
* 未跑 `gateway-full`（Engram 图）与记忆工具联邦；因此“图无必要”是**在本 pilot 的 gate 下**的结论，不是对图能力的普遍否定。
* 答案有用率/人工盲评、bootstrap CI、duplicate/wrong-project 指标未实现。

## 决策建议

* **进入 M0**：实现 no-graph 检索网关（章节索引 + 重排 + answerability + 项目/global），以本轮 `gateway-no-graph v6` 为基线。
* **暂缓 Engram 图**：不作为 M0/M1 阻塞项；保留设计，等更难的多跳探针集再验证。
* **先接单 KB 源**；记忆工具联邦后置。
