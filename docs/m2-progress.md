# Synaptex M2 Phase 1 + Phase 2（P1–P4）进度与交接（2026-12-09）

> 本文是 **M2 Phase 1 + Phase 2 首批任务**的交接快照：T1–T9、P1–P4 全部完成、本地提交（未 push）。Phase 1 验收记录见 [m2-phase1-acceptance.md](m2-phase1-acceptance.md)，Phase 2 见 [m2-phase2-acceptance.md](m2-phase2-acceptance.md)。
> 需求/限制/决策的唯一来源仍是 [m2-implementation-plan.md](m2-implementation-plan.md) §0；实现规格见 [m2-phase1-spec.md](m2-phase1-spec.md)。本文只记录进度与证据。

## 1. 一句话状态

**M2 Phase 1 完成；Phase 2 已交付 P1（R-30 清理）、P2（OpenViking 记忆查询开关）、P3（索引重建进度/历史）与 P4（日志与备份导出）**。T1–T9 与 P1–P4 均经独立审查 + 独立测试 + 本地提交；Phase 1 验收矩阵 6 行中 5 行“通过”、4 行含“未执行·待人工”项（托盘桌面交互、真实 LLM 网关、真实 OpenViking、DSH cordis 插件级激活），Phase 2 的手工项（浏览器点击 + 重启 DSH 观察 + 重建进度/日志面板点验）同样待人工，均已如实记录。

| # | 任务 | 状态 | 提交 |
| :-- | :--- | :--- | :--- |
| T1 | 服务骨架与启动重构 | **DONE** | `c23f94f` |
| T2 | Settings 服务（校验/原子写/备份/热应用） | **DONE** | `3aa6b0c` |
| T3 | LLM 设置（运行时 DSH profile、DPAPI、测试连接、热应用） | **DONE** | `543acfd` |
| T4 | OpenViking 源配置（单/多源、校验、测试、热应用、重建） | **DONE** | `4e65dff` + `314b414` |
| T5 | Web 控制台（页面/10 条 API/CSRF/静态服务） | **DONE** | `2443ff5` |
| T6 | HTTP MCP（`/mcp` Streamable HTTP） | **DONE** | `08845ed` |
| T7 | 无 CLI 迁移（CLI 内部化、README/CI/AGENTS） | **DONE** | `f93bc70` |
| T8 | 原生 Windows 托盘宿主 | **DONE** | `3eb0722` |
| T9 | 回归/安全/文档/收口 + Phase 1 验收记录 | **DONE** | `b0fd028` + `4a3fd9f` + `9319f9a` |
| P1 | Phase 2：R-30 死导出清理 + 现码核实 | **DONE** | `b188092` |
| P2 | Phase 2：OpenViking 记忆查询开关（门面/API/装配/页面/文档） | **DONE** | `1532fd8` + 文档提交 |
| P3 | Phase 2：索引重建进度/历史（状态机/历史文件/只读路由/页面轮询/文档） | **DONE** | `ed82c76` + `957fdf3` |
| P4 | Phase 2：日志与备份导出（环形缓冲/只读诊断门面/4 条只读路由/`#logs` 页面/文档） | **DONE** | `6f2e585` + 文档提交 |

## 2. 最终门禁基线（2026-12-09，本机 Windows / Node v26.13.1）

```powershell
npm run build                              # exit 0
npm test                                   # 1445 tests / 1444 pass / 1 skip / 0 fail（95 个测试文件）
node ./node_modules/typescript/bin/tsc --noEmit   # exit 0
node scripts/cli-probe.mjs --self-test     # SELFTEST OK
node scripts/release.mjs --check --skip-build      # 提交前：9 PASS / 2 WARN / 1 SKIP（WARN=CHANGELOG Unreleased + git dirty；SKIP=--skip-build）
git diff --check                           # 干净
```

* 用例：361（M1.4）→ T4 753 → T5 915 → T6 974 → T7 992 → T8 1019 → T9 1036 → P2 1150 → P3 1251 → **P4 1445**（P4 开发 +183、独立测试 +11）；只增不删；1 skip 是 T2 的 POSIX `0o600` 权限用例（Windows 不适用）。
* `npm pack --dry-run --json`：**162 项 / ≈346173 B**（压缩体积随入库的 README/CHANGELOG 文本变化，精确值以命令输出为准），含 `dist/src/server/main.js` + `dist/src/cli.js` + `dist/src/service/{log-buffer,diagnostics}.js`，无 `.bin`、无 `dist/tests`、无 `tray-host/`（R-61）。
* 文档提交后工作区干净；版本仍 `0.1.0`、未 push、未 `npm install`。

## 3. 最终交付结构

