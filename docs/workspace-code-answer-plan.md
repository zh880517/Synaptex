# 工作区代码增强与 `synaptex_answer` 一站解答 — 开发方案（定稿）

> 日期：2026-12-15
> 状态：定稿；可直接按本文开发。本文第 3 节决策与第 13 节契约不得在实现时自行更改。
> 范围：MCP 工具面、工作区→知识库组映射、CodeGraph 检测/同步、内嵌 DSH 工具与 `synaptex_answer` 流程、设置页、测试与验收。
> 不在范围：HTTP/Web 新增代码搜索、CodeGraph 自动 init、代码引用二次校验、后续文档整理流程。

## 1. 目标

1. 对外 MCP 只保留 **`synaptex_answer`** 一个工具，作为“一站式解答”入口：调用方 AIAgent 一次调用即可拿到最终答案，不再拿着 MCP 返回的搜索内容自己推导、再搜索。
2. 由 Synaptex 内嵌 DSH 在**同一次请求内部**完成知识库命中、判断、代码检索（CodeGraph/grep）、读取、整理和引用；内部可以多轮调用工具，但调用方看不到过程。
3. 正常返回只包含回答所需的内容，不附带 KB 命中列表、搜索过程、工具信息、JSON 引用字段等额外内容。
4. 通过“工作区 → 知识库组（如 `mlbb`）”和“按需检测 CodeGraph”让代码读取有明确的范围与后端选择，为后续基于代码与工作区整理/补充文档留下基础数据。
5. 替换原来的 `synaptex_search` / `synaptex_expand` MCP 工具，降低 MCP 工具 schema 占用的上下文；这两个检索能力保留在内嵌 DSH 的内部工具和 HTTP/Web 接口上。

## 2. 设计原则（冻结）

- **一站解答**：`synaptex_answer` 正常调用必须返回最终答案正文；不返回“搜索结果/请再搜索/需要更多信息”之类的中间内容。
- **调用方不做检索循环**：代码检索、KB 不足判断、证据整理全部在 Synaptex 内嵌 DSH 中完成；调用方不应为了补信息再次发起搜索。
- **最小输出**：正常结果只含答案正文，以及正文内必要的代码引用；不返回 KB `results`/citations、不返回 JSON 引用结构、不返回工具列表或调试信息。
- **不要求调用方感知 DSH**：调用方不会看到 DSH 状态或相关提示。
- **DSH 不可用/未产出答案是唯一回退例外**：此时无法生成答案，返回 KB 命中供调用方使用（因为原来的 KB MCP 工具已撤掉）；回退结果不包含代码检索结果，也不提示 DSH。
- **内嵌 DSH 负责代码查询参数**：CodeGraph 需要符号/文件/关键词等参数，参数由内嵌 DSH 根据问题与 KB 命中生成；Synaptex 的确定性代码不从文本里猜参数，没有 LLM 就不做代码检索。

## 3. 已确认决策

| 主题 | 决策 |
| :--- | :--- |
| 对外工具 | 只保留 `synaptex_answer`；`synaptex_search`、`synaptex_expand` 从 MCP 工具面撤掉（内部 DSH 工具与 HTTP/Web 检索能力保留） |
| 调用接口 | `synaptex_answer` 新增非必填 `workspace`（项目根绝对路径）；不传时仍走现有 fast/deep/auto 逻辑 |
| 工作区路径来源 | 调用方每次调用显式传绝对路径；不依赖 MCP 自动传工作区/roots |
| 组映射存储 | 独立的映射文件，不放 `config.json`；设置页新增“工作区”编辑页维护 |
| 组定义 | 组 = 现有 KB source 的 `id`（如 `mlbb`）；一个工作区只对应一个组；按路径/路径前缀匹配，最长前缀优先 |
| 未命中组 | 不查 KB；直接走代码（CodeGraph，不可用/失败回退 grep） |
| 组命中时 KB 范围 | 该组对应的 source + global source；带 `workspace` 时忽略调用方 `project`/`scopes` |
| CodeGraph 生效条件 | 本机找到 `codegraph` 可执行文件 + 工作区 `.codegraph/` 索引可读；不自动 `init` |
| CodeGraph 检测缓存 | 仅内存：检测到可用后缓存到进程重启或后续调用失败；检测到不可用不缓存，下次请求再检测 |
| 索引过期 | 使用前自动 `sync`；`sync` 失败则本次按不可用处理，回退 grep |
| 处理流程 | 带 `workspace` 统一走内嵌 DSH 带工具流程（不再按 fast/deep 区分）；不传 workspace 保持现有模式 |
| KB 不足判定 | 由内嵌 DSH 判断；带 `workspace` 时绕过现有 answerability 直接弃权门禁 |
| 代码读取 | 内嵌 DSH 同时拥有 CodeGraph（符号/结构）和 grep（文本）工具，自己生成参数并选择；CodeGraph 不可用时只用 grep |
| 代码引用要求 | 即使 KB 足够，也要读取相关代码并给出代码引用；读不到代码时仍返回基于 KB 的 DSH 答案，只是没有代码引用 |
| 代码引用形式 | 直接写在答案正文里，使用 workspace 相对路径（例如 `src/gateway.ts:60-80`）；不单独返回 JSON 字段 |
| 引用校验 | Synaptex 不校验正文中的代码引用（按已确认，由 DSH 负责） |
| 正常输出 | 纯文本答案（可含 Markdown），只含必要内容；不返回 KB `results`/citations |
| DSH 不可用/未产出答案 | 返回 KB 命中（原检索接口形态），不回传代码结果、不返回 DSH 提示 |

