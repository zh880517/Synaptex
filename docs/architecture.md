# Synaptex 架构说明

> 状态：M0 已完成（2026-12-05）；M1.1/M1.2 已完成；M1.3 记忆工具联邦代码与单测完成、mock 评测 PASS（2026-12-07，见 §11），待独立审查与收口提交。
> 对应代码：`src/`、`profiles/synaptex/`、`web/index.html`
> 后续计划：见 [development-plan.md](development-plan.md)

## 1. 定位与边界

Synaptex 是一个**本地知识检索网关**：把知识库（当前为 OpenViking resources）转成**章节级指针**，并按需用内嵌 DSH Agent 生成 **1~5 条最小关键点 + citations**，让 Agent 拿到“最少但够用”的内容，而不是整篇长文。

边界：

* **只读 KB**：不写 KB、不改 KB 内容、不做 KB 质量评估。
* **不分析会话历史**：会话归档由外部工具沉淀成 KB，本工具只检索。
* **检索确定性优先**：候选召回与章节重排是本地算法；DSH 只用于 `/api/answer` 的答案合成与深查。
* **默认单 KB、单项目、loopback**：多 KB、项目/global 范围、记忆工具联邦不在 M0；多 KB 在 M1.2 实现（§10），记忆工具联邦在 M1.3 实现且默认关闭（§11）。

M0 已实现：章节索引、章节重排、存在性验证、最小答案（fast/deep/auto）、HTTP/MCP/CLI、内嵌 DSH、打包安装。Engram 图、unit rerank、strict citation verifier 已实现但默认关闭。

## 2. 系统总览

```mermaid
flowchart LR
    subgraph Clients["调用方"]
        Agent["Agent / MCP Client"]
        Web["本地检索页 / curl"]
        Cli["CLI"]
    end

    subgraph Surfaces["接入层"]
        Mcp["MCP stdio<br/>synaptex_search / answer / expand"]
        Http["HTTP API<br/>127.0.0.1:4318"]
    end

    subgraph Core["检索与答案核心"]
        Gw["Gateway<br/>候选召回 + 章节重排"]
        Idx[("index.db<br/>documents / sections")]
        Ans["AnswerService<br/>fast / deep / auto"]
        Dsh["内嵌 DSH Agent<br/>最小核心"]
    end

    Ov["OpenViking KB<br/>viking://resources/mlbb/battle"]
    Llm["LLM provider<br/>deepseek-flash"]

    Agent --> Mcp
    Web --> Http
    Cli --> Gw
    Cli --> Ans
    Mcp --> Gw
    Mcp --> Ans
    Http --> Gw
    Http --> Ans
    Gw -->|find top-20| Ov
    Gw -->|读取 section| Idx
    Ans -->|top-15 sections| Dsh
    Dsh -->|knowledge_search / expand| Gw
    Dsh -->|模型调用| Llm
    Ans -. strict 校验可选 .-> Llm
```

| 层 | 组件 | 职责 |
| :--- | :--- | :--- |
| 接入 | `src/cli.ts`、`src/http.ts`、`src/mcp.ts` | 命令、HTTP、MCP stdio；组装核心对象 |
| 检索 | `src/gateway.ts`、`src/kb/section.ts` | OpenViking 候选 → section 重排 → 指针 |
| 索引 | `src/index/build.ts`、`src/index/store.ts` | KB 增量同步、章节索引、检索日志、反馈 |
| 来源 | `src/kb/openviking.ts` | `find` / `fs/ls` / `content/read` |
| 答案 | `src/answer/` | fast/deep/auto、citation 校验、预算与降级 |
| 内嵌 DSH | `src/dsh/boot.ts`、`src/answer/dsh-answerer.ts` | 最小核心 boot、Agent 创建、KB 工具注册 |
| 实验 | `src/units/`、`src/graph/` | unit staging、提纯、Engram 图；默认不参与检索 |

## 3. 运行形态

### 3.1 CLI

| 命令 | 作用 |
| :--- | :--- |
| `synaptex init` | 创建默认 `config.json`（已存在不改） |
| `synaptex index` | 从 OpenViking 全量/增量刷新 `index.db` |
| `synaptex search <query>` | 检索并输出 section 指针 JSON；`--project <p>`、`--scopes project,global` |
| `synaptex answer <query>` | 生成最小答案；`--mode fast\|deep\|auto`、`--top-k N`、`--project <p>`、`--scopes project,global` |
| `synaptex start` | 启动本地 HTTP 服务 |
| `synaptex mcp` | 以 stdio MCP server 运行 |
| `synaptex check` | OpenViking / 索引 / Gateway 自检 |
| `synaptex graph build` | 从 active units 构建实验图 |
| `synaptex extract` | 从 section 生成 draft units（`rule` 或 `llm` 提纯） |
| `synaptex units list\|activate\|reject` | 管理 staging units |
| `synaptex dsh-check` | 启动/释放内嵌 DSH，检查关键服务 |

### 3.2 服务启动与关闭

```mermaid
flowchart LR
    S["synaptex start"] --> C["loadConfig()"]
    C --> I["打开 index.db（如存在）"]
    I --> G["构建 Gateway"]
    G --> A{"LLM key 存在？"}
    A -->|是| AS["构建 AnswerService<br/>fast + deep + 可选 verifier"]
    A -->|否| N["answer=off<br/>/api/answer 返回 503"]
    AS --> L["listen(host, port)"]
    N --> L
    L --> R["SIGINT / SIGTERM"]
    R --> D["关闭 server / DB / DSH"]
```

默认 `127.0.0.1:4318`，无鉴权、无 CORS，只面向本机。`answer` 依赖 `config.llm` 与对应 `apiKeyEnv` 环境变量；没有 key 时检索仍可用。

### 3.3 数据目录与配置

数据目录优先级：`$SYNAPTEX_HOME` > `%APPDATA%\Synaptex` > `~/.synaptex`。

```text
<dataDir>/
├─ config.json      # 配置
├─ index.db         # 章节索引 + 检索日志 + 反馈（派生数据，可重建）
├─ index.db.bak-*   # 旧库首次被新版本打开时、迁移写入前的自动备份（见 §14.3）
├─ units.db         # 实验：units + unit_edges
└─ dsh-home/        # 内嵌 DSH 的隔离 HOME
```

迁移前备份：旧库（`user_version < 2` 且已有用户表）首次被当前版本打开时，会在迁移写入前生成同目录 `<db>.bak-<UTC yyyyMMddHHmmss>`；已 v2 的库与全新空库不备份。命名、失败策略与回滚步骤见 §14.3。

关键默认值：

| 配置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `openviking.kbUri` | `viking://resources/mlbb/battle` | 当前 KB |
| `gateway.topK` | 5 | 返回 section 数 |
| `gateway.candidateLimit` | 20 | OpenViking 候选文档数 |
| `gateway.maxPerDoc` | 2 | 每篇文档最多 section 数 |
| `gateway.unitWeight` / `graphWeight` | 0 / 0 | 实验信号，默认关闭 |
| `gateway.globalWeight` / `globalQuota` | 0.9 / 2 | 多 source：global 源最终分数权重 / 最多保留条数 |
| `gateway.sourceTimeoutMs` | 5000 | 多 source：单 source find 超时 |
| `answer.mode` | `auto` | fast-first，低置信进 deep |
| `answer.candidateTopK` | 15 | 答案候选 section 数 |
| `answer.timeoutMs` | 30000 | fast 的 agent 超时；deep 另有创建/`whenIdle` 各 15s 上限 |
| `answer.verifyCitations` | false | 旧 strict 开关；兼容保留 |
| `answer.citationCheck` | `heuristic` | `off` / `heuristic` / `strict` 三档 |
| `answer.citationMinSupport` | 0.45 | 启发式 token 覆盖率下限 |
| `answer.citationKeepSupport` | 0.8 | strict 模式直接保留、不调 verifier 的下限 |
| `answer.answerability` | `heuristic` | top1 词面/分数过低时弃权 |
| `answer.answerabilityMinLexical` | 0.045 | top1 lexical 下限 |
| `answer.answerabilityMinScore` | 0.355 | top1 score 下限 |
| `answer.sectionTextLimit` | 2400 | 每个候选 section 喂给答案的最大字符数 |
| `answer.promptCharLimit` | 40000 | 单次答案 prompt 的 section 文本总护栏 |
| `answer.maxAnswerChars` | 900 | 答案总字符上限；系统提示与 parse 共用 |
| `answer.multiHopPrompt` | true | 是否附加“多子问题拆分”的自条件化指令 |
| `answer.budget` | 6 / 4 / 2 | 总工具 / search / expand 次数 |
| `memoryTools` | 缺省不出现 | 只读记忆工具数组（M1.3，§11）；缺省为空 → 联邦不安装 wrapper、零网络 |
| `federation.enabled` | false | 联邦全局开关（M1.3）；只有显式 `true` 才在检索侧追加 `toolRefs` |
| `federation.maxRefs` / `perToolLimit` | 3 / 3 | `toolRefs` 总上限 / 每工具候选条数（1..10） |
| `federation.timeoutMs` | 800 | 默认单源超时（50..10000，可被工具级 `timeoutMs` 覆盖） |
| 工具级 `timeoutMs` / `quota` / `snippetChars` | 800 / =perToolLimit / 240 | 单个记忆工具的覆盖值（M1.3，§11.2） |

## 4. 数据模型

### 4.1 `index.db`

| 表 | 内容 |
| :--- | :--- |
| `documents` | `uri`、`content_hash`、`mod_time`、`size`、正文、抓取时间、`source_id`、`project` |
| `sections` | `uri`、`ord`、`heading`、`level`、正文；主键 `(uri, ord)` |
| `retrieval_log` | 查询、结果 JSON、延迟、`degraded`、`project`、`scopes_json`、时间 |
| `feedback` | `query_id`、被使用的 id、负反馈、时间 |

