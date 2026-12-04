# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\auto-full80-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 121 / 318 |
| 关键点覆盖率 | 0.391 |
| 返回点精确率 | 0.458 |
| 平均 answer 字符数 | 445.946 |
| 平均 snippet 字符数 | 2933.635 |
| 上下文压缩率 | 84.8% |
| 平均 answer token 估算 | 223.189 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0.313 | 0.392 | 523.75 |
| anchor | 5 | 0.5 | 0.59 | 437.6 |
| compare | 6 | 0.358 | 0.392 | 382.333 |
| constraint | 13 | 0.432 | 0.488 | 399.692 |
| direct | 18 | 0.489 | 0.527 | 423.944 |
| impact | 10 | 0.367 | 0.508 | 503.6 |
| synthesis | 7 | 0.25 | 0.31 | 468.571 |
| troubleshoot | 11 | 0.291 | 0.356 | 480 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 3/4 | 0.50 | 548 |
| kbq-0002 | direct | 3/4 | 0.33 | 146 |
| kbq-0003 | direct | 2/4 | 0.60 | 454 |
| kbq-0004 | constraint | 1/4 | 0.60 | 429 |
| kbq-0005 | constraint | 2/3 | 0.50 | 394 |
| kbq-0006 | constraint | 3/3 | 0.75 | 209 |
| kbq-0007 | troubleshoot | 1/4 | 0.33 | 555 |
| kbq-0008 | troubleshoot | 2/4 | 0.25 | 457 |
| kbq-0009 | impact | 2/3 | 0.50 | 502 |
| kbq-0010 | impact | 2/4 | 0.67 | 523 |
| kbq-0011 | synthesis | 1/4 | 0.40 | 455 |
| kbq-0012 | synthesis | 2/4 | 0.40 | 539 |
| kbq-0013 | compare | 0/4 | 0.00 | 356 |
| kbq-0014 | compare | 3/4 | 0.75 | 520 |
| kbq-0015 | anchor | 2/3 | 0.75 | 297 |
| kbq-0016 | anchor | 1/3 | 0.60 | 449 |
| kbq-0019 | ambiguous | 2/3 | 0.40 | 600 |
| kbq-0020 | ambiguous | 1/3 | 0.50 | 370 |
| kbq-0021 | direct | 0/4 | 0.00 | 430 |
| kbq-0022 | direct | 2/4 | 0.75 | 352 |
| kbq-0023 | direct | 1/4 | 0.40 | 571 |
| kbq-0024 | direct | 0/4 | 0.00 | 406 |
| kbq-0025 | direct | 3/4 | 0.60 | 373 |
| kbq-0026 | direct | 3/4 | 0.80 | 268 |
| kbq-0027 | constraint | 2/5 | 0.60 | 421 |
| kbq-0028 | constraint | 1/5 | 0.25 | 475 |
| kbq-0029 | constraint | 3/5 | 1.00 | 310 |
| kbq-0030 | constraint | 0/5 | 0.00 | 527 |
| kbq-0031 | troubleshoot | 2/4 | 0.75 | 332 |
| kbq-0032 | troubleshoot | 0/4 | 0.25 | 550 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 524 |
| kbq-0034 | troubleshoot | 4/5 | 0.60 | 596 |
| kbq-0035 | impact | 1/5 | 0.25 | 597 |
| kbq-0036 | impact | 0/5 | 0.00 | 509 |
| kbq-0037 | impact | 2/5 | 0.67 | 503 |
| kbq-0038 | synthesis | 2/5 | 0.67 | 299 |
| kbq-0039 | synthesis | 0/5 | 0.20 | 536 |
| kbq-0040 | anchor | 0/5 | 0.00 | 468 |
| kbq-0041 | direct | 5/5 | 1.00 | 467 |
| kbq-0042 | direct | 3/4 | 1.00 | 136 |
| kbq-0043 | direct | 1/5 | 0.25 | 572 |
| kbq-0044 | direct | 3/5 | 1.00 | 591 |
| kbq-0045 | direct | 3/4 | 1.00 | 508 |
| kbq-0046 | direct | 0/5 | 0.20 | 551 |
| kbq-0047 | constraint | 0/4 | 0.00 | 335 |
| kbq-0048 | constraint | 3/5 | 0.80 | 576 |
| kbq-0049 | constraint | 0/4 | 0.00 | 369 |
| kbq-0050 | constraint | 4/5 | 0.75 | 403 |
| kbq-0051 | troubleshoot | 2/5 | 0.40 | 568 |
| kbq-0052 | troubleshoot | 0/5 | 0.50 | 332 |
| kbq-0053 | troubleshoot | 0/5 | 0.00 | 498 |
| kbq-0054 | impact | 3/5 | 0.75 | 536 |
| kbq-0055 | impact | 2/5 | 0.33 | 449 |
| kbq-0056 | impact | 1/5 | 0.67 | 461 |
| kbq-0057 | synthesis | 3/5 | 0.50 | 580 |
| kbq-0058 | synthesis | 0/5 | 0.00 | 429 |
| kbq-0059 | compare | 2/5 | 0.50 | 358 |
| kbq-0060 | anchor | 4/4 | 0.80 | 586 |
| kbq-0061 | direct | 1/4 | 0.25 | 519 |
| kbq-0062 | direct | 4/4 | 0.80 | 204 |
| kbq-0063 | direct | 0/4 | 0.00 | 535 |
| kbq-0064 | constraint | 2/4 | 0.50 | 380 |
| kbq-0065 | constraint | 3/5 | 0.60 | 368 |
| kbq-0066 | troubleshoot | 1/4 | 0.33 | 278 |
| kbq-0067 | troubleshoot | 2/4 | 0.50 | 590 |
| kbq-0068 | impact | 1/5 | 0.50 | 466 |
| kbq-0069 | impact | 2/4 | 0.75 | 490 |
| kbq-0070 | synthesis | 0/4 | 0.00 | 442 |
| kbq-0071 | compare | 1/4 | 0.20 | 453 |
| kbq-0072 | compare | 1/4 | 0.50 | 411 |
| kbq-0073 | compare | 2/4 | 0.40 | 196 |
| kbq-0074 | anchor | 2/4 | 0.80 | 388 |
| kbq-0079 | ambiguous | 1/4 | 0.67 | 545 |
| kbq-0080 | ambiguous | 0/4 | 0.00 | 580 |
