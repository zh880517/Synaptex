# T01 修正 ToolState 单请求缓存

## 目标

修复 DSH 单次回答内的 `knowledge_search` 缓存键和写入资格。该任务不引入跨请求缓存，完成后只减少同一次回答中的错误复用和重复调用。

## 修改文件

- `src/answer/tool-state.ts`
- `src/answer/dsh-tools.ts`
- `tests/deep-governance.test.ts`

## 实现要求

将 `cachedSearch` 和 `cacheSearch` 的参数改为至少包含 query 与规范化后的 topK。可以保留现有 query 的空白归一化，但不得删除大小写、数字、否定词和运算符。不同 topK 必须产生不同缓存项。

将 `shouldCacheSearch` 的输入扩展为 `degraded`、`partial`、`error` 和结果数量。只有完整、非 degraded、非 partial、无 error 且结果非空的响应可以写入本次请求缓存。命中缓存仍然不消耗 search 或 tool 预算，缓存 miss 的预算顺序保持现有行为。

缓存 payload 继续只提供 DSH 工具所需的 results，不增加跨请求元数据，也不把 `queryId`、project 或 transport 字段写入 ToolState。

## 测试要求

补充同 query 不同 topK 的隔离测试，补充 partial、error、degraded 和空结果不缓存测试，保留现有 query 规范化和预算不消耗测试。测试使用内存替身，不写文件，不调用 `os.tmpdir()` 或 `os.homedir()`。

## 验收条件

同一次回答中相同 query 和 topK 只调用一次 Gateway。topK 不同会再次调用，partial 或 error 结果不会污染后续调用。现有 `deep-governance` 测试全部通过，其他工具预算和 workspace incomplete 标记保持不变。

## 回滚方式

只回滚 `ToolState` 参数和 `shouldCacheSearch` 条件，不触碰 Gateway、AnswerService 或公开协议。