索引只存**派生数据**：KB 是唯一事实源，`index.db` 可随时重建。写入按文档单事务；读路径只按 `uri` 取 sections。M1.2 起 schema 版本为 `PRAGMA user_version=2`，旧库打开时自动补 `source_id/project` 等列（见 §10.2）；M1.4 起迁移写入前自动生成 `<db>.bak-<UTC yyyyMMddHHmmss>` 文件级备份（见 §14.3）。

### 4.2 `units.db`（实验）

| 表 | 内容 |
| :--- | :--- |
| `units` | `id`、project/scope/type、`trigger_when`、anchors、摘要、detail、来源 `(source_uri, source_heading)`、`source_hash`、extractor、status（draft/active/rejected） |
| `unit_edges` | `source_id`、`target_id`、`kind`（anchor/lexical/source）、`weight` |

`units` 只存指向 KB 的指针与提纯摘要，不复制 KB 正文；`unit_edges` 是实验图，默认 `graphWeight=0`，不影响检索。

## 5. 核心流程

### 5.1 索引构建

```mermaid
flowchart TD
    S["synaptex index"] --> L["OpenViking fs/ls 递归列文件<br/>过滤目录、非 .md、.abstract/.overview"]
    L --> W["并发 4 个 worker"]
    W --> Q{"已有文档且 modTime + size 未变？"}
    Q -->|是| Skip["跳过（不读正文）"]
    Q -->|否| R["content/read 读正文"]
    R --> H{"sha256 未变？"}
    H -->|是| Skip
    H -->|否| P["parseSections：按 H2/H3 标题切 section"]
    P --> U["单文档事务 upsert documents + sections"]
    U --> N{"还有文件？"}
    N -->|是| W
    N -->|否| D["deleteMissing：删除 KB 已消失文档"]
    D --> Sum["输出 total/indexed/skipped/removed/failed"]
```

要点：

* 增量预筛是 `modTime + size`，不是先读正文；未变直接跳过。
* 变更确认用 `sha256`；内容没变但 mtime 变了也不会重复写。
* 单篇失败只记录、不中断整批；删除是“本次清单里不存在的 uri”，sections 级联删除。
* 首次全量约 1~2 分钟（197 docs / 2252 sections）；二次增量通常 <1s。

### 5.2 检索

```mermaid
flowchart TD
    Q["query<br/>HTTP / MCP / CLI"] --> E{"空查询？"}
    E -->|是| Empty["空结果，degraded=false"]
    E -->|否| F["Gateway.search"]
    F --> C["OpenViking find<br/>limit=20，index 存在时 read_content=false"]
    C --> Miss{"候选文档在 index 中有 sections？"}
    Miss -->|否| Rc["回退 content/read 补读"]
    Miss -->|是| Rank
    Rc --> Rank["rankSections"]
    Rank --> Tok["tokenize：CJK bigram + Segmenter + ASCII"]
    Tok --> Score["逐 section 打分<br/>docScore + 标题/正文覆盖 + 可选 boosts"]
    Score --> Ex{"是否记录/支持/覆盖 类问题？"}
    Ex -->|否| Sort["按 score 排序"]
    Ex -->|是| Gate{"某 section 覆盖问题主体 ≥ 0.8？"}
    Gate -->|否| Abstain["返回空结果（明确弃权）"]
    Gate -->|是| Sort
    Sort --> Cap["每文档最多 2 个 section，取 topK"]
    Cap --> Out["uri / heading / rank / score / lexical / snippet<br/>+ 抽取式 answer"]
    F -. 异常 .-> Deg["degraded=true + error"]
```

索引存在时，`find` 只负责给候选文档与文档分，section 正文从 `index.db` 读；索引缺失或候选文档未入索引时回退在线读正文。空查询、OpenViking 异常、单篇补读失败都有独立语义。

### 5.3 最小答案

```mermaid
flowchart TD
    A["POST /api/answer"] --> G["Gateway.search(topK=15)"]
    G --> E{"degraded？"}
    E -->|是| Deg["返回空答案，degraded=true"]
    E -->|否| E2{"results 为空？"}
    E2 -->|是| Ab["空答案；answerability 开时 abstain=no-results"]
    E2 -->|否| AB{"answerability 通过？"}
    AB -->|否| Ab2["空答案 + abstain，degraded=false"]
    AB -->|是| F["fast：DSH Agent（无工具）<br/>输入 S1..Sn sections"]
    F --> P["解析 JSON：answerable / points / citations"]
    P --> V["结构校验：citation 必须指向存在的 section"]
    V --> Vf{"citationCheck"}
    Vf -->|off| Mode
    Vf -->|heuristic| Hf["启发式过滤低支持点"]
    Vf -->|strict| Sv["三档：低分丢 / 高分留 / 中间 LLM verifier"]
    Hf --> Mode{"请求 mode"}
    Sv --> Mode
    Mode -->|fast| Fast["返回 fast 答案"]
    Mode -->|auto| Conf{"置信？<br/>points≥2 且 chars≥50 且 topScore≥0.35"}
    Conf -->|是| Fast
    Conf -->|否| Deep["deep：DSH Agent + knowledge_search / expand"]
    Mode -->|deep| Deep
    Deep --> Tool["预算 6/4/2；section/search 缓存；超预算 BUDGET_EXCEEDED"]
    Tool --> P2["解析 / 校验 / 可选 verifier"]
    P2 --> Ok{"有有效 points？"}
    Ok -->|是| DeepOk["返回 deep 答案"]
    Ok -->|否| Fb["回退 fast；再回退抽取式 distillAnswer"]
    F -. 异常/超时 .-> Deep
    Deep -. 异常/超时 .-> Fb
    Fb --> Deg2["degraded=true + error"]
```

规则：

* **answerability**：检索后先看 top1（`results[0]`）的 `lexical` 与 `score`；低于阈值直接弃权，返回空答案 + `abstain`，不标 degraded。
* **fast**：不注册工具，DSH 只基于传入的 top-15 sections 合成；适合简单问题。
* **deep**：DSH 必须先用 `knowledge_search` 查，再按需 `knowledge_expand`；只能看 KB 工具返回的内容。
* **auto**：先 fast，低置信才 deep；低置信判据是分数、点数、长度三者同时满足。
* **citationCheck**：`heuristic` 丢弃启发式低支持点；`strict` 低分丢、高分直接留、中间区间交 LLM verifier。
* fast 无有效 citation、deep 失败/超时、最终都失败时，降级到抽取式 `distillAnswer`，并标记 `degraded=true`。
* 输出上限：1~5 条、单条 240 字、总 900 字（配置默认；parse 通用兜底默认 600）；citation 支持 `S1..Sn` 与 `uri#heading` 两种写法。
* 输入预算：每个候选 section 最多 `sectionTextLimit=2400` 字，单次 prompt 的 section 文本总量不超过 `promptCharLimit=40000`；超出时优先保留靠前候选。

> 图注：answerability 的 `no-results` 实际在“results 为空”判断之前处理（结果等价）；strict 在 verifier 未注入/失败时回退 heuristic；fast 点全部被过滤时也会走抽取式 fallback（图中为简洁未画）。

### 5.4 内嵌 DSH 生命周期

```mermaid
sequenceDiagram
    participant S as AnswerService
    participant A as DshAnswerer
    participant R as DSH Runtime
    participant G as DSH Agent

    S->>A: answer(query, sections)
    A->>R: ensureRuntime()（首次触发 boot）
    R-->>A: ctx（agents / llm / tools）
    A->>R: agents.create({sessionId, agentOptions, setup})
    A->>G: followup(prompt)
    G-->>A: session/event: assistant/message
    A->>G: whenIdle()
    A->>A: parse + validate
    A->>G: dispose()
```

* DSH runtime 懒启动、进程内复用；每个请求独立 session/agent，结束即 dispose。
* profile 随包发布：`profiles/synaptex`（`dsh-base`），HMR 已禁用；`DSH_HOME` 隔离到数据目录，不碰 `~/.dsh`。
* DSH 版本精确 pin `0.2.2-rc.5`；只装最小核心，不装 umbrella。

## 6. 关键设计

### 6.1 章节粒度与分词

* KB 文档按 `##` / `###` 切 section；`heading` 取原文（去掉 `#` 前缀），`uri + heading` 唯一。
* 没有 `##/###` 的文档退化为单 section，用 H1 或“全文”。
* 词面 token：CJK 连续段 bigram ∪ `Intl.Segmenter('zh')` 中文词 ∪ ASCII/下划线标识，统一小写。
* 标题覆盖权重高于正文：`lexical = 0.75 * headingCoverage + 0.25 * bodyCoverage`。

### 6.2 重排公式

```text
score = docWeight      * docScore
      + lexWeight      * lexical
      + headingBonus   * headingCoverage
      + bodyBonus      * bodyCoverage
      + unitBoost + graphBoost   // 默认 0
```

默认 `docWeight=0.45`、`lexWeight=0.55`、`headingBonus=0.15`、`bodyBonus=0.03`。排序后每篇文档最多保留 `maxPerDoc=2` 个 section，避免同一篇长文霸屏。

### 6.3 存在性 gate

* 只匹配“是否记录 / 支持 / 覆盖 / 包含 / 有”形式的问题。
* 去掉问题框架词与通用停用词，得到“主体 token”；要求某个 section 的主体覆盖率 ≥ `existenceCoverage`（默认 0.8），否则返回空结果。
* 这是**只针对该类问题的明确弃权**；更一般的无答案问题由 answerability 门禁补充（见 §6.5）。

### 6.4 答案契约与校验

DSH 只允许输出一个 JSON 对象：

```json
{
  "answerable": true,
  "points": [
    { "text": "一句话关键点", "citations": ["S1"] }
  ]
}
```

校验分四层：

