# 评测任务与验收

用户和 Agent 需要依赖的已确认行为、产品功能、系统架构和代码架构统一放在 [`docs/knowledge/`](../knowledge/)。本目录只保留尚未完成、待处理或仍需重新验收的工程事项，不参与工作区知识库索引。

## 目录怎么分

| 位置 | 内容 | 处理方式 |
| --- | --- | --- |
| `plans/` | 未排期方向和仍在推进的任务 | 完成后删除对应计划，未决事项归入 `backlog.md` |
| `verification/` | 当前仍需执行或持续跟踪的验收、评测和复测 | 完成后提炼稳定结论到 `docs/knowledge/`，原始记录移到仓库根目录 `archive/verification/` |

## 当前计划

- [待评估事项](plans/backlog.md)
- [外部知识源接入与正式切换](plans/workspace-sources.md)

## 当前验收与评测

[验证目录索引](verification/README.md)只列仍需执行、重跑或持续跟踪的项目。

## 已确认知识资料

- [运行架构](../knowledge/architecture.md) · [配置和 HTTP 接口](../knowledge/reference.md)
- [Windows 独立 EXE 构建、服务升级与命名管道验证](../knowledge/windows-exe.md)
- [构建、回归和回滚](../knowledge/maintenance.md) · [测试与探针安全](../knowledge/testing-safety.md)

## 历史记录

已完成的原始验收和实验报告放在[仓库历史归档](../../archive/verification/README.md)，不进入知识库，也不代表当前版本状态。

## 文档维护

稳定的当前结论写入 [`docs/knowledge/`](../knowledge/)。未完成事项留在本目录，完成验收后先更新稳定知识，再移出原始历史记录。[工作区配置](../../.synaptex/config.json)只收录知识目录并排除本目录。
