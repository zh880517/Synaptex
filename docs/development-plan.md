# Synaptex 后续开发计划

> 状态：M0 已完成（2026-12-05）；本计划覆盖 M1
> 基线：[architecture.md](architecture.md)、`eval/kb-qa/final-conclusion-2026-12-04.md`
> 原则：先补质量与可信度，再扩范围与来源，最后发布；每个里程碑必须有可复跑的验收。

## 1. 起点：M0 已经证明什么

**已证明：**

* 章节级检索有效：80 条 mlbb 探针上 docRecall@5 从 0.662 提到 **0.811**，sectionRecall **0.622**，MRR **0.566**，p95 **752ms**（评测原型；产品 HTTP 955ms）。
* 存在性 gate 对“KB 是否记录…”类问题有效：6 条负样本 FP 从 100% 降到 **0%**。
* 最小答案成立：KB 直接 top-5 + LLM 覆盖 **0.320**；章节网关 + DSH deep **0.764**（约 2.4 倍），输出平均 329 字、比 top-15 section 正文压缩约 89%。
* 工程闭环：47 项测试、MCP 三工具、`npm pack` 干净安装、Node 24 `init/check` 通过。

**尚未解决：**

| 问题 | 现状 | 影响 |
| :--- | :--- | :--- |
| citation 支持率 | 默认 78.4%；strict 93.4% 但 p95 20.3s | 答案可能“像对的”，引用不支撑 |
| auto 质量 | fast-first 覆盖 0.610，低于 deep 0.764 | 简单问题快，但复杂问题可能停在 fast |
| 通用拒答 | 只覆盖“是否记录…”形式 | 0% FP 不能外推到一般无答案问题 |
| 范围 | 单 KB、单项目 | 无法同时服务多个项目/公共知识 |
| 来源 | 只有 KB | 记忆工具里的条目无法参与检索 |
| 发布 | `private: true`，未上 registry | 只能源码/本地 tarball 使用 |

## 2. 目标与路线

**M1 目标：** 让最小答案在**多项目、多来源**下仍然“短、准、可引用”，并具备可发布、可回归的工程形态。

```mermaid
flowchart LR
    A["M1.1 答案质量<br/>citation / 拒答 / 延迟"] --> B["M1.2 多 KB 与范围<br/>project / global + 路由"]
    B --> C["M1.3 记忆工具联邦<br/>只读适配器"]
    C --> D["M1.4 发布与运维<br/>npm / CI / 升级门禁"]
    A -. 可并行 .- B
```

执行顺序：**M1.1 → M1.2 → M1.3 → M1.4**。M1.1 先解决所有接口共用的可信度问题；M1.2 会改 gateway/index 数据模型，放在 M1.3 之前；发布会把前三步的验收固化成门禁。

## 3. M1.1 答案质量与引用可信度

### 3.1 范围

1. **低成本 citation 校验**：默认路径不再全量调 LLM verifier，而是用确定性启发式判断“答案点是否被引用 section 支持”，只对低支持点做可选 LLM 复核。
2. **通用 answerability**：把“是否记录…”的存在性 gate 扩展为更一般的“检索结果是否足以回答”，并补充混合负样本。
3. **deep 延迟与稳定性**：限制 deep 总时长、单工具时长、重复查询；记录工具调用与模式分布。
4. **答案契约测试**：citation 不存在、空答案、超长、点数超限、非法 JSON 全部有测试。

### 3.2 任务

