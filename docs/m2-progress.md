# Synaptex M2 Phase 1 进度与交接（2026-12-08 · T7 完成）

> 本文是 **M2 Phase 1 的交接快照**：记录已完成任务、当前门禁、遗留项与下一步的确切入口。
> 需求/限制/决策的唯一来源仍是 [m2-implementation-plan.md](m2-implementation-plan.md) §0；实现规格见 [m2-phase1-spec.md](m2-phase1-spec.md)。本文**不修改需求**，只记录进度与证据。

## 1. 一句话状态

**T1–T7 已完成、独立审查 + 独立测试 + 本地提交；T8–T9 未开始。** 下一步从 T8（原生 Windows 托盘宿主）开始，先方案细化再开发。

| # | 任务 | 状态 | 提交 |
| :-- | :--- | :--- | :--- |
| T1 | 服务骨架与启动重构（`startService` 单装配路径、`http.ts` → `server/**`） | **DONE** | `c23f94f` |
| T2 | Settings 服务（唯一校验入口、备份/原子写、热应用事务、diff） | **DONE** | `3aa6b0c` |
| T3 | LLM 设置（运行时 DSH profile、DPAPI key、思考强度、测试连接、热应用） | **DONE** | `543acfd` |
| T4 | OpenViking 源配置（单/多源、校验、测试连接、热应用、按 source 重建索引） | **DONE** | `4e65dff` + `314b414` |
| T5 | Web 控制台（`/settings`、`/sessions`、10 条 API、CSRF、静态服务） | **DONE** | `2443ff5` |
| T6 | HTTP MCP（`/mcp` Streamable HTTP、无状态、进程内工具） | **DONE** | `08845ed` |
| T7 | 无 CLI 迁移（删用户 `bin`、CLI 内部化、README/CI/AGENTS 同步） | **DONE** | `f93bc70` |
| T8 | 原生 Windows 托盘宿主 | 未开始 | — |
| T9 | 回归/安全/文档/收口 | 未开始 | — |

## 2. 当前门禁基线（2026-12-08，本机 Windows / Node v26.13.1）

```powershell
npm run build                              # exit 0
npm test                                   # 992 tests / 991 pass / 1 skip / 0 fail
node ./node_modules/typescript/bin/tsc --noEmit   # exit 0
node scripts/cli-probe.mjs --self-test     # SELFTEST OK
node scripts/release.mjs --check --skip-build      # PASS（9 PASS / 2 WARN / 1 SKIP）
git diff --check                           # 干净
```

* 用例起点 361（M1.4 收口）→ T4 753 → T5 915 → T6 974 → **当前 992**（T7：开发 +8、独立测试 +10，另有重命名 1）；只增不删；1 skip 是 T2 的 POSIX `0o600` 权限用例（Windows 跳过）。
* `npm pack --dry-run --json`：**154 项 / 273131 B**，含 `dist/src/server/main.js` + `dist/src/cli.js`，无 `node_modules/.bin`、无 `dist/tests`。
* README 用户命令扫描（含反引号/句中）：**0 命中**；`package.json` 无 `bin`/`scripts.check`/`scripts.start`。
* 未提交/未 push/未改版本号/未 `npm install`；测试临时文件只落 `<repo>/.tmp/`。

## 3. T1–T7 交付结构（下一个会话需要知道的）

```text
src/
├─ server/        HTTP：createHttpServer / router / request / respond / log / static / types
│  │              控制台：console-types / api-errors / csrf / overview / routes-settings / routes-console
│  └─ main.ts     服务入口（node dist/src/server/main.js；唯一启动入口，托盘直接启动它）
├─ mcp-http/      /mcp：transport（唯一 SDK 传输耦合点）/ handler / index（barrel）
├─ service/       单进程装配：startService / instance-lock / assemble / index-store / signals / endpoint
├─ settings/      配置：config-store(原子写/备份) / validate(单校验入口) / diff / hot-apply
│                 service(门面) / llm-*(目录/密钥/profile/测试/门面) / sources*(校验/门面)
├─ answer/        DshAnswerer(reasoningEffort/dshHome/profileDir) / CitationVerifier(惰性 key)
├─ index/build.ts rebuildIndexForSources（逐 source 构建/聚合/prune 的唯一实现）
├─ cli.ts         **内部维护入口**（index/search/answer/mcp/dsh-check；无用户 bin、不出现在用户文档）
└─ kb/openviking  createOpenVikingClient（唯一 client 构造点）+ probeOpenVikingSource
web/              index.html（检索）/ settings.html / sessions.html / console.css / console.js
profiles/synaptex/ package.json + cordis.yml（**只是复制种子**；cordis.patch.yml 由运行时渲染器生成）
```

关键契约（T8 直接对接）：

