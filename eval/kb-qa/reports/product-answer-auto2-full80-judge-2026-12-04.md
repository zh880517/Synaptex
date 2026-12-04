# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\auto2-full80-2026-12-04.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 190/318（0.61） |
| 返回点精确率 | 0.873 |
| 平均 answer 字符 | 328.824 |
| 平均 answer token 估算 | 164.703 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 2/4 | 0.75 | 551 |
| kbq-0002 | direct | 3/4 | 0.50 | 115 |
| kbq-0003 | direct | 4/4 | 1.00 | 541 |
| kbq-0004 | constraint | 4/4 | 0.75 | 304 |
| kbq-0005 | constraint | 3/3 | 1.00 | 182 |
| kbq-0006 | constraint | 3/3 | 1.00 | 144 |
| kbq-0007 | troubleshoot | 3/4 | 1.00 | 486 |
| kbq-0008 | troubleshoot | 2/4 | 0.67 | 276 |
| kbq-0009 | impact | 3/3 | 0.80 | 406 |
| kbq-0010 | impact | 4/4 | 1.00 | 539 |
| kbq-0011 | synthesis | 4/4 | 1.00 | 463 |
| kbq-0012 | synthesis | 3/4 | 1.00 | 385 |
| kbq-0013 | compare | 4/4 | 1.00 | 255 |
| kbq-0014 | compare | 3/4 | 1.00 | 446 |
| kbq-0015 | anchor | 2/3 | 1.00 | 75 |
| kbq-0016 | anchor | 1/3 | 1.00 | 170 |
| kbq-0019 | ambiguous | 2/3 | 1.00 | 285 |
| kbq-0020 | ambiguous | 2/3 | 0.75 | 296 |
| kbq-0021 | direct | 3/4 | 1.00 | 360 |
| kbq-0022 | direct | 3/4 | 1.00 | 262 |
| kbq-0023 | direct | 2/4 | 1.00 | 345 |
| kbq-0024 | direct | 4/4 | 1.00 | 411 |
| kbq-0025 | direct | 3/4 | 1.00 | 281 |
| kbq-0026 | direct | 4/4 | 1.00 | 251 |
| kbq-0027 | constraint | 2/5 | 1.00 | 222 |
| kbq-0028 | constraint | 3/5 | 1.00 | 283 |
| kbq-0029 | constraint | 4/5 | 1.00 | 273 |
| kbq-0030 | constraint | 3/5 | 1.00 | 173 |
| kbq-0031 | troubleshoot | 2/4 | 1.00 | 186 |
| kbq-0032 | troubleshoot | 0/4 | 1.00 | 308 |
| kbq-0033 | troubleshoot | 0/5 | 0.67 | 293 |
| kbq-0034 | troubleshoot | 3/5 | 1.00 | 332 |
| kbq-0035 | impact | 2/5 | 1.00 | 398 |
| kbq-0036 | impact | 0/5 | 0.75 | 158 |
| kbq-0037 | impact | 4/5 | 1.00 | 575 |
| kbq-0038 | synthesis | 1/5 | 0.80 | 567 |
| kbq-0039 | synthesis | 3/5 | 0.80 | 300 |
| kbq-0040 | anchor | 0/5 | 0.00 | 321 |
| kbq-0041 | direct | 4/5 | 1.00 | 348 |
| kbq-0042 | direct | 4/4 | 1.00 | 111 |
| kbq-0043 | direct | 2/5 | 0.33 | 516 |
| kbq-0044 | direct | 5/5 | 1.00 | 557 |
| kbq-0045 | direct | 3/4 | 1.00 | 384 |
| kbq-0046 | direct | 4/5 | 0.75 | 293 |
| kbq-0047 | constraint | 4/4 | 0.75 | 418 |
| kbq-0048 | constraint | 5/5 | 1.00 | 277 |
| kbq-0049 | constraint | 1/4 | 1.00 | 408 |
| kbq-0050 | constraint | 3/5 | 1.00 | 137 |
| kbq-0051 | troubleshoot | 4/5 | 1.00 | 422 |
| kbq-0052 | troubleshoot | 3/5 | 1.00 | 193 |
| kbq-0053 | troubleshoot | 0/5 | 0.00 | 290 |
| kbq-0054 | impact | 3/5 | 1.00 | 585 |
| kbq-0055 | impact | 1/5 | 0.25 | 441 |
| kbq-0056 | impact | 1/5 | 1.00 | 560 |
| kbq-0057 | synthesis | 2/5 | 1.00 | 398 |
| kbq-0058 | synthesis | 2/5 | 1.00 | 545 |
| kbq-0059 | compare | 2/5 | 0.80 | 267 |
| kbq-0060 | anchor | 2/4 | 1.00 | 299 |
| kbq-0061 | direct | 2/4 | 1.00 | 191 |
| kbq-0062 | direct | 3/4 | 1.00 | 97 |
| kbq-0063 | direct | 3/4 | 1.00 | 193 |
| kbq-0064 | constraint | 2/4 | 0.67 | 217 |
| kbq-0065 | constraint | 4/5 | 1.00 | 265 |
| kbq-0066 | troubleshoot | 1/4 | 1.00 | 251 |
| kbq-0067 | troubleshoot | 2/4 | 0.20 | 335 |
| kbq-0068 | impact | 4/5 | 1.00 | 446 |
| kbq-0069 | impact | 0/4 | 0.00 | 340 |
| kbq-0070 | synthesis | 0/4 | 1.00 | 123 |
| kbq-0071 | compare | 4/4 | 0.80 | 376 |
| kbq-0072 | compare | 2/4 | 1.00 | 455 |
| kbq-0073 | compare | 2/4 | 1.00 | 129 |
| kbq-0074 | anchor | 2/4 | 1.00 | 323 |
| kbq-0079 | ambiguous | 4/4 | 1.00 | 364 |
| kbq-0080 | ambiguous | 2/4 | 0.80 | 561 |
