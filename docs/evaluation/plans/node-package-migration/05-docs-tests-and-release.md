# 05 文档、测试、打包和发布验收

## 任务目的

在实现、清理和迁移完成后，统一收口文档、测试、发布面和验收记录，确保仓库不再向读者展示旧 EXE 方案。

## 前置任务

完成 [04 卸载旧版、迁移业务数据和清理残留](04-data-migration-and-cleanup.md)。

## 文档处理

- 重写 `README.md` 的安装、启动、MCP、数据目录和升级说明。
- 重写 `docs/knowledge/architecture.md`、`operations.md`、`project-access.md`、`maintenance.md` 和 `reference.md`，删除系统服务、命名管道、EXE 更新和旧路径。
- 删除或重写 `docs/knowledge/windows-exe.md`、`node-runtime.md`，不得保留旧标题和旧安装路径。
- 更新 `docs/evaluation/README.md` 和 `docs/evaluation/verification/deployment-acceptance.md`，把 Windows EXE 验收替换成用户 npm 前缀安装验收。
- 更新 `CHANGELOG.md`，说明 Node 包迁移和旧部署链删除。
- 在任务总方案中记录实际完成的文件清理和未决事项。

## 测试和门禁

运行 `npm run build`、`npm test`、`node scripts/cli-probe.mjs --self-test`、`npm pack --dry-run`，并执行用户前缀安装、`synaptex serve`、`synaptex autostart enable`、`/health`、MCP stdio 和两个项目配置验证。临时文件只写入仓库 `.tmp`。

静态检查必须确认包内没有 EXE、C#、Windows 安装脚本、签名清单、`Program Files`、`ProgramData` 和旧服务命令引用。文档完成后运行 synaptex-docs 文档检查，并将已确认的稳定安装行为提炼到 `docs/knowledge/`。

## 完成条件

- 包面、构建、测试、CLI 探针和用户前缀安装全部通过。
- 文档只描述 Node 包和用户目录。
- MCP 配置示例只使用 `synaptex mcp`。
- 自启动只创建当前用户登录任务，不创建 Windows 系统服务。
- 旧 EXE 部署链的源文件、工作流、测试、文档和静态配置均已删除或重写。
- 该迁移计划完成后，删除已完成的 evaluation 计划，保留稳定结论和操作说明在 `docs/knowledge/`。
