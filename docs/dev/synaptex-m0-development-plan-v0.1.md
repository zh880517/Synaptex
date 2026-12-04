# Synaptex M0 正式开发方案（v0.1）

> 日期：2026-12-05  
> 状态：开发方案草案，待默认值拍板后转正式开发  
> 目标：把已验证的 no-graph 检索网关 + DSH 最小答案，从仓库原型收敛为可安装、可长期运行的本地产品。

---

## 0. 结论

M0 正式范围固定为：

```text
Agent / CLI / HTTP / MCP
→ Synaptex 章节检索网关
→ 内嵌 DSH Agent（可选 knowledge_search / knowledge_expand）
→ 1~5 条最小关键点 + section 指针
```

**不进入 M0 主线**：Engram 图扩散、unit 语义 rerank、记忆工具联邦、会话归档、项目/global 多库。这些保留实验代码或后续里程碑。

---

## 1. 已验证基线与约束

### 1.1 检索

80 条 mlbb 探针：

| 指标 | baseline | no-graph 产品 |
| :--- | ---: | ---: |
| docRecall@5 | 0.662 | 0.811 |
| sectionRecall@5 | 不适用 | 0.622 |
| MRR | 0.520 | 0.566 |
| 负样本 FP | 100% | 0% |
| p95 | 879ms | 955ms |

### 1.2 最小答案

| 方案 | 语义覆盖 | 精确率 | 平均字符 | p95 |
| :--- | ---: | ---: | ---: | ---: |
| KB 直接 top-5 文档 + LLM | 0.320 | 0.910 | 172 | — |
| DSH deep（KB 工具） | **0.764** | **0.926** | 464 | 15.2s |
| DSH auto（fast-first） | 0.610 | 0.873 | 329 | 6.9s |

核心对照成立：**章节网关 + DSH 工具** 相对 KB 直接搜索 + LLM，语义覆盖 0.320 → 0.764。

### 1.3 已验证但默认关闭

* unit rerank：无稳定增益，`unitWeight=0`；
* Engram 图：词面边/embedding 语义边均拖低 sectionRecall/MRR，`graphWeight=0`；
* strict citation verifier：支持率 93.4% 但 p95 20.3s，默认 `verifyCitations=false`。

### 1.4 硬约束

* Node `>=24.9.0 <25`；
* DSH 固定 `0.2.2-rc.5`，只装最小核心，不装 umbrella；
* DSH profile 禁用 HMR；
* 默认只监听 loopback；
* Agent 不直接访问数据库，所有检索/答案通过产品接口。

---

## 2. 产品形态

```text
synaptex init          创建数据目录/配置
synaptex index         建/刷新 SQLite 章节索引
synaptex start         启动本地服务
synaptex search <q>    检索 section 指针
synaptex answer <q>    最小答案
synaptex check         健康检查
synaptex mcp           以 stdio MCP server 运行
```

本地端口默认 `127.0.0.1:4318`。  
数据目录：`$SYNAPTEX_HOME` > `%APPDATA%\Synaptex` > `~/.synaptex`。

---

## 3. 架构与模块

```text
src/
├─ cli.ts                 # CLI / 启动入口
├─ config.ts              # config.json、数据目录
├─ http.ts                # HTTP API
├─ mcp.ts                 # MCP stdio server（正式开发新增）
├─ types.ts               # 对外类型
├─ index/
│  ├─ build.ts            # KB 增量索引
│  └─ store.ts            # SQLite：documents/sections/retrieval_log/feedback
├─ kb/
│  ├─ openviking.ts       # find / fs-ls / content-read
│  └─ section.ts          # tokenize / parseSections / rankSections
├─ answer/
│  ├─ service.ts          # fast/deep/auto、降级、citation 校验
│  ├─ dsh-answerer.ts     # DSH agent + knowledge_* 工具
│  ├─ llm-answerer.ts     # 直接 HTTP LLM fallback
│  ├─ distill.ts          # 抽取式 fallback
│  ├─ parse.ts            # answer JSON / citation 解析
│  ├─ citation-verifier.ts# strict 模式
│  └─ tool-state.ts       # 预算 + section 缓存
├─ dsh/
│  └─ boot.ts             # DSH 最小核心 boot
└─ graph/ units/          # 实验模块，默认不启用
```

---

## 4. 数据与配置

### 4.1 DB

`index.db`：

* `documents`：uri / content_hash / mod_time / size / content；
* `sections`：uri / ord / heading / level / text；
* `retrieval_log`、`feedback`。

`units.db`：

* `units`：staging / active units；
* `unit_edges`：实验图，默认不参与检索。

### 4.2 配置

```json
{
  "openviking": { "baseUrl": "http://127.0.0.1:1933", "kbUri": "...", "project": "mltrunk" },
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
    "graphWeight": 0
  },
  "answer": {
    "mode": "auto",
    "candidateTopK": 15,
    "timeoutMs": 30000,
    "verifyCitations": false,
    "budget": { "maxToolCalls": 6, "maxSearchCalls": 4, "maxExpandCalls": 2 }
  },
  "llm": { "baseUrl": "https://llm.moontontech.net/v1", "model": "deepseek-flash", "apiKeyEnv": "LITLLM_API_KEY" }
}
```

---

## 5. 对外接口

### 5.1 HTTP

* `GET /health`
* `GET /api/config`
* `GET /api/index/status`
* `POST /api/search` `{query, topK?}`
* `GET /api/section?uri&heading`
* `POST /api/answer` `{query, topK?, mode?: fast|deep|auto}`
* `POST /api/feedback`

### 5.2 MCP

