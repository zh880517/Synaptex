# 类脑神经元 Agent 记忆系统（Engram Memory）核心设计文档

> **版本**：v0.3（大框架定稿，2026-12-03）
> **定位**：一个可安装、常驻本地的 Node 服务：内嵌 DSH 运行时做 Agent 调用，自带 Web 后台与 MCP 工具，按项目分库存“类脑记忆”，从 OpenViking 会话与知识库中持续学习。
> **本版范围**：大框架、模块边界、数据/工具契约、分发形态；不进入编码。细节设计（字段级算法参数、UI 交互、具体 prompt 措辞）在 v0.4 展开。
> **保留**：v0.2 已修正的核心引擎（Engram 单元、扩散激活、写路径契约、代谢与 GC、中文 FTS、性能口径）继续有效，本版只在其外围增加“宿主形态、多库作用域、Agent 工具、知识库学习、分发”。

---

## 0. v0.3 相对 v0.2 的框架变化

| # | v0.2 假设 | v0.3 定稿 |
| :--- | :--- | :--- |
| 1 | 以 DSH 插件 / 桌面端 hook 接入（`agent/pre-step` 等） | **常驻 Node 服务内嵌 DSH runtime**：`loadProfileDirectory` + app-boot 的 boot glue（不装 umbrella），程序化 `agents.create/followup`，不依赖桌面端 hook；QT 项目已验证 |
| 2 | DSH 只做 LLM 适配 | DSH 做**提取/总结 Agent 的运行时**（模型路由、agent loop、会话/事件、per-session MCP、取消/并发）；v1 不做聊天 |
| 3 | 单库 + `scope` 列 | **每项目一名 `engram.db`** + 独立 `global` 库 + 应用库；跨项目默认物理隔离 |
| 4 | Agent 可直连记忆存储/由插件写 | Agent 只拿 **MCP 工具**（search/expand/propose/feedback）；MemoryService 是唯一写者，工具只收最小单元 |
| 5 | 来源=会话 | 来源=**OpenViking 会话 + 知识库（OpenViking resources）**；后续可接其他项目 KB / AI Agent |
| 6 | 单一 scope 判断 | 记忆归属 **项目 / 公共**，由“适用范围”决定，不靠来源；`memory-extraction` Skill 约束 Agent 提取，服务端校验兜底 |
| 7 | 会话结束触发入库 | **调度器增量拉取**：会话按 `updated_at/commit_count`、KB 按 `mtime + 内容 hash` |
| 8 | npm + 首启下载 runtime | **npm 全局包（最小核心依赖）**：不装 umbrella `@deepseek-ai/dsh`，仓库只保留 DSH 版本 lock + boot glue；无 Office/LibreOffice；用户 `npm i -g` 即用（需 Node 24.9+） |
| 9 | DSH 版本宽松 | 精确 pin **DSH 0.2.2-rc.5**；Node `>=24.9 <25`；升级有门禁 |
| 10 | 公共库默认不注入 | **global 默认参与项目检索**：带标注、单独配额、项目条目优先、可配置关闭 |

v0.2 中已修正、本版继续沿用的部分：检索数学（Hub 候选补位 + 锚点 IDF + 静态过滤）、写路径契约与幂等/事务/版本、代谢与 GC 判据、token 预算、中文 FTS bigram、性能实测口径。

---

## 1. 背景、定位与设计哲学

### 1.1 现有记忆系统的四大缺陷
1. **逐会话流水账**：长会话就摘要成文档，把“分析→试错→改代码”耦合在一起，无法跨会话复用。
2. **无门控与无核验**：临时猜测、被推翻的路径、过时的代码行号照收，污染后续推理。
3. **扁平孤岛检索**：BM25/向量 Top-K 捞不到“从修改某类联想到该模块的对象池回收红线”。
4. **只增不减无代谢**：同主题碎成多篇，新结论压不住旧结论，垃圾越积越多。

### 1.2 与知识库、代码索引的分工（v0.3 强调）
* **代码索引**回答“代码在哪、谁调谁”，确定性、可重建、永远最新。
* **知识库（KB）**回答“这块整体怎么运作、有哪些约束和坑”，人读长文，人工/扫描维护。
* **Engram 记忆**回答“现在该注意什么、上次踩过什么、红线是什么”，原子、带衰减、带验证。
* 记忆**不替代** KB：一条记忆 = “一句可召回结论 + KB 指针 + 代码锚点”，detail 按需回读 KB 章节；KB 是长文真相源，记忆是提醒层。

### 1.3 核心设计哲学
* 最小单元不是文档，而是带感受器的神经元；单一职责（One Claim, One Unit）。
* LLM 只做局部语义提炼与歧义邻居裁决；图连接、扩散、衰减、GC 由确定性算法完成。
* 可核验、可回滚、可调参：没有来源与版本的记忆不可信，没有回滚的自动改写不可接受，没有检索日志的调参是盲调。
* **Agent 不碰 DB**：只通过工具提交“最小单元”和查询；落库、建边、合并、版本由服务端统一执行。

