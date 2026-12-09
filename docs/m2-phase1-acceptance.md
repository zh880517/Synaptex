# Synaptex M2 Phase 1 验收记录（2026-12-08）

> 唯一需求来源：[m2-implementation-plan.md](m2-implementation-plan.md) §0；完成定义：同文档 §6 六行验收矩阵。
> 实现规格：[m2-phase1-spec.md](m2-phase1-spec.md)；产品设计：[web-console-design.md](web-console-design.md)；架构现状：[architecture.md](architecture.md)。
> 本记录**只写已发生的证据**：自动化能证明的写「测试数字 / 命令输出」，未执行的一律写「待人工 + 原因 + 可执行步骤」，**绝不把待人工写成通过**。
> 收口基线：T8 收口 `669a6f4`；T9 收口提交 `b0fd028`（代码/测试）+ `4a3fd9f`（文档/验收记录）。用例 **1036 / 1035 pass / 1 skip / 0 fail（78 个测试文件）**；`npm pack` **154 项 / 278798 B**；`release.mjs --check` PASS（提交前 9 PASS / 2 WARN / 1 SKIP；提交后重跑 10 PASS / 1 WARN / 1 SKIP，唯一 WARN = CHANGELOG Unreleased 未折段）。
> 过程产物（`t*-plan/dev/review/test.md`、`t9-plan.md`）只在仓库内 `.tmp/m2/reports/`（**不入库**）；本记录引用的权威证据是**测试 + 门禁命令 + 本地提交**。

## 1. 验收矩阵（§6 六行，口径未改）

| # | 验收项 | 证据（测试数字 / 命令输出 / 报告） | 结论 |
| :-- | :--- | :--- | :--- |
| 1 | 启动后托盘图标常驻、无控制台窗口；单击打开 `/settings`；关闭页面服务仍运行；退出后端口/进程释放 | 自动化：`tests/tray-host.test.ts`（16 例，静态契约 + PowerShell 解析）、`tests/tray-host-independent.test.ts`（12 例，dot-source 函数级）、`tests/server-entry.test.ts`（服务入口 `/health` 200 → SIGTERM → 端口可重绑）。手工：见 §2，托盘 **M1–M14 全部「未执行·待人工」**（M1/M2/M6/M7/M9 为图标/页面/菜单/单实例/退出交互，M3–M5 分别对应第 2–4 行，M8/M10/M12–M14 为崩溃重启/日志扫描/预检失败）；本机为代理会话，无桌面、且约束禁止启动托盘 | **部分待人工**（自动化通过；桌面交互项未执行） |
| 2 | 管理页可配置 LLM 的 HTTP 接口、模型、默认思考强度、DPAPI key，并测试连接；保存热生效、重启后仍在；key 不回显/不落明文 | `tests/llm-settings-*.test.ts`（13 个文件：校验 / 视图 / 热应用 / 密钥存储与泄漏 / 连接探测 / profile 渲染 / 竞态 / 独立集）；真实网关接受度未测（§2 R-42） | **部分待人工**（自动化通过；真实网关待人工） |
| 3 | 管理页可配置 OpenViking 源（单源兼容/多源、测试连接、热应用、按 source 重建索引）；非法/重复配置被拒绝 | `tests/sources-settings-*.test.ts`（配置 / 校验 / 视图 / 保存 / 热应用 / 重建 / 独立集）、`tests/web-console-rebuild-http.test.ts`（per-source 失败仍 `200 + ok:false + errors[]`）、`tests/web-console-settings-api.test.ts`（路由契约 + 256KB 上限）；真实 OpenViking 未接（§2 R-43/R-44） | **部分待人工**（自动化通过；真实 OpenViking 待人工） |
| 4 | `/mcp` 可被 DSH streamable-http 接入并调用 `synaptex_search`；stdio 仅内部兼容 | `tests/mcp-http.test.ts`（24 例，真 SDK 客户端）、`tests/mcp-http-service.test.ts`（8 例，真实 `startService`）、`tests/mcp-http-independent.test.ts`（27 例，独立端到端）、`tests/mcp.test.ts`（stdio 契约）；DSH 插件级 cordis 激活未测（§2 R-54） | **部分待人工**（协议/工具面通过；插件级激活待人工） |
| 5 | 全程无需用户 CLI；`npm test` 全过且用例只增；现有 API/MCP/配置/索引行为零回归 | `tests/t7-independent.test.ts`（README 用户命令扫描 0 命中、5 条内部命令、无 `bin`）、`tests/package-surface.test.ts`（8 例，包面/README/已删命令）；`npm test` **1036 项 / 1035 pass / 1 skip / 0 fail**（M2 起点 361 → T8 1019 → 收口 1036，只增不删）；`release.mjs --check` PASS；现存 1 skip 是 T2 的 POSIX `0o600` 权限用例（Windows 不适用） | **通过** |
| 6 | 文档（architecture/plan/README/CHANGELOG/设计）与实现一致；独立审查 PASS、独立测试 PASS | 文档：T9-D 已回填 `architecture.md`（§3/§13/§16.2/§17.4/§18.6/§19/§20）、`development-plan.md` §6.5、`m2-implementation-plan.md`（状态列 / §6 证据列 / 基线注）、`web-console-design.md`（§7/§12）、`m2-phase1-spec.md`（§5 重建口径）、`README.md`、`CHANGELOG.md`（**唯一未做的文档项：R-37 三处行号，见 §7 第 3 项**）；独立审查/独立测试：T1–T8 各自 PASS；**T9 独立审查 PASS_WITH_FINDINGS（F1–F7 已修复核关闭）与独立测试 PASS_WITH_CONCERNS（`t9-test.md`）均已完成** | **通过**（文档一致；R-37 三处行号已登记 §7-3） |

