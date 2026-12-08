# Synaptex M2 Phase 1 进度与交接（2026-12-08 · T5 完成）

> 本文是 **M2 Phase 1 的交接快照**：记录已完成任务、当前门禁、遗留项与下一步的确切入口。
> 需求/限制/决策的唯一来源仍是 [m2-implementation-plan.md](m2-implementation-plan.md) §0；实现规格见 [m2-phase1-spec.md](m2-phase1-spec.md)。本文**不修改需求**，只记录进度与证据。

## 1. 一句话状态

**T1–T5 已完成、独立审查 + 独立测试 + 本地提交；T6–T9 未开始。** 下一步从 T6（HTTP MCP）开始，先方案细化再开发。

| # | 任务 | 状态 | 提交 |
| :-- | :--- | :--- | :--- |
| T1 | 服务骨架与启动重构（`startService` 单装配路径、`http.ts` → `server/**`） | **DONE** | `c23f94f` |
| T2 | Settings 服务（唯一校验入口、备份/原子写、热应用事务、diff） | **DONE** | `3aa6b0c` |
| T3 | LLM 设置（运行时 DSH profile、DPAPI key、思考强度、测试连接、热应用） | **DONE** | `543acfd` |
| T4 | OpenViking 源配置（单/多源、校验、测试连接、热应用、按 source 重建索引） | **DONE** | `4e65dff` + `314b414` |
| T5 | Web 控制台（`/settings`、`/sessions`、10 条 API、CSRF、静态服务） | **DONE** | `2443ff5` |
| T6 | HTTP MCP（`/mcp` Streamable HTTP） | 未开始 | — |
| T7 | 无 CLI 迁移 | 未开始 | — |
| T8 | 原生 Windows 托盘宿主 | 未开始 | — |
| T9 | 回归/安全/文档/收口 | 未开始 | — |

## 2. 当前门禁基线（2026-12-08，本机 Windows / Node v26.13.1）

```powershell
npm run build                              # exit 0
npm test                                   # 915 tests / 914 pass / 1 skip / 0 fail
node ./node_modules/typescript/bin/tsc --noEmit   # exit 0
node scripts/cli-probe.mjs --self-test     # SELFTEST OK
git diff --check                           # 干净
```

* 用例起点 361（M1.4 收口）→ T4 收口 753 → **当前 915**（T5 开发 +106、独立测试 +56：F3/F4 缺口 5 例 + 独立端到端 51 例），只增不删；1 skip 是 T2 的 POSIX `0o600` 权限用例（Windows 跳过）。
* `node scripts/release.mjs --check --skip-build` 在 T4 收口时 PASS（2 WARN）；T5 只新增 `web/` 文件（`files` 已含 `web`），**T9 再复跑**并记录。
* 未提交/未 push/未改版本号/未 `npm install`；测试临时文件只落 `<repo>/.tmp/`。

## 3. T1–T5 交付结构（下一个会话需要知道的）

```text
src/
├─ server/        HTTP：createHttpServer / router / request / respond / log / static / types
│  │              控制台：console-types / api-errors / csrf / overview / routes-settings / routes-console
│  └─ main.ts     进程入口（node dist/src/server/main.js；env SYNAPTEX_HOME/SYNAPTEX_PORT）
├─ service/       单进程装配：startService / instance-lock / assemble / index-store / signals / endpoint
├─ settings/      配置：config-store(原子写/备份) / validate(单校验入口) / diff / hot-apply
│                 service(门面) / llm-*(目录/密钥/profile/测试/门面) / sources*(校验/门面)
├─ answer/        DshAnswerer(reasoningEffort/dshHome/profileDir) / CitationVerifier(惰性 key)
├─ index/build.ts rebuildIndexForSources（逐 source 构建/聚合/prune 的唯一实现）
└─ kb/openviking  createOpenVikingClient（唯一 client 构造点）+ probeOpenVikingSource
web/              index.html（检索）/ settings.html / sessions.html / console.css / console.js
profiles/synaptex/ package.json + cordis.yml（**只是复制种子**；cordis.patch.yml 由运行时渲染器生成）
```

关键契约（T6 直接对接）：

