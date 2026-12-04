# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\answer-llm\full80-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 100 / 318 |
| 关键点覆盖率 | 0.33 |
| 返回点精确率 | 0.461 |
| 平均 answer 字符数 | 275.838 |
| 平均 snippet 字符数 | 2933.635 |
| 上下文压缩率 | 90.6% |
| 平均 answer token 估算 | 138.108 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0.542 | 0.433 | 339.75 |
| anchor | 5 | 0.4 | 0.517 | 242.4 |
| compare | 6 | 0.367 | 0.389 | 265.667 |
| constraint | 13 | 0.347 | 0.582 | 178.154 |
| direct | 18 | 0.478 | 0.601 | 251.444 |
| impact | 10 | 0.195 | 0.304 | 473.7 |
| synthesis | 7 | 0.179 | 0.214 | 331 |
| troubleshoot | 11 | 0.159 | 0.417 | 213.727 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.00 | 346 |
| kbq-0002 | direct | 3/4 | 0.50 | 129 |
| kbq-0003 | direct | 2/4 | 0.60 | 391 |
| kbq-0004 | constraint | 3/4 | 1.00 | 279 |
| kbq-0005 | constraint | 2/3 | 0.67 | 126 |
| kbq-0006 | constraint | 3/3 | 1.00 | 130 |
| kbq-0007 | troubleshoot | 1/4 | 0.40 | 494 |
| kbq-0008 | troubleshoot | 1/4 | 0.25 | 286 |
| kbq-0009 | impact | 0/3 | 0.00 | 244 |
| kbq-0010 | impact | 3/4 | 1.00 | 550 |
| kbq-0011 | synthesis | 1/4 | 0.25 | 263 |
| kbq-0012 | synthesis | 0/4 | 0.00 | 323 |
| kbq-0013 | compare | 1/4 | 0.50 | 199 |
| kbq-0014 | compare | 1/4 | 0.20 | 452 |
| kbq-0015 | anchor | 2/3 | 1.00 | 68 |
| kbq-0016 | anchor | 1/3 | 0.33 | 283 |
| kbq-0019 | ambiguous | 3/3 | 0.67 | 235 |
| kbq-0020 | ambiguous | 2/3 | 0.67 | 232 |
| kbq-0021 | direct | 2/4 | 0.67 | 358 |
| kbq-0022 | direct | 2/4 | 0.75 | 280 |
| kbq-0023 | direct | 2/4 | 0.50 | 268 |
| kbq-0024 | direct | 0/4 | — | 0 |
| kbq-0025 | direct | 3/4 | 1.00 | 279 |
| kbq-0026 | direct | 4/4 | 0.80 | 256 |
| kbq-0027 | constraint | 0/5 | 0.33 | 177 |
| kbq-0028 | constraint | 1/5 | 0.25 | 240 |
| kbq-0029 | constraint | 2/5 | 1.00 | 230 |
| kbq-0030 | constraint | 0/5 | 0.33 | 122 |
| kbq-0031 | troubleshoot | 1/4 | 0.67 | 117 |
| kbq-0032 | troubleshoot | 0/4 | 0.00 | 154 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 389 |
| kbq-0034 | troubleshoot | 2/5 | 0.60 | 307 |
| kbq-0035 | impact | 1/5 | 0.20 | 601 |
| kbq-0036 | impact | 0/5 | 0.00 | 232 |
| kbq-0037 | impact | 1/5 | 0.20 | 786 |
| kbq-0038 | synthesis | 0/5 | 0.00 | 410 |
| kbq-0039 | synthesis | 2/5 | 0.60 | 300 |
| kbq-0040 | anchor | 0/5 | 0.00 | 156 |
| kbq-0041 | direct | 3/5 | 1.00 | 262 |
| kbq-0042 | direct | 1/4 | 0.50 | 65 |
| kbq-0043 | direct | 0/5 | 0.00 | 387 |
| kbq-0044 | direct | 4/5 | 0.80 | 465 |
| kbq-0045 | direct | 3/4 | 1.00 | 268 |
| kbq-0046 | direct | 1/5 | 0.25 | 316 |
| kbq-0047 | constraint | 0/4 | — | 0 |
| kbq-0048 | constraint | 2/5 | 0.75 | 168 |
| kbq-0049 | constraint | 0/4 | 0.00 | 178 |
| kbq-0050 | constraint | 2/5 | 0.50 | 181 |
| kbq-0051 | troubleshoot | 2/5 | 0.50 | 352 |
| kbq-0052 | troubleshoot | 1/5 | 0.33 | 143 |
| kbq-0053 | troubleshoot | 0/5 | — | 0 |
| kbq-0054 | impact | 3/5 | 0.40 | 642 |
| kbq-0055 | impact | 0/5 | 0.33 | 212 |
| kbq-0056 | impact | 0/5 | 0.00 | 792 |
| kbq-0057 | synthesis | 2/5 | 0.40 | 464 |
| kbq-0058 | synthesis | 1/5 | 0.25 | 364 |
| kbq-0059 | compare | 1/5 | 0.33 | 226 |
| kbq-0060 | anchor | 3/4 | 0.75 | 300 |
| kbq-0061 | direct | 1/4 | 0.50 | 137 |
| kbq-0062 | direct | 3/4 | 0.75 | 147 |
| kbq-0063 | direct | 2/4 | 0.60 | 172 |
| kbq-0064 | constraint | 2/4 | 0.75 | 189 |
| kbq-0065 | constraint | 1/5 | 0.40 | 296 |
| kbq-0066 | troubleshoot | 0/4 | 1.00 | 109 |
| kbq-0067 | troubleshoot | 0/4 | — | 0 |
| kbq-0068 | impact | 1/5 | 0.60 | 678 |
| kbq-0069 | impact | 0/4 | — | 0 |
| kbq-0070 | synthesis | 0/4 | 0.00 | 193 |
| kbq-0071 | compare | 3/4 | 0.60 | 278 |
| kbq-0072 | compare | 1/4 | 0.20 | 288 |
| kbq-0073 | compare | 2/4 | 0.50 | 151 |
| kbq-0074 | anchor | 1/4 | 0.50 | 405 |
| kbq-0079 | ambiguous | 2/4 | 0.40 | 431 |
| kbq-0080 | ambiguous | 0/4 | 0.00 | 461 |