* 产品入口 = **托盘（T8）** + Web（`/settings` 为默认页；`/sessions` 占位）+ HTTP `/mcp`；`src/server/main.ts` 是唯一服务入口；`src/cli.ts` 仅内部维护。
* `startService(options)` → `ServiceHandle { url, host, port, dataDir, server, index, sources, llm, settings, close() }`；`close()` 幂等不抛：HTTP → settings 排水 → answer/DSH → index → memoryTools → 锁。
* 关闭入口：`POST /api/shutdown`（需三条件：JSON、`X-Synaptex-Request: 1`、Origin 缺省或同端口回环）；托盘退出应先调用它再兜底 kill（spec §8）。
* 端口默认 `4318`，只 bind 回环；单实例由 `<dataDir>/synaptex.lock` 保证（pid 存活检测）；`/health` 就绪。
* 数据目录：`SYNAPTEX_HOME > %APPDATA%\Synaptex > ~/.synaptex`；运行时 DSH profile 在 `<dataDir>/dsh-profile/`；托盘日志规划 `<dataDir>/logs/tray.log`。
* 服务端 `GET /api/settings/overview?probe=1` 可做连通性/状态展示（管理页用）；`/mcp` 只 `POST`、无 CSRF、进程内工具。

## 4. 文档同步情况

* `docs/architecture.md` 已按 T1–T7 更新：§3.1 用户面/内部面、§8 模块地图、§15 LLM/DSH、§16 源配置、§17 Web 控制台、§18 MCP、§19 T7 迁移。
* `README.md` 已重写用户入口（托盘待 T8、Web、`/mcp`）+ 内部维护命令段；`AGENTS.md` 门禁同步；CI 安装冒烟已改。
* **尚未回填**：`docs/web-console-design.md`（`:71` 仍写「当前过渡实现为 `synaptex start`」、§12 未覆盖 T7/T8）、`development-plan.md`、`CHANGELOG.md`；`development-plan.md:368` 的记忆查询开关仍误列 M2（T9 改 Phase 2）。

## 5. 遗留项（按承接任务分配）

### 5.1 T8 前需要知道的边界

* **T8 规格**：`docs/m2-phase1-spec.md` §8（PowerShell 5.1 + WinForms `NotifyIcon`；`synaptex-tray.ps1`/`.vbs`/`install.ps1`/README；`Global\SynaptexTray` 单实例；单击开 `/settings`；右键五项；退出先 `POST /api/shutdown` 再兜底 kill；日志 `<dataDir>/logs/tray.log`；自启默认关闭；只启动/守护一个 Node 进程；无控制台）。`docs/m2-implementation-plan.md` §3 T8 + §6 验收 1；`docs/architecture.md` §19（T7 后的入口形态）。
* **T8 写域**（plan §3）：`tray-host/**`（或 `scripts/tray/**`）、docs/README（spec §9 要求 `files` 如发布托盘则加入 `tray-host/`；`package.json` 改动需先报告）。Windows-only；CI（Linux）不能跑托盘，只能做 PowerShell 语法静态检查；**手工验收清单**必须如实记录（spec §10.2）。
* **T8 依赖**：唯一业务进程 = `node dist/src/server/main.js`；`POST /api/shutdown` 三条件；端口/锁释放；`/health` 轮询；崩溃重启与日志；托盘单实例 mutex。
* **已知风险**：本机 PowerShell 5.1 的 `ProtectedData` 已在 T3 探针验证；NotifyIcon API 在无桌面会话/CI 不可用；VBS 隐藏控制台依赖 `wscript`；托盘点击/右键无法自动化 → 手工验收记录。
* **T9 遗留**（见 §5.2）中的 R-48（损坏 `index.db` 崩溃）仍需 T9 修；T9 还要回填全部文档并跑 release check。

### 5.2 明确登记为残余风险（不阻塞）

