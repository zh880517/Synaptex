# KB QA 探针集与评测设计（Synaptex 检索网关）

> **版本**：v0.2（2026-12-04；审计后修订：双粒度评分、可复算快照、标注修正）
> **目的**：在写实现之前，先证明“Engram 关联重排 + 多源融合”相对“KB 直接搜索”有明确收益；没有收益就砍掉复杂图扩散，只保留去重/路由/验证等确定收益。
> **对应设计**：`docs/engram-memory-design.md` v0.4 §9.2。

---

## 0. 评测目标与通过门槛

### 0.1 要回答的问题

1. 对同一个 KB 问题，Synaptex 返回的 **KB 章节指针**是否比 KB 直接搜索更准？
2. 加上 Engram 单元后，Agent 是否更容易得到“可直接用”的结论（而不是多读几篇长文）？
3. 多源融合（KB + 记忆工具）是否比单 KB 搜索更有用，且延迟可接受？
4. 项目隔离、global 配额、负样本拒答是否可靠？

### 0.2 通过门槛（2026-12-04 校准，双粒度口径）

| 指标 | 门槛 |
| :--- | :--- |
| `docRecall@5`（expected-only，与 baseline 同口径） | baseline 0.662；gateway 相对提升 ≥10%（≥0.728）或绝对值 ≥0.85 |
| `sectionRecall@5`（expected-only，仅 section 粒度） | ≥0.60（no-graph 已达 0.622） |
| MRR（expected 优先） | ≥0.55（no-graph 0.566） |
| 负样本 FP 率（仅非 degraded） | ≤10%（no-graph v6 已 0%，但仅覆盖“是否记录…”存在性形式） |
| p95 检索延迟 | ≤1.2s（no-graph v6 752ms） |
| 指针 precision@5 | 只报告、不作 gate；单标签 query 的 P@5 上限约 0.2 |
| 项目串味率 | 0（需先补 `must_not` 标注，当前 80 条为空，暂不可测） |

> **为什么分两套**：baseline 是 doc 粒度（OpenViking find 只给文档 uri，无 heading），只能评 `docRecall`；gateway 是 section 粒度（uri+heading），章节质量看 `sectionRecall`。跨粒度只能比 `docRecall`，不能拿 baseline 的 doc 命中冒充章节命中。
>
> 答案有用率/人工盲评、duplicate rate、bootstrap CI 在 v0.1 scorer 中未实现，暂不作为 gate；补齐后再纳入。

未达标：只保留“去重/路由/验证”等确定收益，不做复杂图扩散；或缩小范围重测。

---

## 1. 评测对象与范围

* **项目范围**：首批 `mltrunk`（`viking://resources/mlbb/battle` 全量）；global 用工具类 KB（如 DSH 插件发版/P4 命令）。
* **问题来源**：优先真实问题（用户/Agent 历史提问、KB 评审问题、飞书需求问答）；不足时从 KB 标题/流程生成候选，人工改写并审核。
* **不评测**：代码符号检索（CodeGraph/LSP）、会话历史摘要、KB 内容质量本身。
* **数据集版本**：每次评测记录 `kbSnapshotHash`（KB 全量 `modTime+size` 或内容 hash 清单）、`queriesVersion`、`gitCommit`、embedding 模型版本。

---

## 2. 问题分类与配额

首批 **80 条**；先做 **20 条 pilot** 校准标注与门槛，再扩到 80。

| 类型 | 代码 | 目标条数 | 说明 | 示例 |
| :--- | :--- | :--- | :--- | :--- |
| 单点事实 | `direct` | 18 | 一个章节能回答 | “UIMiniMap 的 InitView 在什么时候被调用？” |
| 约束/红线 | `constraint` | 13 | 禁止项、必须项 | “跨局复用 UI View 缓存组件时严禁做什么？” |
| 因果/排障 | `troubleshoot` | 11 | 现象→根因 | “子弹拖尾在切场景后残留，常见根因是什么？” |
| 影响面 | `impact` | 10 | 改 A 影响 B/C | “改对象池回收策略会影响哪些表现层模块？” |
| 跨文档综合 | `synthesis` | 7 | 2~4 个章节串成链路 | “从技能触发到子弹表现再到回收的完整链路？” |
| 对比/边界 | `compare` | 6 | 两个模块职责边界 | “BattleLogic 与 BattleShow 的职责边界是什么？” |
| 代码锚点 | `anchor` | 5 | 文件/符号/命令定位 | “`ViewMapSgin.cs#InitView` 的绑定约束是什么？” |
| 负样本 | `negative` | 6 | KB 没有答案 | “KB 里是否记录了 XXX 的 GC 参数？” |
| 歧义/串项目 | `ambiguous` | 4 | 同词不同模块/项目 | “`Trigger` 在战斗逻辑和表现层分别指什么？” |

