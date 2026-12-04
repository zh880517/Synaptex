# KB QA 评分报告（baseline-kb-5de72c4-full80-v2）

- 生成时间：2026-12-04T06:32:01.382Z
- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`（80 条）
- 运行结果：`D:\GitHub\Synaptex\eval\kb-qa\runs\baseline-kb\2026-12-04-5de72c4-full80-v2.jsonl`（80 行）
- 截断：k = 5
- 参与打分：80 条（labeled 74，negative 6，unlabeled 0；缺失/无效 0 条，见 §4 警告）

## 0. 粒度与可比性

- **本 run 粒度**：doc（文档级）；doc 行 80，section 行 0；显式声明 80 行，推断 0 行。
- **匹配口径**：doc 按 `uri` 匹配、heading 忽略；section 按 `uri + heading` 精确匹配，kb 结果缺非空 heading 不算命中并告警。
- **可比性**：doc 粒度 run（baseline 口径）只提供 `docRecall@5`；`sectionRecall@5` **不适用**（下表记 —）。与 gateway(section) 对比必须用 `docRecall@5`（文档级）。
- **门槛判定**：§0.2 的 `section recall@5` 门槛只对 section 粒度 run 生效；doc 粒度 run 不能用宽松 uri 匹配冒充章节级指标。

## 1. 总体指标

| 指标 | 值 | n |
| :--- | ---: | ---: |
| **docRecall@5**（expected-only，文档级） | 0.662 | 74 |
| **docRecall@5**（expected+acceptable，文档级） | 0.689 | 74 |
| **docRecall@5**（weighted，文档级） | 0.677 | 74 |
| **sectionRecall@5**（expected-only，章节级） | —（不适用：doc 粒度 run） | 0 |
| **sectionRecall@5**（acceptable-inclusive，章节级） | —（不适用：doc 粒度 run） | 0 |
| MRR（expected 优先，acceptable 兜底） | 0.520 | 74 |
| precision@5（命中 KB 指针 / 返回 KB 指针） | 0.160 | 74 |
| 负样本 FP 率（仅非 degraded） | 100.0%（FP 6） | 6 |
| 负样本 degraded 未计分 | 0 | 6 |
| 延迟 p50 / p95 (ms) | 439.0 / 879.0 | 80 |
| 延迟 mean / max (ms) | 509.0 / 1748.0 | 80 |
| tokens 总和 / 均值 | 0 / 0.0 | 80 |
| source_calls 总和 / 均值 | 80 / 1.0 | 80 |
| degraded 次数 | 0（0.0%） | 80 |
| KB 指针命中 / 返回（labeled 行，precision 分子分母） | 55 / 364 | 74 |

## 2. 按 type 分组

| type | 条数 | docR exp | docR incl | docR w | secR exp | secR incl | MRR | precision@5 | 负FP率 | p50 ms | p95 ms | tokens 总和 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| direct | 18 | 0.611 | 0.667 | 0.639 | — | — | 0.514 | 0.136 | — | 439.0 | 876.0 | 0 |
| constraint | 13 | 0.615 | 0.615 | 0.615 | — | — | 0.500 | 0.185 | — | 481.0 | 1748.0 | 0 |
| troubleshoot | 11 | 0.818 | 0.818 | 0.818 | — | — | 0.617 | 0.164 | — | 433.0 | 828.0 | 0 |
| impact | 10 | 0.600 | 0.600 | 0.600 | — | — | 0.433 | 0.120 | — | 434.0 | 879.0 | 0 |
| synthesis | 7 | 0.571 | 0.714 | 0.657 | — | — | 0.440 | 0.229 | — | 449.0 | 918.0 | 0 |
| compare | 6 | 1.000 | 1.000 | 1.000 | — | — | 0.792 | 0.200 | — | 403.0 | 678.0 | 0 |
| anchor | 5 | 0.400 | 0.400 | 0.400 | — | — | 0.250 | 0.080 | — | 436.0 | 584.0 | 0 |
| negative | 6 | — | — | — | — | — | — | — | 100.0% | 406.0 | 586.0 | 0 |
| ambiguous | 4 | 0.750 | 0.750 | 0.750 | — | — | 0.625 | 0.200 | — | 467.0 | 1060.0 | 0 |

## 3. 每 query 明细

| id | type | 粒度 | 判定 | rank | docR exp/incl/w | secR exp/incl | precision@5 | KB命中/返回 | top-5/返回 | latency_ms | tokens | source_calls | degraded |
| :--- | :--- | :--- | :--- | ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| kbq-0001 | direct | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 617.0 | 0 | 1 | no |
| kbq-0002 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 382.0 | 0 | 1 | no |
| kbq-0003 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 408.0 | 0 | 1 | no |
| kbq-0004 | constraint | doc | hit | 2 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 926.0 | 0 | 1 | no |
| kbq-0005 | constraint | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 536.0 | 0 | 1 | no |
| kbq-0006 | constraint | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 432.0 | 0 | 1 | no |
| kbq-0007 | troubleshoot | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 828.0 | 0 | 1 | no |
| kbq-0008 | troubleshoot | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 481.0 | 0 | 1 | no |
| kbq-0009 | impact | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 609.0 | 0 | 1 | no |
| kbq-0010 | impact | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 383.0 | 0 | 1 | no |
| kbq-0011 | synthesis | doc | hit | 3 | 1.000 / 1.000 / 1.000 | — | 0.400 | 2/5 | 5/5 | 449.0 | 0 | 1 | no |
| kbq-0012 | synthesis | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 454.0 | 0 | 1 | no |
| kbq-0013 | compare | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 403.0 | 0 | 1 | no |
| kbq-0014 | compare | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 387.0 | 0 | 1 | no |
| kbq-0015 | anchor | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 584.0 | 0 | 1 | no |
| kbq-0016 | anchor | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 467.0 | 0 | 1 | no |
| kbq-0017 | negative | doc | FP | — | — | — | — | 0/5 | 5/5 | 447.0 | 0 | 1 | no |
| kbq-0018 | negative | doc | FP | — | — | — | — | 0/5 | 5/5 | 438.0 | 0 | 1 | no |
| kbq-0019 | ambiguous | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 467.0 | 0 | 1 | no |
| kbq-0020 | ambiguous | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 430.0 | 0 | 1 | no |
| kbq-0021 | direct | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 445.0 | 0 | 1 | no |
| kbq-0022 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 876.0 | 0 | 1 | no |
| kbq-0023 | direct | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 405.0 | 0 | 1 | no |
| kbq-0024 | direct | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 352.0 | 0 | 1 | no |
| kbq-0025 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 514.0 | 0 | 1 | no |
| kbq-0026 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 400.0 | 0 | 1 | no |
| kbq-0027 | constraint | doc | hit | 2 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 329.0 | 0 | 1 | no |
| kbq-0028 | constraint | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 1.000 | 1/1 | 1/1 | 651.0 | 0 | 1 | no |
| kbq-0029 | constraint | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 1748.0 | 0 | 1 | no |
| kbq-0030 | constraint | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/4 | 4/4 | 481.0 | 0 | 1 | no |
| kbq-0031 | troubleshoot | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 433.0 | 0 | 1 | no |
| kbq-0032 | troubleshoot | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 387.0 | 0 | 1 | no |
| kbq-0033 | troubleshoot | doc | hit | 4 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 349.0 | 0 | 1 | no |
| kbq-0034 | troubleshoot | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 391.0 | 0 | 1 | no |
| kbq-0035 | impact | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 481.0 | 0 | 1 | no |
| kbq-0036 | impact | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 434.0 | 0 | 1 | no |
| kbq-0037 | impact | doc | hit | 2 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 434.0 | 0 | 1 | no |
| kbq-0038 | synthesis | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 918.0 | 0 | 1 | no |
| kbq-0039 | synthesis | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.400 | 2/5 | 5/5 | 364.0 | 0 | 1 | no |
| kbq-0040 | anchor | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 436.0 | 0 | 1 | no |
| kbq-0041 | direct | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 574.0 | 0 | 1 | no |
| kbq-0042 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.250 | 1/4 | 4/4 | 406.0 | 0 | 1 | no |
| kbq-0043 | direct | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 817.0 | 0 | 1 | no |
| kbq-0044 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 507.0 | 0 | 1 | no |
| kbq-0045 | direct | doc | hit | 3 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 368.0 | 0 | 1 | no |
| kbq-0046 | direct | doc | hit | 3 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 329.0 | 0 | 1 | no |
| kbq-0047 | constraint | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 474.0 | 0 | 1 | no |
| kbq-0048 | constraint | doc | hit | 2 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 453.0 | 0 | 1 | no |
| kbq-0049 | constraint | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 524.0 | 0 | 1 | no |
| kbq-0050 | constraint | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 554.0 | 0 | 1 | no |
| kbq-0051 | troubleshoot | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 472.0 | 0 | 1 | no |
| kbq-0052 | troubleshoot | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 417.0 | 0 | 1 | no |
| kbq-0053 | troubleshoot | doc | hit | 3 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 675.0 | 0 | 1 | no |
| kbq-0054 | impact | doc | hit | 3 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 879.0 | 0 | 1 | no |
| kbq-0055 | impact | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 370.0 | 0 | 1 | no |
| kbq-0056 | impact | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 388.0 | 0 | 1 | no |
| kbq-0057 | synthesis | doc | hit | 2 | 1.000 / 1.000 / 1.000 | — | 0.400 | 2/5 | 5/5 | 368.0 | 0 | 1 | no |
| kbq-0058 | synthesis | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 471.0 | 0 | 1 | no |
| kbq-0059 | compare | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 437.0 | 0 | 1 | no |
| kbq-0060 | anchor | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 432.0 | 0 | 1 | no |
| kbq-0061 | direct | doc | hit | 3 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 439.0 | 0 | 1 | no |
| kbq-0062 | direct | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 723.0 | 0 | 1 | no |
| kbq-0063 | direct | doc | hit | 4 | 0.000 / 1.000 / 0.500 | — | 0.200 | 1/5 | 5/5 | 531.0 | 0 | 1 | no |
| kbq-0064 | constraint | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 398.0 | 0 | 1 | no |
| kbq-0065 | constraint | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 395.0 | 0 | 1 | no |
| kbq-0066 | troubleshoot | doc | hit | 5 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 550.0 | 0 | 1 | no |
| kbq-0067 | troubleshoot | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 393.0 | 0 | 1 | no |
| kbq-0068 | impact | doc | hit | 2 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 389.0 | 0 | 1 | no |
| kbq-0069 | impact | doc | miss | — | 0.000 / 0.000 / 0.000 | — | 0.000 | 0/5 | 5/5 | 444.0 | 0 | 1 | no |
| kbq-0070 | synthesis | doc | hit | 4 | 0.000 / 1.000 / 0.600 | — | 0.200 | 1/5 | 5/5 | 372.0 | 0 | 1 | no |
| kbq-0071 | compare | doc | hit | 4 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 504.0 | 0 | 1 | no |
| kbq-0072 | compare | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 361.0 | 0 | 1 | no |
| kbq-0073 | compare | doc | hit | 2 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 678.0 | 0 | 1 | no |
| kbq-0074 | anchor | doc | hit | 4 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 384.0 | 0 | 1 | no |
| kbq-0075 | negative | doc | FP | — | — | — | — | 0/4 | 4/4 | 343.0 | 0 | 1 | no |
| kbq-0076 | negative | doc | FP | — | — | — | — | 0/5 | 5/5 | 586.0 | 0 | 1 | no |
| kbq-0077 | negative | doc | FP | — | — | — | — | 0/2 | 2/2 | 349.0 | 0 | 1 | no |
| kbq-0078 | negative | doc | FP | — | — | — | — | 0/4 | 4/4 | 406.0 | 0 | 1 | no |
| kbq-0079 | ambiguous | doc | hit | 1 | 1.000 / 1.000 / 1.000 | — | 0.200 | 1/5 | 5/5 | 543.0 | 0 | 1 | no |
| kbq-0080 | ambiguous | doc | hit | 2 | 1.000 / 1.000 / 1.000 | — | 0.400 | 2/5 | 5/5 | 1060.0 | 0 | 1 | no |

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
