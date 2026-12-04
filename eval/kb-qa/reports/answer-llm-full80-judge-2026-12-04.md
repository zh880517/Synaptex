# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\answer-llm\full80-2026-12-04.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 183/318（0.587） |
| 返回点精确率 | 0.968 |
| 平均 answer 字符 | 275.838 |
| 平均 answer token 估算 | 138.108 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 3/4 | 1.00 | 346 |
| kbq-0002 | direct | 3/4 | 1.00 | 129 |
| kbq-0003 | direct | 4/4 | 1.00 | 391 |
| kbq-0004 | constraint | 4/4 | 1.00 | 279 |
| kbq-0005 | constraint | 3/3 | 1.00 | 126 |
| kbq-0006 | constraint | 3/3 | 1.00 | 130 |
| kbq-0007 | troubleshoot | 3/4 | 1.00 | 494 |
| kbq-0008 | troubleshoot | 4/4 | 1.00 | 286 |
| kbq-0009 | impact | 3/3 | 1.00 | 244 |
| kbq-0010 | impact | 4/4 | 1.00 | 550 |
| kbq-0011 | synthesis | 3/4 | 1.00 | 263 |
| kbq-0012 | synthesis | 3/4 | 1.00 | 323 |
| kbq-0013 | compare | 4/4 | 1.00 | 199 |
| kbq-0014 | compare | 3/4 | 1.00 | 452 |
| kbq-0015 | anchor | 2/3 | 1.00 | 68 |
| kbq-0016 | anchor | 1/3 | 1.00 | 283 |
| kbq-0019 | ambiguous | 3/3 | 1.00 | 235 |
| kbq-0020 | ambiguous | 2/3 | 1.00 | 232 |
| kbq-0021 | direct | 2/4 | 1.00 | 358 |
| kbq-0022 | direct | 3/4 | 1.00 | 280 |
| kbq-0023 | direct | 2/4 | 1.00 | 268 |
| kbq-0024 | direct | 0/4 | — | 0 |
| kbq-0025 | direct | 3/4 | 1.00 | 279 |
| kbq-0026 | direct | 4/4 | 1.00 | 256 |
| kbq-0027 | constraint | 2/5 | 1.00 | 177 |
| kbq-0028 | constraint | 3/5 | 1.00 | 240 |
| kbq-0029 | constraint | 4/5 | 1.00 | 230 |
| kbq-0030 | constraint | 1/5 | 1.00 | 122 |
| kbq-0031 | troubleshoot | 3/4 | 1.00 | 117 |
| kbq-0032 | troubleshoot | 0/4 | 1.00 | 154 |
| kbq-0033 | troubleshoot | 0/5 | 1.00 | 389 |
| kbq-0034 | troubleshoot | 3/5 | 1.00 | 307 |
| kbq-0035 | impact | 1/5 | 1.00 | 601 |
| kbq-0036 | impact | 1/5 | 1.00 | 232 |
| kbq-0037 | impact | 2/5 | 1.00 | 786 |
| kbq-0038 | synthesis | 1/5 | 1.00 | 410 |
| kbq-0039 | synthesis | 5/5 | 1.00 | 300 |
| kbq-0040 | anchor | 3/5 | 1.00 | 156 |
| kbq-0041 | direct | 3/5 | 1.00 | 262 |
| kbq-0042 | direct | 1/4 | 0.50 | 65 |
| kbq-0043 | direct | 2/5 | 1.00 | 387 |
| kbq-0044 | direct | 5/5 | 1.00 | 465 |
| kbq-0045 | direct | 3/4 | 1.00 | 268 |
| kbq-0046 | direct | 4/5 | 1.00 | 316 |
| kbq-0047 | constraint | 0/4 | — | 0 |
| kbq-0048 | constraint | 5/5 | 1.00 | 168 |
| kbq-0049 | constraint | 1/4 | 1.00 | 178 |
| kbq-0050 | constraint | 2/5 | 1.00 | 181 |
| kbq-0051 | troubleshoot | 4/5 | 1.00 | 352 |
| kbq-0052 | troubleshoot | 2/5 | 1.00 | 143 |
| kbq-0053 | troubleshoot | 0/5 | — | 0 |
| kbq-0054 | impact | 4/5 | 1.00 | 642 |
| kbq-0055 | impact | 3/5 | 1.00 | 212 |
| kbq-0056 | impact | 1/5 | 1.00 | 792 |
| kbq-0057 | synthesis | 4/5 | 1.00 | 464 |
| kbq-0058 | synthesis | 1/5 | 1.00 | 364 |
| kbq-0059 | compare | 2/5 | 0.67 | 226 |
| kbq-0060 | anchor | 4/4 | 1.00 | 300 |
| kbq-0061 | direct | 1/4 | 1.00 | 137 |
| kbq-0062 | direct | 3/4 | 0.75 | 147 |
| kbq-0063 | direct | 3/4 | 1.00 | 172 |
| kbq-0064 | constraint | 2/4 | 1.00 | 189 |
| kbq-0065 | constraint | 4/5 | 1.00 | 296 |
| kbq-0066 | troubleshoot | 1/4 | 1.00 | 109 |
| kbq-0067 | troubleshoot | 0/4 | — | 0 |
| kbq-0068 | impact | 3/5 | 0.80 | 678 |
| kbq-0069 | impact | 0/4 | — | 0 |
| kbq-0070 | synthesis | 1/4 | 0.75 | 193 |
| kbq-0071 | compare | 4/4 | 1.00 | 278 |
| kbq-0072 | compare | 3/4 | 1.00 | 288 |
| kbq-0073 | compare | 2/4 | 0.75 | 151 |
| kbq-0074 | anchor | 2/4 | 1.00 | 405 |
| kbq-0079 | ambiguous | 2/4 | 0.80 | 431 |
| kbq-0080 | ambiguous | 3/4 | 0.80 | 461 |
