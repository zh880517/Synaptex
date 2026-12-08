# Synaptex M2 Phase 1 进度与交接（2026-12-08 · T6 完成）

> 本文是 **M2 Phase 1 的交接快照**：记录已完成任务、当前门禁、遗留项与下一步的确切入口。
> 需求/限制/决策的唯一来源仍是 [m2-implementation-plan.md](m2-implementation-plan.md) §0；实现规格见 [m2-phase1-spec.md](m2-phase1-spec.md)。本文**不修改需求**，只记录进度与证据。

## 1. 一句话状态

**T1–T6 已完成、独立审查 + 独立测试 + 本地提交；T7–T9 未开始。** 下一步从 T7（无 CLI 迁移）开始，先方案细化再开发。

| # | 任务 | 状态 | 提交 |
| :-- | :--- | :--- | :--- |
| T1 | 服务骨架与启动重构（`startService` 单装配路径、`http.ts` → `server/**`） | **DONE** | `c23f94f` |
| T2 | Settings 服务（唯一校验入口、备份/原子写、热应用事务、diff） | **DONE** | `3aa6b0c` |
| T3 | LLM 设置（运行时 DSH profile、DPAPI key、思考强度、测试连接、热应用） | **DONE** | `543acfd` |
| T4 | OpenViking 源配置（单/多源、校验、测试连接、热应用、按 source 重建索引） | **DONE** | `4e65dff` + `314b414` |
| T5 | Web 控制台（`/settings`、`/sessions`、10 条 API、CSRF、静态服务） | **DONE** | `2443ff5` |
| T6 | HTTP MCP（`/mcp` Streamable HTTP、无状态、进程内工具） | **DONE** | `08845ed` |
| T7 | 无 CLI 迁移 | 未开始 | — |
| T8 | 原生 Windows 托盘宿主 | 未开始 | — |
| T9 | 回归/安全/文档/收口 | 未开始 | — |

## 2. 当前门禁基线（2026-12-08，本机 Windows / Node v26.13.1）

```powershell
npm run build                              # exit 0
npm test                                   # 974 tests / 973 pass / 1 skip / 0 fail
node ./node_modules/typescript/bin/tsc --noEmit   # exit 0
node scripts/cli-probe.mjs --self-test     # SELFTEST OK
git diff --check                           # 干净
```

* 用例起点 361（M1.4 收口）→ T4 收口 753 → T5 收口 915 → **当前 974**（T6：开发 +24、独立测试 +27，另含此前 T5 增量为历史）；只增不删；1 skip 是 T2 的 POSIX `0o600` 权限用例（Windows 跳过）。
* `node scripts/release.mjs --check --skip-build` 在 T4 收口时 PASS（2 WARN）；T5/T6 未改打包面，**T9 复跑**。
* 未提交/未 push/未改版本号/未 `npm install`；测试临时文件只落 `<repo>/.tmp/`。

## 3. T1–T6 交付结构（下一个会话需要知道的）

```text
src/
├─ server/        HTTP：createHttpServer / router / request / respond / log / static / types
│  │              控制台：console-types / api-errors / csrf / overview / routes-settings / routes-console
│  └─ main.ts     进程入口（node dist/src/server/main.js；env SYNAPTEX_HOME/SYNAPTEX_PORT）
├─ mcp-http/      /mcp：transport（唯一 SDK 传输耦合点）/ handler / index（barrel）
├─ service/       单进程装配：startService / instance-lock / assemble / index-store / signals / endpoint
├─ settings/      配置：config-store(原子写/备份) / validate(单校验入口) / diff / hot-apply
│                 service(门面) / llm-*(目录/密钥/profile/测试/门面) / sources*(校验/门面)
├─ answer/        DshAnswerer(reasoningEffort/dshHome/profileDir) / CitationVerifier(惰性 key)
├─ index/build.ts rebuildIndexForSources（逐 source 构建/聚合/prune 的唯一实现）
└─ kb/openviking  createOpenVikingClient（唯一 client 构造点）+ probeOpenVikingSource
web/              index.html（检索）/ settings.html / sessions.html / console.css / console.js
profiles/synaptex/ package.json + cordis.yml（**只是复制种子**；cordis.patch.yml 由运行时渲染器生成）
```

关键契约（T7 直接对接）：

