# 服务配置与接口索引

## 配置和知识源说明

常用配置默认值、Markdown 知识源、多知识库和记忆工具联邦见[配置与知识源](configuration.md)。示例只列稳定契约，字段变化以 `src/config.ts` 的校验为准。

## HTTP 和 MCP 接口说明

HTTP endpoint、设置接口、工作区接口和请求约束见[HTTP 与 MCP 接口](http-api.md)。接口文档按读者任务拆节，便于在不加载完整实现的情况下检索。

## 兼容入口

默认 stdio MCP 命令为 `synaptex mcp`，根据启动目录绑定项目。全局 MCP 仅提供 `synaptex_answer`，项目绑定 MCP 还提供 `synaptex_project_configure`，后者只能读取或按计划修改当前工作区配置。
