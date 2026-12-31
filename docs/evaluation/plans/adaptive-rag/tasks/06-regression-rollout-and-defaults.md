# T06 回归、灰度和默认开关

## 目标

在所有缓存任务完成后统一验证质量、成本、并发、权限和回滚，最后决定默认开关和默认容量。没有通过本任务，缓存只能在测试或 shadow 模式使用。

## 修改文件

- 新增或更新 `tests/cache-key.test.ts`
- 新增或更新 `tests/request-cache.test.ts`
- 新增或更新 `tests/deep-governance.test.ts`
- 新增或更新 `tests/gateway-cache.test.ts`
- 新增或更新 `tests/answer-cache.test.ts`
- 必要时更新 `tests/http-index.test.ts`、`tests/server-close-apply.test.ts`
- 若决定加入用户配置，再更新 `src/types.ts`、`src/config.ts`、`src/settings/llm.ts`、`src/server/routes-settings.ts` 和对应配置测试

## 测试要求

完整测试矩阵必须覆盖键隔离、ToolState、原语、Gateway、AnswerService、热应用、HTTP transport 和失败回退。测试运行顺序如下。

## 测试顺序

先运行缓存纯单测，再运行 `deep-governance`、Gateway source scope、answer、HTTP index 和 server close/热应用相关测试。随后运行 `npm run build`，最后运行 `npm test`。所有测试必须使用仓库已有的内存替身或 `tests/helpers/tmp.ts`，不得写入系统临时目录、用户目录或仓库外路径。

## 质量和成本门禁

至少记录当前策略和缓存策略的命中率、LLM 调用下降比例、工具调用下降比例、p50/p95、内存占用、degraded、partial、citation 支持和无答案误答。并发合并的收益必须和单请求质量分别统计，不能用平均延迟掩盖错误命中。

缓存不能导致来源隔离失败、错误 queryId、过期 citation、答案数组共享或异常请求永久挂起。leader 失败后必须能重试，缓存组件故障必须回退到当前无缓存路径。

## 灰度顺序

先使用 feature flag 关闭缓存运行完整回归，再启用 retrieval cache，确认 source 请求下降且结果逐字一致。之后再启用 answer cache，确认 LLM 和 verifier 调用下降且 citation evidence 不变，最后才允许默认开启。

第一阶段不增加 settings 页面字段。默认开关和 TTL/LRU 只能通过内部装配选项控制，除非产品明确批准公开配置契约。若后续需要用户配置，必须单独评估配置迁移、设置界面、导入导出和旧版本兼容。

## 验收条件

所有针对性测试、`npm run build` 和 `npm test` 通过。shadow 或 canary 期间没有出现跨 project/scopes/source 命中、错误引用、degraded 语义变化、预算突破或热应用泄漏。默认开关只有在报告和失败样例归档后才能改变。

## 回滚方式

优先关闭 retrieval 或 answer cache 的独立开关，保留日志和测试。若缓存原语存在不可恢复故障，整体关闭缓存后服务应继续使用当前 Gateway、AnswerService 和 WorkspaceAnswerCache 路径。

## 完成后的文档动作

把稳定的缓存行为和用户可见配置提炼到 `docs/knowledge/`。未通过的实验和当前指标留在 `docs/evaluation/verification/`，任务文档完成后从计划目录删除或只保留未决事项。

## T06 关闭记录

2026-12-31 完成第一阶段回归门禁。新增的回归断言覆盖 Gateway 默认关闭、AnswerService 默认关闭和新 AnswerService 实例隔离。缓存仍只能通过 `GatewayOptions.retrievalCache` 或 `AnswerServiceOptions.answerCache` 等内部装配选项显式启用，未增加 settings 字段或公开响应字段。

门禁结果如下。

| 检查 | 结果 |
| --- | --- |
| 缓存定向矩阵 | 61 passed，包含键、ToolState、原语、Gateway、AnswerService、热应用、HTTP transport 和 server close |
| `npm run build` | 通过 |
| `npm test` | 通过，1727 tests，1726 passed，1 skipped，0 failed |
| `node scripts/cli-probe.mjs --self-test` | 通过，路径守卫未创建或删除文件 |
| 默认缓存开关 | Gateway 和 AnswerService 均保持关闭 |
| 显式缓存容量 | 内部默认最多 64 项，TTL 30 秒。无 `documentRevision` 的检索缓存最多 5 秒。仅作为内部装配缺省值，不是产品配置契约 |

重复请求夹具中，retrieval cache 和 answer cache 都把两次相同请求合并为一次下游调用，单次夹具的调用下降比例为 50%。AnswerService 命中前后都完成 citation evidence 校验，degraded、partial、error、abstain 和空结果没有写入完成缓存。生产流量命中率、LLM 与工具调用下降比例、p50/p95、内存占用和误命中率尚无 shadow 数据，因此不把夹具比例当作线上指标，也不据此开启默认缓存。

默认保持关闭的理由是当前没有统一的远端 source revision，也没有完成真实流量 shadow 或失败样例归档。显式开关仍可用于测试和受控 canary，缓存异常时回退到原 Gateway、AnswerService 和 WorkspaceAnswerCache 路径。后续若要默认开启，必须先补齐 source revision、citation evidence 覆盖、线上质量指标和回滚报告。