* `startService(options)` → `ServiceHandle { url, host, port, dataDir, server, index, sources, llm, settings, close() }`；`close()` 幂等不抛，顺序 HTTP → settings 排水 → answer/DSH → index → memoryTools → 锁。
* HTTP 路由顺序（`src/server/router.ts`）：既有 `/api/*`/`/health` → **`/mcp`（`mcp-http`）** → 控制台 API → 页面/静态 → 404。`/mcp` 只 `POST`，其余 405 + `allow: POST`；无 CSRF（协议端点，DSH 客户端非浏览器）。
* 产品入口 = 托盘（T8）+ Web（`/settings` 为默认页）+ HTTP `/mcp`；`src/cli.ts` 仅内部维护入口（T7 处理 `bin`/README/CI，见 §5.1）。
* 配置写入只经 `SettingsService.apply(patch, { reason, expectedDigest, hooks })`；LLM 门面 `view/save/clearKey/test`；源门面 `view/save/test/rebuild`。
* 错误映射：控制台路由 `EINVALID→400`、`ECONFLICT/EBUSY→409`、`EMETHOD→405`、`ETOOLARGE→413`、`EFORBIDDEN→403`、`EUNAVAILABLE→503`、其余 500；MCP 走 JSON-RPC（SDK 生成）。

## 4. 文档同步情况

* `docs/architecture.md` 已按 T1–T6 更新：§3.2.1 装配结构、§8 模块地图、**§15 LLM/DSH 接线**、**§16 OpenViking 源配置（§16.5 T5 契约表）**、**§17 Web 控制台与 HTTP API**、**§18 MCP Streamable HTTP**（18.1–18.6）。
* `docs/web-console-design.md` 已加 §12 实现状态（T5+T6）与头部状态行。
* **尚未回填**：`development-plan.md`、`README.md`、`CHANGELOG.md`（T9 统一做；`development-plan.md:368` 的「记忆查询开关」仍误列入 M2 范围，T9 按 plan §0 F11/N1 改为 Phase 2）。

## 5. 遗留项（按承接任务分配）

### 5.1 T7 前需要知道的边界与已裁决

* **G-03 已裁决（2026-12-08）**：T7 保留 `src/cli.ts` 为**内部维护入口**（`dist/src/cli.js` 产物仍在，满足 `scripts/release.mjs` 的打包断言），删除用户可见 `bin` 与 README 用户命令；T7 写域扩展为 `src/cli.ts`、`package.json`、`README.md`、`docs/architecture.md`、`tests/*`、`.github/workflows/ci.yml`（安装冒烟改断言 `dist/src/server/main.js` + `/health`）、`scripts/cli-probe.mjs`/`scripts/release.mjs`（若必要）、`AGENTS.md`。不得让旧 CLI 成为第二套启动/装配。
* **迁移表**：按 `docs/web-console-design.md` §7 逐条处理 `init/index/check/search/answer/start/mcp/dsh-check`；spec §9 要求用户入口只剩托盘 + Web + `/mcp`，stdio 仅内部兼容，内部维护命令不得出现在用户文档。
* **现有耦合**（T7 必须逐条处理，不得破坏门禁）：
  * `scripts/cli-probe.mjs` 以 `dist/src/cli.js search` 的失败路径为探针（exit 2 + stderr 文案）→ 若保留内部 `search`，探针可续用；若删/改，需同步脚本并说明等价覆盖；
  * `.github/workflows/ci.yml` 安装冒烟断言 `node_modules/.bin/synaptex`、`--help`、`init` → 删 `bin` 后必须改（G-03 授权写域）；
  * `scripts/release.mjs` 打包必需项含 `dist/src/cli.js`；`tests/cli.test.ts` 走 `dist/src/cli.js`；
  * `tests/helpers/tmp.ts` 的 `PACKAGE_NAME='@synaptex/cli'` 用于定位仓库根 → **不改包名**（G-10）。
* **T6 遗留**：`/mcp` 的 500 `-32603` 兜底分支无 CI 用例（审查用只读注入探针验证，属防御分支）；DSH 插件级 cordis 激活需按 spec §10.2-5 手工验收（T9 手工清单）。
* **T5 遗留**：**F-T1（Important，非 T5 引入，T9 修）**——运行期 `index.db` 损坏时任意请求在 `runtime.current()`（`src/server/http.ts:28` → `src/service/service.ts:401` 的 `index.current()`）抛未捕获 `ERR_SQLITE_ERROR`，进程崩溃而非 500/降级；`startService` 启动期 `index.current()?.counts()`（`service.ts:414`）同样未包。T9 需在快照/启动统计处兜底 + 真实损坏库用例。
* **任务板 §4** 的 G-01/G-02 已标「已落地」，G-03 已裁决；`board §6.6-A` 的 `.json` 文本已更正（T9 复核）。

### 5.2 明确登记为残余风险（不阻塞）

