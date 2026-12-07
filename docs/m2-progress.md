# Synaptex M2 Phase 1 进度与交接（2026-12-07 暂停点）

> 本文是 **M2 Phase 1 的交接快照**：记录已完成任务、当前门禁、遗留项与下一步的确切入口。
> 需求/限制/决策的唯一来源仍是 [m2-implementation-plan.md](m2-implementation-plan.md) §0；实现规格见 [m2-phase1-spec.md](m2-phase1-spec.md)。本文**不修改需求**，只记录进度与证据。

## 1. 一句话状态

**T1–T4 已完成、独立审查 + 独立测试 + 本地提交；T5–T9 未开始。** 开发在 T4 收口后暂停，剩余工作交下一个会话按任务板继续。

| # | 任务 | 状态 | 提交 |
| :-- | :--- | :--- | :--- |
| T1 | 服务骨架与启动重构（`startService` 单装配路径、`http.ts` → `server/**`） | **DONE** | `c23f94f` |
| T2 | Settings 服务（唯一校验入口、备份/原子写、热应用事务、diff） | **DONE** | `3aa6b0c` |
| T3 | LLM 设置（运行时 DSH profile、DPAPI key、思考强度、测试连接、热应用） | **DONE** | `543acfd` |
| T4 | OpenViking 源配置（单/多源、校验、测试连接、热应用、按 source 重建索引） | **DONE** | `4e65dff` + `314b414` |
| T5 | Web 控制台（`/settings`、`/sessions`、路由、CSRF） | 未开始 | — |
| T6 | HTTP MCP（`/mcp` Streamable HTTP） | 未开始 | — |
| T7 | 无 CLI 迁移 | 未开始 | — |
| T8 | 原生 Windows 托盘宿主 | 未开始 | — |
| T9 | 回归/安全/文档/收口 | 未开始 | — |

## 2. 当前门禁基线（2026-12-07，本机 Windows / Node v26.13.1）

```powershell
npm run build                              # exit 0
npm test                                   # 753 tests / 752 pass / 1 skip / 0 fail
node ./node_modules/typescript/bin/tsc --noEmit   # exit 0
node scripts/cli-probe.mjs --self-test     # SELFTEST OK
git diff --check                           # 干净
```

* 用例起点 361（M1.4 收口）→ 当前 **753**，只增不删；1 skip 是 T2 的 POSIX `0o600` 权限用例（Windows 跳过）。
* `node scripts/release.mjs --check --skip-build` 仍 PASS（2 WARN：CHANGELOG Unreleased 既有条目；工作区含宿主插件文件 `.allowlist`/`.delete-guard`，非仓库内容）。
* 未提交/未 push/未改版本号/未 `npm install`；测试临时文件只落 `<repo>/.tmp/tests`。

## 3. T1–T4 交付结构（下一个会话需要知道的）

```text
src/
├─ server/        HTTP：createHttpServer / router / request / respond / log / static / types
│  └─ main.ts     进程入口（node dist/src/server/main.js；env SYNAPTEX_HOME/SYNAPTEX_PORT）
├─ service/       单进程装配：startService / instance-lock / assemble / index-store / signals / endpoint
├─ settings/      配置：config-store(原子写/备份) / validate(单校验入口) / diff / hot-apply
│                 service(门面) / llm-*(目录/密钥/profile/测试/门面) / sources*(校验/门面)
├─ answer/        DshAnswerer(reasoningEffort/dshHome/profileDir) / CitationVerifier(惰性 key)
├─ index/build.ts rebuildIndexForSources（逐 source 构建/聚合/prune 的唯一实现）
└─ kb/openviking  createOpenVikingClient（唯一 client 构造点）+ probeOpenVikingSource
profiles/synaptex/ package.json + cordis.yml（**只是复制种子**；cordis.patch.yml 由运行时渲染器生成）
```

关键契约（T5 直接对接）：

* `startService(options)` → `ServiceHandle { url, host, port, dataDir, server, index, sources, close() }`；`close()` 幂等不抛，顺序 HTTP → settings 排水 → answer/DSH → index → memoryTools → 锁。
* 配置写入只经 `SettingsService.apply(patch, { reason, expectedDigest, hooks })`：备份 + 原子写 + 读回校验 + 热切换 + 旧件 dispose；失败回滚保留旧组件。
* LLM 门面：`view()`（不含 key）、`save(patch)`、`clearKey()`、`test(overrides)`；`keySource ∈ dpapi|env|none`。
* 源门面：`view()`、`save(input)`、`test(source)`、`rebuild({ sourceId? })`；`requiresIndexRebuild` 真值表见 `docs/architecture.md` §16.3。
* 错误码 → HTTP 映射（T5 用）：`EINVALID`→400、`ECONFLICT`/`EBUSY`→409、`EBUILD`/`EAPPLY`/`EWRITE`/`EBACKUP`/`EINDEX`→500（`ENOTSUP` 可用性错误 → 503）。

