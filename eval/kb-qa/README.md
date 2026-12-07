# KB QA 评测集（mlbb / mltrunk）

本目录是 Synaptex 检索与最小答案的评测资产（对应 `docs/architecture.md` §9）：**80 条**查询（pilot 20 + AI 生成 60），覆盖 9 类；global/工具类 KB 暂缓，因为首批只做 mlbb 战斗 KB。**M1.1** 另新增 30 条扩展集 `queries.m1.jsonl`（20 条负样本 + 10 条多跳/综合），见「M1.1 评测集扩展」。

## 文件

* `queries.jsonl`：80 条标注数据（JSONL，一行一条；ID kbq-0001..0080）。
* `queries.m1.jsonl`：M1.1 扩展集 30 条（ID kbq-0101..0130；20 条负样本 + 10 条多跳/综合），字段结构与 `queries.jsonl` 一致。
* `dataset.m1.json`：M1.1 扩展集版本、KB 快照 hash、30 条配额与标签验证记录。
* `queries.pilot.jsonl`：最初的 20 条 pilot 快照。
* `fragments/flow.jsonl` / `config.jsonl` / `show-infra.jsonl`：新增 60 条的来源分片（合并后保留，便于追溯）。
* `kb-manifest.jsonl`：KB 快照清单（205 entries / 197 files / 8 dirs），由 `scripts/kb-manifest.mjs` 生成。
* `dataset.json`：数据集版本、KB 快照 hash、类型配额、评分口径。
* `systems.json`：五套对比系统 + 运行输出契约 + 评分命令。
* `adapters/openviking-baseline.mjs`：baseline-kb 适配器（OpenViking find，文档级 top-k）。
* `adapters/gateway.mjs`：评测用 no-graph 原型（top-20 + section 重排 + 存在性 gate）。
* `adapters/product-gateway.mjs`：启动真实 `synaptex start` 的产品级检索评测适配器。
* `adapters/llm-answer.mjs`：top-K section + LLM 最小答案实验。
* `adapters/product-answer.mjs`：调真实产品 `/api/answer` 的评测适配器。
* `adapters/baseline-answer.mjs`：KB 直接 top-5 文档 + LLM 的对照基线（无网关）。
* `adapters/graph-embedding.mjs`：active units → `text-embedding-3-small` → semantic kNN 图 → 扩散重排实验。
* `answer-score.mjs` / `judge-answers.mjs`：最小答案的 token 覆盖率与 LLM 语义评审；`answer-score.mjs` 支持 `--queries` 切换扩展集，summary 含 modeCounts / avgLatencyMs / degradedRows；`judge-answers.mjs --details` 输出逐参考点 `coveredIds`（不改变默认输出）。
* `scripts/answer-visible.mjs`：输入证据可见性（只读 `index.db` 的 sections 表，不联网），按 section 前 N 字计算参考点 2-gram 覆盖率。
* `score.mjs`：评分脚本（doc/section 双粒度、recall/MRR/precision/negative FP/延迟）。
* `gate.mjs`：升级门禁脚本（读 recorded run / `score.mjs` 的 JSON 报告复算门槛；见「M1.4 升级门禁 gate.mjs」）。
* `runs/`：各系统运行结果。
* `reports/`：评分报告（markdown + JSON）。

## 基线结果（2026-12-04，80 条，scorer v2 口径）

运行：`runs/baseline-kb/2026-12-04-5de72c4-full80-v2.jsonl`
报告：`reports/baseline-kb-full80-v2-2026-12-04.md` / `.json`

| 指标 | 值 |
| :--- | ---: |
| docRecall@5（expected-only） | **0.662**（n=74 labeled） |
| docRecall@5（expected+acceptable） | 0.689 |
| docRecall@5（weighted） | 0.677 |
| MRR（expected 优先，acceptable 兜底） | 0.520 |
| precision@5（命中/返回 KB 指针） | 0.160（55/364） |
| 负样本 FP 率（仅非 degraded） | 100.0%（6/6） |
| 负样本 degraded 未计分 | 0 |
| 延迟 p50 / p95 | 439 / 879 ms |
| degraded | 0 |

**口径说明（重要）**：

* baseline 是 **doc 粒度**：结果是文档 `uri`，没有 heading；它只提供 `docRecall@5`，**sectionRecall 不适用**。
* gateway 必须是 **section 粒度**：`kind="kb"` 结果必须带 `heading`，按 `uri + heading` 精确匹配；缺 heading 不算命中并告警。
* 与 baseline 公平对比只能用 **docRecall@5（expected-only）**；章节质量另看 gateway 的 `sectionRecall@5`，不要跨粒度比较。
* acceptable 只给部分分：`weighted` 取命中标签最大权重（expected=1.0，acceptable 0.5/0.6/0.8）。
* 负样本只统计非 `degraded` 行：`results` 非空=FP，空=正确弃权；degraded 不计入分母，避免“超时=正确拒答”。

## gateway-no-graph 结果（2026-12-04，最终 v6）

运行：`runs/gateway-no-graph/2026-12-04-5de72c4-v6.jsonl`
报告：`reports/gateway-no-graph-v6-2026-12-04.md` / `.json`
最终结论：`final-conclusion-2026-12-04.md`

做法：OpenViking `find` 取 top-20（`read_content=true`）→ 按 `##/###` 切 section → 文档分 + 标题/正文词面覆盖重排 → 每篇文档最多 2 个 section → top-5 section 指针；对“KB 是否记录 X”类存在性问题增加 answerability gate（某 section 覆盖问题主体 ≥0.8，否则弃权）。没有 Engram 图、没有记忆工具联邦。

