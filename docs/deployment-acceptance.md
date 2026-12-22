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

<a id="repair-validation"></a>
## 6. 8d8dde2 之后的本地修复复核

本节单独记录 F1–F5，前五节是 2026-12-21 的历史结果。当前源码未提交，包版本仍为 0.2.0。环境为 Windows、Node 24.22.3、Windows PowerShell 5.1。所有部署夹具均在 `.tmp/tests`，没有读取真实用户数据或对已有服务发出指令。

| 批次 | 修复前的隔离复现 | 修复后累计通过 / 总数 | 本地测试日志 |
|---|---|---:|---|
| F1 | 错误目录及共用锁触发 9 次模拟调用，7 种异常清单未报错 | 1607 / 1608 | `.tmp/repair-F1.log` |
| F2 | 两源同 URI 仅保留一行，重名标题展开返回 200 | 1611 / 1612 | `.tmp/repair-F2.log` |
| F3 | 旧件退出期间设置与运行句柄不一致，仅补密钥后回答仍关闭 | 1614 / 1615 | `.tmp/repair-F3.log` |
| F4 | 慢响应体、前言与围栏、第二引用、回填失败、同步扫描 5 例失败 | 1622 / 1623 | `.tmp/repair-F4.log` |
| F5 | 无关网页误报就绪，切换端口仍读旧地址，缺服务入口的打包副本未被拦截 | 1630 / 1631 | `.tmp/repair-F5.log` |

每批均执行构建、相关测试、`npm test`、路径守卫自检和 `npm run release:check`。每次失败数最终均为 0，Windows 跳过 POSIX 文件权限 1 项。最后直接用 Node 24.22.3 复测同样通过（`.tmp/repair-node24.log`）。`node scripts/release.mjs --check` 含构建，10 项通过、1 项工作区未提交警告，预打包清单 195 项。临时日志留在本机，未加入版本控制。

### 自动化阶段的证据和边界（后续本机验收见 §7）

* **D1、D6–D9** 在 `tests/deploy-tools.test.ts` 中运行安装、更新、卸载入口。模拟包暂存、快捷方式、停服和健康故障，用测试目录内改名代替删除。真实复制备份及恢复后核对原文件字节、旧标记、更新重试、默认保留和显式清理次数。另测错误地址、进程创建时间、相对入口及监听 PID，正常目标只发一次模拟停服请求。
* **D2、D3、D10** 覆盖脚本解析、布局、临时快捷方式、源码构建产物在独立 IPv4 和 IPv6 回环地址的实际启动、健康检查及正常退出。未用本轮 tgz 在干净机器上执行完整安装、状态查询和更新流程。
* **索引和迁移** 在隔离 SQLite 旧库测试 WAL、备份失败、事务中断、重试、重复打开及恢复副本，核对旧正文、检索日志和反馈。双 HTTP 模拟源验证同 URI、同元数据、重名标题、单独重建、禁用和移除。混合索引与在线正文的回归曾返回两份相同的索引正文，修复后 fast 候选与 deep 引用保留两份证据。尚未使用历史发行程序启动恢复副本。
* **设置和超时** 走真实设置事务、内存密钥存储、模拟模型、VM 表单和 HTTP 请求。强制内置 grep 与 `/health` 并发，使用缩短的超时窗口验证中断，未做 55 秒真实工作区压力测试。
* **未验收** 浏览器实际点击、托盘 GUI 与开机自启、真实双 KB 和 D4/D5 真实密钥及模型、GitHub Actions、正式发布均未执行。发布前仍需核验真实分页协议、桌面和更新环境兼容性。未对真实实例执行强停、删除或回退。

## 7. 2026-12-22 本机隔离部署复验

使用 Windows PowerShell 5.1 和 Node 24.22.3。服务用 Node 24 启动，系统 npm.cmd 为 npm 11.20.0。基于 `8d8dde2` 加当前本地修复构建，未改版本号。运行 `npm run build`、`npm test`、`node scripts/cli-probe.mjs --self-test`、`npm run release:check` 后执行 `npm pack`。1631 项中 1630 通过，Windows 跳过 POSIX 权限 1 项。发布检查仅提示工作区未提交，按脚本配置跳过重复构建。