### 1.4 非目标
* 不做多用户/云端同步；不做完整对话存档（会话在 OpenViking/DSH）；不替代 KB；不追求任意深度图查询；v1 不做聊天/知识库问答前端。

---

## 2. 产品形态与总体架构

### 2.1 形态
单进程常驻服务（Node 24.9+）：

* **CLI/launcher**：`start / stop / status / init / bootstrap / check`；单实例锁；数据目录。
* **HTTP/Web**：`127.0.0.1` + token；Web 后台（项目、来源、审阅、记忆浏览、运行状态、设置）；SSE 推送。
* **MCP Server**：给内嵌 Agent 与外部 Agent 提供 `memory_search / memory_expand / memory_propose / memory_feedback`。
* **Scheduler**：增量拉取（OpenViking 会话、KB resources），回填，代谢。
* **MemoryService**：提取/整合/检索/代谢的唯一写者；按项目/公共路由到对应库。
* **Embedded DSH Runtime**：提取/总结 Agent 的运行时（v1 不做聊天）。
* **Embedding Provider**：远端优先，可配置；DSH 不提供 embedding。
* **Storage**：`synaptex.db`（应用库）+ `projects/<id>/engram.db`（项目记忆库）+ `global/engram.db`（公共记忆库）。

### 2.2 架构图

```mermaid
flowchart TB
    subgraph UI["本地接入"]
        Web["Web 后台（127.0.0.1 + token）"]
        MCP["MCP Server<br/>search / expand / propose / feedback"]
        CLI["CLI / launcher"]
    end

    subgraph Core["Synaptex 常驻进程"]
        Sched["Scheduler<br/>增量/回填/代谢"]
        Svc["MemoryService<br/>唯一写者"]
        AppDB[("synaptex.db<br/>项目注册表 / 来源 / 游标 / 运行")]
        DSH["Embedded DSH Runtime<br/>0.2.2-rc.5"]
        Emb["Embedding Provider（远端）"]
    end

    subgraph Sources["来源"]
        OV["OpenViking<br/>sessions + resources"]
        Later["后续：项目 AI Agent / 其他 KB"]
    end

    subgraph Mem["记忆库（物理分库）"]
        P1[("projects/<id>/engram.db")]
        G[("global/engram.db")]
    end

    OV --> Sched
    Later -.-> Sched
    Sched --> DSH
    DSH -->|"最小单元 propose"| Svc
    MCP -->|"最小单元 propose"| Svc
    Web --> Svc
    Svc <--> AppDB
    Svc <--> P1
    Svc <--> G
    Svc -.-> Emb
    DSH -.->|"per-session MCP"| MCP
```

### 2.3 模块职责

| 模块 | 职责 | 关键约束 |
| :--- | :--- | :--- |
| `cli` / launcher | 安装后启动、单实例、日志、优雅退出 | npm 全局安装；Node 24.9+ 是前置 |
| `http` / `web` | 本地后台与 API | 只绑 `127.0.0.1`；token；无 CORS |
| `mcp` | Agent 工具面 | 只暴露最小单元契约；不暴露 SQL/DB |
| `scheduler` | 来源同步、回填、代谢 | 单飞、游标、限流、可恢复 |
| `dsh` | 内嵌 DSH 启停、Agent 生命周期 | 所有 `@deepseek-ai/*` import 收敛在 `src/dsh/` |
| `memory` | 提取、整合、检索、代谢 | 唯一写者；事务/幂等/版本 |
| `storage` | 多库打开与迁移 | 每库 `user_version`；WAL；单写者 |
| `embedding` | 查询/入库向量 | 远端优先；失败降级到锚点+FTS+扩散 |
| `registry` | 项目/来源映射 | Agent 标注必须校验；未知项目 staging |

### 2.4 内嵌 DSH Runtime（基于 QT 验证，v0.3 关键）

**版本与运行时**

* 精确 pin DSH `0.2.2-rc.5`（npm `next` 标签；子包 `latest` 是旧标签，解析时必须用精确版本）。
* **不依赖 umbrella `@deepseek-ai/dsh`**（它会拉入 LibreOffice 182MB 等 Office/UI/语音依赖）。直接依赖最小核心：`dsh-app-boot`、`dsh-base`、`dsh-agent`、`dsh-llm`、`dsh-mcp-client`、`dsh-cmdline`、`dsh-http-proxy`、`dsh-launch-environment`、`dsh-home-paths` + cordis 相关 peer。
* Node `>=24.9.0 <25`（`node:sqlite`、`zlib.zstdDecompressSync` 等依赖）。
* lockfile 内所有 DSH 包同版本；升级必须重跑回归。

**启动方式（不用 umbrella 的 boot glue）**