| # | 任务 | 产出 | 验收 |
| :--- | :--- | :--- | :--- |
| 1 | 实现 point-level citation 启发式检查：答案点与 cited section 的 token 覆盖、文件/符号锚点一致性、数字/否定词一致性 | `src/answer/citation-check.ts`；`AnswerService` 接入 | 对已有 citation 报告复算，能识别大部分不支持点 |
| 2 | 配置化校验强度：`off / heuristic / strict`；保留 `verifyCitations=true` 作为 strict | `types.ts`、`config.ts`、README | 三种模式可切换，默认 heuristic |
| 3 | 只对低支持点调用 LLM verifier；记录 verifier 调用数与耗时 | `citation-verifier.ts`、日志 | 支持率达到 ≥90%，同时 p95 ≤8s |
| 4 | answerability v2：检索分数 + 主体覆盖 + LLM `answerable=false` 组合判据；泛化到非“是否记录”问题 | `src/answer/service.ts`、`gateway` gate | 新增 20 条混合负样本 FP ≤10%；可回答题覆盖不下降 >2 点 |
| 5 | deep 工具治理：单次 search/expand 超时、deep 创建/`whenIdle` 各 15s 上限、同 query 结果复用、结果条数上限 | `dsh-answerer.ts`、`tool-state.ts` | auto p95 ≤8s；deep 成功率 ≥95% |
| 6 | 评测扩展：新增 20 条负样本 + 10 条多跳/综合题；补 answer 指标脚本 | `eval/kb-qa/queries.jsonl`、`answer-score.mjs` | 100+ 条可复跑；报告含模式/延迟/工具调用 |

### 3.3 验收

* citation 支持率（80 条抽检口径）从 78.4% 提到 **≥90%**，citation 缺失保持 **0**；p95 **≤8s**。
* 新增负样本 FP **≤10%**；可回答题语义覆盖不低于当前 auto 的 0.610（目标 0.65+）。
* deep 成功率 ≥95%，auto p95 ≤8s。
* `npm test` 新增 citation/answerability 测试全过。

### 3.4 M1.1 完成情况（2026-12-05）

状态：**已完成代码与评测集，103 项测试全过**。实际结果与目标有多项偏差/未测项，后续按实测口径执行：

| 项 | 目标 | 实测 | 说明 |
| :--- | :--- | :--- | :--- |
| citation heuristic | ≥90% | **82.8% precision / 82.8% recall**（74 点回放） | 单靠词面无法到 90%；默认保留 heuristic、不额外调 LLM |
| citation strict | ≥90% / p95≤8s | **46/49 = 93.9%**，missing 0；平均延迟 **4.6s** | 三档分流；target 达成，延迟留待 M1.2 前复测 |
| answerability | 负样本 FP ≤10% | **18/20 弃权 = FP 10%**；旧 74 正 0 误弃；新 10 多跳 0 误弃 | 阈值 0.045/0.355，按 104 条（20 新负 + 74 旧正 + 10 新多跳）校准 |
| citation 缺失 | 0 | fallback 修复后 **0**（kbq-0106 的 1 条悬空 citation 已修） | 抽取式降级现在也走结构校验 |
| 多跳答案 | 覆盖 0.65+ | LLM judge **0.44~0.53 / precision 0.94~1.0**（10 条，2 轮）；token 口径 0.15~0.23 | 答案能覆盖 2~4/4~5 个要点，但多跳题标签长、词面口径低估 |
| 延迟/模式 | auto p95≤8s | 可回答题 10 条平均 **3.3~3.7s**；fast 7~8 / deep 2~3；degraded 0（可回答题口径） | 有 2 条负样本进入答案生成，答案级 FP 10% |
| 30 条 citation | ≥90% | heuristic **84.6%（修复后；修复前 88.9% 含 1 missing）**；strict **93.9% / missing 0** | strict 可回答题平均 4.6s |
| answerability 实现 | v2（分数 + 主体覆盖 + LLM） | 简化为 **top1 lexical/score 双阈值** | 按 Lead 裁决；无主体覆盖/LLM 判据 |
| deep 成功率 | ≥95% | **未测**（deep 仅 2~3 条；strict run 0 条 deep） | 留待 M1.1b |
| 否定词一致性 | 计划任务 1 | **未实现**（只有 token/锚点/数字） | 留待 M1.1b |
| 旧 80 条覆盖 0.610 | 不低于 0.610 | **未在 M1.1 默认下复测** | 与 30 条跨集不可直接比较 |

**结论**：citation 默认 heuristic 不承诺 90%，90% 目标只在 strict 成立；answerability 按裁决简化为启发式；deep 成功率、否定词一致性、旧 80 条 0.610 基线均未测/未实现，需在 M1.1b 补；多跳答案覆盖不足。建议在 M1.2 前补 **M1.1b（多跳答案质量，0.5~1 天）**：优化 deep prompt 的“按子问题给点”、调 answer_points 粒度、补语义 judge，目标 judge coverage ≥0.60；其余 M1.1 项进入 M1.2 基线。

