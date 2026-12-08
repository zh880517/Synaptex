# Synaptex M2 Phase 1 进度与交接（2026-12-08 · T8 完成）

> 本文是 **M2 Phase 1 的交接快照**：记录已完成任务、当前门禁、遗留项与下一步的确切入口。
> 需求/限制/决策的唯一来源仍是 [m2-implementation-plan.md](m2-implementation-plan.md) §0；实现规格见 [m2-phase1-spec.md](m2-phase1-spec.md)。本文**不修改需求**，只记录进度与证据。

## 1. 一句话状态

**T1–T8 已完成、独立审查 + 独立测试 + 本地提交；只剩 T9（回归/安全/文档/收口）。** T9 完成后做 Phase 1 验收。

| # | 任务 | 状态 | 提交 |
| :-- | :--- | :--- | :--- |
| T1 | 服务骨架与启动重构（`startService` 单装配路径、`http.ts` → `server/**`） | **DONE** | `c23f94f` |
| T2 | Settings 服务（唯一校验入口、备份/原子写、热应用事务、diff） | **DONE** | `3aa6b0c` |
| T3 | LLM 设置（运行时 DSH profile、DPAPI key、思考强度、测试连接、热应用） | **DONE** | `543acfd` |
| T4 | OpenViking 源配置（单/多源、校验、测试连接、热应用、按 source 重建索引） | **DONE** | `4e65dff` + `314b414` |
| T5 | Web 控制台（`/settings`、`/sessions`、10 条 API、CSRF、静态服务） | **DONE** | `2443ff5` |
| T6 | HTTP MCP（`/mcp` Streamable HTTP、无状态、进程内工具） | **DONE** | `08845ed` |
| T7 | 无 CLI 迁移（删用户 `bin`、CLI 内部化、README/CI/AGENTS 同步） | **DONE** | `f93bc70` |
| T8 | 原生 Windows 托盘宿主（四件套、单实例、退出/重启/崩溃、自启） | **DONE** | `3eb0722` |
| T9 | 回归/安全/文档/收口（含 Phase 1 验收） | 待开工 | — |

## 2. 当前门禁基线（2026-12-08，本机 Windows / Node v26.13.1）

```powershell
npm run build                              # exit 0
npm test                                   # 1019 tests / 1018 pass / 1 skip / 0 fail
node ./node_modules/typescript/bin/tsc --noEmit   # exit 0
node scripts/cli-probe.mjs --self-test     # SELFTEST OK
node scripts/release.mjs --check --skip-build      # PASS（9 PASS / 2 WARN / 1 SKIP）
git diff --check                           # 干净
```

* 用例：361（M1.4）→ T4 753 → T5 915 → T6 974 → T7 992 → **当前 1019**（T8：开发 +15、独立测试 +12）；只增不删；1 skip 是 T2 的 POSIX `0o600` 权限用例。
* `npm pack --dry-run --json`：**154 项 / 274329 B**，含 `dist/src/server/main.js` + `dist/src/cli.js`，无 `.bin`、无 `dist/tests`、**无 `tray-host/`**（D-T8-5：是否纳入发布物 T9 决策）。
* 工作区干净；未 push、未改版本号、未 `npm install`；测试临时文件只落 `<repo>/.tmp/`。

## 3. T1–T8 交付结构

```text
src/
├─ server/         HTTP + 控制台（console-types/api-errors/csrf/overview/routes-settings/routes-console/static）
│  └─ main.ts      唯一服务入口（node dist/src/server/main.js）
├─ mcp-http/       /mcp：transport（唯一 SDK 耦合点）/ handler / index
├─ service/        startService / instance-lock / assemble / index-store / signals / endpoint
├─ settings/       config-store / validate / diff / hot-apply / service / llm-* / sources*
├─ answer/         DshAnswerer / CitationVerifier
├─ index/build.ts  rebuildIndexForSources（唯一逐 source 构建/聚合/prune）
├─ cli.ts          内部维护入口（index/search/answer/mcp/dsh-check；无用户 bin）
└─ kb/openviking   createOpenVikingClient + probeOpenVikingSource
web/               index/settings/sessions + console.css/js
tray-host/         synaptex-tray.ps1（1320 行）/ .vbs / install.ps1 / README（不在 npm 包内）
profiles/synaptex/ 复制种子（cordis.patch.yml 由运行时渲染器生成）
```

契约：产品入口 = 托盘 + Web + `/mcp`；`POST /api/shutdown` 三条件（JSON、`X-Synaptex-Request: 1`、Origin 缺省/同端口回环）；单实例 = `<dataDir>/synaptex.lock`（服务）+ `Global\SynaptexTray`（托盘）；日志 = `<dataDir>/logs/{tray,service.out,service.err}.log`；默认端口 4318、只 bind 回环。

