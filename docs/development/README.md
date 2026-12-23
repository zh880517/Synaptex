# 开发和维护

用户操作见[项目首页](../../README.md#文档导航)。这里保留现行约束、待决事项和可以复测的依据。已交付的计划和过程记录可在 Git 历史中查阅。

## 工程参考

- [运行架构](architecture.md) · [配置和 HTTP 接口](reference.md)
- [Windows 独立 EXE 构建、服务升级与命名管道验证](windows-exe.md)
- [构建、回归和回滚](maintenance.md) · [测试与探针安全](testing-safety.md)
- [待评估事项](plans/backlog.md)

## 验证依据

- [部署验证](verification/deployment-acceptance.md) · [桌面与集成风险清单](verification/m2-phase1-acceptance.md) · [控制台手工检查](verification/m2-phase2-acceptance.md)
- [内嵌检索选型](verification/embedded-retrieval.md) · [远端召回实验](verification/retrieval-experiments.md) · [问答质量](verification/quality-evaluation.md) · [文档检索回归](verification/workspace-doc-quality.md)

## 文档维护

用 [synaptex-docs](../../.agents/skills/synaptex-docs/SKILL.md) 把当前行为写进 `docs/knowledge/`。任务完成后清掉对应计划，保留仍适用的约束、风险和复测方法。[工作区配置](../../.synaptex/config.json)排除整个开发目录。