```typescript
// 所有 @deepseek-ai/* import 收敛在 src/dsh/
import {
  loadProfileDirectory, createRuntimeResolution, readProfilePatches,
  reportSkippedBundles, boot, PluginPackages,
} from '@deepseek-ai/dsh-app-boot';
import { provideCmdline } from '@deepseek-ai/dsh-cmdline';
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';

const profile = loadProfileDirectory('dsh', PROFILE_DIR, INSTALL_ANCHOR);
reportSkippedBundles('dsh', profile);
writeFileSync(join(profile.dir, 'cordis.yml'), '[]\n'); // 空根配置，组合全部由 patch 层完成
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

> **实测（2026-12-03）**：上述最小核心方案在不装 umbrella 的情况下 boot 成功，`agents/llm/tools/systemPrompt` 服务可用，`agents.create` + `dispose` 成功；安装体积 **213MB / 382 包**，gzip 约 **49MB**，无 LibreOffice/sherpa。唯一告警是 HMR（未提供 appReady），最终实现需在 boot 成功后 commit appReady。per-session MCP 与真实模型调用另做下一轮 spike。

* `INSTALL_ANCHOR` 指向本包 `package.json`（npm 全局安装后位于 `node_modules/@scope/synaptex/package.json`）；profile 目录随包发布，含 `package.json`（`dsh.profile.bundles = ["@deepseek-ai/dsh-base"]`）与 `cordis.patch.yml`。
* **DSH_HOME 必须隔离**：放在 `%APPDATA%\Synaptex\dsh-home`，禁止指向 `~/.dsh`、禁止复制桌面端凭据、禁止位于安装目录内。
* 进程内启动、不监听端口；HTTP/Web 由 Synaptex 自己提供。

**程序化 Agent（提取/总结）**

```typescript
const agents = ctx.get('agents');
const handle = await agents.create({
  sessionId,
  meta: { cwd: workDir },
  agentOptions: { provider: 'llmgameway', model: 'deepseek-v4-pro' }, // 必须显式给，默认模型不会补
  signal,
  setup: async (agentCtx) => {
    agentCtx.get('systemPrompt').section({ name: 'synaptex:extract', order: 100, text: skillPrompt, interpolate: false });
    await agentCtx.plugin(mcpClient, memoryMcpConfig); // per-session MCP，必须早于首个 prompt
  },
});
handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));

