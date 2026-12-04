# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\verified-full80-2026-12-04.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 174/318（0.562） |
| 返回点精确率 | 0.828 |
| 平均 answer 字符 | 279.77 |
| 平均 answer token 估算 | 140.095 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 2/4 | 1.00 | 522 |
| kbq-0002 | direct | 3/4 | 0.33 | 165 |
| kbq-0003 | direct | 3/4 | 1.00 | 389 |
| kbq-0004 | constraint | 4/4 | 0.75 | 280 |
| kbq-0005 | constraint | 3/3 | 1.00 | 140 |
| kbq-0006 | constraint | 3/3 | 1.00 | 91 |
| kbq-0007 | troubleshoot | 2/4 | 1.00 | 376 |
| kbq-0008 | troubleshoot | 1/4 | 1.00 | 264 |
| kbq-0009 | impact | 3/3 | 0.60 | 308 |
| kbq-0010 | impact | 4/4 | 1.00 | 432 |
| kbq-0011 | synthesis | 4/4 | 0.80 | 586 |
| kbq-0012 | synthesis | 2/4 | 1.00 | 498 |
| kbq-0013 | compare | 4/4 | 1.00 | 201 |
| kbq-0014 | compare | 3/4 | 1.00 | 461 |
| kbq-0015 | anchor | 3/3 | 0.50 | 116 |
| kbq-0016 | anchor | 2/3 | 0.67 | 337 |
| kbq-0019 | ambiguous | 3/3 | 1.00 | 395 |
| kbq-0020 | ambiguous | 2/3 | 1.00 | 334 |
| kbq-0021 | direct | 3/4 | 1.00 | 459 |
| kbq-0022 | direct | 2/4 | 1.00 | 197 |
| kbq-0023 | direct | 1/4 | 0.67 | 217 |
| kbq-0024 | direct | 4/4 | 1.00 | 345 |
| kbq-0025 | direct | 3/4 | 1.00 | 236 |
| kbq-0026 | direct | 4/4 | 1.00 | 226 |
| kbq-0027 | constraint | 4/5 | 1.00 | 269 |
| kbq-0028 | constraint | 2/5 | 0.50 | 320 |
| kbq-0029 | constraint | 4/5 | 1.00 | 327 |
| kbq-0030 | constraint | 2/5 | 0.75 | 192 |
| kbq-0031 | troubleshoot | 2/4 | 1.00 | 90 |
| kbq-0032 | troubleshoot | 0/4 | 0.67 | 250 |
| kbq-0033 | troubleshoot | 3/5 | 1.00 | 562 |
| kbq-0034 | troubleshoot | 2/5 | 1.00 | 174 |
| kbq-0035 | impact | 2/5 | 1.00 | 374 |
| kbq-0036 | impact | 1/5 | 1.00 | 112 |
| kbq-0037 | impact | 3/5 | 1.00 | 574 |
| kbq-0038 | synthesis | 1/5 | 1.00 | 136 |
| kbq-0039 | synthesis | 4/5 | 1.00 | 296 |
| kbq-0040 | anchor | 0/5 | 0.00 | 321 |
| kbq-0041 | direct | 5/5 | 0.80 | 406 |
| kbq-0042 | direct | 3/4 | 1.00 | 144 |
| kbq-0043 | direct | 2/5 | 1.00 | 312 |
| kbq-0044 | direct | 4/5 | 1.00 | 427 |
| kbq-0045 | direct | 2/4 | 1.00 | 268 |
| kbq-0046 | direct | 4/5 | 0.50 | 299 |
| kbq-0047 | constraint | 0/4 | 0.00 | 290 |
| kbq-0048 | constraint | 5/5 | 1.00 | 284 |
| kbq-0049 | constraint | 1/4 | 0.75 | 379 |
| kbq-0050 | constraint | 3/5 | 1.00 | 214 |
| kbq-0051 | troubleshoot | 3/5 | 1.00 | 196 |
| kbq-0052 | troubleshoot | 2/5 | 1.00 | 265 |
| kbq-0053 | troubleshoot | 0/5 | 0.00 | 210 |
| kbq-0054 | impact | 1/5 | 1.00 | 307 |
| kbq-0055 | impact | 1/5 | 0.67 | 260 |
| kbq-0056 | impact | 0/5 | 1.00 | 198 |
| kbq-0057 | synthesis | 1/5 | 0.67 | 248 |
| kbq-0058 | synthesis | 2/5 | 1.00 | 149 |
| kbq-0059 | compare | 2/5 | 1.00 | 249 |
| kbq-0060 | anchor | 4/4 | 1.00 | 305 |
| kbq-0061 | direct | 1/4 | 0.50 | 147 |
| kbq-0062 | direct | 3/4 | 0.67 | 127 |
| kbq-0063 | direct | 4/4 | 1.00 | 226 |
| kbq-0064 | constraint | 2/4 | 1.00 | 77 |
| kbq-0065 | constraint | 4/5 | 1.00 | 234 |
| kbq-0066 | troubleshoot | 0/4 | 0.00 | 136 |
| kbq-0067 | troubleshoot | 3/4 | 0.20 | 335 |
| kbq-0068 | impact | 3/5 | 1.00 | 578 |
| kbq-0069 | impact | 0/4 | 0.00 | 233 |
| kbq-0070 | synthesis | 1/4 | 1.00 | 201 |
| kbq-0071 | compare | 3/4 | 1.00 | 231 |
| kbq-0072 | compare | 0/4 | 0.67 | 177 |
| kbq-0073 | compare | 2/4 | 1.00 | 100 |
| kbq-0074 | anchor | 0/4 | 1.00 | 101 |
| kbq-0079 | ambiguous | 2/4 | 1.00 | 258 |
| kbq-0080 | ambiguous | 3/4 | 0.60 | 560 |
