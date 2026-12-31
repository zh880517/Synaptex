# 缓存与重复请求合并

本功能第一阶段只解决精确重复请求、在途请求合并和可验证的答案复用。先建立稳定的缓存契约，再引入语义近似缓存，避免把一次错误回答扩大成大量错误命中。

## 当前实现和缺口

`ToolState` 在一次 DSH 回答内保存 `knowledge_search` 和 `knowledge_expand` 结果，生命周期结束后缓存即丢失。`knowledge_search` 的键目前只包含规范化 query，没有包含 `topK`，`shouldCacheSearch` 只排除 `degraded`，仍可能缓存 `partial` 或带 error 的结果。

`WorkspaceAnswerCache` 是当前唯一的跨请求答案缓存。它使用 `AbortSignal` 作为文档 revision，默认 5 分钟、最多 64 项，读取时会复核 `AnswerEvidence`。普通 `AnswerService` 每次都调用 `Gateway.search`，`Gateway` 也没有跨请求缓存，`trackInFlight` 只用于等待热应用排空，不能合并相同请求。

HTTP `/api/search` 会在响应对象上追加 `queryId`。如果缓存直接复用同一个可变对象，第一请求的 `queryId` 可能泄漏到后续请求，因此缓存必须保存内部副本，并在返回前创建新的响应对象。

## 第一阶段的范围

第一阶段包含以下能力。

1. 修正单次 DSH 工具缓存键，使不同 `topK` 不会互相复用。
2. 在 `Gateway` 边界增加检索结果缓存和同键 single-flight。
3. 在 `AnswerService` 边界增加答案缓存和同键 single-flight。
4. 为缓存命中、未命中、等待合并和失效记录结构化可观测信息。
5. 保持现有 HTTP、MCP 和 CLI 响应字段兼容。

第一阶段不做语义相似问题匹配，不把缓存写入 `IndexStore`，也不把缓存结果写回 Markdown 或 OpenViking。持久化缓存、跨用户共享和自动改写查询放到后续阶段，直到权限和隐私边界确认。

## 两层缓存分别解决什么问题

检索缓存保存完整的 `SearchResponse` 内部副本，包括章节、排序分数、partial、error、sources 和检索模式。命中检索缓存后仍可按当前回答模式生成答案，因此它适合同时服务 `/api/search` 和 `/api/answer`。

答案缓存保存已通过结构校验和 citation 校验的 `AnswerDigest`，并保存结果章节的证据指针和 revision。答案缓存命中后可以跳过 DSH，但返回结果仍要使用当前 query，并重新计算本次请求的 `latencyMs` 和 transport 级字段。

## 缓存组件的代码落点

建议新增一个只负责内存、TTL、LRU 和 single-flight 的通用组件，例如 `src/cache/request-cache.ts`。它不理解知识库权限和答案质量，只接受调用方提供的键、值、写入资格、失效 token 和复制函数。

`Gateway` 或其外层装配器持有 `RetrievalCache`，保证 `/api/search` 和 `/api/answer` 使用同一份检索缓存。`AnswerService` 持有独立的 `AnswerCache`，答案配置、模型、提示词或 citation 校验策略变化时由新服务实例自然隔离旧答案。 HTTP 的 federated wrapper 继续在裸 Gateway 之上处理 `toolRefs` 和 `federation` 状态，不能缓存完整联邦响应。

`WorkspaceAnswerCache` 暂时保留现有实现。后续可以抽取共同的 TTL、LRU 和 revision 接口，但不能为了复用而移除工作区已有的证据复核和 `AbortSignal` 失效语义。

## 精确缓存键如何组成

检索缓存键建议使用版本化数组，再进行稳定序列化。

```text
[
  "retrieval-v1",
  exactQuery,
  normalizedTopK,
  project,
  normalizedScopes,
  workspaceScope,
  federation,
  workspaceSeeds,
  sourceSnapshot,
  retrievalPolicyVersion,
  knowledgeRevisionToken
]
```

答案缓存键在检索键基础上增加回答配置。

```text
[
  "answer-v1",
  retrievalKey,
  answerMode,
  useDsh,
  modelId,
  promptVersion,
  citationCheck,
  answerConfigVersion
]
```

