# Synaptex 托盘宿主（Windows）

M2 T8 交付的**用户入口**：一个常驻托盘图标，启动/守护本机的 Synaptex 服务进程，并提供打开管理页/会话页、复制地址、重启、退出的入口。

> 状态（2026-12-21，0.2.0）：`tray-host/` **已随 npm 发布包交付**（覆盖 T9 时的 R-61 旧决定），由 `deploy/install.ps1` 从包内安装并创建快捷方式；本目录仍可从源码仓库直接双击启动。安装/更新/卸载见 [deploy/README.md](../deploy/README.md)。

## 前置条件

* Windows 10/11（仅 Windows；依赖 WinForms `NotifyIcon` 与 `Global\` 命名 Mutex）。
* Node 26.x 或 24.x（至少 24.9.0）在 `PATH` 中（或装在 `%ProgramFiles%\nodejs\node.exe`）。
* **用发布包安装（推荐）**：执行 `deploy\install.ps1 -Package <tgz>`；安装器会把包内 `node_modules\@synaptex\cli\tray-host\synaptex-tray.vbs` 配成开始菜单快捷方式（可选桌面/自启），不需要手工构建。
* **直接从源码仓库启动**：仓库已完成依赖安装与构建：

```powershell
npm ci
npm run build      # 必须存在 dist/src/server/main.js
```

* 首次使用前建议在管理页保存一次 LLM/OpenViking 配置（`http://127.0.0.1:4318/settings`）。

## 启动

**双击** `tray-host\synaptex-tray.vbs`（无控制台窗口）。

每次启动子进程前重新读取地址与端口，使用带引号的绝对服务入口。就绪探测固定访问 `/health`，要求 200、`status=ok`、项目、知识库 URI 和服务时间。普通网页和重定向不会触发接管。

启动链：`wscript.exe synaptex-tray.vbs` → `powershell.exe -File tray-host\synaptex-tray.ps1`（隐藏窗口）→ 单实例锁 → **先显示托盘图标（状态：启动中）** → 若 `/health` 已通则 attach，否则启动 `node dist/src/server/main.js` → 等待 `/health` 就绪 → 进入运行态（`Running`）。

* 托盘已存在时再次双击：只会打开管理页（`/settings`），不会启动第二个服务/第二个托盘。
* 服务已由外部启动（如开发期 `npm run serve`）：托盘进入 **attach 只读托管**（见「安全边界」）。
* 排障时可直跑脚本（会保留一个可见控制台，可看实时输出）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tray-host\synaptex-tray.ps1
```

## 托盘交互

通知区域的 Synaptex 图标为深色圆角底上的白、青、蓝三层叠片。若显示 Windows 默认应用图标，请检查托盘脚本旁的 `synaptex.ico` 是否缺失或损坏。

| 操作 | 行为 |
| :--- | :--- |
| 左键单击图标 | 打开管理页 `http://127.0.0.1:<port>/settings` |
| 右键 → 打开管理页 | 同上 |
| 右键 → 打开会话页 | 打开 `/settings#sessions`（服务台 · 会话视图，Phase 3 占位） |
| 右键 → 复制服务地址 | 把服务 URL 复制到剪贴板 |
| 右键 → 重启服务 | 先优雅停（`POST /api/shutdown`）再启动；`attach` 模式下不可用 |
| 右键 → 退出 | 先停服务（仅自己启动的子进程）再关托盘 |

## 退出 / 重启 / 崩溃

* **退出**：右键「退出」→ 托盘异步发 `POST /api/shutdown`（JSON + 头 `X-Synaptex-Request: 1`）→ 轮询子进程退出 ≤10s → 超时先校验命令行再 `Kill()`，5s 未退用 `Stop-Process -Id` 兜底 → 移除图标。自己启动的子进程才会被停；attach 模式只关托盘、不碰外部服务。
* **重启**：先走同一套优雅停，再重新启动；用户主动重启不计入崩溃计数。
* **崩溃**：服务进程意外退出时自动重启（退避 1s/2s/5s，60s 窗口内最多 3 次）；连续失败会停止并气泡提示，可手动「重启服务」。

## 日志与数据目录

数据目录优先级（与服务端同源）：`$env:SYNAPTEX_HOME` > `%APPDATA%\Synaptex` > `~\.synaptex`。

| 文件 | 内容 |
| :--- | :--- |
| `<dataDir>\logs\tray.log` | 托盘事件（事件/字段白名单，脱敏；不含密钥、请求头、响应体） |
| `<dataDir>\logs\service.out.log` | 服务进程 stdout（每次托盘启动/重启截断） |
| `<dataDir>\logs\service.err.log` | 服务进程 stderr（启动失败原因取末行提示，每次启动截断） |

