# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\dsh-tools-full80-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 141 / 318 |
| 关键点覆盖率 | 0.455 |
| 返回点精确率 | 0.523 |
| 平均 answer 字符数 | 463.581 |
| 平均 snippet 字符数 | 2933.635 |
| 上下文压缩率 | 84.2% |
| 平均 answer token 估算 | 232.081 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0.313 | 0.375 | 490.5 |
| anchor | 5 | 0.817 | 0.9 | 411 |
| compare | 6 | 0.408 | 0.506 | 435.333 |
| constraint | 13 | 0.501 | 0.485 | 415.462 |
| direct | 18 | 0.597 | 0.687 | 439.389 |
| impact | 10 | 0.392 | 0.478 | 517.5 |
| synthesis | 7 | 0.357 | 0.471 | 524.571 |
| troubleshoot | 11 | 0.2 | 0.265 | 501.727 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 3/4 | 1.00 | 536 |
| kbq-0002 | direct | 2/4 | 0.40 | 360 |
| kbq-0003 | direct | 4/4 | 1.00 | 581 |
| kbq-0004 | constraint | 4/4 | 0.50 | 437 |
| kbq-0005 | constraint | 2/3 | 0.75 | 258 |
| kbq-0006 | constraint | 3/3 | 0.50 | 386 |
| kbq-0007 | troubleshoot | 1/4 | 0.25 | 585 |
| kbq-0008 | troubleshoot | 0/4 | 0.00 | 548 |
| kbq-0009 | impact | 2/3 | 0.25 | 549 |
| kbq-0010 | impact | 2/4 | 0.67 | 493 |
| kbq-0011 | synthesis | 1/4 | 0.33 | 505 |
| kbq-0012 | synthesis | 1/4 | 0.67 | 483 |
| kbq-0013 | compare | 3/4 | 0.75 | 518 |
| kbq-0014 | compare | 2/4 | 0.75 | 458 |
| kbq-0015 | anchor | 2/3 | 1.00 | 171 |
| kbq-0016 | anchor | 2/3 | 0.75 | 432 |
| kbq-0019 | ambiguous | 2/3 | 0.50 | 505 |
| kbq-0020 | ambiguous | 1/3 | 0.50 | 483 |
| kbq-0021 | direct | 3/4 | 0.60 | 553 |
| kbq-0022 | direct | 3/4 | 0.75 | 393 |
| kbq-0023 | direct | 0/4 | 0.20 | 534 |
| kbq-0024 | direct | 2/4 | 1.00 | 438 |
| kbq-0025 | direct | 2/4 | 0.50 | 459 |
| kbq-0026 | direct | 4/4 | 0.80 | 276 |
| kbq-0027 | constraint | 3/5 | 0.50 | 369 |
| kbq-0028 | constraint | 1/5 | 0.25 | 490 |
| kbq-0029 | constraint | 3/5 | 1.00 | 325 |
| kbq-0030 | constraint | 0/5 | 0.00 | 424 |
| kbq-0031 | troubleshoot | 2/4 | 0.67 | 361 |
| kbq-0032 | troubleshoot | 1/4 | 0.25 | 381 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 575 |
| kbq-0034 | troubleshoot | 3/5 | 0.67 | 591 |
| kbq-0035 | impact | 1/5 | 0.33 | 569 |
| kbq-0036 | impact | 1/5 | 0.25 | 431 |
| kbq-0037 | impact | 2/5 | 0.67 | 484 |
| kbq-0038 | synthesis | 3/5 | 0.75 | 489 |
| kbq-0039 | synthesis | 3/5 | 0.60 | 529 |
| kbq-0040 | anchor | 5/5 | 1.00 | 517 |
| kbq-0041 | direct | 5/5 | 0.75 | 560 |
| kbq-0042 | direct | 4/4 | 1.00 | 137 |
| kbq-0043 | direct | 2/5 | 0.67 | 519 |
| kbq-0044 | direct | 3/5 | 1.00 | 478 |
| kbq-0045 | direct | 3/4 | 1.00 | 454 |
| kbq-0046 | direct | 0/5 | 0.25 | 525 |
| kbq-0047 | constraint | 1/4 | 0.33 | 557 |
| kbq-0048 | constraint | 4/5 | 0.80 | 577 |
| kbq-0049 | constraint | 2/4 | 0.40 | 369 |
| kbq-0050 | constraint | 2/5 | 0.60 | 389 |
| kbq-0051 | troubleshoot | 2/5 | 0.50 | 544 |
| kbq-0052 | troubleshoot | 1/5 | 0.25 | 473 |
| kbq-0053 | troubleshoot | 0/5 | 0.00 | 557 |
| kbq-0054 | impact | 1/5 | 0.25 | 576 |
| kbq-0055 | impact | 1/5 | 0.20 | 513 |
| kbq-0056 | impact | 2/5 | 0.67 | 537 |
| kbq-0057 | synthesis | 3/5 | 0.50 | 567 |
| kbq-0058 | synthesis | 1/5 | 0.25 | 583 |
| kbq-0059 | compare | 1/5 | 0.25 | 372 |
| kbq-0060 | anchor | 4/4 | 1.00 | 511 |
| kbq-0061 | direct | 0/4 | 0.25 | 494 |
| kbq-0062 | direct | 4/4 | 0.60 | 260 |
| kbq-0063 | direct | 1/4 | 0.60 | 352 |
| kbq-0064 | constraint | 2/4 | 0.67 | 263 |
| kbq-0065 | constraint | 0/5 | 0.00 | 557 |
| kbq-0066 | troubleshoot | 0/4 | 0.33 | 392 |
| kbq-0067 | troubleshoot | 0/4 | 0.00 | 512 |
| kbq-0068 | impact | 2/5 | 0.75 | 494 |
| kbq-0069 | impact | 3/4 | 0.75 | 529 |
| kbq-0070 | synthesis | 0/4 | 0.20 | 516 |
| kbq-0071 | compare | 0/4 | 0.33 | 449 |
| kbq-0072 | compare | 1/4 | 0.20 | 477 |
| kbq-0073 | compare | 3/4 | 0.75 | 338 |
| kbq-0074 | anchor | 3/4 | 0.75 | 424 |
| kbq-0079 | ambiguous | 1/4 | 0.50 | 382 |
| kbq-0080 | ambiguous | 0/4 | 0.00 | 592 |
