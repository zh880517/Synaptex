# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\answer-llm\pilot20-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 18 |
| 期望关键点 / 覆盖 | 28 / 65 |
| 关键点覆盖率 | 0.444 |
| 返回点精确率 | 0.493 |
| 平均 answer 字符数 | 323.611 |
| 平均 snippet 字符数 | 2960.222 |
| 上下文压缩率 | 89.1% |
| 平均 answer token 估算 | 162.056 |
| 负样本空答案 | 2 / 2 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 2 | 0.667 | 0.5 | 302 |
| anchor | 2 | 0.5 | 0.667 | 170.5 |
| compare | 2 | 0.375 | 0.475 | 383.5 |
| constraint | 3 | 0.806 | 0.778 | 204 |
| direct | 3 | 0.5 | 0.533 | 320.667 |
| impact | 2 | 0.375 | 0.3 | 513.5 |
| synthesis | 2 | 0.125 | 0.225 | 375.5 |
| troubleshoot | 2 | 0 | 0.3 | 380.5 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.00 | 300 |
| kbq-0002 | direct | 3/4 | 1.00 | 73 |
| kbq-0003 | direct | 3/4 | 0.60 | 589 |
| kbq-0004 | constraint | 3/4 | 1.00 | 290 |
| kbq-0005 | constraint | 2/3 | 0.67 | 177 |
| kbq-0006 | constraint | 3/3 | 0.67 | 145 |
| kbq-0007 | troubleshoot | 0/4 | 0.60 | 536 |
| kbq-0008 | troubleshoot | 0/4 | 0.00 | 225 |
| kbq-0009 | impact | 0/3 | 0.00 | 392 |
| kbq-0010 | impact | 3/4 | 0.60 | 635 |
| kbq-0011 | synthesis | 0/4 | 0.25 | 197 |
| kbq-0012 | synthesis | 1/4 | 0.20 | 554 |
| kbq-0013 | compare | 2/4 | 0.75 | 215 |
| kbq-0014 | compare | 1/4 | 0.20 | 552 |
| kbq-0015 | anchor | 2/3 | 1.00 | 93 |
| kbq-0016 | anchor | 1/3 | 0.33 | 248 |
| kbq-0019 | ambiguous | 2/3 | 0.50 | 326 |
| kbq-0020 | ambiguous | 2/3 | 0.50 | 278 |