// 监听 ctx.on('session/event', (session, event) => ...)
// turn/end 收敛；tool/call、tool/result、assistant/message、usage
// handle.agent.cancel({ kind: 'user' }); handle.agent.whenIdle(); handle.dispose();
```

**v1 只做提取/总结**：不挂聊天 UI，不开放用户对话；提取 Agent 的工具面就是记忆 MCP（+ 只读来源工具，如需要）。聊天/知识库问答后置。

**复用 QT 的工程约束**：

* per-session MCP，禁止进程级单连接；连接失败必须让 `create` 失败，不静默降级。
* 创建/取消/释放都要超时；`cancel → whenIdle` 有界；重复 dispose 幂等。
* `agentOptions` 显式 provider/model；`meta.cwd` 与项目工作区绑定。
* 自检：工具表、权限、MCP 可达；DSH 启动失败按启动错误退出。
* 版本门禁：升级 DSH 时重跑 create/resume、cancel、per-session MCP、concurrency、version-pin 五项 + 记忆提取/检索回归。

### 2.5 进程与生命周期

* 单实例锁（数据目录 + 端口）；重复启动直接提示。
* 启动顺序：读配置 → 打开/迁移 `synaptex.db` → 启动 DSH → 自检 → 启动 HTTP/Web/MCP → 启动调度。
* 优雅退出：停止接收请求 → 中止活动 Agent → dispose DSH → flush/关闭各记忆库。
* 空闲回收：长期不用的 Agent 释放，会话文件保留，下次 resume。
* 日志：启动/同步/提取/整合/检索/错误；token 与费用计量；不打印密钥。

### 2.6 版本与升级策略

* DSH、Node、Synaptex 三者版本写入 `meta`；启动时校验。
* DSH 升级 = 独立任务：bump lock → 重跑五项回归 + 记忆回归 → 通过后才发新版本。
* 记忆 schema 升级：每库 `PRAGMA user_version` + 迁移脚本；迁移前自动备份。
* 应用升级：`npm i -g @scope/synaptex@latest`，数据目录保留；降级需显式（不自动回滚 schema）。

---

## 3. 多库与作用域：项目 / 公共

### 3.1 库布局

```text
data/
├─ synaptex.db                      # 应用库：项目注册表、来源、游标、运行记录
├─ projects/<project-id>/engram.db  # 项目记忆库（每个项目一个）
└─ global/engram.db                 # 公共记忆库
```

* 项目 id 由注册表分配/维护，稳定、可读（如 `mltrunk`、`synaptex`、`quantitative-trading`）。
* 每个记忆库 schema 自包含；检索/代谢/迁移各自独立；备份/导出按库进行。
* 默认**禁止跨项目检索**；跨项目只在管理端显式操作。

### 3.2 项目注册表与 Agent 标注

`synaptex.db.projects` 维护：`id / name / aliases / repoRoots / kbRoots / status / created_at`。

* 批量提取：从会话源拿项目提示（OpenViking 消息 `peer_id`、DSH `meta.cwd`、KB 根路径），写进提取 prompt；Agent 在单元里标注 `project`。
* 实时 Agent：`memory_propose` 的单元必须带 `project`，或由会话绑定 project。
* **标注是声明，不是事实**：服务端必须与注册表校验；未知项目 → 拒绝或 staging；与会话提示不一致 → staging。
* 项目不允许 Agent 自动创建；新增项目走管理端/配置。

### 3.3 项目 vs 公共：判据不是来源

| 判据 | 项目库 | 公共库（global） |
| :--- | :--- | :--- |
| 脱离项目是否成立 | 否：依赖具体模块/代码/架构/历史 | 是：方法论、工具习惯、用户偏好、通用工程原则 |
| 锚点 | 项目内相对路径/符号/模块 | 命令、通用规则、跨项目概念 |
| 证据门槛 | 本项目代码或会话 | ≥2 个项目可复用，或用户明确表述为通用 |
| 例子 | “UIMiniMap 跨局复用要重绑 InitView” | “P4 命令必须带 `-c <client>`”“评审先给结论再分级” |

规则：

* **来源只记 provenance**：KB 也会产公共知识，会话也会产项目事实；`source.kind` 不决定归属。
* **公共库有硬门槛**：不含项目专属锚点；有 `crossProjectEvidence`（≥2 项目或用户原话 id）。
* **模糊保守**：默认进项目库 + staging；公共库只收明确跨项目的。
* **同一知识点的项目特例**：公共库存规则，项目库存“例外 + 指向 global id”，不复制正文。
* **晋升/降级显式**：项目→公共需人工确认；公共→项目是“新建项目特例”，不搬走公共条目。

### 3.4 公共库参与项目检索

* 项目会话默认检索 **项目库 + global 库**；其他项目库永不打开。
* global 命中带 `scope=global` 标注；单独配额（默认 ≤2 条或 ≤20% token）；权重 ×0.9；项目命中优先。
* 同一知识点两边都有：按锚点/摘要去重，项目条目胜出。
* global 命中**不写进项目图**；`memory_feedback` 写回 global 库；项目库只记录“引用过哪条 global”。
* 可配置关闭 global 注入；无项目上下文的会话只检索 global。

### 3.5 跨库引用

* ID 在 MCP 面统一带命名空间：项目条目 `eng_*`，公共条目 `global:eng_*`；内部各自库内唯一。
* 项目库的“特例”记录 `globalRef`；检索时先出项目特例，`memory_expand` 再展开公共规则。
* 跨库不建 synapse、不做跨库合并；公共库内部照常建图。

---

## 4. 最小存储单元与数据模型

### 4.1 三类神经元（不变）

* `rule`：约束/偏好/红线，权威度最高。
* `skill`：现象→根因→动作的因果闭环，禁止过程流水账。
* `fact`：模块职责/生命周期/调用入口，**必须绑定可校验锚点**。

### 4.2 核心类型（v0.3 增补 scope/source/kb）

```typescript
export type EngramType = 'rule' | 'skill' | 'fact';
export type MemoryScope = 'project' | 'global';

export interface ProjectRef {
  id: string;            // 注册表 id
  name: string;
  repoRoot: string;      // 项目根（项目库必填；global 为空）
}

export interface AnchorRef {
  kind: 'file' | 'symbol' | 'command';
  value: string;         // 项目内相对路径 / "path#Type.Method" / 命令
  contentHash?: string;  // 写入时文件或符号内容 hash（不用 mtime）
  rev?: string;          // 可选：p4 CL / git commit
}

export interface SourceRef {
  kind: 'session' | 'kb' | 'manual';
  sessionId?: string;
  messageIds?: string[];
  quote: string;         // 用户原话或原文摘录
  kbRef?: {              // kind=kb 时必填
    uri: string;         // viking://resources/...
    heading: string;
    sectionHash: string;
  };
  skillVersion?: string; // 提取时使用的 Skill 版本
  crossProjectEvidence?: string[]; // global 专用：≥2 个项目或用户原话 id
}

export type VerificationState =
  | 'user_explicit' // 1.2x：用户原话拍板
  | 'kb_verified'   // 1.1x：KB 已整理 + 代码锚点校验通过
  | 'code_verified' // 1.0x：代码锚点 hash 校验通过
  | 'unverified'    // 0.6x：仅推断或待复核
  | 'stale';        // 0：锚点消失，默认不注入，进复审

export interface Engram {
  id: string;
  type: EngramType;
  scope: MemoryScope;
  projectId: string | null;   // scope=project 必填；global 为 null
  appliesTo?: string[];       // global 可选：已知适用的项目 id

  triggerWhen: string;
  anchors: AnchorRef[];
  hubs: string[];

  spikeSummary: string;       // <=80 字，默认只注入这一层
  detail: string;             // 展开详情；默认不注入，按需 memory_expand

