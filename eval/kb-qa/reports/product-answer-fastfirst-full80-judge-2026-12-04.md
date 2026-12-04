# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\fastfirst-full80-2026-12-04.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 205/318（0.654） |
| 返回点精确率 | 0.914 |
| 平均 answer 字符 | 351.703 |
| 平均 answer token 估算 | 176.122 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 3/4 | 1.00 | 509 |
| kbq-0002 | direct | 3/4 | 0.33 | 187 |
| kbq-0003 | direct | 4/4 | 1.00 | 432 |
| kbq-0004 | constraint | 4/4 | 1.00 | 306 |
| kbq-0005 | constraint | 3/3 | 1.00 | 187 |
| kbq-0006 | constraint | 3/3 | 1.00 | 229 |
| kbq-0007 | troubleshoot | 4/4 | 1.00 | 520 |
| kbq-0008 | troubleshoot | 2/4 | 1.00 | 283 |
| kbq-0009 | impact | 3/3 | 1.00 | 333 |
| kbq-0010 | impact | 3/4 | 1.00 | 517 |
| kbq-0011 | synthesis | 4/4 | 0.80 | 437 |
| kbq-0012 | synthesis | 2/4 | 1.00 | 494 |
| kbq-0013 | compare | 4/4 | 1.00 | 180 |
| kbq-0014 | compare | 3/4 | 1.00 | 419 |
| kbq-0015 | anchor | 2/3 | 1.00 | 80 |
| kbq-0016 | anchor | 1/3 | 1.00 | 305 |
| kbq-0019 | ambiguous | 1/3 | 0.75 | 489 |
| kbq-0020 | ambiguous | 2/3 | 0.75 | 379 |
| kbq-0021 | direct | 4/4 | 1.00 | 466 |
| kbq-0022 | direct | 3/4 | 1.00 | 348 |
| kbq-0023 | direct | 3/4 | 1.00 | 437 |
| kbq-0024 | direct | 0/4 | 0.50 | 97 |
| kbq-0025 | direct | 2/4 | 1.00 | 300 |
| kbq-0026 | direct | 4/4 | 1.00 | 276 |
| kbq-0027 | constraint | 5/5 | 1.00 | 288 |
| kbq-0028 | constraint | 2/5 | 1.00 | 203 |
| kbq-0029 | constraint | 4/5 | 1.00 | 326 |
| kbq-0030 | constraint | 4/5 | 0.75 | 219 |
| kbq-0031 | troubleshoot | 3/4 | 1.00 | 181 |
| kbq-0032 | troubleshoot | 0/4 | 1.00 | 415 |
| kbq-0033 | troubleshoot | 0/5 | 0.80 | 329 |
| kbq-0034 | troubleshoot | 4/5 | 1.00 | 375 |
| kbq-0035 | impact | 1/5 | 1.00 | 528 |
| kbq-0036 | impact | 0/5 | 1.00 | 260 |
| kbq-0037 | impact | 3/5 | 1.00 | 580 |
| kbq-0038 | synthesis | 0/5 | 1.00 | 417 |
| kbq-0039 | synthesis | 5/5 | 1.00 | 311 |
| kbq-0040 | anchor | 0/5 | 0.00 | 321 |
| kbq-0041 | direct | 5/5 | 1.00 | 520 |
| kbq-0042 | direct | 2/4 | 0.67 | 116 |
| kbq-0043 | direct | 2/5 | 1.00 | 534 |
| kbq-0044 | direct | 5/5 | 1.00 | 401 |
| kbq-0045 | direct | 4/4 | 1.00 | 452 |
| kbq-0046 | direct | 5/5 | 1.00 | 412 |
| kbq-0047 | constraint | 4/4 | 0.50 | 411 |
| kbq-0048 | constraint | 5/5 | 1.00 | 355 |
| kbq-0049 | constraint | 0/4 | 1.00 | 215 |
| kbq-0050 | constraint | 4/5 | 1.00 | 172 |
| kbq-0051 | troubleshoot | 4/5 | 1.00 | 452 |
| kbq-0052 | troubleshoot | 2/5 | 1.00 | 220 |
| kbq-0053 | troubleshoot | 0/5 | 1.00 | 569 |
| kbq-0054 | impact | 2/5 | 1.00 | 501 |
| kbq-0055 | impact | 3/5 | 1.00 | 271 |
| kbq-0056 | impact | 1/5 | 1.00 | 454 |
| kbq-0057 | synthesis | 3/5 | 1.00 | 370 |
| kbq-0058 | synthesis | 3/5 | 0.75 | 421 |
| kbq-0059 | compare | 2/5 | 1.00 | 243 |
| kbq-0060 | anchor | 4/4 | 1.00 | 275 |
| kbq-0061 | direct | 3/4 | 0.75 | 300 |
| kbq-0062 | direct | 4/4 | 0.75 | 159 |
| kbq-0063 | direct | 4/4 | 1.00 | 265 |
| kbq-0064 | constraint | 2/4 | 1.00 | 134 |
| kbq-0065 | constraint | 5/5 | 1.00 | 336 |
| kbq-0066 | troubleshoot | 1/4 | 0.25 | 333 |
| kbq-0067 | troubleshoot | 2/4 | 0.75 | 588 |
| kbq-0068 | impact | 3/5 | 1.00 | 525 |
| kbq-0069 | impact | 3/4 | 1.00 | 554 |
| kbq-0070 | synthesis | 1/4 | 1.00 | 195 |
| kbq-0071 | compare | 4/4 | 1.00 | 336 |
| kbq-0072 | compare | 3/4 | 1.00 | 320 |
| kbq-0073 | compare | 3/4 | 0.75 | 205 |
| kbq-0074 | anchor | 3/4 | 1.00 | 378 |
| kbq-0079 | ambiguous | 3/4 | 1.00 | 539 |
| kbq-0080 | ambiguous | 3/4 | 0.75 | 532 |