## 4. 文档同步情况

* `docs/architecture.md` 已按 T1–T4 更新：§3.2.1 装配结构、§8 模块地图、配置读写、**§15 LLM/DSH 接线**、**§16 OpenViking 源配置（含 T5 契约表 §16.5）**。
* `docs/web-console-design.md`、`development-plan.md`、`README.md`、`CHANGELOG.md` **尚未回填**（T9 统一做；`development-plan.md:368` 的「记忆查询开关」仍误列入 M2 范围，T9 按 plan §0 F11/N1 改为 Phase 2）。

## 5. 遗留项（按承接任务分配）

### 5.1 T5 前需要知道的边界

* `index.db` 损坏时：`view()` 降级为 warning（不抛）、`rebuild()` 映射 `EINDEX`（T4 已修）；但 T5 路由仍需对门面抛出的 `EINDEX`/`EAPPLY` 做 500 兜底。
* 源测试连接返回字段是 `error?`（spec 写 `detail?`）；`view.mode='multi'` 判据是「`sources` 非空数组」，与 CLI `multi`（`>1`）不同——两处都已在 `docs/architecture.md` §16 写明。
* 重建必须走 `handle.sources.rebuild()`（直接调 `rebuildIndexForSources({only})` 不会自动关 prune）。
* Phase 1 重建是**同步执行**，页面超时建议 ≥120s。

### 5.2 明确登记为残余风险（不阻塞）

| 来源 | 项 | 处置建议 |
| :-- | :--- | :--- |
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
| 全局 | **真实 LLM 网关**对 `openai-completions` 的接受度未验证（R1） | spec §10.2 手工验收：保存 → 测试连接 → 发一次真实 answer |
| 全局 | 真实 OpenViking 404/200+[] 行为、197 docs 重建墙钟、跨进程 `SQLITE_BUSY` | 发布前手工观测 |

### 5.3 已知缺口（低优先）

* `tests/sources-settings-independent.test.ts` 的 P13 是近空转用例（响应体从不进 error）→ T9 改写。
* T3 的 `dsh-check` 已改用运行时 profile，但真实 DSH boot 只在手工 `dsh-check` 验证过；CI（Linux）不跑 DPAPI/托盘。

## 6. 下一个会话怎么接着做

1. 读 `docs/m2-implementation-plan.md` §0（唯一需求来源）+ §3 T5 行 + §5/§6；读 `docs/m2-phase1-spec.md` §6/§7 + §10；读 `docs/architecture.md` §15/§16（尤其 §16.5 契约表）。
2. **T5 方案已细化完毕**：`.tmp/m2/reports/t5-plan.md`（1015 行，含 24 项文件清单、R1–R14 端点契约、CSRF 11 种 Origin 情形、静态服务 9 类穿越载荷、约 91 例测试方案、8 步执行顺序）。**注意**：`.tmp/` 已 gitignore，若该目录被清理需按本文件 §3 契约 + `architecture.md` §16.5 重新细化。
3. T5 写域：`web/**`、`src/server/**`、`src/service/service.ts`（仅挂门面接线）、`tests/web-console*.test.ts`、`docs/architecture.md`、`docs/web-console-design.md`（实现状态）。
4. 一个已裁决的实现细节（T5 方案 Q3）：Origin 校验允许**同端口的** `http://127.0.0.1:<port>` / `http://localhost:<port>` / `http://[::1]:<port>`（服务本身允许 bind `::1`/`localhost`，只认 `127.0.0.1` 会让用 localhost 打开的页面所有写操作 403）；拒绝 `Origin: null`、外域、含 userinfo。
5. 每任务固定流程：实现 → 自跑 `npm run build`/`npm test`/`tsc --noEmit`/`cli-probe --self-test` → 独立只读审查 → 独立测试 → Lead 逐条验收 → 本地提交 → 更新 `docs/architecture.md` 对应章节。

## 7. 提交记录（本地，未 push）

```text
314b414 fix(T4): harden index handle lifecycle and corrupt-db surfacing
4e65dff feat(T4): OpenViking source settings, probe and per-source index rebuild
543acfd feat(T3): LLM settings with runtime DSH profile, DPAPI key and hot apply
3aa6b0c feat(T2): settings service with atomic write, backups and hot-apply
c23f94f feat(T1): single-process service composition + server split
```

基线（M2 开工前）：`65260d3`（文档）；代码基线 `1755aa4`/`21323ad`。
