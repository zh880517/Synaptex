# 缓存与重复请求合并执行任务

本目录把[缓存与重复请求合并设计](../01-cache-and-request-dedup.md)拆成按依赖执行的任务。每个任务都必须先完成文档中的技术冻结，再修改指定文件和测试，避免把语义缓存、反馈事件或联邦结果提前混入。

## 执行顺序

```text
T00 契约和键冻结
  ├─ T01 修正 ToolState 单请求缓存 ─┐
  └─ T02 通用内存缓存与 single-flight ─┴─ T03 Gateway 检索缓存接线
                                      ↓
                             T04 AnswerService 答案缓存接线
                                      ↓
                         T05 热应用、日志和传输安全
                                      ↓
                          T06 回归、灰度和默认开关
                                      ↓
                         T07 设计一致性审查
```

| 任务 | 文档 | 前置依赖 | 结果 |
| --- | --- | --- | --- |
| T00 | [缓存契约和缓存键冻结](00-cache-contract-and-key.md) | 无 | 锁定范围、键、失效和返回值边界 |
| T01 | [修正 ToolState 单请求缓存](01-fix-tool-state-cache.md) | T00 | 修复 `topK` 键和缓存资格 |
| T02 | [通用内存缓存与 single-flight](02-request-cache-primitive.md) | T00 | 提供纯内存缓存原语 |
| T03 | [Gateway 检索缓存接线](03-gateway-retrieval-cache.md) | T01、T02 | 复用健康检索结果并合并并发请求 |
| T04 | [AnswerService 答案缓存接线](04-answer-service-cache.md) | T02、T03 | 复用已校验答案并合并完整回答 |
| T05 | [热应用、日志和传输安全](05-hot-apply-observability-and-transport.md) | T03、T04 | 保证实例隔离、可观测和协议安全 |
| T06 | [回归、灰度和默认开关](06-regression-rollout-and-defaults.md) | T01 至 T05 | 完成门禁、灰度和默认启用决策 |
| T07 | [设计一致性审查与遗漏清单](07-design-consistency-audit.md) | T00 至 T06 | 关闭遗漏和跑偏风险 |

## 开发前审查

T07 是编码前和每个阶段收尾时的复核任务。图中的 T07 表示全部任务完成后的最终关卡，同一份审查也必须在 T00 开始前和每个阶段收尾时重复执行。发现新增字段、缓存层、公开配置或联邦行为时，先更新 [设计一致性审查](07-design-consistency-audit.md) 和受影响任务，再开始修改。

## 已冻结的范围

第一阶段只实现进程内 exact cache 和 single-flight。缓存对象不写入 `IndexStore`，不跨服务进程共享，不跨用户持久化，不做语义相似匹配，不改变 `/api/search`、`/api/answer`、MCP 和 CLI 的公开响应协议。

缓存放在裸 `Gateway` 和普通 `AnswerService` 的共同运行期实例中。HTTP 层的联邦 wrapper 继续负责 `toolRefs` 和 `federation` 状态，联邦结果不写入裸 Gateway 缓存。工作区 `WorkspaceAnswerCache` 保留现有 `AbortSignal`、证据复核和会话隔离规则，不在本任务中重构。

## 每个任务的完成定义

任务必须有实现范围、明确的文件清单、针对性测试、验收结果和回滚方式。改动代码后运行 `npm run build` 和相关测试，临时文件只能使用仓库 `.tmp/` 规则，禁止提交 `dist/` 产物、版本号或未经授权的外部消息。

任务失败时回到当前无缓存路径。任何缓存命中都不能改变 `degraded`、`partial`、`abstain`、citation 校验、来源隔离和工具预算语义。
