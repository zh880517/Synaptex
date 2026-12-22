# Synaptex 的 Node.js 运行环境

## 已有 Node 26，安装 Synaptex 还需要 Node 24 吗

不需要。Windows 安装、更新、托盘启动和服务运行可以共用系统 Node 26.x。已有 Node 24 的机器只要版本达到 24.9.0，也可以继续使用。安装和更新还需要同一套环境中的 `npm.cmd`。

## 安装器报告 Node 版本不符合要求

在 PowerShell 中用 `Get-Command node.exe -All` 查看查找顺序，再用 `node --version` 核对首个版本。若旧安装器仍提示只支持 Node 24，请使用新版部署脚本。修改 PATH 后重新启动终端和托盘，让新进程读取更新后的环境。
