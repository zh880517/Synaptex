# Synaptex

知识库 / 记忆工具的本地检索网关。M0 先实现 **no-graph 检索网关**：多取 KB 候选 → 章节级重排 → 输出 `uri + heading` 指针；对“KB 是否记录 X”类问题做存在性验证。

> 评测结论：在 mlbb 战斗 KB 的 80 条探针上，no-graph 已通过全部 pilot 门槛（docRecall 0.811 / sectionRecall 0.622 / MRR 0.566 / 负样本 FP 0 / p95 752ms）；本次没有证明 Engram 图必要。详见 `eval/kb-qa/final-conclusion-2026-12-04.md`。

## 要求

* Node `>=24.9.0 <25`（当前开发机 Node 26 可构建/测试；**DSH `/api/answer` 建议用 Node 24 跑**）。
* 本机 OpenViking 可用（默认 `http://127.0.0.1:1933`），KB 默认 `viking://resources/mlbb/battle`。
* 检索路径只用 Node 内置 `http`/`fetch`/`Intl.Segmenter`/`node:sqlite`；`dependencies` 里的 DSH 最小核心仅用于内嵌 KB 提纯，未 boot 时不影响纯检索。
* `npm install` 当前约 237MB / 2.5 万文件（DSH 最小核心 + 原生平台包）。

## 构建与运行

```powershell
npm install          # 仅开发依赖 typescript / @types/node
npm run build        # tsc -> dist/
node dist/src/cli.js init
node dist/src/cli.js index       # 拉 KB 全量/增量写入 SQLite 章节索引
node dist/src/cli.js graph build # 从 active units 建 Engram 图（默认 graphWeight=0，不参与检索）
node dist/src/cli.js check
node dist/src/cli.js dsh-check   # 启动/释放内嵌 DSH 最小核心，列出 agents/llm/tools/systemPrompt
node dist/src/cli.js search 技能施法主链路
node dist/src/cli.js answer 技能施法主链路 --mode fast
node dist/src/cli.js extract --limit 20   # 规则 fallback draft units
$env:LITLLM_API_KEY = "..."               # LLM 提纯需要
node dist/src/cli.js extract --provider llm --limit 20   # 真 LLM 提纯
node dist/src/cli.js units list --status draft
node dist/src/cli.js units activate <unit-id>
node dist/src/cli.js start
node dist/src/cli.js mcp     # stdio MCP：synaptex_search / synaptex_answer / synaptex_expand
# 打开 http://127.0.0.1:4318
```

`search/start/check` 会优先使用 `$SYNAPTEX_HOME/index.db`；没有索引时回退到实时 `find(read_content=true)`。`index` 用 `modTime+size` 预筛、sha256 确认变更，删除消失文档，可反复跑做增量刷新。

也可用 npm scripts：`npm run check`、`npm run start`、`npm run search -- 技能施法主链路`、`npm run index`。

## 配置