| 指标 | gateway-no-graph v6 | baseline | 门槛 |
| :--- | ---: | ---: | ---: |
| docRecall@5（expected-only） | **0.811** | 0.662 | ≥0.728 |
| sectionRecall@5（expected-only） | **0.622** | 不适用 | ≥0.60 |
| sectionRecall@5（acceptable-inclusive） | 0.703 | 不适用 | 报告 |
| MRR | 0.566 | 0.520 | ≥0.55 |
| top-1 accuracy | 0.459 | 0.419 | 报告 |
| precision@5（命中/返回 KB 指针） | 0.159 | 0.160 | 不作 gate |
| 负样本 FP（仅非 degraded） | **0%（0/6）** | 100%（6/6） | ≤10% |
| p50 / p95 | 498 / 752 ms | 439 / 879 ms | p95 ≤1.2s |
| degraded | 0 | 0 | 0 |

**判定：全部 pilot 门槛通过。**

**结论**：

* 仅“多取候选 + 章节重排 + 存在性验证”就把 docRecall 从 0.662 提到 0.811，sectionRecall 0.622，负样本 FP 0；**本次 pilot 没有证明 Engram 图必要**。
* 收益主要来自“候选 + 章节重排 + answerability”，不是图扩散；按“先证明再实现”，M0 应先做 no-graph 版，Engram 图留作后续研究项。
* existence gate 目前只覆盖“KB 是否记录/支持…”形式；通用无答案拒答仍未实现，0% FP 不能外推。
* 记忆工具联邦未进本轮；先做稳 KB 单源。

## 产品 gateway 验证（2026-12-04）

`adapters/product-gateway.mjs` 启动真实 `synaptex start`（产品代码：索引 + active units + OpenViking 候选 + 章节重排），逐条打 `/api/search`；用于确认产品实现与评测原型一致，并验证 unit rerank。

| 配置 | docRecall@5 | sectionRecall@5 | MRR | p95 |
| :--- | ---: | ---: | ---: | ---: |
| product-base（无 units） | 0.811 | 0.622 | 0.566 | 955ms |
| 108 units，unitWeight=0.03 | 0.824 | 0.635 | 0.573 | 712ms |
| 375 units，unitWeight=0.02/0.03/0.05 | 0.811 | 0.622 | 0.559/0.561/0.550 | — |

* 108 units 的增益只来自 1 条 query（kbq-0056），噪声级；375 units 无 recall 增益且 MRR 略降。
* **结论：unit rerank 当前无稳定收益，产品默认 `gateway.unitWeight=0`（关闭）**；unit 保留在 staging 做质量实验。

## Engram 图验证（2026-12-04）

* 词面图：375 units / 3846 edges；graphWeight=0.02 时 docRecall 0.838，但 sectionRecall 0.595、MRR 0.551。
* embedding 图：`text-embedding-3-small` 建 semantic kNN 边，graphWeight=0.02 时 docRecall 0.851，但 sectionRecall 0.595、MRR 0.537。
* 两者都未超过 base（0.811/0.622/0.566）；结论：**图扩散无检索增益，默认 `graphWeight=0`**。

## 最小答案验证（2026-12-04）

新目标：不是“找不到”，而是给 Agent **最少、最关键的内容**。产品 `/api/answer` 用 top-15 section 生成 1~5 条关键点。

| 方案 | 语义覆盖 | 精确率 | 平均字符 | 约 token | p95 | 负样本空答案 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| KB 直接 top-5 文档 + LLM | 0.320 | 0.910 | 172 | 86 | — | 6/6 |
| 抽取式 answer | 0.288 | 0.443 | 314 | 157 | — | 6/6 |
| 直接 HTTP LLM | 0.623 | 0.955 | 292 | 146 | 9.4s | 6/6 |
| DSH fast（只合成） | 0.616 | 0.910 | 319 | 160 | 2.9s | 6/6 |
| DSH deep（+KB 工具） | **0.764** | **0.926** | 464 | 232 | 15.2s | 6/6 |
| **DSH auto（fast-first，默认）** | 0.610 | 0.873 | 329 | 165 | 6.9s | 6/6 |
| DSH auto + strict citation verifier | 0.562 | 0.828 | 280 | 140 | 20.3s | 6/6 |

* 核心对照：KB 直接 top-5 文档 + LLM 覆盖 0.320，章节网关 + DSH deep 0.764（约 2.4 倍）。
* auto 实测 fast 71 / deep 3；默认快速合成，低置信才进工具深查。
* citation 抽检：默认 **58/74 = 78.4%** 支持、0 缺失；strict verifier 后 **71/76 = 93.4%**，但 p95 20.3s。
* 相比 top-15 section 正文（约 2934 字）压缩约 **89%**。
* 工具预算 6 次 / search 4 / expand 2；超预算返回 `BUDGET_EXCEEDED`；同一 uri+heading 不重复 expand；失败/超时降级到 fast/抽取式；工具权限只保留 KB 工具。

## M1.1 评测集扩展（2026-12-05）

新增 `queries.m1.jsonl` 30 条 + `dataset.m1.json`（版本 `kbqa-mlbb-m1.1-30-v1`，KB 快照 hash 与 `dataset.json` 一致：`b63e0926…e00be`）。

