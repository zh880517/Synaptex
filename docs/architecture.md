# Synaptex 架构说明

> 2026-12-22 已完成 F1–F5 和 O1–O6。[§25](#optimization-architecture) 记录当前模块、预算、评测和实验边界，覆盖下文历史章节中的旧文件位置、存储限制及评测状态。MCP 契约见 §24。本轮未发布 npm 包。
> 对应代码：`src/`、`profiles/synaptex/`、`web/index.html`
> 后续计划：见 [development-plan.md](development-plan.md)
> 目标产品形态（M2，设计定稿）：常驻托盘服务 + Web 控制台 + HTTP MCP，无用户 CLI；见 [web-console-design.md](web-console-design.md)，开发任务见 [m2-implementation-plan.md](m2-implementation-plan.md)。**现状（T1–T8 已交付，T9 收口中）**：产品入口只有托盘 / Web 控制台 / `POST /mcp`；包内无 `bin`，`node dist/src/cli.js` 仅内部维护命令（§3.1/§19）。

## 1. 定位与边界

Synaptex 是一个**本地知识检索网关**：把知识库（当前为 OpenViking resources）转成**章节级指针**，并按需用内嵌 DSH Agent 生成 **1~5 条最小关键点 + citations**，让 Agent 拿到“最少但够用”的内容，而不是整篇长文。

边界：

* **只读 KB**：不写 KB、不改 KB 内容、不做 KB 质量评估。
* **不分析会话历史**：会话归档由外部工具沉淀成 KB，本工具只检索。
* **检索确定性优先**：候选召回与章节重排是本地算法；DSH 只用于 `/api/answer` 的答案合成与深查。
* **默认单 KB、单项目、loopback**：多 KB、项目/global 范围、记忆工具联邦不在 M0；多 KB 在 M1.2 实现（§10），记忆工具联邦在 M1.3 实现且默认关闭（§11）。

M0 已实现：章节索引、章节重排、存在性验证、最小答案（fast/deep/auto）、HTTP/MCP/CLI、内嵌 DSH、打包安装。strict citation verifier 已实现但默认关闭。

## 2. 系统总览

```mermaid
flowchart LR
    subgraph Clients["调用方"]
        Agent["Agent / MCP Client"]
        Web["本地检索页 / curl"]
        Cli["CLI"]
    end

    subgraph Surfaces["接入层"]
        Mcp["MCP（stdio / POST /mcp）<br/>synaptex_answer（可选 workspace）"]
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
| 接入 | `src/cli.ts`（内部维护命令）、`src/server/`（HTTP）、`src/mcp.ts`（MCP 工具与 stdio） | 命令、HTTP、MCP stdio；组装核心对象 |
| 检索 | `src/gateway.ts`、`src/kb/section.ts` | OpenViking 候选 → section 重排 → 指针 |
| 索引 | `src/index/build.ts`、`src/index/store.ts` | KB 增量同步、章节索引、检索日志、反馈 |
| 来源 | `src/kb/openviking.ts` | `find` / `fs/ls` / `content/read` |
| 答案 | `src/answer/` | fast/deep/auto、citation 校验、预算与降级 |
| 内嵌 DSH | `src/dsh/boot.ts`、`src/answer/dsh-answerer.ts` | 最小核心 boot、Agent 创建、KB 工具注册 |
| 工作区 | `src/workspace/*`、`src/answer/workspace.ts` | 工作区→组映射、CodeGraph 检测/缓存/代码工具、DSH workspace 流程（2026-12-16，§24） |

## 3. 运行形态

> 目标形态（M2）：Windows 常驻托盘服务 + Web 控制台（管理页 / 检索页 / 会话页）+ HTTP `/mcp`，**不提供面向用户的 CLI**；详见 [web-console-design.md](web-console-design.md)。现状：**T1–T8 已交付**——T5 Web 控制台与 HTTP API、T6 `/mcp`、T7 用户面退出（包内无 `bin`、无用户 CLI）、T8 Windows 原生托盘宿主（§20）；T9 收口进行中，**Phase 1 验收记录见 [m2-phase1-acceptance.md](m2-phase1-acceptance.md)**（六行矩阵证据 + M1–M14 手工项 + 残余风险清单）；§3.1 为当前用户面/内部面清单。
> 进程模型：HTTP/MCP/控制台与内嵌 DSH 在**同一 Node 进程**内；DSH 由 `src/dsh/boot.ts` 进程内 boot，检索/答案通过 `AnswerService`/`DshAnswerer` 接口调用，**不 spawn 独立 DSH 进程**；M2 托盘宿主只启动/守护这一个服务进程。
> 实现原则：M2 允许重构现有 CLI-first 实现，**禁止最小改动打补丁**（详见 [web-console-design.md](web-console-design.md) §10）；行为兼容通过 API/MCP/配置/索引契约测试锁定。

### 3.1 用户面与内部面（M2 T7，2026-12-08）

**用户面**（面向使用者；不得在任何用户文档里写成裸命令）：

| 入口 | 形态 / 落点 |
| :--- | :--- |
| 托盘宿主 | **已交付（T8，2026-12-08，§20）**：双击 `tray-host/synaptex-tray.vbs` 即启（无控制台、无需终端）；启动/守护一个服务进程、五项菜单、退出先优雅停 |
| Web 控制台 | `GET /`（检索页）、`GET /settings`（服务台：概览 / 检索 / 会话 + 状态与设置弹框，弹框内含 MCP 接入）、`GET /sessions`（旧入口 → 302 `/settings#sessions`） |
| MCP | `POST /mcp`（Streamable HTTP，无状态 + JSON 响应，§18） |
| 健康检查 | `GET /health` |

**内部维护面**（开发者 / 维护者；非用户入口）：

| 入口 | 形态 |
| :--- | :--- |
| 服务入口（**唯一**） | `src/server/main.ts` → `node dist/src/server/main.js`（`npm run serve`）。T7 已删除 CLI `start`，不存在第二个启动入口 |
| 内部命令 | `node dist/src/cli.js {index,search,answer,mcp,dsh-check}`；`package.json` 无 `bin`，`dist/src/cli.js` 仅为内部产物（`scripts/release.mjs` 的打包断言仍要求它存在） |
| 门禁 / 发布脚本 | `scripts/release.mjs`（`npm run release:check`）、`scripts/cli-probe.mjs`（`npm run probe:cli`）、`npm run build/test/serve` |

**命令迁移表（8 → 5）**：

| 旧命令 | 处置 | 替代 |
| :--- | :--- | :--- |
| `synaptex init` | **删除** | 首次运行/缺 `config.json` 时用内置默认配置；管理页保存写回 |
| `synaptex index` | 降为内部 | 页面「重建索引」（`POST /api/index/rebuild`）；内部 `node dist/src/cli.js index` |
| `synaptex start` | **删除** | `npm run serve`（`node dist/src/server/main.js`）；T8 起由托盘宿主启动（已交付，§20） |
| `synaptex search` | 降为内部 | `POST /api/search` / `GET /` 检索页；内部命令保留 |
| `synaptex answer` | 降为内部 | `POST /api/answer`；内部命令保留（需 LLM key） |
| `synaptex mcp` | 降为内部 | `POST /mcp`（Streamable HTTP，§18）；stdio 仅内部兼容 |
| `synaptex check` | **删除** | `/settings` 概览 + `POST /api/settings/sources/test` + `POST /api/search` 抽检 |
| `synaptex dsh-check` | 降为内部 | 内部命令保留（DSH 自检） |

详见 §19。

### 3.2 服务启动与关闭

> 目标形态由托盘宿主启动/守护本服务（单实例、自启、退出、崩溃重启），见设计 §2.2；**T8 已交付**（`tray-host/`，§20）：双击 VBS 即启、无终端；开发/排障用 `npm run serve`（`node dist/src/server/main.js`）手动启动，托盘会以 attach 只读模式托管。

```mermaid
flowchart LR
    S["node dist/src/server/main.js<br/>(npm run serve)"] --> C["loadConfig()"]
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

#### 3.2.1 M2 T1 装配结构（唯一装配路径）

**服务入口唯一**：`node dist/src/server/main.js`（`npm run serve`）调用 `startService`；T7 已删除 CLI `start`，不存在第二个启动入口，也不存在「两个入口共用装配」的命题。

* `src/service/`：`startService(options)` 依次装配 config → 单实例锁 → 运行时 DSH profile → 密钥注入（M2 T3）→ IndexStore → Gateway（含单层联邦）→ AnswerService（内嵌 DSH 懒启动，启动阶段不 boot）→ Settings 服务（热应用）→ HTTP server → listen，返回 `{ url, host, port, dataDir, server, settings, llm, close() }`。
* 启动与热应用共用 `assembleComponents()`（`src/service/assemble.ts`）这一条构造路径：不存在「启动一套、热应用另一套」。
* `close()` 幂等且不抛：按 HTTP（停止接收 + 等在途请求）→ settings（置关闭标记 + 等在途事务结束）→ AnswerService/DSH → IndexStore → memoryTools → 锁 → 撤销 env 密钥注入 的顺序释放；端口随之释放。
* `src/server/`：`createHttpServer` 与路由、静态页、请求校验、访问日志、错误响应；联邦 wrapper 只在 `createHttpServer` 内安装一次（装配层只传裸 gateway + memoryTools）。
* `src/server/main.ts`：进程入口，只解析 `SYNAPTEX_HOME`/`SYNAPTEX_PORT`、等 SIGINT/SIGTERM、给出退出码（0 优雅退出 / 1 启动失败 / 2 env 非法）；import 无副作用。
* 单实例：`<dataDir>/synaptex.lock` 独占创建 + pid 存活判定 + 陈旧锁回收；第二个实例在 listen 前抛 `ServiceAlreadyRunningError`（含 pid/地址/锁文件），**不换端口**、不影响已运行实例。
* 只 bind 回环地址（127.0.0.1 / ::1 / localhost）：非回环 `server.host` 直接报可见错误（安全边界 S1）。

### 3.3 数据目录与配置

数据目录优先级：`$SYNAPTEX_HOME` > `%APPDATA%\Synaptex` > `~/.synaptex`。

```text
<dataDir>/
├─ config.json      # 配置（永不出现 LLM key 明文）
├─ index.db         # 章节索引 + 检索日志 + 反馈（派生数据，可重建）
├─ index.db.bak-*   # 旧库首次被新版本打开时、迁移写入前的自动备份（见 §14.3）
├─ workspaces.json  # 工作区 → 知识库组映射（2026-12-16 独立文件；不进 config.json，不参与导出/备份）
├─ dsh-profile/     # 运行时 DSH profile（M2 T3 生成：package.json / cordis.yml / cordis.patch.yml）
├─ secrets/llm.bin  # DPAPI 加密的 LLM key（单行 base64，仅当前 Windows 用户可解，M2 T3）
└─ dsh-home/        # 内嵌 DSH 的隔离 HOME
```

`workspaces.json`（2026-12-16，§24.2）结构 `{version:1, workspaces:[{path,group}]}`，由设置页「工作区」分区维护（`GET/HEAD/PUT /api/settings/workspaces`，§24.3）；**不写入 `config.json`，不参与配置导出与备份**（`/api/settings/export` 与 `config.json.bak-*` 列表均不含它）；读取失败（非 ENOENT）映射路由返回 503 `EUNAVAILABLE`。

迁移前备份：旧库（`user_version < 3` 且已有用户表）首次被当前版本打开时，会在迁移写入前生成同目录 `<db>.bak-<UTC yyyyMMddHHmmss>`；已 v3 的库与全新空库不备份。命名、失败策略与回滚步骤见 §14.3。

关键默认值：

| 配置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `openviking.kbUri` | `viking://resources/mlbb/battle` | 当前 KB |
| `gateway.topK` | 5 | 返回 section 数 |
| `gateway.candidateLimit` | 20 | OpenViking 候选文档数 |
| `gateway.maxPerDoc` | 2 | 每篇文档最多 section 数 |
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
| `llm.reasoningEffort` | `auto` | 默认思考强度（`auto/off/low/medium/high`，M2 T2；未知值加载/保存都拒绝） |

#### 3.3.1 配置读写（M2 T2 Settings 服务）

`src/settings/**` 是配置的唯一写入口；`src/config.ts` 只保留类型/默认值/校验（`parseConfig`）与原子写委托，
不再存在第二条写路径（旧的 `writeFileSync` 已删除）。

* **单一校验入口**：`loadConfig` 与 settings 写路径都调用 `parseConfig(raw)`，因此「能存不能读 / 能读不能存」不可能出现；
  校验失败抛 `ConfigValidationError`（`message` 文本与历史一致，新增 `path` 字段给字段级错误）。
* **双视图**：`SettingsSnapshot.raw` 是磁盘 JSON 原样（未知顶层/嵌套键全部保留），`config` 是完整校验后的有效配置；
  写入 = `mergeDocument(raw, patch)`（对象递归合并、数组整体替换、`null` 删键）→ `parseConfig` → 原子写。
* **备份**：写前生成同目录 `config.json.bak-<UTC yyyyMMddHHmmss>`（同秒冲突追加 `-2`…`-100`，绝不覆盖；
  文件不存在时不造备份；不自动清理，`listBackups()` 只读暴露）。
* **原子写**：同目录临时文件（`.tmp-config-<pid>-<8hex>`，`wx` + 0o600）→ write → **fsync** → rename 覆盖；
  rename 对 `EPERM/EBUSY/EACCES` 重试 3 次（25/50/100ms）；失败只清理本次临时文件，目标文件与备份不变；
  Windows 不做目录 fsync（实测 `EPERM`），启动时清扫「本前缀 + 死 pid」的残留临时文件。
* **热应用事务**：`beforeBuild(可选，返回 undo) → build(新配置) → beforePersist(伴随写) → 备份 → 原子写 → 读回校验 → swap → dispose(旧组件)`；
  钩子是**每次 apply 专属**的（`apply(patch, { hooks })`），引擎不持有全局意图状态；
  失败：先执行 `beforeBuild` 的 undo，再 `afterRollback`（T3：恢复密钥/profile/env）；
  落盘前任一步失败：配置不变、旧组件保留；落盘后失败：用**内存快照字节**原子回滚（优先于备份）并标注 `rolledBack`；
  旧组件 dispose 失败/超时**不回滚**（新配置已生效），结果标注 `disposeTimedOut/disposeError`。
  进程内 FIFO 串行 + `expectedDigest` 乐观锁；写前复核发现外部修改返回 `ECONFLICT`。引擎与业务无关
  （`createHotApply<H>`），T3/T4 只提供句柄构造与释放。
* **可观测**：`ApplySettingsResult.diff` 字段级、脱敏（`apiKey/secret/token` 等键、`memoryTools[*].{headers,env}.*`、
  URL userinfo）、上限 50 条 + `truncated`；日志只打配置路径与已脱敏值。
* **兼容**：旧 `config.json`（无 `llm.reasoningEffort`）加载为 `auto`；`initConfig` 语义不变（已存在不改、新文件显式写
  `reasoningEffort: "auto"`）；`openviking/sources/defaultProject/gateway/answer/memoryTools/federation` 原样保留。
  `reasoningEffort` 只是配置字段与校验，映射到 DSH/密钥存储/模型目录校验属 T3。

## 4. 数据模型

### 4.1 `index.db`

| 表 | 内容 |
| :--- | :--- |
| `documents` | 主键 `(source_id, uri)`、来源指纹 `origin`、`content_hash`、`mod_time`、`size`、正文、抓取时间、`source_id`、`project` |
| `sections` | `uri`、`ord`、`heading`、`level`、正文；主键 `(source_id, uri, ord)` |
| `retrieval_log` | 查询、结果 JSON、延迟、`degraded`、`project`、`scopes_json`、时间 |
| `feedback` | `query_id`、被使用的 id、负反馈、时间 |

正文和章节可从 KB 重新获取。检索日志和反馈需随数据库备份保留。见 §10.2 和 §14.3。

## 5. 核心流程

### 5.1 索引构建

```mermaid
flowchart TD
    S["POST /api/index/rebuild<br/>(页面「重建索引」/ 内部 cli index)"] --> L["OpenViking fs/ls 递归列文件<br/>过滤目录、非 .md、.abstract/.overview"]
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
* 多 source 的**同一实现**同时服务 CLI `index` 与管理页「重建索引」：`rebuildIndexForSources()`
  （`src/index/build.ts:237-336`）逐 source 串行调 `buildIndex`、累加 totals、只有全成功才 prune
  （`deleteSourcesNotIn`）；CLI 只保留旧文案与退出码，见 §16.5。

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
    Tok --> Score["逐 section 打分<br/>docScore + 标题/正文覆盖"]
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
* profile 分两层：包内 `profiles/synaptex`（`dsh-base` + HMR 关闭）只作**复制种子**；实际启动用
  `<dataDir>/dsh-profile/`（M2 T3 生成，provider 配置由 settings 渲染，见 §15）。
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
3. **启发式层**（`citationCheck=heuristic`，默认）：token 覆盖率 + 文件/代码锚点 + 数字一致性；低于 `citationMinSupport` 的点丢弃。启发式过滤不承诺 90%（历史抽检数字已随阶段产物移除，结论见 git 历史）。
4. **可选语义层**（`citationCheck=strict`）：低分点直接丢、高分点（≥`citationKeepSupport`）直接留、中间区间交 LLM verifier；high 档抽检 93.8%。`verifyCitations=true` 是旧 strict 开关，兼容保留。

**MCP 输出层（2026-12-16，§24.8）**：`synaptex_answer` 正常成功只返回一个 text block 的最终答案正文（纯文本，可含 Markdown）：不传 `workspace` 时把 `answer.points[].text` 按顺序以 `\n` 连接（空 points/弃权/`degraded`/文本为空视为未产出答案）；带 `workspace` 时为内嵌 DSH 的最终正文（代码引用内联，如 `src/gateway.ts:60-80`）。仅内嵌 DSH 不可用/未产出答案时回退 KB 命中 JSON（沿用原 `synaptex_search` 结果形状，不含 DSH 提示/代码结果）。“正常答案契约”的 JSON 结构仍适用于内嵌 DSH 与 HTTP `/api/answer`；**HTTP `/api/answer` 的响应形状保持不变**（显式白名单序列化，新增的内部 `partial`/`sources` 元数据不外露，§24.8）。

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

`workspace` 分支不读 `answer.budget`，使用固定预算/超时（§24.7）：整体 **55s 单一 deadline** 从 workspace 请求入口起算（覆盖 KB 检索 + CodeGraph status/sync + DSH boot/create/followup/whenIdle）；单工具 8s；status 5s；sync 20s；总调用 12 次，`knowledge_search` 4、`knowledge_expand` 2、`codegraph_search` 4、`codegraph_read` 4、`code_grep` 3；最终正文按 `answer.maxAnswerChars`（默认 900）截断。

### 6.6 默认关闭的选项

| 模块 | 做法 | 实测结论 | 默认 |
| :--- | :--- | :--- | :--- |
| strict citation | 低分丢 / 高分留 / 中间 LLM verifier | high 档 15/16 = 93.8%；中间档 42 点交 verifier | `citationCheck=heuristic` |

## 7. 对外接口

### 7.1 HTTP

> T5 已实现 Web 控制台（`/`、`/settings`；`/sessions` 现为 302 兼容跳转）与设置/索引 API（详见 §17）；T6 已实现 MCP Streamable HTTP（`POST /mcp`，详见 §18）。下表 = **当前已实现**端点；除新增控制台路由、`/mcp` 与 2026-12-16 新增的 `/api/settings/workspaces`（§24.3）外，旧端点的响应形状逐字不变（现有测试锁定；`/api/answer` 以显式白名单序列化保持原形状，§24.8）。

| 方法 / 路径 | 请求 | 返回 |
| :--- | :--- | :--- |
| `GET /health` | — | `status / project / kbUri / serverTime` |
| `GET /api/config` | — | 非敏感配置；显式多 source 时附脱敏 `sources` |
| `GET /api/index/status` | — | `built / documents / sections`；实际多 source 时附 `sources` |
| `GET /api/stats` | `?since=`（Unix ms 或 ISO 8601，可选） | `{ since, retrieval: { count, degraded, p50, p95, byProject, byScopes }, feedback: { count, negative, withQuery } }`；只读，无索引返回稳定零值（M1.4，§14.1） |
| `POST /api/search` | `{ query, topK?, project?, scopes?, federation? }` | section 指针 + `queryId` + 抽取式 `answer`；多 source 时另含 `sources/partial` 与命中归属；联邦开启时另含 `toolRefs`（≥1 条）/`federation`（M1.3，§11.7） |
| `GET /api/section` | `?uri=&heading=&sectionId=` | 限当前项目和启用源，标题歧义 409，失效指针 404 |
| `POST /api/answer` | `{ query, topK?, mode?, project?, scopes? }` | `answer.points` + citations + `mode/degraded`；弃权时 `abstain` + 空 points；**不接联邦**（§11.1） |
| `POST /api/feedback` | `{ queryId?, usedIds?, negative? }` | `{ ok: true }` |
| `GET /` | — | 本地检索页（`web/index.html`） |
| `GET /settings` | — | 管理页（`web/settings.html`，CSP + nosniff） |
| `GET /sessions` | — | 旧入口兼容：302 → `/settings#sessions`（无独立旧页） |
| `GET /<asset>` | — | `web/` 静态资源（扩展名白名单 + 防穿越）；失败与 `/nope` 同形 404 |
| `GET /api/settings/overview` | `?probe=1`（可选） | 版本/端口/路径/LLM/OpenViking/索引/统计摘要（§17.2） |
| `GET/PUT /api/settings/llm` | 视图 / `LlmSettingsSaveInput` | LLM 设置视图 / 保存并热应用（写接口需 CSRF 三条件，§17.3） |
| `POST /api/settings/llm/test` | `{baseUrl?,model?,apiKeyEnv?,reasoningEffort?,apiKey?}` | `{ok,latencyMs,model,detail?}`；连接失败也是 200 |
| `GET/PUT /api/settings/sources` | 视图 / `SourcesSaveInput` | 源视图 / 保存并热应用（§16.5/§17.3） |
| `POST /api/settings/sources/test` | `{source}\|{sourceId}` | `{ok,latencyMs,baseUrl,kbUri,kbReachable,error?}`；连不上也是 200 |
| `GET/HEAD/PUT /api/settings/workspaces` | GET/HEAD 无 body；PUT `{workspaces:[{path,group}], expectedDigest}` | 200 `{version,workspaces,digest}` / 保存并原子写 `<dataDir>/workspaces.json`（同 GET 视图）；PUT 需 CSRF 三条件；400 `EINVALID`+fields / 409 `ECONFLICT` / 405（`allow: GET, PUT`）/ 503 `EUNAVAILABLE`（§24.3） |
| `POST /api/index/rebuild` | `{sourceId?}` | 重建结果（同步；409 `EBUSY` / 500 `EINDEX`） |
| `GET/HEAD /api/index/rebuild/status` | — | **P3**：重建进度快照 `RebuildStatusView`（纯内存；§22.4） |
| `GET/HEAD /api/index/rebuild/history` | `?limit=`（缺省 20，钳位 1..50） | **P3**：重建历史 `RebuildHistoryView`（只读文件；§22.3/§22.4） |
| `GET/HEAD /api/settings/openviking-memory` | — | **P2**：记忆查询开关视图（文件层解析值；§21.4） |
| `POST /api/settings/openviking-memory` | `{queryAccess:'on'\|'off', expectedDigest?}` | **P2**：写 `plugin.dsh` 四键（备份+原子写+回读校验） |
| `POST /api/settings/openviking-memory/restore` | `{name\|backup, expectedDigest?}` | **P2**：整文件回备份（采集守卫，§21.3） |
| `GET/HEAD /api/integration/agents` | — | MCP 接入检测：手动接入提示词 + DSH / Claude Code / Codex 目录检测与配置片段（只读，不写外部工具配置） |
| `GET /api/sessions` | — | `{supported:false, reason:'coming in Phase 3', items:[]}` |
| `POST /api/shutdown` | 空体 / `{}` | 202 `{ok:true, closing:true}`（先写响应，再在 flush 后优雅退出） |
| `POST /mcp` | JSON-RPC 2.0（`Content-Type: application/json`；`Accept` 需含 `application/json` + `text/event-stream`） | MCP Streamable HTTP：`200` + JSON-RPC result/error（无 `Mcp-Session-Id`）；非 POST → `405` + `allow: POST`；`/mcp/` → 404（§18） |

### 7.2 MCP 工具（stdio 与 `POST /mcp` 共用同一工厂）

> 工具定义的唯一来源是 `src/mcp.ts` 的 `createMcpServer()`：stdio（内部 `node dist/src/cli.js mcp`，非用户入口）与 HTTP `POST /mcp`（§18）共用，schema 与文案逐字一致；**当前（2026-12-16）两个入口共同的工具面只保留 `synaptex_answer`**（`synaptex_search`/`synaptex_expand` 已从 MCP 撤下；HTTP `/api/search`、`/api/section`、`/api/answer` 与内嵌 DSH 内部 KB 工具保留，§24.8）。下表 = 当前工具面。

| 工具 | 输入 | 输出 |
| :--- | :--- | :--- |
| `synaptex_answer` | `query`（必填）、`workspace?`（项目根绝对路径）、`topK?`、`mode?`、`project?`、`scopes?` | 正常：纯文本最终答案正文（单 text block；带 `workspace` 时可含正文内代码引用，如 `src/gateway.ts:60-80`）。回退（内嵌 DSH 不可用/未产出答案）：KB 命中 JSON `{query,degraded,results:[...], error?/partial?/sources?}`，不含 DSH 提示/代码结果/`toolRefs`/`federation`；带 `workspace` 未命中组映射 → `results: []`，非法 `workspace` → `isError`。**不接联邦** |

历史（M1.3 时点）：`synaptex_search` 接受 `query/topK?/project?/scopes?/federation?`，联邦开启时输出追加 `toolRefs`/`federation`；`synaptex_expand` 接受 `uri/heading` 返回 section 全文（≤6000 字）。二者自 2026-12-16 起不在 MCP 工具面，详见 §24.8。

所有工具只读。stdio 下 stdout 只承载 MCP JSON-RPC、日志走 stderr；HTTP 下响应体只承载 JSON-RPC（§18.2），日志同样走 stderr。

### 7.3 结构化访问日志（M1.4）

每次**成功**的 HTTP `/api/search`、`/api/answer` 各向 stderr 输出一条单行 JSON（`console.error`）：不写 stdout、不改响应体、错误路径不输出；日志通道异常被捕获、绝不影响响应。字段稳定且顺序固定（完整口径见 §14.2）：

* `search`：`event / query / queryChars / project / scopes / degraded / partial / latencyMs / resultCount / toolRefs`
* `answer`：`event / query / queryChars / project / scopes / mode / degraded / latencyMs / resultCount / answerChars / citations / abstain`

`query` 截断到 120 字符（`queryChars` 记原始长度），不打印请求头/密钥；`createHttpServer({ log: null })` 可关闭，`log` 可注入自定义通道。

## 8. 模块地图

```text
src/
├─ cli.ts                 # 内部维护命令入口（start 走 service.startService）
├─ config.ts              # 数据目录、默认配置、默认值/校验（parseConfig）、原子写委托
├─ settings/              # M2 T2：配置快照/校验/备份/原子写/热应用事务（唯一写入口）
│  ├─ types.ts            #   快照/patch/diff/FileOps/TimerApi/句柄槽类型
│  ├─ errors.ts           #   SettingsError（EINVALID/ECONFLICT/EBACKUP/EWRITE/EBUILD/EAPPLY/ERESTORE/EUNAVAILABLE）
│  ├─ config-store.ts     #   文档读取/备份/原子写/陈旧临时文件清扫/备份列表
│  ├─ validate.ts         #   mergeDocument/findSecretFields/validateDocument/readConfigSnapshot
│  ├─ diff.ts             #   字段级 diff + 脱敏 + 上限
│  ├─ drain.ts            #   带超时的等待/释放
│  ├─ hot-apply.ts        #   通用热应用事务引擎（build→beforeSwap→swap→dispose）
│  ├─ openviking-memory.ts #  P2：ovcli.conf 的 plugin.dsh 记忆查询开关（视图/写事务/恢复，§21）
│  ├─ rebuild-monitor.ts  #   P3：索引重建进度/历史（状态机 + index-history.json，§22）
│  ├─ service.ts          #   createSettingsService（唯一配置所有者；T3/T4 复用）
│  └─ index.ts            #   稳定导出面
├─ integration/           # MCP 接入检测（§17.2 R19）
│  └─ agents.ts           #   DSH / Claude Code / Codex 目录只读检测 + YAML/JSON/TOML 片段
├─ types.ts               # 对外类型与接口
├─ gateway.ts             # 候选召回 → rankSections → 指针
├─ federation.ts          # M1.3：Federation 合并 + FederatedGateway 外层 wrapper（默认关闭）
├─ server/                # HTTP：createHttpServer / 路由 / web 静态服务 / 请求校验 / 访问日志
│  ├─ index.ts            #   稳定导出面（createHttpServer + Http* / HttpConsoleDeps / SettingsOverview 类型）
│  ├─ main.ts             #   进程入口：env / 信号 / 退出码（import 无副作用）
│  ├─ http.ts             #   node:http server + 单层联邦包装 + memoryTools 关闭钩子
│  ├─ router.ts           #   路由表 + 兜底错误（末尾先走 /mcp，再挂 T5 控制台分发）
│  ├─ routes-settings.ts  #   T5：/api/settings/{llm,sources}* + /api/index/rebuild；P2：/api/settings/openviking-memory*；2026-12-16：/api/settings/workspaces
│  ├─ routes-console.ts   #   T5：overview / sessions / shutdown + 页面与静态分发
│  ├─ overview.ts         #   T5：SettingsOverview 装配 + 零值统计工厂 + packageVersion
│  ├─ csrf.ts             #   T5：写接口三条件（Content-Type / X-Synaptex-Request / Origin）
│  ├─ api-errors.ts       #   T5：{error:{code,message,fields?}} 的唯一映射与写出
│  ├─ console-types.ts    #   T5：HttpConsoleDeps（控制台依赖窄接口，纯类型）
│  ├─ request.ts          #   请求体读取与入参校验（含控制台 256KB 可选体）
│  ├─ respond.ts          #   JSON / 字节（静态资源）/ 405 响应原语
│  ├─ log.ts              #   结构化访问日志
│  ├─ static.ts           #   web/ 目录服务（页路由 / MIME 白名单 / 防穿越）
│  ├─ federated.ts        #   /api/search 的联邦接线（委托 service/federated）
│  ├─ errors.ts           #   HttpError
│  └─ types.ts            #   HttpServerOptions（含 console?）/ HttpIndex / 日志条目类型
├─ mcp-http/              #  M2 T6：/mcp Streamable HTTP（无状态 + JSON 响应，§18）
│  ├─ index.ts            #   稳定导出面（router 取 handleMcpRequest；测试取常量）
│  ├─ transport.ts        #   常量 + createStatelessTransport（唯一 SDK 传输耦合点）
│  └─ handler.ts          #   路径/方法门 + 每请求 server/transport + 幂等清理 + 500 兜底
├─ service/               # 单进程服务装配：startService / 单实例锁 / 关闭 / 信号 / 装配 helper
│  ├─ service.ts          #   startService + ServiceHandle + close 顺序
│  ├─ instance-lock.ts    #   <dataDir>/synaptex.lock 单实例
│  ├─ assemble.ts         #   Gateway scope / Gateway / AnswerService 装配（CLI 与 service 共用）
│  ├─ federated.ts        #   联邦 wrapper 的唯一实现
│  ├─ index-store.ts      #   index.db 路径与打开
│  ├─ signals.ts          #   SIGINT/SIGTERM 优雅退出 helper
│  ├─ endpoint.ts         #   回环判定与展示 URL
│  └─ errors.ts           #   ServiceStartError / ServiceAlreadyRunningError
├─ mcp.ts                 # MCP 工具（2026-12-16 起仅 synaptex_answer；stdio/HTTP 共用）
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
│  ├─ workspace.ts        # 工作区分支编排（校验/映射/KB 种子/CodeGraph/DSH/回退，§24.7）
│  ├─ dsh-answerer.ts     # DSH agent、KB 工具、预算
│  ├─ llm-answerer.ts     # 直接 HTTP LLM 适配器
│  ├─ distill.ts          # 抽取式最小答案
│  ├─ parse.ts            # JSON / citation 解析
│  ├─ citation-verifier.ts# strict 模式
│  └─ tool-state.ts       # 预算 + section 缓存
├─ workspace/             # 2026-12-16 工作区→组映射、CodeGraph 与代码工具（§24）
│  ├─ index.ts            #   稳定导出面
│  ├─ runtime.ts          #   createWorkspaceRuntime（store + detector + codeGraph + grep；跨热应用复用）
│  ├─ store.ts            #   workspaces.json 读取/校验/规范化/最长前缀/原子写
│  ├─ settings.ts         #   设置门面（view/save；组存在性校验）
│  ├─ detect.ts           #   CLI 定位 / status / sync / 内存可用性缓存 / ensureFresh
│  ├─ codegraph.ts        #   codegraph query/node 后端（参数校验/映射/截断/错误归一）
│  ├─ grep.ts             #   grep 后端（rg → git grep → 内置扫描）
│  └─ tools.ts            #   registerCodeTools（codegraph_search/codegraph_read/code_grep）
└─ dsh/boot.ts            # DSH 最小核心 boot / dispose
```

仓库根（`src/` 之外）：

```text
tray-host/               # M2 T8：Windows 托盘宿主（用户入口，不进 npm 包）
├─ synaptex-tray.ps1     #   单实例/启动守护/五项菜单/1s 状态机/退出（PowerShell 5.1）
├─ synaptex-tray.vbs     #   wscript 隐藏启动（无控制台；纯 ASCII）
├─ install.ps1           #   当前用户启动文件夹自启（-Enable/-Disable/-Status；零注册表）
└─ README.md             #   使用/排障/安全边界/手工验收清单
web/                     # T5：控制台页面与静态资源（运行时由 src/server/static.ts 提供）
scripts/                 # 门禁/发布脚本（release.mjs、cli-probe.mjs）
```

代码导航已用 **CodeGraph 1.6.2** 建过索引（具体文件/节点数以 `codegraph status` 为准），`.codegraph/` 已加入 `.gitignore`。常用：

```powershell
codegraph init .                          # 首次建索引
codegraph status                          # 索引状态
codegraph context "search ranking answer" # 任务相关符号
codegraph node Gateway.search             # 单符号源码 + 调用链
codegraph callers rankSections            # 谁调用
codegraph explore "answer service fallback"
```

## 9. 评测

评测目录 `eval/`（数据集、评分/judge/gate 脚本、历史报告）与工作区评测产物已移除；这些是评测阶段产物，不参与运行时与正常开发门禁，历史结论仅保留在 git 历史。

## 10. M1.2 多 KB 与项目/global 范围（2026-12-05）

> 状态：代码与单测/集成测试已完成（`npm test` **214/214**，22 个测试文件）；真实旧库迁移 + 单 source 检索回归已跑通（2026-12-06），真实第二 KB 仍 blocked，见 §10.6。
> 方案：仍用单个 `index.db`，在文档上增加 `source_id/project`；不按项目拆库、不新增依赖。
> 历史口径：本节为 M1.2 时点契约；当时 MCP 工具为 `synaptex_search` / `synaptex_answer` / `synaptex_expand`，2026-12-16 起 MCP 只保留 `synaptex_answer`（`synaptex_search`/`synaptex_expand` 仅保留 HTTP 与内嵌 DSH 内部能力，§24.8）。

### 10.1 配置模型

`config.json` 新增两个可选字段：

* `sources[]`：`{ id, baseUrl, kbUri, project, scope: 'project'|'global', enabled }`（`src/types.ts:17-25`）。`scope=project` 的 source 只对同 `project` 的查询可见；`scope=global` 跨项目可见。
* `defaultProject`：请求未给 `project` 时使用（`src/types.ts:203-206`）。

派生与校验：

* `resolveSources(config)`：`sources` 非空 → 校验后使用；未提供/`[]` → 由 `openviking` 派生单 `default` source（`scope:'project'`、`enabled:true`），旧配置行为不变（`src/config.ts:132-150`）。
* `validateSources`：id 唯一；`(baseUrl,kbUri)` 唯一（baseUrl 去尾斜杠后比较）；id/baseUrl/kbUri/project 非空；scope 枚举；`enabled` 缺省 `true`、非布尔抛错；**baseUrl 禁止 userinfo 凭据**（T4 闭合 F-6，见 §16.2）（`src/config.ts:153-183`）。
* `resolveDefaultProject`：显式 `defaultProject` → 旧 `openviking.project`（仅当匹配 enabled project source）→ 首个 enabled project source；显式值不匹配任何 enabled project source 抛错；只有 global source 时返回 `undefined` + warning（`src/config.ts:366-395`）。`loadConfig` 在加载期执行它做 fail fast（`src/config.ts:790-794`）。
* 非法 shape（`sources` 非数组、`defaultProject` 非字符串）在 merge 前抛错（`src/config.ts:771-777`）；`enabled:null` 等元素级非法值由 `validateSources` 抛错（`src/config.ts:167-169`）。
* 默认配置（首次运行、无 `config.json` 时使用）仍只写 `openviking`（`src/config.ts:817-827`）；用户添加 `sources` 后旧字段作为兼容/缺省。

Gateway 构造时 `client` 与 `sources` 严格二选一：都给、都不给、`sources: []` 均抛错（`src/gateway.ts:70-88`）；运行期 `KbSource` 结构见 `src/types.ts:28-34`。

### 10.2 索引（index.db v3）

* `src/index/store.ts` 在 WAL checkpoint 和独占备份后，用事务重建文档及章节表，保留日志和反馈。旧行的 `origin` 为 NULL，只供迁移核对。重建前不允许用它们展开或回答。回退见 README。
* `src/index/build.ts` 按来源和 URI 写入。只有来源地址、根 URI、解析版本均一致，且时间和大小有效并相符时才直接跳过。重建按完整清单执行缺失删除。多源全量重建中任一失败都会跳过缺失清理和来源清理。
* `src/kb/section.ts` 将首个章节前的有效正文作为单独章节，忽略反引号或波浪线围栏内的标题。文档版本包含解析版本。章节标识包含来源、地址指纹、文档版本和序号。
* `src/kb/pointer.ts` 按当前项目和范围或工作区组筛选启用源。DSH 工具应原样复制带指针的标题。在线回填内容只在请求内复用，不写入索引。`indexed:false` 表示在线指针，Web 不展示持久化展开链接。旧标题有歧义时拒绝解析。

### 10.3 Gateway：多 source 扇出

`Gateway.search(query, topK?, context?)`（`src/gateway.ts:90-212`）：

1. 解析 `project = context.project ?? defaultProject`、`scopes = context.scopes ?? ['project','global']`（`src/gateway.ts:100-101`）。
2. 选 source：`enabled !== false` 且 `scope ∈ scopes` 且（global 或 `source.project === project`）；旧 `client` 构造不参与过滤（`src/gateway.ts:215-222`）。过滤后为空 → 空结果 + `error='no source for project/scopes: ...'`、`degraded=false`，不发起 find（`:102-112`）。
3. 并行 `find`，单 source `withTimeout(sourceTimeoutMs)`（`:118-133, 347-355`）；超时只算该 source 失败。
4. 三态：全部失败 → `degraded=true`；部分失败但有成功 source → `degraded=false + partial=true + error`；单 source 失败沿用旧 `degraded=true`（`:137-147, 192-201`）。
5. 按来源和 URI 去重。缺正文时最多 4 个并发读取共享一次 `sourceTimeoutMs` 预算，失败标记 partial，全部失败标记 degraded。网络计时覆盖响应体，严格引用验证在同一时限内分批检查每条结论的全部引用。
6. 多 source 先 over-fetch `min(50, topK*3)` 再重排（`:164-166`）；`sourceWeight` 在 `rankSections` 计分后乘最终 score 并参与排序（`src/kb/section.ts:226-233`）；按 `globalQuota` 限额、取 topK 并重排 rank（`src/gateway.ts:180-186, 327-344`）。`globalQuota` 仅在“本次有成功返回的 project source”时施加；只有 global 或 project 全失败时不限额。
7. 单源保留基础字段，可增加 sectionId。多源同时带 source/project/scope 和本次尝试的来源列表。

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
* 真实旧库迁移（2026-12-06 已做）：真实 `user_version=0` 旧库（197 docs / 2252 sections、无 `source_id` 列）在服务启动（当时为 `synaptex start`，T7 后为 `npm run serve`）时自动迁移到 `user_version=2`；迁移后 197/2252 计数不变、197 篇全部 `source_id='default'`/`project=''`，`retrieval_log` 新增请求行，未手工重建索引（取证细节与数字随历史产物移除，结论保留在 git 历史）。
* 首次升级后重建索引（页面「重建索引」或内部 `node dist/src/cli.js index`）可能打印 `清理未配置 source: 删除 N 文档`（旧库中已不在配置里的 source 文档被 prune，属数据迁移事件）。
* 单 source 逐字不变只对旧 project source 成立：单显式 global source 会乘 `globalWeight`（见 §10.6）。
* 默认配置不写 `sources`/`defaultProject`。

### 10.6 已知限制与待办

| 项 | 状态 / 说明 |
| :--- | :--- |
| 第二真实 KB | **未验证（blocked）**：本机只有 `mlbb/battle`（2026-12-06 复核 `viking://resources` 下仍只有 `mlbb`）；双 source 逻辑用 fake clients 覆盖（`tests/gateway-sources.test.ts`），不冒充真实多 KB（M1.2 设计稿 §8 明确 blocked/partial） |
| live 检索回归 | **已做（2026-12-06）**：真实旧库迁移 + 真实 OpenViking 单 source 检索回归 PASS，未发现显著回退（数字与报告随历史产物移除，结论见 git 历史）；live project/scopes 行为符合预期 |
| 跨项目 `must_not` 串味验证 | **未补**：未做多项目串味标注与回归；第二真实 KB 缺失期间无法做真实跨项目串味验证 |
| over-fetch / quota 边界 | `over-fetch=min(50, topK*3)`；topK=50 时不放大、global 候选密集时仍可能欠填；`globalQuota` 仅在本轮有成功返回的 project source 时施加（B 审查 I-1 已修），project 成功但 0 命中仍会限额 |
| 单 global source 权重 | 单显式 global source 也乘 `globalWeight=0.9`；因此“单 source 逐字不变”只对旧 project source 成立（B 报告 §3.5、B 审查 P7） |
| 配置兼容边缘 | 旧配置 `openviking.project=''` 现在会在派生/校验时报错（M1.1 不报；默认配置与仓库示例无此形态，A 审查 M5） |
| `AnswerResult` 字段 | 不携带 `partial` 标志（也不携带 `sources`）；但 `partial:true + error` 时透传 `error`——弃权、空结果、fast/deep 正常结果路径同样透传，`degraded`/`abstain` 语义不变（C 审查 SF-2 已修，task-9；`tests/answer.test.ts` 锁定） |
| 多 source 诊断面 | 服务启动横幅与 `/health` 仍只报旧 `openviking` 字段，`/api/config` 不含 `defaultProject`（C 审查 N-6，nit；单 source 旧 JSON 不变） |
| 超时 | 只 `Promise.race` 忽略结果，不 abort 底层 HTTP 请求（B 审查 M-2） |
| `sources` 语义 | partial/degraded 时 `sources` 含失败 source（“尝试过”而非“成功”） |
| disabled source | 索引保留 disabled source 的文档不 prune；`/api/index/status` 的 `sources` 计数含这些文档（A 审查 I2、C 报告 §3.1） |
| CLI 集成测试 | 多 source `index` 的 prune-on-success/no-prune-on-failure 仅仓库外冒烟脚本覆盖，未入库（A 审查 I3） |
| 不做 | 不拆多库、不做跨 KB 分数归一化、无项目注册表 UI（M1.2 设计稿 §10） |

测试：M1.2 新增 `tests/sources.test.ts`（22 例）、`index-sources.test.ts`（13 例）、`gateway-sources.test.ts`（21 例）、`mcp.test.ts`（6 例）、`cli.test.ts`（1 例，CLI 缺值 exit 2 真实进程用例），并扩展 `http`（+5）、`http-index`（+6）、`answer`（+7）；全量 `npm test` 214/214（22 个测试文件）。

## 11. M1.3 记忆工具联邦（2026-12-07）

> 状态：代码与单测/集成测试完成（`npm run build` exit 0、`npm test` **351/351**，27 个测试文件；独立整体审查 PASS_WITH_MINOR 的 3 条 should-fix 已处理：S-1 URL 凭据/错误脱敏、S-2 MCP 原型键防御、S-3 CLI 级联邦端到端测试）；真实 live 延迟只作手工观测、**不设自动门禁**。改动仍在工作区未提交，等待 Lead 收口。
> 默认关闭：`federation.enabled=false`；未配置 `memoryTools` 时 wrapper 不安装、零网络，输出与 M1.2 逐字一致。方案与裁决（Q1~Q13）见 git 历史。
> 历史口径：本节为 M1.3 时点契约；当时 MCP 工具为 `synaptex_search` / `synaptex_answer` / `synaptex_expand`，2026-12-16 起 MCP 只保留 `synaptex_answer`（MCP 回退 KB JSON 不启用记忆工具联邦，`toolRefs`/`federation` 不出现在回退结果；§24.8）。本节中的 MCP `synaptex_search` 参数/schema 指针仅作历史记录；HTTP `/api/search` 的 `federation?` 与联邦实现不变。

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

`config.json` 默认配置（无文件时使用内置默认值）与管理页保存都不写任何新字段；旧配置（无 `memoryTools/federation`）行为不变。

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

MCP 连接/子进程在服务入口（`npm run serve`）的 shutdown、stdio（内部 `node dist/src/cli.js mcp`）的 shutdown、内部 `search` 的 `finally` 中关闭；HTTP server `close` 事件也会触发关闭（幂等）。

### 11.7 接口接线（关闭态逐字兼容）

| 面 | 位置与行为 |
| :--- | :--- |
| HTTP | `src/http.ts:171-187` `parseFederation`（键缺省 → undefined；非布尔 → 400）；`src/http.ts:256-270` `buildSearchGateway`（无 `memoryTools` → 裸 gateway；有 → `FederatedGateway`）；`src/http.ts:459` 路由（`/api/search` 用 wrapper，`/api/answer` 仍用外部注入的裸 answer）；`src/http.ts:463-467` server `close` 关记忆工具 |
| MCP | `src/mcp.ts:12-24` `toSearchContext` 透传 `federation`；`src/mcp.ts:48-57` schema 与回调；`src/mcp.ts:80-81` 仅在有值时追加 `toolRefs`/`federation`；`synaptex_answer`/`synaptex_expand` 不变 |
| CLI | `src/cli.ts:500-517` `--federation`/`--no-federation` 解析（非法值 exit 2）；`src/cli.ts:165-195` wrapper 构造与启动横幅；`src/cli.ts:531-543` search 接线 + `finally` 关闭；`src/cli.ts:395-467` start 接线与 shutdown；`src/cli.ts:631-672` mcp 接线（answer 用裸 `bareGateway`） |
| 启动横幅 | 仅配置了 `memoryTools` 时打一行 `[federation] tools=<id:transport,...> enabled=<bool>`（start → stdout；mcp → stderr，避免污染 JSON-RPC） |

关闭态证据：HTTP/MCP 响应都有 `deepEqual` + 整段 JSON 字符串逐字断言（`tests/federation-wiring.test.ts`，24 例）；无 `memoryTools` 时不安装 wrapper、记忆源零调用。CLI 自建 wrapper 路径由 3 例 `spawn`（非 `spawnSync`）+ 进程内 mock OpenViking/记忆 HTTP server 的端到端测试覆盖（toolRefs/`federation.tried`、`--no-federation` 零请求且无两键、无 `memoryTools` 时零记忆请求且旧形状；S-3），并有一条端到端复现“URL 凭据不进入 `federation.errors`”的用例（S-1）。

### 11.8 离线验证（已移除）

离线延迟/超时脚本与历史报告已随评测阶段产物移除；真实延迟/超时只做发布前人工观测，不设自动门禁。

### 11.9 已知风险与限制

| 项 | 状态 / 说明 |
| :--- | :--- |
| 默认关闭 | 未证明质量收益前不默认开启；开启需配置或请求显式 `true`；“做了但没人用”的风险由 README 配置示例缓解（M1.4 再定是否默认开） |
| 真实延迟/冷启 | 真实记忆 find 438~528ms、冷启可 >800ms；默认 800ms 超时可能常触发 `federation.degraded`，`timeoutMs` 可调；live 只观测不设门禁 |
| 跨 peer 串味 | OpenViking 默认 peer scope=all；`scopeMap` 只收窄“目标根”，不做条目级 peer 过滤（M1.3 不实现） |
| MCP 文本格式漂移 | OpenViking 升级/代理差异可能导致解析失败 → 该源降级（不返回半成品）；HTTP 适配器为首选；发布前人工回归建议加“记忆搜索契约探针” |
| 跨工具分数不可比 | `score` 不做跨工具归一化；用 per-tool quota + 总上限 3 控制影响，`toolRefs` 只是补充候选、不作 citation |
| 答案路径不接联邦 | `/api/answer`、`synaptex_answer`、`synaptex_expand` 仍只看 KB（Q11），避免答案质量/延迟回归 |
| URL 凭据/敏感信息（S-1，已修） | **配置期**拒绝 `memoryTools[].url` 的 userinfo（`http://user:pass@host` 一律 fail fast，错误只给 `http://***@host/path`）；**运行期** HTTP/MCP 连接/HTTP 状态错误统一脱敏（userinfo→`***`、http(s) URL 收敛为 origin），不把完整 URL 写入 `federation.errors`；`apiKeyEnv` 密钥只进请求 header（不进 body/日志/错误）。测试覆盖：配置拒绝（http/mcp）、适配器脱敏、HTTP 端到端复现“errors 不含 secret” |
| 原型链键（S-2，已修） | MCP `scopeMap` 查找改为 `Object.hasOwn` + 仅接受非空字符串，与 HTTP 适配器一致；`project=__proto__/constructor/toString` 不命中（零请求/`[]`），不再可能把 `Object.prototype` 成员塞进 `target_uri` |
| CLI 端到端验证（S-3，已补） | `spawn`（非 `spawnSync`）`dist/src/cli.js search` + 进程内 mock OpenViking/记忆 HTTP server 覆盖 CLI 自建 wrapper 路径（toolRefs/`federation.tried`、请求级关闭零请求、无工具零记忆请求）；启动横幅仍不单测（长驻进程） |

## 12. 约束与已知限制

* **运行环境**：Node `>=24.9.0 <25`；开发机 Node 26 可构建/测试，但 `/api/answer` 建议 Node 24。
* **DSH 固定版本**：`0.2.2-rc.5` 最小核心；依赖安装约 237MB / 2.5 万文件。
* **多 KB 已支持、第二真实 KB 未验证**：M1.2 起 `sources[]` 支持多 KB / project / global；本机只有 `mlbb/battle` 一个真实 KB，第二真实 KB 未验证，跨项目 `must_not` 串味验证未补（见 §10.6）。单 source 检索回归已于 2026-12-06 跑通（定性结论见 git 历史）。默认配置形态仍是单 KB、单项目。
* **记忆工具联邦已支持、默认关闭**：M1.3 起可配置只读记忆工具（HTTP/MCP），检索时作为尾部 `toolRefs`（≤3 条）补充；默认 `federation.enabled=false`、未配置 `memoryTools` 时零网络零输出变化。真实 live 只做手工观测（不设自动门禁）；跨 peer 串味、MCP 文本漂移、真实延迟/冷启见 §11.9。
* **通用拒答为启发式**：answerability 只按 top1 lexical/score 判断，不是模型级“无答案”检测；阈值按当前 KB 口径校准，换 KB/领域需重标。
* **citation 支持率**：默认 heuristic 为启发式过滤，不承诺 90%；strict 三档分流支持率更高、延迟明显增加（可配置）。
* **多跳答案质量仍不足**：M1.1b 部分达成、judge 覆盖未达目标；M1.1c 可选（两遍生成/按子问题检索/更强模型），不阻塞 M1.2。
* **本地服务无鉴权**：只监听 loopback，不要暴露公网。

## 13. 打包与安装

* 发布面（**0.2.0 起**）：`package.json#files` 白名单 `dist` / `!dist/tests` / `profiles` / `web` / `tray-host` / `deploy` / `README.md` / `CHANGELOG.md` / `LICENSE` / `NOTICE`；`private: false`、`license: UNLICENSED`（内部专有，见 `LICENSE`），元数据含 `repository`/`homepage`/`bugs`。`profiles/synaptex`、`tray-host`、`deploy` 随包发布。**包内无用户 bin**（`package.json` 不声明 `bin`，安装后不产出 `synaptex` 可执行入口，T7）。
* 包体积：`npm pack` 实测 **162 项 / ≈346173 B**（P4 收口 + 独立测试，2026-12-09；P4 新增 `dist/src/service/log-buffer.js`、`dist/src/service/diagnostics.js` 及其 sourcemap 共 4 项，页面/文档回填带来字节增长）。字节数写 `≈` 是刻意的：`size` 是 tar.gz 压缩后体积，**改文档里这个数字本身就会改变压缩字节**（实测跳 ±1 B），精确值以 `npm pack --dry-run --json` 的 `size` 为准。上一收口：P3 收口 158 项 / 321354 B（P3 新增 `dist/src/settings/rebuild-monitor.js` 及其 sourcemap 共 2 项）；P2 收口 156 项 / 303496 B；历史：T9 收口 154 项 / 278798 B、T8 收口 274330 B、T7 收口 154 项 / 274329 B；2026-12-07 为 61 项 / 约 137KB 压缩 / 约 538KB 未压缩；M1.4 收口时为 79 项。
* 安装形态：开发用 `npm ci` + `npm run build` + `npm run serve`。**0.2.0 起发布形态自带 Windows 用户级部署工具**：`deploy/install.ps1 -Package <tgz>` 从 npm 包安装到 `%LOCALAPPDATA%\Programs\Synaptex`（先用隔离数据目录真实健康检查，再创建快捷方式）；`deploy/update.ps1`（停服/备份/替换/实际数据健康检查/失败回滚）、`deploy/status.ps1`、`deploy/uninstall.ps1`（默认保留数据）与 `deploy/README.md` 随包提供。服务入口是 `dist/src/server/main.js`；`dist/src/cli.js` 仅为内部维护产物（`scripts/release.mjs` 的打包断言仍要求它存在）。安装/升级/回滚/发布步骤见 README 与 `deploy/README.md`。
* **`tray-host/` 与 `deploy/` 随 npm 包发布**（2026-12-21，0.2.0 覆盖 R-61）：`package.json#files` 与 `scripts/release.mjs` 白名单包含二者，`npm pack` 内可见 `tray-host/` 四件套与 `deploy/` 五份脚本+README。托盘既可从仓库内双击 `tray-host/synaptex-tray.vbs` 使用，也可由 `deploy/install.ps1` 从已安装包创建开始菜单/桌面/自启快捷方式。包内仍无用户 `bin`。
* 安装冒烟（T7 起，CI）：干净目录安装 tgz → 断言 `dist/src/server/main.js` 与 `dist/src/cli.js` 存在、**无** `node_modules/.bin/synaptex` → 启动服务入口 → 轮询 `/health` 200 → SIGTERM 后退出码 0 → 端口可重绑。本地等价验证由 `tests/server-entry.test.ts` 覆盖（真实 spawn 服务入口 + `/health` 200）。
* **尚未发布到内网 registry**（缺 registry 地址/凭据，publish 人工 blocked）；CI 未在 GitHub Actions 真跑。发布检查脚本见 §14.4。

## 14. M1.4 发布、可观测性与升级（2026-12-07）

> 状态：发布面/CI/发布检查/迁移备份/可观测性/文档已交付；**publish、CI 首跑、Node 24 本机验证仍 blocked/partial**（详见 `docs/development-plan.md` §6.4）。本机门禁：`npm run build` exit 0、`npm test` 361/361（25 个测试文件）、`npm run release:check` exit 0。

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
* **是否备份**：`user_version < 3` **且** 已有用户表（排除 `sqlite_%` 内部表）。已 v3 的库不备份；全新空库（打开时无表）不备份。
* **命名**：同目录 `<db>.bak-<UTC yyyyMMddHHmmss>`（如 `index.db.bak-20261207112359`；UTC，定宽，字典序=时间序）；同秒冲突用 `COPYFILE_EXCL` 触发 EEXIST 后追加 `-2`、`-3`…（上限 100，绝不覆盖既有备份）。
* **WAL 处理**：WAL 库先 `PRAGMA wal_checkpoint(TRUNCATE)` 把已提交页写回主文件并清空 WAL，再只复制主文件 → 备份是自洽单文件（不复制易失的 `-wal`/`-shm`）。checkpoint `busy != 0` 时**不复制、直接抛错**（宁可不启动也不产出缺数据备份）。
* **失败策略**：备份失败（复制异常 / 命名 100 次冲突 / checkpoint busy）→ 构造抛错，不执行任何迁移写入；迁移事务失败 → 关句柄、**保留备份**，错误消息追加“（迁移前备份保留在 <path>）”。
* **回滚**按 README 步骤停服、另存新库和日志、成对恢复旧程序与备份，核对日志、反馈和样本查询。

### 14.4 发布检查 / CI 脚本职责

| 脚本 | 职责 | 边界 |
| :--- | :--- | :--- |
| `scripts/release.mjs`（`npm run release:check` / `prepublishOnly`） | 发布前 12 项检查：package.json 合法 JSON、version semver、`private !== true`、`license` 字段、`files` 白名单 7 项、`LICENSE`/`NOTICE` 存在、CHANGELOG 可发布性（规则 A 已发版段 / B Unreleased 有变更；语义需人工确认）、`npm pack --dry-run --json` 清单（必需项 + 禁止 `src/tests/scripts/docs/.github/.tmp/.teamagents/node_modules/dist/tests` 与点文件）、git 状态（dirty WARN，`--strict` FAIL）、build（`--skip-build` 跳过）。`--dry-run` 只打印发布步骤。exit 0 全 PASS / 1 FAIL / 2 参数错误 | **不执行 publish**、不联网（npm 子进程 cache 固定 `<repo>/.tmp/npm-cache`）、递归防护 `SYNAPTEX_RELEASE_ACTIVE`。spawn 的 npm 子进程带该变量；嵌套调用跳过 build/pack |
| `.github/workflows/ci.yml` | Node 24.x：`npm ci` → `npm run build` → `node scripts/release.mjs --check --skip-build` → `npm test` → `node scripts/cli-probe.mjs --self-test` → `npm pack --dry-run` → `<repo>/.tmp/ci-XXXXXXXX` 干净目录安装 tgz 冒烟（断言 `dist/src/server/main.js` 与 `dist/src/cli.js` 存在、无 `node_modules/.bin/synaptex`、启动服务入口后 `/health` 200、SIGTERM 退出码 0、端口可重绑） | 不引用 secrets、不 publish、不写用户目录（写路径仅 `<repo>/.tmp/ci-XXXXXXXX` 与 `SYNAPTEX_HOME=<repo>/.tmp/ci-XXXXXXXX/...`）；**不跑需要 live OpenViking/KB 的任何命令**（走发布前人工门禁） |

环境要求：Node `>=24.9.0 <25`（发布目标）；开发机 Node 26 可构建/测试，但 npm 会输出 `EBADENGINE` warning。安装冒烟依赖公共 registry（`@deepseek-ai/dsh-* 0.2.2-rc.5` rc 依赖），隔离环境需镜像/内网 registry。

## 15. M2 T3 LLM 设置与 DSH 接线（2026-12-07）

把「LLM 设置 → 运行时 DSH profile → DPAPI 密钥 → 测试连接 → 热应用」接成一条链，**唯一**的 provider 配置来源从静态文件改为运行时渲染。

### 15.1 模块与职责

| 文件 | 职责 | 禁止 |
| :--- | :--- | :--- |
| `src/settings/llm-catalog.ts` | Phase 1 内置模型目录（`deepseek-flash` → off/low/medium/high）+ `resolveEffort`/`availableEfforts`；思考强度的**唯一事实源** | 别处再拼档位表 |
| `src/settings/llm-secret-store.ts` | `SecretStore` 接口 + DPAPI 实现（`<dataDir>/secrets/llm.bin`）+ 内存替身 | 明文 fallback、明文进 argv/日志 |
| `src/settings/llm-key.ts` | key 来源判定（dpapi > env > none）与进程内 `process.env[apiKeyEnv]` 注入/精确撤销（**env 租约**：记录注入前状态，失败精确还原） | 打变量名/值 |
| `src/settings/llm-profile.ts` | 运行时 profile 生成（复制种子 + 渲染 `cordis.patch.yml`）+ **每次渲染产出都过 `dsh-llm-pi-ai` 的 `Config()`** + `resolveDshLlmOptions`/`prepareDshRuntime` | 直接把配置对象序列化进 YAML |
| `src/settings/llm-test.ts` | 测试连接（`/models` 优先 → 回退最小 chat completion，10s）+ `redactLlmDetail` 脱敏 | 返回请求头/完整 body |
| `src/settings/llm.ts` | 门面 `view/save/clearKey/test` + `LlmCompanion`（**per-call 事务**：`beforeBuild`/`beforePersist`/`afterRollback`，无构造期全局意图状态） | 自己写 config.json（只经 T2 服务）、跨事务共享意图 |

### 15.2 运行时 profile（`<dataDir>/dsh-profile/`）

* 包内 `profiles/synaptex`（`package.json` + `cordis.yml`）只作**复制种子**；`cordis.patch.yml` 由渲染器生成，
  **静态 provider 段已删除**（E9：不得并存两套 provider 配置来源）。
* 复制/写入用 `writeConfigAtomic`（原子替换），幂等：内容不变不写；`created`/`changed` 如实返回。
* 渲染规则：`api` 恒为 `openai-completions`（Synaptex 侧的 `chat-completions` 是另一个枚举）；
  `reasoningEfforts` 是**复数 map**（键=档位名、值=线上拼写，只有 `off` 可为 null）；
  标量统一单引号（`'` → `''`）；`agent-default-model` 的 provider/model 与 provider 段同步，且**不设**思考强度
  （避免 session-title 等辅助调用被拉高）。
* 校验分层（生产路径同样生效，不只测试）：`buildProfileModel()` 产出与文本逐字段一致的 model →
  `renderProfilePatch()` 只格式化 model → `ensureRuntimeProfile()` 在**任何写盘之前**用 `Config()` 校验
  provider 段（每次渲染都校验，失败抛错且不留半成品）。配置期另有 `parseConfig` 拒绝
  `llm.baseUrl/model/apiKeyEnv` 的控制字符与首尾空白（换行会打断 YAML → 保存成功但首次 boot 才失败）。
  注意 pi-ai 的 schema **不拒绝未知键**（把 `reasoningEfforts` 写成单数会被静默放过），所以拼写只能由渲染器保证。
* installAnchor 仍指向**包内 `package.json`**：bundle 从安装目录解析，profile 目录不需要 `node_modules`。

### 15.3 密钥（DPAPI）

* `powershell.exe -NoProfile -NonInteractive -Command <常量脚本>`，脚本必以 `Add-Type -AssemblyName System.Security` 开头
  （PS 5.1 裸用该类型会 "type not found"）；**明文只经 stdin**；stdout 用 `[Console]::Out.Write` 取 base64。
* 文件内容 = 单行 base64（DPAPI blob），原子写、0o600；解密前 `trim()`；解密失败**不删文件**（保留证据）。
* 非 Windows / 无 PowerShell：`available()===false`，`set()` 抛 `ENOTSUP`，**没有明文 fallback**。
* 注入面（风险 R3，Phase 1 接受）：`process.env[apiKeyEnv]` 对 DSH 的 launch-environment 快照与每个 MCP 记忆工具
  stdio 子进程（继承全量 env）可见。
* **env 租约（I-3）**：每次注入前快照目标变量（不存在 / 旧值）；成功保留新值，`clearKey`/`close()` 时
  按快照**精确还原**（原来没有 → delete；原来有用户值 → 恢复原值，绝不删用户变量）；事务失败时由
  T2 调 `beforeBuild` 返回的 undo 先还原 env，再 `afterRollback` 恢复密钥/profile 并重新 `sync`，
  因此失败保存不会在 env 里残留明文 key。
  Phase 2 的替代方案是写 DSH 凭据库（`<dshHome>/credentials.json`），本期不做。

### 15.4 思考强度的三段映射

```text
config.llm.reasoningEffort ('auto'|'off'|'low'|'medium'|'high')
├─ ① profile 渲染：reasoningEfforts map（只声明模型支持的档位；只有 off 可为 null；非推理模型 → false）
├─ ② DSH agentOptions：'auto' → 省略该键；显式档位原样传（'off' 也显式，适配器转成"不发送参数"）
└─ ③ CitationVerifier（strict）：显式档位才带 body.reasoning_effort（'auto'/'off' 都不带）
```

校验时机：读配置只校验值域（`config.ts`）；保存/测试连接校验 **model capability**（非法 → `EINVALID` +
`details.availableReasoningEfforts`，HTTP 层映射 400）；运行时兜底由 DSH 的 `UNSUPPORTED_REASONING_EFFORT` 带出。

### 15.5 测试连接

`GET {baseUrl}/models`（Bearer）→ 200 即判定（模型不在列表只加 detail 不判失败；401/403 直接失败且不回退）→
4xx/5xx/网络错误回退 `POST {baseUrl}/chat/completions`（`max_tokens:1`、显式档位带 `reasoning_effort`）；
总超时 10s；返回 `{ok, latencyMs, model, detail?}`，`detail` 经 `redactLlmDetail`（抹 key 字面值/Bearer/授权头/URL
userinfo，截断 300）。

### 15.6 热应用接线

* `startService` 先取得单实例锁，再执行 `await ensureRuntimeProfile`（含 `Config()` 校验）→ `keys.sync(config.llm)`（DPAPI 注入 env）→
  `assembleComponents` → `createSettingsService`（`build` = `assembleComponents`，`dispose` = 排空 + 释放）→ `createLlmSettings`。
* 一次保存的意图是**per-call hooks**（`settings.apply(patch, { hooks })`），T2 不持有任何全局钩子/意图状态：
  1. `beforeBuild`：把"本次待保存 key / 当前 DPAPI key"临时注入**新** `apiKeyEnv`（env 租约），
     保证只改 `apiKeyEnv` 时 build 期也能判定 answer 可用；返回的 undo 在失败时精确还原 env；
  2. `build`：`assembleComponents`（此时 `buildAnswerService` 能读到 key）；
  3. `beforePersist`：写 DPAPI 密钥 → 渲染并校验运行时 profile → 同步 env；
  4. 备份 → 原子写 config → 读回校验 → 同步切换配置、摘要和组件 → drain/dispose 旧件。
* 失败语义：任一步失败 → `undo`（撤销 env）→ `afterRollback`（恢复旧密钥 → 旧 patch 文本 → 旧 env，
  每步独立 try，失败只记日志）；build 失败由 T2 catch 补齐 rollback（不会漏撤销 env）。
* 仅写入或清除密钥也进入事务，构建新组件，配置内容相同则跳过文件写入。清除后按实际环境变量判定回答能力。磁盘被外部改写时保留生效版本并报告冲突，导出仍读取磁盘。
* 工作区在有密钥且未建库时可走纯代码流程。普通 HTTP 回答仍要求索引。内置 grep 分批遍历和读取，检查工具 8 秒与工作区 55 秒两个截止时间中更早的一项。
* 内部命令面（I-6）：`node dist/src/cli.js {answer|mcp|dsh-check}` 与 `startService` 共用
  `prepareDshRuntime()` 渲染的 `<dataDir>/dsh-profile/`（`checkDsh(options)` 接受 `profileDir`/`dshHome`，
  `dsh-check` 输出如实打印使用的渲染目录）；包内 `profiles/synaptex` 只有 `package.json` + `cordis.yml` 种子，
  代码不再假设包内存在 `cordis.patch.yml`。
* `HttpRuntime` seam：`createHttpServer({ runtime })` 每请求取当前快照（快照里 gateway 已由 `buildHttpSearchGateway`
  预包，HTTP 层不再二次包装）；静态模式行为逐字不变。
* 关闭顺序（F-1/I-7）：**HTTP** 停止接收新请求并等在途请求 → **settings.dispose()**（置关闭标记拒绝新事务 →
  等待队列中/在途事务结束，超时记录且不取消底层事务）→ answer/DSH → index → memoryTools → 锁 → 撤销 env 注入。
  等待保证 `slot.current()` 就是最终生效的那件，不会在 dispose 之后又被 swap 替换。

### 15.7 已知风险

| # | 风险 | 缓解 |
| :-- | :--- | :--- |
| R1 | `openai-completions` 对真实网关的兼容性未验证（旧静态 profile 用 `openai-responses`） | 手工验收第一步即"保存 → 测试连接 → 发一次真实 answer"；若网关只认 `max_tokens`，渲染器加 `compat.maxTokensField` 即可（不改 UI） |
| R3 | 注入 env 的 key 对 DSH 插件/MCP 子进程可见 | 记录在案；`clearKey`/`close()` 精确撤销；Phase 2 走 DSH 凭据库 |
| R4 | `beforePersist` 与 config 落盘之间若有并发首次 answer，旧 runtime 会按新 profile 启动 | profile 写在 `beforePersist` 最后一步，窗口最小；下次 apply/重启自愈 |

## 16. M2 T4 OpenViking 源配置（2026-12-07）

把「单源/多源存储 → 字段级校验 → 测试连接 → 热应用 → 按 source 重建索引」接成一条链。HTTP 路由归 T5（§16.5 是契约表），本段描述服务层实现。

### 16.1 模块与职责

| 文件 | 职责 | 禁止 |
| :--- | :--- | :--- |
| `src/settings/sources-validate.ts` | 纯校验/归一化：`checkBaseUrl`（可解析 + http(s) + 无 userinfo）、`normalizeSourceEntry`、`validateSourceList`（逐条 collect-all 后交 `validateSources` 终判）、`projectChoices` | 复制唯一性规则（id/endpoint 重复只有 `config.ts` 一份实现） |
| `src/settings/sources.ts` | 门面 `view/save/test/rebuild` + `requiresIndexRebuild` + 重建互斥（`EBUSY`）+ `SourcesRebuildError` | 自己写 config.json（只经 T2 `settings.apply`）、自己拉 OpenViking 文档（只经 `rebuildIndexForSources`） |
| `src/kb/openviking.ts` | `createOpenVikingClient(source)`（**唯一** client 构造点）+ `probeOpenVikingSource`（`/health` + `fs/ls`，总超时、可读错误、脱敏） | 探针里写盘/读 env |
| `src/index/build.ts` | `isMultiSourceRun` + `rebuildIndexForSources`（**唯一**逐 source 构建/聚合/prune 实现） | CLI 或 HTTP 各写一份循环 |
| `src/service/index-store.ts` | `IndexStoreHandle`（`current`/`ensure`/`close`）：启动不建库，重建才 `ensure()` | 启动期创建 index.db |
| `src/service/service.ts` | 接线：`sections` getter、`ServiceHandle.sources/index`、快照按 store 身份失效 | 第二个装配路径 |

### 16.2 存储形态与单↔多切换

| mode | PUT 写入 | 磁盘结果 | 为什么 |
| :--- | :--- | :--- | :--- |
| `single` | `openviking.{baseUrl,kbUri,project}` + `sources:null` + `defaultProject:null` | 只有 `openviking.*`；`sources`/`defaultProject` 键被 `mergeDocument` 删除 | 残留 `defaultProject` 与新派生源 project 不匹配会让 `parseConfig` 直接抛错（保存后配置非法） |
| `multi` | `sources[]` 整段替换 + 可选 `defaultProject`（`null`/省略 = 删键） | `sources[]` + 可选 `defaultProject`；**`openviking` 原值保留** | `mergeConfig` 每次都用缺省值物化 `openviking`，删键只会造成「文件没有、视图有」的漂移；它同时是 multi→single 的回退目标 |

* 视图 `mode` 判定 = `Array.isArray(config.sources) && length > 0`；CLI 的 `multi` 判定 = `sources.length > 1`（含 disabled）。**这是两个概念**：单元素 `sources[]` 存储上是 multi、CLI 输出上仍是单源文案（§16.5 R7）。
* 校验三层：① 服务预检（字段级 collect-all，`EINVALID`）→ ② `parseConfig` 终判（id/endpoint 唯一、scope 枚举、`defaultProject` 匹配、userinfo）→ ③ 装配兜底（`assembleComponents` 抛错被 hot-apply 包成 `EBUILD`，**不落盘**）。
* **F-6 闭合**：`validateSources` 内新增 `assertUrlHasNoCredentials(baseUrl, 'sources[i].baseUrl')`（`src/config.ts:160-163`），因此 `loadConfig`（启动）与写路径都拒绝多源 URL 里的 userinfo；错误消息只给半脱敏 `协议//***@host`。这是升级期唯一可能的破坏性收紧（旧配置带凭据会在启动/保存时报错）。
* **userinfo 判断在仓库里有且只有两处（R-16，改规则须两处同步）**：① `src/config.ts` 的 `assertUrlHasNoCredentials`（`parseConfig` 终判，覆盖 `sources[i].baseUrl`、`memoryTools[].url`、`openviking/llm.baseUrl`）；② `src/settings/sources-validate.ts` 的 `checkBaseUrl`（服务层预检，额外要求 `http(s)` 协议）。两处口径不同步会让「预检放行 / 加载期报错」或反之，改动前先 grep 这两个函数名。

### 16.3 热应用与索引可见性

保存路径复用 T2 事务（不存在第二套热应用）：

```
preflight（sources-validate）→ patch
  → settings.apply(patch, {reason:'sources'})
      → build = assembleComponents(next)   // 用新 sources 重建 Gateway（唯一装配点）
      → beforeSwap：读前复核 → 备份 → 原子写 → 读回校验
      → swap → dispose 旧件（失败回滚保留旧 gateway）
  → requiresIndexRebuild = !noop && indexShapeChanged(prev, next)
```

* `requiresIndexRebuild` 真值表（`indexShapeChanged`）：新增/删除/id 变更/`baseUrl`/`kbUri`/`project` 变更/`enabled false→true` → `true`；`enabled true→false`、`scope`、`defaultProject`、`noop` → `false`（行保留，只是不再被查询）。
* **保存不碰 index.db**：`buildGateway` 只构造 client、不联网；连通性由显式「测试连接」负责。
* 索引可见性（`ServiceHandle.index` 是懒打开句柄）：

| 场景 | 检索 | 章节富化（`SectionStore`） | `/api/index/status` |
| :--- | :--- | :--- | :--- |
| 启动时已有 index.db | 正常 | 正常 | 正常 |
| 启动时无库，本次重建**新建**库 | 正常（走在线） | ❌ 需下一次热应用/重启（`sectionsBound=false`） | ✅ 立即 `built:true`（快照失效键含 store 身份） |
| 启动时已有库，本次重建更新内容 | 正常 | ✅ 立即读到新内容（同一 store 实例） |

* `deps.sections` 是 **getter**：每次 `assembleComponents` 求值「当前已打开的库」，所以下一次热应用就能把新建的库带进句柄。不复用 live 代理：`buildAnswerService` 用 `if (!sections)` 判定 answer 是否开启、`Gateway.fillMissingContent` 用 `if (!this.sections)` 判定是否补读，永远为真的代理会同时改掉这两个既有行为。

### 16.4 重建语义

* **增量**：`buildIndex` 本身是增量（`modTime+size` 预筛 → `sha256` 复核 → `upsertDocument` → `deleteMissing`）。「全量重建」本期无独立开关（重复调用等价）；强制重读属 Phase 2。
* **prune 条件**（唯一破坏性操作）：

| 条件 | prune | 效果 |
| :--- | :--- | :--- |
| 全部 source 成功 且 无文档失败 且 `prune!==false` | `done` | `deleteSourcesNotIn(全部已配置 id)`（含 disabled） |
| 任一 source 顶层失败 或 `totals.failed>0` | `skipped-failures` | 不清理（CLI 同时 exit 1） |
| 局部重建（`only:[id]` → `prune:false`） | `skipped-requested` | 不做全局清理 |

* **失败不做事务级回滚**：每个文档一个事务，失败后库里是**部分更新**状态，重跑即自愈；重建的破坏面被限制在 prune 一步，而 prune 只在全成功时执行 —— 这就是「失败不 prune」的全部含义。
* **并发**：进程内互斥（第二个 `rebuild` 立刻 `EBUSY`，不排队）；跨进程（服务 + 内部 `index` 命令同时跑）由 SQLite `busy_timeout=5000` 兜底，错误映射成可读 `EINDEX`（提示「重建期间不要并行触发重建」）。
* **同步执行**：一次请求跑完整个重建（Phase 1 接受；页面建议超时 ≥120s），`onProgress` 只用于服务日志，回调异常被吞掉不中断整批。
* **测试连接**：`GET /health` → `GET /api/v1/fs/ls?uri=<kbUri>&recursive=false&simple=false&limit=1`，两步共用总超时（缺省 5s）；返回 `{ok,latencyMs,baseUrl(=origin),kbUri,kbReachable,health?,error?}`。**不提供 documents 计数**：`fs/ls` 是分页的，单页无法给诚实总数，文档数一律取 `countsBySource()`（不编造数字）。

### 16.5 T5 契约表（路由由 T5 实现，T4 只定形状）

| # | 方法与路径 | 请求 | 成功 | 错误 |
| :- | :--- | :--- | :--- | :--- |
| 1 | `GET /api/settings/sources` | — | 200 `SourcesView` = `{mode, openviking, sources, defaultProject?, index:{built,total,bySource}, digest, warnings}` | 500 `EAPPLY`（服务未装配） |
| 2 | `PUT /api/settings/sources` | `SourcesSaveInput` = `{mode, openviking?, sources?, defaultProject?, expectedDigest?}` | 200 `SourcesSaveResult` = `{applied,noop,changed,diff,digest,disposeTimedOut,requiresIndexRebuild,view}` | 400 `EINVALID`+fields；409 `ECONFLICT`；500 `EBUILD`/`EAPPLY`/`EWRITE`/`EBACKUP` |
| 3 | `POST /api/settings/sources/test` | `{source:{baseUrl,kbUri}}` 或 `{sourceId}`，`timeoutMs?` | 200 `SourcesTestResult`；**连接失败也是 200** + `ok:false` | 400 `EINVALID`（字段非法/二选一/`sourceId` 不存在） |
| 4 | `POST /api/index/rebuild` | `{sourceId?}` | 200 `SourcesRebuildResult`；**per-source 失败仍 200** + `ok:false` + `errors[]` | 400 `EINVALID`（`sourceId` 未知/未启用、无 enabled source）；409 `{code:'EBUSY'}`；500 `{code:'EINDEX'}` |

* `view.digest` ↔ `PUT.expectedDigest` 乐观锁：409 时提示「配置已被其它页面/进程修改，请刷新」。
* `PUT` 是**整段语义**：`sources[]` 全量提交；`defaultProject:null`/省略 = 删除该键。
* `view.openviking.baseUrl`/`view.sources[].baseUrl` 已脱敏（出现 `***` 说明宿主注入了非法配置，保存会 400 并提示重填，不要原样回传）。
* `created && !sectionsVisible` → 提示「索引已写入，章节富化将在下次保存配置或重启后生效」。
* 本任务**不新增** `/api/settings/overview`、`/api/sessions`、`/api/shutdown`（T5 其它行）。

### 16.6 已知限制

| # | 限制 | 影响/处置 |
| :-- | :--- | :--- |
| L1 | 首次成功建库后通过设置事务刷新组件 | `sectionsVisible` 表示当前组件是否已绑定索引 |
| L2 | 视图 `mode`（`sources.length>0`）与 CLI `multi`（`>1`）是两个判定 | 单元素 `sources[]` 在 CLI 输出上仍单源；文档并列表述，不合并 |
| L3 | 不支持强制全量重建/单文档重建/重建历史 | Phase 2 高级操作 |
| L4 | 重建期间不要并行触发重建（页面或 `POST /api/index/rebuild`） | `SQLITE_BUSY` 映射成可读 `EINDEX` |
| L5 | 改 `id` 会让旧行变孤儿（`index.bySource[].configured=false`） | `requiresIndexRebuild:true`；一次成功重建即 prune |
| L6 | 索引远端鉴权（source 级 headers/apiKeyEnv）不支持 | 本期至少禁止 URL userinfo（F-6），够用即可 |

## 17. M2 T5 Web 控制台与 HTTP API（2026-12-07）

把「已就绪的 settings/llm/sources/index 门面」接进 HTTP 层：**一个能力开关（`HttpServerOptions.console?`）+ 三组路由 + 三个页面**。零新依赖、无前端构建链、无第二套路由/静态实现（E9）。

### 17.1 模块与职责

| 文件 | 职责 | 禁止 |
| :--- | :--- | :--- |
| `src/server/console-types.ts` | `HttpConsoleDeps` 窄接口（settings 只读 + llm/sources 门面 + dataDir/startedAt/shutdown/log；P4 追加 `settings.snapshot` 可选 `text/raw`、`settings.listBackups?`、`logs?: HttpLogs`；新追加可选 `agentIntegration`） | 运行期 import（纯类型，避免循环依赖） |
| `src/server/api-errors.ts` | 控制台错误体 `{error:{code,message,fields?}}` 与 `SettingsError`/`SourcesRebuildError`/`HttpError` → 状态码的**唯一**映射；`sendApiMethodNotAllowed` | 输出 `details`、回显未知错误 `message`、加 CORS 头 |
| `src/server/csrf.ts` | 写接口三条件（Content-Type / `X-Synaptex-Request` / Origin）+ 本连接端点推导（`requestOrigin`） | 在 router 做全局拦截（既有 3 个 POST 不得受影响） |
| `src/server/routes-settings.ts` | R1-R7：`/api/settings/llm*`、`/api/settings/sources*`、`/api/index/rebuild`；P4 R16-R18（导出/备份） | 复制门面校验规则；guard 之前读 body |
| `src/server/routes-console.ts` | R8-R14：overview / sessions / shutdown（关闭失败经 `deps.log` 诊断）/ 页面与静态分发；P4 R15 `/api/logs`；R19 `/api/integration/agents` | 新写 404 分支；遮蔽 `/mcp`（T6 路由必须插在本分发之前） |
| `src/server/overview.ts` | `SettingsOverview` 装配、`emptyRetrievalStats`/`emptyFeedbackCounts`（router 复用）、`packageVersion()` | 默认探测网络（`?probe=1` 才探测） |
| `src/server/static.ts` | `web/` 目录服务：精确页路由、MIME 白名单、防穿越、读文件 | 服务白名单外扩展名；路径算术不做前缀断言；保留旧 `readIndexHtml` |
| `src/server/request.ts` | 新增 `MAX_CONSOLE_BODY_BYTES`(256KB) / `readOptionalJsonObject`（空体 → `{}`） | 改动 `readJsonObject`（64KB / 空体 400 语义逐字不动） |
| `src/server/respond.ts` | 新增 `sendBytes()`（静态资源）；**删除** `sendHtml()` | 新旧两套 HTML 写出并存 |
| `src/server/router.ts` | 末尾挂 `handleSettingsApi` + `handleConsoleRequest`；删除 `/` 的 HTML 分支 | 改既有分支顺序/错误体 |
| `src/service/service.ts` | 接线：`startedAt`、`consoleDeps`（只构造一次）、`toHttpOptions` 第 4 参；P4：环形缓冲 tee `info/error` + `createDiagnostics` → `consoleDeps.logs` + `ServiceHandle.logs` | 改 `assembleComponents` 装配/事务；第二套 bootstrap |
| `src/service/log-buffer.ts`（P4） | 纯内存环形缓冲（500 条 / 256KB / 单条 300 / FIFO + `dropped`）、`redactLogText`、`teeLog`、`clampLogLimit` | 写盘/创建目录；让缓冲异常影响原 logger；采集栈 |
| `src/service/diagnostics.ts`（P4） | 只读诊断门面：`logs`/`fileLog`/`exportConfig`/`backups`/`backupFile` + 极窄 `DiagnosticsFs`（有界读、realpath 锚定） | `mkdir`/写/删；跟随父目录符号链接；把外部路径当内部 |
| `web/*` | 手写 HTML/CSS/JS（`console.js` 唯一网络出口 + CSRF 头；P4 `#logs` 面板、`<a download>` 直连、日志/备份两路错误隔离） | 新依赖/构建链；HTML 字符串注入；密钥回显/存储 |

### 17.2 路由表

| # | 方法与路径 | 请求 | 成功 | 失败 |
| :- | :--- | :--- | :--- | :--- |
| R1 | `GET /api/settings/llm` | — | 200 `LlmSettingsView`（无 key 字段、无 digest） | 503 `EUNAVAILABLE`（未装配） |
| R2 | `PUT /api/settings/llm` | `{baseUrl*,model*,reasoningEffort?,apiKeyEnv*,apiKey?,clearKey?,answer?,expectedDigest?}`；未知顶层键拒绝 | 200 `LlmSettingsSaveResult`（`+keySource/availableReasoningEfforts`） | 400 `EINVALID`+fields / 409 `ECONFLICT` / 500 `EBUILD`/`EWRITE`/`EBACKUP`/`EAPPLY` |
| R3 | `POST /api/settings/llm/test` | `{baseUrl?,model?,apiKeyEnv?,reasoningEffort?,apiKey?}`（`{}` 合法；白名单外的顶层键 → 400 `EINVALID`+fields） | 200 `{ok,latencyMs,model,detail?}`；**连接失败也是 200** | 400 `EINVALID` |
| R4 | `GET /api/settings/sources` | — | 200 `SourcesView`（含 `digest`/`index.bySource`/`warnings`） | 503 `EUNAVAILABLE` |
| R5 | `PUT /api/settings/sources` | `SourcesSaveInput`（**整段语义**） | 200 `SourcesSaveResult`（含 `requiresIndexRebuild` + 最新 `view`） | 400 `EINVALID`+fields / 409 `ECONFLICT` / 500 `EBUILD`/`EWRITE`/`EBACKUP`/`EAPPLY` |
| R6 | `POST /api/settings/sources/test` | `{source:{baseUrl,kbUri}}` 或 `{sourceId}`，`timeoutMs?` | 200 `SourcesTestResult`；**连不上也是 200** + `ok:false` | 400 `EINVALID` |
| R7 | `POST /api/index/rebuild` | `{sourceId?}` | 200 `SourcesRebuildResult`；**per-source 失败仍 200** + `ok:false` | 400 `EINVALID` / 409 `EBUSY` / 500 `EINDEX` |
| R8 | `GET /api/settings/overview` | `?probe=1`（可选） | 200 `SettingsOverview`；探测异常时 `openviking.connectivity.error` 为固定文案「探测失败（详情见服务日志）」（详情只进 `deps.log`，不回显 `err.message`） | 503 `EUNAVAILABLE` |
| R9 | `GET /api/sessions` | — | 200 `{supported:false, reason, items:[]}`（恒定） | 405 `EMETHOD` |
| R10 | `POST /api/shutdown` | 空体 / `{}` | 202 `{ok:true, closing:true}` | 403 `EFORBIDDEN` / 503 `EUNAVAILABLE` |
| R11-R14 | `GET`/`HEAD` `/`、`/settings`、`/<asset>` | — | 200 + MIME（`.html/.css/.js/.svg/.png/.ico/.webp`；**不含 `.json`**） | 405（非 GET/HEAD）/ **404 一律回 router 原 JSON 形状** |
| R15 | `GET`/`HEAD` `/api/logs` | `?source=buffer\|file&name=&limit=` | 200 `LogsBufferView`（`source/lines/limit/total/dropped/truncated/files/warnings` 8 键）或 `LogsFileView`（同 8 键）；`source` 缺省=buffer | 400 `EINVALID`（name/source 非法）/ 405 `EMETHOD` / 503 `EUNAVAILABLE` / 500 `EINTERNAL` |
| R16 | `GET`/`HEAD` `/api/settings/export` | `?what=config` | 200 脱敏 `config.json` 文本 + `content-disposition: attachment`；`what` 缺省=config | 400 `EINVALID`（非法/重复 `what`、>1MiB）/ 405 / 503 `EUNAVAILABLE` |
| R17 | `GET`/`HEAD` `/api/settings/backups` | — | 200 **裸数组** `[{name,createdAt,size}]`（倒序、≤200、无 path/内容） | 405 / 503 `EUNAVAILABLE` |
| R18 | `GET`/`HEAD` `/api/settings/backups/download` | `?name=` | 200 备份**原样字节** + `attachment; filename="<name>"`；≤1MiB | 400 `EINVALID`（缺/穿越/名单外/非普通/0 字节/过大）/ 405 / 503 `EUNAVAILABLE` |
| R19 | `GET`/`HEAD` `/api/integration/agents` | — | 200 `McpIntegrationView`：`server` + `manual.prompt` + `agents[]`（DSH / Claude Code / Codex 的 `detected/path/configPath/profiles/snippet/instructions`） | 405 `EMETHOD` + `allow: GET` / 503 `EUNAVAILABLE`（缺 `agentIntegration`） |
| R20 | `GET`/`HEAD` `/sessions` | — | 302 `location: /settings#sessions`；不再服务 `sessions.html` | 405 `EMETHOD` |
| R21 | `GET`/`HEAD` `PUT` `/api/settings/workspaces` | GET/HEAD 无 body；PUT `{workspaces:[{path,group}], expectedDigest}`（顶层键仅 `workspaces`/`expectedDigest`，条目键仅 `path`/`group`；`expectedDigest` 必填 16 位小写 hex） | GET/HEAD 200 `{version:1, workspaces, digest}`（不写盘）；PUT 200 同 GET 视图（原子写 `<dataDir>/workspaces.json`） | 400 `EINVALID`+fields（空/相对/重复路径、组不存在、未知字段、形状错）/ 409 `ECONFLICT`（digest 不一致）/ 403 CSRF（仅 PUT）/ 405 `EMETHOD`+`allow: GET, PUT`（方法不符）/ 503 `EUNAVAILABLE`（缺 console 或 `workspaces` 门面；读取失败非 ENOENT 同 503） |

* 错误体：`{error:{code,message,fields?}}`（`fields` 空数组不输出）；**不设任何 CORS 头**。
* **D4 前置防御**：`SecretStoreError{ENOTSUP}`（沿 `cause` 链 ≤4 层、按鸭子类型 `name + code` 识别）→ `503 EUNAVAILABLE`，**不新增** `ENOTSUP` 顶层错误码；`EDPAPI`/`EWRITE` 不特殊映射（仍走 `EBUILD`→500）。当前代码路径**不可达**（T2 已把 `beforePersist` 的密钥错误包成 `EBUILD`），属防御分支，只用假门面构造测试（S9b-S9e）。
* 既有 3 个 POST（`/api/search`、`/api/answer`、`/api/feedback`）**一行不改**，不要求新头；既有 `/nope` 404 形状逐字不变。
* `overview` 形状：`{version,uptimeMs,server{host,port,url},dataDir,paths{config,index,dshProfile,logs},config{digest,valid,invalid},llm{model,baseUrl,reasoningEffort,keyConfigured,keySource,answerAvailable,availableReasoningEfforts,source},openviking{mode,baseUrl,kbUri,project,sourceCount,enabledCount,defaultProject?,warnings,connectivity?},index{built,documents,sections,bySource},stats{retrieval,feedback},sessions{supported:false,reason},tray{supported:false,reason}}`。

### 17.3 写接口 CSRF（三条件）与为什么不设 CORS

**只在新路由上生效**（`routes-settings`/`routes-console` 内部显式调用），既有 3 个 POST 的代码路径完全不经过它：

| # | 条件 | 判定 | 失败 |
| :-- | :--- | :--- | :--- |
| ① | `Content-Type` | 小写后以 `application/json` 开头（允许 `; charset=utf-8`） | 403 `EFORBIDDEN` |
| ② | `X-Synaptex-Request` | trim 后严格等于 `1` | 403 |
| ③ | `Origin` | **缺省放行**；存在时必须是 `http`、无 userinfo、host ∈ `{127.0.0.1, localhost, [::1]}`、端口 == `socket.localPort` | 403 |

* 条件按顺序执行，**第一条不过就 403 且不读 body**；`OPTIONS` 在 CSRF 之前处理 → 405 + `allow`，不带任何 CORS 头。
* **`Origin` 缺省 = 非浏览器客户端（curl / PowerShell / 托盘宿主）→ 放行**：条件③只约束"存在时"。`docs/m2-phase1-spec.md` §10.1 的「POST 缺 Origin → 403」一句**以本节为准**（T9 回填 spec）——spec §8 的托盘退出就是不带 `Origin` 调 `POST /api/shutdown`，两者不可同时成立。
* 为什么够（浏览器上下文）：自定义头触发预检而本服务**永不应答预检** → 跨站 `fetch` 发不出真实请求；跨站表单发不出自定义头；`Origin` 由浏览器强制写入（`null` 被拒）；不返回 `Access-Control-Allow-Origin` → 即使响应回来也读不到。本机恶意进程可直接读 `config.json`，CSRF 防御目标只是浏览器。
* 服务只 bind 回环（S1），因此不需要 token/多用户鉴权（Phase 1 明确不做）。

### 17.4 静态服务与防穿越

* `WEB_ROOT` = `dirname(fileURLToPath(new URL('../../../web/index.html', import.meta.url)))`（`dist/src/server/` 上三级 = 仓库根）。
* 页路由是**精确表**：`/`→`index.html`、`/settings`→`settings.html`；`/sessions` 在路由层单独 302 到 `/settings#sessions`（不再有 `sessions.html`）；其余路径不做 301/302 归一（`/settings/` 走 404）。
* 资源解析顺序：原始含 `%00` → 拒；`decodeURIComponent` **只解码一次**（URIError → 404）；解码后含 NUL/`:`（盘符、ADS）、以 `\` 或 `//` 开头 → 拒；`path.resolve(WEB_ROOT, rel)` 后断言严格位于 `WEB_ROOT` 下；扩展名白名单（`.html/.css/.js/.svg/.png/.ico/.webp`；`.json` 刻意不在表内——`web/` 没有 JSON 资产，配置/密钥 JSON 即使被拷进 `web/` 也不会被服务）。
* 已用**原始 socket**覆盖 10 类载荷（`/../package.json`、`/..%2f…`、`/%2e%2e/…`、`/a/../../…`、反斜杠、`%00`、盘符两种、UNC，以及**真逃逸**载荷 `/%2e%2e%2f.tmp/tests/<dir>/probe.css`），全部 404 且响应不含被指向文件的内容（`tests/web-console-pages.test.ts` A14-A22 + T9 新增 A16d）。
* 两道防线各自能挡住什么（T9 实测，修正早期描述）：① **URL 解析层**会把 `..`/`%2e%2e`/`.%2e`/`%2e.` 当 dot-segment 归一化，所以 `/../x`、`/%2e%2e/x` 到不了 `resolveAsset`；② 能被 `resolveAsset` 解码出 `/../` 的载荷必须写成 `%2e%2e%2f`（段内含编码斜杠 → 不是 dot-segment），此时只有 **`WEB_ROOT` 前缀断言**能拦住它（落点扩展名在白名单内、文件真实存在也会被拒）。A16d 专门锁这条：落点是 `.tmp/tests` 里真实存在的 `.css`，去掉前缀断言就会 200 泄内容。
* 不做 `realpath`：`web/` 只放仓库自己提交的普通文件（R6，见 §17.6）。
* 响应头：`content-type`（上表白名单）、`content-length`、`cache-control: no-store`、`x-content-type-options: nosniff`、`referrer-policy: no-referrer`；`/settings` 额外 `content-security-policy: default-src 'self'; base-uri 'none'; form-action 'self'`（`/` 是内联脚本页，不加）。
* 失败一律落回 router 的 404 表达式（`{error:'not found', path}`）：不区分"不存在"与"越界"，不新写 HTML 404 页。

### 17.5 页面结构

| 文件 | 内容 |
| :--- | :--- |
| `web/index.html` | 原检索页 + 顶部导航（会话入口指向 `/settings#sessions`）+ `/console.css` 链接（内联样式/脚本原样保留） |
| `web/settings.html` | **服务台壳**：顶部栏左侧是品牌标题 + 折叠按钮，右侧是“搜索功能 / 状态 / 设置”三个按钮；左侧是可收起的服务导航（概览 / 检索 / 会话），三个入口都在主区切换。检索视图提供快速检索（走 `/api/search`）并保留“打开完整检索页”链接，会话视图为 Phase 3 占位（占位内容直接在主区内，不再跳转旧页）。“搜索功能”是命令面板（可跳转服务视图与设置分区），“状态/设置”打开**非全屏 `<dialog>`**；弹框内部左侧是 **7 个设置分区**（服务状态 → LLM → OpenViking 源 → **工作区** → 记忆查询 → 日志与诊断 → MCP 接入；原 5 个源码顺序不变，`#workspaces` 于 2026-12-16 插在 `#sources` 之后，§24.3）。主区概览为服务卡片；MCP 接入放在设置弹框的 MCP 分区（端点/工具、手动接入提示词，以及 DSH / Claude Code / Codex 的目录检测与接入向导；工具表仅 `synaptex_answer`）；工作区分区维护 `<dataDir>/workspaces.json` 映射（路径/组表格、增删改/刷新/保存、字段错误与 409 刷新）。服务台不再有每个视图重复的全局页头。设置内容与 P2/P3/P4 既有区块原样保留 |
| `web/console.css` | 导航 + 管理页样式；**无裸 `body/main/header/form/button` 规则**（避免覆盖检索页内联样式）；P4 日志行/徽标/尾部样式 |
| `web/console.js` | IIFE + 唯一网络出口 `api()`（自动 JSON 头 + CSRF 头 + 错误体解析）；全部渲染走 `textContent`/`createElement`/`replaceChildren`；密钥输入永不回填、请求后立即清空；请求在飞时按钮 `disabled`+`aria-busy`；409 提示刷新；重建索引 180s `AbortController`；P4 `logs`/`backups` 两路独立错误态、`<a download>` 直连、`formatBytes`；2026-12-16 工作区映射：`loadWorkspaces`/`renderWorkspaces`/`renderWorkspaceRows`/`onWorkspacesSave`/`onWorkspacesRefresh`，`refreshAll()` 独立错误块拉取映射，保存 `PUT {workspaces, expectedDigest}`、409 重新加载、字段错误 `fields[].path` 定位（§24.3） |

旧顶部导航（`nav.syn-nav`）只保留在检索页；服务台使用独立的顶部栏 + 左侧服务导航（`syn-topbar` / `syn-app-nav`），服务视图由 `console.js` 切换（无 JS 时默认概览可见）。`/sessions` 302 到服务台会话视图，不再复制旧导航。管理页弹框内部是 `role="tablist"` + `role="tabpanel"` 的 ARIA 页签：点击/`ArrowUp`/`ArrowDown`/`Home`/`End` 切换；URL hash（`#status`/`#llm`/`#sources`/`#workspaces`/`#memory`/`#logs`/`#mcp`）可直达并自动打开弹框，panel 内锚点（如 `#logs-kv`、`#rebuild-status`）自动归到所属分区。主区 `#overview`/`#search`/`#sessions` 切换服务视图（MCP 不再是主区视图）；**7 个设置 panel** = 原 5 个（`status/llm/sources/memory/logs`）+ `#mcp` + 2026-12-16 插入 `#sources` 之后的 `#workspaces`，原 5 个分区数据仍由 `refreshAll()` 一次加载（含映射 GET；失败只落本区块错误），MCP 检测在第一次打开 MCP 分区时按需加载。

### 17.6 已知限制

| # | 限制 | 影响 / 处置 |
| :-- | :--- | :--- |
| L1 | **已由 P4 关闭**：日志在线查看、配置导出、备份可见/下载均有只读路由与页面入口 | 配置**导入**与 `<dataDir>` 整包备份/回滚仍为 backlog（design `:202` 标「（后续）」）；P4 只列/下载已有 `config.json.bak-*` |
| L2 | `/` 不加 CSP | 内联脚本页，加 CSP 只能 `'unsafe-inline'`，无实际收益（Q9） |
| L3 | 静态服务不做 `realpath` | `web/` 若出现符号链接可逃逸（仓库只提交普通文件）；评审时确认无 symlink（R6） |
| L4 | 索引重建**同步执行**（首次 1–2 分钟） | 页面 180s `AbortController` + 按钮禁用；服务端 `requestTimeout=300s`，不会 504；并发 409 `EBUSY` |
| L5 | 无前端构建链/资源指纹 | 手写 JS + `no-store`；升级后刷新即生效 |
| L6 | 无 CLI 迁移不在本任务（T5 视角） | 后续已关闭：`/mcp` 由 T6 落地（§18）、无 CLI 迁移由 T7 落地（§19）、托盘宿主由 T8 落地（§20）；`router.ts` 在控制台分发前先走 mcp-http |
| L7 | 网关/检索参数、记忆查询开关无写路由 | 页面不提供对应输入框（避免"有 UI 无接口"）；随 Phase 2 接口一起做 |
| L8 | overview 默认不探测 OpenViking | 打开管理页不会因 OpenViking 宕机卡住；连通性由显式按钮或 `?probe=1` 触发（Q4） |
| L9 | `SecretStoreError{ENOTSUP}` → 503 属**前置防御**，当前端到端不可达 | T2 已把 `beforePersist` 的密钥错误包成 `SettingsError{EBUILD}`（500）；该分支只能由假门面/未来直抛触发，测试 S9b-S9e 锁定，不新增顶层错误码（D4） |
| L10 | P4 旁路日志不进缓冲 | `router.ts` 请求级 500、`http.ts` 快照降级、MCP 内部错误、DSH boot 诊断、HTTP 访问日志直接写 stderr；页面文案已注明（P4-R7） |
| L11 | P4 `level` 是**写入通道**不是严重度 | `assemble.ts` 让 `[answer] …` 走 `error` 通道；页面显示 `error` 徽标但语义是通道，文档已写明（P4-R8） |
| L12 | P4 托盘日志文件每次托盘启动/重启**截断** | 尾部读取如实返回 `sizeBytes`/`truncated`；页面提示（P4-R12） |
| L13 | P4 备份下载为**原样字节**（可能含 `memoryTools[].headers/env` 凭据） | 仅本机回环、无 CORS、名单成员 + 路径守卫；页面提示「勿外发」；不含 `secrets/llm.bin`（O3） |
| L14 | P4 文件尾部/备份下载仍有 `lstat→open/read` 竞态残余 | 日志侧已用 `realpath(dataDir)` 根锚定 + `O_NOFOLLOW` + `fstat` 收窄；备份下载未做 realpath 锚（P4-C F5），本机单用户信任边界，记残余 |

## 18. M2 T6 MCP Streamable HTTP（2026-12-08）

`POST /mcp` 把同一套 MCP 工具挂到常驻服务上（面向 DSH 宿主），与 stdio 入口共用工具定义。**无状态、无 session、JSON 响应**是本期唯一形态；设计取舍与实现依据见 `.tmp/m2/reports/t6-plan.md`（过程产物，不入库）。测试：`tests/mcp-http.test.ts`（24 例，真实 SDK 客户端）+ `tests/mcp-http-service.test.ts`（8 例，真实 `startService`）+ `tests/mcp-http-independent.test.ts`（27 例，独立端到端）。

### 18.1 模块与职责

| 文件 | 职责 | 关键导出 |
| :--- | :--- | :--- |
| `src/mcp-http/transport.ts` | 常量 + 无状态 JSON 响应传输工厂；**唯一** `new StreamableHTTPServerTransport(...)` 点（禁依赖规则好审） | `MCP_PATH`、`MCP_ALLOWED_METHOD`、`NO_INDEX_SECTIONS`、`createStatelessTransport()` |
| `src/mcp-http/handler.ts` | 路径判定 → 方法门（405）→ 每请求 server/transport → `connect`/`handleRequest` → `res.close` 幂等清理 → 500 兜底 | `handleMcpRequest(options, req, res, url): Promise<boolean>` |
| `src/mcp-http/index.ts` | 稳定导出面（router 取 `handleMcpRequest`；测试取 `MCP_ALLOWED_METHOD` 等常量，避免断言写死） | 上述 5 个运行期值 |
| `src/server/router.ts` | `/api/feedback` 之后、控制台分发（`handleSettingsApi`/`handleConsoleRequest`）之前挂载 | — |

**当时（T6）`src/mcp.ts` 零改动**：工具定义唯一来源仍是 `createMcpServer()`（当时 3 个工具、schema、文案与 stdio 逐字一致）；HTTP 层只做「每请求建一个 server + 一个 transport」。**2026-12-16 起**该工具定义已切换为仅 `synaptex_answer`（可选 `workspace`、纯文本/回退 KB JSON，§24.8），`mcp-http/handler.ts` 同步透传 `workspaceAnswer`。

### 18.2 端点与传输契约

| 项 | 行为 |
| :--- | :--- |
| 方法 | 只 `POST`；`GET/DELETE/HEAD/OPTIONS/PUT/PATCH` → `405` + `allow: POST`，体是**旧的** `{error:'method not allowed; use POST'}`（字符串错误体，不套控制台 `{error:{code,message}}`，也不是 JSON-RPC） |
| 路径 | 精确 `/mcp`；`/mcp/` 落回 router 的原 404 `{error:'not found', path:'/mcp/'}`；query 忽略 |
| `Accept` | 必须同时含 `application/json` 与 `text/event-stream`，否则 `406` + `-32000`（SDK 传输层校验） |
| `Content-Type` | 必须 `application/json`，否则 `415` + `-32000` |
| body | 由 SDK 读；上限 **4 MiB**（SDK `requestBody` 层，先看 `content-length` 再读），超限 `413` + `-32000`；坏 JSON `400` + `-32700`；batch >100 → `400` + `-32600` |
| 成功响应 | `200` + `application/json`（JSON-RPC result/error）；**不返回** `Mcp-Session-Id`；纯通知（`notifications/*`）→ `202` 空体 |
| JSON-RPC 方法 | `initialize`（协议版本回显）/`tools/list`/`tools/call` 由 `createMcpServer` 处理；未知方法 → `200` + `error -32601` |
| 未知工具 | `200` + `result.isError:true` + 文本 `MCP error -32602: Tool <name> not found`（SDK 把工具错误包成内容，不是 JSON-RPC error） |
| 兜底异常 | **仅本层 `connect`/`handleRequest` 自身抛错**（SDK 之外，如通道被提前关闭）→ `500` + `-32603`（固定文案 `internal error`，不回显 `err.message`）；SDK 适配层内部异常由 `@hono/node-server` 自行结束响应（可能不是 JSON-RPC 体），本层只在 `headersSent` 后收尾、不二次写 |
| CORS | 不设任何 `access-control-*`；浏览器跨源预检必然失败（预期） |

三套 body 上限并存、各归各管：`/api/search` 64KB、控制台写接口 256KB、`/mcp` 4 MiB（SDK 自带，不复用/不修改前两个常量）。

### 18.3 为什么不复用控制台 CSRF

控制台写接口要求三条件（§17.3），而 MCP 客户端（DSH 侧的 `@modelcontextprotocol/client`）只发 `content-type`/`accept`/`sec-fetch-mode`，**不带** `Origin`、**不带** `X-Synaptex-Request`——套用 `guardWriteRequest` 会让 DSH 全部 403。MCP 的跨站风险由传输层自身挡住：`content-type: application/json`（否则 415）+ `Accept` 双值（否则 406）+ 不设任何 CORS 头（浏览器预检不过）；服务仍只 bind 回环（§17.1/S1）。控制台自己的写接口守卫不受影响，未改一行。

### 18.4 工具与快照

* **每请求一份**：`createMcpServer({ gateway: options.gateway, sections: options.index ?? NO_INDEX_SECTIONS, ...(answer ? { answer } : {}), ...(workspaceAnswer ? { workspaceAnswer } : {}) })`（`workspaceAnswer` 于 2026-12-16 加入，§24.8/§24.9）。
* 快照来源就是 router 收到的 `options`：`createHttpServer` 每请求调 `runtime.current()`（§15.6），因此热应用后下一个 `POST /mcp` 自动用新 `gateway`/`answer`/`index`，不存在「长生命周期 transport 抱住旧组件」的路径。
* `gateway` 与 stdio 同源：都是预包联邦的 `FederatedGateway`（关闭态即裸 gateway），语义与 `/api/search` 一致。
* `sections` 缺省用 `NO_INDEX_SECTIONS`（`getSections → null`，兼容旧构造参数；`synaptex_expand` 已不在 MCP 工具面，§24.8）。
* `answer` 是进程内同一个 `AnswerService`（`/api/answer` 的实现），**不 spawn 子进程、不 boot 独立 DSH 进程**；当时未装配时工具返回 `isError` + `answer backend 未配置…`（T6 口径；**2026-12-16 起** `synaptex_answer` 在 answer 后端缺失时按 DSH 不可用处理，回退 KB 命中 JSON，§24.8）。
* MCP 调用**不写** `retrieval_log`（与 stdio 一致，§18.6 M1）。

### 18.5 生命周期与并发

* `sessionIdGenerator: undefined`：无 session 校验、不签发 `Mcp-Session-Id`；SDK 对无 session 的 transport 有硬约束——**每请求必须新建**（复用第二次直接抛 `Stateless transport cannot be reused across requests`）。
* 每请求也新建 `McpServer`：`Protocol.connect` 对已连接实例抛 `Already connected`；等价构造实测约 0.18 ms（未对真实工厂单独计时），单用户场景可接受（不缓存 server 正是 stateless 的前提）。
* 清理：`res.once('close', cleanup)` 在 `connect` 之前注册，`cleanup` 内部 `let cleaned` 幂等，`void server.close().catch(() => undefined)`；请求结束即释放。
* 并发：两个并发 POST 各自独立 server/transport，零共享；实测两笔 `tools/call`（10/60 ms 交错）各回自己的结果、完成顺序正确。
* 关服：`doClose` 先 `server.close()` 等在途请求（与 `/api/answer` 同构），MCP 请求随响应结束自然回收，无 SSE/session/定时器残留 → `ServiceHandle.close()` 未改一行。

### 18.6 已知限制

| # | 限制 | 影响 / 处置 |
| :-- | :--- | :--- |
| M1 | MCP 调用不进 `retrieval_log`，`/api/stats` 与 Phase 3 会话页看不到 MCP 流量 | 与 stdio 现状一致；若要求统计另开任务（会动 E3 统计口径） |
| M2 | （历史 T6）无 index 时 `synaptex_expand` 的文案与「章节不存在」相同 | `NO_INDEX_SECTIONS` 保留兼容；2026-12-16 起 MCP 不再暴露 `synaptex_expand`（§24.8） |
| M3 | 未知工具是 `200 + isError:true`，不是 JSON-RPC error | SDK 行为（`McpServer` 把 `-32602` 包成工具错误内容）；客户端按 `isError` 判定即可 |
| M4 | 无 MCP 级超时 | 沿用 Node `requestTimeout=300s`；客户端默认请求超时 60 s（SDK 默认值），deep answer 可能客户端先超时 |
| M5 | 无 SSE 推送 / 无 session / 无鉴权 / 无工具级配额 | 本期只面向本机单客户端；后续阶段再评估 |
| M6 | 不是页面：无 CSP、无安全头、不设 CORS | 只服务协议客户端；浏览器侧由 415/406 + 无 CORS 挡住 |
| M7 | v2 客户端（2.2.0）默认 `mode:'legacy'` 不探测；显式 `mode:'auto'` 会先发 `server/discover` | 我们回 `-32601` 后客户端回落 `initialize`（实测通过）；`tests/mcp-http.test.ts` 用 v2 客户端锁全链路 |
| M8 | 请求兜底 `500 -32603` 是**防御分支**（正常不可达） | R-52：当前 SDK 适配层会自行结束其内部异常对应的响应（此时代码只收尾、不二次写），只有 `connect`/`handleRequest` 在 SDK 之外抛错才会走到本层 500；该分支已用只读注入探针验证（T6 审查），**无自动化用例**（伪造 req/res 与 SDK 内部实现耦合且易挂起，T9 裁决 D-T9-3：不补 CI 用例，记录于此） |

## 19. M2 T7 无 CLI 迁移（2026-12-08）

把用户面从 CLI 完全退出：包内不再提供 `synaptex` 可执行入口，服务入口收敛为 `node dist/src/server/main.js`（`npm run serve`）；旧命令只剩 5 个**内部维护命令**。用户面/内部面清单与逐命令迁移表见 §3.1。

### 19.1 命令集（8 → 5）

| 保留（内部维护，`node dist/src/cli.js <cmd>`） | 删除 |
| :--- | :--- |
| `index`、`search`、`answer`、`mcp`（stdio 内部兼容）、`dsh-check` | `init`、`start`、`check` |

* 退出码契约不变：未知/空命令 `2`、参数错 `2`、运行失败 `1`、成功 `0`；`USAGE` 与两处行内用法改为 `node dist/src/cli.js <命令>` 形态。
* `search`/`answer` 的参数解析与输出形状零改动（`tests/cli.test.ts` 与 `tests/federation-wiring.test.ts` 的解析失败用例继续锁定）。
* `init` 删除后，首次运行/缺 `config.json` 用内置默认配置；`check` 删除后自检落点为 `/settings` 概览 + `POST /api/settings/sources/test` + `POST /api/search` 抽检（同时消除 M1.4 遗留的第二份 OpenViking 健康探针）。
* `start` 删除后不存在第二个启动入口（§3.2.1）；`startService`/`waitForShutdownSignals`/`ServiceHandle` 仍由 `src/server/main.ts` 使用，导出面不变。
* `src/service/service.ts:210` 的 `config.json` 恢复提示同步改为「删除 `config.json` 后由内置默认配置重建（管理页保存会重新写入）」（D-3，Lead 授权 1 行）。

### 19.2 包面

* `package.json` 删 `bin`、`scripts.check`、`scripts.start`；保留 `build`/`test`/`serve`/`search`/`index`/`probe:cli`/`release:check`/`prepublishOnly`。
* `files` 白名单未动；`npm pack` 清单 **162 项 / ≈346173 B**（2026-12-09 P4 收口实测；P3 收口 158 项 / 321354 B、P2 收口 156 项 / 303496 B、T9 收口 154 项 / 278798 B、T7 收口 154 项 / 274329 B），含 `dist/src/server/main.js` 与 `dist/src/cli.js`、无 `.bin/`、无 `tray-host/`。
* `scripts/release.mjs` 的 12 项检查不变（`dist/src/cli.js` 仍要求存在，与 `bin` 无关）；`scripts/cli-probe.mjs` 不变（3 条探针全走内部 `search`）——由 `tests/package-surface.test.ts` 与 CI 负断言双重锁定。

### 19.3 门禁耦合

* CI 安装冒烟：干净目录安装 tgz → 断言服务入口存在、无 `.bin/synaptex` → 启动 → `/health` 200 → SIGTERM 退出 0 → 端口可重绑（§13）。
* `AGENTS.md` 门禁段补 `npm run serve` 与内部维护命令说明。
* 测试：`tests/server-cli-start.test.ts` → `tests/server-entry.test.ts`（1 例改指服务入口 + 端口释放断言，零删除）；新增 `tests/package-surface.test.ts`（**8 例**：无 `bin`/无 `check`·`start` scripts 且 `serve` 指向服务入口、`files` 白名单、包身份、README 零裸 CLI 命令（含句中）、README 扫描器自检、README 内部维护段、已删命令 exit 2 且不写数据目录、AGENTS 一致性）。

### 19.4 遗留（登记 T9 / 已知限制）

| # | 遗留 | 影响 / 处置 |
| :-- | :--- | :--- |
| T7-1 | CLI 三命令（`search`/`answer`/`mcp`）仍各走一套「loadConfig → openIndex → buildGateway → …」装配序列，与 `assembleComponents()` 并存（判定：不是第二套 bootstrap，但是第二套装配序列） | 收敛需把「渲染运行时 DSH profile」也提成共享步骤；登记 T9，现有 CLI 输出用例是回归网。**T9 裁决（D-T9-2）：记残余风险** —— 内部维护面、不 listen/不取单实例锁/不装路由、不进产品面；不在本阶段收敛（改 `src/cli.ts` 会扩大收口改动面） |
| T7-2 | `src/settings/sources.ts:295` 的 `EINDEX` 提示 | **已随 F1 关闭**（2026-12-08 改为「不要并行触发索引重建（管理页「重建索引」或内部 `node dist/src/cli.js index`）」）；保留本行仅为追溯 |
| T7-3 | 托盘宿主（T8）尚未交付，开发期仍需 `npm run serve` 手动启动 | **已由 T8 关闭**（2026-12-08，§20）；保留本行仅为追溯 |
| T7-4 | 历史章节（§10/§11/§14/§15）仍保留 M1 期 `synaptex xxx` 叙述 | 历史记录，不是当前操作指令；不改写历史。**T9 已回填** `docs/development-plan.md` §6.5/`CHANGELOG.md`（无 CLI 现状与 Phase 1 条目） |

## 20. M2 T8 原生 Windows 托盘宿主（2026-12-08）

用户面最终入口：`tray-host/` 四件套在当前用户会话里常驻一个托盘图标，启动/守护**唯一**的服务进程（`node dist/src/server/main.js`）。**0.2.0 起随 npm 包发布**（覆盖 T9 的 R-61：`files` 与 `release.mjs` 白名单包含 `tray-host`/`deploy`；已安装包由 `deploy/install.ps1` 创建托盘快捷方式；§13/§20.5）。实现约束：PowerShell **5.1**、UTF-8 with BOM（PS 5.1 对无 BOM 的中文脚本会按 ANSI 解码而解析失败）、`Set-StrictMode -Version 2.0`。

### 20.1 文件与职责

| 文件 | 职责 |
| :--- | :--- |
| `tray-host/synaptex-tray.ps1` | 入口脚本：日志（白名单/脱敏）、dataDir/端口/URL 解析、`Global\SynaptexTray` 单实例、启动服务子进程、五项菜单 + `NotifyIcon` + 1s `Forms.Timer` 状态机、退出/重启/崩溃恢复 |
| `tray-host/synaptex-tray.vbs` | `wscript` 隐藏启动（`sh.Run cmd, 0, False`，无控制台）；仅启动 ps1，不做任何文件/注册表/网络操作；**纯 ASCII**（WSH 按 ANSI 解码 `.vbs`） |
| `tray-host/install.ps1` | 当前用户启动文件夹自启：`-Enable` / `-Disable` / `-Status`（默认）；`-StartupDir` 仅测试/排障注入；**零注册表** |
| `tray-host/README.md` | 使用/交互/日志/自启/排障/安全边界/手工验收清单 |

### 20.2 启动、健康与单实例

```
wscript.exe tray-host\synaptex-tray.vbs
  └─ powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File tray-host\synaptex-tray.ps1
       ├─ 解析 dataDir / 端口 / URL（与 Node 同源）→ 初始化 <dataDir>\logs\tray.log
       ├─ Mutex Global\SynaptexTray：创建失败 → ERROR + MessageBox + exit 1（不降级 Local\）；已存在 → 开 /settings + exit 0
       ├─ 建 UI（菜单/图标/1s Timer）
       ├─ /health ≤2s 已通 → Attached（不启动子进程）
       └─ 否则 Start-Process node dist/src/server/main.js → Starting → tick 轮询 /health（≤30s）→ Running
```

* **端口/URL 同源**：`SYNAPTEX_PORT` → `<dataDir>/config.json#server.port` → 4318；就绪后以 `synaptex.lock#url` 为权威；host 含 `:` 时补方括号（IPv6）。
* **子进程**：`Start-Process node`（cwd=仓库根、隐藏窗口、`-PassThru`），stdout/stderr 重定向 `service.{out,err}.log`（每次启动/重启截断）；环境继承（`SYNAPTEX_HOME`/`SYNAPTEX_PORT` 自动透传）。
* **失败可见**：缺 node / 缺 `dist/src/server/main.js` / 端口被占用 → 日志 + 气泡；UI 建立前的致命错误另弹 `MessageBox`。

### 20.3 attach、退出、重启与崩溃

* **attach 只读托管（D-T8-2）**：启动前 `/health` 已通且不是本托盘子进程 → `Attached`：不启动、不接管、不 kill、不重启；「重启服务」菜单禁用并提示；退出只关托盘；连续 3 次 health 失败只 WARN + 一次气泡。
* **状态机**（1s tick，全部在 UI 线程，事件回调只置状态）：`Starting`（子进程退 → `Failed`；health ok → `Running`；30s 超时 → 强杀 → `Failed`）/ `Running`（`HasExited` → `Restarting`）/ `Attached` / `Restarting`（`Stop` 相位优雅停 → `Start` 相位起）/ `Quitting`（`Requested` → `Waiting` → `Cleanup` → 退出）/ `Failed`（等用户重启）。
* **退出序列**：`POST /api/shutdown`（JSON + `X-Synaptex-Request: 1`、**不带 Origin**；`HttpClient.SendAsync` 异步，不阻塞消息泵）→ 断言 202（非 202 WARN）→ 轮询子进程 `HasExited` ≤10s → 超时 `Stop-ServiceChildForced`（**CIM `Win32_Process.CommandLine` 必须含 `dist/src/server/main.js` 才 `Kill()`**；5s 未退 → `Stop-Process -Id` 兜底）→ 移除图标 → 释放自有 Mutex → 日志 `tray-exit` → `Application::Exit()`。
* **重启**：用户「重启服务」不计入崩溃计数，先优雅停再启；失败进 `Failed`。
* **崩溃恢复**：`service-exit-unexpected` → 退避 **1/2/5s**，60s 窗口内最多 **3** 次；超限 → `Failed` + 气泡提示（可手动重启）。
* **PID 复用防护**：只认 `Start-Process -PassThru` 的句柄；禁止按镜像名杀进程。

### 20.4 日志与安全边界

* **三份日志**：`<dataDir>/logs/tray.log`（托盘事件）、`service.out.log` / `service.err.log`（子进程输出）。`tray.log` 走**事件白名单 + 字段名白名单**（含 `key/token/secret/password/env/header/body` 的字段直接丢弃），值去 URL userinfo、去换行、≤200 字符；三份都不写密钥/请求头/响应体。
* **零注册表**：不写 `HKCU\...\Run`/`HKLM`；自启只写当前用户启动文件夹（`[Environment]::GetFolderPath('Startup')`）。
* **`-Disable` 三条件**：打印绝对路径 → 断言父目录 == 目标 Startup → 读回 `.lnk` 目标（`wscript.exe` + 本仓库 vbs）；任一不符**拒绝删除**、exit 1。`-StartupDir` 仅为测试注入，缺省仍走当前用户 Startup。
* **最小权限面**：`-ExecutionPolicy Bypass` 只作用于 VBS 启动的那个 PowerShell 进程；不请求提权。
* **可测试性**：`tests/tray-host.test.ts` 做静态契约与 PowerShell 解析（Linux CI 用 `pwsh`；无 PowerShell 则 skip）；托盘本身**不在 CI 执行**。

### 20.5 已知限制

| # | 限制 | 影响 / 处置 |
| :-- | :--- | :--- |
| T8-L1 | Windows-only（WinForms + `Global\` Mutex + WSH） | 非 Windows 平台不提供托盘；服务/CLI/测试仍跨平台 |
| T8-L2 | CI 不执行托盘；图标/点击/气泡/多显示器/DPI/专注助手需手工验收 | 自动化只覆盖静态契约与解析；`tray-host/README.md` 给 7 条手工清单 |
| T8-L3 | 无自定义图标（`SystemIcons.Application`） | 零二进制；后续可换 `.ico`。**T9 裁决：不做，记残余**（换图标需引入二进制资源与打包决策，收益不抵收口风险） |
| T8-L4 | 日志不轮转（`service.err.log` 承载访问日志，长会话可达 MB 级） | 每次启动截断。**T9 裁决：不做，记残余**（轮转策略与保留期需产品口径，D-T8-7 仍未定；当前长会话可接受） |
| T8-L5 | `tray-host/` 不在 npm 包内 | **已由 0.2.0（2026-12-21）覆盖**：`tray-host/` 与 `deploy/` 随 npm 包发布（§13/§20 开头）；R-61 仅保留为 T9 历史决定 |
| T8-L6 | attach 模式不重启外部服务 | 外部服务不可达只告警；用户需自行处理（不误杀） |
| T8-L7 | 多用户/终端服务会话下 `Global\` 命名对象的可见性未验证 | 当前定位单用户桌面；D-T8-4 明确不降级 `Local\` |

## 21. P2 OpenViking 记忆查询开关（2026-12-09）

把「OpenViking 插件的**查询**能力」做成管理页一个开关：**只写 `~/.openviking/ovcli.conf` 的 `plugin.dsh` 四键**，
采集（`enabled`/`autoCapture`）恒定、连接字段（`account`/`user`/`url`/`api_key`）只读不写。方案与裁决见
`.tmp/m2/reports/p2-plan.md`（D1–D9 全部采纳推荐值）。测试：`tests/openviking-memory.test.ts`（60）+
`tests/openviking-memory-api.test.ts`（29）+ `tests/openviking-memory-service.test.ts`（11）+ `tests/web-console-memory-page.test.ts`（11）+ `tests/openviking-memory-gaps.test.ts`（3）= **114**。

### 21.1 模块与职责

| 文件 | 职责 | 禁止 |
| :--- | :--- | :--- |
| `src/settings/openviking-memory.ts` | 路径解析（`confPath` > `OPENVIKING_CLI_CONFIG_FILE` > `~/.openviking/ovcli.conf`）、只读视图状态机、写事务（备份/原子写/读回校验/回滚）、恢复、白名单 diff、插件只读探测 | 自己 spawn/重启 DSH；创建缺失的配置文件/目录；写 `enabled`/`autoCapture`；回显文件内容或凭据 |
| `src/settings/index.ts` | barrel：类型 + `QUERY_KNOBS`/`READONLY_KNOBS`/`QUERY_ACCESS_VALUES` + `createOpenVikingMemory`/`resolveOvcliConfPath`/`formatDisplayPath`/`changedLeafPaths` | 放逻辑 |
| `src/server/routes-settings.ts` | P2-R8：`GET/HEAD` + `POST /api/settings/openviking-memory`；P2-R9：`POST …/restore`（CSRF 三条件、405、未知键/枚举 400） | 复制事务语义（全部交门面） |
| `src/server/console-types.ts` | `HttpConsoleDeps.openvikingMemory?`（可选依赖；缺省 → 503） | 让门面进 `overview`（保持 overview 键集不变） |
| `src/service/service.ts` | 装配 `createOpenVikingMemory({...options.openvikingMemory, log: info})`，放入 `consoleDeps` 与 `ServiceHandle`；**构造期零 IO** | 启动时读 `ovcli.conf` |
| `web/settings.html` / `web/console.js` | `#memory` 区块（kv/四键/采集只读/开关/备份/恢复/警告/错误）+ 应用与恢复交互 | 展示凭据；`innerHTML`/`eval`/Storage |

### 21.2 载体、层序与真值表

* 载体是**单个 JSON 文件**（插件只 `JSON.parse` 读取），`plugin` 是顶层键，`plugin.dsh` 是 per-harness 段；`plugin.dsh` 覆盖 `plugin`。
* 视图层序：`plugin.dsh[key]` > `plugin[key]` > **插件默认值**；`source` 随值返回（`plugin.dsh` / `plugin` / `default`）。
* 生效层序（插件侧，页面不假装计算）：`OPENVIKING_*` env > 工作区 `.openviking/config.json` > `plugin.dsh` > `plugin` >
  `ov.conf` legacy 段 > 默认。→ 视图是**文件层解析值**，`warnings` 固定说明这一点。
* **真值表**（D1）：

| 键 | 默认 | `on` | `off` |
| :--- | :-- | :-- | :-- |
| `mcpEnabled` | true | true | false |
| `autoRecall` | true | true | false |
| `noAutoInject` | false | false | true |
| `sessionHistoryPointer` | true | true | false |

* 派生 `queryAccess`：四键全等 on 列 → `on`；全等 off 列 → `off`；否则 `mixed`。
* **为什么 off 必须四键同关**：只关 `autoRecall` 时 profile 注入仍在（唯一门是 `noAutoInject`）；而 `mcpEnabled:false`
  卸载 MCP 工具后若 `sessionHistoryPointer` 仍为 true，指针会指引模型调用不存在的工具。
* **off 的真实副作用**：`mcpEnabled:false` 让插件在挂 MCP 工具与随包 skills **之前**返回 → 不挂 OpenViking 的 MCP 查询工具与
  skills；同时 `autoRecall:false` **停止自动召回**、`noAutoInject:true` **停止 profile 注入**、`sessionHistoryPointer:false`
  关掉会话历史指针。**采集与写入不受影响**：`enabled`/`autoCapture` 不在写入白名单里，且采集/提交钩子在 `return` 之前注册。

### 21.3 写事务、恢复与不可变保证

**apply 顺序**（不可变）：输入校验 → FIFO 串行 → 重读盘（缺失/不可读 `EUNAVAILABLE`；坏 JSON/形状非法 `ECONFLICT`）→
digest 乐观锁（`ECONFLICT`）→ 按真值表取目标四键 → 深拷贝合并 → **noop 判定**（`plugin.dsh` 四键均为布尔且等于目标 → 不写/不备份）
→ **写前白名单 diff**（`whitelistViolations(before, next)` 只允许 `plugin.dsh.<四键>`，否则 `EWRITE` 且**未写盘**）→
父目录防御（不创建）→ 备份 `<file>.bak-<UTC14>`（同秒 `-2`，`EBACKUP`）→ tmp+rename 原子写（`EWRITE`）→
**读回校验**（文本逐字 + 重新 `JSON.parse` 后：四键 == 目标、采集两键 == 写前基线）→ 失败回滚（`rolledBack:true|false`）。

**restore**：`name`（别名 `backup`）必须是当前配置文件 basename 的合法备份名 → `isStrictlyInside` → 备份须为 JSON 对象 →
当前文件缺失/不可读才拒绝（坏 JSON/形状允许被恢复覆盖）→ **采集守卫**：当前文件可读时，比较备份与当前的
`enabled`/`autoCapture`（`plugin.dsh` > `plugin` > 默认的有效值），不同则 `ERESTORE` 且不写盘 → 先备份当前态 →
逐字节写回备份原文（不重新序列化）→ 同样的读回校验/回滚。

**`enabled`/`autoCapture` 不可变（真实机制，三层）**：① 写入白名单常量只有四条 `plugin.dsh.<key>`，代码里不存在第二个写键点；
② **写前**全树 `changedLeafPaths` 断言（越界即中止、未写盘；`whitelistViolations` 是该断言的纯函数谓词，有独立单测）；
③ **写后读回**重新 `JSON.parse` 并断言四键 == 目标、采集两键 == 写前基线（不是拿同一份内存对象再 diff 一次）。
测试侧另有 A6/A7/A9 用例逐路径断言 `plugin.enabled/autoCapture` 与 `plugin.dsh.enabled/autoCapture` 写前写后不变、
未知键保留、字符串布尔不被归一，并在 canonical fixture 下做**整文件黄金文本**比对（D2：语义级零改动 + canonical 字节级）。

**并发边界**：乐观锁与原子写只覆盖**本进程内**事务；跨进程同时写时最后写入者胜出（旧值可从 `.bak-*` 恢复）。

### 21.4 API 与页面

| 方法与路径 | 成功 | 错误 |
| :--- | :--- | :--- |
| `GET/HEAD /api/settings/openviking-memory` | 200 `OpenVikingMemoryView`（`path/displayPath/pathSource/available/reason/exists/digest/sizeBytes/mtimeMs/plugin/knobs/readOnly/queryAccess/backups/warnings`） | 503 `EUNAVAILABLE`（依赖未装配）；405 + `allow: GET, POST` |
| `POST /api/settings/openviking-memory` | 200 `{applied,noop,queryAccess,changed,backupPath?,digest,restartRequired,view}` | 403 `EFORBIDDEN`；400 `EINVALID`+fields；409 `ECONFLICT`；503 `EUNAVAILABLE`；500 `EBACKUP`/`EWRITE`/`EINTERNAL` |
| `POST /api/settings/openviking-memory/restore` | 200 `{applied,noop,restoredFrom,backupPath,digest,restartRequired,view}` | 400 `EINVALID`/`ERESTORE`；409 `ECONFLICT`；503 `EUNAVAILABLE`；500 `EWRITE` |

* GET **永不 500**：缺失/不可读/坏 JSON/形状非法都映射成 `available:false + reason`（`missing`/`unreadable`/`invalid-json`/`invalid-shape`）。
* 错误体沿用控制台 `{error:{code,message,fields?}}`；未知异常固定 `internal server error`（不回显 message/栈）。
* 页面 `#memory`：显示插件安装（profile/版本，只读探测 `~/.dsh/profiles/*/package.json`）、`displayPath`（可复制）、四键与
  采集两键（只读，标注「采集恒定」）、`queryAccess`、备份下拉（最新在前）、应用/恢复（二次确认）、409/503 自定义提示、
  「需重启 DSH」提示。**控件禁用规则**：`available:true` → 全可用；`available:false` 且 `reason` 为 `invalid-json` /
  `invalid-shape`（文件存在但不可解析）→ **只启用「恢复」**（应用与 radio 禁用；恢复是唯一补救路径，采集守卫仍生效）；
  `missing` / `unreadable` → 全禁用。此外恢复在坏文件下会先备份坏字节，可再回退。

### 21.5 已知限制

1. **无浏览器自动化**：页面只做静态锁 + 真实 HTTP 200；点击流（应用/恢复/409 提示）需人工点验。
2. **跨进程写窗口**：见 §21.3「并发边界」；无跨进程锁。
3. **插件探测只认默认 DSH 根**（`~/.dsh`；可注入 `dshHome` 供测试/宿主），不读 `DSH_HOME`（内嵌 boot 会覆写该变量）。
4. **视图不是运行期真值**：env 与工作区 `.openviking/config.json` 可在文件层之上覆盖（尤其 `autoRecall`）。
5. **`off` 会连带隐藏 OpenViking 的 skills**（插件既定行为），页面与本文均已写明。

## 22. P3 索引重建进度/历史（2026-12-09）

重建仍是**同步**的 `POST /api/index/rebuild`（语义/响应/状态码不变）。P3 只加一条**旁路观测**：进程内状态机 +
一份派生历史文件 + 两条只读 GET + 管理页 1s 轮询。方案与裁决见 `.tmp/m2/reports/p3-plan.md`（D1–D7 全部采纳）。
测试：`tests/rebuild-monitor.test.ts`（49）+ `tests/rebuild-monitor-api.test.ts`（20）+
`tests/rebuild-monitor-service.test.ts`（10）+ `tests/rebuild-monitor-page.test.ts`（16）= **95**（开发）；
另有独立测试 `tests/rebuild-monitor-independent.test.ts`（**6**，真实 HTTP/monitor/坏历史 + `node:vm` 真跑轮询调度与变异自检），
P3 合计 **101**，全量 **1251 例 / 88 文件**。

### 22.1 模块与职责

| 文件 | 职责 | 禁止 |
| :--- | :--- | :--- |
| `src/settings/rebuild-monitor.ts` | 状态机（`begin/sourceStart/progress/sourceDone/sourceFailed/pruning/succeed/fail`）、`status()` 纯内存快照、`history(limit)` 读文件、`<dataDir>/index-history.json` 的读写与脱敏、`clampHistoryLimit` | 读 `index.db`；改重建结果/抛异常阻断重建；构造期读盘；写栈/请求头/配置值 |
| `src/index/build.ts`（+7） | 可选 `onPruneStart?`：**真实 prune 之前** `safeCall` 一次（`skipped-failures`/`skipped-requested` 不触发） | 改既有 `onProgress`/`onSource*` 语义 |
| `src/settings/sources.ts`（+63/−15） | 可选 `rebuildMonitor`；`rebuild()` 在「拿到互斥 → 开库 → rebuild → 收尾」之间驱动状态机；`onProgress` 先 monitor 后用户回调 | `EBUSY`/参数错误进状态机；改 POST 响应 |
| `src/server/routes-settings.ts` | 两条只读 `GET/HEAD`（`limit` 钳位；无需 CSRF）+ 405/503/500 映射 | 写接口语义；二次拼装响应 |
| `src/server/console-types.ts` | 可选窄接口 `HttpRebuildMonitor { status(); history(options?) }` | 把 `begin` 暴露给 HTTP 层 |
| `src/service/service.ts` | 构造 `createRebuildMonitor({ dataDir, ...注入 })` 并注入 sources 门面与 consoleDeps，暴露 `ServiceHandle.rebuildMonitor` | 启动时读历史文件 |
| `web/settings.html` / `web/console.js` | `#sources` 内两个小节（`#rebuild-status` / `#rebuild-history`）+ 1s 轮询 + 终态停止 | 假数据行；`innerHTML`/Storage/`console.*` |

### 22.2 状态机、phase 与并发

```
idle ──begin()──► running(phase=starting) ──sourceStart()──► running(building)
                        ▲                                        │ progress()/sourceDone()/sourceFailed()
                        │                                        ▼
                    (下一次 begin 重置)                    running(pruning) ──(真实 prune 前)
                                                                 │
                                          succeed(ok:true) ──► succeeded/finished   ok=true
                                          succeed(ok:false) ─► failed/finished      ok=false（partial）
                                          fail(err) ─────────► failed/failed        ok=null
```

* `phase ∈ {idle, starting, building, pruning, finished, failed}`；`state ∈ {idle, running, succeeded, failed}`。
* `status()` 返回**深拷贝**：`startedAt/finishedAt`（ISO）、`elapsedMs`（running 现算 `now-startedAt`；完成后用 `sources.rebuild()` 的同一值）、
  `sourceId/sourceCount/currentSource`、`progress {done,total,uri}`、`totals`（完成 source 的权威计数 + 当前 source 实时计数）、`errors`（≤3）。
* **并发**：`begin` 只在 `sources.rebuild()` **拿到互斥之后**调用；第二次请求在拿到互斥之前就 `EBUSY` → **不进状态机、不写历史**，
  页面看到的仍是第一次的 `running`。`running` 中再次 `begin`（正常不可达）返回**惰性 run**（全 no-op）+ 一行 error 日志。
* **永不抛**：所有 `run.*` 内部 try/catch（含日志通道），监控异常绝不影响重建结果。
  调用侧还有一层双保险（P3 返修 F6）：`sources.rebuild()` 把 `begin()` 放在 `try` 的**第一行**（注入的 monitor 抛错也走
  `catch/finally` 释放互斥，不会永久 `EBUSY`），并给 `succeed`/`fail` 各包一层本地 `try/catch`（只记一行日志、
  绝不把成功改写成 `failed`，也不替换原始 error）。
* `succeed` 用 `result.totals` **覆盖**实时累计（权威值）；`fail` 保留实时累计。

### 22.3 历史文件 `<dataDir>/index-history.json`

* 格式 `{ "version": 1, "entries": [ … ] }`（`serializeConfig`：2 空格 + 尾换行）；**新在前**、上限 **50** 条（`maxEntries` 可注入）、
  **不备份**（派生数据）；`historyPath` 必须严格位于 `dataDir` 下（否则构造期 `EINVALID`）。
* 单条：`startedAt/finishedAt/elapsedMs/outcome(ok|partial|failed)/sourceId/sourceCount/totals/prune(done|skipped-failures|skipped-requested|null)/prunedDocuments/errors`。
* **写**：读旧 → `[新, …旧].slice(0,50)` → `writeConfigAtomic`；失败只记 `lastHistoryError` + 一行 `[rebuild] history write failed`，
  **不抛**（best-effort，重建结果不受影响）；下次成功写清空。
* **读**（`history(limit)`，只读零写）：缺失 → 空 + `storage.exists:false` + **无 warning**；不可读/坏 JSON/结构不符/版本不符 → 空 + warning（仍是 200）；
  非法条目丢弃并计「跳过 N 条」；`finishedAt` 降序（稳定）；`limit` 钳位 1..50（缺省 20）。
* **脱敏**：URL userinfo `//u:p@` → `//***@`（单点实现 `src/settings/diff.ts#redactTextUserinfo`，monitor 与 `sources.ts` 共用，P3 返修 F7）、
  控制字符→空格、压缩空白、单条 ≤**300** 字符（超出加 `…`）、每条运行 ≤**5** 条、`sourceId` 截 **64**。
  **不写**栈/请求头/配置值/文件内容。
* **降级**：历史文件坏不影响重建与 `status`；`warnings` 里露 `历史写入失败：<errno>（重建结果不受影响）`。

### 22.4 API 与页面

| 方法与路径 | 成功 | 失败 |
| :--- | :--- | :--- |
| `GET/HEAD /api/index/rebuild/status` | 200 `RebuildStatusView`（12 键：`state/phase/ok/startedAt/finishedAt/elapsedMs/sourceId/sourceCount/currentSource/progress/totals/errors`） | 503 `EUNAVAILABLE`（依赖未装配）；405 + `allow: GET`；500 `EINTERNAL` 固定文案 |
| `GET/HEAD /api/index/rebuild/history?limit=` | 200 `RebuildHistoryView`（`items/total/limit/warnings/storage{path,maxEntries,exists}`）；`limit` 不合法不报错（钳位） | 同上 |

* 两条都是**只读**：不过 CSRF 守卫、无 CORS、`cache-control: no-store`、不触达 `sources.rebuild()`。
* 页面（`#sources` 内）：`#rebuild-status` 显示 状态+phase / 当前 source / `done/total` / 文档四计数 / 耗时 / 错误摘要（idle「未在重建」）；
  `#rebuild-history` **6 列**表格（完成时间（`toLocaleString` 本地时区）/耗时/结果/**范围**（`sourceId === null` → 「全部启用源（`sourceCount`）」，
  否则「单源：id」）/文档/失败摘要（首条常显 + 其余 ≤5 条 `<details>` 折叠）），空态「暂无重建记录」，
  上方注明「本表最多显示最近 20 条（服务端保留最近 50 次）」；`history.warnings`（坏历史/结构不符/跳过条目/上次写失败）
  渲染在 `#rebuild-history-warnings`，读取失败时清空旧行并显示「历史不可用：…」（不拿旧数据冒充当前）。
* **轮询**：点击「重建索引」后立即开始 **1000ms** 递归 `setTimeout` 轮询（请求不重叠）；**`POST` 在飞期间**
  （`web/console.js` 的 `rebuildRequestActive`）读到的 `succeeded`/`failed` 视为上一次的终态、**不停止轮询**
  （`shouldStopRebuildPolling`），`POST` 返回后同一状态才停并刷新历史；页面加载/刷新发现 `running` 自动接上轮询，
  `running` 期间禁用「重建索引」（`syncBusy()` 结束后重放）；`409 EBUSY` 只提示「已有重建在运行」并继续轮询；
  最多 240 次（≈240s）兜底停止；180s `AbortError` 后继续轮询到终态；停止用**代次锁**（`rebuildPollGeneration`）
  作废在飞 tick，避免「停止」与「续排」互相打架；失败只落本区块。

### 22.5 已知限制

1. **进程重启后 running 不保留**：状态机是纯内存，重启后 `status` 回到 `idle`（历史仍跨进程保留；不伪造上次运行）。
2. **历史写失败是 best-effort**：只记 `lastHistoryError` 与一行日志，`POST` 仍成功；该次运行可能缺一条历史。
3. **错误摘要上限**：状态视图 ≤3 条、历史 ≤5 条、单条 ≤300 字符（超出截断加 `…`）；完整文档级失败详情仍在重建响应的 `sources[].failed` 里。
4. **无取消/暂停/异步队列**：重建仍是同步 HTTP 调用（页面等待上限 180s），监控只观测、不能中断；重复点击得到 `EBUSY`。
5. **单实例内存口径**：同一 `dataDir` 多进程会各持一份状态机（互斥只在进程内），历史文件按最后写入者胜出。

## 23. P4 日志与备份导出（2026-12-09）

P4 把「日志只有 stdout/stderr、页面只显示路径、备份只能去文件夹翻」补成 **4 条只读路由 + `#logs` 面板**：
全部 `GET/HEAD`、**无需 CSRF**、不写 `dataDir`、不加依赖、不改 `index.db` schema。方案与裁决见
`.tmp/m2/reports/p4-plan.md`（D1–D6、O1–O6 全部采纳）。
测试：P4 六个文件 **183** 例（`log-buffer` 33 / `diagnostics` 51 / `logs-api` 24 / `settings-export-api` 43 /
`logs-service` 12 / `web-console-logs-page` 20）+ 独立测试 `tests/p4-independent.test.ts` **11** 例 = **194**；
全量 **1445 例 / 95 文件**。

### 23.1 模块与职责

| 文件 | 职责 | 禁止 |
| :--- | :--- | :--- |
| `src/service/log-buffer.ts` | 纯内存环（500 条 / 256KB / 单条 300）、`redactLogText`（userinfo→`sk-`→`key=value`→`Authorization` 整段→控制字符→折叠→截断）、`teeLog`、`clampLogLimit`、深拷贝 `snapshot` | 写盘/建目录；缓冲异常影响原 logger；采集栈/请求头/配置值 |
| `src/service/diagnostics.ts` | 只读门面：`logs`（缓冲 + 3 文件元信息）、`fileLog`（有界尾部）、`exportConfig`（`deepRedact` + `serializeConfig`）、`backups`/`backupFile`（列表/原样字节）+ 极窄 `DiagnosticsFs` | `mkdir`/写/删；跟随父目录符号链接；把外部路径当内部 |
| `src/service/service.ts` | `startService` 在 `info/error` 定义处建缓冲并 tee（**唯一接线点**），再建 `createDiagnostics`；`consoleDeps.logs`、`ServiceHandle.logs` | 重建缓冲（热应用不重建）；第二套装配 |
| `src/server/routes-console.ts` | R15 `GET/HEAD /api/logs`（`source=buffer|file`） | 写/CSRF；改既有 overview/sessions/shutdown |
| `src/server/routes-settings.ts` | R16-R18：`/api/settings/export`、`/api/settings/backups`、`.../backups/download` | 写事务；改 R1-R7 语义 |
| `src/server/console-types.ts` | `HttpLogs`（logs/fileLog/exportConfig/backups/backupFile）+ `settings.snapshot` 可选 `text/raw` + `settings.listBackups?` | 运行期 import（纯类型） |
| `web/settings.html` / `console.js` / `console.css` | `#logs` 面板（缓冲尾部/托盘 3 文件/配置导出/备份列表）+ `#status` 入口；两路独立错误态；`<a download>` 直连 | `innerHTML`/`eval`/Storage/Blob；把日志预渲染进 HTML |

### 23.2 环形缓冲（`log-buffer.ts`）

* **常量**：`LOG_BUFFER_MAX_ENTRIES=500`、`LOG_BUFFER_MAX_BYTES=256KiB`、`LOG_ENTRY_OVERHEAD_BYTES=32`、
  `LOG_LINE_CHARS=300`、`LOG_VIEW_LIMIT_DEFAULT/MAX=200`、`LOG_VIEW_MAX_BYTES=64KiB`。
* **入队**：`redactLogText` → ISO `at` → push → 字节计账（message UTF-8 + 32/条）；超条数/字节即 `shift()` 最旧并 `dropped += 1`，
  **至少保留 1 条**（即使注入的 `maxBytes` 比单条还小）。
* **`snapshot(limit)`**：钳位（number/数字串；`0/负数/abc/空/缺省 → 200`，`>200 → 200`）；从尾部取，逐条累计
  `JSON.stringify(entry)` + **数组括号/逗号**（`used=2` 起，每条 +1 逗号），超 64KiB 即停；反转为时间升序；
  返回**深拷贝**且**纯读**；`truncated = dropped>0 || lines.length<total`。
* **脱敏顺序强制**：`diff.ts#redactTextUserinfo`（`//u:p@` → `//***@`）→ `sk-[A-Za-z0-9_-]{6,}` → `key=value`/JSON 键
  （`api_key|apikey|secret|token|password|passwd|credential`）→ `authorization`/`proxy-authorization` **整段值**（含 Basic/Digest/短 Bearer）
  → 控制字符→空格 → 折叠空白 → ≤300 + `…` → 空串 `（空行）`；`Error` 只取 `message`，**不采集栈**。
* **`teeLog`**：先写缓冲（**包 try/catch**），再**原样**调用 sink（不包 catch）→ 缓冲异常不影响原 logger，原 logger 抛错照常上抛；
  `level` 恒等于调用通道（不是严重度）。
* **旁路**：HTTP 访问日志、`router.ts` 请求级 500、`http.ts` 快照降级、MCP 内部错误、DSH boot 诊断**不经** `info/error`，不进缓冲。

### 23.3 诊断门面与文件尾部（`diagnostics.ts`）

* **`DiagnosticsFs`**（只读极窄）：`readdir`/`lstat`（`isFile/isDirectory/isSymbolicLink/size`）/`realpath`/`openTail`（`size` + 有界 `read` + `close`）/
  `readFile(file,maxBytes?)`（有界，最多 `maxBytes+1`）/`statFile`；默认实现 `node:fs`，测试可注入。
* **构造期零 IO**：只做 `path.resolve`/`join`；日志目录锚定在**首个请求**做：
  `realRoot = realpath(dataDir)`（不可解析 → 拒绝文件读取）、`realLogs = realpath(<dataDir>/logs)`，要求
  `realLogs === join(realRoot,'logs')` 且严格位于 `realRoot` 下；`logs/` 是符号链接/junction/非目录 → 一律不可用，**不 readdir/lstat/open**。
* **文件尾部**：固定 3 名 `tray.log`/`service.out.log`/`service.err.log`（白名单 + `basename` + `isStrictlyInside`）；
  打开用 `O_RDONLY|O_NOFOLLOW`（Windows 无该常量按 0），`fstat` 复核 `isFile`；打开后再用 `realpath` 以 `realRoot` 为根复核父目录/文件；
  只读最后 **64KiB**、丢第一处换行前的半行/半字符、`\r?\n` 分行、空行丢弃、`redactLogText` 清洗、**取最新 200 行**再按 `limit` 截尾，
  最后按 `lines` JSON 预算（含括号/逗号）裁到 ≤64KiB；不存在 → **200 + `exists:false`**（不创建）；非普通文件/打不开 → 200 + warning；
  读取失败 → 200 + warning（诊断面不 500）。
* **配置导出**：从 `settings.snapshot()` 取 `{exists,invalid,raw}`；`exists:false`/JSON 语法错（`invalid.path===''`）/无 `raw` → 503；
  字段级 invalid 不阻断；`deepRedact`（`Object.create(null)`，敏感键与 `memoryTools[].headers/env` 整块 `'***'`，字符串 `redactUrlUserinfo`，
  深度 ≤64、`WeakSet` 环检测，超限/环 → 400）→ `serializeConfig`（2 空格 + 尾换行）→ >1MiB → 400；**不落盘**。
* **备份**：`backups(list)` 只输 `{name,createdAt,size}`（`createdAt` 优先解析文件名 `.bak-<UTC14>[-n]` 的时分秒，非法/解析失败回落 mtime；
  倒序、≤200、过滤不安全名）；`backupFile` 三重守卫（basename/无 `..`/名单成员相等 + `isStrictlyInside`）+ `lstat.isFile` + 0 字节 → 400，
  `readFile(file, 1MiB)` 有界读 + 读后复核 → `bytes` **原样返回**（`Buffer.equals` 字节保真）。

### 23.4 HTTP 契约（只读）

| # | 方法与路径 | 成功 | 失败 |
| :-- | :--- | :--- | :--- |
| R15 | `GET/HEAD /api/logs` | 200 `{source,lines,limit,total,dropped,truncated,files,warnings}`（8 键；`source=buffer` 时 `lines[{at,level,message}]`，`files[{name,exists,sizeBytes}]`；`source=file` 时 `lines:string[]`） | 400 `EINVALID`（`source` 非 buffer/file、`name` 缺/非白名单/穿越）/ 405 `EMETHOD`+`allow: GET` / 503 缺 console 或 `logs` / 500 `EINTERNAL` 固定文案 |
| R16 | `GET/HEAD /api/settings/export?what=config` | 200 裸文本（`serializeConfig(deepRedact(raw))`）+ `content-type: application/json; charset=utf-8` + `content-length` + `no-store` + `content-disposition: attachment; filename="config.json"` + `nosniff` | 400 `EINVALID`（非法/重复 `what`、>1MiB）/ 405 / 503（缺依赖、无 `raw`、`exists:false`、JSON 语法错）/ 500 |
| R17 | `GET/HEAD /api/settings/backups` | 200 **裸数组** `[{name,createdAt,size}]`（3 键/项，倒序、≤200、空 `[]`、无 path/内容） | 405 / 503（缺 `listBackups`） |
| R18 | `GET/HEAD /api/settings/backups/download?name=` | 200 原样字节 + `attachment; filename="<name>"` + `nosniff` + `no-store` + `content-length`（HEAD 同长无 body） | 400 `EINVALID`（缺/穿越/名单外/非普通/0 字节/>1MiB）/ 405 / 503（缺依赖/读失败） |

* 4 条都在写守卫**之前** return，**不需要 CSRF**；无 CORS；`cache-control: no-store`；未知 query 忽略。
* `/api/settings/backups` 是控制台唯一的**裸数组**成功体（`docs/web-console-design.md` §5 已注明），其余路由仍用对象信封。
* `POST /api/index/rebuild` 响应 11 键/状态码**逐字不变**；既有 14 条路由与 `/nope` 404 形状零回归。

### 23.5 页面（`#logs`）

* `web/settings.html`：`#logs` 面板（保留 `#logs-kv` 4 条路径）——来源提示、`#logs-refresh`、`#logs-meta`、`#logs-lines`（`<time>` + level 徽标 + `<code>`）、
  `#logs-empty`/`#logs-error`、托盘文件表 `#logs-file-rows` + `#logs-file-tail` + `#logs-file-note`、`#logs-export`（静态 `<a download>`）、
  备份表 `#logs-backup-rows` + `#logs-backups-empty` + `#logs-backups-error`、`#logs-warnings`；`#status` 有 `<a href="#logs">`。
* `web/console.js`：`state.logs/backups/logTail`；`renderLogPanel/renderLogFileRows/renderLogTail/renderBackupRows` 全走 `textContent`/`createElement`；
  `mergeBlockError`（`null` 保持、成功只清自己、失败写自己）+ `shouldShowEmpty`（成功且 0 条才显示空态）→ **两个错误态互不清除**；
  失败清对应旧内容（含 `logTail`）；`formatBytes` 负数/NaN/Infinity → `—`；下载只 `<a>`（`encodeURIComponent`），不过 `api()`。
* 页面无 `innerHTML`/`eval`/Storage/Blob；CSP 不变（`<a download>` 同源导航）。

### 23.6 已知限制

1. **旁路日志不进缓冲**（HTTP 访问日志/请求级 500/快照降级/MCP 内部/DSH boot）——用户查「这次 500」可能看不到，页面已注明。
2. **`level` 是写入通道不是严重度**：`[answer] …` 走 `error` 通道，页面显示 error 徽标但语义是通道。
3. **托盘日志每次启动截断**：`service.{out,err}.log` 只保留本次进程输出；尾部读取如实返回 `sizeBytes`/`truncated`。
4. **备份下载为原样字节**：可能含 `memoryTools[].headers/env` 凭据；仅本机回环、无 CORS、名单守卫，页面提示勿外发；不含 `secrets/llm.bin`。
5. **无浏览器自动化**：页面静态锁 + 真实 HTTP；点击流（刷新/查看尾部/导出/备份下载/错误态）需人工点验。
6. **竞态残余**：日志侧 `lstat→open→realpath` 与备份下载 `lstat→statFile→readFile` 之间仍有极小窗口；日志已用根锚定 + `O_NOFOLLOW` 收窄，备份未做 realpath 锚（P4-C F5，本机单用户信任边界）。
7. **不做**：配置导入、`<dataDir>` 整包备份/回滚（design `:202` 标「（后续）」）、日志轮转/级别配置/远程上报；记 backlog。
8. **POSIX 权限**：备份/导出未在 Windows 之外实测 `0o600`；`deepRedact` 对 `Date/Buffer/undefined` 宿主注入形态不特殊处理（生产 raw 来自 JSON）。

## 24. 工作区代码增强与 `synaptex_answer` 一站解答（2026-12-16）

> 设计依据：[workspace-code-answer-plan.md](workspace-code-answer-plan.md)（§3 决策与 §13 契约冻结；截至本文落盘该文件仍在工作区未入库，随待提交清单由 Lead 裁决）。实现：T1–T7 + 第二轮 R1–R6 修复/补测、R7 文档同步、R8 冒烟/门禁；**未 commit/push、未 bump 版本号（仍 `0.1.0`）**。
> 测试与门禁（2026-12-16 实测）：`npm test` **1587 tests / 1586 pass / 0 fail / 1 skipped**（109 个测试文件，较基线 1566 +21 用例）；`npm run build` exit 0；`node scripts/cli-probe.mjs --self-test` → `SELFTEST OK`；`node scripts/release.mjs --check --skip-build` exit 0（9 PASS / 2 WARN / 1 SKIP；WARN = Unreleased 未折段 + git dirty）；`git diff --check` 干净。真实 CodeGraph 手工冒烟证据：`.tmp/workspace-code-answer/smoke-report.md`（不纳入自动门禁）。

### 24.1 范围与决策（冻结契约落地）

| 主题 | 决策 | 落点 |
| :--- | :--- | :--- |
| 对外 MCP 工具面 | **只保留 `synaptex_answer`**；`synaptex_search`/`synaptex_expand` 从 MCP 撤下（HTTP `/api/search`、`/api/section`、`/api/answer` 与内嵌 DSH 内部 KB 工具保留，契约不变） | `src/mcp.ts`；§24.8 |
| `synaptex_answer` 输入 | `query` 必填；新增非必填 `workspace`（项目根绝对路径，须存在且为目录）；保留 `topK/mode/project/scopes`，带 `workspace` 时 `mode/project/scopes` 被忽略 | `src/mcp.ts`；§24.8 |
| 正常输出 | 纯文本最终答案正文（单 text block；可含 Markdown；带 `workspace` 时代码引用内联在正文，如 `src/gateway.ts:60-80`）；不返回 KB `results`/citations/代码结果数组/工具过程/DSH 字段 | §24.7/§24.8 |
| 唯一回退 | 内嵌 DSH 不可用/未产出答案 → KB 命中 JSON（沿用原 `synaptex_search` 形状；不含 DSH 提示/代码结果/`toolRefs`/`federation`） | §24.8 |
| 工作区 → 组映射 | 独立文件 `<dataDir>/workspaces.json`（不进 `config.json`、不参与导出/备份）；组 = 现有 source `id`；路径段最长前缀；设置页维护 | §24.2/§24.3 |
| KB 范围 | 组命中 = 组 source + 启用的 global source；未命中 = 不查 KB；忽略调用方 `project/scopes` | §24.4 |
| 代码读取 | 真实 `codegraph` CLI + 工作区索引自动检测；仅内存正向缓存；过期先 `sync`，失败回退 grep；**永不 `init`** | §24.5 |
| 内嵌 DSH 流程 | 带 `workspace` 统一走 DSH 带工具流程；KB 种子/空/低分/degraded/partial 不提前弃权；请求级固定预算 + 单一 55s deadline | §24.7 |
| 兼容 | HTTP `/api/answer` 及既有 HTTP 接口/页面不回归；不传 `workspace` 的 fast/deep/auto 行为保留（仅 MCP 输出层转纯文本） | `tests/answer.test.ts`、`tests/mcp.test.ts`、`tests/http*.test.ts` |

### 24.2 `workspaces.json` 存储与匹配

* **文件**：`<dataDir>/workspaces.json`，结构 `{version:1, workspaces:[{path, group}]}`（canonical 序列化 2 空格缩进 + 尾换行，与 `config.json` 同口径）。文件不存在视为空映射；**不写入 `config.json`**，不参与配置导出/备份（`GET /api/settings/export` 与 `/api/settings/backups` 不含它）。
* **保存校验**（`src/workspace/store.ts` `validateWorkspaces`/`WorkspacesStore.save`，门面 `src/workspace/settings.ts`）：
  * `path` 非空字符串、平台语义下绝对路径；保存前词法规范化：trim → 平台绝对校验 → `path.resolve` → 去尾部分隔符（根路径保留分隔符）；**不做 symlink 解析**；保存不要求目录当前存在；
  * 规范化后重复路径拒绝（Windows 比较不区分大小写、POSIX 区分大小写）；
  * `group` 必须存在于当前 `resolveSources(config)` 的 source id（只判存在性，不判 enabled）；保存时实时用 `settings.config()` 校验；
  * 请求体顶层只允许 `workspaces`、`expectedDigest`；条目只允许 `path`、`group`；`expectedDigest` 必填且为 16 位小写 hex（sha256 前 16 hex，与现有设置接口 `digestOf` 同口径）；未知顶层键/形状错 → 400 `EINVALID` + `fields[]`（字段路径 `workspaces[i].path|group`、`expectedDigest` 等）；
  * `expectedDigest` 与当前文件原文摘要不一致 → 409 `ECONFLICT`（`fields:[{path:'expectedDigest'}]`）；
  * 写盘：同目录临时文件 + rename 原子写（复用 `writeConfigAtomic`）；失败清理临时文件、原文件不变；不备份；写入 `<dataDir>` 之外被拒绝。
* **读取**（`readWorkspacesDocument`）：文件不存在 → 空映射 + `digestOf('')`（`e3b0c44298fc1c14`）；非法 JSON / 非对象 / `version!==1` / `workspaces` 非数组 → 空列表 + warning（`view` 仍返回 `{version:1, workspaces:[], digest}`，digest 对原文计算；`readWorkspacesDocument` 内部保留原文摘要）；非法条目（非对象、空/非绝对 path、空 group、重复路径）跳过 + warning；读失败（非 ENOENT，如 EACCES）→ `SettingsError{code:'EUNAVAILABLE'}` → HTTP 503。
* **匹配**（`matchWorkspaceMapping` / `WorkspacesStore.resolve`）：工作区路径等于或位于映射路径之下即命中，按**路径段**取最长前缀（`D:\GitHub\mlbb` 不匹配 `D:\GitHub\mlbb2`）；一个工作区只取一个组；不做 symlink 解析；映射引用的 group 在当前 `sources` 中不存在（source 已删除）→ 运行期视为未映射并记录警告（日志 `工作区映射引用的组不存在`），设置页视图仍展示待用户修正。
* **视图/接口** `WorkspacesView = {version:1, workspaces:[{path,group}], digest}`；GET/HEAD 不写盘、不建目录；构造期零 IO；`WorkspacesStore` 经 `WorkspaceRuntime` 与设置门面共享同一实例（热应用后仍读同一文件）。

### 24.3 设置 API 与页面

| 方法 / 路径 | 请求 | 成功 / 失败 |
| :--- | :--- | :--- |
| `GET`/`HEAD /api/settings/workspaces` | — | 200 `{version, workspaces, digest}`；读失败非 ENOENT → 503 `EUNAVAILABLE`；缺 console/`workspaces` 门面 → 503；方法不符 → 405 `EMETHOD` + `allow: GET, PUT`；无需 CSRF |
| `PUT /api/settings/workspaces` | `{workspaces:[{path,group}], expectedDigest}`（白名单校验见 §24.2） | 200 同 GET 最新视图（原子写） ；400 `EINVALID`+fields / 409 `ECONFLICT` / 403 CSRF（`guardWriteRequest` 三条件，失败不读 body）/ 405 / 503 |

* 路由落点：`src/server/routes-settings.ts`（`SETTINGS_PATHS` 白名单 + `handleWorkspaces` + `parseWorkspacesSaveBody` 形状校验），`HttpConsoleDeps.workspaces?: WorkspacesSettings`（可选字段，缺省 503 `EUNAVAILABLE`，避免破坏既有假 deps 测试）；错误体沿用 `{error:{code,message,fields?}}`。
* **设置页**（`web/settings.html` / `web/console.js` / `web/console.css`）：新增 `#workspaces` 分区（`data-tab="workspaces"`、`role="tabpanel"`），插在 `#sources` 之后成为第 3 个分区；设置弹框共 **7 个分区**（`status → llm → sources → workspaces → memory → logs → mcp`），URL `#workspaces` 可直达。
  * 表格列 `路径` / `组`；组下拉来自 `GET /api/settings/sources` 当前 source 列表（不新增组接口）；缺失的组显示为 `xxx（源不存在）` 供修正；支持新增行、删除行、编辑、刷新、保存；行字段 `data-field="workspaces[i].path|group"` 与服务端 400 `fields[].path` 对应；
  * 前端函数（`web/console.js`）：`workspaceError`、`workspaceSourceIds`、`workspaceRowsFromView`、`blankWorkspace`、`workspaceRow`、`renderWorkspaceRows`、`renderWorkspaces`、`onWorkspacesAdd`、`loadWorkspaces`、`workspacesSaveBody`、`onWorkspacesSave`、`onWorkspacesRefresh`；`refreshAll()` 以独立错误块拉取映射（失败只落本区块，不清空其它区块）；保存成功更新 digest/rows 并提示；409 提示后重新 `loadWorkspaces()` 刷新为最新内容；400 通过 `showRequestError` 定位字段；
  * 页面安全约束：DOM 只用 `createElement`/`textContent` 等安全 API，无 `innerHTML`/`eval`/Storage/Blob；`web/settings.html` 为静态壳，不预渲染路径/组；保存不做 CodeGraph 检测（检测在首次使用该工作区的请求中进行）；保存不要求目录存在；
  * 测试：`tests/web-console-tabs.test.ts`（7 分区/顺序/ARIA/`hidden`/MCP 工具表仅 `synaptex_answer`）、`tests/web-console-workspaces-page.test.ts`（`node:vm` 假 DOM/api 行为级：load、保存成功 body 含 trim 后路径与 `expectedDigest`、409 重新拉取、400 字段级错误）、`tests/workspace-settings-api.test.ts`、`tests/workspace-export-backup.test.ts`。

### 24.4 内部 KB 范围 `workspaceScope`

* `src/types.ts`：`SearchContext.workspaceScope?: {sourceIds: readonly string[]; includeGlobal: boolean}`（**仅内部**；HTTP/MCP 入参不接受该字段，`/api/search`、`/api/answer`、`/api/section` 语义不变）。
* `src/gateway.ts`：`workspaceScope` 存在时走 `eligibleSourcesForWorkspace(sourceIds, includeGlobal)`：只取 `enabled !== false` 的 source，满足 `id ∈ sourceIds` 或 `(includeGlobal && scope === 'global')`，同一 source 只计一次；**不回退**到其它 project source；无合格 source → 返回 `{query, results: [], latencyMs, degraded:false}`（不报错、不泄漏其它组）。字段缺省时保持既有 `eligibleSources(project, scopes)`、单/多 source 输出形状逐字不变。
* 组命中时 `src/answer/workspace.ts` 构造 `kbContext = { workspaceScope: { sourceIds: [group], includeGlobal: true }, federation: false }`；`FederatedGateway` 原样透传 context（`tests/federation-wiring.test.ts` 覆盖）。source 被 disabled 时该 source 不参与但启用 global 仍参与；source 被删除 → 未映射（不查 KB）。

### 24.5 CodeGraph 检测、缓存、新鲜度与回退

* **CLI 定位**（`src/workspace/detect.ts` `locateCodeGraphCli`）：`SYNAPTEX_CODEGRAPH_PATH` 非空优先（`.js/.cjs/.mjs` 用 `process.execPath` + 文件，其它直接执行）；否则 Windows 在 PATH 目录 + `%APPDATA%\npm` + `npm_config_prefix` 下扫描 `node_modules`（`@colbymchenry/codegraph`、`codegraph` 及名称含 `codegraph` 的包）：平台包 `@colbymchenry/codegraph-win32-<arch>` 的 `node.exe` + `lib/dist/bin/codegraph.js`、包根 `lib/dist/bin/codegraph.js`、`npm-shim.js`、`.cmd/.ps1` 文本中的 JS 入口、`.exe/.com` 兜底；**不经 `cmd.exe`**；非 Windows 用 PATH 中 `codegraph`。构造期零 IO，找不到 CLI → 不可用且不缓存（下次重检）。
* **检测/新鲜度**：`codegraph status --json <workspace>`（`DEFAULT_STATUS_TIMEOUT_MS = 5000`）需 exit 0、输出可解析为 JSON 对象、`initialized === true`；`isCodeGraphIndexStale(status)` 过期条件（冻结 §6.3）：`pendingChanges.added|modified|removed` 任一 `> 0`，或 `index.reindexRecommended === true`，或 `index.state` 存在（**含空串**）且 `!== 'complete'`（D1 口径：`typeof index.state === 'string' && index.state !== 'complete'`）。过期执行 `codegraph sync <workspace>`（`DEFAULT_SYNC_TIMEOUT_MS = 20000`），exit 0 才可用；**永不调用 `init`**。
* **缓存**（`CodeGraphDetectorImpl`）：仅内存 Map，key = 规范化工作区路径（Windows 折叠小写）；**只缓存可用**（`{available:true, cliVersion?, indexState?, checkedAt}`）；不可用不缓存；同一 key 的并发检测/`ensureFresh` 单飞合并（in-flight Map）；`ensureFresh(workspace, budgetMs?)` 每次带 workspace 请求进入代码阶段前执行 status（已缓存可用也执行），必要时 sync；`budgetMs` 限制本次 status/sync 超时（`min(默认超时, 剩余预算)`），预算耗尽则不启动 status/sync 直接不可用；`detect(workspace)` = `ensureFresh`；`invalidate(workspace, reason?)` 删除缓存并记日志；不可用/失败日志 `[codegraph] ... unavailable: ...` 不返回给调用方。状态字段 `lastError` 仅用于诊断。
* **回退**：检测失败/不可用/`sync` 失败 → 本次按不可用处理（不注册 `codegraph_*`；DSH 只用 `code_grep`）；已注册的 CodeGraph 工具调用失败（CLI 非零/超时/坏 JSON/参数通过后的执行失败）→ `detector.invalidate` 清缓存、工具返回 `CODE_TOOL_ERROR`，DSH 可改用 grep；参数校验失败不清缓存（CR-8）；下一次带 workspace 请求重新检测。检测/status/sync 的固定超时与预算见 §24.7。

### 24.6 代码工具契约（内嵌 DSH 内部工具，不暴露为 MCP）

后端：`src/workspace/codegraph.ts`（`CodeGraphBackend`）、`src/workspace/grep.ts`（`GrepBackend`）；注册：`src/workspace/tools.ts`（`registerCodeTools`）；参数由 DSH 生成，Synaptex 不从 KB 文本猜参数。

| 工具 | 参数（`src/workspace/tools.ts` schema） | 返回 / 限制 |
| :--- | :--- | :--- |
| `codegraph_search` | `query`（1..500 字符，必填，不能以 `-` 开头）、`limit`（1..20，缺省 8，越界钳位） | JSON 字符串 `{results:[{name,kind,file,line,endLine,qualifiedName?,signature?}], truncated}`；不返回源码；包装 `codegraph query -j -p <workspace> --limit <n> <query>`；剔除 `Results truncated at ...` 提示行后取 JSON 数组，`truncated` = 仅提示行（整行匹配）或解析条数 > limit（裁剪到 limit） |
| `codegraph_read` | `symbol?`、`file?`（至少一个；同给表示在该文件消歧）；`offset`（1..1000000，缺省 1）、`limit`（1..200，缺省 80）仅可用于只给 `file` 的模式；`file` 必须是 workspace 内相对路径（拒绝绝对路径、盘符、`..` 逃逸、NUL） | 文本（源码/调用关系）；包装 `codegraph node -p <workspace> [name] [-f file] [--offset --limit]`；总长 ≤ 8000 字符，超出截断并追加 `\n...[truncated]`（`READ_OUTPUT_MAX_CHARS`/`READ_TRUNCATION_MARKER`） |
| `code_grep` | `pattern`（非空、字面量、大小写敏感，必填）、`path?`（workspace 内相对路径，缺省整个 workspace；拒绝绝对/`..` 逃逸/NUL）、`limit`（1..200，缺省 30）、`contextLines`（0..10，缺省 2） | JSON 字符串 `{matches:[{file,line,text,context:[{line,text}]}], truncated}`；`context` 为匹配行前后各最多 `contextLines` 行（不含匹配行）；后端固定顺序 `rg` →（workspace 是 git 仓库时）`git grep` → 内置 Node 扫描；某后端成功（含 0 匹配）即返回；**`git grep` 仅覆盖已跟踪文件（无 `rg` 时未跟踪文件不命中）**；内置扫描跳过 `.git`/`node_modules`/`.codegraph`/`dist`/`build`（任意深度）、符号链接、二进制（前 8KB 含 NUL）、> 1MiB 文件 |

* **失败归一**：工具失败（超时、CLI 错误、输出不可解析、路径非法等）一律返回 JSON 字符串 `{"error":"CODE_TOOL_ERROR","message":"..."}`，**不向 DSH 抛异常**；预算超限返回 `{"error":"BUDGET_EXCEEDED","reason":"...","instruction":"不要再调用工具；立刻用已获得内容输出最终答案正文。"}`。
* **注册条件**：`codegraph_search`/`codegraph_read` 仅 `codeGraphAvailable && codeGraphBackend` 时注册；`code_grep` 始终注册（workspace 有效即有此工具）；工具由当前请求 `workspace` 闭包绑定，参数 schema **不含** `workspace`。
* **超时/预算**：单工具 `WORKSPACE_TOOL_TIMEOUT_MS = 8000`（外层 `withToolTimeout` 兜底）；`grep` 后端内另有统一 deadline（`timeoutMs` 默认 8000，剩余预算不足即返回失败、不再启动下一后端）；预算计数由 `ToolState`（`src/answer/tool-state.ts`）管理：`allowCodegraphSearch`/`allowCodegraphRead`/`allowCodeGrep` 共用总调用上限 12，额外限额 `codegraphSearch:4`/`codegraphRead:4`/`codeGrep:3`；`snapshot()` 含各类计数。
* **参数校验失败 vs CLI 失败**：`CodeGraphBackend.search/read` 对参数校验失败返回 `{ok:false, invalid:true}`；`registerCodeTools` 不因此 `invalidate`；CLI/超时/解析失败才调用 `detector.invalidate(workspace, message)`。
* **F1 修复（2026-12-16 真机冒烟发现并修复）**：此前 `git grep` 参数误带 rg 风格 `-s`，git 2.56.1 报 `error: unknown switch 's'`（exit 129）导致该后端恒失败。现已删除 `-s`，参数固定为 `git -C <workspace> grep --no-color -n -F -I -C <contextLines> -e <pattern> -- <path>`（rg 后端仍保留自己的 `-s`）；`tests/workspace-code-tools.test.ts` 对完整参数序列做严格断言并断言不含 `-s`；真机复验（无 `rg` 的 git 仓库）确认走 `git grep` 且可用。**语义**：`git grep` 只覆盖已跟踪文件——无 `rg` 时未跟踪文件不命中（后端顺序的既定行为）；非 git 目录或 `git grep` 失败才回退内置扫描（含未跟踪文件，跳过排除目录/符号链接/二进制/>1MiB）。详见 §24.9/§24.10 与 `.tmp/workspace-code-answer/smoke-report.md`。

### 24.7 内嵌 DSH workspace 流程、prompt、预算与单一 deadline

**编排**（`src/answer/workspace.ts` `WorkspaceAnswerService.answerWorkspace`；`AnswerService.answerWorkspace` 仅登记在途计数并调用注入的 runner，热应用 `waitIdle` 可等待其结束）：

1. 入口即记录 `deadline = now() + timeoutMs`（`timeoutMs` 默认 `WORKSPACE_ANSWER_TIMEOUT_MS = 55000`，测试可注入小值）；`remaining()` 为剩余预算；`validateWorkspaceInput(workspace)` 失败抛 `WorkspaceInputError`（MCP/服务层给 `isError` 或错误信号）；
2. 解析映射：`workspaces.resolve(workspace, sources())`（`sources = resolveSources(config)`；异常/源已删除 → 未映射 + 日志）；命中时 `kbEnabled=true` 且 `kbContext = {workspaceScope:{sourceIds:[group], includeGlobal:true}, federation:false}`；未命中 `kbContext=undefined`、**不查 KB**、无 KB 种子；
3. 有组时 KB 检索一次（`gateway.search(query, topK, kbContext)`，`topK` 取值 1..50，缺省 `candidateTopK ?? 15`）：在剩余预算内 race；结果/`degraded`/`partial`/`sources`/`error` 全部记录；**空/低分/degraded/partial 都不提前弃权**；由结果组装 seeds（`sections` 命中同 heading 的全文，否则 snippet）；检索抛错 → `degraded=true` + KB 侧 error（截断 300 字符）；
4. 无 DSH 注入（如无 LLM key 的装配）→ 直接返回 KB 回退（`answered:false`、`text:''`、`results` 为本次 KB 命中、`degraded/partial/sources/error` 按 KB 侧），**不触发 CodeGraph 检测/代码读取**；deadline 已耗尽 → 同样回退；
5. CodeGraph 状态/新鲜度检查（`codeGraph.ensureFresh(workspace, remaining)`，缺省走 `detect`）：剩余预算内 race；失败/超时 → `available=false`（日志），继续；
6. 统一内嵌 DSH 带工具流程 `dsh.answerWorkspace({...})`（剩余预算作 `timeoutMs` 传入）：返回 trim 后非空文本 → `{answered:true, text: 截断到 maxAnswerChars(默认 900), results:[], degraded:false, latencyMs}`；空文本/抛错/超时 → 回退 KB（`answered:false`，仅 KB 侧字段，不带 DSH 错误/代码结果）；deadline 检查在每个 await 之间执行，超时统一回退。

**DSH workspace 分支**（`src/answer/dsh-answerer.ts` `DshAnswerer.answerWorkspace`）：

* 固定预算（不读 `answer.budget`）：`WORKSPACE_BUDGET = {maxToolCalls:12, maxSearchCalls:4, maxExpandCalls:2}` + extras `{codegraphSearch:4, codegraphRead:4, codeGrep:3}`；`ToolState` 同时约束总调用与单项；
* `kbEnabled` 归一为 `input.kbEnabled === true && input.kbContext !== undefined`（CR-11，注册与 prompt 使用同一布尔；无 kbContext 不注册/不声称 KB 可用）；
* 同一 deadline：`ensureRuntime()` boot 以 `withBootTimeout` 纳入实例超时与外部剩余预算的 min；**仅 boot 超时**调用 `abandonBooting()`（递增 `bootGeneration`、清理悬挂 `booting` 单飞，迟到的旧 boot 完成被丢弃并异步 `dispose`，后续请求重新 boot）；`agents.create`（`withTimeout`）、`followup` 之后 `agent.whenIdle()` 均用剩余预算；`finally` 移除事件监听并 `dispose` agent；
* 请求级闭包：session 独立创建；`setup(agentCtx)` 注册本次请求工具（`registerWorkspaceTools`）：`knowledge_search`/`knowledge_expand` 仅 `kbEnabled && kbContext && gateway/sections`；`codegraph_search`/`codegraph_read` 仅 `codeGraphAvailable && codeGraphBackend`；`code_grep` 始终注册；其余 DSH 全局工具通过 `tools.restrict({deny})` 屏蔽（keep-set = 本次实际注册的工具）；
* 结果收集：监听 `session/event` 的 `assistant/message` 文本累积，等待 `whenIdle` 后取非空最终文本（trim），按 `maxAnswerChars` 截断（`answer.maxAnswerChars`，默认 900）；不解析 JSON、不做 citation 校验；
* prompt（`buildWorkspacePrompt`/`buildWorkspaceSystemPrompt`）六条规则：先用 `knowledge_search` 查 KB 作背景（无 KB 时明确不要调用 `knowledge_*`）；最终回答前必须读取相关代码（有 CodeGraph 优先，符号/文本不足用 `code_grep`），即使 KB 足够也要给出代码依据；KB 不足时自行构造代码查询参数继续查证，不向调用方索要更多信息；最终只输出答案正文（可 Markdown），代码引用内联为 workspace 相对路径 + 行范围（如 `（src/gateway.ts:60-80）`）；不写 KB 引用/结果列表/工具过程/DSH 说明；读不到代码或工具不可用时仍根据 KB 整理，无代码依据就不写代码引用；附工具预算行与 KB 初始候选（sections 渲染受 `sectionTextLimit`/`promptCharLimit` 限制）。

### 24.8 MCP 契约切换与回退 JSON

* **工具面**（`src/mcp.ts` `createMcpServer`）：只注册 `synaptex_answer`；schema：`query: z.string()`（必填）、`workspace: z.string().optional()`、`topK: z.number().int().min(1).max(50).optional()`、`mode: z.enum(['fast','deep','auto']).optional()`、`project: z.string().optional()`、`scopes: z.array(z.enum(['project','global'])).optional()`；annotations `readOnlyHint: true`；**不回传** `synaptex_search`/`synaptex_expand`。
* **带 `workspace` 分支**：先 `validateWorkspaceInput`；非法（非字符串/空/相对/不存在/不是目录）→ `{isError:true, content:[{type:'text', text:'workspace 参数无效：<原因>'}]}`（不进入回答流程）；runner 缺失 → 防御性 `{query,degraded:true,results:[]}`；runner 抛 `WorkspaceInputError` → 同上 `isError`，其它异常 → 防御性空回退；`answered===true && text.trim()!==''` → 单 text block 纯文本；否则 `fallbackFrom(result)` → KB JSON（只带 KB 侧 `error`，不追加 DSH 错误）。
* **不带 `workspace` 分支**：context 固定 `federation:false` + 可选 `project`/`scopes`；有 `answer.answer` 时调用 `answer.answer(query, topK, mode, context)`；**仅当** `points.length>0 && result.degraded!==true && result.abstain===undefined && 连接文本 trim 非空` 才返回纯文本（`points[].text` 以 `\n` 连接）；否则回退 `fallbackFrom`，`error` 经 `kbSideError` 过滤：按 `; ` 分段剔除 `fast failed:`/`deep failed:`/`fast|deep answer had no supported citations`/`DSH…` 段，保留 KB 侧段（如网关/partial 错误），全空则省略 `error`（CR-1）；answer backend 缺失或调用抛错 → 直接 `gateway.search(query, topK, context)` 回退，其异常 → `{query,degraded:true,results:[],error}`（截断 300 字符）。
* **回退 JSON 固定形状**（`fallbackFrom`/`mapResult`）：`{query, degraded, results:[{uri,heading,rank,score,snippet, source?,project?,scope?}], error?, partial?, sources?}`；不启用记忆工具联邦，**不出现** `toolRefs`/`federation`/DSH 字段/代码结果数组/工具过程；带 `workspace` 未命中组映射（含 source 已删除）→ 不查 KB、`results: []`、`degraded:false`；无 KB 命中且未命中组 → 空命中 JSON，不返回 DSH 提示。
* **HTTP 契约保持**：`src/server/router.ts` 对 `POST /api/answer` 显式白名单序列化 `{query, answer, results, latencyMs, degraded, mode?, error?, abstain?}`，`AnswerResult` 新增的内部 `partial`/`sources` 元数据不外露；MCP 层不使用 HTTP 序列化，回退时按需带 `partial`/`sources`。
* **接入面同步**：`src/integration/agents.ts` `TOOL_NAMES = ['synaptex_answer']`；手动接入提示词只列 `synaptex_answer`（说明 `workspace` 与一站式解答）并移除 `synaptex_search`/`synaptex_expand`；`web/settings.html` MCP 分区工具表仅一行 `synaptex_answer`；`tests/agent-integration.test.ts`、`tests/web-console-tabs.test.ts` 静态锁定。
* **装配**：`src/mcp-http/handler.ts` 把 `workspaceAnswer` 传入 `createMcpServer`；`src/server/types.ts` 新增可选 `HttpServerOptions.workspaceAnswer`；`toHttpOptions` 从 `ServiceHandles.workspaceAnswer` 透传；CLI `src/cli.ts` `commandMcp` 构造 `createWorkspaceRuntime({dataDir})`，有 answer 时 `buildAnswerService(..., workspaceRuntime)` 并把 AnswerService 作为 `workspaceAnswer`，无 answer 时构造独立 `WorkspaceAnswerService`（无 `dsh`，仅 KB 回退），`runMcpStdio({gateway, sections, answer, workspaceAnswer})` 与 HTTP `/mcp` 使用同一工厂同一契约；stdio 启动提示改为 `MCP stdio 已启动（synaptex_answer）`。

### 24.9 装配、热应用与测试证据

| 模块 / 文件 | 职责 |
| :--- | :--- |
| `src/workspace/store.ts` | 映射文件读取/校验/规范化/最长前缀/`WorkspacesStore`（view/save/resolve/原子写，不备份、不写 config.json） |
| `src/workspace/settings.ts` | `createWorkspacesSettings` 门面（`view`/`save`，保存用 `resolveSources(settings.config())` 实时校验组） |
| `src/workspace/detect.ts` | `locateCodeGraphCli`、`parseCodeGraphStatus`、`isCodeGraphIndexStale`、`CodeGraphDetectorImpl`（status/sync/缓存/单飞/`ensureFresh`/`invalidate`） |
| `src/workspace/codegraph.ts` | `createCodeGraphBackend`（search/read 参数校验、CLI 调用、输出映射、截断、`invalid` 标记） |
| `src/workspace/grep.ts` | `createGrepBackend`（rg → git grep → 内置扫描；统一 deadline；参数/路径校验） |
| `src/workspace/tools.ts` | `registerCodeTools`（条件注册、请求级闭包、预算、超时、失败归一、失败清 CodeGraph 缓存） |
| `src/workspace/runtime.ts` / `index.ts` | `createWorkspaceRuntime`（store+detector+codeGraph+grep，构造期零 IO）/ 稳定导出面 |
| `src/answer/workspace.ts` | `WorkspaceAnswerService`（校验→映射→KB 种子→CodeGraph 检查→DSH→纯文本/KB 回退；单一 55s deadline） |
| `src/answer/dsh-answerer.ts` / `types.ts` | `DshAnswerer.answerWorkspace`、`buildWorkspacePrompt`、`registerWorkspaceTools`、`WORKSPACE_*` 常量；workspace 固定预算与 boot 超时清理 |
| `src/answer/service.ts` / `tool-state.ts` | `AnswerService.answerWorkspace` 在途计数；`ToolState` extras（codegraphSearch/codegraphRead/codeGrep）；`AnswerResult` 元数据 `partial`/`sources` |
| `src/answer/assemble` / `src/service/service.ts` | `WorkspaceRuntime` 在 `startService` 构造一次并跨热应用复用；`createWorkspacesSettings` 复用同一 store；`ServiceHandle.workspaces`/`workspaceRuntime`；`StartServiceOptions.workspaceRuntime` / `workspaceRuntime` 注入项（测试） |
| `src/server/{routes-settings,console-types,types,router}.ts`、`src/mcp-http/handler.ts` | `/api/settings/workspaces` 路由/门面/CSRF/白名单；`/api/answer` 白名单序列化；`workspaceAnswer` 透传到 MCP 工厂 |
| `src/mcp.ts` / `src/integration/agents.ts` / `src/cli.ts` | MCP 仅 `synaptex_answer`（`workspace` 分支、纯文本、回退 JSON、`kbSideError`）；接入工具清单/提示词；CLI stdio 装配 |
| `src/types.ts` / `src/gateway.ts` / `src/federation.ts` | `WorkspaceScope`/`SearchContext.workspaceScope`/`WorkspaceAnswerInput/Result/Runner`；Gateway 按 source id + global 选源（旧路径不变）；联邦透传 |
| `web/{settings.html,console.js,console.css}` | 第 3 分区 `#workspaces`（7 分区）、路径/组表格、错误/409 刷新、安全 DOM；MCP 工具表仅一行 |

**运行时复用**：`startService` 在解析配置/密钥后构造一次 `WorkspaceRuntime`（构造期零 IO），并建 `createWorkspacesSettings({store: runtime.store, settings:{config:()=>settings?.config() ?? config}})`；之后每次热应用重建 `assembleComponents`/`buildAnswerService` 都复用同一个 `WorkspaceRuntime`（CodeGraph 正向缓存不丢失，CLI 注入的 fake detector 在热应用后仍为同一实例）。`tests/workspace-runtime-reuse.test.ts`（真实 `startService` + `sources.save` 热应用，断言 runtime/detector/store 引用不变且 `status` 调用次数不增）、`tests/workspace-cli-mcp.test.ts`（CLI `commandMcp` 装配静态锁 + 无索引最小退出路径）。

**测试清单（本轮新增 12 个文件；另更新既有 MCP/页面/装配测试）**：

* `tests/workspace-store.test.ts`（映射读取/校验/规范化/最长前缀/原子写/源删除）
* `tests/workspace-settings-api.test.ts`（GET/HEAD/PUT、CSRF、409、400 字段、405、503 真实装配）
* `tests/workspace-export-backup.test.ts`（真实 `startService` 导出/备份列表/下载不含 workspaces）
* `tests/workspace-detect.test.ts`（CLI 定位/status/sync/缓存/并发/超时/永不 init/D1 state 空串）
* `tests/workspace-code-tools.test.ts`（三工具参数/输出/截断/路径/后端链/失败归一/CR-8/9/10）
* `tests/answer-workspace.test.ts`（KB 范围/不弃权/有代码/无组/DSH 失败回退/纯文本/预算/单一 deadline/CR-11）
* `tests/answer-workspace-isolation.test.ts`（并发请求上下文/工具集/prompt/gateway 隔离）
* `tests/workspace-runtime-reuse.test.ts`（热应用后同 runtime/detector/store 与缓存保留）
* `tests/mcp-workspace.test.ts`（工具面/纯文本/`workspace` 校验/回退 JSON/CR-1 脱敏）
* `tests/workspace-cli-mcp.test.ts`（CLI `commandMcp` 装配锁 + 无索引退出）
* `tests/web-console-workspaces-page.test.ts`（页面行为级 load/save/409/400 + 安全 DOM 静态锁）
* `tests/gateway-source-scope.test.ts`（`workspaceScope` 选源/禁用/未知 id/去重/旧输出零回归）

**门禁实测（2026-12-16，日志 `.tmp/workspace-code-answer/r2-gates.log`）**：`npm run build` exit 0；`npm test` exit 0，**tests 1587 / suites 240 / pass 1586 / fail 0 / skipped 1**（`tests/temp-safety.test.ts` 通过；新增测试全离线、临时目录只用 `tests/helpers/tmp.ts` 的 `.tmp/tests`）；`node scripts/cli-probe.mjs --self-test` → `SELFTEST OK`；`node scripts/release.mjs --check --skip-build` exit 0（9 PASS / 2 WARN / 1 SKIP：WARN=Unreleased 未折段、git 工作区 dirty；SKIP=--skip-build）；`git diff --check` exit 0；`package.json` 版本仍 `0.1.0`、`package-lock.json` 零改动；未 commit/push、`dist/` 未入库。

**真实 CodeGraph 手工冒烟（2026-12-16，不纳入自动门禁；记录 `.tmp/workspace-code-answer/smoke-report.md`）**：

* 在 `.tmp/workspace-code-answer/smoke/` 建临时项目 `proj`（git 仓库，`src/calc.ts`/`src/big.ts`/`notes.txt`）并执行真实 `codegraph init -y`（1.6.7，indexed 2 files / 6 nodes），另建无索引目录 `proj-nogit`（`plain.txt`、`node_modules/ignored.txt`、二进制与 >1MiB 文件）。
* CLI 定位真实命中 Windows 平台包：`C:\Users\admin\AppData\Roaming\npm\node_modules\@colbymchenry\codegraph\node_modules\@colbymchenry\codegraph-win32-x64\node.exe` + `...\lib\dist\bin\codegraph.js`；`--version` → `1.6.7`；本机无 `rg`（`locateExecutable('rg')` 为 `undefined`）。
* `createCodeGraphDetector` 真实执行：fresh `ensureFresh(proj)` → 仅 1 次 `status --json`（timeout 5000ms）→ `available:true, cliVersion:1.6.7, indexState:complete`；修改 `src/calc.ts` 后真实 `status` 报 `pendingChanges.modified=1`（stale true），`ensureFresh` 依次执行 `status`（5000ms）+ `sync`（20000ms）→ 仍可用并缓存；`codegraph_search`（`addNumbers` / `extraSmokeSymbol`）返回映射 JSON；`codegraph_read` symbol 返回源码+调用关系、file 模式按 offset/limit 行范围、`src/big.ts` 200 行输出截断到 8000 字符；参数错误（`query:'-rf'`、`file:'../escape.ts'`）返回 `invalid:true` 且不调 CLI/不清缓存。
* 回退：将 `SYNAPTEX_CODEGRAPH_PATH` 指向不存在路径 → `ensureFresh(proj)` 返回 `available:false`（`status failed ... ENOENT`，只尝试 `status`、无 `sync`/`init`）；`registerCodeTools` 在 `codeGraphAvailable:false` 时只注册 `code_grep`；真实 grep 后端（无 `rg`）在 git 仓库 `proj` **走 `git grep` 后端**（日志 `code_grep git grep hits`）：已跟踪 `notes.txt` 命中、未跟踪 `untracked.txt` 不命中（仅匹配已跟踪文件的语义），后端传给 git 的参数为 `-C <proj> grep --no-color -n -F -I -C 1 -e needle-token -- .`（无 `-s`，exit 0；对照：旧参数含 `-s` 时 git 2.56.1 exit 129 `unknown switch 's'`）；非 git `proj-nogit` 走内置扫描仅命中 `plain.txt`（跳过 `node_modules`、二进制、>1MiB）；越过 workspace 的 `path` 返回错误。
* MCP 真实端到端（真实 `startService` + `createMemorySecretStore` + 无 LLM key（`SYNAPTEX_SMOKE_NO_KEY`）+ OpenViking 指向 `http://127.0.0.1:1`，数据目录 `.tmp/workspace-code-answer/smoke/data`）：`POST /mcp` 真实 SDK 客户端 `tools/list` 仅 `synaptex_answer`（required=`['query']`，properties 含 `workspace`）；HTTP `GET/PUT /api/settings/workspaces` 真实写入 `workspaces.json`（映射 `proj → default`，digest 变更）且错误 digest 返回 409 `ECONFLICT`；`tools/call synaptex_answer` 带已映射 `workspace` → 非 `isError`、KB 回退 JSON `{query,degraded:true,results:[],error:"fetch failed"}`（KB 侧错误、无 DSH 文本/代码结果/`toolRefs`/`federation`）；带未映射 `workspace` → `{query,degraded:false,results:[]}`（不查 KB）；非法 `workspace` → `isError` 文案 `workspace 参数无效：workspace 目录不存在或不是目录`；调用 `synaptex_search` → `isError` + `Tool synaptex_search not found`。

### 24.10 已知限制、缺陷与待人工

1. **`git grep` 仅覆盖已跟踪文件（无 `rg` 时的后端语义）**：F1（`git grep` 参数误带 `-s` 导致 git 2.56.1 exit 129）已于 2026-12-16 修复并真机复验（§24.6/§24.9）。当前无 `rg` 的 git 仓库由 `git grep` 处理：已跟踪文件命中，未跟踪文件**不命中**；非 git 目录或 `git grep` 失败才回退内置扫描（会包含未跟踪文件）。需要覆盖未跟踪文件时可在环境提供 `rg`（优先于 git grep）或使用非 git 工作区。
2. **CodeGraph CLI 的项目解析**：`codegraph status --json <dir>` 会从 `<dir>` 向上查找 `.codegraph`；位于已索引仓库（如本仓库 `.tmp/` 下）的临时/子目录工作区会解析到祖先项目索引（本次冒烟观察：`proj-nogit` 返回 `projectPath=D:\GitHub\Synaptex`）。独立无 `.codegraph` 的工作区按未初始化处理（离线单测覆盖；本机临时工作区受限未真机复现该分支）。冒烟期间祖先仓库 `.codegraph` 索引被真实 CLI 同步（gitignore 产物，无跟踪文件改动）。
3. **真实 DSH/LLM 端到端待人工**：无 LLM key 环境下只验证了 MCP 带 workspace 的 KB 回退；真实 DSH 模型按 prompt 调用 `codegraph_search`/`codegraph_read`/`code_grep` 生成代码引用答案的完整链路需在有 key/DSH 环境人工验收（DSH 流程与工具注册由离线 fake 测试覆盖，真实 CodeGraph CLI 由后端/工具层冒烟覆盖）。`code_grep` 的 `rg` 命中路径本机无 `rg` 未真机验证。
4. **页面点击流待人工**：工作区映射页无浏览器自动化；静态锁、`node:vm` 行为级用例与真实 HTTP 写接口已覆盖，浏览器内增删改/409 刷新交互需人工点验。
5. **CLI stdio 端到端待人工**：`node dist/src/cli.js mcp` 的真实会话需要合法 `index.db` + DSH profile + stdin 阻塞，自动测试只锁静态装配与无索引最小退出路径。
6. **`docs/workspace-code-answer-plan.md` 未入库**：作为设计依据保留在工作区，是否随本次改动入库由 Lead/提交阶段裁决；正式文档不依赖其入库状态（本文链接在文件保留时有效）。
7. **本轮无验收记录文档**（Q7 裁决）：验收证据落临时目录 `.tmp/workspace-code-answer/`（`tasks.md`、`smoke-report.md`、`r2-gates.log`、`docs-report.md`）。

<a id="optimization-architecture"></a>
## 25. O1–O6 实施后的运行结构（2026-12-22）

### 25.1 控制台与发布

`/` 与 `/settings` 载入同一份 `theme.js`、`console.css` 与本地 SVG。主题在样式加载前解析，唯一的本地存储例外是 `synaptex.theme` 的 `light` 或 `dark`。存储被禁用时保留页面内选择。表单值、密钥、查询、日志和工作区映射均不写入浏览器存储。非全屏弹框的主题切换只改变根元素的配色和单选项，无须重建 DOM 或重新读取设置。

`console.js` 是服务台唯一的 ES 模块入口，集中绑定事件和首次加载。`api.js` 负责 HTTP，`ui.js` 处理请求状态、错误与字段提示。`state.js` 维护页面内存状态，`config.js` 同步配置摘要和备份。`shell.js` 管理弹框、导航、检索与 URL 片段。其余逻辑分到 `status`、`llm`、`sources`、`workspaces`、`memory`、`rebuild`、`logs`、`integration` 模块。工作区文件单独做版本校验。各设置表单只在对应保存完成时更新，测试连接清除输入的密钥，其他未提交内容保留。

静态路由沿用 `src/server/static.ts` 的扩展名白名单，JS 使用 `text/javascript`，SVG 使用 `image/svg+xml`。`scripts/release.mjs` 精确检查 20 个 Web 文件。Playwright Core 位于独立开发依赖清单，安装后服务不依赖浏览器测试框架。交互细节见 [Web 设计](web-console-design.md)。

### 25.2 能力、预算与热更新

启动、只更改密钥、首次建库和重新配置共用 `assembleComponents`。每次构造只读取一次索引句柄。`bindAnswers` 决定普通回答器、仅工作区使用的回答器与工作区回退路径。HTTP、MCP 和概览都从相同请求快照取得可用的回答器。设置事务发布新配置及摘要后排空旧组件。工作区检测器与映射存储仍由服务持有，热更新不清空检测缓存。

| 有效密钥 | 索引可读 | HTTP 普通回答 | 普通 MCP | Workspace MCP |
|---|---|---|---|---|
| 无 | 任意 | 503 | KB 命中回退 | 映射范围内的 KB 命中或空数组，无代码调用 |
| 有 | 否 | 503 | KB 命中回退 | 可用 DSH 和代码工具，未映射时不注册 KB 工具 |
| 有 | 是 | fast / deep / auto | 有答案时只给正文 | 同一请求内使用映射范围和代码工具，返回正文 |

模型失败、弃权或无有效输出时 MCP 仍走原回退协议。清除本地密钥后若有环境变量密钥，按实际有效密钥判断。`src/answer/defaults.ts` 汇集普通回答默认配置、阈值、Prompt 字符上限及工作区固定预算。每份默认配置复制预算，覆盖普通设置不会放宽工作区的 55 秒总预算、单工具 8 秒和总计 12 次调用限制。

### 25.3 DSH 生命周期和证据

- `dsh-answerer.ts` 选择普通与工作区分支。fast 独立运行，deep 和 Workspace 共享按需启动的运行时。`dsh-runtime.ts` 合并并发启动，某位等待者超时不会放弃其他等待者仍需要的启动。全部超时后允许重试，旧结果迟到时释放。已退役的回答器拒绝重新启动。
- `dsh-session.ts` 每次创建独立会话，按会话 ID 过滤消息并注销监听器。启动、创建 agent、等待回答和等待释放使用同一截止时间。普通 deep 的 DSH 阶段上限 15 秒，初始网关和后置校验仍有各自的预算。迟到的 agent 会被释放，清理若超期则在后台继续。同步代码或第三方调用无法由计时器强制抢占。
- `dsh-prompt.ts` 组装原有提示词。`dsh-tools.ts` 按实际注册集合屏蔽其他工具，每次请求独立持有 `ToolState`、检索上下文和缓存。搜索和展开沿用同一 `sectionsFor(context)`，精确章节指针约束来源与版本。工作区 KB 工具超时提示模型只给正文。代码引用仍由 DSH 生成，线上不做第二次检查。

### 25.4 实验边界

[离线评测](quality-evaluation.md) 从合成语料构造全新的 v3 数据库和工作区。抽取摘要保留代码标识符、数值和运算符。缺口补搜、上下文排序、引用约束与工作区代码引用核对只在开发评测运行。

[本地检索](retrieval-experiments.md) 仅能通过构造 Gateway 时的内部参数访问。默认装配不传入参数，不创建全文表。实验按来源和源地址派生内存 FTS5 索引，按 URI 失效，同源更新或删除时同步，外部连接变化后重新派生。混合策略与故障回退独立。两者都未达到启用条件，普通服务继续使用远端召回和原章节精排。持久库版本仍为 v3，无新增数据迁移或公共 API。

运行门禁、Windows 安装和未验范围见[本轮验收](deployment-acceptance.md#optimization-validation)。
