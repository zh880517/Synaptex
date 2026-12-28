# 服务配置示例与 HTTP 接口

## 服务数据目录中的 config.json

`config.json` 关键默认值（以 `src/config.ts` 为准）：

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

显式配置 `citationCheck` 时以该字段为准。省略时，旧开关 `verifyCitations: true` 会映射到 `strict`，其余情况使用 `heuristic`。

## 本地 Markdown 知识库

1. 在「设置 → 知识源」选单源的「本地 Markdown 目录」，或在多源列表点「+ 本地 Markdown」。填写运行服务的机器上的绝对目录和项目名。多源还需填写唯一的 id。
2. 测试连接只读扫描目录。保存后点击「重建索引」。服务只读取 UTF-8 的 `.md`，每篇最多 8 MiB，跳过点开头的文件及目录、node_modules 和符号链接。请选专用资料目录，避免把不需要检索的文件放进去。
3. 搜索页显示实际检索模式。本机 Ollama 在 `127.0.0.1:11434` 提供 `bge-m3` 时可用全文与向量混合检索。模型不可用时仍能全文搜索，模型恢复后再次重建可补齐缺失向量。检索无需回答模型密钥。生成回答时，所选片段可能发给已配置的回答模型。
4. 更新、删除、移动文件后再次重建。原文由目录管理，SQLite 保存当前索引，不提供版本历史。切换目录后旧索引不参与新目录的搜索。

配置文件沿用单源的 `openviking` 字段或多源的 `sources[]`。本地源固定使用 `"baseUrl": "local://markdown"`，`kbUri` 填绝对目录，例如 `"D:\\Knowledge\\docs"`。搜索返回的 `markdown://` URI 和章节指针可直接用于展开。

## 多 KB 配置（可选）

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

请将示例中的 `kbUri` 换成实际资料根。

* `scope: "project"` 的 source 只对同 `project` 的查询可见；`"global"` 跨项目可见，分数乘 `globalWeight`（默认 0.9）、最多保留 `globalQuota`（默认 2）条。
* 同一 `(baseUrl, kbUri)` 不能配两次；`sources` 非数组、字段缺失、`scope` 非 `project|global`、`enabled` 非布尔均启动 fail fast。
* `defaultProject` 缺省按 `openviking.project`（匹配时）→ 首个 enabled project source 派生；显式值不匹配任何 enabled project source 会启动报错。
* 只有 global source 时没有默认项目，检索只查 global。
* 文档以 `(sourceId, uri)` 区分。同名章节通过来源、正文版本和章节序号定位。`indexed:false` 表示仅当前请求可用的在线指针，需建库后再从 Web 展开。地址或知识库根变化后请重建。清单异常或超过 50 页仍有下一页时会报错，本轮保留缺失行。
* LLM 和知识源共用配置摘要，外部更改可能触发 409。只补密钥或首次成功建库都会刷新回答能力。连接测试会清空密钥输入，保存新密钥前请重新填写。
* 索引/检索按 source 归属：重建索引（`/settings` 或 `POST /api/index/rebuild`）逐个 source 构建，全部成功后才清理未配置 source 的旧文档。

## 记忆工具联邦（可选，默认关闭）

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

* `federation.enabled` 默认 `false`（只有显式 `true` 才启用）；全局检索请求的 `federation:true|false` 只覆盖本次请求，**请求值优先于配置**。
* `scopeMap` 是 `project → target_uri`：命中时该源只查映射根，未映射且无 `targetUri` 时跳过该源（不跨项目查）；`targetUri` 是未命中时的默认记忆根。
* `transport: "http"` 请求体固定 `read_content:false`（只读、不复制正文）；`transport: "mcp"` 支持 `url`（streamable HTTP）或 `command/args/env`（stdio）。
* 超时/失败只降级该源（响应 `federation.degraded/errors` + stderr 一行），不影响 KB 结果与 HTTP 状态码；`timeoutMs` 范围 50..10000。

## 接口

HTTP：