### 3.5 M1.1b 完成情况（2026-12-05，部分达成）

**改动**：答案输入每 section 预算 900→2400、prompt 总护栏 40000、输出预算 600→900；prompt 增加“多子问题先拆分、每子问题至少 1 点、每条只引用一个 section”的自条件化指令；`buildPrompt`/parse options 可测；评测增加可见性脚本与 judge 逐点诊断。

| 指标 | 结果 | 判定 |
| :--- | :--- | :--- |
| 10 条多跳 LLM judge coverage | 3 轮 0.62 / 0.56 / 0.53，mean **0.57** | 未达 0.60，高于 0.55 底线（较基线 ~0.49 +0.08） |
| 10 条多跳 precision | mean 0.95 | 达成 |
| 30 条 m1 负样本空答案 | 18/20（FP 10%） | 保持 |
| 30 条 m1 citation | 46/50 = 92%，missing 0 | 保持 |
| 旧 80 judge coverage | 0.582（M0 0.610，-0.028） | 高于 0.55 底线，但有取舍 |
| 30 条 m1 延迟 | 可回答题 3.1s；全 30 p50/p95/max = 504/8214/10528ms | p95 >8s，回退条件 #2 触发，Lead 豁免 |
| 测试 | 125/125 | 达成 |

**结论**：M1.1b 部分达成（0.57 vs 0.60），旧 80 -0.028；30 条 p95 8214ms 触发回退条件 #2。Lead 裁决保留 E2 默认（多跳 +0.08 的主要收益），p95 长尾与旧 80 回归列入 M1.1c/M1.2 跟踪；不标“完成”。后续 **M1.1c（可选）**：两遍生成/按子问题独立检索、`judge --details` 逐点诊断、或更强模型；先不做。

## 4. M1.2 多 KB 与项目/global 范围

### 4.1 设计

采用**增量方案**，不先拆多库：

* 配置新增 `sources[]`：`id / baseUrl / kbUri / project / enabled`；缺省时由现有 `openviking` 派生一个 source，保持向后兼容。
* `index.db` 增加 `source_id`（文档级）与 `project` 映射；迁移用 `PRAGMA user_version`，旧库自动补默认 source。
* 索引构建按 source 循环；`deleteMissing` 只在同一 source 内删除，避免多 KB 互相误删。
* Gateway 对启用的 source 并行 `find`，合并候选、按 `uri` 去重；项目条目优先，global 条目权重 ×0.9、配额 ≤2 条。
* 检索/答案接口增加可选 `project` / `scopes`；默认 = 当前项目 + global。没有项目上下文时只查 global。
* MCP 工具 schema 增加可选 `project`；HTTP `/api/search`、`/api/answer` 同样接受。

```mermaid
flowchart LR
    Q["query + project/scopes"] --> R["按 scope 选 source"]
    R --> F1["KB A find"]
    R --> F2["KB B find"]
    R --> F3["global find"]
    F1 --> M["合并候选<br/>去重 / 项目优先 / global 配额"]
    F2 --> M
    F3 --> M
    M --> S["rankSections<br/>section 指针"]
```

### 4.2 任务

| # | 任务 | 产出 | 验收 |
| :--- | :--- | :--- | :--- |
| 1 | `sources[]` 配置 + 旧配置迁移；`source_id/project` 写入 index | `config.ts`、`index/store.ts`、`index/build.ts` | 旧 `index.db` 可直接打开并补列 |
| 2 | 多 source 索引：逐个 listFiles/readContent、按 source 删除 | `buildIndex` | 两个 KB 索引总数正确，单 source 删除不误伤 |
| 3 | Gateway 扇出/合并：并行 find、去重、项目优先、global 权重与配额 | `gateway.ts`、`types.ts` | 双 KB 查询可命中各自 section |
| 4 | 接口透传 `project/scopes`：HTTP、MCP、CLI | `http.ts`、`mcp.ts`、`cli.ts` | 指定 project 只返回该项目 + global |
| 5 | 索引状态按 source 展示；检索日志记录 project | `/api/index/status`、`retrieval_log` | 状态/日志可复盘 |
| 6 | 评测：补 `must_not` 跨项目标注，跑 80 条回归 | `eval/kb-qa/` | 项目串味 0；docRecall 下降 ≤2 点 |

