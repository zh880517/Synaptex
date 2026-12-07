# Synaptex

本地知识检索网关：把知识库（当前为 OpenViking resources）转成**章节级指针**，并按需用内嵌 DSH Agent 生成 **1~5 条最小关键点 + citations**，减少 Agent 读长文、占上下文。

> 80 条 mlbb 战斗 KB 探针：docRecall@5 **0.811**（KB 直接搜索 0.662）、sectionRecall **0.622**、MRR **0.566**、负样本 FP **0%**、p95 **752ms**。最小答案相对“KB 直接 top-5 + LLM”语义覆盖 **0.320 → 0.764**。

## 文档

* [架构说明](docs/architecture.md)：组件、数据模型、索引/检索/答案流程图、接口与限制。
* [后续开发计划](docs/development-plan.md)：M1 答案质量、多 KB/范围、记忆工具联邦、发布。
* [评测集与口径](eval/kb-qa/README.md)：80 条数据、baseline、评分命令。
* [评测最终结论](eval/kb-qa/final-conclusion-2026-12-04.md)：为什么 M0 先做 no-graph。

## 要求

* Node `>=24.9.0 <25`（`package.json#engines`，发布目标是 Node 24 LTS）；开发机 Node 26 可构建/测试，但 `/api/answer` 与发布冒烟以 Node 24 为准。
* OpenViking 可用（默认 `http://127.0.0.1:1933`），KB 默认 `viking://resources/mlbb/battle`。
* `/api/answer` 需要 LLM key（默认环境变量 `LITLLM_API_KEY`）；纯检索不需要 DSH/LLM。

## 安装

### 从源码（开发）

```powershell
npm ci              # 按 package-lock.json 安装（开发机 Node 26 也可）
npm run build       # tsc → dist/
```

`npm ci` 需要访问公共 registry（DSH 依赖为 `0.2.2-rc.5` rc 包）；日常开发与 CI 统一用 `npm ci`，不要用 `npm install` 改写 lockfile。

### 发布包（npm 全局安装）

发布形态是 `@synaptex/cli`（`bin: synaptex`）。内网 registry 发布后：

```powershell
npm install -g @synaptex/cli           # 内网 registry
npm install -g synaptex-cli-0.1.0.tgz  # 或离线 tgz（npm pack 产物）
```

包内只含 `dist/`（不含 `dist/tests/`）、`profiles/`、`web/`、`README.md`、`CHANGELOG.md`、`LICENSE`、`NOTICE`（`npm pack` 实测 **79 项 / 约 152KB 压缩**）。安装后直接用 `synaptex` 命令；从源码跑则是 `node dist/src/cli.js`。

### 初始化流程

```powershell
synaptex init     # 创建数据目录/config.json（已存在不改）
synaptex index    # 从 OpenViking 建/刷新章节索引（需 OpenViking 可用）
synaptex check    # OpenViking + 索引 + Gateway 自检
synaptex start    # http://127.0.0.1:4318
```

初始化后可先检索验证，再按需 `answer` / `mcp`：

```powershell
synaptex search 技能施法主链路
synaptex search 技能施法主链路 --project mltrunk --scopes project,global
synaptex search 技能施法主链路 --federation   # 需先配置 memoryTools（见下）
synaptex answer 技能施法主链路 --mode fast --project mltrunk
synaptex mcp                                  # stdio MCP：search / answer / expand
```

### 数据目录

优先级：`$SYNAPTEX_HOME` > `%APPDATA%\Synaptex`（Windows）> `~/.synaptex`。要固定到指定目录时显式设置 `SYNAPTEX_HOME`（例：`$env:SYNAPTEX_HOME = "D:\synaptex-data"`）——升级/回滚前备份的就是这个目录。`config.json` 是配置（需备份），`index.db` 是派生索引（可随时用 `synaptex index` 重建；索引缺失时检索会实时查 OpenViking），`dsh-home/` 是内嵌 DSH 的隔离 HOME。

### 许可证与第三方声明

`package.json#license` 为 `UNLICENSED`：内部专有软件，仅限授权内部使用，不授予再分发/子许可/发布/销售权利，详见 [LICENSE](LICENSE)。第三方组件各自按自身条款授权、不受本许可影响，见 [NOTICE](NOTICE)（16 个直接运行依赖均为 MIT；完整依赖图与版本以 `package-lock.json` 为准）。