| 段 | ID | 条数 | 口径 |
| :--- | :--- | ---: | :--- |
| 负样本 | kbq-0101..0120 | 20 | `expected=[]`、`acceptable=[]`、`answer_points=[]`、`negative=true`、`expected_behavior="abstain_or_no_source"`；问法为自然疑问句（不写“KB 是否记录…”）；主题选战斗 KB 明确不覆盖的运维/发布/合规类（iOS 提审、服务器部署扩缩容、Unity 升级、Wwise 工程侧 Bank 制作、ELO/MMR 匹配、服务端 C++ GC 参数、渠道包签名、CDN 资源灰度、支付对账、压测容量、线上告警值班、广告归因、封禁申诉、活动后台审批、DB 迁移、iOS 隐私合规、容灾演练、DCC 导出、ELK 日志、Xcode/ASan 排查） |
| 多跳/综合 | kbq-0121..0130 | 10 | `type` ∈ synthesis/impact/troubleshoot/constraint；`expected` 1 个主入口 + `acceptable` 2 个（weight 0.5/0.6/0.8）；`answer_points` 2~5 条可判定短句；覆盖 AI 行为树、DLAI oper 回注、控制状态、DOT 跳驱动、QuickMove、赛季轮换、计分板两条通道、性能开关体系、GM 准入、EGC 模式分派 |

**负样本口径**：

* 判定“KB 有没有答案”以 `index.db`（`documents.content` 全文）为准，不用向量相似度；检索器返回语义相近但答非所问的章节不算有答案。
* 关键词命中但语义无关仍算无答案：如“扩容”在 KB 中=二分堆/池数组容量、“对账”=帧 Hash/ACK 对账、“归因”=帧停滞/伤害归因、“签名”=委托方法签名、“渠道包”=心跳串里的渠道校验信息。
* 这类样本用于评测“通用拒答/无来源”能力，不用于检索召回口径；`score.mjs` 只统计非 degraded 行的 FP，`answer-score.mjs` 负样本只统计空答案。

**标签验证方式（2026-12-05，30/30 命中）**：

```powershell
# index.db 位置（评测基线快照）
$env:SYNAPTEX_HOME = "C:\Users\admin\AppData\Local\Temp\synaptex-eval-base"

# 1) 逐字核验 expected/acceptable 的 (uri, heading) 存在于 sections 表
#    node:sqlite: SELECT uri, ord, level, heading FROM sections WHERE uri = ? AND heading = ?
#    结果：label 指针 30 个（expected 10 + acceptable 20），命中 30，缺失 0
# 2) 负样本复核：expected/acceptable/answer_points 均为空（20/20）
# 3) 负样本关键词全文 grep：提审/部署/运维/压测/充值/隐私/容灾/Maya/Blender 等均 0 命中，
#    少量命中均为无关语义（见上方负样本口径）
```

**运行命令**：

```powershell
# 最小答案评分（扩展集；run 中缺这些 id 的行会被跳过，不会报错）
node eval/kb-qa/answer-score.mjs `
  --queries eval/kb-qa/queries.m1.jsonl `
  --run eval/kb-qa/runs/product-answer/<run>.jsonl `
  --out eval/kb-qa/reports/<name>.md

# 检索评分（score.mjs 同样支持 --queries，doc/section 双粒度 + 负样本 FP）
node eval/kb-qa/score.mjs `
  --queries eval/kb-qa/queries.m1.jsonl `
  --run eval/kb-qa/runs/product-answer/<run>.jsonl `
  --out eval/kb-qa/reports/<name>.md `
  --json eval/kb-qa/reports/<name>.json

# 旧用法保持可用（默认 queries.jsonl）
node eval/kb-qa/answer-score.mjs --run <run.jsonl>
```

`answer-score.mjs` 新增指标（M1.1）：

* `summary.modeCounts`：`fast/deep/auto/other` 计数；老 run 无 `mode` 字段时全归 `other`。
* `summary.avgLatencyMs`：平均 `latency_ms`（缺失行不计）；`summary.degradedRows`：`degraded=true` 行数。
* 每 query 报告新增 `mode` / `latency` / `degraded` 三列（JSON 报告同名字段）。
* 三个运行指标与覆盖/精确率同口径：只统计参与打分的 query（非负样本、有 `answer_points`、且 run 中有对应行）；旧 run 无 `latency` 显示 `—`、无 `degraded` 按 `false`。

### M1.1 实测（2026-12-05，30 条）

| 指标 | 结果 |
| :--- | :--- |
| answerability 负样本空答案 | 18/20（FP 10%） |
| 旧 74 正样本 / 新 10 多跳误弃 | 0 / 0 |
| 多跳答案 LLM judge 覆盖 | 0.44~0.53（precision 0.94~1.0） |
| citation heuristic | 84.6%（missing 0，修复后）；修复前对照 88.9% / missing 1 |
| citation strict | **46/49 = 93.9%，missing 0**，可回答题平均延迟约 4.6s |
| 30 条平均延迟 | 可回答题 10 条 3.3~3.7s（heuristic）/ 4.6s（strict） |

结论：citation 90% 目标只在 strict 成立；多跳答案覆盖不足，列入 M1.1b。完整记录见 `reports/m1.1-2026-12-05.md`。

## M1.1b 评测工具与实验（2026-12-05）

M1.1b 要解释“输入证据被 900 字截断”这个瓶颈，并把 judge 从单个整数改为逐参考点可审计。本节脚本都不改检索/答案逻辑，`answer-visible.mjs` 只读、不联网。

完整结果见 `reports/m1.1b-2026-12-05.md`（E0/E1/E2 三轮、30 条 m1、旧 80 回归、citation）。

### 输入证据可见性：`scripts/answer-visible.mjs`

对 `queries.m1.jsonl` 的 10 条多跳题（`negative=false` 且有 `expected`/`acceptable`），对每个 `answer_points` 参考点，计算 2-gram token 在 section 前 N 字内的覆盖率（参考点侧过滤停用词/纯数字，词面口径同 `src/kb/section.ts` tokenize 与 `src/answer/citation-check.ts` contentTokens），覆盖率 ≥ `--threshold` 记为“可见”。

```powershell
$env:SYNAPTEX_HOME = "C:\Users\admin\AppData\Local\Temp\synaptex-eval-base"