## 4. 对外契约

### 4.1 MCP 工具面

| 之前 | 现在/目标 |
| :--- | :--- |
| `synaptex_search`、`synaptex_answer`、`synaptex_expand` 三个工具 | `synaptex_answer` 一个工具 |

- `tools/list` 只应出现 `synaptex_answer`。
- `synaptex_search` / `synaptex_expand` 的注册从 MCP 移除；对应能力在 `AnswerService` / 内嵌 DSH 内部继续存在。
- HTTP `/api/search`、`/api/section`、`/api/answer` 与 Web 页面保持现有接口（本次不新增代码搜索 HTTP API）。
- `/api/integration/agents` 的工具清单、手动接入提示词、设置页工具说明同步改为只有 `synaptex_answer`。

### 4.2 `synaptex_answer` 输入

| 参数 | 说明 |
| :--- | :--- |
| `query` | 问题；必填 |
| `workspace` | 非必填；项目根绝对路径。传了才进入工作区代码增强流程（统一内嵌 DSH 带工具流程） |
| `topK` | 保留；带 workspace 时作为 KB 候选数量上限（如无组映射则不使用） |
| `mode` | 保留给不传 workspace 的旧流程；带 workspace 时忽略（统一走 DSH 工具流程） |
| `project` / `scopes` | 保留给不传 workspace 的旧流程；带 workspace 时忽略（由组 source + global 决定） |

规则：

- `workspace` 必须是非空绝对路径；不存在/不是目录时返回 `isError`（明确错误文案，不进入回答流程）。
- 路径按 `path.resolve` 规范化、去掉尾部分隔符后再查映射；Windows 比较不区分大小写，POSIX 区分大小写；不做 symlink 解析。

### 4.3 `synaptex_answer` 输出

**正常成功（内嵌 DSH 可用且产出了答案）**

- 一个 MCP text content：最终答案正文（纯文本，可为 Markdown）。
- 带 `workspace` 且读到了代码时，代码引用直接写在正文里，如：

```text
技能释放后由 Gateway 按 section 排序返回；
【检索】逻辑在 `src/gateway.ts:60-80`，`rankSections` 在 `src/kb/section.ts:195-230`。
```

- 不返回：KB `results`、KB citations 字段、代码结果数组、工具调用记录、DSH 状态。
- 不带 `workspace` 时：MCP 层调用现有 `AnswerService`，把 `answer.points[].text` 按顺序用 `\n` 连接成纯文本正文；不附带 `results`/citations；没有代码引用。若 `answer.points` 为空（弃权或未产出答案），按 DSH 未产出答案处理，走下一条回退。

**内嵌 DSH 不可用/未产出答案（唯一回退）**

- 返回 JSON 文本形式的 KB 命中，沿用原 `synaptex_search` 的结果形状，便于撤掉 KB 工具后调用方仍可使用：

```json
{
  "query": "技能施法主链路",
  "degraded": false,
  "results": [
    { "uri": "viking://...", "heading": "...", "rank": 1, "score": 0.9, "snippet": "..." }
  ]
}
```

- 回退结果不包含代码检索结果；不返回 DSH 相关字段/提示。
- JSON 字段固定为：`query`、`degraded`、`results`（每项含 `uri/heading/rank/score/snippet`，多 source 时含 `source/project/scope`），以及按需出现的 `error`/`partial`/`sources`；不启用记忆工具联邦，不出现 `toolRefs`/`federation`。
- 带 workspace 但未命中组映射时，属于“没有 KB 可用”，返回空 `results: []`，不回退到其它组。
- 不带 workspace 时，按原有 `project` / `scopes` 取 KB 命中。
- 若内嵌 DSH 启动失败、无 LLM key、运行超时或未能产出答案，也走这一回退。

### 4.4 兼容性变化

- 这是有意的破坏性变更：MCP 工具从 3 个减为 1 个；正常 `synaptex_answer` 返回从含结构字段的 JSON 变为纯文本答案。
- 旧的 `synaptex_search`/`synaptex_expand` 调用方迁移到 `synaptex_answer`，或使用 HTTP `/api/search`、`/api/section`。
- `synaptex_answer` 的旧 `results` 字段不再在正常成功时返回；只在 DSH 不可用回退时以 KB 命中 JSON 的形式出现。
- HTTP `/api/answer` 的 JSON 契约保持现状（不新增 workspace 分支），MCP 层负责把结果转换成纯文本。

