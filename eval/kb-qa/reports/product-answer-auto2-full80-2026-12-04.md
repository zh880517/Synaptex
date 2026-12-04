# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\auto2-full80-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 110 / 318 |
| 关键点覆盖率 | 0.357 |
| 返回点精确率 | 0.43 |
| 平均 answer 字符数 | 328.824 |
| 平均 snippet 字符数 | 2933.635 |
| 上下文压缩率 | 88.8% |
| 平均 answer token 估算 | 164.703 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0.313 | 0.417 | 376.5 |
| anchor | 5 | 0.45 | 0.55 | 237.6 |
| compare | 6 | 0.325 | 0.422 | 321.333 |
| constraint | 13 | 0.394 | 0.478 | 254.077 |
| direct | 18 | 0.55 | 0.635 | 322.611 |
| impact | 10 | 0.235 | 0.245 | 444.8 |
| synthesis | 7 | 0.15 | 0.207 | 397.286 |
| troubleshoot | 11 | 0.232 | 0.3 | 306.545 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.25 | 551 |
| kbq-0002 | direct | 3/4 | 0.50 | 115 |
| kbq-0003 | direct | 3/4 | 0.60 | 541 |
| kbq-0004 | constraint | 2/4 | 0.75 | 304 |
| kbq-0005 | constraint | 2/3 | 0.67 | 182 |
| kbq-0006 | constraint | 3/3 | 0.50 | 144 |
| kbq-0007 | troubleshoot | 1/4 | 0.50 | 486 |
| kbq-0008 | troubleshoot | 0/4 | 0.00 | 276 |
| kbq-0009 | impact | 0/3 | 0.00 | 406 |
| kbq-0010 | impact | 3/4 | 0.80 | 539 |
| kbq-0011 | synthesis | 1/4 | 0.50 | 463 |
| kbq-0012 | synthesis | 0/4 | 0.00 | 385 |
| kbq-0013 | compare | 2/4 | 0.67 | 255 |
| kbq-0014 | compare | 0/4 | 0.20 | 446 |
| kbq-0015 | anchor | 2/3 | 1.00 | 75 |
| kbq-0016 | anchor | 1/3 | 0.50 | 170 |
| kbq-0019 | ambiguous | 2/3 | 0.67 | 285 |
| kbq-0020 | ambiguous | 1/3 | 0.50 | 296 |
| kbq-0021 | direct | 3/4 | 1.00 | 360 |
| kbq-0022 | direct | 3/4 | 0.75 | 262 |
| kbq-0023 | direct | 2/4 | 0.40 | 345 |
| kbq-0024 | direct | 4/4 | 1.00 | 411 |
| kbq-0025 | direct | 3/4 | 0.75 | 281 |
| kbq-0026 | direct | 3/4 | 0.80 | 251 |
| kbq-0027 | constraint | 1/5 | 0.25 | 222 |
| kbq-0028 | constraint | 1/5 | 0.25 | 283 |
| kbq-0029 | constraint | 1/5 | 0.40 | 273 |
| kbq-0030 | constraint | 0/5 | 0.33 | 173 |
| kbq-0031 | troubleshoot | 1/4 | 0.50 | 186 |
| kbq-0032 | troubleshoot | 0/4 | 0.00 | 308 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 293 |
| kbq-0034 | troubleshoot | 4/5 | 0.60 | 332 |
| kbq-0035 | impact | 1/5 | 0.20 | 398 |
| kbq-0036 | impact | 0/5 | 0.00 | 158 |
| kbq-0037 | impact | 2/5 | 0.20 | 575 |
| kbq-0038 | synthesis | 0/5 | 0.00 | 567 |
| kbq-0039 | synthesis | 1/5 | 0.20 | 300 |
| kbq-0040 | anchor | 0/5 | 0.00 | 321 |
| kbq-0041 | direct | 3/5 | 0.60 | 348 |
| kbq-0042 | direct | 3/4 | 0.75 | 111 |
| kbq-0043 | direct | 0/5 | 0.00 | 516 |
| kbq-0044 | direct | 3/5 | 0.80 | 557 |
| kbq-0045 | direct | 3/4 | 1.00 | 384 |
| kbq-0046 | direct | 1/5 | 0.50 | 293 |
| kbq-0047 | constraint | 1/4 | 0.50 | 418 |
| kbq-0048 | constraint | 4/5 | 0.75 | 277 |
| kbq-0049 | constraint | 0/4 | 0.00 | 408 |
| kbq-0050 | constraint | 2/5 | 0.75 | 137 |
| kbq-0051 | troubleshoot | 2/5 | 0.50 | 422 |
| kbq-0052 | troubleshoot | 3/5 | 1.00 | 193 |
| kbq-0053 | troubleshoot | 0/5 | 0.00 | 290 |
| kbq-0054 | impact | 2/5 | 0.40 | 585 |
| kbq-0055 | impact | 1/5 | 0.25 | 441 |
| kbq-0056 | impact | 0/5 | 0.00 | 560 |
| kbq-0057 | synthesis | 2/5 | 0.50 | 398 |
| kbq-0058 | synthesis | 1/5 | 0.25 | 545 |
| kbq-0059 | compare | 1/5 | 0.20 | 267 |
| kbq-0060 | anchor | 3/4 | 0.75 | 299 |
| kbq-0061 | direct | 0/4 | 0.33 | 191 |
| kbq-0062 | direct | 3/4 | 1.00 | 97 |
| kbq-0063 | direct | 1/4 | 0.40 | 193 |
| kbq-0064 | constraint | 2/4 | 0.67 | 217 |
| kbq-0065 | constraint | 2/5 | 0.40 | 265 |
| kbq-0066 | troubleshoot | 0/4 | 0.00 | 251 |
| kbq-0067 | troubleshoot | 1/4 | 0.20 | 335 |
| kbq-0068 | impact | 2/5 | 0.60 | 446 |
| kbq-0069 | impact | 0/4 | 0.00 | 340 |
| kbq-0070 | synthesis | 0/4 | 0.00 | 123 |
| kbq-0071 | compare | 3/4 | 0.40 | 376 |
| kbq-0072 | compare | 1/4 | 0.40 | 455 |
| kbq-0073 | compare | 1/4 | 0.67 | 129 |
| kbq-0074 | anchor | 2/4 | 0.50 | 323 |
| kbq-0079 | ambiguous | 1/4 | 0.50 | 364 |
| kbq-0080 | ambiguous | 0/4 | 0.00 | 561 |
