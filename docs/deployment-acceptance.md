# Synaptex 0.2.0 本地部署/更新验收记录（2026-12-21）

> 范围：0.2.0 的本地安装、真实启停、带真实 LLM key 的 `/api/answer` 与 MCP workspace 回答、更新成功、更新失败自动回滚、卸载（保留数据 / `-PurgeData`）、Node 24 测试门禁修复与版本一致性。
> 证据来自本机 2026-12-21 的真实执行；日志/JSON 在 `.tmp/deploy accept final2 20261221/`（本地过程产物，已被 gitignore，不入库、不在 npm 包内）。本记录不把未执行的托盘桌面点击/注销重登/浏览器交互写成通过。

## 1. 环境与被验发布包

* Windows 工作机；Windows PowerShell **5.1**（`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`）；npm 11.20.0。
* 系统默认 Node `v26.13.1`（仅用于开发构建/部分门禁）；目标运行时 **Node v24.24.0** 取自 `.tmp/acceptance-deploy-20261218/toolchain/node_modules/node/bin/node.exe`，验收时置于 `PATH` 首位。
* 改造基线：`ec19a8f`；交付版本：**0.2.0**（`package.json` + `package-lock.json` 同步）。
* 被验包：仓库根 `npm pack --pack-destination <dir>` 生成 `synaptex-cli-0.2.0.tgz`，**193 项 / 457,561 B**，SHA-256 `c08dc02f0e157f5f738a2000694528465825007d8c65eb684753436617daf6cc`；含 `tray-host/` 4 项、`deploy/` 6 项（5 个脚本 + README），无 `bin`。
* 路径刻意带空格：`D:\GitHub\Synaptex\.tmp\deploy accept final2 20261221\install dir\Synaptex App`；数据目录 `...\data dir`，三类快捷方式目录均注入到 `.tmp` 下（不触碰真实开始菜单/桌面/启动文件夹）。
* 更新用的新版是**测试合成包** `0.2.1-probe`（由同一份最终源码仅改临时副本的版本号后重新 `npm pack`，193 项 / 457,590 B）；它不是发布版本。原 `0.2.0` tgz 用于回滚失败用例的“不同版本目标”。

## 2. 自动门禁

| 门禁 | 结果 |
| :--- | :--- |
| Node 26.13.1：`npm test` | **exit 0**；1599 tests / 242 suites / **1598 pass / 0 fail / 1 skip**（skip 为既有 POSIX `0o600` 权限用例，Windows 不适用） |
| Node 24.24.0：`npm test` | **exit 0**；同样 1599 / 1598 pass / 0 fail / 1 skip（本轮修复前在 Node 24.24.0 下 `node --test dist/tests` 报 `Cannot find module ...\dist\tests`，已改显式 glob） |
| `tsc --noEmit` / `npm run build` | 均 exit 0 |
| `node scripts/cli-probe.mjs --self-test` | `SELFTEST OK`（Node 24 与 Node 26 均跑） |
| `node scripts/release.mjs --check`（含 build） | exit 0；10 PASS / 1 WARN / 0 SKIP；WARN 仅为提交前 `git dirty`（记录时改动尚未提交） |
| `npm pack` 清单 | 193 项 / 457,561 B；含 `dist/src/cli.js`、`tray-host/`、`deploy/`；不含 `.bin/`、`dist/tests`、`src/`、`tests/`、`scripts/`、`docs/`、`.github/` 或点路径 |

日志：`.tmp/final-gate-node26.log`、`.tmp/final-gate-node24.log`、`.tmp/final-gate-release.log`。

## 3. 实测矩阵（全部为本机真实执行）

