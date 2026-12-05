# Synaptex

本地知识检索网关：把知识库（当前为 OpenViking resources）转成**章节级指针**，并按需用内嵌 DSH Agent 生成 **1~5 条最小关键点 + citations**，减少 Agent 读长文、占上下文。

> 80 条 mlbb 战斗 KB 探针：docRecall@5 **0.811**（KB 直接搜索 0.662）、sectionRecall **0.622**、MRR **0.566**、负样本 FP **0%**、p95 **752ms**。最小答案相对“KB 直接 top-5 + LLM”语义覆盖 **0.320 → 0.764**。

## 文档

* [架构说明](docs/architecture.md)：组件、数据模型、索引/检索/答案流程图、接口与限制。
* [后续开发计划](docs/development-plan.md)：M1 答案质量、多 KB/范围、记忆工具联邦、发布。
* [评测集与口径](eval/kb-qa/README.md)：80 条数据、baseline、评分命令。
* [评测最终结论](eval/kb-qa/final-conclusion-2026-12-04.md)：为什么 M0 先做 no-graph。

## 要求

* Node `>=24.9.0 <25`；开发机 Node 26 可构建/测试，但 `/api/answer` 建议用 Node 24。
* OpenViking 可用（默认 `http://127.0.0.1:1933`），KB 默认 `viking://resources/mlbb/battle`。
* `/api/answer` 需要 LLM key（默认环境变量 `LITLLM_API_KEY`）；纯检索不需要 DSH/LLM。

## 快速开始

```powershell
npm install
npm run build

node dist/src/cli.js init          # 创建数据目录/config.json
node dist/src/cli.js index         # 从 OpenViking 建/刷新章节索引
node dist/src/cli.js check         # OpenViking + 索引 + Gateway 自检
node dist/src/cli.js search 技能施法主链路
node dist/src/cli.js search 技能施法主链路 --project mltrunk --scopes project,global
node dist/src/cli.js answer 技能施法主链路 --mode fast --project mltrunk
node dist/src/cli.js start         # http://127.0.0.1:4318
node dist/src/cli.js mcp           # stdio MCP：search / answer / expand
```

数据目录：`$SYNAPTEX_HOME` > `%APPDATA%\Synaptex` > `~/.synaptex`。`index.db` 是派生索引，可随时用 `synaptex index` 重建；索引缺失时检索会实时查 OpenViking。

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

## 接口

HTTP：

| 接口 | 作用 |
| :--- | :--- |
| `GET /health`、`GET /api/config`、`GET /api/index/status` | 健康、非敏感配置、索引状态（多 source 时后两者附带 `sources`） |
| `POST /api/search` | `{query, topK?, project?, scopes?}` → section 指针 + `queryId` |
| `GET /api/section?uri=&heading=` | 单个 section 正文 |
| `POST /api/answer` | `{query, topK?, mode?, project?, scopes?}` → 1~5 条关键点 + citations |
| `POST /api/feedback` | `{queryId?, usedIds?, negative?}` |

`project` 为非空字符串；`scopes` 为 `["project","global"]` 子集（去重，空数组 400）。多 source 时响应追加 `sources`/`partial` 与命中归属 `source/project/scope`；单 source 输出与旧版一致。

MCP：`synaptex_search` / `synaptex_answer` 接受可选 `project` / `scopes`，`synaptex_expand` 不变；全部只读，返回最小结构。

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

测试 **214** 项（22 个测试文件）。

默认关闭（有实现，按需开启）：Engram 图扩散、unit rerank、strict citation verifier（以延迟换支持率）。

已知限制：

* 支持多 KB（`sources[]`）与 project/global 范围，但只有 `mlbb/battle` 一个真实 KB 验证；live 80 条回归已于 2026-12-06 通过（docRecall@5 0.851 / sectionRecall@5 0.703 / p95 625ms / 负样本 FP 0%），第二真实 KB 与 eval 跨项目 `must_not` 仍 blocked/未补。
* 未接记忆工具联邦。
* citation 默认 heuristic 在 74 个抽检点上 precision/recall ≈ **82.8%**；strict 三档分流在 M1 30 条上 **93.9% 支持、missing 0**，平均延迟约 4.6s（可回答题口径）。
* answerability 在 20 条新负样本上弃权 18（答案级 FP 10%），其中 kbq-0104/0106 仍会产生答案；阈值按 104 条（20 新负 + 74 旧正 + 10 新多跳）校准，换 KB/领域需重标。
* 多跳题 LLM judge 覆盖 **0.57**（M1.1b，目标 0.60；旧 80 judge 0.610→0.582）；列入可选 M1.1c。
* 存在性 gate 只覆盖“是否记录/支持/覆盖…”形式；通用拒答由 answerability 启发式补充，仍非模型级判定。
* `package.json` 仍 `private: true`，尚未发布 registry。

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
