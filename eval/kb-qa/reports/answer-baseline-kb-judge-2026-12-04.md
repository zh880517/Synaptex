# 最小答案 LLM 评审

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\baseline-answer\full80-2026-12-04.jsonl`
- 语义覆盖：候选答案覆盖参考点的比例
- 精确率：候选点中直接回答问题的比例

| 指标 | 值 |
| :--- | ---: |
| queries | 74 |
| 关键点覆盖 | 98/318（0.32） |
| 返回点精确率 | 0.91 |
| 平均 answer 字符 | 172.338 |
| 平均 answer token 估算 | 86.351 |

| id | type | 覆盖 | 精确率 | answer chars |
| :--- | :--- | ---: | ---: | ---: |
| kbq-0001 | direct | 2/4 | 0.80 | 385 |
| kbq-0002 | direct | 1/4 | 0.33 | 202 |
| kbq-0003 | direct | 3/4 | 1.00 | 301 |
| kbq-0004 | constraint | 1/4 | 0.75 | 195 |
| kbq-0005 | constraint | 2/3 | 0.67 | 146 |
| kbq-0006 | constraint | 1/3 | 0.80 | 217 |
| kbq-0007 | troubleshoot | 3/4 | 1.00 | 409 |
| kbq-0008 | troubleshoot | 1/4 | 1.00 | 161 |
| kbq-0009 | impact | 3/3 | 1.00 | 204 |
| kbq-0010 | impact | 3/4 | 1.00 | 368 |
| kbq-0011 | synthesis | 3/4 | 0.80 | 439 |
| kbq-0012 | synthesis | 0/4 | — | 0 |
| kbq-0013 | compare | 4/4 | 1.00 | 193 |
| kbq-0014 | compare | 3/4 | 1.00 | 380 |
| kbq-0015 | anchor | 0/3 | — | 0 |
| kbq-0016 | anchor | 2/3 | 1.00 | 122 |
| kbq-0019 | ambiguous | 0/3 | — | 0 |
| kbq-0020 | ambiguous | 1/3 | 1.00 | 243 |
| kbq-0021 | direct | 0/4 | — | 0 |
| kbq-0022 | direct | 0/4 | — | 0 |
| kbq-0023 | direct | 1/4 | 0.50 | 115 |
| kbq-0024 | direct | 0/4 | — | 0 |
| kbq-0025 | direct | 0/4 | 1.00 | 249 |
| kbq-0026 | direct | 1/4 | 0.67 | 139 |
| kbq-0027 | constraint | 2/5 | 0.67 | 210 |
| kbq-0028 | constraint | 3/5 | 1.00 | 207 |
| kbq-0029 | constraint | 0/5 | — | 0 |
| kbq-0030 | constraint | 0/5 | — | 0 |
| kbq-0031 | troubleshoot | 3/4 | 1.00 | 131 |
| kbq-0032 | troubleshoot | 0/4 | 1.00 | 145 |
| kbq-0033 | troubleshoot | 0/5 | 0.75 | 216 |
| kbq-0034 | troubleshoot | 0/5 | 1.00 | 393 |
| kbq-0035 | impact | 0/5 | 1.00 | 241 |
| kbq-0036 | impact | 1/5 | 1.00 | 247 |
| kbq-0037 | impact | 1/5 | 1.00 | 315 |
| kbq-0038 | synthesis | 0/5 | — | 0 |
| kbq-0039 | synthesis | 4/5 | 1.00 | 310 |
| kbq-0040 | anchor | 0/5 | — | 0 |
| kbq-0041 | direct | 0/5 | — | 0 |
| kbq-0042 | direct | 4/4 | 1.00 | 144 |
| kbq-0043 | direct | 0/5 | — | 0 |
| kbq-0044 | direct | 0/5 | — | 0 |
| kbq-0045 | direct | 2/4 | 1.00 | 126 |
| kbq-0046 | direct | 3/5 | 1.00 | 258 |
| kbq-0047 | constraint | 0/4 | — | 0 |
| kbq-0048 | constraint | 0/5 | — | 0 |
| kbq-0049 | constraint | 0/4 | — | 0 |
| kbq-0050 | constraint | 0/5 | — | 0 |
| kbq-0051 | troubleshoot | 3/5 | 1.00 | 306 |
| kbq-0052 | troubleshoot | 2/5 | 1.00 | 172 |
| kbq-0053 | troubleshoot | 0/5 | — | 0 |
| kbq-0054 | impact | 1/5 | 0.80 | 449 |
| kbq-0055 | impact | 0/5 | — | 0 |
| kbq-0056 | impact | 2/5 | 1.00 | 418 |
| kbq-0057 | synthesis | 3/5 | 1.00 | 439 |
| kbq-0058 | synthesis | 0/5 | — | 0 |
| kbq-0059 | compare | 3/5 | 1.00 | 373 |
| kbq-0060 | anchor | 0/4 | — | 0 |
| kbq-0061 | direct | 3/4 | 0.75 | 313 |
| kbq-0062 | direct | 1/4 | 0.75 | 152 |
| kbq-0063 | direct | 1/4 | 1.00 | 194 |
| kbq-0064 | constraint | 0/4 | — | 0 |
| kbq-0065 | constraint | 1/5 | 0.80 | 283 |
| kbq-0066 | troubleshoot | 1/4 | 1.00 | 148 |
| kbq-0067 | troubleshoot | 2/4 | 0.75 | 371 |
| kbq-0068 | impact | 3/5 | 1.00 | 346 |
| kbq-0069 | impact | 0/4 | — | 0 |
| kbq-0070 | synthesis | 0/4 | — | 0 |
| kbq-0071 | compare | 4/4 | 1.00 | 295 |
| kbq-0072 | compare | 2/4 | 1.00 | 316 |
| kbq-0073 | compare | 2/4 | 1.00 | 130 |
| kbq-0074 | anchor | 0/4 | — | 0 |
| kbq-0079 | ambiguous | 2/4 | 1.00 | 421 |
| kbq-0080 | ambiguous | 4/4 | 1.00 | 216 |