## 5. 工作区与知识库组

### 5.1 工作区记录

工作区记录包含两部分来源：

| 字段 | 来源 | 生命周期 |
| :--- | :--- | :--- |
| 路径 → 知识库组 | 设置页维护的独立映射文件 | 持久保存 |
| CodeGraph 是否可用/版本/索引状态/检测时间/失败原因 | 内嵌运行时检测 | 仅内存，不落盘 |

“是否开启 CodeGraph”是自动检测结果（CLI 可执行 + 可读索引），不是配置文件的持久开关。本阶段不做人工 `enabled` 开关。

### 5.2 映射文件

位置：`<dataDir>/workspaces.json`（单独文件，不进 `config.json`）。结构：

```json
{
  "version": 1,
  "workspaces": [
    { "path": "D:\\GitHub\\mlbb", "group": "mlbb" },
    { "path": "D:\\GitHub\\synaptex", "group": "synaptex" }
  ]
}
```

规则：

- `path` 必须是绝对路径；保存前做词法规范化（去尾部分隔符等）。
- 保存时不要求该目录当前存在；请求时目录不存在按 `workspace` 输入错误处理。
- 规范化后完全相同的路径只允许出现一次；允许路径前缀重叠，匹配时取最长前缀。
- 匹配规则：工作区路径等于或位于映射路径之下即命中；多个命中取**最长路径前缀**（按路径段比较，不能用纯字符串前缀，避免 `mlbb` 误匹配 `mlbb2`）。
- 一个工作区只有一个组（整条匹配结果只取一个 `group`）。
- `group` 必须是 `resolveSources(config)` 中存在的 source `id`；保存时校验。若之后 source 被删除，读取时视为未映射并记录一条警告，直到用户在设置页修正。
- 未命中任何映射：不查 KB（包括 global），直接走代码检索。
- 映射保存使用原子写（临时文件 + rename）；写接口与现有设置页写接口一样做 CSRF 守卫。
- 映射文件不存在视为空映射；非法条目在读取时忽略并记录警告；文件由设置页写出，保存时会拒绝非法条目。

### 5.3 设置页 / 接口

- 在设置页（现有设置弹框）新增“工作区”分区/编辑页：
  - 表格列出 `路径` 与 `组`；
  - 组下拉来自当前 KB source 列表；
  - 支持新增、删除、修改、保存；
  - 路径为空、非绝对路径、重复路径、组不存在等给出字段级错误；
  - 不做“保存即检测 CodeGraph”；CodeGraph 检测仍在首次使用该工作区的请求中进行。
- 接口固定为：
  - `GET/HEAD /api/settings/workspaces` → `{ version, workspaces:[{path, group}], digest }`；
  - `PUT /api/settings/workspaces` → body `{ workspaces, expectedDigest }`（`expectedDigest` 必填），校验并原子写文件，成功返回同 GET 的最新视图；
  - 仅写接口需要 CSRF；读接口与现有只读接口相同，不需要 CSRF；
  - 字段非法（路径为空/非绝对/重复、组不存在等）→ 400 字段级错误；`expectedDigest` 与当前文件不一致 → 409 `ECONFLICT`；错误体沿用现有 `{error:{code,message,fields?}}`；
  - 无 console 依赖 → 503；方法不匹配 → 405；GET/HEAD 不写盘。
- `digest` 使用与现有设置接口相同的摘要约定，对映射文件内容计算。
- 组下拉列表由前端复用 `/api/settings/sources` 返回的当前 KB source 列表，不新增接口。
- 该文件不写入 `config.json`，不参与配置导出/备份。

### 5.4 组如何作用于 KB 检索

- 组始终是单一 KB source id。
- 带 workspace 且命中组时，KB 检索范围 = **该组对应的 source + 所有启用的 global source**（同一 source 只计一次）。
- 若组对应 source 处于 disabled，该 source 不参与检索，global source 仍参与；若 source 已不存在，按未命中组处理。
- 带 workspace 时忽略调用方的 `project` / `scopes`（它们只用于不带 workspace 的旧流程）。
- 不命中组时，不进行任何 KB 检索，也不向内嵌 DSH 注册 KB 工具。
- 实现上需要给内部检索上下文增加“按 source id 限定 + global”的表达能力；现有 `SearchContext` 只有 `project`/`scopes`，需扩展内部字段，但不要改变 HTTP `/api/search` 与旧 MCP 参数语义。

## 6. CodeGraph 判断与索引维护

### 6.1 生效检测

首次访问某工作区（即收到带该 `workspace` 的 `synaptex_answer`）时检测：

