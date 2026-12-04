# 最小答案评分报告

- 查询集：`D:\GitHub\Synaptex\eval\kb-qa\queries.jsonl`
- 运行：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\2026-12-04-5de72c4-base.jsonl`
- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ 0.6
- 精确阈值：返回点对任一期望点覆盖率 ≥ 0.5

## 总体

| 指标 | 值 |
| :--- | ---: |
| 参与打分 queries | 74 |
| 期望关键点 / 覆盖 | 37 / 318 |
| 关键点覆盖率 | 0.125 |
| 返回点精确率 | 0.108 |
| 平均 answer 字符数 | 313.703 |
| 平均 snippet 字符数 | 988.77 |
| 上下文压缩率 | 68.3% |
| 平均 answer token 估算 | 157.095 |
| 负样本空答案 | 6 / 6 |

## 按类型

| type | n | 关键点覆盖 | 精确率 | answer chars |
| :--- | ---: | ---: | ---: | ---: |
| ambiguous | 4 | 0 | 0.05 | 318.5 |
| anchor | 5 | 0.233 | 0.16 | 300.8 |
| compare | 6 | 0.158 | 0.133 | 329.167 |
| constraint | 13 | 0.197 | 0.185 | 288.769 |
| direct | 18 | 0.147 | 0.1 | 295.722 |
| impact | 10 | 0.04 | 0.06 | 317.7 |
| synthesis | 7 | 0.064 | 0.057 | 357.286 |
| troubleshoot | 11 | 0.095 | 0.091 | 336.909 |

## 每 query

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.00 | 255 |
| kbq-0002 | direct | 3/4 | 0.20 | 231 |
| kbq-0003 | direct | 0/4 | 0.00 | 323 |
| kbq-0004 | constraint | 1/4 | 0.20 | 253 |
| kbq-0005 | constraint | 2/3 | 0.40 | 368 |
| kbq-0006 | constraint | 3/3 | 0.40 | 234 |
| kbq-0007 | troubleshoot | 0/4 | 0.00 | 350 |
| kbq-0008 | troubleshoot | 0/4 | 0.00 | 192 |
| kbq-0009 | impact | 0/3 | 0.00 | 285 |
| kbq-0010 | impact | 0/4 | 0.00 | 489 |
| kbq-0011 | synthesis | 0/4 | 0.00 | 310 |
| kbq-0012 | synthesis | 1/4 | 0.20 | 339 |
| kbq-0013 | compare | 0/4 | 0.00 | 364 |
| kbq-0014 | compare | 0/4 | 0.00 | 202 |
| kbq-0015 | anchor | 2/3 | 0.40 | 358 |
| kbq-0016 | anchor | 0/3 | 0.00 | 303 |
| kbq-0019 | ambiguous | 0/3 | 0.00 | 290 |
| kbq-0020 | ambiguous | 0/3 | 0.20 | 405 |
| kbq-0021 | direct | 1/4 | 0.20 | 480 |
| kbq-0022 | direct | 0/4 | 0.00 | 453 |
| kbq-0023 | direct | 0/4 | 0.00 | 252 |
| kbq-0024 | direct | 0/4 | 0.00 | 306 |
| kbq-0025 | direct | 1/4 | 0.20 | 368 |
| kbq-0026 | direct | 0/4 | 0.00 | 351 |
| kbq-0027 | constraint | 0/5 | 0.20 | 163 |
| kbq-0028 | constraint | 0/5 | 0.00 | 322 |
| kbq-0029 | constraint | 0/5 | 0.20 | 240 |
| kbq-0030 | constraint | 0/5 | 0.00 | 299 |
| kbq-0031 | troubleshoot | 0/4 | 0.00 | 412 |
| kbq-0032 | troubleshoot | 0/4 | 0.00 | 344 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 423 |
| kbq-0034 | troubleshoot | 2/5 | 0.40 | 373 |
| kbq-0035 | impact | 1/5 | 0.20 | 308 |
| kbq-0036 | impact | 0/5 | 0.00 | 287 |
| kbq-0037 | impact | 0/5 | 0.00 | 286 |
| kbq-0038 | synthesis | 0/5 | 0.00 | 278 |
| kbq-0039 | synthesis | 0/5 | 0.00 | 379 |
| kbq-0040 | anchor | 0/5 | 0.00 | 303 |
| kbq-0041 | direct | 1/5 | 0.20 | 226 |
| kbq-0042 | direct | 2/4 | 0.40 | 228 |
| kbq-0043 | direct | 0/5 | 0.00 | 204 |
| kbq-0044 | direct | 1/5 | 0.20 | 201 |
| kbq-0045 | direct | 0/4 | 0.00 | 316 |
| kbq-0046 | direct | 0/5 | 0.00 | 290 |
| kbq-0047 | constraint | 0/4 | 0.00 | 313 |
| kbq-0048 | constraint | 0/5 | 0.20 | 261 |
| kbq-0049 | constraint | 0/4 | 0.00 | 344 |
| kbq-0050 | constraint | 1/5 | 0.40 | 321 |
| kbq-0051 | troubleshoot | 1/5 | 0.20 | 349 |
| kbq-0052 | troubleshoot | 1/5 | 0.20 | 111 |
| kbq-0053 | troubleshoot | 0/5 | 0.00 | 341 |
| kbq-0054 | impact | 1/5 | 0.40 | 288 |
| kbq-0055 | impact | 0/5 | 0.00 | 347 |
| kbq-0056 | impact | 0/5 | 0.00 | 310 |
| kbq-0057 | synthesis | 1/5 | 0.20 | 342 |
| kbq-0058 | synthesis | 0/5 | 0.00 | 460 |
| kbq-0059 | compare | 1/5 | 0.20 | 283 |
| kbq-0060 | anchor | 0/4 | 0.00 | 280 |
| kbq-0061 | direct | 0/4 | 0.00 | 229 |
| kbq-0062 | direct | 2/4 | 0.40 | 313 |
| kbq-0063 | direct | 0/4 | 0.00 | 297 |
| kbq-0064 | constraint | 1/4 | 0.20 | 236 |
| kbq-0065 | constraint | 1/5 | 0.20 | 400 |
| kbq-0066 | troubleshoot | 0/4 | 0.00 | 404 |
| kbq-0067 | troubleshoot | 1/4 | 0.20 | 407 |
| kbq-0068 | impact | 0/5 | 0.00 | 252 |
| kbq-0069 | impact | 0/4 | 0.00 | 325 |
| kbq-0070 | synthesis | 0/4 | 0.00 | 393 |
| kbq-0071 | compare | 2/4 | 0.20 | 375 |
| kbq-0072 | compare | 0/4 | 0.00 | 373 |
| kbq-0073 | compare | 1/4 | 0.40 | 378 |
| kbq-0074 | anchor | 2/4 | 0.40 | 260 |
| kbq-0079 | ambiguous | 0/4 | 0.00 | 236 |
| kbq-0080 | ambiguous | 0/4 | 0.00 | 343 |
