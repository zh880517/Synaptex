# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\dsh-full80-2026-12-04.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 192/318（0.616） |
| 返回点精确率 | 0.91 |
| 平均 answer 字符 | 319.068 |
| 平均 answer token 估算 | 159.797 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 3/4 | 1.00 | 550 |
| kbq-0002 | direct | 3/4 | 0.67 | 163 |
| kbq-0003 | direct | 4/4 | 1.00 | 520 |
| kbq-0004 | constraint | 4/4 | 1.00 | 305 |
| kbq-0005 | constraint | 3/3 | 1.00 | 128 |
| kbq-0006 | constraint | 3/3 | 0.50 | 136 |
| kbq-0007 | troubleshoot | 3/4 | 1.00 | 504 |
| kbq-0008 | troubleshoot | 4/4 | 0.75 | 239 |
| kbq-0009 | impact | 3/3 | 0.80 | 366 |
| kbq-0010 | impact | 4/4 | 1.00 | 663 |
| kbq-0011 | synthesis | 4/4 | 0.80 | 483 |
| kbq-0012 | synthesis | 3/4 | 0.80 | 559 |
| kbq-0013 | compare | 4/4 | 1.00 | 153 |
| kbq-0014 | compare | 3/4 | 1.00 | 416 |
| kbq-0015 | anchor | 3/3 | 1.00 | 134 |
| kbq-0016 | anchor | 1/3 | 1.00 | 222 |
| kbq-0019 | ambiguous | 1/3 | 1.00 | 277 |
| kbq-0020 | ambiguous | 3/3 | 1.00 | 382 |
| kbq-0021 | direct | 2/4 | 1.00 | 334 |
| kbq-0022 | direct | 3/4 | 1.00 | 301 |
| kbq-0023 | direct | 3/4 | 1.00 | 365 |
| kbq-0024 | direct | 0/4 | — | 0 |
| kbq-0025 | direct | 3/4 | 1.00 | 282 |
| kbq-0026 | direct | 4/4 | 1.00 | 235 |
| kbq-0027 | constraint | 3/5 | 1.00 | 244 |
| kbq-0028 | constraint | 3/5 | 0.80 | 376 |
| kbq-0029 | constraint | 4/5 | 1.00 | 252 |
| kbq-0030 | constraint | 2/5 | 0.75 | 217 |
| kbq-0031 | troubleshoot | 3/4 | 1.00 | 218 |
| kbq-0032 | troubleshoot | 0/4 | 0.50 | 247 |
| kbq-0033 | troubleshoot | 0/5 | 1.00 | 367 |
| kbq-0034 | troubleshoot | 4/5 | 1.00 | 295 |
| kbq-0035 | impact | 2/5 | 0.80 | 512 |
| kbq-0036 | impact | 0/5 | 1.00 | 222 |
| kbq-0037 | impact | 3/5 | 1.00 | 593 |
| kbq-0038 | synthesis | 1/5 | 1.00 | 587 |
| kbq-0039 | synthesis | 5/5 | 1.00 | 304 |
| kbq-0040 | anchor | 1/5 | 1.00 | 235 |
| kbq-0041 | direct | 4/5 | 0.60 | 487 |
| kbq-0042 | direct | 1/4 | 1.00 | 44 |
| kbq-0043 | direct | 2/5 | 1.00 | 609 |
| kbq-0044 | direct | 5/5 | 1.00 | 453 |
| kbq-0045 | direct | 4/4 | 1.00 | 507 |
| kbq-0046 | direct | 4/5 | 0.50 | 254 |
| kbq-0047 | constraint | 0/4 | 0.60 | 460 |
| kbq-0048 | constraint | 5/5 | 1.00 | 245 |
| kbq-0049 | constraint | 1/4 | 0.75 | 388 |
| kbq-0050 | constraint | 3/5 | 0.80 | 267 |
| kbq-0051 | troubleshoot | 4/5 | 1.00 | 379 |
| kbq-0052 | troubleshoot | 2/5 | 1.00 | 175 |
| kbq-0053 | troubleshoot | 0/5 | — | 0 |
| kbq-0054 | impact | 4/5 | 1.00 | 537 |
| kbq-0055 | impact | 3/5 | 0.75 | 379 |
| kbq-0056 | impact | 1/5 | 1.00 | 594 |
| kbq-0057 | synthesis | 3/5 | 1.00 | 454 |
| kbq-0058 | synthesis | 0/5 | — | 0 |
| kbq-0059 | compare | 2/5 | 1.00 | 313 |
| kbq-0060 | anchor | 3/4 | 1.00 | 377 |
| kbq-0061 | direct | 3/4 | 0.75 | 271 |
| kbq-0062 | direct | 4/4 | 1.00 | 154 |
| kbq-0063 | direct | 4/4 | 1.00 | 239 |
| kbq-0064 | constraint | 2/4 | 1.00 | 155 |
| kbq-0065 | constraint | 4/5 | 1.00 | 308 |
| kbq-0066 | troubleshoot | 1/4 | 0.50 | 215 |
| kbq-0067 | troubleshoot | 0/4 | — | 0 |
| kbq-0068 | impact | 3/5 | 1.00 | 432 |
| kbq-0069 | impact | 0/4 | — | 0 |
| kbq-0070 | synthesis | 1/4 | 1.00 | 205 |
| kbq-0071 | compare | 4/4 | 1.00 | 298 |
| kbq-0072 | compare | 2/4 | 0.80 | 245 |
| kbq-0073 | compare | 3/4 | 0.80 | 215 |
| kbq-0074 | anchor | 2/4 | 1.00 | 383 |
| kbq-0079 | ambiguous | 3/4 | 0.75 | 567 |
| kbq-0080 | ambiguous | 3/4 | 1.00 | 616 |