| 来源 | 项 | 处置建议 |
| :-- | :-- | :--- |
| T1 审查 | 锁 `update()` 无归属复核、pid 复用误判 | T9 安全用例或残余风险说明 |
| T1 审查 | `close()` 无超时（在途长请求） | T8/T9 评估（托盘退出有兜底 kill） |
| T1 审查 | `server/**` ↔ `service/**` 目录级依赖 | T9 架构审查确认无环 |
| T1 测试 | keep-alive/in-flight 下的 close、跨进程硬杀残留锁 | T9 补测或登记 |
| T2 测试 | `config()` 未知键保留不一致（`answer` 保留、其它段丢弃） | T9 统一契约 |
| T2 测试 | `saveConfig` 仍是原子写的第二个入口（init/内部命令） | T9 评估收敛 |
| T2 测试 | `listBackups()` 与 `restore()` 命名口径不一致 | T9 |
| T3 测试 | 解密失败仍显示 `keyConfigured=true`；`has()` 静默吞错 | T9 |
| T3 测试 | `icacls` 未实现（DPAPI 用户绑定是主防线） | 记录即可 |
| T4 审查 | `checkDsh` 与 CLI `check` 保留第二份 health 探针 | T7 删 `check` 已消除 CLI 侧重复；`checkDsh` 自检见 T9 |
| T5 测试 | **F-T1** 损坏 `index.db` 时任意请求崩溃（`runtime.current()`） | **T9 必修** + 真实用例 |
| T5 测试 | dev 5 处弱断言；独立 E2E 已补足 | T9 评估改写 |
| T5 测试 | 覆盖缺口：per-source 重建失败 200、256KB 只在 llm 路由测 | T9 补测 |
| T6 审查/测试 | dev 5 处弱断言；独立用例已加强 | T9 评估改写 |
| T6 测试 | 500 `-32603` 兜底分支无 CI 用例（仅注入探针） | T9 评估补测 |
| T7 审查/测试 | CLI 仍有第二套对象图构造序列（不 listen/不取锁；board T7-1） | T9 评估收敛或记残余风险 |
| T7 测试 | CI（Linux）本机无 bash，未真跑；SIGTERM/端口释放仅脚本级等价验证 | 推送后观察一次；T9 记录 |
| T7 审查 | `docs/web-console-design.md:71` 仍写「当前过渡实现为 `synaptex start`」、§12 未覆盖 T7/T8 | T9 文档回填 |
| 全局 | **真实 LLM 网关**对 `openai-completions` 的接受度未验证（R1） | spec §10.2 手工验收 |
| 全局 | 真实 OpenViking 404/200+[]、197 docs 重建墙钟、跨进程 `SQLITE_BUSY` | 发布前手工观测 |
| 全局 | Windows 托盘/UI、浏览器页面点验、DSH cordis 插件级激活 | T8/T9 手工验收清单 |

### 5.3 已知缺口（低优先）

* `tests/sources-settings-probe.test.ts` 的 P13 是近空转用例 → T9 改写。
* T3 的 `dsh-check` 已改用运行时 profile，但真实 DSH boot 只在手工验证过；CI（Linux）不跑 DPAPI/托盘。
* `dsh-check` 无页面等价物（design §12.4-4 偏差），仅内部命令；T9 决定是否在管理页补自检入口。
* `.tmp/tests` 有少量历史残留目录（gitignore，不影响门禁）。

## 6. 下一个会话怎么接着做

1. **T8 开工前**：读 `docs/m2-phase1-spec.md` §8 + §10.2、`docs/m2-implementation-plan.md` §3 T8 + §6 验收 1、`docs/web-console-design.md` §2.2/§8、`.tmp/m2/board.md` §9（T8 开工简报，待任务规划补）。T8 跨 `tray-host/**` + 文档 + 可能的 `package.json`（`files`），**先派「方案细化」**产出 `.tmp/m2/reports/t8-plan.md`（脚本结构、单实例/健康/退出/重启、日志脱敏、手工验收清单、PowerShell 语法检查方式），再派开发。
2. T8 固定流程：方案 → 开发（自跑 build/test/tsc/probe；托盘部分做 PowerShell 语法静态检查）→ 独立只读审查 → 返修/复核 → 独立测试（能自动化的：脚本语法、启动/健康/退出/重启、单实例；手工项如实记录）→ Lead 验收 → 本地提交 → 更新文档。
3. T8 之后 T9：全量回归/安全（含 R-48）/文档（含 design T7/T8、development-plan、CHANGELOG）/release check/Phase 1 验收记录。
4. 纪律：用例只增；测试临时文件只落 `.tmp/`；不 push、不改版本号；CI 改动推送后再观察一次。

## 7. 提交记录（本地，未 push）

```text
f93bc70 feat(T7): migrate product surface to tray/web/mcp and drop user CLI
e07e060 docs: update M2 Phase 1 progress (T6 done, T7 next)
08845ed feat(T6): streamable HTTP MCP endpoint with in-process tools
8b110d0 docs: update M2 Phase 1 progress (T5 done, T6 next)
2443ff5 feat(T5): web console with service status, LLM/source settings and CSRF
40c9cab docs: add M2 Phase 1 progress and handoff snapshot (T1-T4 done, paused before T5)
314b414 fix(T4): harden index handle lifecycle and corrupt-db surfacing
4e65dff feat(T4): OpenViking source settings, probe and per-source index rebuild
543acfd feat(T3): LLM settings with runtime DSH profile, DPAPI key and hot apply
3aa6b0c feat(T2): settings service with atomic write, backups and hot-apply
c23f94f feat(T1): single-process service composition + server split
```

基线（M2 开工前）：`65260d3`（文档）；代码基线 `1755aa4`/`21323ad`。