* `startService(options)` → `ServiceHandle { url, host, port, dataDir, server, index, sources, llm, settings, close() }`；`close()` 幂等不抛，顺序 HTTP → settings 排水 → answer/DSH → index → memoryTools → 锁。
* `createHttpServer({ runtime })`：运行期模式每个请求取 `runtime.current()` 快照（快照里 gateway 已预包）；静态模式行为不变。`HttpServerOptions.console?` 缺省 = 控制台 API 一律 503。
* 路由分发顺序（`src/server/router.ts`）：既有 `/api/*`/`/health` → 控制台 API（`/api/settings/*`、`/api/index/rebuild`、`/api/settings/overview`、`/api/sessions`、`/api/shutdown`）→ 页面/静态（`web/`）→ 404。**`/mcp` 目前落到 404**，T6 必须在静态分发之前插入。
* 写接口三条件（仅新控制台路由）：`Content-Type: application/json`、`X-Synaptex-Request: 1`、`Origin` 缺省或同端口回环（127.0.0.1/localhost/[::1]）；既有 3 个 POST（search/answer/feedback）不经过该守卫。
* 错误映射（控制台路由）：`EINVALID→400`、`ECONFLICT/EBUSY→409`、`EMETHOD→405`、`ETOOLARGE→413`、`EFORBIDDEN→403`、`EUNAVAILABLE→503`、其余 500；未知错误固定 `internal server error`+`EINTERNAL`。
* 配置写入只经 `SettingsService.apply(patch, { reason, expectedDigest, hooks })`；LLM 门面 `view/save/clearKey/test`；源门面 `view/save/test/rebuild`。

## 4. 文档同步情况

* `docs/architecture.md` 已按 T1–T5 更新：§3.2.1 装配结构、§8 模块地图、**§15 LLM/DSH 接线**、**§16 OpenViking 源配置（§16.5 T5 契约表）**、**§17 Web 控制台与 HTTP API**（17.1–17.6）。
* `docs/web-console-design.md` 已加 §12 实现状态与头部状态行。
* **尚未回填**：`development-plan.md`、`README.md`、`CHANGELOG.md`（T9 统一做；`development-plan.md:368` 的「记忆查询开关」仍误列入 M2 范围，T9 按 plan §0 F11/N1 改为 Phase 2）。

## 5. 遗留项（按承接任务分配）

### 5.1 T6 前需要知道的边界

* `/mcp` 未实现：`src/server/router.ts` 的静态分发对 `/mcp` 返回 404；T6 的路由必须插在控制台/静态分发**之前**。
* T6 写域缺口：plan §3 只写 `src/mcp-http/**`、`src/mcp.ts`、`tests/mcp-http*.test.ts`；实际还需要 `src/server/router.ts`（挂路由）与 `src/server/types.ts`/`src/service/service.ts`（把 gateway/answer 传进 MCP HTTP）。**T6 开工前由 Lead 明确扩写域**，不得越界。
* 静态服务：不做 `realpath`；`web/` 只放仓库提交的普通文件；扩展名白名单**不含 `.json`**（F2 收口）；`/settings`、`/sessions` 有 CSP，`/` 不加。
* `web/console.js` 无浏览器自动化测试（仓库零前端依赖）：已静态扫描 + DOM id 交叉核对 + `node --check`；`/settings` 交互需 T8/T9 手工点验。
* **F-T1（Important，非 T5 引入，T9 修）**：运行期 `index.db` 损坏时，任意请求会在 `runtime.current()`（`src/server/http.ts:28` → `src/service/service.ts:401` 的 `index.current()`）抛未捕获 `ERR_SQLITE_ERROR`，进程崩溃而不是 500/降级；`startService` 启动期 `index.current()?.counts()`（`service.ts:414`）同样未包。T4 的 `view()` 降级只在服务层可达，HTTP 层不可达（独立测试已用记录式视图验证 T5 透传）。T9 需在快照/启动统计处兜底并补真实用例。
* 任务板 §4 的 G-01/G-02/G-03 状态过期（实际已由 T1/T7 落地），T7/T9 统一收口；board §6.6-A 的静态白名单文本仍含 `.json`，T9 更正（`.tmp` 不入库）。

### 5.2 明确登记为残余风险（不阻塞）