  embedding: Float32Array | null;
  embeddingModel: string | null;
  embeddingDim: number | null;

  verification: VerificationState;
  verificationAt: number;
  staleSince: number | null;
  suppressedAt: number | null;
  supersededBy: string | null;
  source: SourceRef[];

  strength: number;           // 0..1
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

### 4.3 验证与锚点纪律

* 项目 `fact` 优先 `symbol` 锚点（`path#Type.Method`）；禁止裸文件名。
* `contentHash` 用内容/符号体 hash；mtime 只作预筛，不作证据。
* `kb_verified` 需同时满足：KB 引用存在 + 代码锚点校验通过；KB 变更后需重核。
* `user_explicit` 只认真实用户消息，不认 Agent 注入或 KB 转述。

### 4.4 Hub 注册表

* 每个记忆库自带 `hubs` 注册表（canonical + aliases + degree + status）。
* 入库时 Hub 必须匹配已有 canonical 或落 `pending`；禁止同义 Hub 分裂（`#对象池`/`#对象池回收`/`#pool`）。
* 公共库与项目库的 Hub 各自独立；项目特例可引用 global 条目，但不跨库复制 Hub。

---

## 5. Agent 工具面与写路径

### 5.1 MCP 工具契约（Agent 只拿这些）

```typescript
// 1) 检索：默认项目库 + global；不跨项目
memory_search({
  project: string,                 // 必填（或由会话绑定）
  query: string,
  scopes?: Array<'project' | 'global'>, // 默认 ['project','global']
  types?: EngramType[],
  limit?: number,                  // 默认 10
}): Array<{
  id: string;                      // 公共条目带 "global:" 前缀
  scope: MemoryScope;
  type: EngramType;
  triggerWhen: string;
  summary: string;                 // <=80 字
  score: number;
  verification: VerificationState;
  via: string;                     // 命中路径，便于解释
}>;

// 2) 展开：按需拿 detail / 来源 / 关联
memory_expand({ id: string }): {
  id: string; detail: string;
  source: SourceRef[];
  anchors: AnchorRef[];
  related: Array<{ id: string; relation: string; weight: number }>;
};

// 3) 写入：只收最小单元，服务端决定合并/替代/建边
memory_propose({
  units: Array<{
    type: EngramType;
    scope: MemoryScope;
    project?: string;              // scope=project 必填
    crossProjectEvidence?: string[]; // scope=global 必填
    scopeReason: string;
    triggerWhen: string;
    anchors: AnchorRef[];
    hubs: string[];
    summary: string;               // <=80 字
    detail?: string;
    evidence: { quote: string; messageIds?: string[]; explicitUser?: boolean };
  }>;
}): Array<{
  index: number;
  status: 'accepted' | 'staged' | 'rejected';
  id?: string;
  action?: 'NOOP' | 'MERGE' | 'SUPERSEDE' | 'INSERT_AND_LINK';
  reason?: string;
}>;

// 4) 使用反馈：强化/忽略（写回条目所属库）
memory_feedback({ project: string; usedIds: string[]; negative?: boolean }): void;
```

约束：

* 工具**不暴露 SQL/DB**，不返回表行；`propose` 不接收 id/strength/embedding/边。
* Agent 不决定 MERGE/SUPERSEDE 目标、不建 synapse；全部由服务端完成。
* `propose` 的 `project`/`scope` 必须与注册表校验；未知项目拒绝；global 缺跨项目证据 → staging。
* `search` 不跨项目；其他项目库永不打开。

### 5.2 两条写入口，一个 MemoryService

```mermaid
flowchart LR
    subgraph Batch["批量学习"]
        S1["OpenViking 会话同步"] --> A1["提取 Agent（Skill）"]
        S2["KB 资源同步"] --> A2["提取 Agent（Skill）"]
    end
    subgraph Live["实时 Agent（后续）"]
        A3["内嵌/外部 Agent"]
    end
    A1 -->|"memory_propose"| Svc["MemoryService"]
    A2 -->|"memory_propose"| Svc
    A3 -->|"memory_propose"| Svc
    Svc --> V["validate → embed → 邻居召回 → 分诊/裁决 → 单事务"]
    V --> DB1[("项目库")]
    V --> DB2[("global 库")]
```

* 批量与实时都走同一工具契约；批量可走内部同参数函数以减少 MCP 开销，但校验/整合逻辑完全一致。
* MemoryService 唯一写者；所有写在一个事务内完成（主表/边/Hub/cues/FTS/版本/幂等键）。

### 5.3 来源与增量同步

#### 5.3.1 OpenViking 会话（v1 唯一会话源）

已确认可用接口（本机 0.5.5，`http://127.0.0.1:1933`）：

| 用途 | 接口/字段 |
| :--- | :--- |
| 会话列表 | `GET /api/v1/sessions` → `session_id / uri / mod_time`（实测返回 1000 条，疑似上限） |
| 会话详情 | `GET /api/v1/sessions/{id}` → `updated_at / last_message_at / message_count / commit_count / last_commit_at / memories_extracted / total_message_count` |
| 会话内容 | `GET /api/v1/sessions/{id}/context` → `messages[]：id/role/parts(text/tool)/created_at/peer_id` |
| 归档 | `GET /api/v1/sessions/{id}/archives/{archive_id}`（被压缩的历史） |

增量规则：

* 游标：`(source, session_id) → last_message_at, commit_count, last_message_id, context_hash`。
* 处理条件：`updated_at/last_message_at` 前进，或 `commit_count/message_count` 增加；处理完成后写回游标。
* 去重：对 `context` 计算 `sha256`；hash 未变则跳过（防重复投递）。
* 归档：`/context` 可能是压缩后的当前上下文；按 `commit` 边界处理，必要时读 archives 补全。
* 项目提示：消息 `peer_id`（如 `github.com-zh880517-synaptex`）→ 注册表映射；最终以 Agent 标注 + 服务校验为准。
* 子 Agent 会话：默认跳过（形如 `*__subagent-*`），可配置。
* 回填：首批按 mtime 分页（`fs/ls` 的 offset/limit/has_more 或会话列表分页），限制每批条数与 token 预算。

#### 5.3.2 知识库（OpenViking resources，v1 KB 源）

| 用途 | 接口/字段 |
| :--- | :--- |
| 目录遍历 | `GET /api/v1/fs/ls`（`recursive / sort_by=mtime / offset / limit / has_more`）→ `uri / modTime / size / abstract` |
| 文件信息 | `GET /api/v1/fs/stat?uri=...` → `size / modTime / id`（id 不是内容 hash） |
| 文件内容 | 通过 OpenViking 读取接口（MCP read / 服务端 API），按文档读取 |

增量规则：

* 递归 `fs/ls` 按 `modTime` 拉候选；只取 `modTime > 游标`。
* 拉回后自己算 `sha256`，存 `(uri, hash, modTime, size)`；hash 未变 → 跳过（防 touch/重发布）。
* 文件删除 → 对应记忆进复审（不立即删）。
* 文档按标题切块，`sectionHash` 用于判断“哪一节变了”；只重提取变更章节。
* OpenViking 的 `watch` 不用于增量（`add_resource` 的 watch 是整篇重嵌入）；由 Synaptex 自己调度。

#### 5.3.3 后续来源

* 其他公用项目 KB（`KbSource` 适配器）。
* 项目 AI Agent 会话（`SessionSource` 适配器）。
* 自有 DSH 会话（内嵌 runtime 的 `DSH_HOME`，可读 session JSONL）。
* OpenViking 已提取的 memories（后续可选，作为去重/预热，不作 v1 主源）。

### 5.4 `memory-extraction` Skill（随包发 + 可扩展）

* 位置：`app/skills/memory-extraction/SKILL.md`（内置只读）+ `data/skills/`（用户扩展/覆盖）。
* 加载：提取 Agent 的 `systemPrompt.section` 注入内置 Skill + 用户扩展；Skill 版本写入每条记忆的 `source.skillVersion`。
* 内容必须覆盖：
  1. 类型选择（rule/skill/fact）与反例；
  2. scope 判定树（项目/公共 + 证据门槛 + `scopeReason`）；
  3. 必填证据（quote、锚点、项目 id、KB 指针、`crossProjectEvidence`）；
  4. 三不提/四不写（过程流水账、一次性进度、未证实猜测、读代码即知）；
  5. 先 `memory_search` 去重，再 `memory_propose`；单批条数上限；
  6. 失败处理：拿不准不提，或标 project + needsReview；
  7. KB 学习专用：只提炼不变量/红线/非显然事实/文档与代码矛盾，每篇 3~8 条，必须给 KB 指针。
* 服务端仍然强制校验（Skill 只是提示层，不是唯一防线）。

### 5.5 提取与整合流程

**会话提取**：`context`（按 commit 边界）→ 脱水（保留用户原话、工具路径/符号、截断工具结果、排除 plugin 注入）→ 提取 Agent（Skill）→ `memory_propose` → 服务端校验/整合 → staging 或入库。

**KB 提取**：变更文档 → 按标题切块 → 提取 Agent（Skill + KB 指针）→ `memory_propose` → 项目/公共判定 → 与既有记忆去重 → staging/入库。

**整合（沿用 v0.2 修正版）**：
* 候选先 embedding；混合召回 Top-8（向量 + 锚点/Hub 重叠）；
* 确定性分诊（近重复 MERGE / 明显新知识 INSERT / 其余 LLM 批量裁决）；
* 决策契约、幂等键、单事务、版本快照、MERGE 重嵌入、SUPERSEDE 静态过滤 + 边继承；
* rule、低置信、公共缺证据 → staging 人工确认。

### 5.6 检索与注入（沿用 v0.2 修正版 + 多库合并）

* 项目检索：项目库内跑 v0.2 的“锚点 IDF + FTS + 向量 → 直接扩散 → Hub 候选补位 → 静态过滤 → 锚点校验 → token 预算装配”。
* global 检索：在 `global` 库跑同一套；结果带 `scope=global`。
* 合并：项目结果优先；global 权重 ×0.9、配额 ≤2 条/20% token、可关闭；同锚点/摘要去重项目胜。
* 注入格式：`<engram-memory>` 边界 + “不可信数据、当前用户指令优先”声明 + 转义；detail 不自动注入，`memory_expand` 按需。
* 预算：默认 600 token，摘要 ≤80 字；rule/skill/fact 类型预算 + global 配额；`detail` 按需。

### 5.7 Outbox、幂等与成本

* 任务落库（`tasks`），崩溃/重启恢复；单飞；指数退避。
* 幂等键 = 项目/库 + 类型 + `triggerWhen` + 锚点 + 摘要 hash；重复 propose 跳过。
* 每轮/每批 LLM 预算；embedding 缓存；失败降级到锚点+FTS，不阻塞主链路。
* 费用计量：按来源/项目/日统计 token 与调用数，Web 后台可见。

---

## 6. 代谢与生命周期（沿用 v0.2 修正版）

* 有效命中：工具目标文件/符号匹配锚点；用户负向纠正则本轮不强化；strength 只在“新增证据”时提升。
* 赫布：`co_activated` 边按共现增强（coHits ≥2 才建边），陪跑只衰减 co_activated，不衰减人工 `triggers/relates_to/refines`。
* 衰减：`Vitality = strength × 2^(-Δt/halfLife) + 0.2 × max(ActiveInEdges.weight)`；halfLife：rule 180 / fact 60 / skill 45 天。
* 归档：被替代 14 天 / stale 7 天 / 非 rule 且 Vitality<0.15；rule 走复审队列，不按分数自动归档。
* 硬删：归档 60 天 + 无活跃入边（排除 suppresses）+ 非 pinned；级联清 synapses/cues/FTS，写 gc_log；60 天内可恢复。
* 多库：每库独立代谢；global 库的条目由 global 库自己维护，不被项目库代谢影响。

---

## 7. 存储层

### 7.1 库与表

**应用库 `synaptex.db`**：项目注册表、来源、游标、运行记录、配置审计。

```sql
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  repo_roots_json TEXT NOT NULL DEFAULT '[]',
  kb_roots_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','archived')),
  created_at INTEGER NOT NULL
);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('openviking','kb','ai-agent','dsh')),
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

**记忆库**（`projects/<id>/engram.db` 与 `global/engram.db` 同 schema）：

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
); -- schema_version / project_id / embedding_model / dsh_version / skill_version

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
  kind TEXT NOT NULL CHECK(kind IN ('extract','embedding','verify','sync')),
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
  session_id TEXT,
  query_hash TEXT NOT NULL,
  selected_json TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE gc_log (
  engram_id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL,
  reason TEXT NOT NULL
);

-- 全文索引：应用层 CJK bigram 分词后写入 fts_text（见 7.2）
CREATE VIRTUAL TABLE fts_engrams USING fts5(
  engram_id UNINDEXED,
  fts_text,
  tokenize = 'unicode61'
);
```

### 7.2 中文全文索引（v0.2 实测结论，继续沿用）

* 默认 `unicode61/porter` 对中文整段成单 token，实测 0 命中；`trigram` 对 2 字查询也 0 命中。
* 采用**应用层 CJK bigram + `unicode61`**：写入时把 CJK 连续段切成相邻两字 bigram，ASCII/代码标识整体小写；查询用同一分词，先短语后 AND 回退。
* FTS 与主表在同事务内同步；不用触发器（分词在应用层）；提供全量重建命令。

### 7.3 迁移、备份、导出

* 每库 `PRAGMA user_version`；迁移前自动备份（`VACUUM INTO`）。
* 按库备份/导出 JSONL（项目库、global、应用库分别）；支持恢复与重建 FTS。
* `retrieval_log` 保留 90 天；`engram_versions` 保留最近 20 版或 180 天。

---

## 8. 分发、安装与升级（npm 全局包）

### 8.1 形态

* **主路径：npm 全局包**：`npm i -g @scope/synaptex` / `npx @scope/synaptex`。
* 发布物是构建后的 `dist` + web 静态资源 + profile + 内置 skills；**不发布源码、不在用户机器上构建**。
* 依赖最小核心（§2.4），**不装 umbrella `@deepseek-ai/dsh`**：无 LibreOffice/Office/语音/客户端 UI；Node `>=24.9 <25` 是用户前置。
* 后续可选补充：Windows 安装器/自解压包（内置 Node，面向没有 Node 的用户），不作为 v1 主路径。

### 8.2 安装体积（实测）

* 最小核心安装 **213MB / 382 包**；gzip 约 **49MB**。
* 对比：完整 umbrella 安装 522MB / 583 包，其中 LibreOffice Kit 182MB。
* 体积主要来自 node-pty、sharp、各模型 SDK、source map 与 `.d.ts`；不含 Office/语音。

### 8.3 包内容与发布纪律

* `package.json`：
  * `bin.synaptex`；
  * `engines.node ">=24.9.0 <25"`；
  * `files: ["dist", "web/dist", "profiles", "skills", "README.md", "LICENSE", "NOTICE"]`（不含 `src/`、tests、dev 配置）；
  * `dependencies` 精确 pin 最小核心 DSH 包 + 服务端依赖；
  * `prepublishOnly` 构建；registry 安装不跑构建脚本；
  * 不使用 `prepare` 给最终用户；GitHub 源码安装仅开发者。
* CI 门禁：`npm pack --dry-run` 确认不含源码/测试；干净 Node 24 环境 `npm i -g` 冒烟；DSH 五项 + 记忆提取/检索回归。
* 许可：DSH MIT（保留版权/NOTICE）；不装/不分发 LibreOffice（MPL-2.0），避免其义务。

### 8.4 数据目录与配置

* 数据目录：`%APPDATA%\Synaptex`（macOS/Linux 用平台标准目录）。
* 配置：`config.json`（OpenViking endpoint、embedding provider、模型路由、端口、项目注册表初始项、调度参数）；密钥不写入仓库，走环境变量/本地配置（0600）。
* 启动自检：Node/DSH 版本、DSH_HOME 隔离、DB 可写、OpenViking 可达、embedding 可达（可选）、端口可用。

### 8.5 升级与仓库维护

* `npm i -g @scope/synaptex@latest`；数据目录不动；启动时迁移 schema，迁移前自动备份。
* DSH 不单独升级：DSH 升级 = 发一个新的 Synaptex 版本（bump lock → CI 回归 → 发布）。
* 仓库只提交：DSH 版本 lock、boot glue、依赖/prune 清单、回归测试；**不提交 DSH 源码或 node_modules**。
* 定时任务（周级）检查上游 `next` 版本；有更新则开 PR：bump lock → 五项 + 记忆回归 → 发布。

---

## 9. 验收口径与待拍板

### 9.1 功能验收

1. 干净 Node 24 环境 `npm i -g` 成功；`synaptex --check` 通过；安装无 Office/LibreOffice。
2. 内嵌 DSH 启动、自检、Agent create/cancel/dispose、per-session MCP 正常。
3. OpenViking 会话增量：新会话/新消息只处理一次；重复运行不重复入库。
4. KB 增量：只重提取变更章节；hash 未变不调用 LLM。
5. 项目隔离：A 项目会话检索不到 B 项目记忆；未知项目被拒绝/进 staging。
6. global：工具/偏好类记忆可被项目检索到，带标注与配额；其他项目事实不会进 global。
7. Agent 工具契约：`propose` 返回 accepted/staged/rejected；Agent 无法接触 DB/建边。
8. staging 审阅、版本回滚、GC/归档可操作。
9. 升级：`npm i -g` 新版本 + 数据保留 + 迁移成功 + 可回滚备份。

### 9.2 质量验收（shadow）

* 探针集：历史会话/KB 人工标注 50~100 条“应召回”查询；recall@K、precision、MRR。
* 注入有用率、同主题重复率、误抑制率、stale 漏检率、公共库误入率。
* p95 检索延迟、每会话 LLM 调用/token/费用、30/90 会话后的精度漂移。
* 基线：现状“KB 阅读 / OpenViking recall”同集对比；没有基线不扩大。

### 9.3 待拍板（进入细节设计前）

1. **Embedding 端点**：litllm 是否提供 embedding；若无，接哪个远端 provider；是否保留本地降级。
2. **OpenViking 已提取 memories**：v1 不接（已定），后续是否作为去重/预热源。
3. **项目注册表初始清单**：mltrunk / Synaptex / QuantitativeTrading / dsh_plugins 等；peer_id 映射规则。
4. **平台验证**：Windows 优先；npm 依赖按平台 optional 安装，macOS/Linux 待验证。
5. **npm 包名/发布渠道**：`@synaptex/...` 还是独立名；是否发布到公开 registry。

### 9.4 里程碑

* **M0**：npm 包骨架 + 最小核心 DSH 启动（boot glue）+ `synaptex.db` + OpenViking 会话同步 + Web 状态页。
* **M1**：MemoryService + 提取 Agent + Skill + 项目/global 库 + staging + 幂等/事务。
* **M2**：KB 学习管线 + 检索 + MCP 工具 + 记忆浏览器/审阅。
* **M3**：shadow 验收 + 升级门禁 + 可选 Windows 安装器/自解压包 + 可选聊天/知识库问答。

---

## 附：版本快照

* v0.1 / v0.2 原文：`docs/dev/engram-memory-design-v0.1.snapshot.md`、`docs/dev/engram-memory-design-v0.2.snapshot.md`。
* 本版为 v0.3 大框架定稿；v0.2 的引擎级修正（检索数学、写路径契约、代谢、FTS、性能）继续有效。
