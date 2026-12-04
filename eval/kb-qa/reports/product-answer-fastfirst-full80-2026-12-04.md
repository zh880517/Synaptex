# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\fastfirst-full80-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 99 / 318 |
| 关键点覆盖率 | 0.323 |
| 返回点精确率 | 0.405 |
| 平均 answer 字符数 | 351.703 |
| 平均 snippet 字符数 | 2933.635 |
| 上下文压缩率 | 88.0% |
| 平均 answer token 估算 | 176.122 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0.313 | 0.375 | 484.75 |
| anchor | 5 | 0.367 | 0.6 | 271.8 |
| compare | 6 | 0.367 | 0.458 | 283.833 |
| constraint | 13 | 0.39 | 0.455 | 260.077 |
| direct | 18 | 0.481 | 0.467 | 345.056 |
| impact | 10 | 0.175 | 0.28 | 452.3 |
| synthesis | 7 | 0.121 | 0.221 | 377.857 |
| troubleshoot | 11 | 0.209 | 0.37 | 387.727 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.20 | 509 |
| kbq-0002 | direct | 3/4 | 0.33 | 187 |
| kbq-0003 | direct | 2/4 | 0.40 | 432 |
| kbq-0004 | constraint | 2/4 | 1.00 | 306 |
| kbq-0005 | constraint | 2/3 | 0.67 | 187 |
| kbq-0006 | constraint | 3/3 | 0.50 | 229 |
| kbq-0007 | troubleshoot | 1/4 | 0.40 | 520 |
| kbq-0008 | troubleshoot | 0/4 | 0.00 | 283 |
| kbq-0009 | impact | 0/3 | 0.00 | 333 |
| kbq-0010 | impact | 2/4 | 0.50 | 517 |
| kbq-0011 | synthesis | 0/4 | 0.40 | 437 |
| kbq-0012 | synthesis | 1/4 | 0.25 | 494 |
| kbq-0013 | compare | 2/4 | 1.00 | 180 |
| kbq-0014 | compare | 1/4 | 0.20 | 419 |
| kbq-0015 | anchor | 2/3 | 1.00 | 80 |
| kbq-0016 | anchor | 2/3 | 0.75 | 305 |
| kbq-0019 | ambiguous | 1/3 | 0.50 | 489 |
| kbq-0020 | ambiguous | 2/3 | 0.50 | 379 |
| kbq-0021 | direct | 3/4 | 0.60 | 466 |
| kbq-0022 | direct | 3/4 | 0.75 | 348 |
| kbq-0023 | direct | 3/4 | 0.60 | 437 |
| kbq-0024 | direct | 0/4 | 0.00 | 97 |
| kbq-0025 | direct | 2/4 | 0.40 | 300 |
| kbq-0026 | direct | 4/4 | 0.80 | 276 |
| kbq-0027 | constraint | 2/5 | 0.50 | 288 |
| kbq-0028 | constraint | 1/5 | 0.25 | 203 |
| kbq-0029 | constraint | 1/5 | 0.60 | 326 |
| kbq-0030 | constraint | 0/5 | 0.00 | 219 |
| kbq-0031 | troubleshoot | 1/4 | 1.00 | 181 |
| kbq-0032 | troubleshoot | 0/4 | 0.00 | 415 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 329 |
| kbq-0034 | troubleshoot | 4/5 | 1.00 | 375 |
| kbq-0035 | impact | 0/5 | 0.20 | 528 |
| kbq-0036 | impact | 0/5 | 0.00 | 260 |
| kbq-0037 | impact | 1/5 | 0.25 | 580 |
| kbq-0038 | synthesis | 0/5 | 0.00 | 417 |
| kbq-0039 | synthesis | 2/5 | 0.40 | 311 |
| kbq-0040 | anchor | 0/5 | 0.00 | 321 |
| kbq-0041 | direct | 5/5 | 0.60 | 520 |
| kbq-0042 | direct | 1/4 | 0.67 | 116 |
| kbq-0043 | direct | 0/5 | 0.00 | 534 |
| kbq-0044 | direct | 1/5 | 0.60 | 401 |
| kbq-0045 | direct | 2/4 | 0.80 | 452 |
| kbq-0046 | direct | 1/5 | 0.20 | 412 |
| kbq-0047 | constraint | 0/4 | 0.00 | 411 |
| kbq-0048 | constraint | 4/5 | 0.60 | 355 |
| kbq-0049 | constraint | 0/4 | 0.00 | 215 |
| kbq-0050 | constraint | 3/5 | 0.60 | 172 |
| kbq-0051 | troubleshoot | 3/5 | 0.75 | 452 |
| kbq-0052 | troubleshoot | 2/5 | 0.67 | 220 |
| kbq-0053 | troubleshoot | 0/5 | 0.00 | 569 |
| kbq-0054 | impact | 2/5 | 0.25 | 501 |
| kbq-0055 | impact | 0/5 | 0.00 | 271 |
| kbq-0056 | impact | 0/5 | 0.00 | 454 |
| kbq-0057 | synthesis | 0/5 | 0.25 | 370 |
| kbq-0058 | synthesis | 1/5 | 0.25 | 421 |
| kbq-0059 | compare | 1/5 | 0.25 | 243 |
| kbq-0060 | anchor | 2/4 | 0.75 | 275 |
| kbq-0061 | direct | 1/4 | 0.50 | 300 |
| kbq-0062 | direct | 4/4 | 0.75 | 159 |
| kbq-0063 | direct | 1/4 | 0.20 | 265 |
| kbq-0064 | constraint | 2/4 | 1.00 | 134 |
| kbq-0065 | constraint | 1/5 | 0.20 | 336 |
| kbq-0066 | troubleshoot | 0/4 | 0.00 | 333 |
| kbq-0067 | troubleshoot | 0/4 | 0.25 | 588 |
| kbq-0068 | impact | 2/5 | 0.60 | 525 |
| kbq-0069 | impact | 1/4 | 1.00 | 554 |
| kbq-0070 | synthesis | 0/4 | 0.00 | 195 |
| kbq-0071 | compare | 2/4 | 0.40 | 336 |
| kbq-0072 | compare | 0/4 | 0.40 | 320 |
| kbq-0073 | compare | 3/4 | 0.50 | 205 |
| kbq-0074 | anchor | 0/4 | 0.50 | 378 |
| kbq-0079 | ambiguous | 1/4 | 0.50 | 539 |
| kbq-0080 | ambiguous | 0/4 | 0.00 | 532 |
