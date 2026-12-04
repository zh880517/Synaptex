# 类脑知识检索网关（Engram Retrieval Gateway）核心设计文档

> **版本**：v0.4（检索网关定稿，2026-12-04）
> **定位**：一个可安装、常驻本地的 Node 服务：把「知识库 + 其它记忆工具」接入成统一的检索网关；用 Engram 神经元图做关联召回、去重、路由与信任排序；KB 内容仍由 KB 自己的工具维护，**本工具只做搜索优化，不写 KB、不分析会话历史**。
> **技术栈**：Node 24.9+ / 内嵌 DSH 0.2.2-rc.5（仅用于 KB 提纯）/ SQLite 分库 / 远端 Embedding / npm 全局包。
> **本版范围**：核心定位、架构、来源接入、检索融合、写路径（仅 KB 管线）、数据契约、验收；细节参数与 UI 交互留给 v0.5。

---

## 0. v0.4 相对 v0.3 的核心变化

| # | v0.3 | v0.4 定稿 |
| :--- | :--- | :--- |
| 1 | 定位：Agent 长期记忆，分析会话历史提炼记忆 | **定位：知识库 / 记忆工具的检索网关**；不分析会话历史 |
| 2 | 来源：OpenViking 会话 + KB | **来源：KB + 其它记忆工具**；会话由外部归档工具转成 KB，本工具不直接读 session |
| 3 | 写路径：会话提取 + Agent `memory_propose` | **写路径只有 KB 管线**；Agent 只读，无写入工具 |
| 4 | 检索：项目会话预注入 | **多源检索网关**：Engram 图 + KB 搜索 + 记忆工具联邦，融合重排后返回指针 |
| 5 | KB 质量 | KB 有专门工具负责内容与质量；本工具只做派生索引，不回写、不评判 KB 内容 |
| 6 | 记忆工具 | 只读接入：高价值条目索引成指针单元，长尾查询时联邦 |
| 7 | DSH | 保留内嵌，**职责收窄为 KB 提纯/提取 Agent**；检索本身走确定性算法，不依赖 DSH |
| 8 | 保留 | Engram 单元/突触/扩散/验证/代谢、项目/global 分库、MCP 工具、npm 最小核心分发 |

> v0.2/v0.3 中已修正的引擎级内容（检索数学、写路径事务/幂等、GC、中文 FTS、最小核心 boot）继续有效；本版只换“数据从哪来、检索服务谁、写入边界”。

---

## 1. 背景、定位与分工

### 1.1 要解决的问题

1. **KB 检索是扁平 Top-K**：向量/关键词命中后直接返回，缺少“从修改某类联想到该模块的池化红线/历史坑”的关联召回。
2. **多记忆工具割裂**：OpenViking 记忆、DSH 记忆、其它 MCP 记忆工具各有各的 search，Agent 不知道去哪个工具查、结果怎么合并。
3. **重复与冲突**：同一知识点散落在 KB 多个章节、多个工具的条目里，需要 canonical 条目与正确出处。
4. **范围与信任缺失**：项目 A 的检索可能混入项目 B；KB 的验证状态、工具条目的可信度没有统一排序。
5. **会话提取性价比低**：逐会话分析成本高、提升有限；会话归档应由专门工具沉淀为 KB 文档，而不是本工具逐条分析 session。

### 1.2 定位（一句话）

**Synaptex 是“知识检索网关”：把 KB 与其它记忆工具接进来，用 Engram 图做关联/去重/路由/信任排序，返回“精炼结论 + 原文指针”；内容与质量归 KB，会话归档归专门工具。**

### 1.3 三方分工

| 角色 | 负责 | 不负责 |
| :--- | :--- | :--- |
| **KB 工具**（现有/专门工具） | KB 内容、结构、质量、扫描、版本；会话归档成 KB 文档 | 不做跨工具检索融合 |
| **其它记忆工具** | 自己的记忆存储/检索 | 不感知项目/全局范围，不做跨工具去重 |
| **Synaptex（本工具）** | 多源检索、Engram 关联层、去重/路由/验证排序、指针展开、反馈 | 不写 KB、不改 KB 内容、不逐会话分析 |

### 1.4 非目标

* 不做 KB 编辑/质量评估/内容生成；不做会话历史分析；不做完整对话存档。
* 不做多用户/云端同步；不做代码符号索引（代码索引用 CodeGraph/LSP）。
* 不追求任意深度图查询；检索以“找对原文 + 给出一句结论”为目标。

---

## 2. 总体架构

### 2.1 形态

单进程常驻服务（Node 24.9+）：