```text
src/
├─ server/         HTTP + 控制台（console-types/api-errors/csrf/overview/routes-settings/routes-console/static）
│  └─ main.ts      唯一服务入口（node dist/src/server/main.js）
├─ mcp-http/       /mcp：transport（唯一 SDK 耦合点）/ handler / index
├─ service/        startService / assemble / index-store / instance-lock / signals / endpoint / log-buffer / diagnostics
├─ settings/       config-store / validate / diff / hot-apply / service / llm-* / sources* / rebuild-monitor
├─ answer/         DshAnswerer / CitationVerifier
├─ index/build.ts  rebuildIndexForSources（唯一逐 source 构建/聚合/prune）
├─ cli.ts          内部维护入口（index/search/answer/mcp/dsh-check；无用户 bin）
└─ kb/openviking    createOpenVikingClient + probeOpenVikingSource
web/                index/settings/sessions + console.css/js
tray-host/          synaptex-tray.ps1 / .vbs / install.ps1 / README（不随 npm 包发布）
profiles/synaptex/  复制种子（cordis.patch.yml 由运行时渲染器生成）
docs/               architecture / web-console-design / m2-implementation-plan / m2-phase1-spec / m2-phase1-acceptance / m2-phase2-acceptance / m2-progress
```

## 4. 验收与残余

* **Phase 1 验收矩阵**（`docs/m2-phase1-acceptance.md` §1）：1 托盘（自动化通过、桌面交互待人工）、2 LLM（自动化通过、真实网关待人工）、3 源（自动化通过、真实 OpenViking 待人工）、4 `/mcp`（协议/工具面通过、DSH 插件级待人工）、5 无 CLI/用例只增/零回归（**通过**）、6 文档一致 + 独立审查/测试（**通过**）。
* **残余风险**：验收记录 §4 公开 **62 条**（7P/10D/12C/24R/8M/1X）：24 条 R 残余、8 条手工验收（R-13 已有 T3 证据、其余 7 条待人工）、R-30 已核实不存在（P1，2026-12-09：`llm-key.ts` 无 `state()`）、R-48 已修（损坏 `index.db` 降级不崩）、R-61 托盘不入包、R-55 CLI 第二套装配序列记残余。
* **待人工**（需桌面/key/live 依赖环境）：托盘 M1–M14、真实 LLM 测试连接与 answer、真实 OpenViking 源测试/重建、DSH cordis 插件级 `/mcp` 激活；P2 M1–M4、P3 M5–M9、P4 M10–M15（日志面板/导出/备份/错误隔离）；以及 push 后 CI 首跑（R-57）。
* **Phase 2 进度（2026-12-09）**：P1 死导出清理（`collectFieldErrors`/`SettingsSectionName`/`SourceInput`；R-30 已核实不存在）、P2 记忆查询开关（`plugin.dsh` 四键，采集恒定）、P3 索引重建进度/历史（状态机 + `<dataDir>/index-history.json` + 两条只读 GET + 页面 1s 轮询）、P4 日志与备份导出（环形缓冲 + 只读诊断门面 + 4 条只读 GET + `#logs` 面板）均已完成；**Phase 2 首批 P1–P4 全部收口**；P5 会话页内容（Phase 3）本期不做（Q4）。

## 5. 提交记录（本地，未 push）

```text
6f2e585 feat(P4): read-only log tail, redacted config export and backup download
957fdf3 docs(P3): document rebuild monitor and sync Phase 2 acceptance
ed82c76 feat(P3): index rebuild progress and history with read-only endpoints
1532fd8 feat(P2): OpenViking memory query switch with guarded ovcli.conf writes
b188092 chore(P1): remove zero-consumer settings exports and correct R-30
9319f9a docs(T9): record post-commit release check and final pack size
4a3fd9f docs(T9): add Phase 1 acceptance record and sync documentation
b0fd028 fix(T9): degrade gracefully when index.db is unreadable; extend regression coverage
3eb0722 feat(T8): native Windows tray host for the single service process
669a6f4 docs: update M2 Phase 1 progress (T8 done, T9 left)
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

## 6. 下一步（Phase 2 后续）

1. **P5 Phase 3 会话页**（数据源 A：`retrieval_log`/`feedback`/`stats`）：本期不做，后续评估（Q4）。
2. **手工验收**：P2 的 M1–M4、P3 的 M5–M9、P4 的 M10–M15 待桌面环境执行并回填 `docs/m2-phase2-acceptance.md` §7；Phase 1 的 7 条待人工项同见 `docs/m2-phase1-acceptance.md` §2。
3. **发布收口（M1.4 遗留）**：bump 版本 + 折 CHANGELOG → push 触发 CI 首跑 → 内网 registry 人工 publish。
4. **可选 backlog**：P3 测试卫生 3 处、P3 页面 180s 分支覆盖、P4 配置导入/整包备份回滚、P4 备份下载 realpath 锚、旁路日志进缓冲（R7）。
