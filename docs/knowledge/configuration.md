# 配置与知识源

## 服务配置的常用默认值

配置文件位于服务数据目录的 `config.json`。回答默认使用 `mode: auto`、`reasoningEffort: auto`、`answerability: heuristic` 和 `citationCheck: heuristic`，网关默认 `topK: 5`、`candidateLimit: 20`、`maxPerDoc: 2`、`minLexical: 0`，具体阈值以 `src/config.ts` 为准。

## 本地 Markdown 知识源如何生效

在设置中选择「本地 Markdown 目录」，填写服务机器上的绝对目录和项目名，保存后重建索引。服务只读取 UTF-8 的 `.md`，每篇最多 8 MiB，跳过点开头文件和目录、`node_modules` 及符号链接，模型不可用时仍可使用全文检索。

本地源固定使用 `baseUrl: "local://markdown"`，`kbUri` 为绝对目录。更新、删除或移动文件后再次重建，SQLite 只保存当前索引，不提供文档版本历史。

## 多知识库如何隔离来源

单源配置只需 `openviking`。多源配置使用唯一的 `sources[].id`，`scope: project` 只对同项目可见，`scope: global` 跨项目可见并按 `globalWeight` 降权和 `globalQuota` 限量。文档以 `(sourceId, uri)` 区分，地址或知识库根变化后必须重建。

`defaultProject` 缺省从 `openviking.project` 或首个启用的 project source 派生，显式值必须匹配启用来源。重复 `(baseUrl, kbUri)`、缺少必要字段或非法 `scope` 会在启动时拒绝。

## 记忆工具联邦的启用条件

记忆工具联邦默认关闭，只作为检索结果尾部的只读补充候选，不改变 KB 排序，也不参与答案引用。只有配置 `federation.enabled: true` 或请求显式 `federation: true` 时才启用，显式请求值只影响当前全局检索请求。

`scopeMap` 按项目映射记忆根，未映射且没有 `targetUri` 的源会跳过。单源超时或失败只标记 `federation.degraded/errors`，不改变 KB 结果和 HTTP 状态码，`timeoutMs` 必须在 50 到 10000 毫秒之间。