## 4. 文档同步情况

* 已更新：`architecture.md`（§3.1/§8/§15–§20）、`README.md`（托盘/Web/`/mcp` + 内部维护段）、`AGENTS.md`（T7 门禁）、`web-console-design.md` §12（T5+T6）。
* **T9 待回填**：`docs/web-console-design.md`（`:71` 托盘时序旧口径、§12 未覆盖 T7/T8）、`docs/development-plan.md`（`:368` 记忆查询开关改为 Phase 2）、`README.md`/`CHANGELOG.md` 收口数字、`docs/m2-implementation-plan.md` 状态、Phase 1 验收记录（建议 `docs/m2-phase1-acceptance.md`）。

## 5. T9 收口清单（按优先级）

### 5.1 必须修（代码/测试）

* **R-48（Important，T5 发现）**：运行期 `index.db` 损坏时任意请求在 `runtime.current()`（`src/server/http.ts:28` → `src/service/service.ts:401` 的 `index.current()`）抛未捕获 `ERR_SQLITE_ERROR`，进程崩溃而非 500/降级；启动期 `index.current()?.counts()`（`service.ts:414`）同样未包。**T9 必修**：快照/启动统计兜底（`store=undefined` + 一次可见日志）+ 真实损坏库 HTTP 用例（200/降级或 500，不得崩溃）。
* **R-52**：`/mcp` 的 500 `-32603` 兜底分支无 CI 用例（`handler.ts` 防御分支，仅注入探针验证）→ 评估补测或记残余风险。
* **R-53/R-49/R-50**：T6/T5 的弱断言与覆盖缺口（per-source 重建失败 200、256KB 只在 llm 路由测、`/mcp` 404 等）→ 评估补测。
* **R-38**：`src/settings/assemble.ts:34` 的 `buildClientForSource` 死导出 → 清理或证明使用。
* **R-55**：CLI 仍保留第二套对象图构造序列（不 listen/不取锁/不装路由）→ 评估收敛或明确记残余风险（E9 口径）。

### 5.2 文档/收口

* **R-56**：`docs/web-console-design.md:71` 的「当前过渡实现为 `synaptex start`」与 §12 未覆盖 T7/T8 → 回填（含托盘启动链、S1–S6、`/mcp` 已实现）。
* **R-57**：CI（Linux）本机无 bash 未真跑；SIGTERM/端口释放仅脚本级等价验证 → 推送后观察一次并记录。
* **R-58**：`dsh-check` 无页面等价物（仅内部命令）→ 管理页补自检入口或明确记录。
* 文档回填：`development-plan.md`（`:368` 记忆查询开关 → Phase 2；M2 状态）、`README.md`/`CHANGELOG.md`、`docs/m2-implementation-plan.md` 状态、`docs/architecture.md` 收口数字、Phase 1 验收矩阵记录。
* 发布检查：`release.mjs --check`（PASS + WARN 记录）、`npm pack --dry-run`、`git status` 仅预期改动。

### 5.3 安全与手工验收

* 安全：key 不回显/不落明文/不进日志（config/响应/页面/托盘三份日志）、CSRF 三条件、只 bind 回环、无用户目录写入（测试/托盘自启默认关闭）、DPAPI、`Global\` mutex。
* 手工（无法自动化，如实记录）：托盘 M1–M14（图标/单击/五项菜单/无控制台/退出释放/崩溃重启/自启默认关闭）、浏览器 `/settings` 点验、真实 LLM 测试连接与 answer、真实 OpenViking 源测试/重建、DSH cordis 插件激活 `/mcp`。
* **不得**把「待人工」写成通过；Phase 1 验收矩阵逐条给证据与结论。

## 6. T9 怎么接着做

1. 读 `docs/m2-implementation-plan.md` §0/§6、`docs/m2-phase1-spec.md` §10/§11、`.tmp/m2/board.md` §5（R-01…R-58）与 §10（T9 开工简报，待任务规划补）。
2. 先派「方案细化」产出 `.tmp/m2/reports/t9-plan.md`：R-48 修复方案与用例、文档回填清单、验收矩阵映射、分步顺序（先代码修复与测试 → 再文档 → 最后门禁/验收记录）。
3. T9 固定流程：方案 → 开发（R-48 等修复 + 测试）→ 独立只读审查 → 返修/复核 → 独立测试 → 文档回填 → Lead 全量门禁与验收 → 本地提交 T9 → Phase 1 验收记录落 `docs/`。
4. 纪律：不改版本号、不 push、不 `npm install`；测试临时文件只落 `.tmp/`；「待人工」项如实记录。

## 7. 提交记录（本地，未 push）

```text
3eb0722 feat(T8): native Windows tray host for the single service process
fc34755 docs: update M2 Phase 1 progress (T7 done, T8 next)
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
