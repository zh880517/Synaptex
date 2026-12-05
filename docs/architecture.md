# Synaptex 架构说明

> 状态：M0 已完成（2026-12-05）
> 对应代码：`src/`、`profiles/synaptex/`、`web/index.html`
> 后续计划：见 [development-plan.md](development-plan.md)

## 1. 定位与边界

Synaptex 是一个**本地知识检索网关**：把知识库（当前为 OpenViking resources）转成**章节级指针**，并按需用内嵌 DSH Agent 生成 **1~5 条最小关键点 + citations**，让 Agent 拿到“最少但够用”的内容，而不是整篇长文。

边界：

* **只读 KB**：不写 KB、不改 KB 内容、不做 KB 质量评估。
* **不分析会话历史**：会话归档由外部工具沉淀成 KB，本工具只检索。
* **检索确定性优先**：候选召回与章节重排是本地算法；DSH 只用于 `/api/answer` 的答案合成与深查。
* **默认单 KB、单项目、loopback**：多 KB、项目/global 范围、记忆工具联邦不在 M0。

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
| `synaptex search <query>` | 检索并输出 section 指针 JSON |
| `synaptex answer <query>` | 生成最小答案；`--mode fast\|deep\|auto`、`--top-k N` |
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
├─ units.db         # 实验：units + unit_edges
└─ dsh-home/        # 内嵌 DSH 的隔离 HOME
```

关键默认值：

| 配置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `openviking.kbUri` | `viking://resources/mlbb/battle` | 当前 KB |
| `gateway.topK` | 5 | 返回 section 数 |
| `gateway.candidateLimit` | 20 | OpenViking 候选文档数 |
| `gateway.maxPerDoc` | 2 | 每篇文档最多 section 数 |
| `gateway.unitWeight` / `graphWeight` | 0 / 0 | 实验信号，默认关闭 |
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

## 4. 数据模型

### 4.1 `index.db`

| 表 | 内容 |
| :--- | :--- |
| `documents` | `uri`、`content_hash`、`mod_time`、`size`、正文、抓取时间 |
| `sections` | `uri`、`ord`、`heading`、`level`、正文；主键 `(uri, ord)` |
| `retrieval_log` | 查询、结果 JSON、延迟、`degraded`、时间 |
| `feedback` | `query_id`、被使用的 id、负反馈、时间 |

索引只存**派生数据**：KB 是唯一事实源，`index.db` 可随时重建。写入按文档单事务；读路径只按 `uri` 取 sections。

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
| `GET /api/config` | — | 非敏感配置 |
| `GET /api/index/status` | — | `built / documents / sections` |
| `POST /api/search` | `{ query, topK? }` | section 指针 + `queryId` + 抽取式 `answer` |
| `GET /api/section` | `?uri=&heading=` | 单个 section 正文 |
| `POST /api/answer` | `{ query, topK?, mode? }` | `answer.points` + citations + `mode/degraded`；弃权时 `abstain` + 空 points |
| `POST /api/feedback` | `{ queryId?, usedIds?, negative? }` | `{ ok: true }` |
| `GET /` | — | 本地检索页 |

### 7.2 MCP（stdio）

| 工具 | 输入 | 输出 |
| :--- | :--- | :--- |
| `synaptex_search` | `query`、`topK?` | 最相关 section 指针 + snippet |
| `synaptex_answer` | `query`、`topK?`、`mode?` | 1~5 条关键点 + citations |
| `synaptex_expand` | `uri`、`heading` | 该 section 全文（≤6000 字） |

所有工具只读；stdout 只承载 MCP JSON-RPC，日志走 stderr。

## 8. 模块地图

```text
src/
├─ cli.ts                 # 命令入口与对象组装
├─ config.ts              # 数据目录、默认配置、读写
├─ types.ts               # 对外类型与接口
├─ gateway.ts             # 候选召回 → rankSections → 指针
├─ http.ts                # HTTP 路由、检索日志/反馈、本地页
├─ mcp.ts                 # MCP stdio 三个工具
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

## 10. 约束与已知限制

* **运行环境**：Node `>=24.9.0 <25`；开发机 Node 26 可构建/测试，但 `/api/answer` 建议 Node 24。
* **DSH 固定版本**：`0.2.2-rc.5` 最小核心；依赖安装约 237MB / 2.5 万文件。
* **单 KB 单项目**：`config` 只有一个 `kbUri`；无项目注册表、无 global 库。
* **无记忆工具联邦**：未接 OpenViking 记忆、DSH 记忆或其它 MCP 记忆工具。
* **通用拒答为启发式**：answerability 只按 top1 lexical/score 判断；20 条新负样本 FP 10%，不是模型级“无答案”检测。
* **citation 支持率**：默认 heuristic 约 82.8%（74 点回放）/ 84.6%（M1 30 条，修复后；修复前 88.9% 含 1 条 missing）；strict 实测 93.9%、missing 0，可回答题平均延迟约 4.6s。
* **多跳答案质量仍不足**：M1.1b 后 10 条多跳 judge 覆盖 mean 0.57（目标 0.60），旧 80 judge 0.610→0.582；M1.1c 可选，不阻塞 M1.2。
* **图/units 默认关闭**：没有足够证据证明增益；实验代码保留。
* **本地服务无鉴权**：只监听 loopback，不要暴露公网。

## 11. 打包与安装

* 包内只发布 `dist / profiles / web / README / CHANGELOG`；`npm pack` 约 92KB（未压缩）。
* 干净目录 `npm install <tgz>` 后可用 Node 24 跑 `init / check`；`profiles/synaptex` 随包发布。
* 当前 `package.json` 仍是 `private: true`，尚未发布到 registry；发布流程见开发计划 M1.4。