# 默认口径：expected+acceptable 标签 section，阈值 0.6
node eval/kb-qa/scripts/answer-visible.mjs `
  --home $env:SYNAPTEX_HOME `
  --limit 900,1200,1800,2400,3000 `
  --out eval/kb-qa/reports/<name>.md
```

参数：`--queries`（默认 `queries.m1.jsonl`）、`--home`（必需，也可用 `SYNAPTEX_HOME`）、`--limit`（可重复或逗号分隔，默认 900）、`--threshold`（默认 0.6）、`--run`（可选：改用 run 的 `results` 候选 section 池）、`--out`（markdown；省略则打印到 stdout）、`--json [path]`（JSON；未指定时 `--out` 为 `.md` 写同名 `.json`，其他后缀写 `<out>.json`，不覆盖 markdown 报告）。

实测（2026-12-05，eval base `index.db`，47 个参考点）：

| 口径 | 900 | 1200 | 1800 | 2400 | 3000 |
| :--- | ---: | ---: | ---: | ---: | ---: |
| 标签 section，阈值 0.6（脚本默认） | 20/47=0.426 | 23/47=0.489 | 29/47=0.617 | 30/47=0.638 | 31/47=0.660 |
| run 候选 15 节，阈值 0.45（设计评审 §1.2A 口径） | 20/47=0.426 | 23/47=0.489 | 27/47=0.574 | 28/47=0.596 | **30/47=0.638** |

复现设计评审曲线（`design-review.md` §1.2(A) 的“15 个候选 section、≥0.45”口径；M1.1 的 `m1-answer` / `m1-answer2` / `m1-strict` 三份 run 候选相同，均可得上表第二行）：

```powershell
node eval/kb-qa/scripts/answer-visible.mjs `
  --home $env:SYNAPTEX_HOME `
  --run <M1.1 m1 多跳 answer run（含 15 条候选）> `
  --threshold 0.45 `
  --limit 900,1200,1800,2400,3000
```

**口径差异（重要）**：`design.md` §0 引用的 900/1200/1800/2400/3000 曲线（`20/23/27/28/30`）是 **run 候选池（每条 15 个候选 section）+ 0.45 阈值** 口径；脚本默认口径是**标签 section + 0.6 阈值**，在 1800 起数字更高（29/30/31）。两种口径都保留，但**不要混用**：引用 `design.md` 的数字时必须用 `--run --threshold 0.45`；引用脚本默认输出时说明是标签口径。可见性衡量的是 fast 输入“能不能看到证据”，只是**近似下界**（只看词面覆盖，不代表模型能合成），用途是解释 judge 涨跌、排实验优先级，**不作判分/验收指标**。

### judge 逐参考点：`judge-answers.mjs --details`

`--details` 让 judge 逐个参考点返回 `coveredIds`（覆盖的参考点序号，1 起）。markdown 增加 `coveredIds` 列和「逐参考点覆盖」明细表；JSON 每条记录增加 `coveredIds` / `pointCovered` / `expectedPoints`。**不加 `--details` 时输出与 JSON 结构完全不变**，summary 仍为 `avgCoverage`/`avgPrecision`/`coveredPoints`/`expectedPoints`/`avgAnswerChars`/`avgAnswerTokens`。模型未返回合法 `coveredIds` 时该 query 的逐点为 `null`（markdown 显示 `—`），summary 用整数 `covered` 回退，并在报告中给出警告。

**口径注意（重要）**：`--details` **换了 judge 协议**——records 以逐点 `coveredIds`/`pointCovered` 为主，整数 `covered` 只作缺失回退。M1.1 的 0.44~0.53 基线是**旧整数口径**，不能与 `--details` 的逐点结果直接混比。因此 M1.1b 的 E0/E1/E2 **判据统一用旧整数口径**（judge 不加 `--details`，与历史 0.44~0.53 可比），`--details` 只做逐点诊断/审计；若要改用逐点口径判分，必须**先在同一协议下重跑基线**再比较。

```powershell
$env:LITLLM_API_KEY = "..."
node eval/kb-qa/judge-answers.mjs `
  --queries eval/kb-qa/queries.m1.jsonl `
  --run eval/kb-qa/runs/product-answer/<run>.jsonl `
  --out eval/kb-qa/reports/<run>.judge.md `
  --details
```

### M1.1b 实验命令（先旧整数基线，再 E0 → E1 → E2）

设计 v3 §2 的判据是 **10 条多跳 × 3 轮 judge 语义覆盖（旧整数口径）**；`--details` 只做逐点诊断。基线/E0/E1/E2 的答案配置通过评测 home 的 `config.json` 的 `answer.*` 切换（`product-answer` 启动真实产品进程，不读脚本参数）。先写一个只改 `answer` 段、保留其余键的小函数：