1. **解析层**：`answerable=false` → 空答案；最多 5 条、单条 240 字、总预算取 `answer.maxAnswerChars`（默认 900；parse 通用默认 600）；citation 必须是 `S1..Sn` 或 `uri#heading`。
2. **结构层**：citation 指向的 section 必须真实存在；否则丢弃该答案点。
3. **启发式层**（`citationCheck=heuristic`，默认）：token 覆盖率 + 文件/代码锚点 + 数字一致性；低于 `citationMinSupport` 的点丢弃。离线 74 点回放 precision/recall 约 82.8%（不承诺 90%）。
4. **可选语义层**（`citationCheck=strict`）：低分点直接丢、高分点（≥`citationKeepSupport`）直接留、中间区间交 LLM verifier；high 档抽检 93.8%。`verifyCitations=true` 是旧 strict 开关，兼容保留。

### 6.5 预算、缓存、降级

| 机制 | 行为 |
| :--- | :--- |
| answerability | 只看 top1；`lexical < 0.045` 或 `score < 0.355` 时弃权，空答案 + `abstain`，不标 degraded |
| tool budget | 总 6 次、search 4 次、expand 2 次；超预算返回 `BUDGET_EXCEEDED`，要求 Agent 立即收口 |
| section cache | 同一请求内已 expand 的 `uri#heading` 直接命中，不重复读 |
| search cache | 同一请求内相同 query（trim/小写/压缩空白）复用结果；命中不消耗 search 预算；degraded 结果不缓存 |
| 工具权限 | 每个 answer agent deny 掉 DSH base 的全局工具（实测 29 个），只保留 `knowledge_search` / `knowledge_expand`；fast 模式全部屏蔽 |
| 超时 | 单工具 8s；deep 的 agent 创建/`whenIdle` 上限 15s；fast 仍用 `answer.timeoutMs` |
| 降级链 | deep 失败 → fast；fast 失败 → 抽取式；最终标记 `degraded=true` |

### 6.6 实验模块（默认关闭）

| 模块 | 做法 | 实测结论 | 默认 |
| :--- | :--- | :--- | :--- |
| unit rerank | active unit 命中 query 时给 source section 加分 | 108 units 仅 +1 条 section，375 units 无增益、MRR 略降 | `unitWeight=0` |
| Engram 图 | unit 为节点，anchor/lexical/source 边，2 跳扩散 | 词面图 docRecall 0.838 但 sectionRecall 0.595；embedding 图 0.851 / 0.595 | `graphWeight=0` |
| strict citation | 低分丢 / 高分留 / 中间 LLM verifier | high 档 15/16 = 93.8%；中间档 42 点交 verifier | `citationCheck=heuristic` |

## 7. 对外接口

### 7.1 HTTP

| 方法 / 路径 | 请求 | 返回 |
| :--- | :--- | :--- |
| `GET /health` | — | `status / project / kbUri / serverTime` |
| `GET /api/config` | — | 非敏感配置；显式多 source 时附脱敏 `sources` |
| `GET /api/index/status` | — | `built / documents / sections`；实际多 source 时附 `sources` |
| `GET /api/stats` | `?since=`（Unix ms 或 ISO 8601，可选） | `{ since, retrieval: { count, degraded, p50, p95, byProject, byScopes }, feedback: { count, negative, withQuery } }`；只读，无索引返回稳定零值（M1.4，§14.1） |
| `POST /api/search` | `{ query, topK?, project?, scopes?, federation? }` | section 指针 + `queryId` + 抽取式 `answer`；多 source 时另含 `sources/partial` 与命中归属；联邦开启时另含 `toolRefs`（≥1 条）/`federation`（M1.3，§11.7） |
| `GET /api/section` | `?uri=&heading=` | 单个 section 正文 |
| `POST /api/answer` | `{ query, topK?, mode?, project?, scopes? }` | `answer.points` + citations + `mode/degraded`；弃权时 `abstain` + 空 points；**不接联邦**（§11.1） |
| `POST /api/feedback` | `{ queryId?, usedIds?, negative? }` | `{ ok: true }` |
| `GET /` | — | 本地检索页 |

### 7.2 MCP（stdio）

| 工具 | 输入 | 输出 |
| :--- | :--- | :--- |
| `synaptex_search` | `query`、`topK?`、`project?`、`scopes?`、`federation?` | 最相关 section 指针 + snippet；联邦开启时追加 `toolRefs`/`federation`（M1.3） |
| `synaptex_answer` | `query`、`topK?`、`mode?`、`project?`、`scopes?` | 1~5 条关键点 + citations；**不接联邦** |
| `synaptex_expand` | `uri`、`heading` | 该 section 全文（≤6000 字）；不展开 toolRef |

所有工具只读；stdout 只承载 MCP JSON-RPC，日志走 stderr。

### 7.3 结构化访问日志（M1.4）

每次**成功**的 HTTP `/api/search`、`/api/answer` 各向 stderr 输出一条单行 JSON（`console.error`）：不写 stdout、不改响应体、错误路径不输出；日志通道异常被捕获、绝不影响响应。字段稳定且顺序固定（完整口径见 §14.2）：

* `search`：`event / query / queryChars / project / scopes / degraded / partial / latencyMs / resultCount / toolRefs`
* `answer`：`event / query / queryChars / project / scopes / mode / degraded / latencyMs / resultCount / answerChars / citations / abstain`

`query` 截断到 120 字符（`queryChars` 记原始长度），不打印请求头/密钥；`createHttpServer({ log: null })` 可关闭，`log` 可注入自定义通道。

## 8. 模块地图

```text
src/
├─ cli.ts                 # 命令入口与对象组装
├─ config.ts              # 数据目录、默认配置、读写
├─ types.ts               # 对外类型与接口
├─ gateway.ts             # 候选召回 → rankSections → 指针
├─ federation.ts          # M1.3：Federation 合并 + FederatedGateway 外层 wrapper（默认关闭）
├─ http.ts                # HTTP 路由、检索日志/反馈、本地页
├─ mcp.ts                 # MCP stdio 三个工具
├─ sources/
│  ├─ timeout.ts          # 共享超时 / 真中止工具
│  ├─ http-memory.ts      # M1.3：HTTP 记忆适配器（只读、read_content=false）
│  ├─ mcp-memory.ts       # M1.3：MCP 记忆适配器（url / stdio）
│  └─ index.ts            # M1.3：工具工厂 / close 生命周期 / buildFederatedGateway
├─ kb/
│  ├─ openviking.ts       # find / fs-ls / content-read
│  └─ section.ts          # tokenize / parseSections / rankSections / gate
├─ index/
│  ├─ build.ts            # 增量索引（modTime+size、sha256、删除）
│  └─ store.ts            # index.db：documents/sections/log/feedback
├─ answer/
│  ├─ service.ts          # fast/deep/auto、降级、citation 结构校验
│  ├─ dsh-answerer.ts     # DSH agent、KB 工具、预算
│  ├─ llm-answerer.ts     # 直接 HTTP LLM 适配器
│  ├─ distill.ts          # 抽取式最小答案
│  ├─ parse.ts            # JSON / citation 解析
│  ├─ citation-verifier.ts# strict 模式
│  └─ tool-state.ts       # 预算 + section 缓存
├─ dsh/boot.ts            # DSH 最小核心 boot / dispose
├─ units/                 # 实验：rule/llm 提纯、staging、signals
└─ graph/                 # 实验：unit_edges、扩散 signals
```

代码导航已用 **CodeGraph 1.6.2** 建过索引（53 files / 1,075 nodes / 2,607 edges），`.codegraph/` 已加入 `.gitignore`。常用：

```powershell
codegraph init .                          # 首次建索引
codegraph status                          # 索引状态
codegraph context "search ranking answer" # 任务相关符号
codegraph node Gateway.search             # 单符号源码 + 调用链
codegraph callers rankSections            # 谁调用
codegraph explore "answer service fallback"
```

## 9. 评测

离线评测在 `eval/kb-qa/`：80 条 mlbb 战斗 KB 查询（9 类，含 6 条负样本），KB 快照与评分契约固定，可复跑。

| 指标（80 条，top-5） | baseline-kb | gateway-no-graph（产品） | 门槛 |
| :--- | ---: | ---: | ---: |
| docRecall@5（expected-only） | 0.662 | **0.811** | ≥0.728 |
| sectionRecall@5 | 不适用 | **0.622** | ≥0.60 |
| MRR | 0.520 | **0.566** | ≥0.55 |
| 负样本 FP（非 degraded） | 100% | **0%** | ≤10% |
| p95 检索延迟 | 879ms | **955ms** | ≤1.2s |

> 955ms 是产品 HTTP `/api/search` 实测；评测原型 gateway-no-graph v6 为 752ms。

最小答案（`/api/answer`，80 条，**M0 代码口径**）：

| 方案 | 语义覆盖 | 精确率 | 平均字符 | p95 |
| :--- | ---: | ---: | ---: | ---: |
| KB 直接 top-5 + LLM | 0.320 | 0.910 | 172 | — |
| DSH fast | 0.616 | 0.910 | 319 | 2.9s |
| DSH deep（+KB 工具） | **0.764** | **0.926** | 464 | 15.2s |
| DSH auto（默认） | 0.610 | 0.873 | 329 | 6.9s |

> M1.1 改了默认行为（answerability + heuristic citation 过滤），但未在 80 条上端到端复测；80 条数字仍是 M0 口径。M1.1 的 30 条新集见 §9.1。

citation 抽检：默认 heuristic 在 74 点回放上 precision/recall 约 **82.8%**；strict 三档 high 档 93.8%、中间档 42 点交 verifier。旧 M0 的默认 58/74 = 78.4%、strict 71/76 = 93.4% 已作为历史口径保留。

### 9.1 M1.1 评测集（30 条）

`eval/kb-qa/queries.m1.jsonl`：20 条非“是否记录”负样本 + 10 条多跳/综合题，标签逐字命中 index.db 30/30。

