# T04 AnswerService 答案缓存接线

## 目标

在普通 `AnswerService.answer` 边界复用已完成 citation 校验的答案，并合并完全相同的完整回答请求。该任务不修改 `answerWorkspace`，不缓存指代追问和不完整答案。

## 修改文件

- `src/answer/service.ts`
- `src/service/assemble.ts`，仅用于传入答案缓存选项、model id 和 `answerCacheVersion`
- `src/cache/version.ts`，如果 T00 尚未创建则补充固定版本
- `tests/answer-cache.test.ts`
- 如需纯证据 hash 函数，新增 `src/answer/answer-evidence.ts` 与对应单测

## 查询前的命中顺序

入口先规范化 topK、mode 和 context，构造答案键并查询答案缓存。只有缓存条目存在、当前 reader 可用且所有保存的 citation 仍定位到同一 section 并通过 evidence hash 校验时才返回，校验失败立即删除条目并进入原有 Gateway.search 流程。

没有 `gateway.sectionsFor(context)`、没有可验证 citation、来源只返回不可展开 snippet 或答案依赖工作区会话时直接 bypass。远端来源没有 section evidence 时不启用答案缓存，即使检索缓存仍可以工作。section evidence 使用 `sha256(section.text)`，并把 citation 字符串和 hash 一起保存。实时性、权限敏感和其它需要绕过缓存的判断由注入的 `AnswerCachePolicy` 提供，缓存组件不自行猜测问题意图。没有 policy 或 policy 返回 bypass 时直接走原路径。

## 写入资格

答案只有在 `degraded` 为 false、没有 partial、error 或 abstain、至少有一个答案点、所有 citation 存在并完成当前 citation check 后才可写入。抽取式降级答案、citation 被过滤为空的答案、部分 source 结果和实时或权限敏感问题不写入。

缓存项保存答案 digest、citation 列表、每个 citation 的 section hash、请求模式和策略版本。命中后用当前 query、当前 latency 和独立的 answer/result 数组构造返回值，不把上一请求的 query 或 transport 字段带出。section hash 变化、citation 缺失或 reader 抛错都视为 stale 并删除条目。

## single-flight 范围

答案 single-flight 的键必须包含 query、实际 topK、完整 SearchContext、请求 mode、`useDsh`、model id、prompt version、citation 配置和 answer cache version。相同键只允许一个请求执行 Gateway、fast、deep 和 verifier，waiter 取得独立结果副本。`AnswerServiceOptions` 需要显式接收 model id、answer cache version 和 policy，不能从 `AnswerResult` 反推这些字段。

leader 失败、降级或被判定为不可缓存时，waiter 可以共享这次结果，但不得写入完成缓存。promise 清理失败不能阻塞下一次请求，不能复用 `trackInFlight` 代替专用 single-flight map。

## 与现有回答路径的关系

answerability、fast/deep/auto、citation check、extractive fallback 和 `waitIdle` 的现有顺序保持不变。答案缓存只能包住完整的 `run` 结果，不能绕过 answerability，也不能把缓存命中标记成新的 fast 或 deep 生成。

`WorkspaceAnswerService` 已有按 workspace、conversation、CodeGraph availability 和 revision 的独立缓存，本任务不把普通答案缓存接到该分支，也不删除其 evidence 复核。

## 测试要求

覆盖命中时 fast、deep 和 verifier 均不调用，citation section 内容改变后 miss，citation 被删除后 miss，reader 抛错后 miss，answerability abstain 和 degraded 不写入，partial 和 error 不写入，policy bypass 和 followup bypass，以及相同键并发只执行一次完整回答。

测试还要验证不同 mode、topK、context、model、prompt、citation 配置不会互相命中，命中结果不会共享 points、citations 或 results 数组引用。测试替身必须显式统计调用次数。

## 验收条件

答案缓存命中时 LLM 和 verifier 调用次数为零，检索缓存未命中时仍只执行一次 Gateway。section 证据变化、服务实例替换、配置版本变化和缓存关闭都会回到当前完整回答路径，现有答案质量和降级语义不变。

## 回滚方式

关闭 AnswerService 的答案缓存选项即可保留 Gateway 检索缓存。移除答案缓存入口不能修改 answerability、citation 或 DSH 实现。