* **CLI**：`start / stop / status / init / check`；单实例锁、数据目录。
* **HTTP/Web**：本地后台（来源、KB 同步、检索回放、单元审阅、状态/费用）；`127.0.0.1` + token。
* **MCP Server**：`knowledge_search / knowledge_expand / knowledge_feedback`（只读 + 反馈）。
* **Retrieval Gateway**：查询理解 → 多源扇出 → 融合重排 → 指针输出。
* **Ingestion（仅 KB 管线）**：KB 变更检测 → DSH 提纯 Agent → Engram 单元 → 合并/替代/建链。
* **Adapters**：KB 源（OpenViking resources / 本地 docs）、记忆工具（MCP/HTTP）。
* **Embedded DSH**：最小核心，按需启动，仅服务 KB 提纯；检索链路不依赖它。
* **Storage**：应用库 + 项目记忆库 + global 库。

### 2.2 架构图

```mermaid
flowchart TB
    subgraph Consumer["消费端"]
        Agent["DSH / 其它 Agent<br/>MCP 工具"]
        Web["Web 后台<br/>检索回放 / 来源 / 审阅"]
        CLI["CLI"]
    end

    subgraph Gateway["Retrieval Gateway"]
        Plan["查询理解<br/>锚点/关键词/范围"]
        Fanout["多源扇出"]
        Fusion["融合重排<br/>图关联/信任/范围/去重"]
        Pack["指针输出<br/>结论 + KB 章节 + 工具条目"]
    end

    subgraph Sources["来源"]
        KB["KB 源<br/>OpenViking resources / 本地 docs"]
        MT["其它记忆工具<br/>MCP / HTTP（只读）"]
    end

    subgraph Index["Engram 索引（派生层）"]
        DBp[("projects/<id>/engram.db")]
        DBg[("global/engram.db")]
    end

    subgraph Ingest["KB 管线（唯一写路径）"]
        Sync["KB 变更同步<br/>mtime + hash"]
        DSH["内嵌 DSH<br/>提纯/提取 Agent"]
        Cons["合并/替代/建链<br/>事务 + 版本"]
    end

    Agent --> Plan
    Web --> Plan
    CLI --> Plan
    Plan --> Fanout
    Fanout --> Index
    Fanout --> KB
    Fanout --> MT
    Index --> Fusion
    KB --> Fusion
    MT --> Fusion
    Fusion --> Pack
    Pack --> Agent
    Pack --> Web

    KB --> Sync
    Sync --> DSH
    DSH --> Cons
    Cons --> Index
```

### 2.3 模块职责

| 模块 | 职责 | 约束 |
| :--- | :--- | :--- |
| `gateway` | 查询理解、扇出、融合、输出 | 检索确定性优先；总预算 ≤200ms（不含远端 KB/工具超时） |
| `engram` | 单元图、扩散、Hub、排序 | 只存派生索引与指针，不存 KB 正文 |
| `sources/kb` | KB 变更检测、读取、章节定位 | 只读；不回写 KB |
| `sources/memory-tools` | 记忆工具 search/get 适配 | 只读；超时降级；不写对方 |
| `ingest` | KB 提纯、单元入库 | 唯一写路径；事务/幂等/版本 |
| `dsh` | 内嵌 DSH 启停、KB 提纯 Agent | 所有 `@deepseek-ai/*` import 收敛在 `src/dsh/`；按需启动 |
| `storage` | 应用库/项目库/global 库 | 每库 `user_version`；WAL；单写者 |
| `embedding` | 单元/查询向量 | 远端优先；失败降级到锚点+FTS+图 |

### 2.4 内嵌 DSH Runtime（最小核心，按需启动）

**版本与依赖**

* 精确 pin DSH `0.2.2-rc.5`（子包 `latest` 是旧标签，解析用精确版本/`next`）。
* **不装 umbrella `@deepseek-ai/dsh`**；直接依赖最小核心：`dsh-app-boot`、`dsh-base`、`dsh-agent`、`dsh-llm`、`dsh-mcp-client`、`dsh-cmdline`、`dsh-http-proxy`、`dsh-launch-environment`、`dsh-home-paths` + cordis 相关 peer。
* Node `>=24.9 <25`；lockfile 内 DSH 包同版本。

**boot glue（已实测可行）**

```typescript
import {
  loadProfileDirectory, createRuntimeResolution, readProfilePatches,
  reportSkippedBundles, boot, PluginPackages,
} from '@deepseek-ai/dsh-app-boot';
import { provideCmdline } from '@deepseek-ai/dsh-cmdline';
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';

const profile = loadProfileDirectory('dsh', PROFILE_DIR, INSTALL_ANCHOR);
reportSkippedBundles('dsh', profile);
writeFileSync(join(profile.dir, 'cordis.yml'), '[]\n');
const resolution = await createRuntimeResolution({ installAnchor: INSTALL_ANCHOR, profile });
const profileContext = {
  name: 'synaptex', dir: profile.dir, patchPath: profile.patchPath,
  installAnchor: INSTALL_ANCHOR, cwd: process.cwd(), home: resolveDshHome(),
  startedBundles: profile.layers.map(l => l.packageName), overlays: [],
  telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
};
const ctx = await boot('dsh', join(profile.dir, 'cordis.yml'),
  readProfilePatches('dsh', profileContext, profile),
  async (hostCtx) => {
    hostCtx.provide('profileContext', profileContext);
    hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, environmentSnapshot());
    await hostCtx.plugin(PluginPackages, { resolution });
    provideCmdline(hostCtx, { args: [], exit: (code) => { process.exitCode = code; } });
  });
// 释放：ctx.fiber.dispose()
```

