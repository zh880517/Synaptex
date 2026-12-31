# T02 通用内存缓存与 single-flight

## 目标

提供不依赖知识库、HTTP 和模型的内存缓存原语，统一处理 TTL、LRU、并发合并、失败清理和值复制。该任务完成后仍不改变任何 Gateway 或 AnswerService 行为。

## 修改文件

- 新增 `src/cache/request-cache.ts`
- 新增 `tests/request-cache.test.ts`
- 如需导出，仅从内部使用方直接导入，不把缓存类型加入公开 HTTP 类型

## 接口要求

缓存原语至少支持 `get`、`put`、`delete`、`clear`、`size` 和 `dispose`。构造参数包含 `maxEntries`、`ttlMs`、时钟函数和可选的 `clone` 函数，测试可以注入单调递增的 fake clock。

single-flight 至少支持按字符串键登记 promise、等待已有 promise、完成后删除和失败后删除。删除动作必须使用 promise 身份比较，避免旧 promise 的 finally 删除后来登记的新 promise。

缓存过期采用惰性删除即可，LRU 在命中时刷新顺序，容量超限时只删除最旧项。缓存值不应直接暴露内部可变对象，调用方未提供 clone 时只能保存不可变或由调用方保证复制的值。

## 并发和异常规则

第一个请求是 leader，后续相同键是 waiter。leader 失败时所有 waiter 可以看到同一次失败，但失败结果不得进入完成缓存，下一次请求必须能够重新执行。一个 waiter 放弃等待不能取消仍被其他 waiter 使用的 leader 任务。

缓存组件异常时由调用方回到无缓存路径，不能把缓存读写异常转换为 degraded 结果或空答案。该原语不负责判断权限、citation、partial、degraded 或答案质量。

## 测试要求

覆盖命中、miss、TTL 到期、LRU 淘汰、显式删除、clear、同键并发只执行一次、leader 成功、leader 失败后重试、旧 promise 不删除新 promise，以及 clone 隔离。测试只使用内存和 fake clock，不创建临时文件。

## 验收条件

测试可以稳定重现每条并发和失效规则。缓存容量和 TTL 都由构造参数控制，原语没有隐含的全局单例、网络访问、定时器泄漏或持久化写入。

## 回滚方式

删除 `src/cache/request-cache.ts` 和对应单测即可。T03 只有在 T02 通过后才能接入该原语。