| 来源 | 项 | 处置建议 |
| :-- | :-- | :--- |
| T1 审查 | 锁 `update()` 无归属复核、pid 复用误判 | T9 安全用例或残余风险说明 |
| T1 审查 | `close()` 无超时（在途长请求） | T8/T9 评估 |
| T1 审查 | `server/**` ↔ `service/**` 目录级依赖 | T9 架构审查确认无环 |
| T1 测试 | keep-alive/in-flight 下的 close、跨进程硬杀残留锁 | T9 补测或登记 |
| T2 测试 | `config()` 未知键保留不一致（`answer` 保留、其它段丢弃） | T9 统一契约 |
| T2 测试 | `saveConfig` 仍是原子写的第二个入口（init/内部命令） | T9 评估收敛 |
| T2 测试 | `listBackups()` 与 `restore()` 命名口径不一致 | T9 |
| T3 测试 | 解密失败仍显示 `keyConfigured=true`；`has()` 静默吞错 | T9 |
| T3 测试 | `icacls` 未实现（DPAPI 用户绑定是主防线） | 记录即可 |
| T4 审查 | `checkDsh` 与 CLI `check` 保留第二份 health 探针 | T7 处理 |
| T5 测试 | **F-T1** 损坏 `index.db` 时任意请求崩溃（见 §5.1） | T9 修 + 真实用例 |
| T5 测试 | dev 5 处弱断言（`tests/web-console-pages.test.ts:204/216` 被 URL 归一化、`:254/259` 盘符由 `.ini` 白名单兜住、`tests/http-csrf.test.ts:355-421` 只锁状态码）；独立 E2E 已用原始 socket 补足 | T9 评估是否改写 |
| T5 测试 | 覆盖缺口：per-source 重建失败 200、256KB 只在 llm 路由测、`/mcp` 404 未锁 | T9 补测 |
| 全局 | **真实 LLM 网关**对 `openai-completions` 的接受度未验证（R1） | spec §10.2 手工验收：保存 → 测试连接 → 发一次真实 answer |
| 全局 | 真实 OpenViking 404/200+[] 行为、197 docs 重建墙钟、跨进程 `SQLITE_BUSY` | 发布前手工观测 |
| 全局 | Windows 托盘/UI 交互、浏览器页面点验（无自动化） | T8/T9 手工验收清单 |

### 5.3 已知缺口（低优先）

* `tests/sources-settings-probe.test.ts` 的 P13 是近空转用例（响应体从不进 error）→ T9 改写。
* T3 的 `dsh-check` 已改用运行时 profile，但真实 DSH boot 只在手工 `dsh-check` 验证过；CI（Linux）不跑 DPAPI/托盘。
* T5 未做前端构建链/资源指纹（`cache-control: no-store`）；日志在线查看/导出属 Phase 2。

## 6. 下一个会话怎么接着做

1. **T6 开工前**：读 `docs/m2-implementation-plan.md` §0 + §3 T6 行 + F8、`docs/web-console-design.md` §6（MCP 接口，`:203-211`）、`docs/architecture.md` §7.2（stdio MCP 契约）与 §17（路由顺序）；派「方案细化」产出 `.tmp/m2/reports/t6-plan.md`（文件清单/传输契约/会话生命周期/测试方案），**先定写域扩展**（router/types/service 接线）。
2. T6 固定流程：方案 → 开发（只改本任务写域，自跑 build/test/tsc/probe）→ 独立只读审查 → 返修/复核 → 独立测试 → Lead 验收 → 本地提交 → 更新 `docs/architecture.md` 对应章节。
3. 之后 T7（无 CLI 迁移，先裁决 G-03 的 CI/scripts 写域）→ T8（托盘，spec §8）→ T9（全量回归/安全/文档/发布检查/Phase 1 验收记录）。
4. 每任务门禁与纪律：`npm run build`/`npm test`/`tsc --noEmit`/`cli-probe --self-test`；用例只增；测试临时文件只落 `.tmp/`；不 push、不改版本号。

## 7. 提交记录（本地，未 push）

```text
2443ff5 feat(T5): web console with service status, LLM/source settings and CSRF
40c9cab docs: add M2 Phase 1 progress and handoff snapshot (T1-T4 done, paused before T5)
314b414 fix(T4): harden index handle lifecycle and corrupt-db surfacing
4e65dff feat(T4): OpenViking source settings, probe and per-source index rebuild
543acfd feat(T3): LLM settings with runtime DSH profile, DPAPI key and hot apply
3aa6b0c feat(T2): settings service with atomic write, backups and hot-apply
c23f94f feat(T1): single-process service composition + server split
```

基线（M2 开工前）：`65260d3`（文档）；代码基线 `1755aa4`/`21323ad`。