1. 本机是否可执行 `codegraph`（PATH；可由 `SYNAPTEX_CODEGRAPH_PATH` 覆盖）；
2. 该工作区是否有可读 `.codegraph/` 索引：执行 `codegraph status --json <workspace>` 确认 `initialized` 和索引状态。

判定：

- `available = CLI 可执行 && 索引可读/已初始化`；
- 不自动执行 `codegraph init`；没有索引就是不可用；
- 失败原因（如 CLI 不存在、未初始化、status 失败）记录在内存用于诊断，不向调用方返回。

### 6.2 内存缓存

- 缓存 key：规范化后的工作区绝对路径。
- **检测到可用**：标记为可用，缓存到进程重启或后续 CodeGraph 调用失败；后续请求不再重新做可用性检测。
- **检测到不可用**：不缓存；下一次需要代码的请求再次检测（直到可用为止）。
- 并发首次请求：同一工作区同时到达时合并检测请求，避免重复启动检测命令。
- 使用 CodeGraph 过程中若调用失败（或状态检查发现索引消失），清除该工作区的可用标记，本次回退 grep；下一请求重新检测。
- 记录字段（内存）：`available`、`cliVersion?`、`indexState?`、`checkedAt`、`lastError?`；不落盘。
- 这里的“可用性检测缓存”只缓存 CLI 定位与索引存在性结论；索引新鲜度按 6.3 在每次请求进入代码阶段前检查一次，不属于重新做可用性检测。

### 6.3 索引新鲜度与 sync

- 在检测/重检时，若 `codegraph status --json` 显示索引过期（待同步文件、需要重建、上次索引未完成等），先执行 `codegraph sync <workspace>`；
- `sync` 成功后才允许使用 CodeGraph；
- `sync` 失败：本次按 CodeGraph 不可用处理，回退 grep，并清除该工作区可用标记以便下次重检；
- 不自动 `init`，不修改源码文件。
- 每次带 workspace 的 `synaptex_answer` 进入代码阶段前，对已缓存可用的工作区执行一次状态检查：`codegraph status --json`；若显示过期则 `sync`，成功才继续；若 status 或 sync 失败，清除该工作区可用标记，本次回退 grep。
- 过期判定条件：`pendingChanges` 中任意 added/modified/removed 大于 0，或 `index.reindexRecommended === true`，或 `index.state` 存在且不等于 `complete`。
- 检测/status 超时为 5s；sync 超时为 20s。

### 6.4 回退 grep

- CodeGraph 不可用、检测失败、sync 失败或调用失败时，内嵌 DSH 只获得 grep 文本检索工具；
- CodeGraph 可用时，DSH 同时获得 CodeGraph 与 grep 工具，由 DSH 按问题选择（符号/结构 vs 文本）。

## 7. 内嵌 DSH 处理流程

### 7.1 带 `workspace` 的主流程

```text
调用方 synaptex_answer(query, workspace?)
  │
  ├─ 校验 workspace（绝对路径、目录存在）
  ├─ 查 workspaces.json 映射 → group?（无则跳过 KB）
  ├─ group 存在：KB 检索（group source + global）
  │                 （空/低分/degraded 不提前弃权，作为种子继续）
  ├─ 检测/读取内存中的 CodeGraph 状态（必要时 status + sync）
  ├─ 调内嵌 DSH（统一带工具流程）
  │     ├─ KB 工具（仅当有 group）
  │     ├─ CodeGraph 工具（仅当可用）
  │     └─ grep 工具（workspace 有效时）
  │      DSH：KB 命中 → 判断不足 → CodeGraph/grep → 读代码 → 整理
  ├─ DSH 成功 → 返回纯文本答案（正文内代码引用）
  └─ DSH 不可用/失败/超时/未产出答案 → 返回 KB 命中（无代码；无 DSH 提示）
```

### 7.2 KB 命中与门禁

- 带 workspace 时：
  - 先做 KB 检索（若命中组）；命中作为 DSH 的初始候选（seeds），同时 DSH 仍可调用 `knowledge_search` / `knowledge_expand` 继续补充。
  - 命中为空、分数低、KB `degraded`/`partial` 都不直接弃权或终止；继续进入 DSH，由 DSH + 代码补足。
  - answerability 启发式门禁在 workspace 分支不用于提前弃权；DSH 最终没有产出文本/空答案时，按第 4.3 节回退 KB 命中。
- 不带 workspace 时：保留现有 fast/deep/auto、answerability 与 citation 逻辑，只是 MCP 输出层转换为纯文本答案。
- DSH 拿到的 KB 工具必须沿用本次请求的 KB 范围（group source + global），不能泄漏到其它组。

### 7.3 内嵌 DSH 工具

除现有 KB 工具外，为带 workspace 的请求注册以下内部工具（**不暴露为 MCP 工具**）：

