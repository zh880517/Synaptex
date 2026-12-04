# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\dsh-tools-full80-2026-12-04.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 239/318（0.764） |
| 返回点精确率 | 0.926 |
| 平均 answer 字符 | 463.581 |
| 平均 answer token 估算 | 232.081 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 3/4 | 1.00 | 536 |
| kbq-0002 | direct | 2/4 | 0.60 | 360 |
| kbq-0003 | direct | 4/4 | 1.00 | 581 |
| kbq-0004 | constraint | 4/4 | 0.75 | 437 |
| kbq-0005 | constraint | 3/3 | 1.00 | 258 |
| kbq-0006 | constraint | 3/3 | 0.75 | 386 |
| kbq-0007 | troubleshoot | 3/4 | 1.00 | 585 |
| kbq-0008 | troubleshoot | 3/4 | 1.00 | 548 |
| kbq-0009 | impact | 3/3 | 1.00 | 549 |
| kbq-0010 | impact | 2/4 | 1.00 | 493 |
| kbq-0011 | synthesis | 3/4 | 1.00 | 505 |
| kbq-0012 | synthesis | 2/4 | 1.00 | 483 |
| kbq-0013 | compare | 4/4 | 0.75 | 518 |
| kbq-0014 | compare | 3/4 | 1.00 | 458 |
| kbq-0015 | anchor | 3/3 | 0.67 | 171 |
| kbq-0016 | anchor | 3/3 | 1.00 | 432 |
| kbq-0019 | ambiguous | 3/3 | 1.00 | 505 |
| kbq-0020 | ambiguous | 2/3 | 1.00 | 483 |
| kbq-0021 | direct | 4/4 | 0.80 | 553 |
| kbq-0022 | direct | 3/4 | 1.00 | 393 |
| kbq-0023 | direct | 4/4 | 1.00 | 534 |
| kbq-0024 | direct | 4/4 | 1.00 | 438 |
| kbq-0025 | direct | 2/4 | 1.00 | 459 |
| kbq-0026 | direct | 4/4 | 1.00 | 276 |
| kbq-0027 | constraint | 4/5 | 1.00 | 369 |
| kbq-0028 | constraint | 4/5 | 1.00 | 490 |
| kbq-0029 | constraint | 4/5 | 1.00 | 325 |
| kbq-0030 | constraint | 0/5 | 0.25 | 424 |
| kbq-0031 | troubleshoot | 4/4 | 1.00 | 361 |
| kbq-0032 | troubleshoot | 1/4 | 1.00 | 381 |
| kbq-0033 | troubleshoot | 4/5 | 1.00 | 575 |
| kbq-0034 | troubleshoot | 3/5 | 1.00 | 591 |
| kbq-0035 | impact | 2/5 | 1.00 | 569 |
| kbq-0036 | impact | 3/5 | 1.00 | 431 |
| kbq-0037 | impact | 5/5 | 1.00 | 484 |
| kbq-0038 | synthesis | 5/5 | 1.00 | 489 |
| kbq-0039 | synthesis | 5/5 | 1.00 | 529 |
| kbq-0040 | anchor | 5/5 | 0.60 | 517 |
| kbq-0041 | direct | 5/5 | 1.00 | 560 |
| kbq-0042 | direct | 4/4 | 1.00 | 137 |
| kbq-0043 | direct | 2/5 | 1.00 | 519 |
| kbq-0044 | direct | 3/5 | 1.00 | 478 |
| kbq-0045 | direct | 4/4 | 1.00 | 454 |
| kbq-0046 | direct | 3/5 | 0.75 | 525 |
| kbq-0047 | constraint | 4/4 | 0.67 | 557 |
| kbq-0048 | constraint | 5/5 | 1.00 | 577 |
| kbq-0049 | constraint | 3/4 | 1.00 | 369 |
| kbq-0050 | constraint | 3/5 | 1.00 | 389 |
| kbq-0051 | troubleshoot | 3/5 | 0.75 | 544 |
| kbq-0052 | troubleshoot | 3/5 | 1.00 | 473 |
| kbq-0053 | troubleshoot | 1/5 | 0.25 | 557 |
| kbq-0054 | impact | 1/5 | 1.00 | 576 |
| kbq-0055 | impact | 5/5 | 0.80 | 513 |
| kbq-0056 | impact | 2/5 | 1.00 | 537 |
| kbq-0057 | synthesis | 4/5 | 1.00 | 567 |
| kbq-0058 | synthesis | 4/5 | 1.00 | 583 |
| kbq-0059 | compare | 3/5 | 1.00 | 372 |
| kbq-0060 | anchor | 4/4 | 1.00 | 511 |
| kbq-0061 | direct | 3/4 | 1.00 | 494 |
| kbq-0062 | direct | 4/4 | 1.00 | 260 |
| kbq-0063 | direct | 4/4 | 1.00 | 352 |
| kbq-0064 | constraint | 2/4 | 0.67 | 263 |
| kbq-0065 | constraint | 2/5 | 1.00 | 557 |
| kbq-0066 | troubleshoot | 1/4 | 0.67 | 392 |
| kbq-0067 | troubleshoot | 3/4 | 1.00 | 512 |
| kbq-0068 | impact | 4/5 | 1.00 | 494 |
| kbq-0069 | impact | 3/4 | 1.00 | 529 |
| kbq-0070 | synthesis | 4/4 | 1.00 | 516 |
| kbq-0071 | compare | 3/4 | 1.00 | 449 |
| kbq-0072 | compare | 3/4 | 1.00 | 477 |
| kbq-0073 | compare | 4/4 | 1.00 | 338 |
| kbq-0074 | anchor | 3/4 | 1.00 | 424 |
| kbq-0079 | ambiguous | 3/4 | 1.00 | 382 |
| kbq-0080 | ambiguous | 4/4 | 0.80 | 592 |