## 升级

`index.db` 跨版本向前迁移（当前 schema v2）。升级步骤：

1. 停服务（`synaptex start` / `mcp` 进程 Ctrl+C；SIGINT/SIGTERM 会关闭 DB/DSH）。
2. 备份数据目录（整目录复制到仓库外备份位置；至少 `config.json` + `index.db`）。
3. 安装新版本：`npm install -g <新 tgz>` 或 `npm install -g @synaptex/cli@<version>`。
4. 首次打开旧库时**自动迁移**：迁移写入前在同目录生成 `index.db.bak-<UTC yyyyMMddHHmmss>`（同秒冲突追加 `-2`、`-3`…）；备份失败则启动失败、**不迁移**（不会写入半迁移库）；迁移失败时备份保留、错误消息含备份路径。已 v2 的库与全新空库不生成备份。
5. `synaptex index`（可选，刷新索引）→ `synaptex check`；`synaptex start` 后用 `GET /api/stats` 看检索量/延迟/degraded/反馈是否正常。
6. 跑升级门禁与人工清单；任一失败按「回滚」处理。

```powershell
node eval/kb-qa/gate.mjs --report eval/kb-qa/reports/m1.2-full80-2026-12-06.json --baseline eval/kb-qa/reports/product-base-2026-12-04.json
node eval/kb-qa/gate.mjs --live-checklist
```

`gate.mjs` 判 4 项检索门槛（docRecall@5 / sectionRecall@5 / p95 / 负样本 FPR，k=5；degraded 只报告，指标缺失按 FAIL），全 PASS（exit 0）才继续；`--live-checklist` 打印 DSH 升级 / KB 大版本 / schema 迁移 / 发布前的人工清单（bump → build/test → dsh-check → 80 条检索 → 答案与 citation 抽检 → 迁移前备份 → 迁移后核对 → 发布 dry-run → publish）。门禁只覆盖检索，答案质量 / citation / 迁移计数需人工记录证据。

## 回滚

**数据回滚**（迁移后检索异常、计数不对时）：

1. 停服务。
2. 把迁移前备份复制回 `index.db`：`Copy-Item <dataDir>\index.db.bak-<UTC> <dataDir>\index.db -Force`。
3. 删除 `index.db-wal` / `index.db-shm`（备份是 checkpoint 后的自洽单文件；残留 WAL 会让 SQLite 读到不一致页）。
4. `synaptex check` + 小样本 `synaptex search` 验证；需要时 `synaptex index` 重建派生索引。
5. 保留备份文件供复查，确认无误后再清理。迁移反复失败会累积多个备份（同秒 `-2`…），需人工清理。

**版本回滚**：`npm install -g <旧版本号或旧 tgz>`。旧版本不认识新库 schema（v2 列），因此版本回滚要**同时做数据回滚**；`config.json` 新旧版本通常兼容，但改字段前请先备份。

## 发布

发布面（`private: false` + `license: UNLICENSED` + `files` 白名单 + `LICENSE`/`NOTICE`）与门禁脚本已就绪；**脚本与 CI 都不会执行 `npm publish`**，真正发布需要内网 registry 地址与凭据、人工执行：

1. 发布前检查：`npm run release:check`（= `scripts/release.mjs --check --skip-build`，本地演练）；正式发布用 `node scripts/release.mjs --check`（含 build），或直接在 `npm publish` 时由 `prepublishOnly` 自动跑同一检查。12 项：package.json / version / private / license / `files` 白名单、LICENSE/NOTICE、CHANGELOG 可发布性、`npm pack` 清单、git 状态（dirty 仅 WARN，`--strict` 才 FAIL）、build。exit 0 = PASS；当前基线（2026-12-07）：`node scripts/release.mjs --check` exit 0（10 PASS / 2 WARN / 0 SKIP，WARN = Unreleased 未折段、git dirty）。
2. 打包：`npm pack` / `npm pack --pack-destination <dir>` 生成 tgz（**不发布**），核对清单（79 项、含 `dist/src/cli.js`、不含 `dist/tests`/`src`/`tests`/`eval`）。
3. 内网 registry 人工 `npm publish`（需凭据；可先用 `npm publish --dry-run` 看清单）。
4. 发布后在新机器按本 README「安装」复验：`npm install -g` → `synaptex init` → `synaptex check` → `search`。

