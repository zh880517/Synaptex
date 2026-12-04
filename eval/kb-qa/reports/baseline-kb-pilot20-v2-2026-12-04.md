# KB QA 评分报告（baseline-kb-5de72c4-pilot20-v2）

- 生成时间：2026-12-04T06:32:11.218Z
- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.pilot.jsonl`（20 条）
- 运行结果：`D:\GitHub\Synaptex\eval\kb-qa\runs\baseline-kb\2026-12-04-5de72c4-pilot20-v2.jsonl`（20 行）
- 截断：k = 5
- 参与打分：20 条（labeled 18，negative 2，unlabeled 0；缺失/无效 0 条，见 §4 警告）

## 0. 粒度与可比性

- **本 run 粒度**：doc（文档级）；doc 行 20，section 行 0；显式声明 20 行，推断 0 行。
- **匹配口径**：doc 按 `uri` 匹配、heading 忽略；section 按 `uri + heading` 精确匹配，kb 结果缺非空 heading 不算命中并告警。
- **可比性**：doc 粒度 run（baseline 口径）只提供 `docRecall@5`；`sectionRecall@5` **不适用**（下表记 —）。与 gateway(section) 对比必须用 `docRecall@5`（文档级）。
- **门槛判定**：§0.2 的 `section recall@5` 门槛只对 section 粒度 run 生效；doc 粒度 run 不能用宽松 uri 匹配冒充章节级指标。

## 1. 总体指标

| 指标 | 值 | n |
| :--- | ---: | ---: |
| **docRecall@5**（expected-only，文档级） | 0.778 | 18 |
| **docRecall@5**（expected+acceptable，文档级） | 0.778 | 18 |
| **docRecall@5**（weighted，文档级） | 0.778 | 18 |
| **sectionRecall@5**（expected-only，章节级） | —（不适用：doc 粒度 run） | 0 |
| **sectionRecall@5**（acceptable-inclusive，章节级） | —（不适用：doc 粒度 run） | 0 |
| MRR（expected 优先，acceptable 兜底） | 0.713 | 18 |
| precision@5（命中 KB 指针 / 返回 KB 指针） | 0.167 | 18 |
| 负样本 FP 率（仅非 degraded） | 100.0%（FP 2） | 2 |
| 负样本 degraded 未计分 | 0 | 2 |
| 延迟 p50 / p95 (ms) | 432.0 / 818.0 | 20 |
| 延迟 mean / max (ms) | 483.9 / 1048.0 | 20 |
| tokens 总和 / 均值 | 0 / 0.0 | 20 |
| source_calls 总和 / 均值 | 20 / 1.0 | 20 |
| degraded 次数 | 0（0.0%） | 20 |
| KB 指针命中 / 返回（labeled 行，precision 分子分母） | 15 / 90 | 18 |

## 2. 按 type 分组

| type | 条数 | docR exp | docR incl | docR w | secR exp | secR incl | MRR | precision@5 | 负FP率 | p50 ms | p95 ms | tokens 总和 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| direct | 3 | 0.667 | 0.667 | 0.667 | — | — | 0.667 | 0.133 | — | 372.0 | 456.0 | 0 |
| constraint | 3 | 1.000 | 1.000 | 1.000 | — | — | 0.833 | 0.200 | — | 457.0 | 1048.0 | 0 |
| troubleshoot | 2 | 0.500 | 0.500 | 0.500 | — | — | 0.500 | 0.100 | — | 432.0 | 513.0 | 0 |
| impact | 2 | 1.000 | 1.000 | 1.000 | — | — | 1.000 | 0.200 | — | 475.0 | 818.0 | 0 |
| synthesis | 2 | 1.000 | 1.000 | 1.000 | — | — | 0.667 | 0.300 | — | 390.0 | 437.0 | 0 |
| compare | 2 | 1.000 | 1.000 | 1.000 | — | — | 1.000 | 0.200 | — | 362.0 | 684.0 | 0 |
| anchor | 2 | 0.500 | 0.500 | 0.500 | — | — | 0.500 | 0.100 | — | 360.0 | 474.0 | 0 |
| negative | 2 | — | — | — | — | — | — | — | 100.0% | 420.0 | 425.0 | 0 |
| ambiguous | 2 | 0.500 | 0.500 | 0.500 | — | — | 0.500 | 0.100 | — | 338.0 | 523.0 | 0 |

## 3. 每 query 明细

| id | type | 粒度 | 判定 | rank | docR exp/incl/w | secR exp/incl | precision@5 | KB命中/返回 | top-5/返回 | latency_ms | tokens | source_calls | degraded |
| :--- | :--- | :--- | :--- | ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| kbq-0001 | direct | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 456.0 | 0 | 1 | no |
| kbq-0002 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 351.0 | 0 | 1 | no |
| kbq-0003 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 372.0 | 0 | 1 | no |
| kbq-0004 | constraint | doc | hit | 2 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 457.0 | 0 | 1 | no |
| kbq-0005 | constraint | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 342.0 | 0 | 1 | no |
| kbq-0006 | constraint | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 1048.0 | 0 | 1 | no |
| kbq-0007 | troubleshoot | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 432.0 | 0 | 1 | no |
| kbq-0008 | troubleshoot | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 513.0 | 0 | 1 | no |
| kbq-0009 | impact | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 475.0 | 0 | 1 | no |
| kbq-0010 | impact | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 818.0 | 0 | 1 | no |
| kbq-0011 | synthesis | doc | hit | 3 | 1.000 / 1.000 / 1.000 | — | 0.400 | 2/5 | 5/5 | 437.0 | 0 | 1 | no |
| kbq-0012 | synthesis | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 390.0 | 0 | 1 | no |
| kbq-0013 | compare | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 362.0 | 0 | 1 | no |
| kbq-0014 | compare | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 684.0 | 0 | 1 | no |
| kbq-0015 | anchor | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 474.0 | 0 | 1 | no |
| kbq-0016 | anchor | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 360.0 | 0 | 1 | no |
| kbq-0017 | negative | doc | FP | — | — | — | — | 0/5 | 5/5 | 425.0 | 0 | 1 | no |
| kbq-0018 | negative | doc | FP | — | — | — | — | 0/5 | 5/5 | 420.0 | 0 | 1 | no |
| kbq-0019 | ambiguous | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 338.0 | 0 | 1 | no |
| kbq-0020 | ambiguous | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 523.0 | 0 | 1 | no |

## 4. 警告

无。

## 5. 口径

- **granularity**：run 每行必须声明 granularity=doc|section。doc：kb 结果按 uri 文档级匹配、heading 忽略；section：kb 结果必须带非空 heading，按 uri+heading 精确匹配，缺 heading 的结果不算命中并告警。未声明时按 kb 结果是否带 heading 推断并告警（仅兼容旧 run）。
- **docRecall**：文档级 recall@k（忽略 heading，所有粒度 run 均可算）：expected-only=top-k 命中至少一个 expected 记 1；expected+acceptable=命中 expected 或 acceptable 记 1；weighted=命中标签的最大权重（expected=1.0，acceptable 取 0.5/0.6/0.8，上限 1.0）。baseline(doc) vs gateway(section) 只可用这一组对比。
- **sectionRecall**：章节级 recall@k（仅 section 粒度 run）：匹配要求 uri+heading 精确相等；expected-only 与 acceptable-inclusive 判定同 docRecall，但只在 section 粒度 run 内计算。doc 粒度 run（如 baseline）不适用。
- **weighted**：weighted recall：每个 query 取命中的 expected/acceptable 标签的最大权重（expected 固定 1.0，acceptable 取标注 0.5/0.6/0.8，缺失默认 0.5），上限 1.0；无命中记 0。acceptable 只提供部分分，不再按满额 recall 计。
- **mrr**：第一个 expected 命中结果的倒数排名均值；无 expected 命中时取第一个 acceptable（兜底）；都未命中记 0；负样本/无标签不计。
- **precision**：precision@k = 命中 KB 指针数 / 返回 KB 指针数（仅 kind=kb；unit/tool 不计入分母；负样本不参与，由 negativeFpRate 考察）；无 KB 指针返回时该 query 记不适用（—）。
- **negativeFp**：仅统计 degraded=false 的负样本：results 非空=FP，空=正确弃权；degraded 的负样本计入 negativeUnscored、不进分母，不算正确弃权。FP 率 = FP / 非 degraded 负样本数。
- **efficiency**：延迟 p50/p95/mean/max（nearest-rank 百分位）、tokens 与 source_calls 求和/均值、degraded 计数；对参与打分的全部 run 行统计。
- **coverage**：run 中缺失结果行或行无效的 query 跳过并告警，不计入指标；报告 meta/overall.counts 给出覆盖数。
