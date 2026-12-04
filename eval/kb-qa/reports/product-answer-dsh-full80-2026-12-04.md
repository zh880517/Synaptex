# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\dsh-full80-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 93 / 318 |
| 关键点覆盖率 | 0.307 |
| 返回点精确率 | 0.378 |
| 平均 answer 字符数 | 319.068 |
| 平均 snippet 字符数 | 2933.635 |
| 上下文压缩率 | 89.1% |
| 平均 answer token 估算 | 159.797 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0.396 | 0.4 | 460.5 |
| anchor | 5 | 0.467 | 0.55 | 270.2 |
| compare | 6 | 0.158 | 0.333 | 273.333 |
| constraint | 13 | 0.394 | 0.435 | 267.769 |
| direct | 18 | 0.433 | 0.473 | 320.444 |
| impact | 10 | 0.17 | 0.228 | 429.8 |
| synthesis | 7 | 0.093 | 0.217 | 370.286 |
| troubleshoot | 11 | 0.236 | 0.3 | 239.909 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.00 | 550 |
| kbq-0002 | direct | 3/4 | 0.33 | 163 |
| kbq-0003 | direct | 3/4 | 0.40 | 520 |
| kbq-0004 | constraint | 3/4 | 0.75 | 305 |
| kbq-0005 | constraint | 2/3 | 0.67 | 128 |
| kbq-0006 | constraint | 3/3 | 0.50 | 136 |
| kbq-0007 | troubleshoot | 1/4 | 0.40 | 504 |
| kbq-0008 | troubleshoot | 2/4 | 0.25 | 239 |
| kbq-0009 | impact | 0/3 | 0.00 | 366 |
| kbq-0010 | impact | 2/4 | 0.40 | 663 |
| kbq-0011 | synthesis | 0/4 | 0.20 | 483 |
| kbq-0012 | synthesis | 1/4 | 0.20 | 559 |
| kbq-0013 | compare | 0/4 | 0.75 | 153 |
| kbq-0014 | compare | 0/4 | 0.20 | 416 |
| kbq-0015 | anchor | 3/3 | 1.00 | 134 |
| kbq-0016 | anchor | 1/3 | 0.50 | 222 |
| kbq-0019 | ambiguous | 2/3 | 0.50 | 277 |
| kbq-0020 | ambiguous | 2/3 | 0.60 | 382 |
| kbq-0021 | direct | 2/4 | 0.50 | 334 |
| kbq-0022 | direct | 3/4 | 0.75 | 301 |
| kbq-0023 | direct | 2/4 | 0.40 | 365 |
| kbq-0024 | direct | 0/4 | — | 0 |
| kbq-0025 | direct | 2/4 | 0.40 | 282 |
| kbq-0026 | direct | 4/4 | 0.80 | 235 |
| kbq-0027 | constraint | 1/5 | 0.67 | 244 |
| kbq-0028 | constraint | 1/5 | 0.20 | 376 |
| kbq-0029 | constraint | 2/5 | 0.40 | 252 |
| kbq-0030 | constraint | 0/5 | 0.00 | 217 |
| kbq-0031 | troubleshoot | 1/4 | 0.25 | 218 |
| kbq-0032 | troubleshoot | 0/4 | 0.00 | 247 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 367 |
| kbq-0034 | troubleshoot | 4/5 | 0.80 | 295 |
| kbq-0035 | impact | 1/5 | 0.20 | 512 |
| kbq-0036 | impact | 0/5 | 0.00 | 222 |
| kbq-0037 | impact | 1/5 | 0.20 | 593 |
| kbq-0038 | synthesis | 0/5 | 0.00 | 587 |
| kbq-0039 | synthesis | 2/5 | 0.50 | 304 |
| kbq-0040 | anchor | 0/5 | 0.00 | 235 |
| kbq-0041 | direct | 3/5 | 0.40 | 487 |
| kbq-0042 | direct | 1/4 | 1.00 | 44 |
| kbq-0043 | direct | 0/5 | 0.00 | 609 |
| kbq-0044 | direct | 1/5 | 0.40 | 453 |
| kbq-0045 | direct | 3/4 | 0.75 | 507 |
| kbq-0046 | direct | 0/5 | 0.00 | 254 |
| kbq-0047 | constraint | 0/4 | 0.00 | 460 |
| kbq-0048 | constraint | 4/5 | 1.00 | 245 |
| kbq-0049 | constraint | 0/4 | 0.00 | 388 |
| kbq-0050 | constraint | 3/5 | 0.60 | 267 |
| kbq-0051 | troubleshoot | 3/5 | 0.67 | 379 |
| kbq-0052 | troubleshoot | 1/5 | 0.33 | 175 |
| kbq-0053 | troubleshoot | 0/5 | — | 0 |
| kbq-0054 | impact | 1/5 | 0.60 | 537 |
| kbq-0055 | impact | 1/5 | 0.25 | 379 |
| kbq-0056 | impact | 0/5 | 0.00 | 594 |
| kbq-0057 | synthesis | 0/5 | 0.40 | 454 |
| kbq-0058 | synthesis | 0/5 | — | 0 |
| kbq-0059 | compare | 1/5 | 0.25 | 313 |
| kbq-0060 | anchor | 3/4 | 0.75 | 377 |
| kbq-0061 | direct | 1/4 | 0.75 | 271 |
| kbq-0062 | direct | 3/4 | 0.75 | 154 |
| kbq-0063 | direct | 1/4 | 0.40 | 239 |
| kbq-0064 | constraint | 2/4 | 0.67 | 155 |
| kbq-0065 | constraint | 0/5 | 0.20 | 308 |
| kbq-0066 | troubleshoot | 0/4 | 0.00 | 215 |
| kbq-0067 | troubleshoot | 0/4 | — | 0 |
| kbq-0068 | impact | 2/5 | 0.40 | 432 |
| kbq-0069 | impact | 0/4 | — | 0 |
| kbq-0070 | synthesis | 0/4 | 0.00 | 205 |
| kbq-0071 | compare | 1/4 | 0.40 | 298 |
| kbq-0072 | compare | 0/4 | 0.00 | 245 |
| kbq-0073 | compare | 2/4 | 0.40 | 215 |
| kbq-0074 | anchor | 1/4 | 0.50 | 383 |
| kbq-0079 | ambiguous | 1/4 | 0.50 | 567 |
| kbq-0080 | ambiguous | 0/4 | 0.00 | 616 |