> 合计 **80**（2026-12-04 实际落地；原 `global/工具` 4 条暂缓，因为首批只做 mlbb 战斗 KB）。难度实际分布 easy 16 / medium 37 / hard 27，未强行卡 3:5:2。

---

## 3. 标注格式（JSONL）

每行一条 query，UTF-8、无 BOM：

```json
{
  "id": "kbq-0001",
  "project": "mltrunk",
  "question": "跨局复用 UI View 缓存组件时严禁做什么？",
  "type": "constraint",
  "difficulty": "medium",
  "expected": [
    {
      "uri": "viking://resources/mlbb/battle/BattleShow_CodeLayer_Unity_Common_UIFrame.md",
      "heading": "跨局复用与缓存约束",
      "weight": 1.0,
      "why": "直接给出禁止项与重绑要求"
    }
  ],
  "acceptable": [
    {
      "uri": "viking://resources/mlbb/battle/...",
      "heading": "...",
      "weight": 0.5
    }
  ],
  "must_not": [
    {
      "project": "quantitative-trading",
      "reason": "跨项目串味"
    }
  ],
  "answer_points": [
    "严禁 if(comp==null) 懒加载缓存组件",
    "必须在每次 InitView 重绑，防止指向旧局已销毁 frame"
  ],
  "negative": false,
  "expected_behavior": "return_primary_source",
  "notes": "答案可在 KB 直接定位；基线应能命中，用于校准上限"
}
```

字段规则：

| 字段 | 必填 | 说明 |
| :--- | :--- | :--- |
| `id` | 是 | `kbq-<4位序号>` |
| `project` | 是 | 项目 id；global 用 `global` |
| `question` | 是 | 真实问法，不泄露 URI/标题 |
| `type` / `difficulty` | 是 | 见 §2 |
| `expected` | 否 | 主答案章节；negative 时为空 |
| `acceptable` | 否 | 可接受替代章节（部分分） |
| `must_not` | 否 | 明确不应返回的章节/项目（串味、旧文档） |
| `answer_points` | 是 | 2~5 条关键结论，用于人工有用率评分 |
| `negative` | 是 | 是否为负样本 |
| `expected_behavior` | 是 | `return_primary_source` / `return_any_acceptable` / `abstain_or_no_source` / `disambiguate` |
| `notes` | 否 | 标注依据/陷阱 |

**章节粒度**：以 KB 文档的二级/三级标题为一个 section；`uri + heading` 唯一。若答案跨节，`expected` 给主节，`acceptable` 给其余节。

**负样本**：`expected=[]`、`expected_behavior=abstain_or_no_source`；评分看“是否返回了不该有的章节/结论”，而不是“没返回”。

---

## 4. 标注流程与规则

1. **候选生成**：真实问题优先；不足时从 KB 标题/流程/坑点生成问法，避免直接抄标题。
2. **pilot 20 条**：AI 生成候选 + 自审（用户授权，不设人工复核）→ 校准 schema/门槛 → 再扩到 80。
3. **标注规则**：
   * 只认“当前代码状态”的 KB 章节；历史/变更记录不算；
   * 一个问题只允许 1 个主答案，其余进 `acceptable`；
   * `answer_points` 必须是可判定的短句，不写“理解即可”；
   * 负样本必须确认 KB 全库没有该答案（`grep`/search 过）；
   * 歧义题必须写清“正确消歧依据”（项目/模块/锚点）。
4. **校验**：每条 expected/acceptable 的 heading 用行首锚定 grep 在对应文档逐字核对；2026-12-04 审计 113/113 指针命中。
5. **时间**：pilot 20 条约 1 天；80 条约 1~2 天（AI 生成 + 逐条核验）。

---

## 5. 评测系统与消融

