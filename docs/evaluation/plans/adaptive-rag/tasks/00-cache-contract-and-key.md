# T00 缓存契约和缓存键冻结

## 目标

在写缓存实现前冻结第一阶段的边界、键组成、复制语义和失效方式。该任务只允许增加内部类型和纯函数测试，不改变运行期请求结果。

## 技术决定

缓存只存在当前 `Gateway` 或 `AnswerService` 实例的内存中。服务热应用会创建新实例，旧实例在 `waitIdle` 后释放，因此第一阶段不使用磁盘缓存，也不需要跨实例恢复缓存。

`documentRevision` 作为实例级失效信号使用。不要把 `AbortSignal` 直接 JSON 序列化到键中，持有该 signal 的缓存实例在 abort 时清空。没有 revision 的普通来源只能使用短 TTL 检索缓存，答案缓存必须有可验证的 section 证据。

检索缓存位于裸 `Gateway`，联邦 wrapper 的 `toolRefs` 和 `federation` 状态不进入缓存值。答案缓存位于普通 `AnswerService`，工作区 `answerWorkspace` 继续使用现有独立缓存。

## 修改文件

本任务只新增内部契约和纯函数测试，不修改运行期行为。

- 新增 `src/cache/types.ts`，定义内部缓存项、命中状态、TTL/LRU 选项和 single-flight 结果类型。
- 新增 `src/cache/key.ts`，定义 query、topK、`SearchContext` 和答案配置的稳定键函数。
- 新增 `src/cache/version.ts`，定义 `answerCacheVersion`，提示词、解析器、citation 规则发生不兼容变化时必须手动递增。
- 新增 `tests/cache-key.test.ts`，只测试纯键函数和规范化规则。
- 不修改 `src/types.ts` 的 HTTP 返回契约，不在本任务增加 `cacheHit` 或 `interactionId` 字段。

## 键规则

检索键至少包含版本号、保留大小写的 exact query、归一化后的 topK、project、scopes、workspaceScope、federation、workspaceSeeds 和缓存策略版本。source 集合和配置版本由缓存实例绑定，不能把不同 source 配置的结果放进同一实例继续使用。

答案键在检索键基础上加入请求的 mode、`useDsh`、模型 id、提示词版本、citation 检查配置和答案配置版本。当前 `AnswerService` 没有这些字段时，T04 必须由 `buildAnswerService` 显式传入 model id 和 `answerCacheVersion`，不能从 prompt 文本临时推断。没有稳定模型或提示词版本时不得开启答案缓存，不能用当前时间或随机值伪装版本。

exact query 只做 Unicode 规范化、首尾空白移除和连续空白折叠。大小写、数字、运算符、否定词、错误码和输出格式全部保留，不能复用 `ToolState` 现有的无条件小写键。

## 不允许的扩展

本任务不修改 settings 页面、不添加持久化表、不实现语义相似度、不调整 answerability 或 citation 阈值、不改变联邦调用顺序，也不修改 `/api/answer` 的 `queryId` 行为。缓存开关先作为 `GatewayOptions`、`AnswerServiceOptions` 或装配层的内部选项，不扩展公开 `AnswerConfig`。

## 测试要求

新增 `tests/cache-key.test.ts`，覆盖 exact query 规范化、topK、SearchContext 全字段、默认值归一化、模型和提示词版本。测试不依赖 Gateway、模型、网络或文件系统。

## 验收条件

相同语义的键在稳定序列化后完全一致。不同 topK、context、workspaceScope、模式、模型或提示词版本一定不同，大小写敏感标识符不会因为键规范化被合并。所有纯函数测试不创建临时目录，不依赖网络或模型。

## 回滚方式

删除新加的内部缓存类型和键函数即可回到原有代码，不能留下公开配置字段或数据库迁移。
