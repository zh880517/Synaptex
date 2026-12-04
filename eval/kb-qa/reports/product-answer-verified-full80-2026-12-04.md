# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\verified-full80-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 102 / 318 |
| 关键点覆盖率 | 0.333 |
| 返回点精确率 | 0.434 |
| 平均 answer 字符数 | 279.77 |
| 平均 snippet 字符数 | 2933.635 |
| 上下文压缩率 | 90.5% |
| 平均 answer token 估算 | 140.095 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0.479 | 0.438 | 386.75 |
| anchor | 5 | 0.417 | 0.483 | 236 |
| compare | 6 | 0.283 | 0.394 | 236.5 |
| constraint | 13 | 0.44 | 0.559 | 238.231 |
| direct | 18 | 0.489 | 0.585 | 284 |
| impact | 10 | 0.175 | 0.207 | 337.6 |
| synthesis | 7 | 0.15 | 0.255 | 302 |
| troubleshoot | 11 | 0.15 | 0.359 | 259.818 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.00 | 522 |
| kbq-0002 | direct | 3/4 | 0.33 | 165 |
| kbq-0003 | direct | 1/4 | 0.75 | 389 |
| kbq-0004 | constraint | 3/4 | 0.75 | 280 |
| kbq-0005 | constraint | 2/3 | 1.00 | 140 |
| kbq-0006 | constraint | 3/3 | 0.67 | 91 |
| kbq-0007 | troubleshoot | 0/4 | 0.25 | 376 |
| kbq-0008 | troubleshoot | 0/4 | 0.00 | 264 |
| kbq-0009 | impact | 0/3 | 0.00 | 308 |
| kbq-0010 | impact | 3/4 | 0.75 | 432 |
| kbq-0011 | synthesis | 0/4 | 0.20 | 586 |
| kbq-0012 | synthesis | 1/4 | 0.25 | 498 |
| kbq-0013 | compare | 2/4 | 0.67 | 201 |
| kbq-0014 | compare | 1/4 | 0.20 | 461 |
| kbq-0015 | anchor | 3/3 | 1.00 | 116 |
| kbq-0016 | anchor | 1/3 | 0.67 | 337 |
| kbq-0019 | ambiguous | 3/3 | 0.50 | 395 |
| kbq-0020 | ambiguous | 2/3 | 0.75 | 334 |
| kbq-0021 | direct | 2/4 | 0.60 | 459 |
| kbq-0022 | direct | 3/4 | 1.00 | 197 |
| kbq-0023 | direct | 1/4 | 0.33 | 217 |
| kbq-0024 | direct | 4/4 | 0.75 | 345 |
| kbq-0025 | direct | 2/4 | 1.00 | 236 |
| kbq-0026 | direct | 4/4 | 0.80 | 226 |
| kbq-0027 | constraint | 2/5 | 0.75 | 269 |
| kbq-0028 | constraint | 1/5 | 0.25 | 320 |
| kbq-0029 | constraint | 1/5 | 0.60 | 327 |
| kbq-0030 | constraint | 0/5 | 0.25 | 192 |
| kbq-0031 | troubleshoot | 0/4 | 1.00 | 90 |
| kbq-0032 | troubleshoot | 0/4 | 0.00 | 250 |
| kbq-0033 | troubleshoot | 3/5 | 0.75 | 562 |
| kbq-0034 | troubleshoot | 2/5 | 1.00 | 174 |
| kbq-0035 | impact | 0/5 | 0.00 | 374 |
| kbq-0036 | impact | 0/5 | 0.00 | 112 |
| kbq-0037 | impact | 1/5 | 0.25 | 574 |
| kbq-0038 | synthesis | 0/5 | 0.00 | 136 |
| kbq-0039 | synthesis | 2/5 | 0.50 | 296 |
| kbq-0040 | anchor | 0/5 | 0.00 | 321 |
| kbq-0041 | direct | 5/5 | 0.80 | 406 |
| kbq-0042 | direct | 2/4 | 1.00 | 144 |
| kbq-0043 | direct | 0/5 | 0.00 | 312 |
| kbq-0044 | direct | 3/5 | 0.75 | 427 |
| kbq-0045 | direct | 2/4 | 1.00 | 268 |
| kbq-0046 | direct | 1/5 | 0.25 | 299 |
| kbq-0047 | constraint | 0/4 | 0.00 | 290 |
| kbq-0048 | constraint | 5/5 | 1.00 | 284 |
| kbq-0049 | constraint | 0/4 | 0.00 | 379 |
| kbq-0050 | constraint | 3/5 | 0.60 | 214 |
| kbq-0051 | troubleshoot | 1/5 | 0.50 | 196 |
| kbq-0052 | troubleshoot | 1/5 | 0.25 | 265 |
| kbq-0053 | troubleshoot | 0/5 | 0.00 | 210 |
| kbq-0054 | impact | 1/5 | 0.33 | 307 |
| kbq-0055 | impact | 1/5 | 0.33 | 260 |
| kbq-0056 | impact | 0/5 | 0.00 | 198 |
| kbq-0057 | synthesis | 1/5 | 0.33 | 248 |
| kbq-0058 | synthesis | 1/5 | 0.50 | 149 |
| kbq-0059 | compare | 1/5 | 0.33 | 249 |
| kbq-0060 | anchor | 3/4 | 0.75 | 305 |
| kbq-0061 | direct | 0/4 | 0.00 | 147 |
| kbq-0062 | direct | 3/4 | 0.67 | 127 |
| kbq-0063 | direct | 1/4 | 0.50 | 226 |
| kbq-0064 | constraint | 2/4 | 1.00 | 77 |
| kbq-0065 | constraint | 2/5 | 0.40 | 234 |
| kbq-0066 | troubleshoot | 0/4 | 0.00 | 136 |
| kbq-0067 | troubleshoot | 1/4 | 0.20 | 335 |
| kbq-0068 | impact | 2/5 | 0.40 | 578 |
| kbq-0069 | impact | 0/4 | 0.00 | 233 |
| kbq-0070 | synthesis | 0/4 | 0.00 | 201 |
| kbq-0071 | compare | 2/4 | 0.67 | 231 |
| kbq-0072 | compare | 0/4 | 0.00 | 177 |
| kbq-0073 | compare | 1/4 | 0.50 | 100 |
| kbq-0074 | anchor | 0/4 | 0.00 | 101 |
| kbq-0079 | ambiguous | 1/4 | 0.50 | 258 |
| kbq-0080 | ambiguous | 0/4 | 0.00 | 560 |