| # | 项目与动作 | 结果 / 证据 |
| :-- | :--- | :--- |
| D1 | PS 5.1 + Node 24：`deploy\install.ps1 -Package <0.2.0.tgz> -InstallDir "<带空格路径>" -DesktopShortcut -Autostart -StartMenuDir ... -DesktopDir ... -StartupDir ...` | **PASS，exit 0**。staging `npm install --omit=dev` 成功；隔离数据目录真实启动：`/health` 200 → `/api/shutdown` 202 → **退出码 0**；目标目录得到 `synaptex-install.json`（version `0.2.0`、installedBy `deploy/install.ps1`、sha256 与 tgz 一致）；创建并校验 3 个 `.lnk`（开始菜单 `Synaptex.lnk`、桌面 `Synaptex.lnk`、启动 `Synaptex 托盘.lnk`）；无 `.synaptex-staging-*` 残留。日志 `01-install.log`。 |
| D2 | `deploy\status.ps1` 查询已安装状态 | **PASS，exit 0**。显示 0.2.0、安装时间/发布包 sha256、文件布局完整（@synaptex/cli 0.2.0）、三类快捷方式均指向本安装、数据目录、服务/托盘未运行。日志 `02-status-installed.log`。 |
| D3 | 用 Node 24 从已安装包 `<InstallDir>\node_modules\@synaptex\cli\dist\src\server\main.js` 真实启动 + HTTP/MCP 冒烟（隔离 `data dir`，随机回环端口） | **PASS**。启动就绪 549 ms；`/health` 200；`/` 200（7898 B）、`/settings` 200（23094 B）；`/sessions` 302→`/settings#sessions`；`/api/stats`、`/api/index/status` 200；overview 版本 **0.2.0**；OpenViking 探测 `ok=true`（19 ms，kbReachable=true）；真实 `POST /api/search {"query":"技能施法主链路","topK":3}` 200、`degraded=false`、3 条结果（184 ms）；`/mcp` initialize 200（protocol `2025-06-18`，serverInfo.name `synaptex`，**serverInfo.version 0.2.0**）；`tools/list` 仅 `synaptex_answer`；`POST /api/shutdown` 202 → **退出码 0**、stderr 无 `unsettled top-level await`、端口可立即重绑。JSON：`03-installed-service-smoke.json`。 |
| D4 | **带真实 LLM key**（复制本机既有 `%APPDATA%\Synaptex` 到 `.tmp` 作为隔离副本；不替换原档案、密钥不出现在输出/记录；测试后已删除副本）运行已安装 0.2.0 | **PASS**。overview：`keyConfigured=true`、`keySource=dpapi`、`answerAvailable=true`；索引 built=true / 183 docs / 2632 sections；OpenViking ok=true。`POST /api/answer {"query":"技能施法主链路","topK":5,"mode":"fast"}` → 200、`degraded=false`、**455 chars / 5 points / 3 citations**、耗时 5,881 ms、无 error。JSON：`05-real-llm-acceptance*.json`（仅结果，不含密钥）。 |
| D5 | 同一真实 key 副本：MCP `tools/call synaptex_answer` 带 `workspace: D:\GitHub\Synaptex`（副本 `workspaces.json` 映射 `default` 组），真实 DSH/LLM + 代码工具流程 | **PASS**。HTTP 200、JSON-RPC 无 error、`isError=false`、返回 900 字符纯文本答案（**不是 KB 回退 JSON**）、耗时 14,017 ms；正文包含对 `src/server/main.ts`、`src/server/routes-console.ts`、`src/service/service.ts` 的具体行号引用。JSON：`05-real-llm-acceptance-mcp-workspace-full.json`。**未**据此声称浏览器交互或 DSH 插件级激活通过。 |
| D6 | 更新：保持 0.2.0 服务在跑（Node 24，PID 63836，数据目录 `data dir`，lock url 指向端口 45201）→ PS 5.1 `deploy\update.ps1 -Package <0.2.1-probe.tgz> -InstallDir <带空格路径>`（env `SYNAPTEX_HOME=data dir`） | **PASS，exit 0**。staging 预检 + 隔离健康检查通过；停旧服务（服务 PID [63836]，托盘 []）；备份写入 `<InstallDir>.backups\20261221-144541-0.2.0-to-0.2.1-probe\install` 与 `...\data`；替换后实际数据健康检查通过；marker 变为 `0.2.1-probe`（installedBy `deploy/update.ps1`）；旧 PID 已退出、`synaptex.lock` 已删除；无 `.synaptex-staging-*` / `.synaptex-work-*` 残留；备份保留。日志 `06-update.log`。 |
| D7 | 失败回滚：构造 `data-bad-final\config.json="{ not-json"` 作为实际数据目录；当前已安装 0.2.1-probe → 用 0.2.0 tgz 作为不同版本目标跑 `update.ps1`（预检会用隔离数据目录，故能通过；实际数据健康检查必失败） | **PASS（按预期 exit 1，已回滚）**。staging 预检通过；停服未发现运行中进程；备份数据+旧安装；替换后实际数据健康检查失败（错误为配置无法加载）；自动删除失败的新安装、移回 0.2.1-probe 旧安装、恢复更新前 `data-bad-final`（`{ not-json` 原样）；marker 仍为 `0.2.1-probe`；备份 `...\20261221-144615-0.2.1-probe-to-0.2.0` 保留；无 staging 残留。日志 `07-update-rollback.log`。 |
| D8 | 卸载（默认保留数据）：对 0.2.1-probe 安装执行 `deploy\uninstall.ps1`（同一组注入快捷方式目录，`SYNAPTEX_HOME=data dir`） | **PASS，exit 0**。删除开始菜单/桌面/启动 3 个归属本安装的 `.lnk`、移除安装目录；`data dir` 仍存在；`<InstallDir>.backups` 的 2 个更新备份未动。日志 `08-uninstall-keepdata.log`。 |
| D9 | 二次干净安装 0.2.0 到 `install dir2\Synaptex App2`（仅开始菜单快捷方式）后执行 `deploy\uninstall.ps1 -PurgeData`（`SYNAPTEX_HOME=data purge`） | **PASS，exit 0**。staging 健康检查通过；卸载删除开始菜单快捷方式、安装目录、数据目录（`-PurgeData` 明确路径）；`data purge` 不存在；无快捷方式残留。日志 `09-install-purgecase.log`、`10-uninstall-purge.log`。 |
| D10 | 契约回归 | 新增 `tests/deploy-tools.test.ts` 9 例（静态 + PS 5.1 解析 + Windows dot-source 行为：路径守卫、数据目录优先级、快捷方式归属、包布局、真实健康检查退出码 0）；更新 `tests/server-entry.test.ts` / `server-shutdown.test.ts` / `tray-host-independent.test.ts` 断言 `/api/shutdown` 退出码 0；新增 workspace deadline 竞态回归与 MCP 版本动态断言。全量测试数 1587 → **1599**（+12，只增不删）。 |