## 2. 手工项（M1–M14 托盘 + 非托盘手工项）

> 状态列只允许「已执行·通过 / 已执行·失败 / **未执行·待人工**」。所有「待人工」给出原因与可执行步骤；可自动化的等价证据另列。
> M1–M14 的步骤/期望取自 `.tmp/m2/reports/t8-plan.md` §13（不入库），结论取自 `.tmp/m2/reports/t8-dev.md` §13。

| # | 步骤 | 期望 | 结论 | 原因 / 可执行步骤 |
| :-- | :--- | :--- | :--- | :--- |
| M1 | 双击 `tray-host\synaptex-tray.vbs` | 托盘图标出现、**无控制台**；单击 → 打开 `http://127.0.0.1:4318/settings` | **未执行·待人工** | 本机为 AI 代理会话，无桌面；且 T8/T9 约束禁止启动托盘。步骤：桌面会话双击 → 看任务栏图标 + `logs/tray.log` 的 `service-ready` 行 + 浏览器是否打开 `/settings` |
| M2 | 关闭浏览器页面；托盘右键退出 | 关闭页面后服务仍运行（`/health` 200）；退出后进程消失、端口可重绑 | **未执行·待人工**（服务侧等价已自动） | 托盘交互需桌面。等价自动化：`tests/server-entry.test.ts`（`/health` 200 → SIGTERM → 端口重绑）；`tests/server-close-apply.test.ts`、`tests/web-console-service.test.ts`（`/api/shutdown` 202 后端口/锁释放） |
| M3 | 管理页配 LLM → 测试连接 → 保存 → 调 `/api/answer` | 热生效；`config.json`/日志/页面无 key 明文 | **未执行·待人工** | 无真实 LLM key。等价自动化：`tests/llm-settings-hot-apply.test.ts`、`llm-settings-key-leak.test.ts`、`web-console-service.test.ts`（I2 canary 断言磁盘无 key） |
| M4 | 管理页配 OpenViking 源 → 重建索引 → 检索 | 热应用；重建后检索命中新源 | **未执行·待人工** | 无 live OpenViking。等价自动化：`tests/sources-settings-hot-apply.test.ts`、`sources-settings-rebuild.test.ts`（真实写临时 `index.db`）、`web-console-rebuild-http.test.ts` |
| M5 | DSH 以 `streamable-http` 接入 `/mcp` 并调 `synaptex_search` | 工具调用成功、返回 section 指针 | **未执行·待人工** | 无 DSH 客户端环境。等价自动化：`tests/mcp-http.test.ts`（真实 SDK 客户端 initialize/tools/list/tools/call）、`mcp-http-service.test.ts`、`mcp-http-independent.test.ts` |
| M6 | 右键五项菜单逐项点 | 管理页/会话页/复制地址/重启/退出符合预期 | **未执行·待人工** | 无桌面。等价自动化：`tests/tray-host.test.ts`「五项菜单与页面入口齐备」静态锁 |
| M7 | 第二次双击 vbs | 不出现第二个图标；唤起已有实例并打开 `/settings` | **未执行·待人工** | 无桌面。等价自动化：`tests/tray-host-independent.test.ts`（`Global\SynaptexTray` 已存在 → 开页面 + exit 0 的函数级验证） |
| M8 | 任务管理器结束 `node` 进程 | 1s 内感知 → 自动重启；日志 `service-exit-unexpected` + `service-start` | **未执行·待人工** | 需起托盘。等价自动化：`tray-host-independent.test.ts` 的状态机函数级用例（`Running→Restarting→Starting`、退避 1/2/5s、60s 内 ≤3 次） |
| M9 | 退出托盘后查端口与 node 进程 | 端口空、无残留 node | **未执行·待人工**（服务侧等价已自动） | 同 M2。等价自动化：`server-entry.test.ts`（kill 后端口可重绑） |
| M10 | 扫 `tray.log` / `service.err.log` 的 `sk-`/`apiKey`/`Authorization` | 0 命中 | **未执行·待人工** | 未起托盘 → 无运行期日志。等价自动化：`tests/tray-host.test.ts` 锁脚本事件/字段白名单与脱敏；`llm-settings-key-leak.test.ts` 锁服务侧日志无 key |
| M11 | `install.ps1 -Enable` → 注销/重登 → `-Status`/`-Disable` | 自启生效；`-Disable` 后不再自启 | **未执行·待人工**（临时目录等价已执行·通过） | 真实自启需改当前用户启动文件夹并注销重登，属环境变更。等价：T8 用 `-StartupDir .tmp/tests/...` 跑 `-Enable/-Status/-Disable`，26 断言全 PASS；且 `-Disable` 三条件删除守卫有独立用例 |
| M12 | 先 `npm run serve` 占端口，再双击托盘 | 气泡「端口被占用」，不静默换端口 | **未执行·待人工** | 无桌面。等价：`tray-host` 预检 `port-busy` 分支静态锁 + `tray-host-independent.test.ts` 的 `Test-PortFree` 函数级验证 |
| M13 | 缺 `dist/src/server/main.js` 时启动托盘 | 气泡「请先 npm run build」+ exit 1 | **未执行·待人工** | 需临时改名构建产物（破坏性演练，本轮不做）。等价：`no-entry` 分支静态锁 + `Get-ChildExitHint` 函数级验证 |
| M14 | 无 `node` 的 PATH | 气泡「未找到 Node」 | **未执行·待人工** | 改 PATH 有环境风险。等价：`Find-NodeExe` 返回 `$null` → `no-node` 分支，静态/函数级锁 |

