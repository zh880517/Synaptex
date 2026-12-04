# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\full80-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 95 / 318 |
| 关键点覆盖率 | 0.311 |
| 返回点精确率 | 0.408 |
| 平均 answer 字符数 | 291.77 |
| 平均 snippet 字符数 | 2933.635 |
| 上下文压缩率 | 90.1% |
| 平均 answer token 估算 | 146.095 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0.333 | 0.338 | 375.25 |
| anchor | 5 | 0.35 | 0.52 | 265.2 |
| compare | 6 | 0.367 | 0.481 | 263.833 |
| constraint | 13 | 0.355 | 0.522 | 201.692 |
| direct | 18 | 0.478 | 0.503 | 275 |
| impact | 10 | 0.195 | 0.205 | 486.1 |
| synthesis | 7 | 0.143 | 0.236 | 327.429 |
| troubleshoot | 11 | 0.141 | 0.341 | 223.273 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.00 | 425 |
| kbq-0002 | direct | 3/4 | 0.50 | 112 |
| kbq-0003 | direct | 3/4 | 0.40 | 442 |
| kbq-0004 | constraint | 2/4 | 0.75 | 326 |
| kbq-0005 | constraint | 2/3 | 1.00 | 93 |
| kbq-0006 | constraint | 3/3 | 0.75 | 100 |
| kbq-0007 | troubleshoot | 0/4 | 0.40 | 433 |
| kbq-0008 | troubleshoot | 1/4 | 0.25 | 281 |
| kbq-0009 | impact | 0/3 | 0.00 | 218 |
| kbq-0010 | impact | 3/4 | 0.40 | 748 |
| kbq-0011 | synthesis | 0/4 | 0.20 | 300 |
| kbq-0012 | synthesis | 0/4 | 0.00 | 353 |
| kbq-0013 | compare | 2/4 | 1.00 | 148 |
| kbq-0014 | compare | 0/4 | 0.00 | 406 |
| kbq-0015 | anchor | 2/3 | 1.00 | 136 |
| kbq-0016 | anchor | 1/3 | 0.25 | 340 |
| kbq-0019 | ambiguous | 3/3 | 0.75 | 352 |
| kbq-0020 | ambiguous | 1/3 | 0.60 | 305 |
| kbq-0021 | direct | 2/4 | 0.67 | 286 |
| kbq-0022 | direct | 3/4 | 0.75 | 321 |
| kbq-0023 | direct | 2/4 | 0.40 | 308 |
| kbq-0024 | direct | 0/4 | — | 0 |
| kbq-0025 | direct | 2/4 | 0.40 | 288 |
| kbq-0026 | direct | 4/4 | 0.80 | 251 |
| kbq-0027 | constraint | 2/5 | 0.60 | 389 |
| kbq-0028 | constraint | 1/5 | 0.20 | 265 |
| kbq-0029 | constraint | 0/5 | 0.40 | 181 |
| kbq-0030 | constraint | 0/5 | 0.33 | 145 |
| kbq-0031 | troubleshoot | 2/4 | 0.67 | 276 |
| kbq-0032 | troubleshoot | 0/4 | 0.00 | 180 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 382 |
| kbq-0034 | troubleshoot | 1/5 | 0.25 | 226 |
| kbq-0035 | impact | 1/5 | 0.20 | 609 |
| kbq-0036 | impact | 0/5 | 0.00 | 185 |
| kbq-0037 | impact | 1/5 | 0.20 | 681 |
| kbq-0038 | synthesis | 0/5 | 0.00 | 209 |
| kbq-0039 | synthesis | 3/5 | 0.80 | 385 |
| kbq-0040 | anchor | 0/5 | 0.00 | 235 |
| kbq-0041 | direct | 4/5 | 1.00 | 439 |
| kbq-0042 | direct | 1/4 | 0.50 | 69 |
| kbq-0043 | direct | 0/5 | 0.00 | 395 |
| kbq-0044 | direct | 4/5 | 0.80 | 463 |
| kbq-0045 | direct | 3/4 | 0.60 | 399 |
| kbq-0046 | direct | 0/5 | 0.33 | 236 |
| kbq-0047 | constraint | 0/4 | 0.00 | 148 |
| kbq-0048 | constraint | 4/5 | 0.80 | 230 |
| kbq-0049 | constraint | 0/4 | 0.00 | 112 |
| kbq-0050 | constraint | 3/5 | 0.60 | 164 |
| kbq-0051 | troubleshoot | 1/5 | 0.50 | 284 |
| kbq-0052 | troubleshoot | 2/5 | 1.00 | 252 |
| kbq-0053 | troubleshoot | 0/5 | — | 0 |
| kbq-0054 | impact | 2/5 | 0.60 | 516 |
| kbq-0055 | impact | 1/5 | 0.25 | 498 |
| kbq-0056 | impact | 0/5 | 0.00 | 668 |
| kbq-0057 | synthesis | 2/5 | 0.40 | 440 |
| kbq-0058 | synthesis | 0/5 | 0.25 | 324 |
| kbq-0059 | compare | 1/5 | 0.33 | 259 |
| kbq-0060 | anchor | 2/4 | 0.60 | 301 |
| kbq-0061 | direct | 0/4 | 0.00 | 170 |
| kbq-0062 | direct | 3/4 | 1.00 | 91 |
| kbq-0063 | direct | 2/4 | 0.40 | 255 |
| kbq-0064 | constraint | 1/4 | 0.75 | 201 |
| kbq-0065 | constraint | 1/5 | 0.60 | 268 |
| kbq-0066 | troubleshoot | 0/4 | 0.00 | 142 |
| kbq-0067 | troubleshoot | 0/4 | — | 0 |
| kbq-0068 | impact | 1/5 | 0.40 | 465 |
| kbq-0069 | impact | 0/4 | 0.00 | 273 |
| kbq-0070 | synthesis | 0/4 | 0.00 | 281 |
| kbq-0071 | compare | 3/4 | 0.60 | 286 |
| kbq-0072 | compare | 1/4 | 0.20 | 310 |
| kbq-0073 | compare | 2/4 | 0.75 | 174 |
| kbq-0074 | anchor | 1/4 | 0.75 | 314 |
| kbq-0079 | ambiguous | 0/4 | 0.00 | 402 |
| kbq-0080 | ambiguous | 0/4 | 0.00 | 442 |
