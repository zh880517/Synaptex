# M0 实现说明（no-graph 检索网关）

> 版本：2026-12-04  
> 对应设计：`docs/engram-memory-design.md` v0.4；评测结论：`eval/kb-qa/final-conclusion-2026-12-04.md`

## 范围

M0 只做**检索网关最小闭环**，不建 Engram 图、不写 KB、不接记忆工具：

1. CLI（`init/index/graph build/check/search/answer/start/mcp`）与本地配置/数据目录。
2. OpenViking KB 源：`find` 取候选、`fs/ls` 列文件、`content/read` 读正文。
3. SQLite 章节索引（`index.db`）：文档 + sections + 检索日志 + 反馈；`modTime+size` 预筛 + sha256 增量刷新。
4. 章节级重排：按 `##/###` 切 section，文档分 + 标题/正文词面覆盖排序，每篇最多 2 段，输出 top-k。
5. 存在性验证：`KB 是否记录 X` 类问题要求某 section 覆盖主体 ≥0.8，否则弃权。
6. HTTP + 本地检索页：`/health`、`/api/config`、`/api/index/status`、`/api/search`、`/api/section`、`/api/answer`、`/api/feedback`、`/`。
7. 内嵌 DSH 最小核心 boot 脚手架：profile `profiles/synaptex`（`dsh-base`，禁用 HMR），`synaptex dsh-check` 可启动/释放并验证 agents/llm/tools/systemPrompt。
8. Unit staging + 检索信号：`src/units/`（rule fallback + OpenAI-compatible LLM extractor + `units.db` + pipeline + activate/reject + active-unit rerank），`extract` / `units list|activate|reject` 可跑；LLM 已真实跑通，active-unit 重排已验证但默认关闭（无稳定增益）。
9. 最小答案：`/api/answer` 支持 `mode=fast|deep|auto`；auto 先 fast，低置信才让 DSH 调 `knowledge_search` / `knowledge_expand` 深查；带 tool-call 预算、section 缓存、超时/引用校验降级。另有抽取式 `/api/search.answer` fallback。
11. Engram 图核心：`src/graph/`（GraphStore/GraphSignals/buildGraph）；`synaptex graph build` 从 active units 建 anchor/lexical/source 边；默认 `graphWeight=0`。
12. MCP stdio：`synaptex mcp` 暴露 `synaptex_search` / `synaptex_answer` / `synaptex_expand`；已用 MCP SDK client 实际调用验证。
13. 单测：共 47 个（gateway/kb、HTTP、index、units、llm-extractor、unit-signals、answer、distill、tool-state、graph）。

## 代码结构

```text
src/
├─ cli.ts                 # init/index/check/search/start
├─ config.ts              # 数据目录、config.json 默认值/读写
├─ gateway.ts             # Gateway：find → 索引 section 或在线 content → rankSections
├─ http.ts                # node:http 服务、检索日志/反馈、索引状态
├─ mcp.ts                 # MCP stdio：search/answer/expand
├─ types.ts               # KbDoc/KbClient/GatewayConfig/SearchHit/SectionStore...
├─ index/
│  ├─ build.ts            # 增量建索引（modTime+size 预筛、sha256、删除消失文档）
│  └─ store.ts            # SQLite：documents/sections/retrieval_log/feedback
├─ dsh/
│  └─ boot.ts             # 内嵌 DSH 最小核心 boot（dsh-app-boot + profile，不装 umbrella）
├─ answer/
│  ├─ distill.ts          # 抽取式最小答案 fallback
│  ├─ parse.ts            # answer JSON 解析/校验
│  ├─ llm-answerer.ts     # 直接 OpenAI-compatible LLM 适配器
│  ├─ dsh-answerer.ts     # 内嵌 DSH agent 答案合成（产品默认）
│  └─ service.ts          # top sections → answer
├─ units/
│  ├─ types.ts            # DraftUnit/UnitRecord/状态
│  ├─ rule-extractor.ts   # 确定性 fallback 提取器（unverified）
│  ├─ llm-extractor.ts    # OpenAI-compatible 提纯器（unverified）
│  ├─ pipeline.ts         # section -> staging unit，按 source hash + extractor 幂等
│  ├─ signals.ts          # active unit -> source section 重排 boost
│  └─ store.ts            # units.db（draft/active/rejected）
└─ kb/
   ├─ openviking.ts       # OpenViking find / fs-ls / content-read
   └─ section.ts          # tokenize / parseSections / rankSections / existence gate
profiles/synaptex/         # DSH profile（dsh-base；禁用 HMR）
web/index.html            # 本地检索页
tests/                    # node:test（29）
```

## 运行

```powershell
npm install
npm run build
node dist/src/cli.js init
node dist/src/cli.js index      # 197 docs / 2252 sections（首次全量，之后增量）
node dist/src/cli.js check
node dist/src/cli.js search 技能施法主链路
node dist/src/cli.js start     # http://127.0.0.1:4318
```

数据目录：`$SYNAPTEX_HOME` > `%APPDATA%\Synaptex` > `~/.synaptex`；配置文件 `config.json`，索引文件 `index.db`。

## 已实测