CI（`.github/workflows/ci.yml`，Node 24.x）覆盖 `npm ci` → `npm run build` → `npm test` → `node scripts/cli-probe.mjs --self-test` → `npm pack --dry-run` → 干净目录安装冒烟（断言 `dist/src/cli.js` 存在、`--help` 用法输出、`init` exit 0）。CI **不跑** `synaptex check`（需要 live OpenViking/KB）；真实 KB 冒烟属发布前人工门禁。当前已知限制：publish 尚未执行（缺内网 registry/凭据）、CI 未在 GitHub Actions 真跑、Node 24 未本机验证（详见 [开发计划 §6.4](docs/development-plan.md)）。

## 配置

`config.json` 关键默认值（完整说明见架构文档）：

```json
{
  "openviking": {
    "baseUrl": "http://127.0.0.1:1933",
    "kbUri": "viking://resources/mlbb/battle",
    "project": "mltrunk"
  },
  "server": { "host": "127.0.0.1", "port": 4318 },
  "gateway": {
    "topK": 5,
    "candidateLimit": 20,
    "maxPerDoc": 2,
    "docWeight": 0.45,
    "lexWeight": 0.55,
    "headingBonus": 0.15,
    "bodyBonus": 0.03,
    "existenceCoverage": 0.8,
    "unitWeight": 0,
    "graphWeight": 0,
    "globalWeight": 0.9,
    "globalQuota": 2,
    "sourceTimeoutMs": 5000
  },
  "llm": {
    "baseUrl": "https://llm.moontontech.net/v1",
    "model": "deepseek-flash",
    "apiKeyEnv": "LITLLM_API_KEY"
  },
  "answer": {
    "mode": "auto",
    "candidateTopK": 15,
    "timeoutMs": 30000,
    "verifyCitations": false,
    "citationCheck": "heuristic",
    "citationMinSupport": 0.45,
    "citationKeepSupport": 0.8,
    "answerability": "heuristic",
    "answerabilityMinLexical": 0.045,
    "answerabilityMinScore": 0.355,
    "sectionTextLimit": 2400,
    "promptCharLimit": 40000,
    "maxAnswerChars": 900,
    "multiHopPrompt": true,
    "budget": { "maxToolCalls": 6, "maxSearchCalls": 4, "maxExpandCalls": 2 }
  }
}
```

> `synaptex init` 生成的 config 不写 `citationCheck`；若想沿用旧开关 `verifyCitations:true` 自动映射 strict，请删除示例中的 `citationCheck` 字段（显式值优先）。

### 多 KB 配置（可选）

单 KB 只配 `openviking` 即可（启动时自动派生一个 `default` project source，行为与旧版一致）；需要多个 KB 时增加 `sources`，`openviking` 仍作为兼容字段/缺省：

```json
{
  "openviking": {
    "baseUrl": "http://127.0.0.1:1933",
    "kbUri": "viking://resources/mlbb/battle",
    "project": "mltrunk"
  },
  "defaultProject": "mltrunk",
  "sources": [
    {
      "id": "mlbb",
      "baseUrl": "http://127.0.0.1:1933",
      "kbUri": "viking://resources/mlbb/battle",
      "project": "mltrunk",
      "scope": "project",
      "enabled": true
    },
    {
      "id": "shared",
      "baseUrl": "http://127.0.0.1:1933",
      "kbUri": "viking://resources/shared",
      "project": "shared",
      "scope": "global",
      "enabled": true
    }
  ]
}
```

> 示例中的第二个 `kbUri` 需替换为你的真实 KB；当前验证过的真实 KB 只有 `viking://resources/mlbb/battle`，第二真实 KB 尚未验证。

* `scope: "project"` 的 source 只对同 `project` 的查询可见；`"global"` 跨项目可见，分数乘 `globalWeight`（默认 0.9）、最多保留 `globalQuota`（默认 2）条。
* 同一 `(baseUrl, kbUri)` 不能配两次；`sources` 非数组、字段缺失、`scope` 非 `project|global`、`enabled` 非布尔均启动 fail fast。
* `defaultProject` 缺省按 `openviking.project`（匹配时）→ 首个 enabled project source 派生；显式值不匹配任何 enabled project source 会启动报错。
* 只有 global source 时没有默认项目，检索只查 global。
* 索引/检索按 source 归属：`synaptex index` 逐个 source 构建，全部成功后才清理未配置 source 的旧文档。