| 指标 | 实测（2026-12-05，heuristic 2 轮 + strict 1 轮） | 说明 |
| :--- | :--- | :--- |
| 负样本空答案 | **18/20（答案级 FP 10%）** | 2 条进入答案生成（kbq-0104/0106） |
| 旧 74 正样本误弃 | 0 | 阈值 0.045/0.355 |
| 新 10 多跳误弃 | 0 | 同上 |
| 多跳答案语义覆盖 | 0.44 ~ 0.53（LLM judge） | precision 0.94~1.0；低于 0.65 目标 |
| 多跳答案 token 覆盖 | 0.15 ~ 0.23 | 长标签下词面口径明显低估 |
| mode / 延迟 | fast 7~8、deep 2~3；可回答题平均 3.3~3.7s | degraded 0（仅可回答题） |
| citation 支持率（heuristic） | **84.6%（missing 0，修复后）**；修复前对照 88.9%（missing 1） | 未达 90%，与 74 点回放一致 |
| citation 支持率（strict） | **46/49 = 93.9%，missing 0** | 可回答题平均延迟 4.6s；30 条 mode fast 10 / deep 0 |

**结论**：默认 heuristic 约 83~85%（单 run 实测），90% 需要 strict（实测 93.9%）；多跳答案覆盖不足，M1.1b 先补多跳答案质量，再进 M1.2。

### 9.2 M1.1b 多跳答案质量（2026-12-05）

改动：section 输入 900→2400 字、prompt 总护栏 40000、答案预算 600→900；prompt 增加“多子问题拆分、每子问题至少 1 点、每条只引用一个 section”。

| 指标 | 结果 |
| :--- | :--- |
| 10 条多跳 LLM judge | 3 轮 0.62 / 0.56 / 0.53，mean **0.57**（基线 ~0.49；目标 0.60 未达） |
| 10 条多跳 precision | mean 0.95 |
| 30 条 m1 负样本空答案 | 18/20（FP 10%） |
| 30 条 m1 citation | 46/50 = 92%，missing 0 |
| 旧 80 judge | 0.582（M0 0.610，-0.028；高于 0.55 底线） |
| 30 条 m1 延迟 | 可回答题平均 3.1s；全 30 p50/p95/max = 504/8214/10528ms（p95 >8s，已触发回退条件 #2） |
| 测试 | 125/125 |

**结论**：部分达成，0.57 < 0.60；旧 80 有 -0.028 取舍；全 30 p95 8214ms 超 8s。Lead 裁决保留 E2 默认（享受多跳收益），p95 长尾与旧 80 回归列入 M1.1c/M1.2 跟踪。M1.1c（两遍生成/按子问题独立检索/更强模型）列为可选，不阻塞 M1.2。详见 `eval/kb-qa/reports/m1.1b-2026-12-05.md`。

复跑：

```powershell
node eval/kb-qa/adapters/openviking-baseline.mjs --out eval/kb-qa/runs/baseline-kb/<run>.jsonl
node eval/kb-qa/adapters/product-gateway.mjs --out eval/kb-qa/runs/product/<run>.jsonl
node eval/kb-qa/score.mjs --run <run>.jsonl --out <report>.md --json <report>.json
```

结论与局限见 `eval/kb-qa/final-conclusion-2026-12-04.md`；评分口径见 `eval/kb-qa/README.md`。

## 10. M1.2 多 KB 与项目/global 范围（2026-12-05）

> 状态：代码与单测/集成测试已完成（`npm test` **214/214**，22 个测试文件）；live 80 条回归已跑并 PASS（2026-12-06），真实第二 KB 仍 blocked，见 §10.6。
> 方案：仍用单个 `index.db`，在文档上增加 `source_id/project`；不按项目拆库、不新增依赖。

### 10.1 配置模型

`config.json` 新增两个可选字段：

* `sources[]`：`{ id, baseUrl, kbUri, project, scope: 'project'|'global', enabled }`（`src/types.ts:17-25`）。`scope=project` 的 source 只对同 `project` 的查询可见；`scope=global` 跨项目可见。
* `defaultProject`：请求未给 `project` 时使用（`src/types.ts:203-206`）。

派生与校验：

* `resolveSources(config)`：`sources` 非空 → 校验后使用；未提供/`[]` → 由 `openviking` 派生单 `default` source（`scope:'project'`、`enabled:true`），旧配置行为不变（`src/config.ts:93-111`）。
* `validateSources`：id 唯一；`(baseUrl,kbUri)` 唯一（baseUrl 去尾斜杠后比较）；id/baseUrl/kbUri/project 非空；scope 枚举；`enabled` 缺省 `true`、非布尔抛错（`src/config.ts:114-140`）。
* `resolveDefaultProject`：显式 `defaultProject` → 旧 `openviking.project`（仅当匹配 enabled project source）→ 首个 enabled project source；显式值不匹配任何 enabled project source 抛错；只有 global source 时返回 `undefined` + warning（`src/config.ts:153-181`）。`loadConfig` 在加载期执行它做 fail fast（`src/config.ts:234-248`）。
* 非法 shape（`sources` 非数组、`defaultProject` 非字符串）在 merge 前抛错（`src/config.ts:238-243`）；`enabled:null` 等元素级非法值由 `validateSources` 抛错（`src/config.ts:128-129`）。
* `synaptex init` 仍只写 `openviking`（`src/config.ts:259-270`）；用户添加 `sources` 后旧字段作为兼容/缺省。

Gateway 构造时 `client` 与 `sources` 严格二选一：都给、都不给、`sources: []` 均抛错（`src/gateway.ts:70-88`）；运行期 `KbSource` 结构见 `src/types.ts:28-34`。

### 10.2 索引（index.db v2）

> 行号口径：2026-12-07 工作区（M1.4-T5a 在 `IndexStore` 构造函数中插入迁移前备份逻辑，`store.ts` 行号整体后移；备份见 §14.3）。

* 列：`documents.source_id`（默认 `'default'`）与 `documents.project`（默认 `''`）（建表 `src/index/store.ts:168-169`、补列 `:250-251`）；`retrieval_log.project`/`scopes_json`（`src/index/store.ts:187-188, 252-253`）。
* 迁移：打开库时在单事务内用 `PRAGMA table_info` 幂等补列 + `CREATE INDEX IF NOT EXISTS idx_documents_source` + `PRAGMA user_version=2`（`src/index/store.ts:246-257`；`SCHEMA_VERSION=2` 见 `:7`；`user_version` 写入见 `:255`）；迁移失败先关句柄再抛（`src/index/store.ts:199-206`）。
* 迁移前备份：旧库（`user_version<2` 且已有用户表）在迁移写入前先 WAL checkpoint 再复制 `<db>.bak-<UTC yyyyMMddHHmmss>`（`src/index/store.ts:213-243`，详见 §14.3；`tests/index-backup.test.ts` 7 例）。
* 写路径：`upsertDocument(..., sourceId='default', project='')`（`src/index/store.ts:319-350`）；`touchOwnership(uri, sourceId, project)` 只改归属、不重读正文（`src/index/store.ts:356-361`）；`buildIndex` 的 skip 分支在归属不一致时用它接管（`src/index/build.ts:74-90, 113-122`）。
* 读/删路径：`listDocumentUris(sourceId?)`（`src/index/store.ts:363-370`）；`deleteMissing(present, sourceId?)` 只清本 source（`:373-385`）；`deleteSourcesNotIn(ids)` 全部 source 成功后才 prune，空列表 no-op 防误清空（`:388-400`）；`countsBySource()` 按 `source_id` 分组（`:409-424`）。
* `buildIndex`：options 增加 `sourceId/project`，结果 `documents/sections` 改为本 source 计数（`src/index/build.ts:6-28, 104-108`）；`deleteMissing` 按 source（`:105`）。
* CLI `index`：遍历 enabled source，每 source 独立 client（`src/cli.ts:258-340`；`buildClientForSource` 见 `:70-73`）；全部成功才 `deleteSourcesNotIn`（`:331-335`）；任一失败 exit 1 且不 prune（`:327-330`）；无 enabled source exit 1（`:263-266`）。单 source 成功输出与 M1.1 逐字一致，多 source 逐 source 打印（`:270-277, 311-325`）。

### 10.3 Gateway：多 source 扇出

`Gateway.search(query, topK?, context?)`（`src/gateway.ts:90-212`）：

1. 解析 `project = context.project ?? defaultProject`、`scopes = context.scopes ?? ['project','global']`（`src/gateway.ts:100-101`）。
2. 选 source：`enabled !== false` 且 `scope ∈ scopes` 且（global 或 `source.project === project`）；旧 `client` 构造不参与过滤（`src/gateway.ts:215-222`）。过滤后为空 → 空结果 + `error='no source for project/scopes: ...'`、`degraded=false`，不发起 find（`:102-112`）。
3. 并行 `find`，单 source `withTimeout(sourceTimeoutMs)`（`:118-133, 347-355`）；超时只算该 source 失败。
4. 三态：全部失败 → `degraded=true`；部分失败但有成功 source → `degraded=false + partial=true + error`；单 source 失败沿用旧 `degraded=true`（`:137-147, 192-201`）。
5. 多 source 候选 annotate `sourceId/project/scope/sourceWeight`；uri 去重时 project 优先、global 重复丢弃（`:228-247, 301-312`）。
6. 多 source 先 over-fetch `min(50, topK*3)` 再重排（`:164-166`）；`sourceWeight` 在 `rankSections` 计分后乘最终 score 并参与排序（`src/kb/section.ts:226-233`）；按 `globalQuota` 限额、取 topK 并重排 rank（`src/gateway.ts:180-186, 327-344`）。`globalQuota` 仅在“本次有成功返回的 project source”时施加；只有 global 或 project 全失败时不限额。
7. 输出：单 source（旧 client 或过滤后实际只剩 1 个）走 `legacyHits`，只保留旧 6 字段、响应无 `sources/partial`（`:113-114, 189-191, 315-324`）；多 source 才在 `SearchHit` 上带 `source/project/scope`，响应带 `sources`（本次尝试的 source，含失败）与可选 `partial`（`src/types.ts:94-98, 180-183`；`src/gateway.ts:192-201`）。

默认值：`globalWeight=0.9`、`globalQuota=2`、`sourceTimeoutMs=5000`（`src/config.ts:28-32`；Gateway 侧对缺省/非法值同值兜底 `src/gateway.ts:50-52, 270-281`）。