* `npm test`：47/47 pass。
* 真实索引：197 docs / 2252 sections，首次全量约 1~2 分钟；二次跑增量跳过全部文档（约 0.1~0.2s）。
* `check`：OpenViking `health=ok`；index 存在时打印 documents/sections；gateway `degraded=false results=5`。
* `search 技能施法主链路`：top1 = `flow_castskill.md#1. 主链路叙述 [核心]`，索引命中后不再向 OpenViking 传 read_content。
* `start` + `POST /api/search`：返回 section 指针 + `queryId`；`POST /api/feedback` 写入反馈表；`GET /api/index/status` 返回 197/2252。
* `dsh-check`（Node 24，DSH 0.2.2-rc.5）：`DSH boot 完成`，agents/llm/tools/systemPrompt 全 ok，dispose 正常，退出码 0；安装体积约 237MB / 2.5 万文件。
* `extract --limit 20`：20 sections → 20 draft units；`units list --status draft` 可列出；`units activate <id>` 后 staging 变为 draft=19/active=1。
* `extract --provider llm --limit 1 --force`（真实 litllm/deepseek-flash）：1 个 section 生成结构化 unit（triggerWhen/spikeSummary/detail/anchors 均正常），耗时约数秒；extractor 版本/内容变更会重新生成。
* 批量 5 sections 约 18s；active unit 参与检索后，`search BattleAdapter 事件管线` top1 命中对应 `2.1 旧 ISHOW 管线` section。
* **unit rerank 对照（80 条，产品 HTTP 口径）**：product-base 0.811/0.622/MRR 0.566；108 units（w0.03）0.824/0.635/0.573（仅 +1 条 section，噪声级）；375 units（w0.02/0.03/0.05）docRecall 0.811、sectionRecall 0.622、MRR 0.559/0.561/0.550。结论：**没有稳定增益，默认 `unitWeight=0`**。
* 提取失败容错：单 section LLM 返回空 content 时整批继续，记录 failed；366 个 topics core 中 1 个失败，其余 154 新建/211 跳过。
* **Engram 图验证**：375 active units / 3846 edges；词面图 graphWeight=0.02 时 docRecall 0.838 但 sectionRecall 0.595、MRR 0.551；`text-embedding-3-small` 语义图 0.02 时 docRecall 0.851 但 sectionRecall 0.595、MRR 0.537；更高权重更差。结论：**词面/embedding 图扩散均无检索增益，默认 `graphWeight=0`**；图实现保留供 harder 数据集。
* **核心对照（80 条）**：KB 直接 top-5 文档 + 同一 LLM 语义覆盖 **0.320**；章节网关 + DSH deep 到 **0.764**（绝对 +0.444，约 2.4 倍），证明核心增量来自章节网关 + DSH 工具查询，不是单纯换 LLM。
* **最小答案（80 条，产品 `/api/answer`）**：
  * fast：覆盖 0.616 / 精确率 0.910 / 319 字 / p95 2.9s；
  * deep（DSH + KB 工具）：覆盖 0.764 / 精确率 0.926 / 464 字 / p95 15.2s；
  * auto（默认，fast-first）：fast 71 / deep 3，覆盖 **0.610**、精确率 **0.873**、平均 **329 字**、p50 2.3s / p95 6.9s；
  * 工具预算/缓存生效：日志出现 `tool call budget exceeded (6)`；同一 section 重复 expand 返回 cache hit；超时/失败降级到 fast/抽取式（本轮 3 条 degraded）；
  * 工具权限：answer agent deny 掉 29 个 base 全局工具，只保留 `knowledge_search` / `knowledge_expand`；fast 模式全部屏蔽；
  * citation 抽检：默认 **58/74 = 78.4%** 被引用 section 支持、0 缺失；`verifyCitations=true` 后 **71/76 = 93.4%**，但覆盖 0.562、p95 20.3s。

## 未做 / 下一阶段

* **citation 支持率**：默认 78.4%，strict verifier 93.4% 但 p95 20.3s；下一步做“只对低支持点校验/低成本启发式校验”，避免全量 LLM verifier。
* **tool-call 延迟**：auto p95 6.9s、deep 15.2s；下一步降低 deep timeout、缓存 search 结果、限制重复查询。
* **批量 LLM 提纯质量**：366 个 core section 已批量提纯，但 unit 质量/抽检/成本控制仍需完善。
* **未做项目/global 多库**：当前单 KB 单库；多作用域后续补。
* **未接记忆工具联邦**、未实现通用 answerability（只覆盖“是否记录…”形式）。
* 未做 npm 打包发布/安装器；当前是仓库内可运行的开发形态。

## 后续顺序

1. **M0.1 已完成**：SQLite 章节索引/增量刷新/检索日志/反馈；内嵌 DSH 最小核心 boot 验证。
2. **M0.2**：KB 提纯 Agent（接 LLM provider 配置 + 提取 prompt/契约 + staging），把 section 变成结构化单元；再补项目/global 多库。
3. **M1**：记忆工具联邦、通用 answerability、人工有用率与 CI 统计。
4. Engram 图保持暂缓，等 harder 多跳探针集再评估。
