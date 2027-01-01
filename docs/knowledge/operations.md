# 运行操作与故障排查

## 打开服务状态和设置

启动 `synaptex serve` 后访问 `http://127.0.0.1:4318/settings`。状态页显示健康状态、索引状态、工作区和日志，设置页管理回答模型、向量模型、检索策略、配置备份和项目 MCP。

## 数据目录和关键文件

服务数据目录解析顺序是 `SYNAPTEX_HOME`、Windows `%APPDATA%\Synaptex`、其他系统 `~/.synaptex`。包文件位于用户 npm 前缀，工作区文档仍保留在各自项目目录。

| 文件或目录 | 用途 |
| --- | --- |
| `config.json` | 模型、知识源和检索设置 |
| `index.db` | 全局索引、检索记录和反馈 |
| `workspace-config.json` | 工作区登记、来源映射和授权摘要 |
| `workspace-grants/` | 工作区外部来源授权 |
| `logs/` | 当前进程日志文件 |
| `dsh-profile/` | 由当前包生成的运行时 profile |
| `synaptex.lock` | 当前用户服务的进程锁和本机端口 |

运行时 profile、锁文件和日志由新进程重新生成。旧备份、发布缓存和服务账户密文不会作为新运行时输入。

## 检查服务是否健康

先执行 `synaptex autostart status`，再请求 `GET /health`。端口被占用时查看占用进程并修改 `config.json#server.port`，不要启动第二个服务进程共享同一数据目录。

## 查看日志和恢复配置

设置页的运行日志显示当前进程缓冲，重启后旧缓冲会清空。`config.json.bak-*` 只用于人工恢复，可能包含敏感连接信息。恢复前停止服务，复制业务配置后重新启动并检查 `/health`。

## LLM 密钥由服务安全保存并供 MCP 使用

在设置页提交 API Key 时，服务把密钥写入当前数据目录的 Windows DPAPI 文件 `secrets/llm.bin`，`config.json` 只保留 `apiKeyEnv` 兼容字段。HTTP 服务、CLI `answer` 和项目 MCP 都会从同一份 DPAPI 密钥在进程内准备 DSH，不需要用户手动导出环境变量；状态页显示 `keySource=dpapi` 才表示密钥已生效。

## 迁移后重新录入密钥

旧服务账户使用的 DPAPI 密文不能直接由当前用户 Node 进程解密。迁移只保留可校验的业务配置、索引和工作区登记，API Key 需要在设置页重新录入。

## OpenViking 记忆查询开关

设置页的兼容设置控制 DSH 插件查询行为。切换查询选项不会修改采集开关，恢复备份会替换整个配置文件，操作前先确认仍需保留的改动。

## 登录后自动启动

Windows 当前用户的自启动任务、状态查看和自定义前缀处理见[用户目录部署](deployment.md)。故障排查先访问 /health，再查看设置页运行日志。