### 记忆工具联邦（可选，默认关闭）

把 OpenViking 记忆 / DSH 记忆（MCP）作为**只读补充候选**接在检索结果尾部（`toolRefs`，最多 3 条），不改变 KB 排序、不参与答案 citation；未配置时零网络，输出与旧版逐字一致。

```json
{
  "memoryTools": [
    {
      "id": "ovmem",
      "transport": "http",
      "url": "http://127.0.0.1:1933",
      "searchPath": "/api/v1/search/find",
      "scopeMap": {
        "mltrunk": "viking://user/default/memories",
        "synaptex": "viking://user/default/peers/github.com-zh880517-synaptex/memories"
      },
      "timeoutMs": 800,
      "quota": 3
    },
    {
      "id": "dshmem",
      "transport": "mcp",
      "url": "http://127.0.0.1:1933/mcp",
      "tool": "find",
      "targetUri": "viking://user/default/memories",
      "timeoutMs": 800
    }
  ],
  "federation": { "enabled": false, "maxRefs": 3, "perToolLimit": 3, "timeoutMs": 800 }
}
```

* `federation.enabled` 默认 `false`（只有显式 `true` 才启用）；HTTP body / MCP 参数 / CLI 的 `federation:true|false` 只覆盖本次请求，**请求值优先于配置**。
* `scopeMap` 是 `project → target_uri`：命中时该源只查映射根，未映射且无 `targetUri` 时跳过该源（不跨项目查）；`targetUri` 是未命中时的默认记忆根。
* `transport: "http"` 请求体固定 `read_content:false`（只读、不复制正文）；`transport: "mcp"` 支持 `url`（streamable HTTP）或 `command/args/env`（stdio）。
* 超时/失败只降级该源（响应 `federation.degraded/errors` + stderr 一行），不影响 KB 结果与 HTTP 状态码；`timeoutMs` 范围 50..10000。
* 真实记忆根示例：`viking://user/default/memories`；不同项目用 `scopeMap` 收窄。真实记忆 find 实测 438~528ms（冷启可 >800ms），可调大 `timeoutMs`。

## 接口

HTTP：

| 接口 | 作用 |
| :--- | :--- |
| `GET /health`、`GET /api/config`、`GET /api/index/status` | 健康、非敏感配置、索引状态（多 source 时后两者附带 `sources`） |
| `POST /api/search` | `{query, topK?, project?, scopes?, federation?}` → section 指针 + `queryId`（联邦开启时尾部追加 `toolRefs`（≤3 条）/`federation` 状态） |
| `GET /api/section?uri=&heading=` | 单个 section 正文 |
| `POST /api/answer` | `{query, topK?, mode?, project?, scopes?}` → 1~5 条关键点 + citations |
| `POST /api/feedback` | `{queryId?, usedIds?, negative?}` |
| `GET /api/stats?since=` | 只读汇总检索量 / p50 / p95 / degraded / 反馈计数；`since` 可选（Unix ms 或 ISO 8601，含边界），无索引返回稳定零值 |

`/api/search`、`/api/answer` 成功请求各向 stderr 输出一条单行 JSON 结构化日志（`event/query/queryChars/project/scopes/degraded/latencyMs/resultCount`，answer 另含 `mode/answerChars/citations/abstain`；query 截断到 120 字符，不打印请求头/密钥），可用 `createHttpServer({log:null})` 关闭。字段与口径见架构文档 §14。

`project` 为非空字符串；`scopes` 为 `["project","global"]` 子集（去重，空数组 400）。多 source 时响应追加 `sources`/`partial` 与命中归属 `source/project/scope`；单 source 输出与旧版一致。`federation` 为可选布尔（非布尔 400）：缺省跟 `config.federation.enabled`，显式 true/false 只影响本次请求；关闭态响应不出现 `toolRefs`/`federation` 键。

`/api/answer`、`synaptex_answer`、`synaptex_expand` **不接联邦**（答案/citation 仍以 KB 为准）。