* `INSTALL_ANCHOR` 指向本包 `package.json`；profile 目录随包发布（`dsh-base`）。
* **DSH_HOME 隔离**：`%APPDATA%\Synaptex\dsh-home`，禁止指向 `~/.dsh`。
* **按需启动**：检索网关启动不等待 DSH；KB 提纯任务到来时启动/复用 Agent；DSH 失败只影响 KB 索引更新，不影响搜索。
* 实测：最小核心 boot 成功（`agents/llm/tools/systemPrompt` 可用，create/dispose 成功）；安装 **213MB / 382 包**，gzip 约 **49MB**，无 LibreOffice/sherpa。

**DSH 的 v1 职责**：只做 KB 提纯/提取 Agent（读 KB 章节 → 产出 Engram 单元）；不做会话分析、不做检索重排（检索由确定性算法完成）。

### 2.5 进程与生命周期

* 单实例锁；启动顺序：读配置 → 应用库迁移 → HTTP/Web/MCP → KB 同步调度（DSH 懒启动）。
* 优雅退出：停止请求 → 中止 KB 提纯 → dispose DSH → flush 各库。
* 日志/计量：检索、KB 同步、提纯、费用；不打印密钥。

### 2.6 版本与升级

* DSH / Node / Synaptex 版本写入 `meta`；启动校验。
* DSH 升级：bump lock → 五项回归 + KB 提纯/检索回归 → 发新版本。
* schema 升级：每库 `user_version`；迁移前备份。
* 应用升级：`npm i -g @scope/synaptex@latest`。

---

## 3. 多库与作用域

### 3.1 库布局

```text
data/
├─ synaptex.db                      # 应用库：项目注册表、来源、游标、运行记录
├─ projects/<project-id>/engram.db  # 项目索引库
└─ global/engram.db                 # 公共索引库（跨项目工具/通用知识）
```

* 每个库 schema 自包含；检索/代谢/迁移独立；备份/导出按库。
* 默认禁止跨项目检索；跨项目只在管理端显式合并。

### 3.2 项目注册表与来源映射

`synaptex.db.projects`：`id / name / aliases / kbRoots / repoRoots / status`。

* **KB 根路径/URI → 项目**：`viking://resources/mlbb/battle` → `mltrunk`；`viking://resources/dsh_plugins` → `dsh_plugins`；工具/通用 KB → global。
* **记忆工具条目 → 项目**：适配器配置 `scopeMap`（按 tool + 路径/前缀/标签映射）；无法判定 → global 或 staging。
* 项目不允许自动创建；新增项目走管理端/配置。

### 3.3 项目 vs 公共

| 判据 | 项目库 | global 库 |
| :--- | :--- | :--- |
| 脱离项目是否成立 | 否：项目架构/代码/约束 | 是：工具用法、用户偏好、通用方法、跨项目原则 |
| 锚点 | 项目内相对路径/符号 | 命令、通用规则、跨项目概念 |
| 证据 | KB 章节 + 代码锚点 | ≥2 个项目适用，或用户明确通用 |

规则：来源只记 provenance；global 有硬门槛（无项目专属锚点 + 跨项目证据）；模糊默认项目 + staging；同一知识点的项目特例引用 global，不复制。

### 3.4 global 参与检索

* 默认：项目库 + global 库；global 命中带标注、权重 ×0.9、配额 ≤2 条/20% token、可关。
* 同锚点/摘要去重，项目条目优先；global 反馈写回 global；不写项目图。
* 没有项目上下文的查询只检索 global。

### 3.5 跨库引用

* MCP 面 ID：项目条目 `eng_*`，公共条目 `global:eng_*`。
* 项目特例记录 `globalRef`；`knowledge_expand` 再展开 global 条目。
* 跨库不建 synapse、不合并。

---

## 4. 单元与数据模型

### 4.1 三类单元（不变）

* `rule`：约束/红线/偏好。
* `skill`：现象→根因→动作的可复用因果。
* `fact`：架构/机制/生命周期事实，必须绑定可校验锚点。

### 4.2 核心类型（v0.4 来源收窄）

