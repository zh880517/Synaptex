# T03 Gateway 检索缓存接线

## 目标

在裸 `Gateway` 的检索边界复用完整、健康的 KB 检索结果，并合并完全相同键的并发请求。HTTP 的联邦 wrapper 继续在 Gateway 之上处理 memory tools，联邦结果不进入本任务的缓存值。

## 修改文件

- `src/gateway.ts`
- `src/service/assemble.ts`，仅用于传入缓存选项或构造缓存实例
- `tests/gateway-cache.test.ts`
- 必要时在 `tests/gateway-source-scope.test.ts` 增加来源隔离回归

## 接线位置

缓存必须包住裸 `Gateway.search` 的完整检索逻辑，不能只包 HTTP 路由。`AnswerService` 使用裸 Gateway，`/api/search` 可能再经过联邦 wrapper，放在 HTTP 层会导致两条路径无法复用，放在联邦层又会错误缓存 `toolRefs` 和 `federation` 状态。

可以将现有 `search` 主体抽成私有 `searchUncached`，由新入口先查缓存和 single-flight，再调用原逻辑。不要改变 source 选择、超时、local retrieval、global quota、排序、partial 和 degraded 的现有语义。

## 缓存键和实例边界

键使用 T00 的 stable key，必须包含 query、实际 topK、project、规范化 scopes、workspaceScope、federation 和 workspaceSeeds。source 配置和 Gateway 实例本身绑定，缓存实例不得在 hot apply 或 source 配置变化后继续复用。

`documentRevision` 如果存在，构造缓存时监听 abort 并清空该 Gateway 的缓存。不要把 signal 放入 JSON 键，也不要在 abort 后接受新的缓存写入。没有 revision 的 Gateway 只允许检索结果缓存，使用短 TTL，答案缓存由 T04 单独判断。缓存选项通过 `GatewayOptions` 的内部字段注入，`GatewayRunner` 的公开接口不增加缓存字段。

## 写入资格和返回值复制

只有 `degraded === false`、`partial !== true`、`error === undefined` 且结果非空的响应可以写入。空结果、source 部分失败、正文回填失败和异常响应都回到正常返回路径，不进入缓存。

缓存内部不保存 HTTP 层追加的 `queryId`。每次命中和 single-flight 返回都创建独立的 `SearchResponse`、results 数组和 nested 字段，包括 `answer`、`sources`、`embeddedRetrieval`、`localRetrieval`、`toolRefs` 和 `federation`。确保 router 后续原地追加字段不会污染缓存。

## 不允许的改动

不缓存 `toolRefs`、`federation` 状态或 HTTP 投影，不改 `/api/search` 的日志和 queryId 生成，不改 OpenViking 请求参数，不把结果写入 SQLite，也不实现答案缓存。

## 测试要求

使用可计数的 fake `KbClient` 验证同键并发只调用一次底层 find。覆盖不同 topK、project、scopes、workspaceScope、workspaceSeeds 和 source 配置不命中，覆盖 partial、error、degraded、空结果不写入，覆盖 revision abort 清空和返回对象复制。

增加一个 transport 回归，先让 `/api/search` 给一次响应追加 `queryId`，再请求相同查询，确认第二次响应没有前一次的 id 或可变数组引用。该测试沿用现有 HTTP harness，不创建仓库外临时目录。

## 验收条件

`/api/search` 和普通 `/api/answer` 经过同一裸 Gateway 时可以复用健康检索结果。联邦 memory tools 仍按原规则调用，source 隔离和 global quota 不变，缓存关闭时所有现有 Gateway 测试逐字保持原语义。

## 回滚方式

关闭 Gateway 缓存选项或移除入口包装即可回到 `searchUncached`。不得通过修改排序阈值、source 权重或 timeout 来掩盖缓存问题。