MCP：`synaptex_search` 接受可选 `project` / `scopes` / `federation`，联邦开启时输出追加 `toolRefs`/`federation`；`synaptex_answer` 接受 `project`/`scopes` 但不接联邦；`synaptex_expand` 不变。全部只读，返回最小结构。

服务默认只监听 `127.0.0.1`，无鉴权，不面向公网。

## 当前状态

已实现：章节索引/增量刷新、章节重排、存在性 gate、fast/deep/auto 最小答案、citation 结构校验、工具预算/缓存/降级、HTTP/MCP/CLI、内嵌 DSH、`npm pack` 安装验证。M1.1 新增：

* citation 启发式校验（默认 `heuristic`，可切 `strict` 三档分流）；
* 通用 answerability 门禁（top1 词面/分数过低直接弃权，不算 degraded）；
* deep 单工具 8s 超时、agent 创建/`whenIdle` 各 15s 上限、同 query 结果缓存、search 结果上限 10；
* 30 条 M1.1 评测集（20 条非“是否记录”负样本 + 10 条多跳题）。

M1.2 新增：

* 多 KB / 项目范围：`sources[]` 配置 + `defaultProject`，`scope` 支持 `project` / `global`；
* index.db v2（`documents.source_id/project`、`retrieval_log.project/scopes_json`、自动迁移）；
* Gateway 多 source 扇出（global 权重/配额、单源 5s 超时、部分失败 `partial` 降级）；
* HTTP/MCP/CLI 的 `project` / `scopes`（HTTP 空数组 400）；单 source 输出与旧版一致；
* live 80 条检索回归（2026-12-06）：真实旧库自动迁移 v2 + 真实 OpenViking，docRecall@5 **0.851** / sectionRecall@5 **0.703** / p95 **625ms** / 负样本 FP **0%**，四项门禁全 PASS（对照 2026-12-04 baseline 0.811 / 0.622 / 955ms / 0%）。

M1.3 新增（默认关闭）：

* 记忆工具只读联邦：`memoryTools[]`（`transport: http|mcp`）+ `federation.{enabled,maxRefs,perToolLimit,timeoutMs}` 配置；HTTP 适配器固定 `read_content:false`，MCP 适配器支持 streamable HTTP / stdio；
* 检索尾部 `toolRefs`（≤3 条，不参与 KB 排序与答案 citation）；单源超时 800ms 可配，失败只降级 `federation`，不影响 KB 三态；
* HTTP `/api/search` body `federation?`、MCP `synaptex_search` 参数、CLI `search --federation/--no-federation`；关闭态输出与 M1.2 逐字一致；
* `memoryTools[].url` 含 userinfo 凭据（如 `http://user:pass@host`）会在配置期被拒绝（错误只给半脱敏 URL）；运行期 HTTP/MCP 错误统一脱敏，`federation.errors` 不含凭据或完整 URL。
* mock 延迟门禁（2026-12-07）：p95 增量 **216.7ms ≤ 300ms**、`resultsIdentical=true`、超时用例 10/10 记录；真实 OpenViking live 手工观测两轮（p95 636→802ms、`degraded` 0→1），真实抖动明显、不设自动门禁。

M1.4 新增（发布与运维，2026-12-07）：

* 发布面：`package.json` `private:false` / `license:UNLICENSED` / `repository` / `homepage` / `bugs` / `files` 白名单（排除 `dist/tests`），新增 `LICENSE`、`NOTICE`；`npm pack` 实测 **79 项 / 约 152KB 压缩**。
* 发布检查 `scripts/release.mjs`（`npm run release:check`，12 项 PASS/WARN/SKIP；`prepublishOnly` 复用同一检查、不 publish）+ GitHub Actions CI（Node 24.x：`npm ci`/build/test/probe/pack/干净目录安装冒烟，不跑 live `synaptex check`）。
* 升级门禁 `eval/kb-qa/gate.mjs`：读 run/report 复算 4 项检索门槛（docRecall@5 / sectionRecall@5 / p95 / 负样本 FPR，k=5，degraded 只报告），另有 `--live-checklist` 人工清单与 `--self-test`。
* 索引迁移前自动备份：旧库（`user_version<2` 且已有表）在迁移写入前复制 `index.db.bak-<UTC yyyyMMddHHmmss>`（同秒 `-2`；备份失败不迁移；迁移失败保留备份）。
* 可观测性：`GET /api/stats`（检索量 / p50 / p95 / degraded / 反馈，`?since=` 窗口）+ `/api/search`、`/api/answer` 单行 JSON 结构化日志（stderr，query ≤120 字符，不打印密钥）。
* 安装 / 升级 / 回滚 / 发布文档（本 README 新增章节）。