```typescript
export type EngramType = 'rule' | 'skill' | 'fact';
export type MemoryScope = 'project' | 'global';

export interface ProjectRef { id: string; name: string; repoRoot: string; }

export interface AnchorRef {
  kind: 'file' | 'symbol' | 'command';
  value: string;
  contentHash?: string;
  rev?: string;
}

export interface SourceRef {
  kind: 'kb' | 'memory_tool' | 'manual';
  quote?: string;                 // KB 原文摘录（可选）
  kbRef?: {                       // kind=kb 必填
    uri: string;                  // viking://resources/...
    heading: string;
    sectionHash: string;
  };
  toolRef?: {                     // kind=memory_tool 必填
    toolId: string;
    entryId: string;
    uri?: string;
  };
  crossProjectEvidence?: string[]; // global 专用
  skillVersion?: string;          // KB 提纯时使用的 Skill 版本
}

export type VerificationState =
  | 'user_explicit' // 1.2x
  | 'kb_verified'   // 1.1x：KB 章节存在 + 代码锚点校验通过
  | 'code_verified' // 1.0x
  | 'unverified'    // 0.6x
  | 'stale';        // 0：不注入，进复审

export interface Engram {
  id: string;
  type: EngramType;
  scope: MemoryScope;
  projectId: string | null;
  appliesTo?: string[];

  triggerWhen: string;
  anchors: AnchorRef[];
  hubs: string[];

  spikeSummary: string;       // <=80 字，检索只返回这一层
  detail: string;             // 指针/要点；默认不返回，按需 expand

  embedding: Float32Array | null;
  embeddingModel: string | null;
  embeddingDim: number | null;

  verification: VerificationState;
  verificationAt: number;
  staleSince: number | null;
  suppressedAt: number | null;
  supersededBy: string | null;
  source: SourceRef[];

  strength: number;
  accessCount: number;
  pinned: number;
  createdAt: number;
  updatedAt: number;
  lastActivatedAt: number;
  lastUsedAt: number | null;
  archivedAt: number | null;
}

export interface Synapse {
  sourceId: string;
  targetId: string;
  relation: 'triggers' | 'relates_to' | 'refines' | 'co_activated' | 'suppresses';
  weight: number;
  coHits: number;
  createdAt: number;
  updatedAt: number;
}
```

### 4.3 纪律

* 单元**只存指针**：KB 章节 / 记忆工具条目；不复制 KB 正文。
* 项目 `fact` 优先 `symbol` 锚点；禁止裸文件名；hash 用内容/符号体。
* `kb_verified` 需 KB 章节 + 代码锚点同时校验；KB 变更 → 重核。
* 记忆工具条目只做镜像指针，不复制内容；工具侧变更/删除 → 标记 stale/复审。

### 4.4 Hub 注册表

* 每库独立 `hubs`（canonical + aliases + degree + status）。
* 入库必须匹配 canonical 或落 pending；禁止同义 Hub 分裂。
* global 与项目 Hub 独立；项目特例引用 global，不复制。

---

## 5. 检索网关与写路径

### 5.1 MCP 工具面（只读 + 反馈）

```typescript
// 1) 统一检索：Engram 图 + KB + 其它记忆工具
knowledge_search({
  query: string,
  project?: string,                 // 无项目时只查 global
  scopes?: Array<'project' | 'global'>, // 默认 ['project','global']
  sources?: Array<'engram' | 'kb' | 'memory_tool'>, // 默认全开
  types?: EngramType[],
  limit?: number,                   // 默认 10
}): {
  units: Array<{                    // 精炼结论
    id: string; scope: MemoryScope; type: EngramType;
    triggerWhen: string; summary: string;
    score: number; verification: VerificationState; via: string[];
  }>;
  kbRefs: Array<{                   // 原文指针
    id: string; uri: string; heading: string;
    score: number; snippet?: string; // snippet 只来自 KB 搜索，不落库
  }>;
  toolRefs: Array<{                 // 其它记忆工具条目指针
    toolId: string; entryId: string; title: string; score: number;
  }>;
};

// 2) 展开：按需读原文/详情
knowledge_expand({
  id?: string;                      // Engram 单元 id
  kbRef?: { uri: string; heading: string };
  toolRef?: { toolId: string; entryId: string };
}): {
  detail: string;
  source: SourceRef[];
  anchors: AnchorRef[];
  related: Array<{ id: string; relation: string; weight: number }>;
  content?: string;                 // 仅当 source 允许内联（或由 KB 工具返回）
};

// 3) 使用反馈：强化/忽略
knowledge_feedback({
  project?: string;
  usedUnitIds?: string[];
  usedKbRefs?: string[];
  usedToolRefs?: string[];
  queryId?: string;                 // 关联 retrieval_log
  negative?: boolean;
}): void;
```

约束：

* **没有写入工具**：Agent 不能 propose/改单元；写路径只有 KB 管线。
* 工具不返回数据库行；`knowledge_expand` 才能拿 detail/原文。
* `knowledge_search` 默认只检索本项目 + global；绝不打其它项目库。

### 5.2 检索流水线