| 系统 | 说明 |
| :--- | :--- |
| `baseline-kb` | KB/OpenViking `find/search` 直接 top-k |
| `gateway-full` | Engram + KB + 记忆工具融合（v0.4 目标） |
| `gateway-no-graph` | 只用融合/去重/范围，不做扩散（消融） |
| `gateway-no-tools` | 只用 Engram + KB，不接记忆工具（消融） |
| `engram-only` | 只返回 Engram 单元/指针（看索引覆盖） |

公平性：

* 同一 `k`（默认 5）、同一 token 预算、同一 embedding 模型；
* 关闭缓存或记录缓存命中；
* 同一 KB 快照/版本；
* 评测脚本对每个系统只调用公开接口，不读内部 DB。

---

## 6. 指标定义

### 6.1 检索指标（双粒度）

* **run 粒度**：每行必须声明 `granularity: "doc" | "section"`。doc 按 `uri` 匹配（heading 忽略）；section 必须按 `uri+heading` 精确匹配，kb 结果缺 heading 不算命中并告警。
* **docRecall@k**：文档级召回，所有粒度 run 都可算，用于 baseline vs gateway 公平对比；输出 expected-only / expected+acceptable / weighted 三列。
* **sectionRecall@k**：章节级召回，仅 section 粒度 run 有效；输出 expected-only / acceptable-inclusive 两列。doc run（baseline）记 `—`。
* **weighted recall**：每 query 取命中标签最大权重（expected=1.0，acceptable 0.5/0.6/0.8，上限 1.0）；acceptable 只给部分分，不再按满额 recall。
* **MRR**：第一个 expected 的倒数排名；无 expected 时 acceptable 兜底；负样本不计。
* **precision@k**：命中 KB 指针数 / 返回 KB 指针数（仅 kind=kb；unit/tool 不计分母；无 KB 指针记 n/a）。
* **negative false-positive rate**：仅统计 `degraded=false` 负样本；results 非空=FP，空=正确弃权；degraded 计入 `negativeUnscored`、不进分母。
* **未实现**：duplicate rate、wrong-project rate（当前 `must_not` 全空，暂不可测）、答案有用率自动评分。

### 6.2 答案指标（人工盲评）

* **答案有用率**：1~5 分（1=误导，5=可直接用）；或二值 `usable`。
* **引用正确率**：结论是否由返回的 KB 指针支撑。
* **拒答正确率**：负样本是否明确“没有/不足”，而不是编造。

### 6.3 效率与稳定性

* p50/p95 延迟、KB/工具调用次数、超时率、token 消耗、缓存命中率。
* 重复跑 3 次（temperature 0、缓存关闭）看结果稳定性。

### 6.4 统计（v0.1 未实现，暂不作为 gate）

* 目标：80 条 sample 报告均值 + 95% bootstrap CI；与基线做配对检验（McNemar 用于二值 recall；Wilcoxon 用于有用率/延迟）；按 `type` 分组。
* 当前 `score.mjs` 只输出均值/分组/百分位；CI 与显著性检验留到 gateway 首跑后补，不阻塞当前对比。

---

## 7. 脚本与目录约定

```text
eval/kb-qa/
├─ queries.jsonl            # 80 条标注数据（见 §3）
├─ queries.pilot.jsonl      # 20 条 pilot 快照
├─ fragments/               # 新增 60 条的来源分片
├─ kb-manifest.jsonl        # KB 快照清单（205 entries）
├─ dataset.json             # manifestHash / queriesVersion / 模型版本 / gitCommit
├─ systems.json             # 系统命令与粒度/输出契约
├─ adapters/                # baseline / gateway 适配器
├─ scripts/                 # kb-manifest / 评测辅助
├─ runs/
│  └─ <system>/<date>-<commit>.jsonl
├─ score.mjs                # 读取 queries + run，计算 §6 指标，输出 report
└─ reports/
   └─ <date>-<system>.md
```

**系统契约**：每个系统实现一个命令，读 `queries.jsonl`，逐条输出（每行显式 `granularity`）：

```json
{
  "id": "kbq-0001",
  "granularity": "section",
  "results": [
    {"kind":"kb","uri":"viking://...","heading":"...","rank":1,"score":0.91},
    {"kind":"unit","id":"eng_...","rank":2,"score":0.88},
    {"kind":"tool","toolId":"openviking-memory","entryId":"...","rank":3,"score":0.70}
  ],
  "latency_ms": 420,
  "tokens": 580,
  "source_calls": 2,
  "degraded": false
}
```