## 4. 仍未由本次机器验收覆盖（不写成通过）

* **托盘桌面交互**：未实际双击 VBS 观察托盘图标/菜单/气泡，也未做关闭页面后服务仍运行、托盘重启/退出/崩溃恢复、单实例二次双击、重启系统后自启生效（M1–M14）。本次只创建并读回校验快捷方式指向，以及 `tray-host` 既有静态/函数级测试。需在有人桌面会话的机器上按 [tray-host/README.md](../tray-host/README.md)「手工验收清单」执行并回填。
* **浏览器交互**：未用桌面浏览器点击 `/settings` 的配置表单、保存/测试连接/重建进度/日志面板；本次真实 LLM 验收是通过 HTTP `/api/answer` 与 MCP `tools/call` 发起的。浏览器页面仅验证了已安装包静态页返回 200/大小，交互仍待人工。
* **DSH 宿主插件级激活**：未在真实 DSH 会话里插件加载调用；MCP 协议握手、tools/list、带 workspace 的真实调用已在本机通过。
* **CI / 发布**：GitHub Actions 未在 GitHub 真跑（本地用 Node 24.24.0 跑了同一套 `npm test` + probe + release check）；内网 registry 地址/凭据不在仓库，`npm publish` 未执行。自动化部署脚本面向 Windows，未做 Linux/macOS 部署验收。
* **多真实 KB / 记忆联邦**等仍沿用既有验收记录中的 blocked/待人工项，本记录不改变其结论。

## 5. 结论

0.2.0 的**本地部署/更新工具链已达成本次可验收目标**：可从一个 0.2.0 tgz 在 Node 24 + PowerShell 5.1 下干净安装（带空格路径），真实健康检查并优雅退出 0；真实 `/api/search`、真实 key `/api/answer`、MCP workspace 回答、成功更新、失败自动回滚、两种卸载模式均实测通过。托盘 GUI/浏览器点击/CI 首跑/registry 发布仍是明确的人工或外部依赖项，未混入通过结论。