### 10.4 接口与上下文

HTTP（`src/http.ts`）：

* `/api/search`、`/api/answer` body 增加可选 `project`（非空字符串）与 `scopes`（`project|global` 子集，去重）；非法类型/空数组 400（`:218-241, 291-315`）。
* 请求 context 透传给 Gateway/AnswerService，并写入 `retrieval_log.project/scopes_json`（`:500-514, 542-554`；`src/index/store.ts:520-536`）。
* `/api/config` 仅在显式 `config.sources.length > 1` 时追加脱敏 `sources: [{id, project, scope, kbUri}]`（不含 baseUrl/enabled）（`:409-435`）。
* `/api/index/status` 仅在 `countsBySource()` 返回 >1 个 source 时追加 `sources: [{id, documents, sections}]`；单 source 保持旧 JSON（`:452-473`）。

MCP（`src/mcp.ts`）：

* `synaptex_search` / `synaptex_answer` schema 增加可选 `project`、`scopes`（`:40-42, 82-84`），透传为 context（`:46-47, 88-95`）；`synaptex_expand` 不变。
* 多 source 命中才追加 `source/project/scope`，响应按需追加 `partial/sources`；单 source 输出保持旧形状（`:54-68, 102-109`）。
* 口径差异：HTTP 对 `scopes: []` 返回 400，MCP 视为“未提供”→ 默认 project+global；MCP 对 `project: ""`/纯空白同样容错（C 审查 N-1，`:12-20`）。

CLI（`src/cli.ts`）：

* `search`/`answer` 支持 `--project <p>`、`--scopes project,global`（也支持 `--xxx=value`；非法返回 2）（`:43-44, 408-460, 462-546`；解析见 `:120-129`）。
* 所有入口用 `sources` 构造 Gateway（`resolveGatewayScope` `:85-100`、`buildGateway` `:102-117`）；旧 `client` 分支会忽略 context，已不使用。只有 global source 时打 `[config]` warning（`:88`）。

Answer（`src/answer/`）：

* `AnswerService.answer(query, topK?, mode?, context?)` 把 context 传给 Gateway 与 fast/deep answerer（`src/answer/service.ts:97-104, 148, 164`）。
* `DshAnswerer` 在每次请求的 `agents.create.setup` 闭包里捕获 context，`knowledge_search` 用同一 context（`src/answer/dsh-answerer.ts:156, 185-188, 231-236, 274-276`），不使用实例字段，避免并发串项目；`LlmAnswerer` 不用工具，忽略 context（`src/answer/llm-answerer.ts:43-44`）。

### 10.5 兼容与迁移

* 旧配置（无 `sources`）：派生单 `default` project source；旧 CLI/HTTP/MCP 调用不带 project/scopes 时按默认项目 + project/global 检索；单 source 响应与 M1.1 逐字一致（旧 125 例零回归 + 新增精确断言）。
* 旧 `index.db`：首次打开自动补列/索引，旧文档 `source_id='default'`、`project=''`，旧 `retrieval_log` 行 `project/scopes_json` 为 NULL；重复打开幂等（A 审查用真实 `user_version=0` 旧库独立验证）。
* 真实旧库迁移（2026-12-06 live 取证）：工作区旧库副本 `user_version=0`（197 docs / 2252 sections、无 `source_id` 列）在真实 `synaptex start` 启动时自动迁移到 `user_version=2`；迁移后 197/2252 计数不变、197 篇全部 `source_id='default'`/`project=''`，`retrieval_log` 新增 80 行（1202→1282），未手工重建索引（`.tmp/team/eval-m1.2/migration-before.json` / `migration-after.json`）。
* 首次升级后运行 `synaptex index` 可能打印 `清理未配置 source: 删除 N 文档`（旧库中已不在配置里的 source 文档被 prune，属数据迁移事件）。
* 单 source 逐字不变只对旧 project source 成立：单显式 global source 会乘 `globalWeight`（见 §10.6）。
* `synaptex init` 不写 `sources/defaultProject`。

### 10.6 已知限制与待办

| 项 | 状态 / 说明 |
| :--- | :--- |
| 第二真实 KB | **未验证（blocked）**：本机只有 `mlbb/battle`（2026-12-06 复核 `viking://resources` 下仍只有 `mlbb`）；双 source 逻辑用 fake clients 覆盖（`tests/gateway-sources.test.ts`），不冒充真实多 KB（M1.2 设计稿 §8 明确 blocked/partial） |
| live 80 条回归 | **已跑（2026-12-06）PASS**：真实旧库迁移 + 真实 OpenViking 80 条，docRecall@5 0.851（baseline 0.811）、sectionRecall@5 0.703（0.622）、p95 625ms（955ms）、负样本 FP 0%（0/6）；对照 2026-12-04 旧 baseline，期间夹有 M1.1 提交与 KB 重新 ingest，+4.0 点不全部归因 M1.2（报告 `eval/kb-qa/reports/m1.2-full80-2026-12-06.md`）。live project/scopes：`mltrunk` 返回 5 条结果、`unknown-project` 返回 `no source for project/scopes` 错误 JSON，均 exit 0 |
| 评测跨项目 `must_not` | **未补**：`eval/kb-qa/` 未加多项目标注；第二真实 KB 缺失期间无法做真实跨项目串味验证 |
| over-fetch / quota 边界 | `over-fetch=min(50, topK*3)`；topK=50 时不放大、global 候选密集时仍可能欠填；`globalQuota` 仅在本轮有成功返回的 project source 时施加（B 审查 I-1 已修），project 成功但 0 命中仍会限额 |
| 单 global source 权重 | 单显式 global source 也乘 `globalWeight=0.9`；因此“单 source 逐字不变”只对旧 project source 成立（B 报告 §3.5、B 审查 P7） |
| 配置兼容边缘 | 旧配置 `openviking.project=''` 现在会在派生/校验时报错（M1.1 不报；默认配置与仓库示例无此形态，A 审查 M5） |
| `AnswerResult` 字段 | 不携带 `partial` 标志（也不携带 `sources`）；但 `partial:true + error` 时透传 `error`——弃权、空结果、fast/deep 正常结果路径同样透传，`degraded`/`abstain` 语义不变（C 审查 SF-2 已修，task-9；`tests/answer.test.ts` 锁定） |
| 多 source 诊断面 | `synaptex start` 横幅与 `/health` 仍只报旧 `openviking` 字段，`/api/config` 不含 `defaultProject`（C 审查 N-6，nit；单 source 旧 JSON 不变） |
| 超时 | 只 `Promise.race` 忽略结果，不 abort 底层 HTTP 请求（B 审查 M-2） |
| `sources` 语义 | partial/degraded 时 `sources` 含失败 source（“尝试过”而非“成功”） |
| disabled source | 索引保留 disabled source 的文档不 prune；`/api/index/status` 的 `sources` 计数含这些文档（A 审查 I2、C 报告 §3.1） |
| CLI 集成测试 | 多 source `index` 的 prune-on-success/no-prune-on-failure 仅仓库外冒烟脚本覆盖，未入库（A 审查 I3） |
| 不做 | 不拆多库、不做跨 KB 分数归一化、无项目注册表 UI（M1.2 设计稿 §10） |

测试：M1.2 新增 `tests/sources.test.ts`（22 例）、`index-sources.test.ts`（13 例）、`gateway-sources.test.ts`（21 例）、`mcp.test.ts`（6 例）、`cli.test.ts`（1 例，CLI 缺值 exit 2 真实进程用例），并扩展 `http`（+5）、`http-index`（+6）、`answer`（+7）；全量 `npm test` 214/214（22 个测试文件）。

## 11. M1.3 记忆工具联邦（2026-12-07）

> 状态：代码与单测/集成测试完成（`npm run build` exit 0、`npm test` **351/351**，27 个测试文件；独立整体审查 PASS_WITH_MINOR 的 3 条 should-fix 已处理：S-1 URL 凭据/错误脱敏、S-2 MCP 原型键防御、S-3 CLI 级联邦端到端测试）；mock 延迟门禁 **PASS**（p95 增量 216.7ms ≤ 300ms、`resultsIdentical=true`、timeoutsRecorded=10）；真实 OpenViking live 手工观测两轮（10 条/轮）：首轮 p95 636ms/`degraded=0`，复跑 p95 802ms/`degraded=1`（1 条约 800ms 超时），说明真实抖动明显、**不设自动门禁**。改动仍在工作区未提交，等待 Lead 收口。
> 默认关闭：`federation.enabled=false`；未配置 `memoryTools` 时 wrapper 不安装、零网络，输出与 M1.2 逐字一致。方案与裁决见 `.tmp/team/m1.3/plan.md` / `decisions.md`（Q1~Q13）。

### 11.1 目标与只读边界

把“记忆工具”（OpenViking 记忆 / DSH 记忆等 MCP 记忆服务）作为**只读补充候选**接入检索侧：

* **只占尾部配额**：记忆结果只进 `SearchResponse.toolRefs`（总上限 3 条），不参与 `rankSections`、不参与 `globalQuota`、不影响 `results` 顺序；答案路径（`/api/answer`、`synaptex_answer`、`synaptex_expand`）**不接联邦**（Q11），citation 仍以 KB 为准。
* **不复制正文**：HTTP 适配器请求体固定 `read_content:false`（无配置项可改，`src/sources/http-memory.ts:110-116`）；snippet 只取 `abstract` 压缩空白后前 240 字符；`toolRefs` 不写 `index.db`/`retrieval_log`、不落盘。
* **不写入**：不实现 Agent 写入工具，不调用 OpenViking `remember/write/edit/forget` 等写接口；MCP 侧只调用搜索类工具。
* **不改 KB 三态**：记忆源失败/超时**只**写 `federation.degraded` / `federation.errors`（每条 ≤200 字符、最多 10 条），KB 的 `results/degraded/partial/error` 与 HTTP 状态码不变（`tests/federation.test.ts`、`tests/federation-wiring.test.ts` 逐条断言）。
* **无新增依赖**：MCP 用已有 `@modelcontextprotocol/sdk`，HTTP 用内置 `fetch`；不改 `index.db` schema。

