# T05 热应用、日志和传输安全

## 目标

验证缓存实例与运行期快照、热应用排空、日志和 HTTP transport 的边界。该任务只增加内部可观测性和安全回归，不在缓存实现中引入反馈事件或修改公开协议。

## 修改文件

- `src/service/assemble.ts`，确认每次装配得到独立缓存实例
- `src/gateway.ts` 和 `src/answer/service.ts`，接入结构化 cache log sink
- `src/server/router.ts` 仅在测试证明需要时调整响应复制，不增加新的公开缓存字段
- `tests/server-close-apply.test.ts`、`tests/http-index.test.ts` 或新增专门回归文件

## 热应用边界

新配置发布时必须创建新的 Gateway、AnswerService 和缓存实例。旧实例继续服务在途请求，`waitIdle` 完成后再 dispose，旧缓存不能被新实例读取。缓存组件不能使用模块级单例，否则会绕过现有热应用隔离。

如果 `documentRevision` abort，相关 Gateway 和答案缓存立即停止写入并清除旧项。服务关闭、模型配置变化、citation 配置变化和 source 列表变化都通过新实例隔离，不能依赖 TTL 作为唯一失效手段。

## 日志字段

缓存日志至少包含 `cacheLayer`、`cacheStatus`、`cacheKeyVersion`、`cacheReason`、`cacheAgeMs`、`coalesced` 和预计节省的调用次数。日志使用现有 answer 或 server log sink，不打印完整 query、缓存键正文、答案正文、密钥和未授权 source。

HTTP 响应在本任务保持兼容。`/api/search` 的 `queryId` 仍由路由层生成，`/api/answer` 是否返回 queryId 留给后续反馈事件任务。缓存内部必须去除 transport 字段，不能因为响应追加而污染下一次命中。

## 测试要求

验证旧服务在途请求完成前不会被新缓存覆盖，热应用后新 answer 不命中旧答案，旧实例 dispose 后不会有定时器或 promise 泄漏。验证日志字段在 hit、miss、coalesced、bypass、stale 和失效原因下完整且不含敏感正文。

## 验收条件

服务热应用、配置变更、revision abort 和关闭流程都能隔离缓存。HTTP、MCP 和 CLI 的既有字段与状态保持不变，日志可以区分缓存节省与实际下游调用，不会把缓存命中误记为新的 source 请求。

## 回滚方式

关闭 cache log sink 和缓存选项后，现有服务生命周期与 HTTP 输出完全恢复，不回滚热应用的原有排空逻辑。
