# Synaptex 本地部署、更新与卸载（Windows）

面向 **Windows 10/11** 的当前用户级工具：不需要管理员权限、不写注册表、不请求提权。目标是让“拿一个 `npm pack` 生成的 `.tgz` 就能安装、升级、健康检查、回滚和卸载”。

> 入口分工：`deploy\install.ps1` / `update.ps1` / `uninstall.ps1` / `status.ps1` 是产品部署工具；`tray-host\install.ps1` 只是**从源码仓库运行时**的开机自启快捷方式开关，不是安装器。

## 前置条件

* Windows 10/11，PowerShell 5.1（系统自带 `powershell.exe`）或更高。
* **Node.js 24.x**：`>=24.9.0 <25`（与 `package.json#engines` 一致），`node.exe` 在 `PATH` 首位；`npm.cmd` 可用。用 Node 26 运行 `npm run build`/`npm test` 可以，但部署工具会明确拒绝 Node 26 并提示切换到 Node 24。
* 发布包 `.tgz`（干净检出后依次执行 `npm ci`、`npm run build`、`npm test`、`node scripts/cli-probe.mjs --self-test`、`npm run release:check`，通过后再用 `npm pack` 产生，文件名形如 `synaptex-cli-0.2.0.tgz`）。包内已含 `dist/`、`profiles/`、`web/`、`tray-host/`、`deploy/`。
* 安装/更新暂存会调用 `npm install --omit=dev`，需要能访问 npm registry（或已有可用缓存/镜像）；**健康检查不访问外网**，只连本机回环端口。

## 安装

安装目录、更新备份目录与数据目录需彼此独立。传入文件、重解析路径或相互包含的目录会在操作前报错。安装、更新和显式清理对非空数据目录检查 `dsh-profile/package.json` 中的 `synaptex-dsh-profile` 标记。旧数据若缺少此标记，请先保留独立副本并核对数据目录归属。

在仓库根或解压后的包目录执行（`-Package` 与 `-InstallDir` 必须是绝对路径）：

```powershell
$pkg = (Resolve-Path .\synaptex-cli-0.2.0.tgz).Path
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\install.ps1 -Package $pkg

# 可选：指定安装目录 / 桌面快捷方式 / 开机自启（自启默认关闭）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\install.ps1 -Package $pkg `
  -InstallDir "$env:LOCALAPPDATA\Programs\Synaptex" -DesktopShortcut -Autostart
```

`install.ps1` 做这些事：

1. 校验 Node 24、npm、发布包与目标目录（目标已存在则拒绝，除非用 `update.ps1`）。
2. 在 `<InstallDir 的父目录>\.synaptex-staging-<名>-<随机>` 里 `npm install --omit=dev --no-save <tgz>` 安装运行依赖。
3. 校验包布局（`dist/src/server/main.js`、`profiles/`、`web/`、`tray-host/`、`deploy/`）并做**隔离数据目录**的真实健康检查：启动服务 → `GET /health` 200 → `POST /api/shutdown` 202 → 进程退出码 0。失败会清理 staging，不会留下半安装目录。
4. 把 staging 移入安装目录，写 `synaptex-install.json`（版本、包名、sha256、时间、安装者；是卸载/更新认领目录的唯一标记）。
5. 创建开始菜单快捷方式 `Synaptex.lnk`（`-DesktopShortcut` 加桌面同名快捷方式；`-Autostart` 加启动文件夹 `Synaptex 托盘.lnk`）。快捷方式目标固定为 `wscript.exe "<安装目录>\node_modules\@synaptex\cli\tray-host\synaptex-tray.vbs"`。

默认值：`InstallDir = %LOCALAPPDATA%\Programs\Synaptex`；数据目录与产品一致：`SYNAPTEX_HOME` > `%APPDATA%\Synaptex` > `~/.synaptex`。

安装和更新在健康检查后将暂存目录原子改名为目标。若 Windows 仍短暂占用文件，最多重试四次，合计等待一秒。目标已存在时立即停止，避免嵌套安装或覆盖。持续报错时请检查目录权限和文件占用，再查阅安装日志。

安装器使用同目录的临时 ASCII 文件名写入快捷方式，再以 Unicode 路径放到固定位置。非中文系统仍使用 `Synaptex 托盘.lnk`。状态和卸载按实际目标与参数核对归属，同名的其他快捷方式不会被接管。

安装后的布局：

```text
<InstallDir>\
  synaptex-install.json                 # 本工具写入的安装标记
  package.json                          # 部署壳（实际 payload 在 node_modules）
  node_modules\@synaptex\cli\           # dist / profiles / web / tray-host / deploy
```

### 首次配置

安装器**不写任何密钥**，也不覆盖已有数据目录/配置。从开始菜单启动 Synaptex（托盘图标出现）后，单击图标或右键「打开管理页」到 `http://127.0.0.1:4318/settings`：

1. 在「状态与设置 → LLM」填 LLM HTTP 接口、模型、密钥 → 测试连接 → 保存（密钥经 DPAPI 保存，不回显）。
2. 在「状态与设置 → OpenViking 源」确认源、测试连接、保存；需要时点「重建索引」。
3. 打开 `http://127.0.0.1:4318/` 检索，MCP 客户端指向 `http://127.0.0.1:4318/mcp`。