**非托盘手工项**（对应 §4 的 8 条 M）：

| # | 项 | 期望 | 结论 | 原因 / 可执行步骤 |
| :-- | :--- | :--- | :--- | :--- |
| R-13 | 真实 DSH boot/释放（T3） | 内嵌 DSH 能进程内 boot 并干净释放 | **已执行·通过（T3 手工，证据 `.tmp/m2/t3-test-dshcheck.txt`）** | 该文件记录 `DSH boot 完成` / `DSH boot/释放: ok` / `agents|llm|tools|systemPrompt: ok`（本地过程产物，不入库） |
| R-42 | 真实 LLM 网关接受度（`/api/settings/llm/test` + 一次真实 `/api/answer`） | 测试连接 200 且 `ok:true`；答案非空、无 key 泄漏 | **未执行·待人工** | 无真实 LLM key/网关。步骤：管理页填真实 baseUrl/model/key → 测试连接 → 保存 → 检索页发一次答案 → 查 `config.json` 无 key |
| R-43 | 真实 OpenViking 对**不存在** kbUri 的响应 | 404 或 200+空数组，且页面如实提示 | **未执行·待人工** | 无 live OpenViking。步骤：填一个不存在的 `viking://` kbUri → 测试连接 → 看 `kbReachable/error` |
| R-44 | 真实 197 docs / 2252 sections 重建墙钟 | 首次 1–2 分钟、二次增量 <1s | **未执行·待人工** | 无 live OpenViking。步骤：接真实 KB → 「重建索引」→ 看 `elapsedMs` 与日志 |
| R-45 | 跨进程 `SQLITE_BUSY`：同一 `dataDir` 双进程同时重建索引 | 不崩溃；409 `EBUSY`（同进程互斥）或可读的 `SQLITE_BUSY` 错误文案 | **未执行·待人工** | 需双进程编排（本机单进程用例已锁同进程互斥）。步骤：两个终端对同一 `dataDir` 同时 `POST /api/index/rebuild`，记录响应码/文案与进程存活；发布前手工观测一次 |
| R-51 | `/settings` 浏览器交互点验（四区块、表单校验、保存/重建提示、409 刷新） | 交互与文案符合设计 | **未执行·待人工** | 无桌面浏览器。等价：`tests/web-console-pages.test.ts`（39 例）、`web-console-settings-api.test.ts`（37 例）、`web-console-e2e-independent.test.ts` 锁 DOM/契约 |
| R-54 | DSH 插件级 cordis 激活（`/mcp` 被 DSH 宿主真正加载） | DSH 会话内可调 `synaptex_search` | **未执行·待人工** | 无 DSH 宿主环境。步骤：在 DSH 配置里加 streamable-http server 指向 `http://127.0.0.1:4318/mcp` → 新会话调工具 |
| R-59 | 托盘 M1–M14 + 浏览器 + 真实 LLM/OpenViking/DSH 整体手工回归 | 全绿 | **未执行·待人工** | 同 M1–M14 的原因（无桌面/无 key/无 live 依赖）；逐条步骤见上表 |

