# HTTP 与 MCP 接口

## 健康、检索和回答接口

`GET /health`、`GET /api/config` 和 `GET /api/index/status` 返回健康、非敏感配置和索引状态。`POST /api/search` 接受 `{query, topK?, project?, scopes?, federation?}`，返回 section 指针和 `queryId`。`POST /api/answer` 接受 `{query, topK?, mode?, project?, scopes?}`，返回关键点和 citations。

## 章节、反馈和统计接口

`GET /api/section?uri=&heading=&sectionId=` 展开搜索结果中的章节，歧义返回 409，失效指针返回 404，未建库返回 503。`POST /api/feedback` 记录使用的结果，`GET /api/stats?since=` 返回检索量、延迟分位数、降级计数和反馈计数，空库和无索引都返回稳定零值。

## 设置和工作区接口

`GET/HEAD /api/settings/export?what=config` 导出脱敏配置，`GET/HEAD /api/settings/backups` 列出备份，`GET/HEAD /api/settings/backups/download?name=` 下载已校验的单个备份。`GET/HEAD /api/settings/workspaces` 读取工作区映射，`PUT` 以 `{workspaces, expectedDigest}` 保存并使用摘要乐观锁，冲突返回 409。

## 工作区文档和项目接口

`POST /api/workspace-docs/search` 只检索指定工作区，`POST /api/workspace-docs/preview` 返回相对路径和渲染节点。`GET/HEAD /api/projects` 列出登记项目，`POST /api/projects/folders` 浏览本机目录但不保存配置，`POST /api/projects/{add,rename,remove,status,graph,folder,sync,connect}` 执行项目管理操作并要求控制台写请求头。

## MCP 工具和权限边界

项目 stdio MCP 使用 `synaptex mcp`，提供 `synaptex_answer` 和 `synaptex_project_configure`。全局或回退 MCP 只提供 `synaptex_answer`，答案与 citations 不接入联邦，项目配置工具只能操作当前绑定工作区并要求先计划再确认。

## 请求校验和日志

`project` 必须是非空字符串，`scopes` 只能是 `project`、`global` 的去重子集，空数组或非法值返回 400。服务默认只监听 `127.0.0.1` 且无鉴权，搜索和回答成功请求各写一条脱敏的 stderr 结构化日志，查询文本截断到 120 字符。