### 11.2 配置模型与校验

| 位置 | 内容 |
| :--- | :--- |
| `src/types.ts:220-223` | `AppConfig.memoryTools?: MemoryToolConfig[]` / `AppConfig.federation?: FederationConfig`（缺省不出现） |
| `src/types.ts:235-270` | `MemoryToolConfig`：`id / transport / enabled / url / command / args / env / tool / searchPath / apiKeyEnv / headers / scoreThreshold / targetUri / scopeMap / timeoutMs / quota / snippetChars` |
| `src/types.ts:273-282` | `FederationConfig`：`enabled`（缺省 false）、`maxRefs`（3）、`perToolLimit`（=maxRefs）、`timeoutMs`（800） |
| `src/types.ts:41` | `SearchContext.federation?: boolean`（请求级开关） |
| `src/types.ts:186-189` | `SearchResponse.toolRefs?: ToolRef[]` / `federation?: FederationStatus`（仅联邦开启时出现） |
| `src/types.ts:284-340` | `ToolHit` / `ToolRef`（6 字段，无正文）/ `FederationStatus`（`tried/skipped/degraded/errors`）/ `MemoryToolSource`（`search` + 预留 `get?` + `close?`） |
| `src/config.ts:78-84` | `DEFAULT_FEDERATION = { enabled:false, maxRefs:3, perToolLimit:3, timeoutMs:800 }` |
| `src/config.ts:182-215` | `resolveMemoryTools`：派生 enabled/上限/超时并调用校验；`memoryTools` 类型错、`federation` 非对象抛错；无工具时 `tools=[]` |
| `src/config.ts:231-332` | `validateMemoryTools`：id 唯一、transport 枚举、http 必须 `url` 且不得带 `command/args/env/tool/scoreThreshold`、mcp `url` 与 `command` 二选一、`timeoutMs` 50..10000、`quota` ≥1、`snippetChars` 40..2000、`scopeMap` 非空字符串映射 |
| `src/config.ts:537-540` | `mergeConfig` 只在显式配置时透传 `memoryTools`/`federation`；`defaultConfig()`/`initConfigPayload` 不新增输出键 |
| `src/config.ts:543-563` | `loadConfig` 加载期 fail fast（非法 `memoryTools`/`federation` 直接报错，不返回半成品） |
| `src/config.ts:273-274,474-486` | **URL 凭据拒绝（S-1）**：http/mcp 的 `url` 含 userinfo（`new URL(url).username/password` 非空）一律 fail fast，`loadConfig`/`resolveMemoryTools` 同源生效；错误消息只给半脱敏 URL（`http://***@host/path`），不回显用户名/密码；非法格式 URL 不在此拦截，由运行期适配器给稳定脱敏错误 |

`synaptex init` 不写任何新字段；旧配置（无 `memoryTools/federation`）行为不变。

### 11.3 开关优先级（三层，默认关闭）

| 层 | 位置 | 规则 |
| :--- | :--- | :--- |
| 安装层 | `src/sources/index.ts:142-158` | `tools.length === 0` → **返回裸 gateway**（不构造 wrapper、零额外键、零网络） |
| 配置层 | `src/federation.ts:301-305` | `enabled = context.federation ?? config.federation.enabled`；缺省 `options.enabled=false`（安全侧） |
| 请求层 | HTTP body / MCP 参数 / CLI flag | `federation=true/false` **优先于**配置；关闭时返回内层**同一响应对象**（引用相等） |

三入口取值：HTTP `POST /api/search` body `federation?`（非布尔 400，`src/http.ts:171-175`）；MCP `synaptex_search` 参数 `federation?: z.boolean().optional()`（`src/mcp.ts:48`）；CLI `search --federation` / `--no-federation` / `--federation=true|false`（其它值 exit 2，`src/cli.ts:500-517`）。

### 11.4 数据流（串行启动，Q8）

```text
HTTP POST /api/search ─┐
MCP synaptex_search ───┼─> FederatedGateway.search(query, topK, context)   src/federation.ts:297-339
CLI search ────────────┘        │
                                ├─ 0. 先 await 内层 Gateway.search(...)（KB 主路径完全复用，零改动）
                                ├─ 1. effectiveEnabled = context.federation ?? config.enabled
                                │      false / tools=[] / 空查询 → 返回内层同一对象
                                ├─ 2. KB degraded=true 或（error 且 partial≠true）→ 返回内层同一对象
                                ├─ 3. Federation.search(query, {project})                    :141-204
                                │      选源（scopeMap 命中 → targetUri → 否则 skipped，不跨项目查）
                                │      Promise.all 并行 + 单源 withTimeout（工具级覆盖联邦级）
                                │      校验/标准化 → score 降序（同分工具序、entryId）→ toolId+entryId 去重
                                │      → per-tool quota → 总 maxRefs=3 → 投影 ToolRef
                                └─ 4. response = {...kb, latencyMs: 总耗时, toolRefs?(非空), federation}
```

要点：

* **KB 仍是主路径**：先 await 内层 `Gateway.search`（`src/gateway.ts:90-212`），多 source/global quota/三态逻辑零改动；KB 不可用时联邦不掩盖故障、也不额外耗时。
* **记忆工具之间并行**：`Promise.all` + 每工具独立 `withTimeout`/try-catch；单源失败不影响其它源、不抛到调用方。
* **合并确定性**（`src/federation.ts:342-374`）：`score` 降序 → 工具配置顺序 → `entryId` 字典序；去重 key = `toolId + entryId`（保留高分）；单工具 `quota`；总 `maxRefs`。
* **Q8 串行**：KB 完成且可用后才启动记忆工具 fanout；若真实 live 增量超阈值，切换“KB+记忆并发”只改 wrapper 内一处，结果不变。

### 11.5 KB 隔离矩阵（测试逐条断言）

| KB 情形 | 关闭联邦 | 开启联邦 |
| :--- | :--- | :--- |
| 正常 | 原响应 | `results` 与关闭时 **deepEqual**；`degraded/partial/error/answer/sources` 不变；追加 `toolRefs`（≥1 条）/`federation` |
| 部分 source 失败（`partial=true` + `error`） | 原响应 | 联邦**照常**（KB partial 不等于不可用）；`partial/error` 原值保留 |
| 全部 source 失败（`degraded=true`） | 原响应 | **不调用记忆工具**；`degraded/error` 不变；无 `toolRefs/federation` |
| 无 source（`no source for project/scopes`） | 原响应 | 不调用记忆工具；原样返回 |
| 空查询 | 早返回空响应 | 不调用记忆工具（wrapper 提前返回） |
| 记忆源全部失败/超时 | — | KB 响应字节不变；`federation.degraded=true/errors`；HTTP 仍 200 |
| 记忆源部分失败 | — | 成功源 `refs` 保留；`errors` 含失败源 |
| 联邦执行器自身抛错 | — | 兜底 `federation.degraded=true`，KB 结果不变、不抛 |

`latencyMs` 仅在联邦实际执行分支被覆盖为 wrapper 总耗时；所有透传分支保持 KB 原值。

### 11.6 适配器与超时（`src/sources/`）

| 位置 | 内容 |
| :--- | :--- |
| `src/sources/timeout.ts:12-23` | `TimeoutError`：稳定 message `timeout after <ms>ms (<label>)` |
| `src/sources/timeout.ts:50-84` | `withAbortTimeout`：真 `AbortController`（先 reject TimeoutError 再 abort），定时器 `unref()`、结算清理 |
| `src/sources/timeout.ts:90-92` | `withTimeout` 兼容签名（只 race、不中止底层；HTTP/MCP 内部用 `withAbortTimeout`） |
| `src/sources/http-memory.ts:105-147` | `search`：解析 target（`scopeMap` → `targetUri` → 无则 `[]` 零请求）→ `POST {url}{searchPath}` → 解析；`close` 为 no-op（:148） |
| `src/sources/http-memory.ts:180-257` | 响应解析：`result.memories[]` → `result.resources[]` → `result` 数组；字段映射 `uri→entryId`、有限 `score`、`abstract→snippet/title`（≤80）；`quota` 截断、`scoreThreshold` 双保险过滤 |
| `src/sources/http-memory.ts:259-285,308-341` | 错误映射：超时原样透传；HTTP 非 2xx/非 JSON/形状异常 → 源级 Error；网络/URL 构造错误只给稳定脱敏类别（`URL 含凭据，请求被拒绝` / `URL 无效` / `网络连接失败（code）`）；响应体错误文本再做 userinfo→`***`、http(s) URL→origin 的脱敏（S-1） |
| `src/sources/mcp-memory.ts:88-104` | `McpMemorySource`：`url`（streamable HTTP MCP）或 `command/args/env`（stdio）；懒连接、单 Client 复用、`close()` 幂等 |
| `src/sources/mcp-memory.ts:235-295,568-582` | 连接生命周期：`ensureClient` 单飞、`createTransport`、`discardClient`（连接错误下次重连一次）；连接/调用错误文本统一脱敏（userinfo→`***`、http(s) URL 收敛为 origin，S-1） |
| `src/sources/mcp-memory.ts:298-314` | **scopeMap 原型键防御（S-2）**：`Object.hasOwn(this.scopeMap, project)` + 仅接受非空字符串，`project=__proto__/constructor/toString` 时不命中、回退 `targetUri` 或无 target（零请求），与 HTTP 适配器一致 |
| `src/sources/mcp-memory.ts:325-435` | `parseOutcome`：`structuredContent` → 文本 JSON → 人读文本（`parseFindText` 对齐 OpenViking `find` 输出）；未知格式/条数不一致显式报错，不返回半成品 |
| `src/sources/index.ts:48-121` | `createMemoryTools` / `createMemoryToolSource` / `wrapMemoryTool`：按 transport 构造真实适配器，薄包装挂 `enabled/targetUri/scopeMap/quota/timeoutMs` 元数据（不 spread class 实例） |
| `src/sources/index.ts:127-136` | `closeMemoryTools`：逐个 `close?.()`（`Promise.allSettled`），幂等、单源失败不抛 |
| `src/sources/index.ts:142-158` | `buildFederatedGateway`：`tools.length===0` 返回裸 gateway，否则包 `FederatedGateway` |