测试连接会清空刚输入的密钥，保存新密钥前请重新填写。设置弹框顶部可切换 Light / Dark。配色只在浏览器同源保存，不参与更新或回滚。

首次启动会自动生成默认配置/数据目录与 DSH 运行时 profile；已有配置只按升级规则读取（`index.db` 首次被新版打开时自动迁移，迁移前生成 `index.db.bak-*`）。

## 查看状态

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\status.ps1
# 自定义安装目录：
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\status.ps1 -InstallDir "D:\Apps\Synaptex"
```

只读输出：版本/安装时间/发布包 sha256、文件布局、三个快捷方式是否存在且指向本安装、数据目录、服务和托盘的运行态。未安装或标记损坏时退出码 1。

## 更新

```powershell
$newPkg = (Resolve-Path .\synaptex-cli-0.2.0.tgz).Path
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\update.ps1 -Package $newPkg

# 非默认安装目录 / 自定义数据目录（托盘运行时的数据目录必须传对）：
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\update.ps1 -Package $newPkg `
  -InstallDir "D:\Apps\Synaptex" -DataDir "D:\SynaptexData"
```

更新流程（`update.ps1`，退出码 0 成功 / 1 失败）：

1. **预检**：校验当前安装标记；在新 staging 里安装新版依赖并用**隔离数据目录**真实启停（同安装的健康检查）。版本必须与当前安装不同。
2. **停服**前校验安装入口绝对路径、进程创建时间、数据目录锁、回环地址和监听 PID。证据不一致时中止，请核对目录并手动退出旧实例。匹配后先停本安装托盘，再请求服务优雅退出。等待 15 秒后仍未退出，只有再次核验通过才允许强制停止。
3. **备份**：`<InstallDir 的父目录>\<InstallDir 名>.backups\<yyyyMMdd-HHmmss>-<旧版本>-to-<新版本>\`
   * `install\`：旧安装目录（原样移入）；
   * `data\`：更新前数据目录的完整副本（若数据目录存在）。数据目录不存在时记录“无需备份”。
4. **替换**：新版 staging 移入安装目录，用**实际数据目录**启动做健康检查（`/health` 200 → `/api/shutdown` 202 → 退出码 0；首次启动新版可能在这里自动迁移 `index.db`，迁移前自动 `index.db.bak-*`）。
5. **失败回滚**：替换/实际数据健康检查任何失败 → 停止失败的新进程 → 移回旧安装目录 → 将失败现场移到相邻的 `.failed-<随机值>` 目录，再用 `data\` 恢复更新前数据目录（更新前不存在则删除本次失败产生的数据目录）→ 退出码 1。备份目录保留。回滚本身不完整时错误会明确列出并给出备份路径。
6. **成功**：打印 `旧版本 → 新版本` 和备份目录。**不会自动重启托盘/服务**（避免在无人桌面环境弹窗）；更新前若正在运行，工具会打印“请从开始菜单重新启动”。

成功更新会保留备份。手工回退前请退出托盘并停服，另存当前安装与数据，再成对恢复备份中的 `install\` 和 `data\`。旧程序不得直接打开已迁移到 v3 的数据库。

## 卸载

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\uninstall.ps1

# 同时删除数据目录（默认保留！会先打印绝对路径；拒绝磁盘根/与安装目录重叠的数据目录）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\uninstall.ps1 -PurgeData
```

卸载步骤：校验安装标记 → 停托盘/服务（同更新的进程归属校验）→ 只删除指向本安装 VBS 的固定文件名快捷方式（同名但非本安装的文件只警告不删）→ 删除安装目录 → 默认保留数据目录并打印其路径和更新备份目录。`-PurgeData` 才删除数据目录；更新备份**从不自动删除**。

## 安全边界与测试注入

* **只写当前用户目录**：安装目录/暂存/备份/快捷方式/数据目录；不写 `HKCU`/`HKLM`、不调用 `reg add`、不请求管理员。
* **归属校验**：安装目录必须有 `synaptex-install.json`（`schemaVersion=1`、`product=synaptex`）才被更新/卸载认领；快捷方式读回必须 `TargetPath=wscript.exe` 且参数等于本安装的 `tray-host\synaptex-tray.vbs` 才允许覆盖/删除。
* **不按名杀进程**：托盘只停命令行含本安装绝对 `synaptex-tray.ps1` 的进程；服务停服走 `/api/shutdown`，强杀前 CIM 复核 PID 的命令行仍指向服务入口。
* **回滚数据前拒绝磁盘根**，且 `update.ps1` 拒绝安装目录与数据目录互相包含。清理 staging 只删除 `<安装父目录>\.synaptex-staging-*` / `.synaptex-work-*` 直接子目录。
* 测试/排障可注入：`-StartMenuDir`、`-StartupDir`、`-DesktopDir`（install/status/uninstall）；`-DataDir`（update/uninstall）。日常使用不用传；默认由 `[Environment]::GetFolderPath(...)` 获取。
* 被自动化测试/验收证明的范围见 `tests/deploy-tools.test.ts` 与仓库根 `docs/deployment-acceptance.md`；“真实桌面托盘点击、真实 LLM/OpenViking、重启后自启”等仍属人工验收，不由脚本安装成功推断。