本次 `synaptex-cli-0.2.0.tgz` 共 195 项、466730 字节，SHA-256 为 `3a559e850706687addde0843101b79e3bcab944d9afd057f45eff23fd4c19fbe`。升级起点使用已有的本地 0.1.0 测试包，SHA-256 为 `cc303e808b9c10dbcaa7f0c1fe9e6fa138cd891500de1078b69219e3e0274614`。本机包和证据保存在 `.tmp/tests/win-evidence-Jqaeie/`，不入库。原测试实例、安装及数据目录均已清理。

| 项目 | 结果 | 证据 |
|---|---|---|
| D1、D2 | 从 tgz 安装运行依赖到带空格路径。隔离健康检查 200，优雅退出 0。状态脚本确认安装标记、包哈希和三类快捷方式归属。快捷方式目录均为测试目录 | 01-install.log、02-status.log |
| D3 | 已安装入口启动，首页和管理页均可用。两个回环 HTTP 模拟源使用同 URI 和两个同名标题，产生 2 篇文档、6 个章节。仅标题展开返回 409，4 个精确指针逐个匹配原文。MCP 仅列出 synaptex_answer，无密钥回退 6 条 | current.json、migrated.json |
| 浏览器 | 实际打开管理页搜索 Shared，点击第 4 个重名结果，返回 b 源 Bravo two。模拟连接返回 404，草稿仍在。顺序保存模型、禁用 b、启用 b、恢复模型，均热应用成功。页面重建显示 succeeded。刚切到日志页时备份列表仍显示旧的空状态，磁盘已有 4 份备份，未验证手动刷新后的展示 | current.log 记录 4 次变更和重建，界面结果由本次浏览器观察 |
| D4、D5 的本地替代验证 | 真实 Windows DPAPI 配合合成密钥、内嵌 DSH 和本地模拟模型。只改密钥时配置字节不变，无索引时 HTTP 回答 503，未映射工作区实际调用内置 code_grep 一次且 KB 零请求。首次重建立即启用回答，清除密钥后降级，重新补密钥后 fast 返回 Alpha one 和精确引用，degraded=false | local-model.json、local-model.log |
| D6 | 旧版 0.1.0 运行时将已有文件作为数据目录，更新按预期被拒，文件和进程锁未变。随后正常更新至 0.2.0，旧进程退出 0，迁移至 v3，保留 1 条检索日志和 1 条反馈，重建后双源验证通过 | 04-install-old.log 至 07-update.log、old.json、migrated.json |
| D7 | 用独立 v2 数据副本注入非法端口 -1，尝试换入 0.1.0，预检通过、切换后启动失败，按预期退出 1，自动恢复 0.2.0。安装标记、配置和数据库的 SHA-256 均与故障前一致 | before-fault.json、08-fault.log、10-after-rollback.log |
| 迁移回退 | 用升级前的 0.1.0 程序打开迁移前 v2 备份的独立副本，启动、查询和退出 0，检索日志及反馈各 1 条。旧库只有 1 篇文档，指定 b 仍返回 Alpha，复现旧版同 URI 覆盖问题。新版本从对应源重建后恢复两份正文 | restore.json、migrated.json |
| 托盘脚本 | 调用安装包内托盘函数，两轮真实启动分别监听 IPv4 127.0.0.1 和 IPv6 ::1 的不同端口，绝对入口匹配，两次健康检查 200、停服 202、锁释放 | 09-tray.log |
| D8、D9 | 默认卸载移除测试安装及三类快捷方式，配置、索引哈希不变。显式清理移除了指定的故障测试数据，未影响独立数据与更新备份。最终核对无测试进程、锁或 staging 残留 | before-uninstall.json、03-keep.log、11-purge.log |

**未覆盖** 真实生产 KB 分页和模型效果、托盘图标与菜单、登录自启、真实强制终止、全新 Windows 机器和远端 CI。本次没有发布，也没有改动已有用户安装或服务。

### 配置备份列表修复复验

§7 中发现的备份列表滞后问题已修复。保存 LLM、清除密钥或保存知识源后，若服务返回 `backupPath`，页面自动重新读取备份列表。读取失败时只在备份区显示错误，保存结果及配置摘要仍有效。

2026-12-22 使用 Node 24.22.3 启动独立测试实例。浏览器从空列表开始，依次修改模型、禁用第二个测试源、重新启用该源、还原模型。每次保存后直接切到「日志 / 诊断」，未点击刷新，列表依次显示 1、2、3、4 条，最终四个下载链接的文件名与接口和磁盘一致。自动化用例同时覆盖未创建备份时跳过读取、读取失败及后续恢复。全量 1632 项，1631 通过，Windows 跳过 POSIX 权限 1 项。§7 的包哈希对应本次修复前的部署记录。