`exactQuery` 只做 Unicode 规范化、首尾空白移除和连续空白折叠，保留大小写、数字、运算符、否定词、错误码和输出要求。现有 `ToolState.searchCacheKey` 会转小写，不能直接作为跨请求缓存键，避免代码符号或大小写敏感字段被错误合并。

`normalizedScopes`、`workspaceScope.sourceIds` 和 source 配置必须排序并去重。`undefined`、空数组和默认值要统一成一个明确的表示，避免同一请求因为 JSON 表达不同产生多个缓存项。

## revision 和来源快照如何处理

本地工作区已有 `Gateway.documentRevision`。第一阶段把 revision 视为缓存实例的命名空间，不把 `AbortSignal` 序列化进键。revision 被 abort 后整组缓存立即清空，索引重建、来源配置变化和工作区映射变化都必须创建新的服务或 revision，旧缓存不能迁移。

普通全局 Gateway 当前没有统一的可序列化知识 revision。第一阶段先按服务实例隔离检索缓存，并用短 TTL 限制没有 revision 的来源。答案缓存只有在 `SectionStore` 能提供 citation section hash 时才启用，远端没有可展开 section 的来源暂不启用答案缓存。后续如果 `IndexStore` 增加递增 generation，再把 generation 作为 `knowledgeRevisionToken` 纳入共享缓存键。

`sourceSnapshot` 表示参与本次请求的 source id、scope、project 和配置版本。缓存不能因为命中同一个 URI 就跨 source 合并，跨 source 去重仍由当前 Gateway 规则负责。

## 哪些检索结果可以写入缓存

检索缓存只接受 `degraded === false`、`partial !== true`、`error === undefined` 的完整响应。空结果第一阶段默认不写入，避免一次暂时性空源或索引未就绪把后续请求固定为无命中。

缓存值必须是深复制或不可变值。HTTP 层追加 `queryId`、MCP 层投影字段和调用方日志字段不能写回缓存对象，返回前要生成新的数组和对象。

## 哪些答案可以写入缓存

答案必须满足以下条件才允许写入。

- `degraded` 为 false。
- `partial`、`error` 和 `abstain` 均未出现。
- 至少有一个答案点。
- 每个 citation 都能在当前 `SectionStore` 中定位。
- citation 检查已经完成，答案没有依赖未复核的 snippet 兜底。
- 当前请求没有实时性、权限或会话指代要求。

fast、deep 和 auto 的最终模式都要写入答案键。auto 先 fast 后 deep 的结果不能用同一个键覆盖，因为模型配置、工具预算和证据范围可能不同。

## single-flight 如何工作

调用方先查已完成缓存，再查同键在途 promise。没有命中时，第一个请求创建 promise 并登记，后续相同键只等待这个 promise。promise 完成或失败后都要移除登记，失败结果不进入缓存，下一次请求可以重试。

等待方不应修改共享结果。每个等待方都拿到独立的响应副本，并使用自己的 transport 元数据。调用方放弃等待时只取消自己的等待，不应直接取消仍被其他请求使用的底层检索或生成任务。

single-flight 只合并完全相同的键。不同项目、不同 scopes、不同 topK、不同模式和不同 revision 即使 query 相同也必须分开执行。

## 工作区答案缓存如何复用现有规则

工作区流程仍然先完成工作区映射、KB 首轮检索和 CodeGraph 状态检查，再检查答案缓存。这些步骤决定了当前权限范围和证据 revision，不能因为缓存而跳过。

通用答案缓存可以复用 `equivalentQuestion` 的保守问句折叠和 `AnswerEvidence` 的证据复核思路，但不能直接把工作区的 `conversation` key 用到普通问答。包含“刚才”“上述”“这个”等指代的追问继续禁用缓存。

## 权限和隐私边界

第一阶段缓存只存在当前服务进程的内存中，不写用户可共享的持久文件。当前服务按本机用户运行，但键仍必须包含项目、scopes、workspace source 和 federation 范围，为以后多用户部署保留授权隔离位置。

如果未来允许多个用户共用服务，必须增加 principal 或 ACL fingerprint。没有这个字段前，不允许启用跨用户持久答案缓存，也不能用全局语义缓存代替权限检查。