```mermaid
flowchart LR
    Q["query"] --> Cue["查询理解<br/>锚点/符号/关键词/范围"]
    Cue --> E["Engram 候选<br/>种子+扩散+Hub"]
    Cue --> K["KB 检索<br/>OpenViking find/search"]
    Cue --> M["记忆工具联邦<br/>MCP/HTTP（超时降级）"]
    E --> F["融合重排<br/>图关联/信任/范围/去重/多样性"]
    K --> F
    M --> F
    F --> P["指针输出<br/>units + kbRefs + toolRefs"]
    P --> A["Agent 按需 expand 原文"]
```

* **Engram 候选**：锚点 IDF + FTS + 向量种子 → ≤2 跳扩散 → Hub 候选补位（沿用 v0.2/v0.3 修正版；Hub 只补位）。
* **KB 检索**：优先调用 KB 工具/OpenViking 的 search/find；Engram 不重复建 KB 向量库。
* **记忆工具联邦**：并行调用适配器 `search(query, scope, limit)`，单源超时（如 800ms）降级；不全量拉取。
* **融合公式（初值，待探针集标定）**：

```text
final = w1 * graphAffinity
      + w2 * sourceTrust        // KB 章节可信度 / 工具条目可信度
      + w3 * scopeMatch         // 项目/global 匹配
      + w4 * recency
      + w5 * keywordOverlap
      - w6 * duplicatePenalty   // 同 kbRef/toolRef/摘要去重
```

* **输出预算**：units ≤ 6、kbRefs ≤ 5、toolRefs ≤ 3；总 tokens ≤600；snippet 截断；其余按需 expand。
* **延迟预算**：本地图 ≤50ms；KB/工具并行、单源超时 800ms；总 p95 目标 ≤1.2s（可配置）。
* **缓存**：query→result 缓存 TTL 5 分钟；KB 版本/工具版本变化即失效；`retrieval_log` 记录延迟与命中。

### 5.3 来源适配器

**KB 源（唯一写路径来源）**

```typescript
interface KbSource {
  id: string;                          // openviking-mlbb / local-docs / ...
  listChanged(cursor): Promise<Array<{ uri, heading, modTime, hash }>>;
  read(uri): Promise<{ content: string; headings: string[] }>;
}
```

* v1：OpenViking resources（`fs/ls` + `fs/stat` + 读取接口），mtime + `sha256` 增量；文件删除 → 单元复审。
* 后续：本地 docs、其他公用项目 KB（同一契约）。
* **不改 KB**：只读；KB 内容优化由 KB 自己的工具负责。

**记忆工具源（只读）**

```typescript
interface MemoryToolSource {
  id: string;
  search(query: string, opts: { project?: string; limit: number }): Promise<ToolHit[]>;
  get(entryId: string): Promise<ToolEntry>;
  listChanged?(cursor): Promise<Array<{ entryId, updatedAt }>>; // 可选，用于镜像
}
```

* 默认联邦：查询时并行调用，超时降级。
* 高价值条目（被反复命中/用户反馈）可镜像成 Engram 指针单元（`source.kind=memory_tool`），只存标题/摘要/指针，不复制正文；工具侧变更/删除 → 镜像 stale/复审。
* v1 首批接入：OpenViking 记忆（如可用）、DSH 记忆；后续按需扩展。

### 5.4 KB 提纯管线（唯一写路径）

```mermaid
flowchart LR
    KB["KB 文档"] --> Sync["变更检测<br/>mtime + sha256 + sectionHash"]
    Sync --> Chunk["按标题切块"]
    Chunk --> Agent["DSH 提纯 Agent<br/>Skill: kb-extraction"]
    Agent --> Cand["0~8 条单元<br/>带 kbRef + 代码锚点"]
    Cand --> Verify["锚点/KB 校验"]
    Verify --> Cons["去重/合并/替代/建链<br/>单事务 + 版本"]
    Cons --> DB[("项目/global 索引库")]
```

* 每篇 3~8 条，只提炼：不变量、红线、非显然事实、文档与代码矛盾、跨模块隐藏约束；不复制长文。
* 每条必须带 `kbRef`（URI + 标题 + sectionHash）+ 代码锚点（如适用）+ 一句摘要；`verification=kb_verified`（锚点通过）。
* 0 条合法；低置信/范围不明 → staging；KB 内容本身不修改。
* 增量：只重提取变更章节；`sectionHash` 变化触发；KB 删除 → 对应单元 stale。
* 提纯 Agent 由内嵌 DSH 驱动，Skill `kb-extraction` 随包发、可扩展；Skill 版本写入 `source.skillVersion`。

**整合（沿用 v0.2/v0.3 修正版）**：候选先 embedding；混合召回 Top-8；确定性分诊 + 歧义 LLM 裁决；决策契约、幂等键、单事务、版本快照、MERGE 重嵌入、SUPERSEDE 静态过滤 + 边继承；低置信进 staging。