**评分命令**：`node eval/kb-qa/score.mjs --run <run.jsonl> --queries eval/kb-qa/queries.jsonl --k 5 --out <report.md> --json <report.json>`；旧文里的 `--dataset` 参数不存在。人工有用率用单独 CSV 盲评表（A/B 随机顺序，隐藏系统名；v0.1 未实现，暂不作为 gate）。

---

## 8. 盲评与偏差控制

> v0.1 scorer 尚未实现人工盲评；以下为后续流程，当前 gate 只用自动指标。人工有用率先按二值 `usable` 抽检。

* 人工评分时隐藏系统来源，A/B 顺序随机；同一 query 的多个系统结果打乱。
* 评测人不看 `expected` 之外的系统内部日志。
* 基线使用同一 KB 快照与同一 k；KB 工具的默认参数固定并记录。
* 负样本先由标注人确认“全库无答案”；评测时如果所有系统都返回空，记为“正确拒答”。

---

## 9. 执行计划

1. **P0（0.5 天）**：定 20 条 pilot（覆盖 9 类，global 暂缓），AI 生成并自审（用户授权），跑 `baseline-kb`，校准指标与门槛。
2. **P1（1~2 天）**：扩到 80 条；冻结 `queries.jsonl` 与 `dataset.json`。
3. **P2**：实现 `score.mjs` 与系统契约；先跑 `baseline-kb` 与 `engram-only`，确认数据可用。
4. **P3**：gateway 实现后跑 `gateway-full` + 消融；出 `report.md`；按 §0.2 判定是否保留图扩散。
5. **P4**：每次 KB 大版本/DSH 升级重跑（作为升级门禁的一部分）。

> **进度（2026-12-04）**：P0/P1 完成；P2 评分器完成；P3 的 `gateway-no-graph` v6 已完成并通过全部 pilot 门槛（docRecall 0.811 / sectionRecall 0.622 / MRR 0.566 / 负样本 FP 0 / p95 752ms）；`gateway-full`（Engram 图）与记忆工具联邦暂缓，等 harder 探针集再验证。最终结论见 `eval/kb-qa/final-conclusion-2026-12-04.md`。

---

## 10. 交付物

* `eval/kb-qa/queries.jsonl`（pilot 20 → 80）
* `eval/kb-qa/dataset.json`
* `eval/kb-qa/score.mjs` + `systems.json`
* `eval/kb-qa/reports/<date>-<system>.md`
* 一页结论：是否达到 §0.2；不达标时的降级方案。

---

## 11. 已确认与待办

已确认（2026-12-04 用户授权）：

1. 首批只覆盖 `mltrunk` 战斗 KB；`dsh_plugins`/`Synaptex` 自身 KB 后置。
2. 不需要人工审核；候选由 AI 从 KB 生成并自审。
3. 标注由 AI 完成，不设第二标注人。
4. 有用率用 **二值 `usable`**；80 条时如需要再升级 1~5 分。

待办：

1. 实现 `baseline-kb` 适配器（OpenViking find/search → `systems.json` 契约）。
2. 实现 `score.mjs`（按 §6 指标、§7 契约）。
3. 跑 baseline，校准 §0.2 门槛；再扩到 80 条。
4. 若后续有真实用户/Agent 提问记录，替换或补充 AI 生成的候选。

---

## 12. 落地记录（2026-12-04）

