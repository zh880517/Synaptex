# Windows x64 独立服务版构建与升级

## 构建单文件

在 Windows x64 上使用 PowerShell 7、项目支持的 Node 和 npm、.NET Framework 4.8 的 C# 编译器。先在仓库根目录安装开发依赖。为 CodeGraph 准备名为 `codegraph` 的完整包目录，内含 `npm-shim.js` 和 `node_modules/@colbymchenry/codegraph-win32-x64`。使用固定版本并核对依赖来源。构建会把本机用于编译的 Node 运行时打入包，发布时一并核对许可证和第三方声明。

```powershell
pwsh -NoProfile -File scripts/windows/build.ps1 -CodeGraph <codegraph包目录> -LocalTest
```

双击 `.tmp/windows/Synaptex-Setup.exe` 安装。首次安装需要管理员权限，会注册系统服务、创建私有数据目录和卸载入口。`-LocalTest` 生成一次性 RSA 密钥，安装包内只含公钥，不连接更新源，也不具备正式 Windows 发布者签名。正式发布后安装一次正式包才能切换到长期公钥。

默认在独立目录用锁文件安装生产依赖。可用 `-Dependencies` 指定已有生产安装根目录（含 `node_modules`），不应指向存放用户数据的目录。仅业务代码或网页变化时可用 `-ReuseRuntime` 复用已核对的本地运行时压缩包。依赖、Node 或 CodeGraph 变化时重新构建运行时。

## 发布稳定版和预览版

`.github/workflows/windows-release.yml` 由版本标签触发。为 GitHub 环境 `windows-release` 设置发布审批和以下机密，并限制可发布的标签来源。请在受保护环境中管理密钥，勿将私钥提交到仓库或放入安装包。

| 环境机密 | 用途 |
| --- | --- |
| `SYNAPTEX_SIGNING_KEY` | 长期 RSA 私钥，PEM 格式，至少 3072 位，公钥指数 65537。对清单原始字节做 RSA-SHA256 签名 |
| `WINDOWS_SIGNING_PFX_BASE64` | Windows 代码签名证书及私钥的 PFX，使用 Base64 编码 |
| `WINDOWS_SIGNING_PASSWORD` | PFX 密码 |

例如 `v1.2.3` 对应稳定版，`v1.2.4-beta.1` 对应预览版。工作流先跑门禁，再构建和签名，检查 Windows 发布者签名、首次安装与卸载。所有资产上传到草稿后才公开。标签版本写入签名清单，不修改源码中的包版本。发布序号默认使用构建时的 Unix 秒数，同一发布源中必须单调递增。

默认源通过 GitHub Releases API 查看最近 30 条发布，选择匹配通道的最新含清单版本。内网部署可在构建时用 `-Feed` 指定 HTTPS 根地址，在其 `stable/` 和 `preview/` 下分别提供 `manifest.json`、`manifest.sig`、`runtime.zip`、`app.zip`、`host.exe`。先上传组件再切换清单。服务账户需要匿名读取权限。仅本机验收允许使用回环 HTTP 测试源。

## 在线切换与恢复

服务在 `%ProgramData%\Synaptex\releases` 中保存按摘要命名的组件、签名清单、偏好和当前版本指针。应用包包含编译代码、Web、配置模板和声明文件。运行时包包含 Node、依赖和 CodeGraph。`host.exe` 是独立更新进程。固定的 `Synaptex.exe` 负责 Windows 服务、命名管道、信任根和启动监督，更新这层或换公钥需完整安装包。

控制台使用 `GET /api/updates` 和受控制台写入保护的 `POST /api/updates`，支持 `settings`、`check`、`download`、`install`、`rollback`。下载后检查大小和摘要，切换前宿主和独立更新进程再校验签名与组件。宿主等候后台就绪并核实进程锁及 `/health`，通过后才原子替换版本指针。失败时恢复旧后台。版本历史只列出最近两项，内置基线和内容寻址的磁盘缓存另行保留。回退后最高序号不降低。

## 隔离的在线更新验收

仅在专用测试安装上使用 `tests/windows-update-live.mjs`。先用同一临时 `SYNAPTEX_SIGNING_KEY`、`-Sequence 1 -Feed http://127.0.0.1:19372` 构建安装，保留默认自动检查设置。随即在仓库根运行测试，测试会启动短时回环源并实际切换签名版、回退和故障版，检查同一 MCP 连接仍能列出工具。结束后重新安装本机测试版或正式版，勿将测试源用于日常更新。

## 验证安装结果

安装后读取 `GET /api/updates`。正式包应同时返回 `enabled: true` 和 `configured: true`。本机测试包的 `configured` 为 `false`。这时即使 `preferences.check` 为真，也不会启动定时检查。若 `enabled` 为 `false`，先确认访问的是独立版服务端口。

安装和回退请求返回的 `waiting: true` 只说明已经排队。待后台重新可用后再次读取 `version`、`sequence` 和 `result`。成功更新为 `updated`，主动回退为 `rolled-back`，故障恢复为 `recovered`。排障时一并查看服务数据目录的 `service.log`。完整安装包更换基线会重置历史列表。

## 更新现有 Windows 服务

已使用 `Synaptex.exe` 的系统服务可直接运行新安装包。旧宿主 `SynaptexService.exe` 需先通过下方脚本迁移。脚本只适用于安装在 Program Files 的既有 Synaptex 系统服务，要求使用 `NT SERVICE\Synaptex` 账户和受保护的 ProgramData 数据目录。当前用户托盘部署仍走原部署脚本。在管理员 PowerShell 7 中使用核对过的发布文件和对应的 SHA-256。Windows 发布者签名会改变安装包的文件哈希，验证时以签名完成后的文件为准。升级原位替换，不创建安装备份，失败不会自动恢复旧文件。

```powershell
pwsh -NoProfile -File scripts/windows/upgrade.ps1 -Exe <EXE绝对路径> -Sha256 <构建输出的哈希>
```

升级保留服务身份、启动类型、密钥、项目登记和索引。升级原位替换，不创建旧安装或失败现场备份；服务启动或本机健康检查失败只报告错误，不自动恢复旧文件。首次启动将 Node、CodeGraph、依赖与应用资源分别按内容摘要解包到服务数据目录下的 bin，完整写入后标记可用。切换前请预留磁盘空间。

## 验证命名管道接入

原 Node 代理或 HTTP 项目配置需通过控制台迁移后重启客户端。服务端拒绝 HTTP MCP，网页和管理 API 继续使用本机 HTTP。服务宿主通过私有标准流将独立连接转交给同一后台，客户端用命名管道连接并核对服务进程 ID。工作目录决定初始项目，后续请求复核登记和服务快照。

从已登记的本仓库执行 `node tests/windows-installed.mjs`，验证默认端口的旧 HTTP 地址已停用、根目录和子目录可以并发连接、跨项目查询被拒绝。测试程序需要 Node，启动的 MCP 客户端只使用 EXE。真实回答还需另行配置模型与工作区文档。


## 托盘模式与系统服务

Synaptex.exe tray 是用户会话入口。它启动时只检查并连接 Synaptex Windows 服务，使用系统托盘图标打开 http://127.0.0.1:4318/settings 或退出托盘。安装器在当前用户 Startup 文件夹创建 Synaptex.lnk，卸载时验证目标和参数后删除。服务仍由系统自动启动，MCP 客户端继续使用 Synaptex.exe mcp。