### 4.3 验收

* 两个真实 KB（如 `mlbb/battle` + `dsh_plugins`）可同时索引、检索。
* 指定项目查询不返回其它项目条目；global 条目按配额参与。
* 80 条回归 docRecall 不低于 0.79；p95 ≤1.2s。
* 旧数据目录升级不需要手工重建（或一条 `synaptex index` 自动补全）。

## 5. M1.3 记忆工具联邦

### 5.1 范围

只读接入其它记忆工具（先 OpenViking 记忆 / DSH 记忆），作为 **toolRef** 参与检索；不写入、不复制正文、不改变 KB 指针的优先级。联邦结果默认只做“补充候选”，答案 citation 仍以 KB 为准。

### 5.2 设计

```text
MemoryToolSource
  id
  search(query, { project?, limit, timeoutMs }): Promise<ToolHit[]>
  get?(entryId): Promise<ToolEntry>          // 后续 expand 用
```

* 适配器：HTTP 或 MCP；配置 `memoryTools[]`（transport/url/command、timeoutMs、scopeMap）。
* 查询时并行调用，单源超时 800ms，失败/超时只降级该源，不影响 KB 检索。
* 结果标准化为 `{ toolId, entryId, title, snippet, score, project }`；按 `toolId+entryId` 去重，最多 3 条。
* `SearchResponse` 增加 `toolRefs`；MCP `synaptex_search` 返回同样字段；`synaptex_expand` 后续支持 toolRef。
* 不实现 Agent 写入工具；不在本项目存记忆正文。

### 5.3 任务

| # | 任务 | 产出 | 验收 |
| :--- | :--- | :--- | :--- |
| 1 | 定义 `MemoryToolSource` 接口与 `toolRefs` 类型 | `types.ts`、`src/sources/` | 类型可被 gateway/HTTP/MCP 复用 |
| 2 | 两个只读适配器（HTTP memory / MCP memory），含超时与错误映射 | `src/sources/*.ts` | mock server 下单源超时不影响整体 |
| 3 | 联邦合并：并行、去重、配额、项目过滤 | `src/federation.ts` | 双源结果无重复、最多 3 条 |
| 4 | 接口透传：HTTP/MCP 返回 toolRefs；`sources` 参数开关 | `http.ts`、`mcp.ts` | 关闭联邦时输出与 M0 一致 |
| 5 | 评测：补 memory-tool mock 与延迟/超时用例 | `eval/kb-qa/`、tests | p95 增量 ≤300ms；超时率有记录 |

### 5.4 验收

* 联邦开启时，KB 结果保持原有排序与质量；toolRefs 只占尾部配额。
* 单源超时 800ms 触发降级，整体 p95 ≤1.5s。
* 无任何写入路径；工具侧删除/变更不会让本地存正文。
* 关闭联邦时，行为与 M0 完全一致。

## 6. M1.4 发布与运维

### 6.1 范围

* 发布 npm 全局包（先 dry-run + 内网 registry），补 LICENSE/NOTICE/仓库元数据。
* CI：Node 24 上 `npm ci`、`npm test`、`npm pack --dry-run`、干净目录安装冒烟。
* 升级门禁：DSH 升级、KB 大版本、schema 迁移必须跑 80 条检索 + 答案 + citation 回归。
* 可观测性：`/api/stats` 汇总检索量、延迟、degraded、反馈；日志不打印密钥。

### 6.2 任务

| # | 任务 | 产出 | 验收 |
| :--- | :--- | :--- | :--- |
| 1 | 包元数据：`private:false`、license、repository、files 校验 | `package.json`、`LICENSE`、`NOTICE` | `npm pack --dry-run` 清单正确 |
| 2 | GitHub Actions：Node 24 matrix + test + pack + install smoke | `.github/workflows/ci.yml` | PR 必过 |
| 3 | 发布脚本：`prepublishOnly` 构建、版本/CHANGELOG 检查 | `scripts/release.mjs` | 本地 dry-run 可跑 |
| 4 | 升级门禁脚本：读 recorded run 复算分数；live 回归清单 | `eval/kb-qa/gate.mjs` | 门槛不达标退出码非 0 |
| 5 | `/api/stats` + 结构化日志 | `http.ts`、`index/store.ts` | 可查看检索量/延迟/反馈 |
| 6 | 安装/升级/回滚文档 | README、CHANGELOG | 新机器按文档可完成 |