MCP 连接/子进程在 `synaptex start` 的 shutdown、`synaptex mcp` 的 shutdown、`synaptex search` 的 `finally` 中关闭；HTTP server `close` 事件也会触发关闭（幂等）。

### 11.7 接口接线（关闭态逐字兼容）

| 面 | 位置与行为 |
| :--- | :--- |
| HTTP | `src/http.ts:171-187` `parseFederation`（键缺省 → undefined；非布尔 → 400）；`src/http.ts:256-270` `buildSearchGateway`（无 `memoryTools` → 裸 gateway；有 → `FederatedGateway`）；`src/http.ts:459` 路由（`/api/search` 用 wrapper，`/api/answer` 仍用外部注入的裸 answer）；`src/http.ts:463-467` server `close` 关记忆工具 |
| MCP | `src/mcp.ts:12-24` `toSearchContext` 透传 `federation`；`src/mcp.ts:48-57` schema 与回调；`src/mcp.ts:80-81` 仅在有值时追加 `toolRefs`/`federation`；`synaptex_answer`/`synaptex_expand` 不变 |
| CLI | `src/cli.ts:500-517` `--federation`/`--no-federation` 解析（非法值 exit 2）；`src/cli.ts:165-195` wrapper 构造与启动横幅；`src/cli.ts:531-543` search 接线 + `finally` 关闭；`src/cli.ts:395-467` start 接线与 shutdown；`src/cli.ts:631-672` mcp 接线（answer 用裸 `bareGateway`） |
| 启动横幅 | 仅配置了 `memoryTools` 时打一行 `[federation] tools=<id:transport,...> enabled=<bool>`（start → stdout；mcp → stderr，避免污染 JSON-RPC） |

关闭态证据：HTTP/MCP 响应都有 `deepEqual` + 整段 JSON 字符串逐字断言（`tests/federation-wiring.test.ts`，24 例）；无 `memoryTools` 时不安装 wrapper、记忆源零调用。CLI 自建 wrapper 路径由 3 例 `spawn`（非 `spawnSync`）+ 进程内 mock OpenViking/记忆 HTTP server 的端到端测试覆盖（toolRefs/`federation.tried`、`--no-federation` 零请求且无两键、无 `memoryTools` 时零记忆请求且旧形状；S-3），并有一条端到端复现“URL 凭据不进入 `federation.errors`”的用例（S-1）。

### 11.8 评测方式（mock 门禁 + live 手工）

脚本 `eval/kb-qa/adapters/federation-latency.mjs`（零第三方依赖，import `dist/src/federation.js` + `dist/src/sources/http-memory.js`；不进 `npm test`，Q13）：

* **mock 口径（自动门禁）**：fake KB gateway（0ms + 固定 20 条 section）对比 `FederatedGateway`（mock HTTP 记忆源固定 200ms；每 5 条注入一次 HTTP 500）；30 条查询、off/on 各一轮。2026-12-07 实测：off p95 0ms、on p95 216.7ms、**p95 增量 216.7ms ≤300ms**、`resultsIdentical=true`、KB 其它字段不变、`toolRefs` 非空 24/30、`degraded` 6/30；独立超时用例（50ms 超时 vs 1000ms 延迟）10/10 超时、KB 不变。报告 `eval/kb-qa/reports/federation-latency-2026-12-07.md`/`.json`。
* **live 手工（不设自动门禁）**：本机 OpenViking 0.5.5 真实记忆搜索两轮（10 条/轮）：首轮 on p95 636ms、`toolRefs` 10/10、`degraded=0`；复跑 on p50 449ms / p95 802ms、`toolRefs` 9/10、`degraded=1`（1 条约 800ms 超时）。真实 embedding 延迟与抖动明显，不适合当 CI 门禁，只作发布前人工观测。
* 复跑：`npm run build && node eval/kb-qa/adapters/federation-latency.mjs --count 30 --mock-delay 200`。

### 11.9 已知风险与限制

| 项 | 状态 / 说明 |
| :--- | :--- |
| 默认关闭 | 无质量评测证明收益前不默认开启；开启需配置或请求显式 `true`；“做了但没人用”的风险由 README 配置示例缓解（M1.4 再定是否默认开） |
| 真实延迟/冷启 | 真实记忆 find 438~528ms、冷启可 >800ms；默认 800ms 超时可能常触发 `federation.degraded`，`timeoutMs` 可调；live 只观测不设门禁 |
| 跨 peer 串味 | OpenViking 默认 peer scope=all；`scopeMap` 只收窄“目标根”，不做条目级 peer 过滤（M1.3 不实现） |
| MCP 文本格式漂移 | OpenViking 升级/代理差异可能导致解析失败 → 该源降级（不返回半成品）；HTTP 适配器为首选；M1.4 升级门禁建议加“记忆搜索契约探针” |
| 跨工具分数不可比 | `score` 不做跨工具归一化；用 per-tool quota + 总上限 3 控制影响，`toolRefs` 只是补充候选、不作 citation |
| 答案路径不接联邦 | `/api/answer`、`synaptex_answer`、`synaptex_expand` 仍只看 KB（Q11），避免答案质量/延迟回归 |
| URL 凭据/敏感信息（S-1，已修） | **配置期**拒绝 `memoryTools[].url` 的 userinfo（`http://user:pass@host` 一律 fail fast，错误只给 `http://***@host/path`）；**运行期** HTTP/MCP 连接/HTTP 状态错误统一脱敏（userinfo→`***`、http(s) URL 收敛为 origin），不把完整 URL 写入 `federation.errors`；`apiKeyEnv` 密钥只进请求 header（不进 body/日志/错误）。测试覆盖：配置拒绝（http/mcp）、适配器脱敏、HTTP 端到端复现“errors 不含 secret” |
| 原型链键（S-2，已修） | MCP `scopeMap` 查找改为 `Object.hasOwn` + 仅接受非空字符串，与 HTTP 适配器一致；`project=__proto__/constructor/toString` 不命中（零请求/`[]`），不再可能把 `Object.prototype` 成员塞进 `target_uri` |
| CLI 端到端验证（S-3，已补） | `spawn`（非 `spawnSync`）`dist/src/cli.js search` + 进程内 mock OpenViking/记忆 HTTP server 覆盖 CLI 自建 wrapper 路径（toolRefs/`federation.tried`、请求级关闭零请求、无工具零记忆请求）；启动横幅仍不单测（长驻进程） |
| 评测边界 | mock 用固定延迟，不覆盖真实 embedding/限流/MCP transport；live 为手工观测 |

## 12. 约束与已知限制

* **运行环境**：Node `>=24.9.0 <25`；开发机 Node 26 可构建/测试，但 `/api/answer` 建议 Node 24。
* **DSH 固定版本**：`0.2.2-rc.5` 最小核心；依赖安装约 237MB / 2.5 万文件。
* **多 KB 已支持、第二真实 KB 未验证**：M1.2 起 `sources[]` 支持多 KB / project / global；本机只有 `mlbb/battle` 一个真实 KB，第二真实 KB 未验证，跨项目 `must_not` 未补（见 §10.6）。live 80 条单 source 回归已于 2026-12-06 跑过并 PASS（docRecall@5 0.851 / sectionRecall@5 0.703 / p95 625ms / 负样本 FP 0%）。默认配置形态仍是单 KB、单项目。
* **记忆工具联邦已支持、默认关闭**：M1.3 起可配置只读记忆工具（HTTP/MCP），检索时作为尾部 `toolRefs`（≤3 条）补充；默认 `federation.enabled=false`、未配置 `memoryTools` 时零网络零输出变化。真实 live 只做手工观测（不设自动门禁）；跨 peer 串味、MCP 文本漂移、真实延迟/冷启见 §11.9。
* **通用拒答为启发式**：answerability 只按 top1 lexical/score 判断；20 条新负样本 FP 10%，不是模型级“无答案”检测。
* **citation 支持率**：默认 heuristic 约 82.8%（74 点回放）/ 84.6%（M1 30 条，修复后；修复前 88.9% 含 1 条 missing）；strict 实测 93.9%、missing 0，可回答题平均延迟约 4.6s。
* **多跳答案质量仍不足**：M1.1b 后 10 条多跳 judge 覆盖 mean 0.57（目标 0.60），旧 80 judge 0.610→0.582；M1.1c 可选，不阻塞 M1.2。
* **图/units 默认关闭**：没有足够证据证明增益；实验代码保留。
* **本地服务无鉴权**：只监听 loopback，不要暴露公网。

## 13. 打包与安装

* 发布面：`package.json#files` 白名单 `dist` / `!dist/tests` / `profiles` / `web` / `README.md` / `CHANGELOG.md` / `LICENSE` / `NOTICE`；`private: false`、`license: UNLICENSED`（内部专有，见 `LICENSE`），元数据含 `repository`/`homepage`/`bugs`。`profiles/synaptex` 随包发布。
* 包体积：`npm pack` 实测 **79 项 / 约 152KB 压缩 / 约 632KB 未压缩**（2026-12-07；改前 137 项 / 271KB，`dist/tests` 不再入包）。
* 安装形态：开发用 `npm ci` + `npm run build`；发布形态 `npm install -g <tgz 或内网 registry 包>`。安装/升级/回滚/发布步骤见 README 对应章节。
* 安装冒烟（2026-12-07，本机 Node 26）：干净目录 `npm install <tgz>`（离线 `--offline` 因缓存无 rc 依赖失败、联网成功，490 packages）→ 包内 `dist/src/cli.js` 存在、`node_modules/.bin/synaptex` 链接成功、`--help` 打印用法（当前 exit 2）、`SYNAPTEX_HOME=<dir> init` exit 0、`SYNAPTEX_HOME=<真实索引导出> check` exit 0（真实 OpenViking：197 docs / 2252 sections、`degraded=false results=5`）。Node 24 本机未验证（CI 待首跑）。
* **尚未发布到内网 registry**（缺 registry 地址/凭据，publish 人工 blocked）；CI 未在 GitHub Actions 真跑。发布检查与门禁脚本见 §14.4。