正式开发新增 stdio MCP server，至少暴露：

* `synaptex_search`：query → section 指针；
* `synaptex_answer`：query → 最小关键点 + pointers；
* `synaptex_expand`：uri+heading → section 正文。

工具返回必须是**最小结构**，不返回整段 KB。

---

## 6. 最小答案链路

```text
query
→ gateway.search(top15 sections)
→ fast: DSH 基于 sections 直接合成
→ 低置信/复杂: DSH 调用 knowledge_search / knowledge_expand
→ 预算/缓存/超时保护
→ citation 结构校验
→ 返回 points + pointers
```

规则：

* tool budget 6 / search 4 / expand 2；
* 同一 `uri+heading` 单请求只 expand 一次；
* 超预算返回 `BUDGET_EXCEEDED`，要求 agent 立即收口；
* deep 超时/失败 → fast → 抽取式；
* citation 指向不存在 section 的答案点直接丢弃；
* 输出 ≤600 字、≤5 条。

---

## 7. 开发里程碑

### M0.1 基础收口（0.5~1 天）**← 已完成 2026-12-05**

* 冻结 config/schema/API；
* 实验模块（graph/units rerank）默认关闭，不进入检索路径；`start/search` 仅在 `unitWeight>0` 或 `graphWeight>0` 时加载 units/graph；
* 统一错误与 `degraded` 语义；
* 新增 `synaptex answer <query...> --mode fast|deep|auto --top-k N`；
* `npm test` 保持 47 通过。

**验收**：`init/index/check/search/answer` 可运行；无 DSH key 时 `/api/answer` 返回 503，search 正常。

### M0.2 正式答案链路（1~2 天）**← 已完成 2026-12-05**

* fast/deep/auto 配置与请求级覆盖；
* tool budget/cache/降级；
* citation 结构校验；
* 并发 4~8 请求无串话；
* 输出长度/点数约束。

**验收结果**：auto fast-first fast 71 / deep 3，覆盖 0.610、精确率 0.873、平均 329 字、p95 6.9s；负样本 6/6 空答案；citation 缺失 0；citation 支持率默认 78.4%，strict 93.4%。

### M0.3 MCP / Agent 接入（1 天）**← 已完成 2026-12-05**

* `synaptex mcp` stdio server；
* `synaptex_search` / `synaptex_answer` / `synaptex_expand`；
* 工具描述和返回结构固定；
* 已用 MCP SDK client 实际调用 `tools/list` 与三个工具验证。

**验收**：Agent 能在不读 DB 的情况下完成一次“查 KB → 出结论”。

### M0.4 打包与安装（1 天）**← 已完成 2026-12-05**

* `npm pack` 产物包含 `dist`、`profiles`、`web`、DSH profile；
* 干净目录安装 tarball；
* Node 24 下 `dsh-check` / `init` / `check` / `answer` 通过；
* 包体 91.9KB（未压缩），依赖按 lock 安装。

**验收**：全新环境 `npm install <tgz>` → `synaptex check` → `/api/answer` 成功。

### M0.5 验收与文档（0.5 天）**← 已完成 2026-12-05**

* 80 条检索/答案回归；
* citation 抽检；
* README / 配置 / 故障降级说明；
* CHANGELOG / 版本号 `0.1.0`。

---

## 8. 测试与验收门槛

### 8.1 核心门槛

* docRecall@5 ≥0.728（baseline +10%）或 ≥0.85；
* sectionRecall@5 ≥0.60；
* 负样本 FP ≤10%；
* answer 负样本 6/6 空答案；
* auto p95 ≤10s；
* citation 缺失 0；
* 并发 4 请求无串话。

### 8.2 分层测试

* 单元：section/tokenize/rank、answer parse、tool budget、citation、index、graph（实验）；
* 集成：HTTP、MCP、DSH boot、answer 降级；
* 评测：80 条 KB QA + citation 抽检；
* 手工：真实 Agent/CLI 调用一次。

---

## 9. 打包与发布

* 包名暂定 `@synaptex/cli`（待定）；
* `engines.node >=24.9.0 <25`；
* 依赖固定 DSH 最小核心 + `dsh-tools`；
* 不发布源码，只发布 `dist`/`profiles`/`web`；
* 发布前 `npm pack` 检查文件清单与体积；
* 可选 Windows 安装器后置。

---

## 10. 风险

| 风险 | 影响 | 处理 |
| :--- | :--- | :--- |
| DSH provider/key 配置变化 | answer 不可用 | 启动检查、503、search 不受影响 |
| answer p95 波动 | Agent 体验 | auto fast-first + deep 预算 + timeout |
| citation 过度概括 | 答案错误 | 结构校验 + strict verifier 可选 |
| KB 内容变化 | 缓存/索引 stale | 增量索引 + 单请求缓存 |
| DSH 依赖体积大 | 安装耗时 | 最小核心、锁版本、release 说明 |
| 单项目单 KB | 多项目不可用 | M1 再做项目/global 多库 |

---

## 11. 需要拍板的默认值

1. **默认 answer mode**：`auto`（fast-first）还是 `deep`（更准、p95 15s）？
2. **citation 默认**：`verifyCitations=false`（78.4% 支持、6.9s）还是 `true`（93.4%、20.3s）？
3. **包名/发布范围**：`@synaptex/cli` 是否直接用？首发是否只支持单 KB？
4. **MCP 工具名**：`synaptex_search` / `synaptex_answer` / `synaptex_expand` 是否定稿？

建议默认：`mode=auto`、`verifyCitations=false`、单 KB 首发、工具名按上表；三者都可配置。