| 工具名 | 可用条件 | 参数 | 返回 |
| :--- | :--- | :--- | :--- |
| `knowledge_search` | 有组映射 | `query`, `topK?` | KB 指针/snippet（现有实现） |
| `knowledge_expand` | 有组映射 | `uri`, `heading` | KB section 正文（现有实现） |
| `codegraph_search` | CodeGraph 可用 | `query`, `limit?` | 紧凑符号指针（名字/kind/文件/行），不返回整文件 |
| `codegraph_read` | CodeGraph 可用 | `symbol?`、`file?`、`offset?`、`limit?` | 有界源码 + 调用关系；file 限 workspace 内相对路径 |
| `code_grep` | workspace 有效 | `pattern`、`path?`、`limit?`、`contextLines?` | JSON `matches`（`file`/`line`/`text`/`context`）；用于任意文本检索 |

各代码工具的固定契约：

- `codegraph_search`：`query`（1..500 字符，必填）、`limit`（1..20，默认 8）；返回 JSON 字符串 `{ "results": [{ "name", "kind", "file", "line", "endLine", "qualifiedName?", "signature?" }], "truncated": boolean }`；不返回源码。
- `codegraph_read`：`symbol`、`file` 至少给一个；两者同给表示在该文件内消歧；`offset`/`limit` 只能用于只给 `file` 的模式；`offset`（1..1000000，默认 1）、`limit`（1..200，默认 80）；`file` 必须是 workspace 内相对路径；返回文本（源码/调用关系），超过 8000 字符截断并给截断标记。
- `code_grep`：`pattern` 为字面量、大小写敏感（必填）；`path` 是 workspace 内相对路径（缺省整个 workspace）；`limit`（1..200，默认 30）；`contextLines`（0..10，默认 2）；返回 JSON 字符串 `{ "matches": [{ "file", "line", "text", "context": [{ "line", "text" }] }], "truncated": boolean }`，其中 `context` 是匹配行前后各最多 `contextLines` 行（不含匹配行本身）。
- grep 后端固定顺序：本机 `rg` → 工作区为 git 仓库时的 `git grep` → 内置 Node 文本扫描（跳过 `.git`、`node_modules`、`.codegraph`、`dist`、`build`，忽略二进制文件与大于 1MiB 的文件）。
- 代码工具失败（超时、CLI 错误、输出不可解析等）返回 JSON 字符串 `{ "error": "CODE_TOOL_ERROR", "message": "..." }`，不向 DSH 抛异常；DSH 可继续使用其它工具。

约束：

- 代码工具由当前请求的 `workspace` 闭包绑定，不需要也不接受 DSH 再传 `workspace`；避免跨工作区串用。
- CodeGraph 工具的**参数由 DSH 生成**（符号、文件、关键词），Synaptex 不做从 KB 文本抽参数。
- 检测阶段 CodeGraph 不可用时不注册 `codegraph_*`；已注册的 CodeGraph 工具在本次请求中调用失败时返回 `CODE_TOOL_ERROR`，清除该工作区可用标记，DSH 改用 `code_grep`；下一次请求重新检测。
- 无组映射时不注册 KB 工具，也不做 KB 检索。
- 现有的“只保留指定 scoped 工具、屏蔽 DSH 全局工具”逻辑需要把代码工具加入保留名单，确保其它全局工具仍被限制。
- 并发请求的工作区上下文必须按请求隔离（沿用现有 DSH agent 每次请求独立创建/闭包捕获 context 的做法）。

### 7.4 内嵌 DSH 提示词要求

带 workspace 的 DSH prompt（与现有 fast/deep JSON 答案 prompt 分开）需要明确规定：

1. 若提供 KB，先用 `knowledge_search` 查 KB 作为背景；KB 可能为空或不充分；不要只凭记忆。
2. 在最终回答前，必须读取与问题相关的代码（CodeGraph 优先；文本查询/符号不足时用 grep），即使 KB 已足够，也要给出代码依据。
3. KB 不足以提供信息或不足以证明时，自行构造代码查询参数，继续用 CodeGraph/grep 查证；不要向调用方返回“需要更多信息”。
4. 最终只输出答案正文（可 Markdown），代码引用内联在正文，格式用 workspace 相对路径 + 行范围，例如 `（src/gateway.ts:60-80）`。
5. 不在正文中写 KB 引用、不输出 KB 结果列表、不输出工具调用过程、不输出“DSH”相关说明。
6. 读不到代码或代码工具不可用时，仍根据 KB 整理答案，只在没有代码依据时不写代码引用。

### 7.5 预算、超时与错误处理

workspace 分支使用以下固定预算与超时（不读取 `answer.budget`，不改变不带 workspace 的旧流程）：