## 14. M1.4 发布、可观测性与升级（2026-12-07）

> 状态：发布面/CI/发布检查/升级门禁/迁移备份/可观测性/文档已交付；**publish、CI 首跑、Node 24 本机验证仍 blocked/partial**（详见 `docs/development-plan.md` §6.4）。本机门禁：`npm run build` exit 0、`npm test` 370/370（29 个测试文件）、`npm run release:check` exit 0、`eval/kb-qa/gate.mjs` 4/4 PASS（exit 0）。

### 14.1 `/api/stats`

`GET /api/stats[?since=]`（`GET`/`HEAD`；其余 405），只读汇总本地 `index.db` 的检索日志与反馈。实现：`src/http.ts:475-491` 路由、`src/index/store.ts:436-495`（`retrievalStats`）/`:501-518`（`feedbackCounts`）。

| 字段 | 口径 |
| :--- | :--- |
| `since` | 请求窗口（Unix ms）；未给为 `null`（全量）。`?since=` 支持纯数字 Unix ms 与 ISO 8601（`Date.parse`），过滤 `retrieval_log.created_at` / `feedback.created_at`，**含边界**；负数/小数/空串/非法 ISO → 400。 |
| `retrieval.count` | 时间窗内 `retrieval_log` 行数。 |
| `retrieval.degraded` | 窗口内 `degraded=1` 行数。 |
| `retrieval.p50` / `p95` | 按 `latency_ms` 升序的**最近秩**（nearest-rank，`rank=ceil(p/100*n)`，1 起）；`n=0` → `null`；单位毫秒。 |
| `retrieval.byProject` | 按 `project` 分组计数；`project IS NULL`（旧日志无 context）单独成组 `project: null`。排序：count 降序 → project 字典序升序 → NULL 最后。 |
| `retrieval.byScopes` | 按 `scopes_json` 解码后的**组合**分组（`["project","global"]` 是一组）；NULL/非法 JSON/非 `project|global` 归 `scopes: null`。排序：count 降序 → JSON 升序 → NULL 最后。 |
| `feedback.count` / `negative` / `withQuery` | 窗口内反馈条数 / `negative=1` 条数 / `query_id IS NOT NULL` 条数（能关联检索日志的反馈）。 |

要点：`retrievalStats` 的 4 类 SELECT 与 `feedbackCounts` 各自包在只读事务里（同一 WAL 快照，数字互不撕裂）；不写库、无 schema 变更；无索引或旧 `HttpIndex` 未实现统计方法时返回稳定零值（**200**，不 503）。`retrieval_log`/`feedback` 无 `created_at` 索引：`?since`/分位数在大日志上是全表扫描（本地单用户工具，暂不新增索引）。

### 14.2 结构化访问日志

每次**成功**的 `/api/search`、`/api/answer` 向 stderr 输出一条单行 JSON（`console.error(JSON.stringify(entry))`）；不写 stdout、不改响应体、错误路径不输出；`emitHttpLog` 捕获异常，日志失败不影响请求。`createHttpServer({ log: null })` 关闭，`log` 可注入自定义通道（测试用）。

| `event: "search"` 字段 | 含义 |
| :--- | :--- |
| `query` / `queryChars` | 截断 ≤120 字符的 query / 原始字符数 |
| `project` / `scopes` | 请求 context 快照；未提供为 `null` |
| `degraded` / `partial` | 网关响应三态标志 |
| `latencyMs` | 网关响应 `latencyMs`（非 HTTP 墙钟） |
| `resultCount` / `toolRefs` | 结果条数 / 联邦 `toolRefs` 条数（关闭态 0，字段恒定存在） |

`event: "answer"` 行：`event / query / queryChars / project / scopes / mode`（`fast|deep|auto|null`）`/ degraded / latencyMs / resultCount / answerChars`（答案 digest 字符数）`/ citations`（citations 条数）`/ abstain`（弃权原因，无则 `null`）。安全口径：不打印请求头/密钥；query 截断按 UTF-16 code unit（emoji 可能被切半，仅影响日志可读性）。只覆盖 HTTP 入口，CLI `search`/`answer` 仍直接输出 JSON 到 stdout。

### 14.3 索引迁移前自动备份

实现：`src/index/store.ts:213-243`（`needsMigrationBackup` / `backupBeforeMigration`）、`:29-48`（`backupDatabaseFile`）、`:9-14`（`formatBackupTimestamp`）；测试 `tests/index-backup.test.ts` 7 例；`.gitignore` 忽略 `*.db.bak-*`。

* **时机**：`IndexStore` 构造顺序为 open → `busy_timeout` → **判断是否需要备份 → 备份** → `journal_mode=WAL` → `CREATE IF NOT EXISTS` → `migrate()`。备份发生在任何建表/ALTER/迁移写入之前，只读过 PRAGMA 与 WAL checkpoint，因此备份是**旧库迁移前状态**（测试断言与打开前 db 文件逐字节一致）。
* **是否备份**：`user_version < 2` **且** 已有用户表（排除 `sqlite_%` 内部表）。已 v2 的库不备份；全新空库（打开时无表）不备份。
* **命名**：同目录 `<db>.bak-<UTC yyyyMMddHHmmss>`（如 `index.db.bak-20261207112359`；UTC，定宽，字典序=时间序）；同秒冲突用 `COPYFILE_EXCL` 触发 EEXIST 后追加 `-2`、`-3`…（上限 100，绝不覆盖既有备份）。
* **WAL 处理**：WAL 库先 `PRAGMA wal_checkpoint(TRUNCATE)` 把已提交页写回主文件并清空 WAL，再只复制主文件 → 备份是自洽单文件（不复制易失的 `-wal`/`-shm`）。checkpoint `busy != 0` 时**不复制、直接抛错**（宁可不启动也不产出缺数据备份）。
* **失败策略**：备份失败（复制异常 / 命名 100 次冲突 / checkpoint busy）→ 构造抛错，不执行任何迁移写入；迁移事务失败 → 关句柄、**保留备份**，错误消息追加“（迁移前备份保留在 <path>）”。
* **回滚**：人工步骤（README「回滚」）：停服务 → 把备份复制回 `index.db` → 删除 `index.db-wal`/`-shm` → `synaptex check`/检索验证。不做自动回滚代码；迁移反复失败会每次生成新备份（不覆盖），需人工清理。

### 14.4 发布检查 / CI / 升级门禁脚本职责

| 脚本 | 职责 | 边界 |
| :--- | :--- | :--- |
| `scripts/release.mjs`（`npm run release:check` / `prepublishOnly`） | 发布前 12 项检查：package.json 合法 JSON、version semver、`private !== true`、`license` 字段、`files` 白名单 7 项、`LICENSE`/`NOTICE` 存在、CHANGELOG 可发布性（规则 A 已发版段 / B Unreleased 有变更；语义需人工确认）、`npm pack --dry-run --json` 清单（必需项 + 禁止 `src/tests/eval/.tmp/.teamagents/node_modules/dist/tests`）、git 状态（dirty WARN，`--strict` FAIL）、build（`--skip-build` 跳过）。`--dry-run` 只打印发布步骤。exit 0 全 PASS / 1 FAIL / 2 参数错误 | **不执行 publish**、不联网（npm 子进程 cache 固定 `<repo>/.tmp/npm-cache`）、递归防护 `SYNAPTEX_RELEASE_ACTIVE`。spawn 的 npm 子进程带该变量；嵌套调用跳过 build/pack |
| `.github/workflows/ci.yml` | Node 24.x：`npm ci` → `npm run build` → `npm test` → `node scripts/cli-probe.mjs --self-test` → `npm pack --dry-run` → `$RUNNER_TEMP` 干净目录 `npm install <tgz>` 安装冒烟（断言 `dist/src/cli.js`、`node_modules/.bin/synaptex`、`--help` 用法输出且 exit ∈{0,2}、`init` exit 0） | 不引用 secrets、不 publish、不写用户目录（写路径仅 `$RUNNER_TEMP` 与 `SYNAPTEX_HOME=$RUNNER_TEMP/...`）；**不跑 live `synaptex check`**（需 OpenViking/KB，走发布前人工门禁） |
| `eval/kb-qa/gate.mjs` | 升级门禁：读 `--report`（`score.mjs` JSON）或 `--run`（内部 spawn `score.mjs` 现算）复算 4 项检索门槛（k=5）：docRecall@5 ≥ max(0.79, baseline−0.02)、sectionRecall@5 ≥0.60、p95 ≤1200ms、负样本 FPR ≤10%；degraded 只报告、指标缺失按 FAIL。`--baseline` 缺省取 `eval/kb-qa/reports/product-base-2026-12-04.json`；`--live-checklist` 打印 10 步人工回归清单（bump → build/test → dsh-check → 80 条检索 → 答案/citation 抽检 → 迁移前备份 → 迁移后核对 → 发布 dry-run → publish）；`--self-test` 28/28。exit 0 全 PASS / 1 FAIL/评分失败 / 2 参数或输入错误 | 不联网、不启动产品进程、不进 `npm test`/CI 必过集；只判检索门槛，答案质量/citation/迁移计数是人工项；`--run` 临时文件只落 `<repo>/.tmp/gate-*/` 并清理 |

环境要求：Node `>=24.9.0 <25`（发布目标）；开发机 Node 26 可构建/测试，但 npm 会输出 `EBADENGINE` warning。安装冒烟依赖公共 registry（`@deepseek-ai/dsh-* 0.2.2-rc.5` rc 依赖），隔离环境需镜像/内网 registry。