## 3. 门禁原文（2026-12-08，Windows / Node v26.13.1）

```powershell
npm run build                                    # exit 0
npm test                                         # exit 0
# ℹ tests 1036 / ℹ suites 132 / ℹ pass 1035 / ℹ fail 0 / ℹ cancelled 0 / ℹ skipped 1 / ℹ todo 0
node ./node_modules/typescript/bin/tsc --noEmit   # exit 0
node scripts/cli-probe.mjs --self-test            # SELFTEST OK（4 条守卫拒绝用例 + WORKSPACE_ROOT）
node scripts/release.mjs --check --skip-build     # 提交前 exit 0：9 PASS / 2 WARN / 1 SKIP；提交后重跑：10 PASS / 1 WARN / 1 SKIP（唯一 WARN = CHANGELOG Unreleased 未折段）
npm pack --dry-run --json                        # 154 项 / 278798 B；tray-host 命中 0；无 dist/tests、无 .bin/
git status --short                               # 仅 T9 写域（见 §5）
```

`release.mjs --check --skip-build` 的两条 WARN 原文（**不阻塞**，`--strict` 未使用、按既有口径不作门禁）：

```
WARN  CHANGELOG Unreleased 段 —— 仍有 96 条 Unreleased 变更，但 version=0.1.0 已有已发版段 —— 这些变更不会随 0.1.0 发布；正式发布前请 bump 版本并把 Unreleased 折叠为新版本段（不阻塞 --check）
WARN  git 工作区状态 —— dirty：本批 T9 改动未提交（节选改写；原文含 25 项未提交变更清单；里程碑未提交时允许 dry-run；正式发布前需提交或单独审阅（--strict 时 FAIL））
```

补充事实：

* 用例演进（只增不删）：361（M1.4）→ 479（T3）→ 753（T4）→ 915（T5）→ 974（T6）→ 992（T7）→ 1019（T8）→ **1036（T9）**；1 skip 恒为 T2 的 POSIX `0o600` 权限用例。
* **CI 覆盖边界（R-46）**：CI 跑在 Linux Node 24 上——**不跑 DPAPI**（Windows-only，改用 `createMemorySecretStore()` 替身 + `tests/llm-settings-secret-store*.test.ts` 的注入式用例）与**不跑托盘**（`tray-host` 只做静态/解析，缺 `pwsh` 时 `t.skip`）。因此「DPAPI 真机加密」「托盘真机交互」两类结论只能来自 Windows 手工验收（§2 的 M1–M14 / R-59），不能从 CI 绿推断。
* `git diff --check`：干净（无行尾空白错误）。
* 工作区：0 个 `package.json` / 版本号 / `web/**` / `src/settings/**` 改动（写域纪律，见 §5）。

## 4. 残余风险公开清单（24 条 R + 8 条 M + 裁决项）

> 归类依据：`.tmp/m2/reports/t9-plan.md` §5（R-01…R-62 逐条处置，62 条无静默丢弃；**分类按该表实测计数：7 P / 10 D / 12 C / 24 R / 8 M / 1 X = 62 条**，其中 R-30 与 R-36/R-17 交叉；plan §5 原写的「12 D / 7 M / 63 项」为估算，以本表实测为准）。编号沿用 `.tmp/m2/board.md` §5 的 R 编号。
> 「处置」含义：**记残余**＝本次不修、风险已评估并留档；**已闭合**＝复核后确认不再是问题（保留追溯）；**待人工**＝需真实环境/桌面。