- 整体答案超时：55s；
- 单次工具调用超时：8s；
- 检测/status 超时：5s；sync 超时：20s；
- 工具调用预算：总调用 12 次；`knowledge_search` 4 次、`knowledge_expand` 2 次、`codegraph_search` 4 次、`codegraph_read` 4 次、`code_grep` 3 次（总数仍受 12 次上限约束）；
- 答案长度沿用现有 `answer.maxAnswerChars`（默认 900 字符）；代码引用计入正文长度；DSH prompt 要求在该预算内完成，实现按该上限对最终正文截断；
- 工具失败不得抛给调用方；DSH 工具返回稳定错误/提示，让 DSH 继续用其它工具或收敛回答。

### 7.6 DSH 不可用与无代码可用

- 内嵌 DSH 无 LLM key / 启动失败 / 调用失败或超时导致没有答案：
  - 不返回代码检索结果；
  - 返回 KB 命中（有 KB 范围时），不返回 DSH 信息；
  - 无 KB 范围（workspace 未映射）时返回空 KB 结果（见失败矩阵）。
- 代码读不到（CodeGraph 不可用/失败、grep 无结果或失败），但 DSH 正常：
  - 仍返回 DSH 基于 KB 的纯文本答案，只是没有代码引用；
  - 不把代码工具错误返回给调用方。

## 8. 输出与代码引用

- 正常：`synaptex_answer` 只返回一个 text block，内容为答案正文。
- 代码引用格式（由 DSH 生成、Synaptex 不解析/不校验）：
  - workspace 相对路径（统一用 `/` 分隔）+ 行号/行范围（1-based）；
  - 例：`src/gateway.ts:60`、`src/gateway.ts:60-80`；
  - 直接写在正文句子中，不另设 citation 数组或 JSON 字段。
- 不返回 KB `results`、KB citation、代码命中列表、工具调用日志。
- 达标判据：调用方拿到答案后不需要再调用任何搜索工具补代码上下文。

## 9. 失败与降级矩阵

| 情况 | 行为 |
| :--- | :--- |
| `workspace` 非绝对路径/不存在/不是目录 | 返回 `isError`（输入错误）；不进入回答流程 |
| workspace 未命中组映射 | 不查 KB；不注册 KB 工具；走代码（CodeGraph/grep）；DSH 可用则正常回答带代码引用；DSH 不可用则回退空 KB 命中（`results: []`） |
| 组映射存在但 source 已不存在 | 视为未映射（按上一行），并记录日志 |
| KB 命中为空/低分/degraded/partial | 不提前弃权，继续 DSH + 代码 |
| CodeGraph 不可用（CLI/索引缺失） | DSH 只用 grep |
| CodeGraph 检测/status 失败 | 清除可用标记；本次按不可用处理，回退 grep |
| CodeGraph 过期且 sync 成功 | 使用 CodeGraph |
| CodeGraph 过期且 sync 失败 | 本次按不可用处理，回退 grep；清除可用标记 |
| CodeGraph 调用失败 | 清除该工作区可用标记；本次回退 grep；后续请求重检 |
| 代码读不到（CodeGraph/grep 均无结果或失败），DSH 正常 | 返回基于 KB 的答案，无代码引用 |
| 内嵌 DSH 不可用/失败/超时 | 返回 KB 命中 JSON（有 KB 范围时）；无 DSH 提示；不回传代码结果 |
| 内嵌 DSH 可用但最终文本为空/未产出答案 | 返回 KB 命中 JSON（有 KB 范围时）；无 DSH 提示；不回传代码结果 |
| 不传 workspace | 现有 fast/deep/auto 流程；正常返回答案正文；DSH 不可用时返回 KB 命中 |
| 无 KB 范围且 DSH 不可用 | 返回空 KB 命中 JSON（`results: []`），不返回 DSH 提示 |

## 10. 设置页与界面同步

- 新增“工作区”编辑页（设置弹框内新分区）：路径、组、增删改、保存、错误提示；使用现有设置页壳/弹框/页签机制。
- 设置页“工具”表格改为只有 `synaptex_answer`，说明其“一站解答”与 `workspace` 参数；不再列出三个工具。
- 手动接入提示词、`/api/integration/agents` 的 `tools` 清单同步为 `['synaptex_answer']`。
- 前端实现沿用仓库约束：DOM 用 `textContent`/`createElement`，不用 `innerHTML`/`eval`/Storage；不把路径/组内容预渲染进 HTML。
- 工作区映射编辑属于写操作，沿用现有 CSRF 守卫；读接口无需 CSRF。

## 11. 代码模块与接入点

### 11.1 新增模块

| 模块 | 职责 |
| :--- | :--- |
| `src/workspace/store.ts` | 映射文件读取/写入/校验、路径规范化、最长前缀匹配、组存在性校验 |
| `src/workspace/detect.ts` | CodeGraph CLI 定位、`status`/`sync` 调用、内存可用性缓存、按需新鲜度检查 |
| `src/workspace/codegraph.ts` | CodeGraph 的 search/read 后端（CLI 封装、结果裁剪、错误归一） |
| `src/workspace/grep.ts` | grep 后端（优先本机可用实现；结果裁剪；路径限制） |
| `src/workspace/tools.ts` | 为内嵌 DSH 注册代码工具（绑定当前 workspace/CodeGraph 状态） |
| `src/workspace/settings.ts` | 设置页映射的读写门面（校验、视图、digest） |
| `src/workspace/index.ts` | 稳定导出面 |

