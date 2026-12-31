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