### 5.5 反馈与代谢

* `knowledge_feedback` 记录“哪些单元/KB 章节/工具条目被实际使用”；用于强化边、提升 trust、触发缓存失效。
* 未使用/负反馈：不强化；`co_activated` 边按共现增强。
* KB 变更/删除：`stale` 落库、进复审；重新提纯后 `SUPERSEDE`/`MERGE`。
* 工具镜像：工具侧变更 → 更新指针；删除 → stale。

### 5.6 Outbox、幂等与成本

* KB 同步/提纯/embedding 走 `tasks` 持久化；崩溃恢复；单飞；重试退避。
* 幂等键 = 项目/库 + 来源指针 + 类型 + 摘要 hash；重复提纯不重复建单元。
* embedding 缓存；失败降级到锚点+FTS+图；费用按来源/项目/日统计。

---

## 6. 代谢与生命周期

* 有效命中：来自 `knowledge_feedback` 与检索日志（被 expand 的单元/章节）；不依赖会话工具。
* 赫布：`co_activated` 边按共现增强（coHits ≥2 才建边）；陪跑只衰减 co_activated。
* 衰减：`Vitality = strength × 2^(-Δt/halfLife) + 0.2 × max(ActiveInEdges.weight)`；halfLife：rule 180 / fact 60 / skill 45 天。
* 归档：被替代 14 天 / stale 7 天 / 非 rule 且 Vitality<0.15；rule 走复审。
* 硬删：归档 60 天 + 无活跃入边（排除 suppresses）+ 非 pinned；级联清 synapses/cues/FTS；写 gc_log；60 天内可恢复。
* 多库各自代谢；global 不被项目库影响。

---

## 7. 存储层

### 7.1 应用库 `synaptex.db`

```sql
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  kb_roots_json TEXT NOT NULL DEFAULT '[]',
  repo_roots_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','archived')),
  created_at INTEGER NOT NULL
);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('kb','memory_tool')),
  name TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE source_cursors (
  source_id TEXT NOT NULL,
  cursor_key TEXT NOT NULL,
  cursor_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, cursor_key)
);

CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  stats_json TEXT NOT NULL DEFAULT '{}',
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
```

### 7.2 索引库（`projects/<id>/engram.db` 与 `global/engram.db` 同 schema）

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- schema_version / project_id / embedding_model / dsh_version / skill_version

CREATE TABLE engrams (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('rule','skill','fact')),
  scope TEXT NOT NULL CHECK(scope IN ('project','global')),
  project_id TEXT,
  applies_to_json TEXT NOT NULL DEFAULT '[]',
  trigger_when TEXT NOT NULL,
  anchors_json TEXT NOT NULL DEFAULT '[]',
  hubs_json TEXT NOT NULL DEFAULT '[]',
  spike_summary TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  embedding_blob BLOB,
  embedding_model TEXT,
  embedding_dim INTEGER,
  verification TEXT NOT NULL DEFAULT 'unverified'
    CHECK(verification IN ('user_explicit','kb_verified','code_verified','unverified','stale')),
  verification_at INTEGER,
  stale_since INTEGER,
  suppressed_at INTEGER,
  superseded_by TEXT REFERENCES engrams(id) ON DELETE SET NULL,
  source_json TEXT NOT NULL DEFAULT '[]',
  strength REAL NOT NULL DEFAULT 0.6 CHECK(strength >= 0 AND strength <= 1),
  access_count INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_activated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  archived_at INTEGER,
  CHECK ((scope = 'project' AND project_id IS NOT NULL) OR (scope = 'global' AND project_id IS NULL))
);
CREATE INDEX idx_engrams_live ON engrams(archived_at, superseded_by, type);
CREATE INDEX idx_engrams_review ON engrams(verification, stale_since);

CREATE TABLE synapses (
  source_id TEXT NOT NULL REFERENCES engrams(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES engrams(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK(relation IN ('triggers','relates_to','refines','co_activated','suppresses')),
  weight REAL NOT NULL DEFAULT 0.5 CHECK(weight >= 0 AND weight <= 1),
  co_hits INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, target_id, relation)
);
CREATE INDEX idx_synapses_target ON synapses(target_id);

CREATE TABLE hubs (
  name TEXT PRIMARY KEY,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  degree INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','pending','retired')),
  created_at INTEGER NOT NULL
);

CREATE TABLE engram_cues (
  cue_type TEXT NOT NULL CHECK(cue_type IN ('anchor','hub')),
  cue_value TEXT NOT NULL,
  engram_id TEXT NOT NULL REFERENCES engrams(id) ON DELETE CASCADE,
  PRIMARY KEY (cue_type, cue_value, engram_id)
);
CREATE INDEX idx_cues_lookup ON engram_cues(cue_value);

CREATE TABLE engram_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engram_id TEXT NOT NULL,
  change_type TEXT NOT NULL CHECK(change_type IN ('merge','supersede','manual','restore')),
  snapshot_json TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL
);

CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('kb_sync','extract','embedding','verify','tool_sync')),
  ref_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','running','done','failed','deferred')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_tasks_active ON tasks(kind, ref_id)
  WHERE ref_id IS NOT NULL AND status IN ('pending','running','deferred');

CREATE TABLE processed_candidates (
  candidate_key TEXT PRIMARY KEY,
  engram_id TEXT,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE staging (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_key TEXT NOT NULL,
  candidate_json TEXT NOT NULL,
  decision_json TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER
);

CREATE TABLE retrieval_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query_hash TEXT NOT NULL,
  project_id TEXT,
  selected_json TEXT NOT NULL,   -- units/kbRefs/toolRefs
  used_json TEXT NOT NULL DEFAULT '{}',
  latency_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE gc_log (
  engram_id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL,
  reason TEXT NOT NULL
);

-- 应用层 CJK bigram 后写入 fts_text（见 7.3）
CREATE VIRTUAL TABLE fts_engrams USING fts5(
  engram_id UNINDEXED,
  fts_text,
  tokenize = 'unicode61'
);
```

### 7.3 中文全文索引（沿用 v0.2 实测）

* 默认 `unicode61/porter` 对中文 0 命中；`trigram` 对 2 字查询 0 命中。
* 应用层 CJK bigram + `unicode61`；写入/查询同一分词；先短语后 AND 回退；FTS 与主表同事务同步；提供全量重建。

### 7.4 迁移、备份、导出

* 每库 `PRAGMA user_version`；迁移前 `VACUUM INTO` 备份。
* 按库导出 JSONL（项目/global/应用库）；支持恢复与 FTS 重建。
* `retrieval_log` 保留 90 天；`engram_versions` 保留最近 20 版或 180 天。

---

## 8. 分发、安装与升级（npm 全局包）

### 8.1 形态

* **主路径：npm 全局包**：`npm i -g @scope/synaptex`；发布构建产物，不发布源码、不在用户机器构建。
* 依赖最小核心（§2.4），**不装 umbrella**：无 LibreOffice/Office/语音/客户端 UI；Node `>=24.9 <25` 是前置。
* 后续可选：Windows 安装器/自解压包（内置 Node，面向无 Node 用户），不作 v1 主路径。

### 8.2 安装体积（实测）

* 最小核心安装 **213MB / 382 包**；gzip 约 **49MB**。
* 完整 umbrella 安装 522MB / 583 包，其中 LibreOffice Kit 182MB。
* 大头：node-pty、sharp、模型 SDK、source map、`.d.ts`；不含 Office/语音。

### 8.3 包内容与发布纪律

* `package.json`：`bin.synaptex`；`engines.node ">=24.9.0 <25"`；`files` 只含 `dist / web/dist / profiles / skills / README / LICENSE / NOTICE`；`dependencies` 精确 pin 最小核心 + 服务端依赖；`prepublishOnly` 构建。
* CI 门禁：`npm pack --dry-run` 不含源码/测试；干净 Node 24 `npm i -g` 冒烟；DSH 五项 + KB 提纯/检索回归。
* 许可：DSH MIT（保留 NOTICE）；不装/不分发 LibreOffice（MPL-2.0）。

### 8.4 数据目录与配置

* 数据目录：`%APPDATA%\Synaptex`（平台标准目录）。
* 配置：`config.json`（KB 源、记忆工具源、embedding、模型路由、端口、项目注册表、调度参数）；密钥不写入仓库。
* 自检：Node/DSH 版本、DSH_HOME 隔离、DB 可写、KB 源可达、embedding 可达（可选）、端口可用。

### 8.5 升级与仓库维护

* `npm i -g @scope/synaptex@latest`；数据保留；迁移前备份。
* DSH 不单独升级：发新 Synaptex 版本（bump lock → CI 回归 → 发布）。
* 仓库只提交：DSH lock、boot glue、依赖/来源清单、回归测试；不提交 DSH 源码/node_modules。
* 周级任务检查上游 DSH；有更新则 PR：bump → 五项 + KB 提纯/检索回归 → 发布。

---

## 9. 验收与待拍板

### 9.1 功能验收

1. 干净 Node 24 环境 `npm i -g` 成功；`synaptex --check` 通过；无 Office/LibreOffice。
2. 检索网关：`knowledge_search` 能同时返回 Engram 单元 + KB 指针 + 工具指针；KB/工具超时降级。
3. KB 管线：只重提取变更章节；KB 不被修改；单元带 `kbRef` + 锚点；重复提纯不重复建单元。
4. 项目隔离：A 项目查询不返回 B 项目库；global 按配额参与。
5. 只读边界：没有 Agent 写入工具；KB 内容不被本工具修改。
6. 记忆工具接入：联邦查询可用；镜像单元可追到原工具条目；工具删除后镜像 stale。
7. 内嵌 DSH：KB 提纯 Agent 可启动/取消/释放；检索链路不依赖 DSH。
8. 反馈：`knowledge_feedback` 能强化/忽略并写回对应库；检索日志可复盘。
9. 升级：`npm i -g` 新版本 + 数据保留 + 迁移成功 + 备份可回滚。

### 9.2 检索质量验收（核心）

* **探针集**：pilot 20 条 → 80 条真实 KB 问题（AI 生成并自审，用户授权），标注格式、问题分类、评测脚本与通过门槛见 [kb-qa-probe-design.md](kb-qa-probe-design.md)（v0.2，含 2026-12-04 双粒度修订）。
* **基线（2026-12-04，doc 粒度）**：`baseline-kb` 在 80 条上 docRecall@5（expected-only）=0.662、weighted=0.677、MRR=0.520、precision@5=0.160、负样本 FP=100%（6/6）、p95=879ms；报告见 `eval/kb-qa/reports/baseline-kb-full80-v2-2026-12-04.md`。sectionRecall 只对 gateway 的 section 粒度有效，baseline 不适用。
* **gateway-no-graph（2026-12-04 最终）**：多取候选 + 章节重排 + 存在性验证（无 Engram 图）通过全部 pilot 门槛：docRecall 0.811、sectionRecall 0.622、MRR 0.566、负样本 FP 0、p95 752ms。本次 pilot **没有证明 Engram 图必要**；M0 先做 no-graph 版，图留作后续研究项。详见 `eval/kb-qa/final-conclusion-2026-12-04.md`。
* **基线**：KB 工具/OpenViking `find/search` 直接检索。
* **对比指标**：section recall@5、MRR、答案有用率、指针精确率、重复率、项目串味率、负样本误报率、p95 延迟、每查询 token/费用、工具联邦超时率。
* **通过条件**：recall 或有用率有明确提升，延迟不显著变差；否则只保留去重/路由/验证等确定收益，砍掉复杂图扩散。
* **消融**：gateway-full / no-graph / no-tools / engram-only / baseline-kb，按类型分组报告。

### 9.3 待拍板

1. **Embedding 端点**：litllm 是否提供 embedding；若无接哪个 provider；是否保留本地降级。
2. **记忆工具首批清单**：OpenViking 记忆是否可 search；DSH 记忆；其它 MCP 记忆工具。
3. **KB 源首批清单**：`viking://resources/mlbb/battle` + 哪些公用/项目 KB。
4. **项目注册表初始项**：mltrunk / Synaptex / QuantitativeTrading / dsh_plugins；KB 根 → 项目映射。
5. **npm 包名/发布渠道**：`@synaptex/...` 还是独立名。

### 9.4 里程碑

* **M0**：npm 包骨架 + 内嵌 DSH（最小核心）+ 应用库 + KB 同步（只读）+ Web 状态页。
* **M1**：KB 提纯管线 + Engram 单元/合并/版本 + 项目/global 库 + staging。
* **M2**：检索网关（Engram + KB） + MCP 工具 + 记忆工具联邦 + 检索日志/反馈。
* **M3**：KB QA 探针集验收 + 升级门禁 + 可选安装器 + 更多来源。

> **M0 实现进度（2026-12-04）**：no-graph 检索网关已完成（CLI/HTTP/本地页/OpenViking KB 源/章节重排/存在性验证/SQLite 章节索引/检索日志与反馈/unit staging/LLM 提纯/最小答案 `/api/answer`/Engram 图核心/47 项测试）。内嵌 DSH 已承担答案合成并注册 `knowledge_search`/`knowledge_expand`，默认 `auto` fast-first（fast 71 / deep 3）：80 条语义覆盖 0.610、精确率 0.873、平均 329 字、p95 6.9s；deep 覆盖 0.764 但 p95 15.2s；核心对照 KB 直接 top-5+LLM 仅 0.320。Engram 图已实现（375 units / 3846 edges），词面边与 `text-embedding-3-small` 语义边均未带来 sectionRecall/MRR 增益，默认关闭；citation 默认支持率 78.4%，strict verifier 93.4% 但 p95 20.3s。工具权限已收紧、预算/缓存/降级已生效；unit rerank 无稳定增益，默认关闭；citation 低成本校验、延迟优化、批量提纯、项目/global 多库、记忆工具联邦仍属后续。详见 `eval/kb-qa/final-conclusion-2026-12-04.md`、`README.md` 与 `docs/m0-implementation.md`。

---

## 附：版本快照

* v0.1 / v0.2 / v0.3 原文：`docs/dev/engram-memory-design-v0.1.snapshot.md`、`v0.2`、`v0.3`。
* 本版为 v0.4 检索网关定稿；v0.2/v0.3 的引擎级修正继续有效。