### 11.2 现有代码改动点

| 位置 | 改动 |
| :--- | :--- |
| `src/mcp.ts` | 只注册 `synaptex_answer`；新增 `workspace`；正常输出纯文本；DSH 不可用回退 KB 命中；移除 search/expand 工具注册 |
| `src/answer/service.ts` | 增加 workspace 分支：绕过 answerability/空结果提前返回；KB 范围限定；调用带工具的 DSH；正常返回文本 |
| `src/answer/dsh-answerer.ts` | 复用 DSH runtime/agent 生命周期，增加 workspace 模式的工具注册、prompt、纯文本输出；保留现有 fast/deep 提示和逻辑 |
| `src/server/types.ts` / `src/service/service.ts` / `src/service/assemble.ts` | 装配 workspace store、CodeGraph 检测/代码工具服务，并传给 answer/MCP；保持现有热应用与配置生命周期 |
| `src/server/routes-settings.ts` / `src/server/console-types.ts` | 增加 `/api/settings/workspaces` 读写路由与门面接口 |
| `src/integration/agents.ts` | 工具清单/手动提示词改为仅 `synaptex_answer` |
| `web/settings.html` / `web/console.js` / `web/console.css` | 工作区编辑页、工具表更新 |
| 文档 | README、architecture、web-console-design、CHANGELOG 在实现时同步；本文件为设计依据 |

不新增 npm 依赖：CodeGraph 通过本机 CLI 调用，grep 用本机工具/内置兜底。

## 12. 测试与验收

### 12.1 测试计划（原则：全部 fake，不触真实 CodeGraph/LLM）

1. **映射存储**：文件不存在/读取、规范化、最长前缀（含 `mlbb` vs `mlbb2` 边界）、未命中、组不存在、原子写、源被删除。
2. **设置 API/页面**：GET/HEAD、PUT 校验、CSRF、digest 乐观锁、工具表只有一个工具、静态页面锁（textContent/无 innerHTML 等）。
3. **CodeGraph 检测**：CLI 不存在、索引不存在、可用、过期、sync 成功/失败、缓存正向/负向、调用失败清除、并发合并、不自动 init。
4. **代码工具**：CodeGraph query/node 结果映射与截断、grep 输出解析/路径限制、工具失败/deprecated 处理。
5. **Answer 流程**：
   - 有组：KB 范围 = 组 source + global；绕过 answerability；KB 命中作为种子交给 DSH；
   - 无组：不调用 KB、不注册 KB 工具；
   - 有代码：调用 CodeGraph 工具并输出答案正文；即使 KB 足够也读取代码；
   - CodeGraph 不可用：只注册/调用 grep；
   - 代码不可用：返回 DSH 的 KB 答案，无代码引用；
   - DSH 不可用/超时：返回 KB 命中、无 DSH 标记、不读代码；无组时 `results: []`；
   - 不传 workspace：既有 fast/deep/auto 行为与测试保持（输出转换层单独测试）；
   - 输出：纯文本、无 KB results/citations、无 JSON 引用字段、代码引用为正文内相对路径。
6. **MCP**：`tools/list` 仅 `synaptex_answer`；schema 校验；移除 search/expand 的回归断言；HTTP `/mcp` 与 stdio 共用工厂一致。
7. **不回归**：HTTP `/api/search`、`/api/answer`、`/api/section` 与 Web 页面；现有 KB、citation、settings 测试。

### 12.2 验收标准

- [ ] MCP `tools/list` 只有 `synaptex_answer`，且 `workspace` 为非必填参数。
- [ ] 带 workspace 的一次调用返回纯文本答案和正文内代码引用；不返回 KB results/citations；无需调用方再搜索。
- [ ] KB 为空/低分/degraded 时不被提前弃权，DSH 可用代码补证。
- [ ] KB 足够时仍读取代码并在正文给出代码引用。
- [ ] 无组映射时不查 KB、只走代码；有组时 KB 范围为组 source + global。
- [ ] CodeGraph 检测/缓存/sync/失败回退 grep 均符合第 6 节。
- [ ] DSH 不可用时返回 KB 命中 JSON（原 search 形状），无 DSH 提示、不读代码。
- [ ] 代码不可用时仍返回 DSH 的答案正文，只是没有代码引用。
- [ ] 设置页可维护映射，写接口有校验与 CSRF；不写 `config.json`。
- [ ] 不传 workspace 的旧调用继续工作（MCP 输出按新纯文本契约）。
- [ ] HTTP/Web 现有接口与页面不回归。

### 12.3 门禁