## 失效、容量和异常处理

缓存项需要 TTL 和 LRU 双重限制。建议初版沿用工作区缓存的 5 分钟和 64 项作为待评估默认值，最终数值由命中率、内存占用和错误命中率决定，不把这个数值写成不可调整的产品契约。

以下情况必须删除或隔离相关缓存，索引 revision 变化、source 配置变化、回答模型变化、提示词或 citation 策略变化、服务热应用切换、证据复核失败和 TTL 到期。缓存组件异常时直接回到当前无缓存路径，不能让缓存故障变成回答故障。

## 可观测性字段

每次检索和回答都记录以下内部事件字段。

```text
cacheLayer       retrieval | answer | none
cacheStatus      hit | miss | coalesced | bypass | stale
cacheKeyVersion  retrieval-v1 | answer-v1
cacheReason      expired | revision | partial | degraded | followup | policy | permission
cacheAgeMs       命中项年龄
savedCalls       预计节省的 search、expand 或 LLM 调用数
```

日志不记录完整缓存键中的敏感正文。需要关联反馈时使用 interaction id，答案缓存命中也要保留原始 query、当前策略版本和 citation 列表。

## 分阶段实现顺序

第一步修正 `ToolState` 的 key 和缓存资格判断，并补单次回答回归。第二步在 Gateway 增加检索缓存和 single-flight，确认不会复用 `queryId` 或跨 context 泄漏。第三步在 `AnswerService` 增加答案缓存，先只允许 exact key 和有可验证 section evidence 的来源。第四步用离线样本校准语义缓存，单独评估误命中后再启用。

建议所有新能力先由 feature flag 控制。默认关闭时必须保持当前响应和预算语义，打开后只增加可观测字段和缓存收益，不改变 citation、abstain、degraded 和权限边界。

## 验收条件

检索缓存命中时底层 Gateway source 请求次数为零，答案缓存命中时 DSH 请求次数为零。相同键的并发请求只执行一次底层工作，不同 topK、context、source、revision、模型或策略不会互相命中。

`degraded`、`partial`、带 error、abstain、无 citation、指代追问和实时问题不得写入或读取答案缓存。文档或 source 变化后旧答案不命中，缓存对象不泄漏前一请求的 `queryId`、project、sources 或可变数组。

性能验收同时报告命中率、LLM 调用下降比例、工具调用下降比例、p50/p95、内存占用和误命中率。缓存关闭或组件异常时，现有质量测试和回答降级行为保持不变。

## 必须补充的测试

- `ToolState` 相同 query 的不同 `topK` 不复用，大小写和空白归一化不改变标识符语义。
- `Gateway` 相同键并发调用只触发一次 source find，不同 context、topK、revision 分开执行。
- `partial`、error、degraded 和空结果不能进入检索缓存。
- `AnswerService` 命中答案缓存时不调用 fast、deep 或 verifier，缓存失效后恢复调用。
- 答案缓存拒绝 abstain、无 citation、部分 source 失败和实时问题。
- single-flight 的 leader 失败后会清除 promise，后续请求可以重新执行。
- 缓存返回值不会带出前一请求的 `queryId`、project、sources 或数组引用。
- LRU、TTL、服务热应用和 revision abort 都能清理旧项。

## 执行任务

缓存实现按[执行任务目录](tasks/README.md)中的 T00 至 T06 顺序推进。T00 先冻结键、实例边界和协议约束，T01 修正单次 DSH 缓存，T02 提供通用内存原语，T03 接入裸 Gateway，T04 接入普通 AnswerService，T05 验证热应用和传输安全，T06 才决定灰度和默认开关。

每个任务都必须保持当前无缓存路径可回退，不能把 queryId、联邦 toolRefs、工作区会话缓存或公开 settings 契约提前混入。

## 尚待确认的决策

需要确认普通全局来源的 revision 如何产生、空结果是否允许短 TTL、答案缓存是否允许跨用户、是否需要把 `cacheHit` 加入 HTTP 响应，以及持久化缓存是否有合规要求。在这些决策确认前，推荐只实现进程内 exact cache、single-flight 和内部日志，不实现语义缓存与磁盘缓存。