<a id="optimization-validation"></a>
## 8. O1–O6 本机验收（2026-12-22）

**最终包见[快捷方式修正复验](#unicode-validation)**。本节保留前一次完整验收，便于区分两次相同版本号的产物。

### 环境与门禁

Windows 10.0.19044、Windows PowerShell 5.1、Node 24.24.0、npm 11.20.0、SQLite 3.54.1、Chrome 159.0.8154.59。起点为 `1895744` 及已有的双主题改动。以下相对路径均以本机 `.tmp/tests/` 为根，未纳入 Git。测试数据、浏览器配置、安装、备份和快捷方式使用隔离目录。没有启动现有安装或使用用户的 KB、模型密钥或索引。

| 阶段 | 证据和结论 |
|---|---|
| 起点 | `opt-RS99GF/baseline.log` 共 1638 项，1637 通过。首次误将系统 TEMP 也重定向到仓库内，触发仓外路径断言。该用例仅用 spy，没有真实删除。保留原守卫，按 helper 创建测试目录后复跑通过。 |
| 集成和候选 | `opt-RS99GF/integrated.log` 为 1665/1666，`candidate.log` 为 1673/1674。每次 0 失败，唯一跳过为 Windows 不适用的 POSIX 0600 权限。已执行 `npm run build`、相关测试、`npm test`、`node scripts/cli-probe.mjs --self-test` 和 `npm run release:check`。发布检查的提示为未提交改动和 Unreleased 尚未切版，命令按配置跳过重复构建。 |
| 打包 | `opt-RS99GF/pack.json` 和 `synaptex-cli-0.2.0.tgz`，227 项、480630 字节，SHA-256 为 `1656eee23c866f4898117ca08934b7ebe5e328086c5af0494cd12af70bfc6349`。逐项比对安装目录与工作区，227 个文件哈希全部相等。旧版测试包沿用 §7 的 0.1.0，哈希与记录一致。版本未变，未发布。 |

### Windows 真实安装和服务

| 项目 | 实测结果 | 本机证据 |
|---|---|---|
| D1–D2 | 从 tgz 安装生产依赖到带空格路径。健康检查 200、停服 202、退出码 0，状态脚本核对哈希及开始菜单、桌面、启动目录三种快捷方式的归属。 | `opt-RS99GF/final/{install,status}.log` |
| D3–D5 | 从安装后的绝对入口启动独立 Node 进程，真实 HTTP、MCP 握手和 tools/list 仅列 `synaptex_answer`。真实 Windows DPAPI 保存合成密钥，密钥单独保存时配置字节不变。未建库时 HTTP 回答 503，未映射工作区调用一次 code_grep，KB 零请求。首次建库后无需重启即可回答。清除密钥后普通 MCP 回退 6 条、未映射工作区回退空数组，重新补密钥后复原。退出码 0，锁释放。 | `installed-R9ZWpM/{service.log,smoke.json}` |
| 并发与引用 | 安装包内真实 DSH 和 rg 执行代码查询。普通 deep 与未映射 Workspace 并发，分别得到 `Alpha one` 和 `LocalValue = 73 (example.txt:1)`。各自只用 1 个工具，搜索和代码读取互不串用。两源同 URI 下共 2 篇 6 节，单凭重名标题返回 409，4 个精确指针逐一核对。 | 同上。模型与 KB 由回环服务模拟。 |
| D6 | 实际运行旧服务后更新。更新脚本按 PID 和入口校验归属，旧进程退出 0。升级至 0.2.0 后库为 v3，保留 1 条检索日志和 1 条反馈，生成迁移前副本。首次由 Node 启动 5.1 时继承了 PowerShell 7 的模块路径，找不到 Get-FileHash，未切换安装。让 5.1 子进程重建自己的模块路径后复跑通过，CI 启动器已处理该差异。 | `opt-RS99GF/upgrade/{install-old.log,old.log,update.log,migration.json}` |
| D7 | 在独立 v2 副本注入无效端口 -1，尝试换入旧版。新包预检成功，替换后健康检查按预期失败，更新返回 1，自动恢复 0.2.0。安装标记、配置和数据库 SHA-256 均与故障前相等，三种快捷方式仍归本安装。 | `opt-RS99GF/final/{fault.log,before.txt,after.txt,status-restored.log}` |
| D8–D9 | 默认卸载保留迁移后的配置和数据库，哈希不变。显式清理移除独立故障实例指定的数据。两次均移除对应的安装和三种快捷方式。更新备份及失败现场按约定保留。 | `opt-RS99GF/upgrade/{keep.log,data-hash.txt}`、`opt-RS99GF/final/purge.log` |
| 托盘函数 | 直接加载安装后的托盘脚本，两次启动子进程分别监听 127.0.0.1 和 ::1。核对入口绝对路径、PID、健康 200、停服 202 和锁释放。 | `opt-RS99GF/tray.log` |
| 真实 CodeGraph | 在独立合成工作区手动准备索引，核对 status 的项目根。1.6.7 两次 status，修改文件后 sync，query 和 node 均退出 0。找到新符号 parcelApproval，读回 sample.ts 第 3 行及调用关系。服务不自动初始化。 | `opt-RS99GF/codegraph-mFcnPw/report.json` |

### 浏览器与模拟范围

从最终安装目录加载 `startService` 和全部静态文件，独立浏览器配置访问真实回环 HTTP 服务。Playwright 五组全部通过，证据为 `console-evidence-sScymo/report.json` 和 14 张 PNG。覆盖连接成功及失败后的草稿、两表单正反顺序保存、跨页 409、四次备份、首次建库、重建中刷新、映射校验与保存、局部日志失败和恢复、直达分区、Esc、存储受限。1280、768、390、320 像素宽度均检查两种主题、七个分区和非全屏弹框。核对长路径、长日志、错误、检索结果、方向键和跨标签同步。主题切换期间无写请求。仅替换为 `8d8dde2` 的旧控制台脚本时，连接测试后草稿 URL 复原，见 `console-evidence-MDmqPy/failure.png`。

浏览器组使用回环 KB、模型连接替身和内存密钥存储，日志故障单次注入 503。服务进程组使用真实内嵌 DSH 和 DPAPI，OpenAI 流式输出与两个 OpenViking 端点均为合成响应。现场发现的短时暂存目录移动被拒已用 Windows 文件锁回归，安装和更新现在只对特定错误做有限重试。修复了重建刷新后的分区、关闭弹框后刷新、工作区重复读取与窄屏排版问题。DSH 补测共享启动超时、迟到句柄、已退役实例及清理阻塞。

### 质量复跑和限制

最终 [O1/O5](quality-evaluation.md) 三轮报告为 `quality-report-JY2E4T`。600 次对照和 1440 次候选的常规请求无禁止来源或故障。合成 auto 多跳从 55% 到补搜 62.5% 或排序 67.5%，误答均为 35%。[O4](retrieval-experiments.md) 复跑为 `retrieval-fts-945Q5w`、`retrieval-comparison-C7FivD`。远端、本地、混合 R@5 依次为 87.5%、100%、93.75%，检索 p95 为 0.773、2.118、1.632 ms。两种本地方案误答均为 40%。没有开启实验默认值。

未验证真实双 KB 分页、真实模型效果与成本、真实 DSH 宿主插件激活、托盘桌面图标与菜单、开机自启、强制停服、全新 Windows 机器及 Linux/macOS 部署。工作区引用仍只在离线评测中核对。

### CI 分列

- Windows 本机按新增任务执行 Node 24 定向测试 55/55，并以 `node scripts/browser/windows.mjs` 独立重打包、安装、启停和执行浏览器五组回归，退出 0。见 `opt-RS99GF/windows.log`、`opt-RS99GF/windows-ci.log`、`installed-bazWwD/smoke.json`、`console-evidence-PDaeag/report.json`。开发机 Node 26.13.1 复跑编译后的全量用例为 1673/1674，同一项平台跳过，见 `opt-RS99GF/dev26.log`。
- Linux 任务保留已有全量测试及安装冒烟，本机没有将 Windows 运行算作 Linux 通过。以上记录截止推送前，GitHub Actions 两个平台的远端运行以对应提交的检查结果为准。

### 推送后跟踪

[首次远端运行](https://github.com/zh880517/Synaptex/actions/runs/51055835551) 的 Linux 全量测试和 Windows 部署、托盘定向测试均退出 1，尚未进入安装冒烟。公开页面只显示退出码。现为两组测试增加失败摘要，保留原测试及失败状态，仅显示测试名、编译后文件位置、错误类型与数值或布尔比较。工作流使用 Node 24 的 checkout 和 setup-node action。

[定位运行](https://github.com/zh880517/Synaptex/actions/runs/51056577168) 中 Linux 五个输出用例写死了 Windows 反斜杠，另一个用例把概览契约中的 `dataDir` 与 `paths` 也算作探测泄漏。现在按本机分隔符逐字比对，并在核对路径字段后检查其余诊断内容。托盘行为用例需要 WinForms 和 COM，保留跨平台 PowerShell 语法检查，行为在 Windows 任务中执行。该用例在 Windows 也曾退出 1，现由各引擎自行解析模块路径，实际 Startup 只比较测试前后状态，不要求机器预先存在启动文件夹或未安装快捷方式。三组专项在本机 69/69。上述跟进仅调整测试、工作流和验收记录，不改安装包。

<a id="unicode-validation"></a>
### 快捷方式修正复验

[第三次远端运行](https://github.com/zh880517/Synaptex/actions/runs/51057118807) 的 Linux 任务通过。Windows 定位到托盘用例保存中文快捷方式时抛出 FileNotFoundException。本机加入超出本地代码页的文件名后同样复现。安装器和托盘自启脚本现在共用快捷方式函数，以同目录的 ASCII 文件名创建再改为固定中文名，用 Unicode 路径只读核对目标。测试包含新建、再次写入、读回归属、拒绝删除外部快捷方式和清理。

**最终本机验收包**　`.tmp/tests/opt-win-JwQ0gc/synaptex-cli-0.2.0.tgz` 共 227 项、481268 字节，SHA-256 为 `1c47d124671b090643d0da2c6783fa0e7811545a29e3af86cb6602fbfce18762`。已重新执行构建、部署和托盘专项 44/44、全量测试、探针守卫和发布检查。Node 24.24.0 与开发机 Node 26.13.1 均为 1675 项中 1674 通过、0 失败、1 项 Windows 不适用的 POSIX 权限跳过。两次全量日志为 `final-node24.log` 和 `dev26.log`。最终包在新的隔离目录完整复测，沿用上面的真机与模拟边界。

| 复测 | 结果与证据（相对 `.tmp/tests/`） |
|---|---|
| 安装与服务 | `opt-win-JwQ0gc/final/` 中 install、status 验证三种快捷方式。独立入口 HTTP、MCP、合成密钥 DPAPI 和内嵌 DSH 并发检查通过，见 `installed-P55iF2/smoke.json` 和同目录日志。 |
| Web | 加载已安装包的 Chrome 五组回归通过，四种宽度、七个分区，包含长路径、长日志和错误，见 `console-evidence-wa5l1g/report.json` 和 14 张截图。 |
| 升级和本机工具 | 从运行中的 0.1.0 更新并迁移到 v3，检索和反馈各保留 1 条，安装后逐文件 227/227 相等。托盘函数 IPv4/IPv6 启停及 CodeGraph 1.6.7 检测、同步、搜索和读取通过。见 `opt-win-JwQ0gc/upgrade/migration.json`、`opt-win-JwQ0gc/tray.log`、`opt-win-JwQ0gc/codegraph-LjNq9n/report.json`。 |
| 回滚与卸载 | `opt-win-JwQ0gc/final/fault.log` 记录预期退出 1 并恢复，before.txt 和 after.txt 三项哈希相同。upgrade/keep.log 和 final/purge.log 记录默认保留和显式清理。未遗留测试服务、锁、活动安装或快捷方式。 |

### 远端验收结论

最终代码提交 [692dbc9](https://github.com/zh880517/Synaptex/commit/692dbc9b2edce6743198821b4cde7adb5dfff567) 的 [GitHub Actions](https://github.com/zh880517/Synaptex/actions/runs/51058652606) 全部通过，用时 2 分 50 秒。提交后重新打包的 SHA-256 与上述最终验收包一致。发布检查 11 项通过，唯一警告为 Unreleased 变更尚未切版。

| 任务 | 通过范围 |
|---|---|
| Linux / Node 24 | 全量测试、探针守卫自检、发布清单、安装包服务启动与健康检查、SIGTERM 正常退出和端口释放。Windows 专属行为由下列任务覆盖。 |
| [Windows PowerShell 5.1 / Node 24 / Chromium](https://github.com/zh880517/Synaptex/actions/runs/51058652606/job/157648936029) | 部署和托盘行为、发布清单、实际安装 tgz、安装后 HTTP 与 MCP、DPAPI、内嵌 DSH 和浏览器五组回归。用时 2 分 47 秒。 |