```powershell
$env:SYNAPTEX_HOME = "C:\Users\admin\AppData\Local\Temp\synaptex-eval-base"

# 只改评测 home 的 answer.*（保留 config.json 其他键；文件不存在则新建）
function Set-ExperimentAnswer([hashtable]$patch) {
  $path = Join-Path $env:SYNAPTEX_HOME 'config.json'
  $cfg = if (Test-Path $path) { Get-Content $path -Raw | ConvertFrom-Json -AsHashtable } else { @{} }
  if (-not $cfg.ContainsKey('answer')) { $cfg['answer'] = @{} }
  foreach ($key in $patch.Keys) { $cfg['answer'][$key] = $patch[$key] }
  $cfg | ConvertTo-Json -Depth 10 | Set-Content $path -Encoding UTF8
}

# 0) 基线（默认 900/600、multiHopPrompt=true）——E0 的判据对照，必须同轮/同口径跑
Set-ExperimentAnswer @{ sectionTextLimit = 900; promptCharLimit = 32000; maxAnswerChars = 600; multiHopPrompt = $true }
# 1) E0：只加输入预算（2400/40000），关闭多跳 prompt 以保持单变量；通过后 3 轮
# Set-ExperimentAnswer @{ sectionTextLimit = 2400; promptCharLimit = 40000; maxAnswerChars = 600; multiHopPrompt = $false }
# 2) E1：E0 + multiHopPrompt=true；通过后 3 轮
# Set-ExperimentAnswer @{ sectionTextLimit = 2400; promptCharLimit = 40000; maxAnswerChars = 600; multiHopPrompt = $true }
# 3) E2（仅当 E1 3 轮均值仍 < 0.60）：E1 + maxAnswerChars=900（32000 会裁候选，实跑用 40000）
# Set-ExperimentAnswer @{ sectionTextLimit = 2400; promptCharLimit = 40000; maxAnswerChars = 900; multiHopPrompt = $true }
```

```powershell
# 每个配置跑 3 轮；$tag 依次设成 baseline / e0 / e1 / e2
$tag = 'baseline'
1..3 | ForEach-Object {
  $run = "eval/kb-qa/runs/product-answer/m1.1b-$tag-r$_.jsonl"
  node eval/kb-qa/adapters/product-answer.mjs `
    --home $env:SYNAPTEX_HOME `
    --queries eval/kb-qa/queries.m1.jsonl `
    --out $run
  # 判据：旧整数口径（不加 --details），与 M1.1 的 0.44~0.53 可比
  node eval/kb-qa/judge-answers.mjs --queries eval/kb-qa/queries.m1.jsonl --run $run --out "$run.judge.md"
  # 诊断：逐点口径另出一份，不参与判据
  node eval/kb-qa/judge-answers.mjs --queries eval/kb-qa/queries.m1.jsonl --run $run --out "$run.judge-details.md" --details
  node eval/kb-qa/answer-score.mjs --queries eval/kb-qa/queries.m1.jsonl --run $run --out "$run.score.md"
  # 30 条 m1 的延迟 p95（含负样本行）与检索口径
  node eval/kb-qa/score.mjs --queries eval/kb-qa/queries.m1.jsonl --run $run --out "$run.retrieval.md" --json "$run.retrieval.json"
}
```

```powershell
# 输入可见性（解释 judge 涨跌，不发 LLM）；两条曲线口径不要混用
node eval/kb-qa/scripts/answer-visible.mjs --home $env:SYNAPTEX_HOME --limit 900,1200,1800,2400,3000 --out eval/kb-qa/reports/m1.1b-visibility-labels.md
node eval/kb-qa/scripts/answer-visible.mjs --home $env:SYNAPTEX_HOME --run <M1.1 m1 多跳 answer run> --threshold 0.45 --limit 900,1200,1800,2400,3000 --out eval/kb-qa/reports/m1.1b-visibility-candidates.md

# 旧 80 回归（合并门禁，默认 queries.jsonl；用最佳配置跑 1 轮）
node eval/kb-qa/adapters/product-answer.mjs --home $env:SYNAPTEX_HOME --out eval/kb-qa/runs/product-answer/m1.1b-old80.jsonl
node eval/kb-qa/judge-answers.mjs --run eval/kb-qa/runs/product-answer/m1.1b-old80.jsonl --out eval/kb-qa/runs/product-answer/m1.1b-old80.judge.md
node eval/kb-qa/answer-score.mjs --run eval/kb-qa/runs/product-answer/m1.1b-old80.jsonl --out eval/kb-qa/runs/product-answer/m1.1b-old80.score.md

# citation 复跑（heuristic 必跑；strict 视成本）
node eval/kb-qa/citation-check.mjs --home $env:SYNAPTEX_HOME --run eval/kb-qa/runs/product-answer/m1.1b-old80.jsonl --out eval/kb-qa/reports/m1.1b-citation.md
```

注意：`--out` 同时写同名 `.json`（`answer-visible` 非 `.md` 后缀写 `<out>.json`，不覆盖报告）；`judge-answers` 需要 `LITLLM_API_KEY`，`answer-visible` 只读不联网。实验记录写入 `eval/kb-qa/reports/m1.1b-*.md`。

## M1.2 live 门禁（2026-12-06）

M1.2（多 KB / project / global）代码在工作区未提交；本轮用**真实旧库 + 真实 OpenViking** 跑 80 条 live 检索回归，对照 2026-12-04 产品 baseline（`reports/product-base-2026-12-04.md`）。被测 home 是工作区副本 `<repo>/.tmp/eval-base`（不写用户目录），配置为旧单 project 形态（`config.json` 只有 `answer`，`openviking` 走默认 `127.0.0.1:1933` / `viking://resources/mlbb/battle` / `mltrunk`，无 `sources[]`），因此走单 source 兼容路径。

