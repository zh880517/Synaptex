# 项目接入与 MCP 配置

## 一键生成项目配置

启动用户 Node 服务后打开 `/settings`，在工作区概览登记项目并执行 MCP 接入。接入只修改当前项目目录的配置文件，保留其他 MCP 服务和原有格式。

JSON 配置的最小形状如下。

```json
{
  "mcpServers": {
    "synaptex": {
      "command": "synaptex",
      "args": ["mcp"]
    }
  }
}
```

Codex TOML 使用以下形状。

```toml
[mcp_servers.synaptex]
command = "synaptex"
args = ["mcp"]
```

配置不包含 Node 绝对路径、包内脚本路径、URL、`cwd` 或旧服务字段。客户端从项目根目录或子目录启动，命令按当前目录绑定已登记工作区。

## 工作区绑定规则

`workspace-config.json` 保存工作区 ID、根路径、来源映射和授权摘要。MCP 启动后选择启动目录下最近的登记项目，调用期间固定项目 ID 和路径。项目移出登记、路径改变或授权失效时，请从项目目录重新启动客户端。

工作区配置完整时，检索只使用该工作区来源。没有独立配置时只使用与项目根目录完全匹配的映射，不继承父目录或附加全局来源。

## 检查接入状态

在项目目录执行 MCP 客户端的配置检查，或在服务台的 MCP 接入面板查看状态。正常状态应显示命令 `synaptex`、参数 `mcp` 和已绑定工作区。配置重复键、禁用条目或自定义字段冲突时，先手动修复再重新接入。

Windows 旧版 `Synaptex.exe mcp` 条目会被服务台标记为「旧版 EXE」，检测阶段不会改写文件。点击「切换到 stdio」后才会将该条目安全迁移到当前的 `synaptex mcp` 命令。其他启动命令、地址、工作目录或禁用状态不匹配的同名条目仍需手动核对。

## MCP 工具契约

`synaptex_answer` 接受 `query`、可选 `topK` 和 `source`。同一根目录的 `workspace` 字段仅用于兼容旧请求，其他路径会被拒绝。`synaptex_project_configure` 可读取或变更当前工作区 `.synaptex/config.json`，写入操作需要先计划再确认。

MCP 服务通过 stdio 运行，服务数据和工作区登记都来自当前用户目录。HTTP 管理接口仍只监听本机回环地址，两个入口共享检索、授权和错误边界。
