# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\baseline-answer\full80-2026-12-04.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 28 / 318 |
| 关键点覆盖率 | 0.097 |
| 返回点精确率 | 0.262 |
| 平均 answer 字符数 | 172.338 |
| 平均 snippet 字符数 | 8854.054 |
| 上下文压缩率 | 98.1% |
| 平均 answer token 估算 | 86.351 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0.208 | 0.528 | 220 |
| anchor | 5 | 0.067 | 0.5 | 24.4 |
| compare | 6 | 0.325 | 0.564 | 281.167 |
| constraint | 13 | 0.092 | 0.186 | 96.769 |
| direct | 18 | 0.083 | 0.276 | 143.222 |
| impact | 10 | 0 | 0 | 258.8 |
| synthesis | 7 | 0.029 | 0.283 | 169.714 |
| troubleshoot | 11 | 0.105 | 0.208 | 222.909 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.00 | 385 |
| kbq-0002 | direct | 0/4 | 0.33 | 202 |
| kbq-0003 | direct | 0/4 | 0.40 | 301 |
| kbq-0004 | constraint | 0/4 | 0.00 | 195 |
| kbq-0005 | constraint | 2/3 | 0.67 | 146 |
| kbq-0006 | constraint | 1/3 | 0.20 | 217 |
| kbq-0007 | troubleshoot | 2/4 | 0.75 | 409 |
| kbq-0008 | troubleshoot | 0/4 | 0.00 | 161 |
| kbq-0009 | impact | 0/3 | 0.00 | 204 |
| kbq-0010 | impact | 0/4 | 0.00 | 368 |
| kbq-0011 | synthesis | 0/4 | 0.40 | 439 |
| kbq-0012 | synthesis | 0/4 | — | 0 |
| kbq-0013 | compare | 3/4 | 0.75 | 193 |
| kbq-0014 | compare | 1/4 | 0.50 | 380 |
| kbq-0015 | anchor | 0/3 | — | 0 |
| kbq-0016 | anchor | 1/3 | 0.50 | 122 |
| kbq-0019 | ambiguous | 0/3 | — | 0 |
| kbq-0020 | ambiguous | 1/3 | 1.00 | 243 |
| kbq-0021 | direct | 0/4 | — | 0 |
| kbq-0022 | direct | 0/4 | — | 0 |
| kbq-0023 | direct | 0/4 | 0.00 | 115 |
| kbq-0024 | direct | 0/4 | — | 0 |
| kbq-0025 | direct | 0/4 | 0.00 | 249 |
| kbq-0026 | direct | 0/4 | 0.00 | 139 |
| kbq-0027 | constraint | 0/5 | 0.00 | 210 |
| kbq-0028 | constraint | 1/5 | 0.25 | 207 |
| kbq-0029 | constraint | 0/5 | — | 0 |
| kbq-0030 | constraint | 0/5 | — | 0 |
| kbq-0031 | troubleshoot | 0/4 | 0.00 | 131 |
| kbq-0032 | troubleshoot | 0/4 | 0.00 | 145 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 216 |
| kbq-0034 | troubleshoot | 0/5 | 0.00 | 393 |
| kbq-0035 | impact | 0/5 | 0.00 | 241 |
| kbq-0036 | impact | 0/5 | 0.00 | 247 |
| kbq-0037 | impact | 0/5 | 0.00 | 315 |
| kbq-0038 | synthesis | 0/5 | — | 0 |
| kbq-0039 | synthesis | 1/5 | 0.20 | 310 |
| kbq-0040 | anchor | 0/5 | — | 0 |
| kbq-0041 | direct | 0/5 | — | 0 |
| kbq-0042 | direct | 4/4 | 1.00 | 144 |
| kbq-0043 | direct | 0/5 | — | 0 |
| kbq-0044 | direct | 0/5 | — | 0 |
| kbq-0045 | direct | 1/4 | 0.50 | 126 |
| kbq-0046 | direct | 0/5 | 0.33 | 258 |
| kbq-0047 | constraint | 0/4 | — | 0 |
| kbq-0048 | constraint | 0/5 | — | 0 |
| kbq-0049 | constraint | 0/4 | — | 0 |
| kbq-0050 | constraint | 0/5 | — | 0 |
| kbq-0051 | troubleshoot | 1/5 | 0.25 | 306 |
| kbq-0052 | troubleshoot | 1/5 | 0.33 | 172 |
| kbq-0053 | troubleshoot | 0/5 | — | 0 |
| kbq-0054 | impact | 0/5 | 0.00 | 449 |
| kbq-0055 | impact | 0/5 | — | 0 |
| kbq-0056 | impact | 0/5 | 0.00 | 418 |
| kbq-0057 | synthesis | 0/5 | 0.25 | 439 |
| kbq-0058 | synthesis | 0/5 | — | 0 |
| kbq-0059 | compare | 1/5 | 0.33 | 373 |
| kbq-0060 | anchor | 0/4 | — | 0 |
| kbq-0061 | direct | 1/4 | 0.75 | 313 |
| kbq-0062 | direct | 0/4 | 0.00 | 152 |
| kbq-0063 | direct | 0/4 | 0.00 | 194 |
| kbq-0064 | constraint | 0/4 | — | 0 |
| kbq-0065 | constraint | 0/5 | 0.00 | 283 |
| kbq-0066 | troubleshoot | 0/4 | 0.50 | 148 |
| kbq-0067 | troubleshoot | 1/4 | 0.25 | 371 |
| kbq-0068 | impact | 0/5 | 0.00 | 346 |
| kbq-0069 | impact | 0/4 | — | 0 |
| kbq-0070 | synthesis | 0/4 | — | 0 |
| kbq-0071 | compare | 3/4 | 0.60 | 295 |
| kbq-0072 | compare | 0/4 | 0.20 | 316 |
| kbq-0073 | compare | 0/4 | 1.00 | 130 |
| kbq-0074 | anchor | 0/4 | — | 0 |
| kbq-0079 | ambiguous | 1/4 | 0.25 | 421 |
| kbq-0080 | ambiguous | 1/4 | 0.33 | 216 |