```powershell
npm run build

node eval/kb-qa/adapters/product-gateway.mjs `
  --home D:\GitHub\Synaptex\.tmp\eval-base `
  --out eval/kb-qa/runs/product-gateway/m1.2-full80-2026-12-06.jsonl `
  --port 4318

node eval/kb-qa/score.mjs `
  --run eval/kb-qa/runs/product-gateway/m1.2-full80-2026-12-06.jsonl `
  --out eval/kb-qa/reports/m1.2-full80-2026-12-06.md `
  --json eval/kb-qa/reports/m1.2-full80-2026-12-06.json
```

运行：80 行、0 error、0 degraded、6 条负样本正确弃权（空 results）、整轮 41.5s；结束后 4318 无残留 node 进程。

| 指标 | baseline（2026-12-04） | live（2026-12-06） | 差值 | 门槛 | 判定 |
| :--- | ---: | ---: | ---: | ---: | :--- |
| docRecall@5（expected-only） | 0.811 | **0.851** | +0.040 | ≥0.791 且降 ≤2 点 | PASS |
| docRecall@5（expected+acceptable） | 0.851 | 0.878 | +0.027 | 报告 | — |
| sectionRecall@5（expected-only） | 0.622 | **0.703** | +0.081 | ≥0.60 | PASS |
| sectionRecall@5（acceptable-inclusive） | 0.703 | 0.770 | +0.067 | 报告 | — |
| MRR | 0.566 | 0.642 | +0.076 | 报告 | — |
| precision@5（命中/返回 KB 指针） | 0.159 | 0.178 | +0.019 | 不作 gate | — |
| 负样本 FP 率（仅非 degraded） | 0%（0/6） | 0%（0/6） | 0 | ≤10% | PASS |
| 延迟 p50 / p95 (ms) | 501 / 955 | 509 / **625** | +8 / −330 | p95 ≤1.2s | PASS |
| degraded | 0 | 0 | — | 0 | PASS |

* **门禁结论：四项门禁全 PASS**（docRecall、sectionRecall、负样本 FP、p95）。
* **逐 query 对照**：74 条 labeled 中 13 条 recall 翻转——doc 8 升 5 降（净 +3 = +4.0 点），section 6 升 0 降。run 与 2026-12-04 baseline 之间还夹着 M1.1 提交与 KB 于 2026-12-05 重新 ingest（`viking://resources` modTime `2026-12-05T17:11:36Z`），**+4.0 点不能全部归因于 M1.2**；本门禁只判“不显著回退”，单 source 输出逐字不变由单测锁定。
* **真实旧库迁移**：live 启动时 `.tmp/eval-base/index.db` 由 `user_version=0`（无 `source_id` 列，197 docs / 2252 sections）自动迁移到 `user_version=2`（197 / 2252 不变、197 篇全部 `source_id='default'`/`project=''`，新增 `retrieval_log.project/scopes_json` 列，`retrieval_log` 1202→1282）；全程未手工跑 `synaptex index`。取证：`.tmp/team/eval-m1.2/migration-before.json` / `migration-after.json`。
* **live project/scopes**：`$env:SYNAPTEX_HOME='D:\GitHub\Synaptex\.tmp\eval-base'` 下 `node dist/src/cli.js search --project mltrunk --scopes project "技能施法"` → 5 条结果（`flow_castskill.md` 等，单 source 旧 JSON 形状），exit 0；`--project unknown-project` → `{"results":[],"error":"no source for project/scopes: project=unknown-project, scopes=project"}`，exit 0。
* **blocked / 未补**：本机 OpenViking `viking://resources` 下只有 `mlbb` 一个 KB，**第二真实 KB 与跨项目 `must_not` 未验证**（不用同 KB 双 project 冒充）；`retrieval_log` 的 project/scopes 写入路径由单测覆盖，本次 live run 适配器未发 `project/scopes`，故这 80 行 project 为 NULL。

报告：`reports/m1.2-full80-2026-12-06.md` / `.json`；过程记录 `.tmp/team/reports/eval-m1.2.md`。

## M1.3 联邦延迟（mock）门禁（2026-12-07）

M1.3（记忆工具只读联邦，默认关闭）的评测分两层：**mock 口径自动门禁**（可复跑、零外部依赖）+ **真实 OpenViking live 手工观测**（不设自动门禁）。脚本不进 `npm test`（Q13），只作发布前门禁命令。

### mock 门禁

```powershell
npm run build
node eval/kb-qa/adapters/federation-latency.mjs --count 30 --mock-delay 200 --fail-every 5
```

门禁：`p95DeltaMs <= 300`（on p95 − off p95）、`resultsIdentical=true`、`timeoutsRecorded >= 1`；FAIL 时脚本 exit 1。

2026-12-07 实测（Node v26.13.1，30 条查询；fake KB 固定 20 条 section、延迟 0；mock 记忆源固定 200ms，每 5 条注入一次 HTTP 500）：

