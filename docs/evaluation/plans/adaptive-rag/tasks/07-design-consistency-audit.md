# T07 设计一致性审查与遗漏清单

## 目标

本任务用于在开始编码前核对总方案、缓存设计和执行任务是否使用同一组技术约束。它不是新的运行期功能，只有在 T00 至 T06 的范围、依赖和验收互相一致后才能关闭。

## 修改文件

只更新任务文档、依赖图和审查记录，不修改源码、配置或数据库。

## 测试要求

逐项核对设计要求覆盖表，检查每个实现约束是否有对应任务、文件和测试。运行 Markdown 标题、链接和换行检查，并对新增任务重新执行本审查。

## 验收条件

设计要求没有未分配的实现责任，任务之间没有循环依赖，新增公开协议或缓存层都能追溯到总设计。

## 回滚方式

审查结论错误时只回滚文档修改，并在开始下一个编码任务前重新审查，不通过审查不得启用缓存。

## 设计要求与任务覆盖

| 设计要求 | 覆盖任务 | 回归证据 | 审查结论 |
| --- | --- | --- | --- |
| 只做进程内 exact cache | T00、T02、T06 | `request-cache.test.ts`、`gateway-cache.test.ts`、`answer-cache.test.ts` | 已覆盖，未引入数据库或磁盘持久化 |
| ToolState 键包含 topK | T01 | `tool-state.test.ts`、`deep-governance.test.ts` | 已覆盖，保留单请求生命周期 |
| partial、error、degraded、空结果不写检索缓存 | T01、T03 | `deep-governance.test.ts`、`gateway-cache.test.ts` | 已覆盖，ToolState 和 Gateway 分别测试 |
| Gateway 缓存位于联邦 wrapper 之前 | T03 | `gateway-cache.test.ts` | 已覆盖，toolRefs 和 federation 投影不进入裸缓存 |
| SearchContext 全字段参与键 | T00、T03、T04 | `cache-key.test.ts`、`gateway-cache.test.ts`、`answer-cache.test.ts` | 已覆盖，包含 project、scopes、workspaceScope、federation、workspaceSeeds |
| response 不泄漏 queryId 或可变数组 | T03、T05 | `gateway-cache.test.ts`、`cache-hot-apply.test.ts` | 已覆盖，内部副本和 HTTP 回归均通过 |
| 答案必须经过 citation 校验 | T04 | `answer-cache.test.ts`、`cache-hot-apply.test.ts` | 已覆盖，section hash 变化、section 删除和 reader 异常都视为 stale |
| 普通来源没有 revision 时保持安全 | T00、T03、T04 | `gateway-cache.test.ts`、`answer-cache.test.ts` | 已覆盖，检索使用短 TTL，答案要求 section evidence |
| single-flight 失败后可重试 | T02、T03、T04 | `request-cache.test.ts`、`gateway-cache.test.ts`、`answer-cache.test.ts` | 已覆盖，leader 失败后 promise 登记被清理 |
| 热应用和 revision abort 隔离缓存 | T03、T05、T06 | `gateway-cache.test.ts`、`cache-hot-apply.test.ts` | 已覆盖，revision abort 清理缓存，新 AnswerService 实例不读取旧缓存 |
| 不改变公开协议和反馈 queryId | T00、T05 | `gateway-cache.test.ts`、`cache-hot-apply.test.ts`、`http-index.test.ts` | 已覆盖，答案 queryId 仍留给后续反馈事件任务 |
| 临时目录和只读审查规程 | T01、T02、T03、T06 | 定向测试、完整测试和 CLI probe self-test | 已覆盖，缓存测试使用内存替身，探针路径守卫通过 |

## 当前已补齐的技术细节

`AbortSignal` 不进入 JSON 缓存键，而作为实例级失效信号。source 配置和运行期实例绑定，避免为不存在的 source snapshot API 编造新协议。答案缓存所需的 model id、提示词版本和 cache version 由装配层显式传入，section evidence 使用 `sha256(section.text)` 复核。

联邦检索、工作区会话缓存、`/api/answer` 的 interaction id、settings 页面开关、语义相似度和持久化缓存都被明确留在后续任务。当前任务文档没有把这些功能作为缓存实现的隐式前置条件。

## T06 已确认的决策

第一阶段的 Gateway 和 AnswerService 缓存默认关闭。只有内部装配选项显式传入缓存对象时才创建缓存实例，`AnswerCachePolicy` 仍要求调用方显式放行。内部缺省容量为 64 项、TTL 为 30 秒，无 `documentRevision` 的检索缓存再限制为 5 秒。所有数值均可由内部选项覆盖，不形成公开配置契约。

T06 定向矩阵共 61 个用例并全部通过。完整测试、构建和 CLI probe self-test 也通过。没有线上 shadow 指标和失败样例归档，因此保留关闭状态，暂不进入默认开启阶段。

## 仍未覆盖的风险

远端 OpenViking 内容如果没有可验证 section 或 generation，答案缓存不能安全启用。当前 `SearchResponse` 还没有统一的 cache metadata，T05 只能写内部日志，后续反馈事件任务需要另建 interaction id 和事件 schema。语义近似查询的误命中率也不能由 exact cache 的测试推断。

当前还没有生产流量的命中率、p50/p95、内存或质量对照数据。定向测试中的重复请求夹具只说明单个重复对可以减少一次下游调用，不能替代线上评测。

## 关闭条件

T00 至 T06 的任务文档与实现、测试结果逐项对齐，所有“已覆盖”项都有对应测试或代码检查，本次审查完成。默认开关保持关闭不违反设计，因为开启条件还需要线上 shadow 指标和失败样例归档。任何新增公开配置、HTTP 字段、数据库表或联邦缓存行为都必须先更新本审查文档和依赖图，不能在子任务中临时扩展。