> 三份日志都不含 LLM key / 请求头 / 响应体；`service.err.log` 承载访问日志，长会话可能增长到 MB 级（暂不轮转，T9 评估）。

## 开机自启（可选，默认关闭）

仅写**当前用户启动文件夹**，不写注册表、不请求提权：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tray-host\install.ps1 -Status    # 默认：查看状态
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tray-host\install.ps1 -Enable    # 创建自启快捷方式
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tray-host\install.ps1 -Disable   # 关闭自启
```

* 快捷方式固定名 `Synaptex 托盘.lnk`，目标 `wscript.exe`、参数为**本仓库** `tray-host\synaptex-tray.vbs` 的绝对路径、工作目录为仓库根。
* 自启脚本与安装器共用 `deploy/deploy-common.ps1` 中的读写函数，运行时请保留原目录布局。中文文件名在非中文系统通过 Unicode 路径处理；已有快捷方式仅在归属相同时允许替换。
* `-Disable` 的删除是**严格三条件**：打印绝对路径 → 断言父目录是当前用户启动文件夹 → 用 COM 读回 `.lnk` 目标确认指向本仓库 vbs；任一不符**拒绝删除**并以退出码 1 结束（不会误删其它快捷方式）。
* `-StartupDir <path>` 仅供测试/排障注入（把「当前用户启动文件夹」换成指定目录），日常使用不要传。

## 排障

| 现象 | 处置 |
| :--- | :--- |
| 双击后图标不出现 | 看 `<dataDir>\logs\tray.log`；常见原因：未 `npm run build`（缺 `dist/src/server/main.js`）、`node` 不在 `PATH`、端口被占用 |
| 气泡「启动失败」 | 子进程启动后退出：看 `service.err.log` 末行（气泡正文就是它）；**预检失败**（缺 Node / 未构建 / 端口占用）：气泡给出具体原因，详情看 `tray.log`（此时 `service.err.log` 可能不存在） |
| 端口被占用 | 改 `config.json#server.port` 或设 `SYNAPTEX_PORT`；托盘不会静默换端口 |
| 执行策略拦截 | 用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ...`（仅该进程生效，不改机器策略）；VBS 启动已带 `Bypass` |
| `Global\SynaptexTray` 创建失败 | 多会话/权限受限；托盘会报错退出（不降级 `Local\`），按提示检查权限 |
| 托盘已存在但看不到 | 可能被系统通知区域折叠（Windows「隐藏的图标」/专注助手）；再次双击只会打开管理页 |
| 想无托盘调试 | `npm run serve` 直接起服务，托盘会以 attach 模式只读托管 |

## 安全边界

* **不写系统注册表**（不写 `HKCU\...\Run`，也不写 `HKLM`），自启只用当前用户启动文件夹。
* **不接管已存在的服务**：`/health` 已通且不是本托盘子进程时进入 attach 只读模式——不重启、不 kill、退出只关托盘。
* **只守护一个子进程**：强杀前用 CIM 校验命令行指向本仓库 `dist/src/server/main.js`，不按镜像名批量杀进程。
* **日志脱敏**：事件与字段白名单，敏感字段名直接丢弃，URL userinfo 打码。
* **执行策略**：`-ExecutionPolicy Bypass` 只作用于 VBS 启动的那个 PowerShell 进程。

## 已知限制

* 仅 Windows（WinForms + `Global\` Mutex）；无桌面/CI 环境不执行托盘。
* 无日志轮转、无多用户/多实例（单实例锁）。
* 已随 0.2.0 npm 包发布（`files` 含 `tray-host/`、`deploy/`）；真实桌面交互仍需人工验收。
* 真实交互（点击菜单、崩溃重启、开机自启在重启后生效）属**人工验收**，自动化门禁只覆盖脚本解析与函数级行为。

## 手工验收清单（发版前）

1. `npm ci && npm run build` → 双击 VBS → 托盘图标出现、管理页可打开。
2. 右键五项菜单逐项可用；「复制服务地址」剪贴板内容与服务 URL 一致。
3. 右键「重启服务」→ 服务先停后起，`/health` 恢复 200。
4. 任务管理器结束 `node` 子进程 → 托盘自动重启（日志 `service-exit-unexpected`）。
5. 右键「退出」→ 服务关闭、端口释放、图标消失。
6. `install.ps1 -Enable` → 重启系统后托盘自动出现；`-Disable` → 重启后不再出现。
7. 外部先 `npm run serve` 再双击 VBS → attach 模式（「重启服务」禁用），退出托盘不影响外部服务。