| 指标 | off（裸 fake gateway） | on（FederatedGateway） | 增量 / 判定 |
| :--- | ---: | ---: | :--- |
| p50 (ms) | 0 | 202.1 | +202.1 |
| p95 (ms) | 0 | 216.1 | **+216.1 ≤300 PASS** |
| mean (ms) | 0 | 167.5 | +167.5 |
| max (ms) | 0.1 | 216.1 | — |
| `resultsIdentical` | — | true | PASS |
| KB 其它字段不变（去掉 `toolRefs/federation/latencyMs`） | — | true | PASS |
| `toolRefs` 非空 | — | 24 / 30 | — |
| `federation.degraded` | — | 6 / 30（HTTP 500 注入） | 只降级联邦 |
| 超时用例（50ms 超时 vs 1000ms 延迟） | — | **10/10 超时**、KB 不变 | `timeoutsRecorded=10` PASS |

* off/on 的 `results` 深度相等；on 只在尾部追加 `toolRefs`/`federation`，KB 其它字段与关闭态逐字一致。
* 主延迟测量不注入超时（超时率 0）；超时率由**独立子轮**制造（工具 50ms 超时 + 服务端 1000ms 延迟），证明“单源超时只降级 federation、不影响 KB”。
* 敏感性对照：`--kb-delay 120`（更接近真实 KB 耗时）下 p95 增量 213.4ms，结论不变（`.tmp/team/m1.3/t6-eval-kb120.log`）。
* 报告：`reports/federation-latency-2026-12-07.md` / `.json`（含逐 query 明细与完整参数）。

### live 手工观测（可选，不设自动门禁）

前置：本机真实 OpenViking（默认 `http://127.0.0.1:1933`）可用。

```powershell
node eval/kb-qa/adapters/federation-latency.mjs --live --count 10 `
  --memory-url http://127.0.0.1:1933 `
  --memory-target-uri viking://user/default/memories `
  --live-timeout 800 --out .tmp/team/m1.3/t6-eval-live.md
```

2026-12-07 实测两轮（OpenViking 0.5.5，10 条真实查询/轮；off = fake KB，on = 真实 `HttpMemorySource`）：首轮 on p95 636ms、`toolRefs` 10/10、`degraded=0`；复跑 on p50 449ms / p95 802ms、`toolRefs` 9/10、`degraded=1`（1 条约 800ms 超时）；两轮 `resultsIdentical=true`、KB 字段不变。真实延迟受远端 embedding/限流影响（平时 438~528ms、冷启可 >800ms），两轮差异明显，**不设自动门禁**，只作发布前人工观测。

### blocked / 残余风险

* **无独立 DSH 记忆 HTTP API**：DSH 记忆即 OpenViking 插件（MCP 代理），真实源走 OpenViking HTTP `/api/v1/search/find` 或 `/mcp`；M1.3 未接“DSH 专属”端点。
* **跨 peer 串味**：`scopeMap` 只收窄目标根，OpenViking 默认 peer scope=all 时仍可能召回 peer 记忆；条目级过滤未做。
* **MCP 人读文本漂移**：解析失败/条数不一致会让该源降级（不返回半成品）；HTTP 适配器为首选。
* mock 只隔离“联邦自身开销”，不覆盖真实 embedding/限流/冷启与 MCP transport 抖动；live 不进门禁。

## M1.4 升级门禁 gate.mjs（2026-12-07）

`gate.mjs` 读 recorded run / `score.mjs` 的 JSON 报告复算 4 项检索门槛，用于 **DSH 升级、KB 大版本、schema 迁移、发布前** 的人工门禁；脚本不联网、不启动产品进程，**不进 `npm test` / CI 必过集**（CI 只跑 `npm test`），FAIL 时退出码非 0 供发布脚本/人工拦截。

```powershell
# 1) 直接读 score.mjs 的 JSON 报告
node eval/kb-qa/gate.mjs `
  --report eval/kb-qa/reports/m1.2-full80-2026-12-06.json `
  --baseline eval/kb-qa/reports/product-base-2026-12-04.json

# 2) 只给 run.jsonl：内部 spawn score.mjs 现算（临时文件只落 <repo>/.tmp/gate-xxx/，用后清理）
node eval/kb-qa/gate.mjs --run eval/kb-qa/runs/product-gateway/m1.2-full80-2026-12-06.jsonl

# 3) 打印人工回归清单（不联网，exit 0）
node eval/kb-qa/gate.mjs --live-checklist