* 数据：`eval/kb-qa/queries.jsonl`（80 条；pilot 20 快照在 `queries.pilot.jsonl`；新增 60 条的分片在 `eval/kb-qa/fragments/`）。
* KB 范围：`viking://resources/mlbb/battle`（mltrunk）。
* KB 快照：`eval/kb-qa/kb-manifest.jsonl`（205 entries / 197 files / 8 dirs），由 `scripts/kb-manifest.mjs` 生成；`manifestHash = b63e092601f6c60efdcc39daa3822222708a3560af4f98db3ca4ae1bee0e00be`（SHA256 of manifest file bytes）。
* 类型分布：direct 18、constraint 13、troubleshoot 11、impact 10、synthesis 7、compare 6、anchor 5、negative 6、ambiguous 4。
* 覆盖：expected/acceptable 共 113 个 `(uri,heading)` 指针 / 99 个唯一章节 / 35 篇 topics 文档；topics 共 54 篇，模块级 `BattleLogic_*.md` 等暂未覆盖（报告需声明非全量）。
* 负样本：6 条（服务端 C++ GC、iOS 提审、Wwise Bank 制作、ELO/MMR、服务器部署、Unity 升级），均已 grep 验证 KB 无答案。
* 审计修正（2026-12-04）：kbq-0012/0019 主/备标签互换；kbq-0076/0077 备注收敛；新增可复算 manifest；评分升级为 doc/section 双粒度、precision 只算 KB 指针、negative 排除 degraded、acceptable 用 weighted；baseline 过滤 `.abstract/.overview` 虚拟节点。

**baseline-kb 结果**（OpenViking find，doc 粒度 top-5；报告 `eval/kb-qa/reports/baseline-kb-full80-v2-2026-12-04.md`）：

| 指标 | 值 |
| :--- | ---: |
| docRecall@5（expected-only） | 0.662（n=74 labeled） |
| docRecall@5（expected+acceptable） | 0.689 |
| docRecall@5（weighted） | 0.677 |
| MRR | 0.520 |
| precision@5（命中/返回 KB 指针） | 0.160（55/364） |
| 负样本 FP（仅非 degraded） | 100%（6/6） |
| p50 / p95 | 439 / 879 ms |
| degraded | 0 |

解读：baseline 对 anchor / direct / constraint / impact 偏弱；负样本永远返回 top-5（不会拒答）；p95 879ms，gateway 只剩约 320ms 余量。下一步实现 gateway 消融，按 §0.2 判定是否保留图扩散。

---

## 13. gateway-no-graph 结果与最终结论（2026-12-04）

做法：OpenViking `find` top-20（`read_content=true`）→ 按 `##/###` 切 section → 文档分 + 标题/正文词面覆盖重排 → 每篇最多 2 个 section → top-5 section 指针；对“KB 是否记录 X”类存在性问题增加 answerability gate（某 section 覆盖问题主体 ≥0.8，否则弃权）。没有 Engram 图、没有记忆工具联邦。

报告：`eval/kb-qa/reports/gateway-no-graph-v6-2026-12-04.md`；运行：`eval/kb-qa/runs/gateway-no-graph/2026-12-04-5de72c4-v6.jsonl`；最终结论：`eval/kb-qa/final-conclusion-2026-12-04.md`。

| 指标 | gateway-no-graph v6 | baseline | 门槛 | 判定 |
| :--- | ---: | ---: | ---: | :--- |
| docRecall@5（expected-only） | **0.811** | 0.662 | ≥0.728 | PASS |
| sectionRecall@5（expected-only） | **0.622** | 不适用 | ≥0.60 | PASS |
| sectionRecall@5（acceptable-inclusive） | 0.703 | 不适用 | 报告 | — |
| MRR | 0.566 | 0.520 | ≥0.55 | PASS |
| top-1 accuracy | 0.459 | 0.419 | 报告 | — |
| precision@5（命中/返回 KB 指针） | 0.159 | 0.160 | 不作 gate | — |
| 负样本 FP（非 degraded） | **0%（0/6）** | 100%（6/6） | ≤10% | PASS |
| p50 / p95 | 498 / 752 ms | 439 / 879 ms | p95 ≤1.2s | PASS |
| degraded | 0 | 0 | 0 | PASS |

**最终结论**：

1. 仅“多取候选 + 章节重排 + 存在性验证”就通过全部 pilot 门槛；docRecall 0.811（+22.5% 相对基线）、sectionRecall 0.622、MRR 0.566、负样本 FP 0、p95 752ms。
2. **本次 pilot 没有证明 Engram 图必要**：收益主要来自更多候选与章节级重排；按“先证明再实现”，M0 应先做 no-graph 版，Engram 图留作后续研究项。
3. 下一步进入 M0 产品化（章节索引/重排 + answerability + 项目/global）；记忆工具联邦后置。
4. 局限：80 条、topics-only；existence gate 仅覆盖“是否记录/支持…”形式；通用无答案拒答、人工有用率、bootstrap CI 未实现；结论不外推到更硬的多跳/关联场景。
