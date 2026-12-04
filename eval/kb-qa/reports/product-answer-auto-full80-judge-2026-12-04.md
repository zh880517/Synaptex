# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\auto-full80-2026-12-04.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 212/318（0.675） |
| 返回点精确率 | 0.886 |
| 平均 answer 字符 | 445.946 |
| 平均 answer token 估算 | 223.189 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 4/4 | 1.00 | 548 |
| kbq-0002 | direct | 3/4 | 0.67 | 146 |
| kbq-0003 | direct | 4/4 | 1.00 | 454 |
| kbq-0004 | constraint | 4/4 | 0.80 | 429 |
| kbq-0005 | constraint | 3/3 | 1.00 | 394 |
| kbq-0006 | constraint | 3/3 | 1.00 | 209 |
| kbq-0007 | troubleshoot | 3/4 | 1.00 | 555 |
| kbq-0008 | troubleshoot | 3/4 | 1.00 | 457 |
| kbq-0009 | impact | 3/3 | 1.00 | 502 |
| kbq-0010 | impact | 2/4 | 1.00 | 523 |
| kbq-0011 | synthesis | 3/4 | 1.00 | 455 |
| kbq-0012 | synthesis | 3/4 | 1.00 | 539 |
| kbq-0013 | compare | 4/4 | 1.00 | 356 |
| kbq-0014 | compare | 3/4 | 1.00 | 520 |
| kbq-0015 | anchor | 3/3 | 0.75 | 297 |
| kbq-0016 | anchor | 1/3 | 1.00 | 449 |
| kbq-0019 | ambiguous | 1/3 | 0.60 | 600 |
| kbq-0020 | ambiguous | 2/3 | 0.75 | 370 |
| kbq-0021 | direct | 0/4 | 0.25 | 430 |
| kbq-0022 | direct | 3/4 | 1.00 | 352 |
| kbq-0023 | direct | 2/4 | 0.80 | 571 |
| kbq-0024 | direct | 0/4 | 0.00 | 406 |
| kbq-0025 | direct | 4/4 | 1.00 | 373 |
| kbq-0026 | direct | 4/4 | 1.00 | 268 |
| kbq-0027 | constraint | 5/5 | 1.00 | 421 |
| kbq-0028 | constraint | 4/5 | 1.00 | 475 |
| kbq-0029 | constraint | 4/5 | 1.00 | 310 |
| kbq-0030 | constraint | 0/5 | 1.00 | 527 |
| kbq-0031 | troubleshoot | 4/4 | 0.75 | 332 |
| kbq-0032 | troubleshoot | 3/4 | 1.00 | 550 |
| kbq-0033 | troubleshoot | 0/5 | 0.80 | 524 |
| kbq-0034 | troubleshoot | 3/5 | 1.00 | 596 |
| kbq-0035 | impact | 2/5 | 1.00 | 597 |
| kbq-0036 | impact | 3/5 | 1.00 | 509 |
| kbq-0037 | impact | 3/5 | 1.00 | 503 |
| kbq-0038 | synthesis | 2/5 | 1.00 | 299 |
| kbq-0039 | synthesis | 4/5 | 1.00 | 536 |
| kbq-0040 | anchor | 2/5 | 0.67 | 468 |
| kbq-0041 | direct | 5/5 | 1.00 | 467 |
| kbq-0042 | direct | 4/4 | 1.00 | 136 |
| kbq-0043 | direct | 2/5 | 1.00 | 572 |
| kbq-0044 | direct | 4/5 | 1.00 | 591 |
| kbq-0045 | direct | 3/4 | 1.00 | 508 |
| kbq-0046 | direct | 5/5 | 0.60 | 551 |
| kbq-0047 | constraint | 4/4 | 0.75 | 335 |
| kbq-0048 | constraint | 4/5 | 1.00 | 576 |
| kbq-0049 | constraint | 1/4 | 1.00 | 369 |
| kbq-0050 | constraint | 4/5 | 1.00 | 403 |
| kbq-0051 | troubleshoot | 3/5 | 1.00 | 568 |
| kbq-0052 | troubleshoot | 3/5 | 1.00 | 332 |
| kbq-0053 | troubleshoot | 0/5 | 0.00 | 498 |
| kbq-0054 | impact | 3/5 | 1.00 | 536 |
| kbq-0055 | impact | 4/5 | 1.00 | 449 |
| kbq-0056 | impact | 2/5 | 1.00 | 461 |
| kbq-0057 | synthesis | 3/5 | 1.00 | 580 |
| kbq-0058 | synthesis | 3/5 | 0.50 | 429 |
| kbq-0059 | compare | 3/5 | 0.75 | 358 |
| kbq-0060 | anchor | 4/4 | 0.80 | 586 |
| kbq-0061 | direct | 3/4 | 1.00 | 519 |
| kbq-0062 | direct | 4/4 | 0.80 | 204 |
| kbq-0063 | direct | 0/4 | 1.00 | 535 |
| kbq-0064 | constraint | 2/4 | 0.50 | 380 |
| kbq-0065 | constraint | 4/5 | 1.00 | 368 |
| kbq-0066 | troubleshoot | 1/4 | 1.00 | 278 |
| kbq-0067 | troubleshoot | 3/4 | 1.00 | 590 |
| kbq-0068 | impact | 3/5 | 1.00 | 466 |
| kbq-0069 | impact | 3/4 | 1.00 | 490 |
| kbq-0070 | synthesis | 2/4 | 1.00 | 442 |
| kbq-0071 | compare | 4/4 | 1.00 | 453 |
| kbq-0072 | compare | 2/4 | 1.00 | 411 |
| kbq-0073 | compare | 3/4 | 0.80 | 196 |
| kbq-0074 | anchor | 3/4 | 0.80 | 388 |
| kbq-0079 | ambiguous | 3/4 | 0.67 | 545 |
| kbq-0080 | ambiguous | 4/4 | 0.75 | 580 |