- `npm run build`
- `npm test`（用例只增不减；新增测试全部离线）
- `node scripts/cli-probe.mjs --self-test`
- 真实 CodeGraph 的手工冒烟（实现完成后必须执行，不纳入自动门禁）：检测、sync、CodeGraph 搜索/读取、grep 回退；仅用 `<repo>/.tmp/` 内临时文件。
- 测试/探针临时文件遵守 `AGENTS.md`：只用 `<repo>/.tmp/**`，不写用户目录。

## 13. 实现约定（冻结）

以下为可直接实现的固定契约，与第 4–8 节一致：

| 项 | 约定 |
| :--- | :--- |
| 映射文件 | `<dataDir>/workspaces.json`；`version` 必须为 1；文件不存在视为空映射 |
| 映射保存校验 | 目标路径必须绝对；规范化后不得重复；组必须是 `resolveSources(config)` 中的 source id；不要求目录当前存在；允许前缀重叠，最长前缀生效 |
| 设置接口 | `GET/HEAD/PUT /api/settings/workspaces`；GET 返回 `{version,workspaces,digest}`；PUT 必填 `workspaces` 与 `expectedDigest`；成功返回同 GET 视图；冲突 409 `ECONFLICT`；字段错 400；写接口 CSRF |
| 映射文件写入 | 同目录临时文件 + rename 原子写；不备份、不写 `config.json` |
| CodeGraph 定位 | `SYNAPTEX_CODEGRAPH_PATH` 优先，否则 PATH 中的 `codegraph`；Windows npm 安装使用 npm 全局包平台包的 `node.exe` + `lib/dist/bin/codegraph.js`（不存在时 `node <npm-shim.js>`），不经 `cmd.exe`；非 Windows 直接执行 CLI |
| 检测/新鲜度命令 | `codegraph status --json <workspace>`；过期判定见 6.3；过期时 `codegraph sync <workspace>`；不调用 `init` |
| 可用性缓存 | 仅内存；可用缓存到进程重启或调用失败；不可用不缓存 |
| 新鲜度检查 | 每次带 workspace 请求进入代码阶段前执行一次 status；需要时 sync；失败清缓存并回退 grep |
| 代码工具 | `codegraph_search`（query 1..500、limit 1..20 默认 8）、`codegraph_read`（symbol/file、offset 1..1000000、limit 1..200 默认 80、输出 ≤8000 字符）、`code_grep`（字面量、大小写敏感、limit 1..200 默认 30、contextLines 0..10 默认 2） |
| grep 后端 | `rg` → `git grep`（仅 git 仓库）→ 内置 Node 扫描（跳过 `.git`/`node_modules`/`.codegraph`/`dist`/`build`、二进制、大于 1MiB 文件） |
| 超时/预算 | 整体 55s；单工具 8s；status 5s；sync 20s；总调用 12、knowledge_search 4、knowledge_expand 2、codegraph_search 4、codegraph_read 4、code_grep 3 |
| 答案长度 | 沿用 `answer.maxAnswerChars`（默认 900 字符）；代码引用计入 |
| 非法 workspace | 返回 `isError` |
| DSH 回退输出 | 沿用原 `synaptex_search` 的 JSON 形状（`query/degraded/results` + 按需出现的 `error`/`partial`/`sources`；不含 `toolRefs`/`federation`） |
| 引用校验 | 不做 |
| MCP 工具面 | 只有 `synaptex_answer` |
| 工具清单 | `/api/integration/agents` 的 tools = `['synaptex_answer']` |
| HTTP/Web | `/api/search`、`/api/section`、`/api/answer` 契约不变 |

## 14. 实施顺序

1. **工作区映射基础**：`store.ts`、设置 API/页面；补映射/设置测试。
2. **CodeGraph 检测与代码工具服务**：`detect.ts`、`codegraph.ts`、`grep.ts`、内存缓存、sync/回退；补检测/工具测试。
3. **内嵌 DSH 工作区流程**：AnswerService/DshAnswerer 的 workspace 分支、KB 范围/门禁旁路、代码工具注册、prompt、纯文本输出、DSH 不可用回退；补流程测试。
4. **MCP 契约切换**：只留 `synaptex_answer`、文本输出、KB 兜底、接入页/提示词同步；补 MCP/集成测试。
5. **文档与验收**：README/architecture/web-console-design/CHANGELOG、全量门禁、真实 CodeGraph 手工冒烟。

## 15. 不在本次范围 / 后续

- 后续基于工作区/知识库组/代码引用做文档补充或知识库整理；
- HTTP `/api/answer` 增加 `workspace` 参数；
- Web 控制台展示代码搜索结果或工作区 CodeGraph 状态/重新检测按钮；
- CodeGraph 自动 `init`、代码引用二次校验、自动同步 TTL/性能优化；
- 多工作区/多组映射、组自动推断、组映射配置导入导出。