测试 **370** 项（29 个测试文件）。

默认关闭（有实现，按需开启）：Engram 图扩散、unit rerank、strict citation verifier（以延迟换支持率）、记忆工具联邦（`federation.enabled`）。

已知限制：

* 支持多 KB（`sources[]`）与 project/global 范围，但只有 `mlbb/battle` 一个真实 KB 验证；live 80 条回归已于 2026-12-06 通过（docRecall@5 0.851 / sectionRecall@5 0.703 / p95 625ms / 负样本 FP 0%），第二真实 KB 与 eval 跨项目 `must_not` 仍 blocked/未补。
* 记忆工具联邦默认关闭（`federation.enabled=false`）；未做答案路径接入/`toolRef` 展开；跨 peer 条目级过滤未做（`scopeMap` 只收窄目标根）；MCP 人读文本格式漂移会让该源降级；跨工具 `score` 不可比。真实记忆 find 438~528ms、冷启可 >800ms，默认 800ms 超时可能频繁 degraded（可调 `timeoutMs`）；live 延迟只做手工观测、不设自动门禁。
* citation 默认 heuristic 在 74 个抽检点上 precision/recall ≈ **82.8%**；strict 三档分流在 M1 30 条上 **93.9% 支持、missing 0**，平均延迟约 4.6s（可回答题口径）。
* answerability 在 20 条新负样本上弃权 18（答案级 FP 10%），其中 kbq-0104/0106 仍会产生答案；阈值按 104 条（20 新负 + 74 旧正 + 10 新多跳）校准，换 KB/领域需重标。
* 多跳题 LLM judge 覆盖 **0.57**（M1.1b，目标 0.60；旧 80 judge 0.610→0.582）；列入可选 M1.1c。
* 存在性 gate 只覆盖“是否记录/支持/覆盖…”形式；通用拒答由 answerability 启发式补充，仍非模型级判定。
* 发布面已就绪（`private:false`、`license:UNLICENSED`、`LICENSE`/`NOTICE`、`files` 白名单、`npm pack` 79 项、release/CI 脚本），但**尚未发布到内网 registry**（缺 registry 地址与凭据，publish 人工 blocked）；CI 未在 GitHub Actions 真跑、Node 24 未本机验证；版本仍 `0.1.0` 且 CHANGELOG Unreleased 未折段，正式发布前需 bump（详见 [开发计划 §6.4](docs/development-plan.md)）。

## 测试

```powershell
npm test   # tsc + node --test dist/tests
```

`dsh-check` 需要 Node 24 + DSH 依赖，作为手动冒烟，不进 `npm test`。

## 测试与探针安全

测试与探针的**所有运行期临时文件只落 `<repo>/.tmp/`**（测试为 `.tmp/tests`，探针为 `.tmp/cli-probe`），不写、不删任何用户目录（`C:\Users\...`、`$HOME`、`%USERPROFILE%`、`%TEMP%` 一律禁止）。测试统一用 `tests/helpers/tmp.ts` 的 `makeTempDir` / `cleanupTempDir`——二者只允许在 `.tmp/tests` 之下创建/删除（`cleanupTempDir` 连 `.tmp/tests` 根本身也拒绝）；CLI 探针一律用工作区内脚本：

```powershell
node scripts/cli-probe.mjs --self-test   # 路径守卫自检（不创建/不删除）
npm run probe:cli                        # 3 条只读 CLI 探针，JSON 摘要
```

背景（2026-12-05 测试脚本误删用户目录事故）、根因、修复设计与今后规程见 [测试与探针安全](docs/testing-safety.md)。只读审查角色不得执行任何删除/写入探针。

## 开发

代码导航用 [CodeGraph](https://www.npmjs.com/package/@colbymchenry/codegraph)：

```powershell
codegraph init .
codegraph context "answer service fallback"
codegraph node Gateway.search
```