数据目录：`$SYNAPTEX_HOME` > `%APPDATA%\Synaptex` > `~/.synaptex`；配置文件 `config.json`，章节索引 `index.db`，unit staging `units.db`。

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
    "minLexical": 0,
    "unitWeight": 0,
    "graphWeight": 0
  },
  "llm": {
    "baseUrl": "https://llm.moontontech.net/v1",
    "model": "deepseek-flash",
    "apiKeyEnv": "LITLLM_API_KEY",
    "api": "chat-completions"
  },
  "answer": {
    "mode": "auto",
    "candidateTopK": 15,
    "timeoutMs": 30000,
    "verifyCitations": false,
    "budget": {
      "maxToolCalls": 6,
      "maxSearchCalls": 4,
      "maxExpandCalls": 2
    }
  }
}
```

## HTTP API

* `GET /health` → `{ status, project, kbUri, serverTime }`
* `GET /api/config` → 非敏感配置
* `GET /api/index/status` → `{ built, documents, sections }`
* `POST /api/search` → body `{ "query": "...", "topK": 5 }`；返回章节指针（`uri/heading/rank/score/lexical/snippet`）+ `queryId`
* `POST /api/answer` → body `{ "query": "...", "topK": 15, "mode": "fast|deep|auto" }`；返回 **1~5 条最小关键点**（`answer.points`，带 citations）+ section 指针；`mode` 可覆盖配置
* `POST /api/feedback` → body `{ "queryId": 1, "usedIds": ["..."], "negative": false }`；写入本地反馈表
* `GET /` → 本地检索页

服务只由 CLI 绑定 `config.server.host`；默认 loopback、无鉴权、无 CORS，不面向公网。

## 当前范围 / 限制

* M0 no-graph 检索：SQLite 章节索引、检索日志、反馈、answerability gate 已接入。
* **内嵌 DSH 最小核心已 boot 验证**（`dsh-check`：agents/llm/tools/systemPrompt 全部 ok，可正常 dispose）。
* **LLM 提纯 extractor 已接线**：`extract --provider llm` 走 OpenAI-compatible chat completions（默认 litllm/deepseek-flash，key 读 `LITLLM_API_KEY`），已用真实接口跑通 1 个 section；默认仍可 `--provider rule` 用确定性 fallback。
* **unit staging 已跑通**：`draft/active/rejected`、`units list/activate/reject`；extractor 变更或 `--force` 会重新生成。
* **active unit 重排已实现但默认关闭**：unit 命中 query 时给 source section 加权；本次实测 108/375 个 LLM unit 均未产生稳定检索增益（最多 +1 条 section，更多 unit 反而略降 MRR），因此默认 `unitWeight=0`，unit 继续留在 staging 供后续质量实验。
* **DSH 最小答案已接入，默认 `auto`（fast-first）**：
  * fast：只给 top-15 section，DSH 直接合成；80 条覆盖 0.616 / 精确率 0.910 / 319 字 / p95 2.9s。
  * deep：DSH 调用 `knowledge_search`/`knowledge_expand`；覆盖 0.764 / 精确率 0.926 / 464 字 / p95 15.2s。
  * **auto 默认**：先 fast，低置信才 deep；实测 fast 71 / deep 3，覆盖 **0.610**、精确率 **0.873**、平均 **329 字**、p50 2.3s / p95 6.9s。
  * 工具预算 6 次 / search 4 / expand 2；超预算工具返回 `BUDGET_EXCEEDED`；同一 `uri+heading` 不重复 expand；超时/失败降级到 fast/抽取式。
  * **工具权限已收紧**：每个 DSH answer agent 会 deny 掉 base 的全局工具（实测 29 个），只保留 `knowledge_search` / `knowledge_expand`；fast 模式全部屏蔽。并发 4 请求实测无串话。
  * citation 抽检：默认 auto **58/74 = 78.4%** 被引用 section 支持、0 缺失；开启 `verifyCitations=true` 后 **71/76 = 93.4%**，但覆盖降到 0.562、p95 升到 20.3s。
* **Engram 图核心已实现并验证，默认关闭**：
  * `synaptex graph build` 从 active units 建 anchor/lexical/source 边；本轮 375 units / **3846 edges**（anchor 1600、lexical 472、source 1774）。
  * 80 条对照：base 0.811 / 0.622 / MRR 0.566；词面图 0.02 时 docRecall 0.838 但 sectionRecall 0.595、MRR 0.551；embedding 语义图 0.02 时 docRecall 0.851 但 section 0.595、MRR 0.537。
  * 结论：**词面边和 `text-embedding-3-small` 语义边都未带来检索增益，默认 `graphWeight=0`**；图实现保留供后续 harder 数据集实验。
* **未做项目/global 多库**；未接记忆工具联邦。
* KB 内容实时/增量从 OpenViking 拉取并落在本地 `index.db`，本服务不写 KB。
* 存在性验证只覆盖“是否记录/支持/覆盖/包含/有”形式；通用无答案拒答未实现。
* 检索质量结论基于 80 条 mlbb 探针；模块级 KB 文档尚未覆盖，不能外推。

## 测试

```powershell
npm test   # tsc + node --test dist/tests
```

当前 47 个自动化测试全过（覆盖 gateway/kb、HTTP、index、units、llm-extractor、signals、answer、distill、tool-state、graph）；`dsh-check` 为需要 Node 24 + DSH 依赖的手动冒烟（不进 `npm test`，避免每次测试 boot 整个 DSH）。

## 后续

1. M0.2：KB 提纯 Agent（DSH 已 boot，接 LLM provider 配置 + 提取 prompt/契约 + staging）；项目/global 多库。
2. M1：记忆工具联邦、通用 answerability、人工有用率与 CI 统计。
3. Engram 图暂缓，等 harder 多跳探针集显示不足再引入。