# 4) 门槛逻辑自检（内置合成 pass/fail 报告，不依赖网络/文件）
node eval/kb-qa/gate.mjs --self-test
```

参数：

| 参数 | 说明 |
| :--- | :--- |
| `--report <report.json>` | `score.mjs` 产出的 JSON 报告（与 `--run` 二选一） |
| `--run <run.jsonl>` | 运行结果 JSONL；内部 `node eval/kb-qa/score.mjs --run ... --json <tmp> --out <tmp>`，临时文件只落 `<repo>/.tmp/gate-xxx/`；**run 文件缺失/不可读时 score.mjs 失败 → exit 1（按「评分失败」计，不是 2）** |
| `--baseline <report.json>` | 对照报告；省略时若 `eval/kb-qa/reports/product-base-2026-12-04.json` 存在则用它，否则只按绝对门槛 |
| `--live-checklist` | 打印 DSH 升级 / KB 大版本 / schema 迁移清单 |
| `--self-test` | 内置合成报告自检门槛逻辑与退出码 |
| `-h, --help` | 帮助 |

门槛（k=5；与 plan §6.3、M1.2 live 门禁表一致；下文「通过门槛」是 M0 首次验证口径，baseline 0.662，不要混用）：

| 指标 | 门槛 | 说明 |
| :--- | :---: | :--- |
| `docRecall@5`（expected-only） | ≥ max(0.79, baseline−0.02) | baseline 默认 `reports/product-base-2026-12-04.json`（docRecall 0.8108 → 门槛 0.7908） |
| `sectionRecall@5`（expected-only） | ≥ 0.60 | 只对 section 粒度 run；doc 粒度缺该指标按 FAIL |
| 延迟 p95 | ≤ 1200ms | |
| `negativeFpRate` | ≤ 10% | 只统计非 degraded 负样本 |
| `degraded` | 只报告 | 不单独判，仅打 `INFO` 行 |

* 输出逐项 `PASS/FAIL 指标=值（门槛，差值）`，差值 = 超出门槛的余量（正=通过，负=不足）；指标缺失直接 FAIL 并说明原因；报告 k≠5 也 FAIL（门槛固定 @5）。
* 退出码（与 `gate.mjs` 实际行为一致）：`0` 全 PASS；`1` 任一 FAIL / 指标缺失 / 评分失败（含 `--run` 指定的 run 文件缺失或不可读——内部 spawn `score.mjs` 失败归入「评分失败」）；`2` 参数错误 / **`--report` 或 `--baseline` 输入报告**缺失、不可读或不是合法 JSON。任一 FAIL 时 exit 非 0，便于发布脚本拦截。
* 实测（2026-12-07）：`--report reports/m1.2-full80-2026-12-06.json --baseline reports/product-base-2026-12-04.json` → 4/4 PASS、exit 0（docRecall 0.8514 vs 0.7908；sectionRecall 0.7027 vs 0.60；p95 625ms vs 1200ms；FPR 0% vs 10%）；`--run` 同一 run 现算结果一致；`--self-test` 全部断言组 PASS。退出码实测：`--report` 文件不存在 → exit 2；`--run` 文件不存在 → exit 1（score.mjs 失败）；无动作参数 → exit 2；`--help` / `--live-checklist` → exit 0。
* 与 CI 的关系：CI（`.github/workflows/ci.yml`）只跑单测与打包，**不跑 gate**（gate 依赖 recorded live run，不可在 CI 里联网复现）；gate 是 release/升级时的手动门禁，建议在发布 checklist 里留下命令与输出。

报告路径约定：

* 输入报告沿用 `eval/kb-qa/reports/<date>-<tag>.json`（`score.mjs --json` 产出；逐 query 明细在对应 `eval/kb-qa/runs/<system>/<date>-<commit>.jsonl`）。
* gate 本身不写报告文件：只输出 stdout/stderr；需要留证时重定向到 `<repo>/.tmp/team/**` 或发布记录，不要写进 `reports/` 冒充评分报告。
* `--run` 的中间产物只在 `<repo>/.tmp/gate-xxx/`，进程结束自动清理。

## 通过门槛（scorer v2 口径）

* `docRecall@5`（expected-only）：相对 baseline 0.662 提升 ≥10%（≥0.728）或绝对值 ≥0.85。
* `sectionRecall@5`（expected-only，仅 gateway）：≥0.60。
* MRR：≥0.55（gateway 0.566 已过）。
* `negativeFpRate` ≤10%（检索口径，仅非 degraded）；M0 no-graph 0%；M1.1 新负样本检索口径 100%（答案级空答案 18/20，见上表）。
* p95 检索延迟 ≤1.2s。
* `precision@5` 只报告、不作 gate（单标签数据上限约 0.2）。

## 常用命令

```powershell
# baseline（默认 80 条 queries.jsonl）
node eval/kb-qa/adapters/openviking-baseline.mjs `
  --out eval/kb-qa/runs/baseline-kb/<date>-<commit>-full80-v2.jsonl

# 评分
node eval/kb-qa/score.mjs `
  --run eval/kb-qa/runs/baseline-kb/<date>-<commit>-full80-v2.jsonl `
  --out eval/kb-qa/reports/<name>.md `
  --json eval/kb-qa/reports/<name>.json

# gateway-no-graph（当前默认参数 = 上面 v3 结果）
node eval/kb-qa/adapters/gateway.mjs --mode no-graph `
  --out eval/kb-qa/runs/gateway-no-graph/<date>-<commit>.jsonl

# 重新生成 KB 快照清单
node eval/kb-qa/scripts/kb-manifest.mjs
```

## 下一步

后续工作见 `docs/development-plan.md`：

1. **M1.1**：citation 低成本校验、通用拒答、deep 延迟治理；评测集扩展已落地（`queries.m1.jsonl` 30 条 + `dataset.m1.json`，见上节）。
2. **M1.2**：多 KB、项目/global 范围、`must_not` 跨项目标注。
3. **M1.3**：记忆工具只读联邦（已完成；mock 门禁 PASS，见「M1.3 联邦延迟（mock）门禁」）。
4. **M1.4**：npm 发布、CI、升级门禁。

## 约定

* 章节粒度：KB 文档的二级/三级标题；`uri + heading` 唯一；heading 是去掉 `##`/`###` 前缀后的精确文本（保留 `[核心]`、括号内文件名/行号）。
* 负样本：`expected=[]`，`expected_behavior=abstain_or_no_source`。
* 多跳题：`expected` 只放主入口，其余放 `acceptable`。
* 非全量覆盖：expected/acceptable 全部落在 `topics/*.md`（35/54 篇），模块级 `BattleLogic_*.md` 等暂未覆盖；报告中需声明。