### 4.1 记残余（24 条，本次不修）

| # | 内容 | 影响 / 为什么不修 | 后续 |
| :-- | :--- | :--- | :--- |
| R-01 | 单实例锁的并发判定 | `instance-lock` 写域外；已有 100ms 二次确认，并发误判概率低 | 需要时加真实并发注入用例 |
| R-03 | `??` 与 `!== undefined` 在「工厂返回 undefined」时语义不同 | 3 个注入点约定「返回句柄或抛错」，该分支不可达 | 若要支持「关掉」语义需改类型 |
| R-04 | 目录依赖方向（与 R-26 合并） | 复核：`server/federated` 单向委托 `service/federated`，无环 | 新增模块时保持方向 |
| R-05 | `main.ts` 直接运行判定的 symlink/相对路径边缘 | 托盘与 `npm run serve` 都不走该形态 | 若将来支持符号链接安装再处理 |
| R-06 | `close()` 无超时 | 托盘侧以 10s + 强制 kill 兜底；服务侧逐段 try/catch 不抛 | 可在 Phase 2 加总超时 |
| R-07 | 与 R-20/R-30 同组（settings 死导出） | **P1 已处置（2026-12-09）**：`collectFieldErrors`/`SettingsSectionName`/`SourceInput` 已删；`CONFIG_FILE_NAME` 有 `overview.ts` 使用、保留 | 关闭 |
| R-08 | keep-alive / in-flight 请求下的关闭时序 | 需长请求注入；`server-close-apply.test.ts` 已覆盖主干 | 观察真实长答案场景 |
| R-10 | `lock.update()` 失败路径 | 需只读目录注入，Windows 权限语义不稳 | 用 mock fs 补 |
| R-11 | 锁文件被篡改/权限错误 | 同 R-10 | 同上 |
| R-12 | 与 R-03 同处代码 | 同 R-03 | 同上 |
| R-14 | 跨进程硬杀后的残留锁 | 已有单进程陈旧 pid 用例；跨进程需额外进程编排 | 可选 |
| R-15 | `dispose` 超时后底层事务可能继续落盘 | `settings` 写域外 | Phase 2 |
| R-17 | 未知键保留不一致（`answer` 保留、其它丢弃） | 统一契约需改 `src/settings/**` | Phase 2 定契约 |
| R-18 | `saveConfig` 第二写入口（`config.ts:823`） | 仅内部 CLI 用，不进产品面 | 可随 CLI 收敛删除 |
| R-19 | `listBackups()` / `restore()` 命名口径不一致 | 命名问题，行为正确 | 可随手改 |
| R-20 | `collectFieldErrors` / `CONFIG_FILE_NAME` 死导出 | **P1 已处置（2026-12-09）**：`collectFieldErrors`/`SourceInput` 已删；`CONFIG_FILE_NAME` 不是死导出（`overview.ts:22/207` 使用） | 关闭 |
| R-21 | 嵌套 `__proto__` 被 JSON 序列化丢弃 | 安全上是「不写入」，行为可接受 | 文档说明即可 |
| R-24 | DPAPI `keyConfigured` 口径（有值 vs 可解密） | `settings` 写域外 | Phase 2 统一 |
| R-25 | 旧 patch 缺失 + config 落盘失败的回滚窗口 | 极小概率；已有备份/原子写兜底 | 可加补偿事务 |
| R-26 | 与 R-04 合并（分层无环） | 同 R-04 | — |
| R-28 | 10s 超时的真实墙钟用例会拖慢 CI | 常量断言已存在；真实墙钟 +10s 不划算 | 需要时用 fake timer |
| R-34 | `sources[i]` 未知字段静默丢弃 | `sources-validate` 写域外 | Phase 2 统一未知键策略 |
| R-55 | CLI（`search`/`answer`/`mcp`）第二套装配序列 | **D-T9-2 裁决：记残余** —— 不 listen / 不取单实例锁 / 不装路由 / 不进产品面；收敛需先提「渲染运行时 profile」共享步 | Phase 2 |
| R-57 | CI（Linux）未在 GitHub Actions 真跑 | 需 push 后观察；`ci.yml` 已就绪 | 推送后看首跑 |

