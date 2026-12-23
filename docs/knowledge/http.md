# 本机 HTTP 检索与工作区接口

## 如何确认服务正在运行

默认服务地址为 `http://127.0.0.1:4318`。用 `GET /health` 检查进程是否响应，再用 `GET /api/settings/overview` 查看服务状态。健康检查成功只说明服务可达，具体知识源连通性、索引和模型仍需分别核对。

## 外部程序如何搜索工作区文档

向 `POST /api/workspace-docs/search` 提交 JSON。`workspace` 填工作区根目录的本机绝对路径，`query` 填问题。可通过 `GET /api/projects` 获取已登记项目的 `path`。请求需带 `Content-Type: application/json` 和 `X-Synaptex-Request: 1`。

```json
{"workspace":"D:\\Projects\\Example","query":"怎么更新安装包","topK":5}
```

目标目录需有有效的 `.synaptex/config.json`。缺少配置时返回 400，无法建立索引时返回 503。此接口不查询全局知识源。

## 如何用接口读取工作区检索到的整篇文档

调用 `POST /api/workspace-docs/preview`，使用同一工作区的 `workspace` 和搜索结果中原样返回的 `uri`、`sectionId`。与工作区搜索使用相同请求头。响应包含相对路径 `path` 和整篇文章的渲染节点 `nodes`，不返回原始 Markdown。指针过期时返回 409，请重新搜索后再预览。

## 如何通过接口同步已登记的工作区

从 `GET /api/projects` 取得项目 `id`，将 `{"id":"项目ID"}` 提交到 `POST /api/projects/sync`。该请求会重新读取本地配置并校验文档。只想查询当前状态可改用 `POST /api/projects/status`。两者都需控制台请求头，且不会重写索引配置。

## 控制台请求返回 403 要检查什么

工作区检索、预览以及项目管理的 POST 请求需要 `Content-Type: application/json` 和 `X-Synaptex-Request: 1`。浏览器的 `Origin` 必须是同端口的 HTTP 回环地址。建议从服务本身提供的页面操作。本机非浏览器客户端可以不发送 `Origin`。

## 如何检索和展开全局知识库章节

向 `POST /api/search` 发送 `{"query":"检索内容","topK":5}`，按需附加 `project` 与 `scopes`。用返回的 `uri`、`heading`、`sectionId` 作为 `GET /api/section` 的查询参数，逐项做 URL 编码并保持相同的项目与范围。省略精确指针且存在同名章节时可能返回 409。

需要生成带引用的答案时使用 `POST /api/answer`。全局接口中的 `project` 是知识源所属的项目名，与工作区路径和项目 MCP 地址中的 ID 分别使用。
