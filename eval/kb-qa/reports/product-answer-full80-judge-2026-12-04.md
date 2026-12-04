# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\full80-2026-12-04.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 194/318（0.623） |
| 返回点精确率 | 0.955 |
| 平均 answer 字符 | 291.77 |
| 平均 answer token 估算 | 146.095 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 3/4 | 1.00 | 425 |
| kbq-0002 | direct | 3/4 | 0.50 | 112 |
| kbq-0003 | direct | 4/4 | 1.00 | 442 |
| kbq-0004 | constraint | 4/4 | 0.75 | 326 |
| kbq-0005 | constraint | 2/3 | 1.00 | 93 |
| kbq-0006 | constraint | 3/3 | 1.00 | 100 |
| kbq-0007 | troubleshoot | 4/4 | 1.00 | 433 |
| kbq-0008 | troubleshoot | 3/4 | 1.00 | 281 |
| kbq-0009 | impact | 3/3 | 1.00 | 218 |
| kbq-0010 | impact | 4/4 | 1.00 | 748 |
| kbq-0011 | synthesis | 4/4 | 0.80 | 300 |
| kbq-0012 | synthesis | 3/4 | 1.00 | 353 |
| kbq-0013 | compare | 4/4 | 1.00 | 148 |
| kbq-0014 | compare | 3/4 | 1.00 | 406 |
| kbq-0015 | anchor | 3/3 | 1.00 | 136 |
| kbq-0016 | anchor | 3/3 | 0.75 | 340 |
| kbq-0019 | ambiguous | 3/3 | 1.00 | 352 |
| kbq-0020 | ambiguous | 2/3 | 1.00 | 305 |
| kbq-0021 | direct | 3/4 | 1.00 | 286 |
| kbq-0022 | direct | 3/4 | 1.00 | 321 |
| kbq-0023 | direct | 2/4 | 0.80 | 308 |
| kbq-0024 | direct | 0/4 | — | 0 |
| kbq-0025 | direct | 2/4 | 1.00 | 288 |
| kbq-0026 | direct | 4/4 | 1.00 | 251 |
| kbq-0027 | constraint | 4/5 | 0.80 | 389 |
| kbq-0028 | constraint | 3/5 | 1.00 | 265 |
| kbq-0029 | constraint | 4/5 | 1.00 | 181 |
| kbq-0030 | constraint | 4/5 | 0.67 | 145 |
| kbq-0031 | troubleshoot | 3/4 | 1.00 | 276 |
| kbq-0032 | troubleshoot | 0/4 | 1.00 | 180 |
| kbq-0033 | troubleshoot | 0/5 | 0.80 | 382 |
| kbq-0034 | troubleshoot | 3/5 | 0.75 | 226 |
| kbq-0035 | impact | 2/5 | 1.00 | 609 |
| kbq-0036 | impact | 0/5 | 1.00 | 185 |
| kbq-0037 | impact | 3/5 | 1.00 | 681 |
| kbq-0038 | synthesis | 0/5 | 1.00 | 209 |
| kbq-0039 | synthesis | 5/5 | 1.00 | 385 |
| kbq-0040 | anchor | 1/5 | 1.00 | 235 |
| kbq-0041 | direct | 4/5 | 1.00 | 439 |
| kbq-0042 | direct | 1/4 | 1.00 | 69 |
| kbq-0043 | direct | 2/5 | 1.00 | 395 |
| kbq-0044 | direct | 4/5 | 1.00 | 463 |
| kbq-0045 | direct | 3/4 | 0.80 | 399 |
| kbq-0046 | direct | 3/5 | 1.00 | 236 |
| kbq-0047 | constraint | 0/4 | 1.00 | 148 |
| kbq-0048 | constraint | 5/5 | 1.00 | 230 |
| kbq-0049 | constraint | 1/4 | 1.00 | 112 |
| kbq-0050 | constraint | 3/5 | 1.00 | 164 |
| kbq-0051 | troubleshoot | 3/5 | 1.00 | 284 |
| kbq-0052 | troubleshoot | 3/5 | 1.00 | 252 |
| kbq-0053 | troubleshoot | 0/5 | — | 0 |
| kbq-0054 | impact | 3/5 | 1.00 | 516 |
| kbq-0055 | impact | 4/5 | 1.00 | 498 |
| kbq-0056 | impact | 1/5 | 1.00 | 668 |
| kbq-0057 | synthesis | 4/5 | 1.00 | 440 |
| kbq-0058 | synthesis | 2/5 | 1.00 | 324 |
| kbq-0059 | compare | 2/5 | 0.67 | 259 |
| kbq-0060 | anchor | 2/4 | 1.00 | 301 |
| kbq-0061 | direct | 2/4 | 1.00 | 170 |
| kbq-0062 | direct | 3/4 | 1.00 | 91 |
| kbq-0063 | direct | 3/4 | 1.00 | 255 |
| kbq-0064 | constraint | 2/4 | 1.00 | 201 |
| kbq-0065 | constraint | 5/5 | 1.00 | 268 |
| kbq-0066 | troubleshoot | 2/4 | 1.00 | 142 |
| kbq-0067 | troubleshoot | 0/4 | — | 0 |
| kbq-0068 | impact | 3/5 | 1.00 | 465 |
| kbq-0069 | impact | 0/4 | 1.00 | 273 |
| kbq-0070 | synthesis | 1/4 | 1.00 | 281 |
| kbq-0071 | compare | 4/4 | 1.00 | 286 |
| kbq-0072 | compare | 3/4 | 1.00 | 310 |
| kbq-0073 | compare | 3/4 | 1.00 | 174 |
| kbq-0074 | anchor | 2/4 | 0.75 | 314 |
| kbq-0079 | ambiguous | 4/4 | 1.00 | 402 |
| kbq-0080 | ambiguous | 3/4 | 1.00 | 442 |