| 来源 | 项 | 处置建议 |
| :-- | :-- | :--- |
| T1 审查 | 锁 `update()` 无归属复核、pid 复用误判 | T9 安全用例或残余风险说明 |
| T1 审查 | `close()` 无超时（在途长请求） | T8/T9 评估 |
| T1 审查 | `server/**` ↔ `service/**` 目录级依赖 | T9 架构审查确认无环 |
| T1 测试 | keep-alive/in-flight 下的 close、跨进程硬杀残留锁 | T9 补测或登记 |
| T2 测试 | `config()` 未知键保留不一致（`answer` 保留、其它段丢弃） | T9 统一契约 |
| T2 测试 | `saveConfig` 仍是原子写的第二个入口（init/内部命令） | T7/T9 评估收敛 |
| T2 测试 | `listBackups()` 与 `restore()` 命名口径不一致 | T9 |
| T3 测试 | 解密失败仍显示 `keyConfigured=true`；`has()` 静默吞错 | T9 |
| T3 测试 | `icacls` 未实现（DPAPI 用户绑定是主防线） | 记录即可 |
| T4 审查 | `checkDsh` 与 CLI `check` 保留第二份 health 探针 | T7 处理 |
| T5 测试 | **F-T1** 损坏 `index.db` 时任意请求崩溃（见 §5.1） | T9 修 + 真实用例 |
| T5 测试 | dev 5 处弱断言（`tests/web-console-pages.test.ts:204/216`、`:254/259`、`tests/http-csrf.test.ts:355-421`）；独立 E2E 已补足 | T9 评估是否改写 |
| T5 测试 | 覆盖缺口：per-source 重建失败 200、256KB 只在 llm 路由测 | T9 补测 |
| T6 审查/测试 | dev 5 处弱断言（`tests/mcp-http.test.ts:313-316/381-382/392-393/406-407`、`tests/mcp-http-service.test.ts:207-224`）；独立用例已等价加强 | T9 评估改写 |
| T6 测试 | `500 -32603` 兜底分支无 CI 用例（仅注入探针验证） | T9 评估补测 |
| 全局 | **真实 LLM 网关**对 `openai-completions` 的接受度未验证（R1） | spec §10.2 手工验收：保存 → 测试连接 → 发一次真实 answer |
| 全局 | 真实 OpenViking 404/200+[] 行为、197 docs 重建墙钟、跨进程 `SQLITE_BUSY` | 发布前手工观测 |
| 全局 | Windows 托盘/UI 交互、浏览器页面点验（无自动化）、DSH cordis 插件级激活 | T8/T9 手工验收清单 |

### 5.3 已知缺口（低优先）

* `tests/sources-settings-probe.test.ts` 的 P13 是近空转用例（响应体从不进 error）→ T9 改写。
* T3 的 `dsh-check` 已改用运行时 profile，但真实 DSH boot 只在手工 `dsh-check` 验证过；CI（Linux）不跑 DPAPI/托盘。
* T5/T6 未做前端构建链/资源指纹；日志在线查看/导出属 Phase 2。
* T6 的 E6（真实 index.db 的 expand）已由独立测试补齐（`tests/mcp-http-independent.test.ts`），不再是缺口。

## 6. 下一个会话怎么接着做

1. **T7 开工前**：读 `docs/m2-implementation-plan.md` §0（F9/D9/E9/S5）+ §3 T7 + §6 验收 5、`docs/web-console-design.md` §7（迁移表）+ §10、`docs/m2-phase1-spec.md` §9、`.tmp/m2/board.md` §4-G03 与 §8（T7 开工简报，待任务规划补）。T7 跨 `src/cli.ts`/`package.json`/README/CI/scripts/AGENTS，**先派「方案细化」**产出 `.tmp/m2/reports/t7-plan.md`（逐命令迁移表、bin/README/CI 改法、门禁等价覆盖），再派开发。
2. T7 固定流程：方案 → 开发（只改本任务写域，自跑 build/test/tsc/probe）→ 独立只读审查 → 返修/复核 → 独立测试 → Lead 验收 → 本地提交 → 更新 `docs/architecture.md` 对应章节。
3. 之后 T8（托盘，spec §8；Windows 手工验收）→ T9（全量回归/安全/文档/发布检查/Phase 1 验收记录）。
4. 每任务门禁与纪律：`npm run build`/`npm test`/`tsc --noEmit`/`cli-probe --self-test`；用例只增；测试临时文件只落 `.tmp/`；不 push、不改版本号。

## 7. 提交记录（本地，未 push）

```text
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