| 接口 | 作用 |
| :--- | :--- |
| `GET /health`、`GET /api/config`、`GET /api/index/status` | 健康、非敏感配置、索引状态（多 source 时后两者附带 `sources`） |
| `POST /api/search` | `{query, topK?, project?, scopes?, federation?}` → section 指针 + `queryId`（联邦开启时尾部追加 `toolRefs`（≤3 条）/`federation` 状态） |
| `GET /api/section?uri=&heading=&sectionId=` | 传搜索结果中的原始标题和精确指针，可带 `project` 和重复的 `scopes`。旧请求仅在唯一命中时兼容，歧义返回 409，指针失效返回 404，未建库返回 503 |
| `POST /api/answer` | `{query, topK?, mode?, project?, scopes?}` → 1~5 条关键点 + citations |
| `POST /api/feedback` | `{queryId?, usedIds?, negative?}` |
| `GET/HEAD /api/updates` | 检查安装类型、更新策略、候选版本和历史。`enabled: false` 表示没有在线更新管理器。`enabled: true, configured: false` 表示管理器可用但没有发布源。 |
| `POST /api/updates` | 需要控制台写请求头。传 `{"action":"check"}` 检查更新，`download` 下载已发现的版本，`install` 按需下载并排队安装。`rollback` 需要在 `value` 中传 `history` 返回的版本 ID。`settings` 需要在 `value` 中同时传入 `channel`（stable 或 preview）、`hours`（1–168）及布尔值 `check`、`download`、`install`。 |
| `GET /api/stats?since=` | 只读汇总检索量 / p50 / p95 / degraded / 反馈计数；`since` 可选（Unix ms 或 ISO 8601，含边界），无索引返回稳定零值 |
| `GET/HEAD /api/logs?source=buffer\|file&name=` | 运行日志尾部（缓冲 8 键；文件模式固定 3 个托盘日志名、≤64KB/≤200 行；只读、无需 CSRF） |
| `GET/HEAD /api/settings/export?what=config` | 脱敏 `config.json` 导出（`attachment`；不含 `secrets/llm.bin` 与 `ovcli.conf`；不落盘） |
| `GET/HEAD /api/settings/backups` | 已有 `config.json.bak-*` 列表（裸数组、倒序、≤200、无路径/内容） |
| `GET/HEAD /api/settings/backups/download?name=` | 单个备份**原样字节**下载（名单成员 + 路径 + ≤1MiB 守卫） |
| `GET/HEAD /api/settings/workspaces`、`PUT /api/settings/workspaces` | 工作区 → 知识库组映射视图 `{version, workspaces:[{path,group}], digest}` / 保存（`PUT` body `{workspaces, expectedDigest}`，需 CSRF 三条件与 digest 乐观锁；集中写入 `<dataDir>/workspace-config.json`；字段错 400、冲突 409 `ECONFLICT`；详见 [控制台写入与并发冲突](architecture.md#控制台写入与并发冲突)） |
| `POST /api/workspace-docs/search` | `{workspace,query,topK?}`，只检索指定工作区，返回章节指针 |
| `POST /api/workspace-docs/preview` | `{workspace,uri,sectionId?}`，返回相对路径和渲染节点 |
| `GET/HEAD /api/projects` | 列出本机已登记的工作区（存储在数据目录的 `workspace-config.json`） |
| `POST /api/projects/folders` | 本机网页选择框使用。需回环连接、同源 Origin 和控制台写请求头。`path: null` 列出磁盘，指定路径只列一层子目录，传入项目 `id` 可使用工作区相对路径。可用 `filter` 筛选名称，超过 500 项时返回 `truncated`。浏览不保存配置或授权。 |
| `POST /api/projects/prepare-folder` | 本机控制台手动选择文档目录。需同源 Origin、写请求头、项目 `id`、`digest`、`operation`、`path` 和相应的 `sourceId`。只校验并返回目录信息和一次性凭据。外部目录确认后向 `/api/projects/source` 提交相同操作、`token` 和 `confirmedPath`。 |
| `POST /api/projects/{pick-folder,add,rename,remove,status,graph,folder,sync,connect}` | 选择目录、添加、改名、移出、状态、初始化代码索引、设置文档目录并建库、同步本地索引和写入项目配置。需要控制台写请求头。选择目录时可传工作区 `id` 限定文档范围，取消返回 `path: null`。添加使用 `path` 和可选 `name`，其余操作使用已登记的 `id`。 |

`/api/search`、`/api/answer` 成功请求各向 stderr 输出一条单行 JSON 结构化日志（`event/query/queryChars/project/scopes/degraded/latencyMs/resultCount`，answer 另含 `mode/answerChars/citations/abstain`；query 截断到 120 字符，不打印请求头/密钥），可用 `createHttpServer({log:null})` 关闭。字段与口径见架构文档 §14。

`project` 为非空字符串；`scopes` 为 `["project","global"]` 子集（去重，空数组 400）。多 source 时响应追加 `sources`/`partial` 与命中归属 `source/project/scope`；单源省略归属字段，可附带 `sectionId`。`federation` 为可选布尔（非布尔 400）：缺省跟 `config.federation.enabled`，显式 true/false 只影响本次请求；关闭态响应不出现 `toolRefs`/`federation` 键。

`/api/answer` 与 MCP `synaptex_answer` **不接联邦**（答案/citation 仍以 KB 为准；MCP 工具面已收窄为仅 `synaptex_answer`）。

默认 stdio 代理根据启动目录绑定项目。Windows 独立服务版使用本机命名管道，项目 HTTP MCP 地址和旧全局地址均返回 410。托盘版和源码运行仍支持 `POST /mcp/<工作区ID>`，旧全局地址返回 410。

调用 `synaptex_answer` 只需传 `query`，可选 `topK` 和 `source`。兼容同一根目录的 `workspace`，拒绝其他路径和 `project`、`scopes`、`mode`。宿主可在请求的 `_meta` 中提供 `threadId` 和 `sessionId`，用来隔离缓存和对话。项目访问权限仍由工作区登记和来源授权决定。

已配置文档目录时使用工作区独立索引。否则仅使用与项目根目录完全匹配的知识源映射，不继承父目录或附加全局源。成功时返回答案正文，模型不可用或未产出答案时返回本项目命中 JSON。没有可用知识库时，回退结果为空。

服务默认只监听 `127.0.0.1`，无鉴权，不面向公网。
