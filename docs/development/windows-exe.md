# Windows x64 独立服务版构建与升级

## 构建单文件

在 Windows x64 上使用 PowerShell 7、项目支持的 Node 和 npm、系统 tar.exe 和 .NET Framework 4.8 的 C# 编译器。为 CodeGraph 准备名为 `codegraph` 的完整包目录，内含 `npm-shim.js` 和 `node_modules/@colbymchenry/codegraph-win32-x64`。使用固定版本并核对依赖来源。构建会把本机用于编译的 Node 运行时打入包，发布时一并核对许可证和第三方声明。

```powershell
pwsh -NoProfile -File scripts/windows/build.ps1 -CodeGraph <codegraph包目录>
```

产物为 `.tmp/windows/Synaptex.exe`。默认在独立目录用锁文件安装生产依赖。可用 `-Dependencies` 指定已有生产安装根目录（含 `node_modules`），不应指向存放用户数据的目录。仅业务代码或网页变化时可用 `-ReuseRuntime` 复用已核对的本地运行时压缩包。依赖、Node 或 CodeGraph 变化时重新构建运行时。

## 更新现有 Windows 服务

此脚本只适用于安装在 Program Files 的既有 Synaptex 系统服务，要求使用 `NT SERVICE\Synaptex` 账户和受保护的 ProgramData 数据目录。当前用户托盘部署仍走原部署脚本。在管理员 PowerShell 7 中使用核对过的发布文件和构建输出的 SHA-256。

```powershell
pwsh -NoProfile -File scripts/windows/upgrade.ps1 -Exe <EXE绝对路径> -Sha256 <构建输出的哈希>
```

升级保留服务身份、启动类型、密钥、项目登记和索引。旧安装目录改名为旁边的时间戳备份，服务启动或本机健康检查失败会尝试恢复。首次启动将 Node、CodeGraph、依赖与应用资源分别按内容摘要解包到服务数据目录下的 `bin`，完整写入后标记可用。升级不会清除旧版运行文件。切换前预留磁盘空间，并单独备份业务数据。

## 验证命名管道接入

原 Node 代理或 HTTP 项目配置需通过控制台迁移后重启客户端。服务端拒绝 HTTP MCP，网页和管理 API 继续使用本机 HTTP。服务宿主通过私有标准流将独立连接转交给同一后台，客户端用命名管道连接并核对服务进程 ID。工作目录决定初始项目，后续请求复核登记和服务快照。

从已登记的本仓库执行 `node tests/windows-installed.mjs`，验证默认端口的旧 HTTP 地址已停用、根目录和子目录可以并发连接、跨项目查询被拒绝。测试程序需要 Node，启动的 MCP 客户端只使用 EXE。真实回答还需另行配置模型与工作区文档。