### 6.3 验收

* `npm pack` + 干净目录安装 + `synaptex check` 通过；Node 24 下 `answer` 通过。
* CI 绿色；release dry-run 通过。
* DSH 升级流程有清单：bump → dsh-check → 80 条回归 → citation 抽检 → 发布。
* 数据迁移前自动备份，失败可回滚。

## 7. 实验 backlog（不阻塞 M1）

| 项 | 触发条件 | 做法 | 决策规则 |
| :--- | :--- | :--- | :--- |
| Engram 图 | 新增 30+ 多跳/关联题，no-graph sectionRecall <0.55 或答案覆盖 <0.60 | 复用 `src/graph/`；词面边 + 可选 embedding 边 | 只有 sectionRecall/MRR 同时不降才考虑开启 |
| unit rerank | 提纯质量提升后 | extractor v2（更强校验、锚点、去重） | 至少 +2 点 sectionRecall 且 MRR 不降才开启 |
| embedding 语义召回 | 词面召回在 harder 集明显不足 | 远端 embedding（`text-embedding-3-small`）建向量索引 | 先离线评测，再决定是否进产品 |
| 会话/Agent 路由 | 有多个 DSH 会话/Agent 可选时 | 用查询 embedding 路由到合适会话 | 与本工具“检索网关”定位解耦，单独立项 |
| 答案/查询缓存 | deep p95 仍高 | 规范化 query + TTL 缓存 | 命中率与陈旧率可观测后再默认开 |

## 8. 排期、依赖、风险

### 8.1 排期（单人估算）

| 里程碑 | 估算 | 依赖 |
| :--- | ---: | :--- |
| M1.1 答案质量 | 4~5 天 | 无（可立即开始） |
| M1.2 多 KB/范围 | 5~7 天 | M1.1 的 answerability 接口稳定 |
| M1.3 记忆工具联邦 | 4~6 天 | M1.2 的 source/scope 模型 |
| M1.4 发布与运维 | 2~3 天 | M1.2 完成；M1.3 可后置 |
| **合计** | **约 3~4 周** | |

### 8.2 风险与处理

| 风险 | 影响 | 处理 |
| :--- | :--- | :--- |
| citation 启发式误判 | 误删好答案 / 放过坏引用 | 先离线复算 citation 报告；阈值可配置；strict 仍可兜底 |
| 通用拒答误拒 | 可回答题被弃权 | 负样本与正样本一起评；拒答阈值按类型校准 |
| 多 KB 分数不可比 | 某 KB 霸屏 | 每源配额 + 去重 + 项目优先；用双 KB 回归验证 |
| 联邦源不稳定 | 检索变慢 | 单源 800ms 超时、失败降级、总预算限制 |
| DSH 升级破坏 | answer 不可用 | 精确 pin + 升级门禁 + `dsh-check` |
| npm 包名/权限 | 无法发布 | 先 dry-run/内网 registry；包名与 LICENSE 提前确认 |
| 测试依赖真实服务 | CI 不稳定 | 单测用 fake/mock；live 评测独立脚本，不进 CI |

## 9. Definition of Done

每个里程碑完成需同时满足：

1. 代码合并，`npm test` 全过（新增测试覆盖新行为）。
2. 对应评测脚本可复跑，报告写入 `eval/kb-qa/reports/`。
3. 文档同步：`architecture.md` 的接口/数据模型/默认值、本计划的状态。
4. `git commit` 分段清晰；不提交 `dist/`、DB、`runs/`、`.codegraph/`。
5. 没有新增“默认开启但未证明收益”的实验特性。

## 10. 本计划不做什么

* 不写 KB、不做 KB 质量评估、不分析会话历史。
* 不默认开启 Engram 图或 unit rerank；没有 harder 数据集证据前保持关闭。
* 不做多用户、云端同步、公网服务。
* 不做代码符号索引（交给 CodeGraph/LSP）。
* 不在 M1 内做完整的多库拆分；先用单库 + source/scope 增量方案。
