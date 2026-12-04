# KB QA 评分报告（product-graph-5de72c4-w030）

- 生成时间：2026-12-04T12:07:49.582Z
- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`（80 条）
- 运行结果：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-graph\2026-12-04-5de72c4-w030.jsonl`（80 行）
- 截断：k = 5
- 参与打分：80 条（labeled 74，negative 6，unlabeled 0；缺失/无效 0 条，见 §4 警告）

## 0. 粒度与可比性

- **本 run 粒度**：section（章节级）；doc 行 0，section 行 80；显式声明 80 行，推断 0 行。
- **匹配口径**：doc 按 `uri` 匹配、heading 忽略；section 按 `uri + heading` 精确匹配，kb 结果缺非空 heading 不算命中并告警。
- **可比性**：section 粒度 run（gateway 口径）同时给出 `sectionRecall@5`（主指标）与 `docRecall@5`（与 baseline 文档级结果对齐用）；与 baseline 对比只看 `docRecall@5`。
- **门槛判定**：§0.2 的 `section recall@5`、`pointer precision@5`、`negative FP`、`p95` 门槛按本 run 自身粒度判定；跨粒度比较只在 docRecall 上进行。

## 1. 总体指标

| 指标 | 值 | n |
| :--- | ---: | ---: |
| **docRecall@5**（expected-only，文档级） | 0.838 | 74 |
| **docRecall@5**（expected+acceptable，文档级） | 0.865 | 74 |
| **docRecall@5**（weighted，文档级） | 0.854 | 74 |
| **sectionRecall@5**（expected-only，章节级） | 0.568 | 74 |
| **sectionRecall@5**（acceptable-inclusive，章节级） | 0.649 | 74 |
| MRR（expected 优先，acceptable 兜底） | 0.511 | 74 |
| precision@5（命中 KB 指针 / 返回 KB 指针） | 0.149 | 74 |
| 负样本 FP 率（仅非 degraded） | 0.0%（FP 0） | 6 |
| 负样本 degraded 未计分 | 0 | 6 |
| 延迟 p50 / p95 (ms) | 528.0 / 734.0 | 80 |
| 延迟 mean / max (ms) | 551.0 / 1107.0 | 80 |
| tokens 总和 / 均值 | 0 / 0.0 | 80 |
| source_calls 总和 / 均值 | 80 / 1.0 | 80 |
| degraded 次数 | 0（0.0%） | 80 |
| KB 指针命中 / 返回（labeled 行，precision 分子分母） | 55 / 370 | 74 |

## 2. 按 type 分组

| type | 条数 | docR exp | docR incl | docR w | secR exp | secR incl | MRR | precision@5 | 负FP率 | p50 ms | p95 ms | tokens 总和 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| direct | 18 | 0.889 | 0.889 | 0.889 | 0.611 | 0.611 | 0.500 | 0.133 | — | 528.0 | 874.0 | 0 |
| constraint | 13 | 0.769 | 0.769 | 0.769 | 0.692 | 0.692 | 0.603 | 0.154 | — | 550.0 | 666.0 | 0 |
| troubleshoot | 11 | 1.000 | 1.000 | 1.000 | 0.364 | 0.455 | 0.258 | 0.091 | — | 501.0 | 674.0 | 0 |
| impact | 10 | 0.800 | 0.800 | 0.800 | 0.600 | 0.600 | 0.383 | 0.120 | — | 549.0 | 734.0 | 0 |
| synthesis | 7 | 0.571 | 0.857 | 0.743 | 0.429 | 0.714 | 0.714 | 0.200 | — | 465.0 | 1107.0 | 0 |
| compare | 6 | 1.000 | 1.000 | 1.000 | 0.667 | 0.833 | 0.750 | 0.233 | — | 469.0 | 591.0 | 0 |
| anchor | 5 | 0.600 | 0.600 | 0.600 | 0.600 | 0.600 | 0.400 | 0.120 | — | 621.0 | 994.0 | 0 |
| negative | 6 | — | — | — | — | — | — | — | 0.0% | 551.0 | 653.0 | 0 |
| ambiguous | 4 | 1.000 | 1.000 | 1.000 | 0.500 | 1.000 | 0.708 | 0.250 | — | 483.0 | 578.0 | 0 |