### 4.2 部分闭合 / 待裁决（保留追溯）

| # | 内容 | 现状 |
| :-- | :--- | :--- |
| R-29 | 空白与 JSDoc 行 | 空白部分**已闭合**（`architecture.md` 无行尾空白、`git diff --check` 干净）；`src/settings/llm-profile.ts` 的 JSDoc 与 `export function` 同行属 `src/settings/**` → **记残余** |
| R-36 | `sources` 校验的 8 处分支 | 7 处已被 T4 独立测试覆盖（`tests/sources-settings-independent.test.ts`），剩 `openviking.<未知键>` 与 R-17 同源 → **并入 R-17** |
| R-30 | `LlmKeyManager.state()` 返回**明文 key** | **P1 核实（2026-12-09）：该函数不存在**（`llm-key.ts` 仅 `source/sync/preview/clear/current`；`HotApply.state()` 是无关接口且有用例）→ **无需删除、本项关闭**。同组死导出 `collectFieldErrors`/`SettingsSectionName`/`SourceInput` 已由 P1 删除；`supportsReasoning` 有 3 处测试引用、`CONFIG_FILE_NAME` 有使用，保留 |

### 4.3 手工验收（8 条 M：R-13 已执行·通过，其余 7 条待人工）

| # | 项 | 处置 |
| :-- | :--- | :--- |
| R-13 | 真实 DSH boot/释放 | **已执行·通过（T3 手工证据）** |
| R-42 | 真实 LLM 网关 | 待人工 |
| R-43 | 真实 OpenViking 不存在 kbUri | 待人工 |
| R-44 | 真实 197 docs 重建墙钟 | 待人工 |
| R-45 | 跨进程 `SQLITE_BUSY`（同一 `dataDir` 双进程同时重建索引） | 待人工：需双进程编排，本机未做。步骤：两个终端对同一 `dataDir` 同时发 `POST /api/index/rebuild`，观测 409 `EBUSY`（同进程互斥已锁）与跨进程 `SQLITE_BUSY`/500 的文案与**不崩溃**行为；映射逻辑见 `src/settings/sources.ts` 的 `rebuildInFlight` + `src/index/store.ts` 的 `busy_timeout`；发布前手工观测一次即可（不改代码） |
| R-51 | `/settings` 浏览器点验 | 待人工 |
| R-54 | DSH 插件级 cordis 激活 | 待人工 |
| R-59 | 托盘 M1–M14 + 浏览器 + 真实环境整体回归 | 待人工 |

### 4.4 文档型处置（10 条 D：9 条已回填 + 1 条未回填）与已闭合（12 条 C）摘要

* **D（已回填 9 条）**：R-16（`architecture.md` §16.2 新增「userinfo 判断只有两处、改规则须两处同步」）、R-35（`sections` getter 让 answer 开关同次热应用翻转，`architecture.md` §16.3 原已落盘）、R-40（重建失败口径已在 `m2-phase1-spec.md` 改为：HTTP **200 + `ok:false` + `errors[]`**；500 仅 `EINDEX`、409 仅 `EBUSY`；失败不 prune；内部 CLI 退出码 1）、R-46（本记录 §3 新增「CI 覆盖边界：Linux 不跑 DPAPI/托盘」）、R-52（`/mcp` `-32603` 防御分支，`architecture.md` §18.6 M8）、R-56（`web-console-design.md` §12 覆盖 T7/T8）、R-58（`dsh-check` 仅内部命令，§12.4 第 6 条）、R-61（`tray-host/` 不随 npm 包发布）、R-62（`t8-dev.md` 例数笔误）。
* **D（未回填 1 条）**：**R-37** —— `architecture.md` 三处过期行号修正未做，登记在 §7 第 3 项（不在 T9 已授权写域内逐条重核成本高）。
* **C（已闭合，保留追溯）**：R-02、R-09、R-22、R-23、R-27、R-31、R-32、R-33、R-36（7/8 分支）、R-39、R-47、R-29（空白部分）。

## 5. 范围与未发布说明

