# Windows 独立服务版与托盘版

## 安装 Synaptex 需要哪个 Node.js 版本

Windows 独立服务版自带 Node，无需另装 Node 或 npm。托盘版安装一套系统 Node 26.x 即可。已有 Node 24 的机器可继续使用 24.9.0 及以上的 24.x。托盘版的安装器和更新工具还需要 PATH 中的 `npm.cmd`。

## 独立 EXE 启动后为什么还能看到 Node 进程

`Synaptex.exe` 在 Windows 服务首次启动时将内置 Node、动态插件和原生模块解包到服务账户的数据目录 `%ProgramData%\Synaptex\bin`，按包内容复用。后台进程使用这份 Node。请保留运行文件，关闭客户端不会停止共享服务。服务台默认地址为 `http://127.0.0.1:4318/settings`。

## Windows 系统服务和托盘版分别如何升级

在 Windows「服务」中查看是否已注册 Synaptex。已有系统服务并使用 `NT SERVICE\Synaptex` 账户时，由管理员通过 `scripts/windows/upgrade.ps1` 核对 EXE 的 SHA-256 并升级。脚本会保留旧安装目录，在启动或健康检查失败时尝试恢复。它不会在新机器上注册服务。

使用开始菜单和托盘启动的当前用户安装，按下文的安装包流程更新。两种部署都应先备份服务数据、工作区文档与配置。

## 安装器报告 Node 版本不符合要求

在 PowerShell 中用 `Get-Command node.exe -All` 查看查找顺序，用 `node --version` 核对首个版本。若旧安装器仍提示只支持 Node 24，请换用与安装包配套的新版部署脚本。修改 PATH 后重新启动终端和托盘。

## 首次安装托盘版和打开服务台

在 Windows 上用 `deploy/install.ps1 -Package <安装包路径>` 安装，指定目录可加 `-InstallDir`。默认安装到 `%LOCALAPPDATA%\Programs\Synaptex`。从开始菜单启动 Synaptex，单击托盘图标打开服务台，默认地址为 `http://127.0.0.1:4318/settings`。

## 开启或取消登录后自动启动

默认不随登录启动。首次安装可加 `-Autostart`，已安装后使用包内的 `tray-host/install.ps1 -Enable` 或 `-Disable` 管理启动文件夹快捷方式。关闭浏览器不会停止服务，需要停止时从托盘菜单退出。

## 启动后没有托盘图标，服务也打不开

运行 `deploy/status.ps1` 核对安装目录、快捷方式和运行状态，自定义目录需传 `-InstallDir`。检查包内 `dist/src/server/main.js` 是否存在，再看服务数据目录下的 `logs\tray.log` 和 `logs\service.err.log`。托盘拉起的服务连续崩溃时按 1、2、5 秒间隔重试，60 秒窗口内最多重启三次。

## 托盘版更新安装包、恢复旧版本和卸载

更新前备份数据，用 `deploy/update.ps1 -Package <新版包路径>` 升级。工具拒绝相同版本，预检通过后备份旧安装与数据，替换后健康检查失败会尝试回滚。成功后从开始菜单重新启动，备份保留在安装目录旁的 `<安装目录名>.backups` 下。

`deploy/uninstall.ps1` 默认保留服务数据。只有确认不再需要这些数据并已另外备份时，才使用 `-PurgeData`。
