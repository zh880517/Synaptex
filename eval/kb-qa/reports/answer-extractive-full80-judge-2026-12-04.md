# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\2026-12-04-5de72c4-base.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 87/318（0.288） |
| 返回点精确率 | 0.443 |
| 平均 answer 字符 | 313.703 |
| 平均 answer token 估算 | 157.095 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 0/4 | 0.00 | 255 |
| kbq-0002 | direct | 3/4 | 0.60 | 231 |
| kbq-0003 | direct | 0/4 | 0.20 | 323 |
| kbq-0004 | constraint | 1/4 | 0.60 | 253 |
| kbq-0005 | constraint | 3/3 | 0.40 | 368 |
| kbq-0006 | constraint | 3/3 | 0.60 | 234 |
| kbq-0007 | troubleshoot | 1/4 | 0.40 | 350 |
| kbq-0008 | troubleshoot | 2/4 | 0.40 | 192 |
| kbq-0009 | impact | 2/3 | 0.20 | 285 |
| kbq-0010 | impact | 0/4 | 0.80 | 489 |
| kbq-0011 | synthesis | 2/4 | 0.80 | 310 |
| kbq-0012 | synthesis | 1/4 | 0.60 | 339 |
| kbq-0013 | compare | 1/4 | 0.20 | 364 |
| kbq-0014 | compare | 2/4 | 0.20 | 202 |
| kbq-0015 | anchor | 3/3 | 0.40 | 358 |
| kbq-0016 | anchor | 0/3 | 0.00 | 303 |
| kbq-0019 | ambiguous | 0/3 | 0.00 | 290 |
| kbq-0020 | ambiguous | 2/3 | 0.40 | 405 |
| kbq-0021 | direct | 1/4 | 0.20 | 480 |
| kbq-0022 | direct | 1/4 | 0.80 | 453 |
| kbq-0023 | direct | 1/4 | 0.80 | 252 |
| kbq-0024 | direct | 0/4 | 0.00 | 306 |
| kbq-0025 | direct | 1/4 | 0.40 | 368 |
| kbq-0026 | direct | 0/4 | 0.20 | 351 |
| kbq-0027 | constraint | 2/5 | 0.80 | 163 |
| kbq-0028 | constraint | 1/5 | 0.60 | 322 |
| kbq-0029 | constraint | 1/5 | 0.40 | 240 |
| kbq-0030 | constraint | 0/5 | 0.00 | 299 |
| kbq-0031 | troubleshoot | 1/4 | 0.20 | 412 |
| kbq-0032 | troubleshoot | 0/4 | 0.40 | 344 |
| kbq-0033 | troubleshoot | 0/5 | 0.00 | 423 |
| kbq-0034 | troubleshoot | 2/5 | 0.60 | 373 |
| kbq-0035 | impact | 1/5 | 0.80 | 308 |
| kbq-0036 | impact | 1/5 | 0.60 | 287 |
| kbq-0037 | impact | 0/5 | 1.00 | 286 |
| kbq-0038 | synthesis | 0/5 | 0.00 | 278 |
| kbq-0039 | synthesis | 1/5 | 0.60 | 379 |
| kbq-0040 | anchor | 0/5 | 0.00 | 303 |
| kbq-0041 | direct | 1/5 | 0.40 | 226 |
| kbq-0042 | direct | 2/4 | 0.40 | 228 |
| kbq-0043 | direct | 0/5 | 0.60 | 204 |
| kbq-0044 | direct | 1/5 | 0.40 | 201 |
| kbq-0045 | direct | 0/4 | 0.60 | 316 |
| kbq-0046 | direct | 2/5 | 0.40 | 290 |
| kbq-0047 | constraint | 0/4 | 0.40 | 313 |
| kbq-0048 | constraint | 1/5 | 0.40 | 261 |
| kbq-0049 | constraint | 1/4 | 0.40 | 344 |
| kbq-0050 | constraint | 1/5 | 0.80 | 321 |
| kbq-0051 | troubleshoot | 2/5 | 0.60 | 349 |
| kbq-0052 | troubleshoot | 1/5 | 0.40 | 111 |
| kbq-0053 | troubleshoot | 1/5 | 0.20 | 341 |
| kbq-0054 | impact | 2/5 | 0.60 | 288 |
| kbq-0055 | impact | 1/5 | 0.40 | 347 |
| kbq-0056 | impact | 0/5 | 0.00 | 310 |
| kbq-0057 | synthesis | 1/5 | 0.60 | 342 |
| kbq-0058 | synthesis | 3/5 | 0.60 | 460 |
| kbq-0059 | compare | 3/5 | 0.40 | 283 |
| kbq-0060 | anchor | 1/4 | 0.60 | 280 |
| kbq-0061 | direct | 1/4 | 0.40 | 229 |
| kbq-0062 | direct | 2/4 | 0.40 | 313 |
| kbq-0063 | direct | 2/4 | 0.80 | 297 |
| kbq-0064 | constraint | 2/4 | 0.80 | 236 |
| kbq-0065 | constraint | 1/5 | 0.80 | 400 |
| kbq-0066 | troubleshoot | 1/4 | 0.20 | 404 |
| kbq-0067 | troubleshoot | 2/4 | 0.20 | 407 |
| kbq-0068 | impact | 0/5 | 0.40 | 252 |
| kbq-0069 | impact | 0/4 | 0.00 | 325 |
| kbq-0070 | synthesis | 1/4 | 0.20 | 393 |
| kbq-0071 | compare | 2/4 | 0.20 | 375 |
| kbq-0072 | compare | 1/4 | 0.80 | 373 |
| kbq-0073 | compare | 3/4 | 0.80 | 378 |
| kbq-0074 | anchor | 2/4 | 1.00 | 260 |
| kbq-0079 | ambiguous | 1/4 | 0.60 | 236 |
| kbq-0080 | ambiguous | 2/4 | 0.80 | 343 |