* **无 npm publish**：`release.mjs` 只做检查，`prepublishOnly` 复用同一检查但不 publish；内网 registry 地址/凭据缺失，发布须人工在具备凭据的环境执行。
* **版本号未变**：仍 `0.1.0`；CHANGELOG `## Unreleased` 未折段（release check 第 1 条 WARN 即此）。
* **未 push**：全部为本地提交（见 §6）；CI 未在 GitHub Actions 真跑（R-57）。
* **未 `npm install`**：零新增依赖。
* **发布物边界（R-61 定稿）**：`tray-host/` **不随 npm 包发布**（`package.json#files` 8 项与 `release.mjs` 7 项白名单均不含；`npm pack` 154 项里 0 个 `tray-host/` 文件），随仓库使用。
* **Phase 1 范围**：T1–T8 交付；**Phase 2 已开工（2026-12-09）**：P1 死导出清理完成（R-30 已核实不存在），记忆查询开关/索引高级操作/日志与备份导出待做；**Phase 3 未做**（`/sessions` 内容，数据源 A）。
* **写域纪律**：本批只改 `docs/**`（+ T9-A/B 的 `src/**`/`tests/**`，见 `.tmp/m2/reports/t9-dev.md`）；未改 `package.json`、版本号、`web/**`、`src/settings/**`、`docs/m2-progress.md`。

## 6. 证据索引

**本地提交（未 push；T1–T8）**

```text
3eb0722 feat(T8): native Windows tray host for the single service process
f93bc70 feat(T7): migrate product surface to tray/web/mcp and drop user CLI
08845ed feat(T6): streamable HTTP MCP endpoint with in-process tools
2443ff5 feat(T5): web console with service status, LLM/source settings and CSRF
314b414 fix(T4): harden index handle lifecycle and corrupt-db surfacing
4e65dff feat(T4): OpenViking source settings, probe and per-source index rebuild
543acfd feat(T3): LLM settings with runtime DSH profile, DPAPI key and hot apply
3aa6b0c feat(T2): settings service with atomic write, backups and hot-apply
c23f94f feat(T1): single-process service composition + server split
```

T9 的改动由 Lead 收口时统一提交（本记录落盘时未提交）。

**过程报告（`.tmp/m2/reports/`，本地、不入库）**

| 阶段 | 报告 |
| :--- | :--- |
| 方案 | `t1-plan.md` … `t8-plan.md`、`t9-plan.md`（T9 文件级方案） |
| 开发 | `t1-dev.md` … `t8-dev.md`、`t9-dev.md`（T9-A/B/C/D1/D2 逐段） |
| 审查 | `t1-review.md` … `t8-review.md`（T9 审查属 T9-F，未执行） |
| 测试 | `t1-test.md` … `t8-test.md`（T9 测试属 T9-F，未执行） |
| 手工证据 | `t3-test-dshcheck.txt`（真实 DSH boot/释放） |

**测试与命令**：`npm test`（78 个文件 / 1036 项）、`tests/package-surface.test.ts`、`tests/t7-independent.test.ts`、`tests/tray-host*.test.ts`、`tests/service-corrupt-index.test.ts`、`tests/web-console-rebuild-http.test.ts` 等（完整清单见各测试文件本身与 `docs/architecture.md` §8 模块地图）。

## 7. 已知待办（Phase 1 收口后）

| # | 项 | 归属 |
| :-- | :--- | :--- |
| 1 | T9 独立审查 + 独立测试（`t9-review.md` PASS_WITH_FINDINGS、F1–F7 已修复核关闭；`t9-test.md` PASS_WITH_CONCERNS，含 3 例补测）— 已完成 | T9-F |
| 2 | 上述 **7 条待人工**（R-42/R-43/R-44/**R-45**/R-51/R-54/R-59）在具备桌面/key/live 依赖的环境执行并回填本记录 §2；R-13 已有 T3 手工证据 | Phase 1 人工验收 |
| 3 | R-37：`docs/architecture.md` 三处过期行号（`771-777` / `167-169` / `160-163`） | 文档（T9 未做，登记） |
| 4 | `docs/m2-phase1-spec.md` 的状态/数字回填（361 → 当前）与 §11 风险段（**:150 的 R-40 重建口径已在 T9 返修中改为已交付契约**） | 文档（T9 未做，登记） |
| 5 | R-57：push 后观察 CI 首跑 | 发布 |
| 6 | R-30/R-07/R-20：**已完成（P1，2026-12-09）** — `state()` 已核实不存在；`collectFieldErrors`/`SettingsSectionName`/`SourceInput` 已删；`CONFIG_FILE_NAME`/`supportsReasoning` 保留（有使用/测试） | Phase 2 首项 |