## 3. 每 query 明细

| id | type | 粒度 | 判定 | rank | docR exp/incl/w | secR exp/incl | precision@5 | KB命中/返回 | top-5/返回 | latency_ms | tokens | source_calls | degraded |
| :--- | :--- | :--- | :--- | ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| kbq-0001 | direct | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 706.0 | 0 | 1 | no |
| kbq-0002 | direct | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 463.0 | 0 | 1 | no |
| kbq-0003 | direct | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 536.0 | 0 | 1 | no |
| kbq-0004 | constraint | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 574.0 | 0 | 1 | no |
| kbq-0005 | constraint | section | hit | 3 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 666.0 | 0 | 1 | no |
| kbq-0006 | constraint | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 427.0 | 0 | 1 | no |
| kbq-0007 | troubleshoot | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 480.0 | 0 | 1 | no |
| kbq-0008 | troubleshoot | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 674.0 | 0 | 1 | no |
| kbq-0009 | impact | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 561.0 | 0 | 1 | no |
| kbq-0010 | impact | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 734.0 | 0 | 1 | no |
| kbq-0011 | synthesis | section | hit | 1 | 0.000 / 1.000 / 0.600 | 0.000 / 1.000 | 0.400 | 2/5 | 5/5 | 465.0 | 0 | 1 | no |
| kbq-0012 | synthesis | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 449.0 | 0 | 1 | no |
| kbq-0013 | compare | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 462.0 | 0 | 1 | no |
| kbq-0014 | compare | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.400 | 2/5 | 5/5 | 515.0 | 0 | 1 | no |
| kbq-0015 | anchor | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 621.0 | 0 | 1 | no |
| kbq-0016 | anchor | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 650.0 | 0 | 1 | no |
| kbq-0017 | negative | section | ok | — | — | — / — | — | 0/0 | 0/0 | 581.0 | 0 | 1 | no |
| kbq-0018 | negative | section | ok | — | — | — / — | — | 0/0 | 0/0 | 551.0 | 0 | 1 | no |
| kbq-0019 | ambiguous | section | hit | 3 | 1.000 / 1.000 / 1.000 | 0.000 / 1.000 | 0.200 | 1/5 | 5/5 | 544.0 | 0 | 1 | no |
| kbq-0020 | ambiguous | section | hit | 1 | 1.000 / 1.000 / 1.000 | 0.000 / 1.000 | 0.200 | 1/5 | 5/5 | 483.0 | 0 | 1 | no |
| kbq-0021 | direct | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 507.0 | 0 | 1 | no |
| kbq-0022 | direct | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 528.0 | 0 | 1 | no |
| kbq-0023 | direct | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 647.0 | 0 | 1 | no |
| kbq-0024 | direct | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 537.0 | 0 | 1 | no |
| kbq-0025 | direct | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 874.0 | 0 | 1 | no |
| kbq-0026 | direct | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 571.0 | 0 | 1 | no |
| kbq-0027 | constraint | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 423.0 | 0 | 1 | no |
| kbq-0028 | constraint | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 561.0 | 0 | 1 | no |
| kbq-0029 | constraint | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 472.0 | 0 | 1 | no |
| kbq-0030 | constraint | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 586.0 | 0 | 1 | no |
| kbq-0031 | troubleshoot | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 416.0 | 0 | 1 | no |
| kbq-0032 | troubleshoot | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 504.0 | 0 | 1 | no |
| kbq-0033 | troubleshoot | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 501.0 | 0 | 1 | no |
| kbq-0034 | troubleshoot | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 564.0 | 0 | 1 | no |
| kbq-0035 | impact | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 515.0 | 0 | 1 | no |
| kbq-0036 | impact | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 440.0 | 0 | 1 | no |
| kbq-0037 | impact | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 556.0 | 0 | 1 | no |
| kbq-0038 | synthesis | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 408.0 | 0 | 1 | no |
| kbq-0039 | synthesis | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 932.0 | 0 | 1 | no |
| kbq-0040 | anchor | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 994.0 | 0 | 1 | no |
| kbq-0041 | direct | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 560.0 | 0 | 1 | no |
| kbq-0042 | direct | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 427.0 | 0 | 1 | no |
| kbq-0043 | direct | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 510.0 | 0 | 1 | no |
| kbq-0044 | direct | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 462.0 | 0 | 1 | no |
| kbq-0045 | direct | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 603.0 | 0 | 1 | no |
| kbq-0046 | direct | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 624.0 | 0 | 1 | no |
| kbq-0047 | constraint | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 496.0 | 0 | 1 | no |
| kbq-0048 | constraint | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 612.0 | 0 | 1 | no |
| kbq-0049 | constraint | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 558.0 | 0 | 1 | no |
| kbq-0050 | constraint | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 397.0 | 0 | 1 | no |
| kbq-0051 | troubleshoot | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 432.0 | 0 | 1 | no |
| kbq-0052 | troubleshoot | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 459.0 | 0 | 1 | no |
| kbq-0053 | troubleshoot | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 603.0 | 0 | 1 | no |
| kbq-0054 | impact | section | hit | 3 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 730.0 | 0 | 1 | no |
| kbq-0055 | impact | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 598.0 | 0 | 1 | no |
| kbq-0056 | impact | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 549.0 | 0 | 1 | no |
| kbq-0057 | synthesis | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.400 | 2/5 | 5/5 | 1107.0 | 0 | 1 | no |
| kbq-0058 | synthesis | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 590.0 | 0 | 1 | no |
| kbq-0059 | compare | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 469.0 | 0 | 1 | no |
| kbq-0060 | anchor | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 454.0 | 0 | 1 | no |
| kbq-0061 | direct | section | miss | — | 1.000 / 1.000 / 1.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 526.0 | 0 | 1 | no |
| kbq-0062 | direct | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 439.0 | 0 | 1 | no |
| kbq-0063 | direct | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.400 | 2/5 | 5/5 | 492.0 | 0 | 1 | no |
| kbq-0064 | constraint | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 515.0 | 0 | 1 | no |
| kbq-0065 | constraint | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.400 | 2/5 | 5/5 | 550.0 | 0 | 1 | no |
| kbq-0066 | troubleshoot | section | hit | 3 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 550.0 | 0 | 1 | no |
| kbq-0067 | troubleshoot | section | hit | 1 | 1.000 / 1.000 / 1.000 | 0.000 / 1.000 | 0.200 | 1/5 | 5/5 | 477.0 | 0 | 1 | no |
| kbq-0068 | impact | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 515.0 | 0 | 1 | no |
| kbq-0069 | impact | section | miss | — | 0.000 / 0.000 / 0.000 | 0.000 / 0.000 | 0.000 | 0/5 | 5/5 | 535.0 | 0 | 1 | no |
| kbq-0070 | synthesis | section | hit | 1 | 0.000 / 1.000 / 0.600 | 0.000 / 1.000 | 0.200 | 1/5 | 5/5 | 436.0 | 0 | 1 | no |
| kbq-0071 | compare | section | hit | 2 | 1.000 / 1.000 / 1.000 | 0.000 / 1.000 | 0.200 | 1/5 | 5/5 | 591.0 | 0 | 1 | no |
| kbq-0072 | compare | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.400 | 2/5 | 5/5 | 487.0 | 0 | 1 | no |
| kbq-0073 | compare | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 404.0 | 0 | 1 | no |
| kbq-0074 | anchor | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 501.0 | 0 | 1 | no |
| kbq-0075 | negative | section | ok | — | — | — / — | — | 0/0 | 0/0 | 441.0 | 0 | 1 | no |
| kbq-0076 | negative | section | ok | — | — | — / — | — | 0/0 | 0/0 | 439.0 | 0 | 1 | no |
| kbq-0077 | negative | section | ok | — | — | — / — | — | 0/0 | 0/0 | 575.0 | 0 | 1 | no |
| kbq-0078 | negative | section | ok | — | — | — / — | — | 0/0 | 0/0 | 653.0 | 0 | 1 | no |
| kbq-0079 | ambiguous | section | hit | 2 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.200 | 1/5 | 5/5 | 457.0 | 0 | 1 | no |
| kbq-0080 | ambiguous | section | hit | 1 | 1.000 / 1.000 / 1.000 | 1.000 / 1.000 | 0.400 | 2/5 | 5/5 | 578.0 | 0 | 1 | no |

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
