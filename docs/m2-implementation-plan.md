# Synaptex M2 Phase 1 实施任务清单（开发用）

> 状态：**Phase 1 已交付（T1–T8 完成；T9 收口进行中）**（2026-12-08）。
> 完成定义：本文 §6 的 Phase 1 验收全部通过，且门禁、独立审查、独立测试、文档同步、本地提交均完成。
> 验收记录：[m2-phase1-acceptance.md](m2-phase1-acceptance.md)（T9 收口产出，D2 批次落盘；逐条给证据，未执行项写「待人工 + 原因 + 步骤」）。
> 输入文档（必须按序读）：
> 1. [web-console-design.md](web-console-design.md)（产品设计，已定稿；§10 允许重构、禁止最小补丁）
> 2. [architecture.md](architecture.md)（现状架构，T9 已更新为「常驻服务 + Web 控制台 + HTTP MCP」；历史 CLI-first 章节已标注）
> 3. [development-plan.md](development-plan.md) §6.5（M2 范围/验收）
> 4. [AGENTS.md](../AGENTS.md)、[testing-safety.md](testing-safety.md)（测试/探针安全规则）
>
> 当前基线：HEAD `4118612`（仅文档提交），代码基线 `1755aa4`/`21323ad`；工作区应干净；`npm run build` exit 0、`npm test` **361/361**、`release.mjs --check` PASS。若基线不符，先报告再开发。
> **T9 收口时实际**（2026-12-08，以此为准；上面是开发起点基线，保留备查）：`git log -1` = `669a6f4`；`npm test` **1036 项 / 1035 pass / 1 skip / 0 fail（78 个测试文件）**；`npm pack` **154 项**；`release.mjs --check` PASS（未提交时 9 PASS / 2 WARN / 1 SKIP = CHANGELOG Unreleased + git dirty；提交后重跑为 10 PASS / 1 WARN / 1 SKIP（唯一 WARN = CHANGELOG Unreleased 未折段））。

## 0. 需求、限制与决策总表（唯一来源）

> **本文 §0 是 M2 Phase 1 所有需求、限制、已拍板决策的唯一来源。** 新会话开发只需阅读本文件 + [m2-phase1-spec.md](m2-phase1-spec.md)（实现层详细规格）+ [web-console-design.md](web-console-design.md)（产品设计）+ [architecture.md](architecture.md)（现状）+ [AGENTS.md](../AGENTS.md) / [testing-safety.md](testing-safety.md)；不引入未写明的隐含要求。
> 冲突处理：产品行为以设计文档为准，执行范围与流程以本文为准；两者冲突或无法落地时**先停止并报告**，不得自行降低验收、缩减范围或打补丁。

### 0.1 产品功能需求

* **F1 常驻服务**：Windows 常驻后台服务，单实例，无控制台窗口；开机自启默认关闭（安装时可选开启）。
* **F2 托盘**：任务栏右下角图标常驻；**单击打开后台管理页**（`http://127.0.0.1:4318/settings`）；右键菜单：打开管理页 / 打开会话页 / 复制服务地址 / 重启服务 / 退出。
* **F3 进程模型**：**单 Node 业务进程**——HTTP/Web 控制台、MCP、Gateway、AnswerService、**内嵌 DSH** 同进程；DSH 经 `src/dsh/boot.ts` 进程内启动、经 `AnswerService`/`DshAnswerer` 接口调用；**不 spawn 独立 DSH 进程/CLI，不走跨进程 IPC**。托盘宿主只启动/守护这一个进程。
* **F4 Web 控制台**：`/` 检索页保留；`/settings` 管理页；`/sessions` 会话页（Phase 1 只占位）。
* **F5 管理页-服务状态**：版本、运行时长、端口、数据目录、OpenViking 连通性、索引状态、`/api/stats` 摘要、日志入口。
* **F6 管理页-LLM 设置**：HTTP 接口 `baseUrl` + `api`（`chat-completions`）、模型 `model`、**默认思考强度 `reasoningEffort`（缺省 `auto`，后台可配置）**、`apiKeyEnv`/API Key、测试连接、保存/清除；保存后热应用（进程内重建 AnswerService/DSH 调用配置），无需重启；思考强度按模型能力校验，不支持时拒绝并给出可选档位；key 不回显、不落明文、不进日志。
* **F7 管理页-OpenViking 源配置**：旧单源 `openviking.baseUrl/kbUri/project` 兼容；多源 `sources[]`（`id/baseUrl/kbUri/project/scope/enabled/defaultProject`）；新增/编辑/删除/启停；校验（id 唯一、baseUrl 合法且不含 userinfo、kbUri/project 非空、scope 枚举、同 baseUrl+kbUri 不重复、defaultProject 匹配 enabled project source）；测试连接（health + ls/find）；热更新 Gateway sources；按 source 重建索引（基础版）并展示索引状态。
* **F8 HTTP MCP**：`/mcp` Streamable HTTP，复用 `src/mcp.ts` 的 `createMcpServer()` 工具定义（`synaptex_search/answer/expand`）；工具调用在进程内执行（answer 经内嵌 DSH 接口）；stdio 入口仅内部兼容；DSH 可用 `@deepseek-ai/dsh-mcp-client` 的 `streamable-http` 接入。
* **F9 无用户 CLI**：产品入口只有托盘 + Web + HTTP `/mcp`；按设计 §7 迁移表现有 CLI 命令；`package.json` 用户 `bin`/README 用户命令/启动说明逐步退出产品面；内部 launcher 可保留。
* **F10 会话页**：Phase 1 只做路由/导航占位；Phase 3 数据源已定为 **A**（Synaptex 自身 `retrieval_log`/`feedback`/`/api/stats`，不接 DSH/OpenViking 完整会话）。
* **F11 记忆查询开关（Phase 2，不在本期）**：只改 OpenViking 插件 `plugin.dsh` 的 `mcpEnabled/autoRecall/noAutoInject/sessionHistoryPointer`，**永远不改 `enabled/autoCapture`（采集恒定）**；写前备份、提示重启 DSH 生效。
* **F12 生命周期**：`/health` 可用；优雅关闭 HTTP/DB/DSH；端口被占用/启动失败可见；崩溃由托盘宿主重启。

### 0.2 已拍板技术决策

* **D1** 单进程、内嵌 DSH、进程内接口（见 F3）。
* **D2** 托盘宿主：**原生 Windows 宿主**（.NET/WinForms 或 PowerShell + NotifyIcon）；不引入 Electron。
* **D3** LLM key：**Windows DPAPI 本地加密**（`dataDir/secrets/llm.bin`，仅当前用户可读）；兼容 `apiKeyEnv`。
* **D4** 配置应用：**热应用**（进程内重建 Gateway/AnswerService/DSH 调用配置）；底层无法热更新时才回退“重启服务”并提示。
* **D5** 默认端口 **4318**；开机自启默认关闭。
* **D6** 默认思考强度 **`auto`**，后台可配置；本期不做按 answer.mode 分档。
* **D7** 会话页数据源 **A**（Synaptex 自身请求记录）。
* **D8** OpenViking 源：单源兼容 + 多源支持。
* **D9** 无用户 CLI；现有 CLI 仅过渡/内部。
* **D10** **允许重构，禁止最小补丁**（见 §1）。
* **D11** 当前基线：HEAD `4118612`（文档）、代码基线 `1755aa4`/`21323ad`；工作区应干净；`npm run build` exit 0、`npm test` **361/361**、`release.mjs --check` PASS。基线不符先报告。（**T9 收口时实际**：`669a6f4`、`npm test` 1036 项 / 1035 pass / 1 skip、`npm pack` 154 项 —— 原文保留作开发起点，见文首注。）

### 0.3 工程与质量限制

* **E1 文档驱动**：按本文 T1~T9 顺序开发到 Phase 1 验收完成；不得跳过任务/验收。
* **E2 门禁**：每任务 `npm run build` exit 0；`npm test` 全过且**用例只增**（不得删除既有用例，确需替换须说明等价覆盖）；相关集成/手工验证。
* **E3 兼容**：现有 `/api/*` JSON、MCP 工具契约、`config.json` 兼容、`index.db` schema/迁移语义不变（设计明确改的除外）；用测试锁定。
* **E4 依赖/版本**：不 `npm install`；新增依赖需先报告并说明替代；不改版本号；不 push；收口提交只由 Lead 做。
* **E5 文档同步**：每个任务完成时更新对应文档；T9 统一回填 `architecture.md`、`development-plan.md`、`CHANGELOG.md`、`README.md`、设计/本任务清单状态。
* **E6 独立复核**：每个里程碑要有独立审查（只读）与独立测试复核，不能只靠实现者自报。
* **E7 如实报告**：blocked/partial 必须明说；不得伪造通过或降低验收。
* **E8 环境**：Node `>=24.9 <25` 是发布目标；开发机 Node 26 可用于构建/测试（Node 24 差异需在 CI/说明中标注）。
* **E9 禁止补丁式实现**：不得 `if (m2)` 旁路、新旧双 bootstrap/双配置加载/双路由/双 MCP 注册并存、复制逻辑留旧实现/死代码；旧路径删除或替换。
* **E10 错误处理**：配置/端口/启动失败要有可见错误与恢复提示；不得静默 fallback。

### 0.4 安全与边界

* **S1** 服务只 bind `127.0.0.1`，不监听公网。
* **S2** 配置写前备份 + 原子替换；失败不部分写入。
* **S3** LLM key 用 DPAPI 加密，不落 `config.json` 明文、不回显、不进日志/错误/前端。
* **S4** 管理页写接口需同源/CSRF 防护与输入校验。
* **S5** 测试只能写 `<repo>/.tmp/`；**禁止写/删 `C:\Users\admin`、`~/.dsh`、`~/.openviking`**；用户配置只在用户显式点击“应用”时写，不自动执行。
* **S6** OpenViking 记忆查询开关只改设计指定的四个查询键，绝不改 `enabled/autoCapture`（采集恒定）。
* **S7** 日志/错误/API 输出不得泄漏密钥、凭据或完整敏感 URL。
* **S8** DSH 必须进程内；不得 spawn 独立 DSH 进程、不得用跨进程 IPC 调 DSH。

### 0.5 流程与交付

* **P1** 新会话先读文档（本文、设计、architecture、AGENTS/testing-safety），再按 T1~T9 执行；可先输出实施计划，但不得等待额外确认而停摆（除冲突/风险需报告）。
* **P2** 每任务：实现 → 自跑门禁 → 独立审查 → 独立测试 → 更新文档 → 报告；里程碑由 Lead 本地提交。
* **P3** 提交建议：T1；T2-T4；T5-T7；T8-T9 分组提交；不 push、不改版本号。
* **P4** 最终交付：代码 + 测试 + 托盘宿主 + 文档（设计/任务清单/architecture/plan/README/CHANGELOG）+ Phase 1 验收记录。
* **P5** 冲突不自行决定：设计 vs 任务清单冲突、无法满足要求、需要新增依赖/改变进程模型时，**先停止报告**。
* **P6** 工作区保持干净；`.tmp/` 不入库；不恢复评测目录/评测历史；不动 `~/.openviking`/`~/.dsh`（用户显式应用除外）。
* **P7** 完成时报告：commit 列表、Phase 1 验收矩阵结果、门禁数字、剩余风险/blocked 项、产物路径。

### 0.6 非目标（本次不做）

* **N1** Phase 2（记忆查询开关、索引高级操作/历史、日志/备份导出）与 Phase 3（会话页内容）。
* **N2** npm publish、版本 bump、push、CI 改造。
* **N3** OpenViking 采集逻辑/写入逻辑改造；不改变其 capture/commit 行为。
* **N4** 评测体系/评测目录重建（已清理，不恢复）。
* **N5** 多用户/公网/远程鉴权（只做本机 loopback）。
* **N6** Electron/跨平台托盘（本期仅原生 Windows）。

## 1. 硬约束（不可偏离）

* **单进程**：HTTP/控制台、MCP、Gateway/AnswerService、内嵌 DSH 在同一 Node 进程；DSH 经 `src/dsh/boot.ts` 进程内启动、通过 `AnswerService`/`DshAnswerer` 接口调用，**不 spawn 独立 DSH 进程/CLI、不走跨进程 IPC**。
* **允许重构、禁止最小补丁**：不得 `if (m2)` 旁路；不得新旧双 bootstrap/双配置加载/双路由/双 MCP 注册并存；不得复制逻辑留旧实现；旧用户可见 CLI 与旧装配路径应删除或替换（见设计 §10）。
* **无用户 CLI**：产品入口=托盘 + Web + HTTP `/mcp`；内部 launcher 可保留。
* **行为兼容靠测试锁定**：现有 `/api/*` JSON、MCP 工具契约、`config.json` 兼容、`index.db` schema/迁移语义不变（除非设计明确）。
* **安全**：只 bind `127.0.0.1`；LLM key 用 Windows DPAPI 加密存 `dataDir/secrets/llm.bin`、不回显/不进日志/不落 `config.json` 明文；写配置前备份、原子替换；管理页写操作同源/确认；测试不得写 `C:\Users\admin`、`~/.dsh`、`~/.openviking`；测试临时文件只放 `<repo>/.tmp/`；用户配置只在用户显式“应用”时写。
* **工程纪律**：不改版本号；不 `npm install`（新增依赖先报告）；不 push；每个任务完成后跑门禁并更新对应文档；收口提交只由 Lead 做。

## 2. 目标模块结构（建议；以设计 §10 为准）

```text
src/
├─ server/        # HTTP server、路由、静态页、请求校验、CSRF/只读边界
├─ settings/      # 配置模型、持久化、备份、热应用、LLM key/DPAPI、源配置校验
├─ mcp-http/      # MCP Streamable HTTP 传输（复用 mcp.ts 工具定义）
├─ dsh-runtime/   # 内嵌 DSH 生命周期管理（封装 boot.ts，进程内接口）
├─ tray-host/     # 原生 Windows 托盘宿主（可 PowerShell/.NET，随仓库发布）
├─ gateway/ answer/ index/ kb/ ...   # 现有核心，按需要重组
cli.ts            # 仅保留内部 launcher/维护入口（用户不可见）
web/              # index.html（检索）、settings.html、sessions.html
```

## 3. 任务清单

> 每个任务都要：先读现有实现 → 完成实现 + 测试 → `npm run build`、`npm test`、相关手工/集成验证 → 更新指定文档 → 报告。写域重叠时按依赖顺序串行。

| # | 状态 | 任务 | 依赖 | 写域（建议，互不重叠） | 验收/测试 |
| :-- | :-- | :--- | :--- | :--- | :--- |
| T1 | **DONE**（`c23f94f`） | **服务骨架与启动重构**：把 CLI-first 装配拆成单进程 service composition；`http.ts` 拆 server/路由；服务可被内部 launcher/托盘启动；不改变现有 API 行为；删除旧重复 bootstrap | — | `src/server/**`、`src/service/**`、`src/cli.ts`、`src/http.ts`、`package.json`（仅 scripts/bin 内部化） | 现有 HTTP/MCP/answer 测试全过；新增 server 启动/关闭/单实例测试；`npm test` 不减少 |
| T2 | **DONE**（`3aa6b0c`） | **Settings 服务**：统一配置模型（LLM、sources、answer、记忆开关预留）、加载/校验/备份/原子写/热应用接口；错误与 diff 可观测；无用户配置写入的测试路径 | T1 | `src/settings/**`、`src/config.ts`、`tests/settings*.test.ts` | 配置校验/备份/原子写/热应用集成测试；旧 config 兼容测试（现有配置仍可加载） |
| T3 | **DONE**（`543acfd`） | **LLM 设置**：管理页/API 的 `baseUrl`、`api`、`model`、`reasoningEffort`（缺省 auto）、`apiKeyEnv`/key；DPAPI 密钥存储；测试连接；热应用重建 AnswerService/DSH 调用配置；思考强度按模型元数据校验，失败给可选档位 | T1,T2 | `src/settings/llm*`、`src/answer/**`（仅接线）、`tests/llm-settings*.test.ts` | key 不落明文/不回显；DPAPI 读回；测试连接 mock；思考强度合法/非法用例；热应用后新请求使用新配置；重启后保留 |
| T4 | **DONE**（`4e65dff` + 修复 `314b414`） | **OpenViking 源配置**：旧单源兼容 + `sources[]` CRUD/启停/校验；测试连接（health+ls/find）；热更新 Gateway sources；按 source 重建索引（基础版，复用现有 index build）；按 source 展示索引状态 | T1,T2 | `src/settings/sources*`、`src/kb/**`（接线）、`src/index/build.ts`（接线）、`tests/sources-settings*.test.ts` | 单源兼容、多源增删改、重复/非法拒绝；测试连接 mock；热应用后 Gateway 使用新源；索引重建真实写入临时 index.db；旧 API 回归 |
| T5 | **DONE**（`2443ff5`） | **Web 控制台**：`/settings` 管理页（服务状态、LLM、OpenViking 源、索引/日志入口）、`/sessions` 占位、`/` 检索页保留；统一导航；设置表单→API→热应用/提示；XSS/CSRF 防护 | T1,T2,T3,T4 | `web/**`、`src/server/routes*`、`tests/web-console*.test.ts` | 页面路由 200/正确资源；API 表单提交真实生效；非法输入显示错误；旧检索页可用；无内联密钥 |
| T6 | **DONE**（`08845ed`） | **HTTP MCP**：`/mcp` Streamable HTTP；复用 `createMcpServer()` 工具定义；与 stdio 共享契约；DSH 可用 `dsh-mcp-client` streamable-http 接入；进程内调用 Gateway/AnswerService/DSH | T1 | `src/mcp-http/**`、`src/mcp.ts`、`tests/mcp-http*.test.ts` | MCP client 初始化/工具列表/`synaptex_search` 调用；stdio 并发兼容；关闭释放连接；旧 stdio 测试不回归 |
| T7 | **DONE**（`f93bc70`） | **无 CLI 迁移**：按设计 §7 迁移表处理现有命令；删除用户可见 bin/README 命令/启动说明；保留内部 launcher；配置/索引/自检迁入页面/API；清理旧 CLI 代码与分支 | T1,T5 | `src/cli.ts`、`package.json`、`README.md`、`docs/architecture.md`、`tests/*`（CLI 相关） | `package.json` 无用户 CLI bin；README 无用户命令；旧命令不再作为产品入口；内部启动正常；构建/测试全过 |
| T8 | **DONE**（`3eb0722`） | **原生 Windows 托盘宿主**：任务栏右下角图标、单击打开 `/settings`、右键菜单（管理页/会话页/复制地址/重启/退出）、单实例、无控制台、开机自启默认关闭；只启动/守护唯一业务进程；支持优雅退出与崩溃重启 | T1,T7 | `tray-host/**`（或 `scripts/tray/**`）、`docs/README` | 手工验收：图标出现、点击打开、关页面服务仍在、退出释放端口/进程；重启/单实例；无控制台窗口；PowerShell/.NET 语法检查 |
| T9 | **进行中**（T9-A/B/C/D 分批，Lead 收口时提交） | **回归/安全/文档/收口**：全量回归（旧 API/MCP/config/index）；安全测试（DPAPI、key 脱敏、CSRF、只绑回环）；`npm run build`/`npm test`/`release.mjs --check`；补 CHANGELOG；更新 architecture/plan/README/设计文档；独立审查+独立测试；Lead 本地提交 | T1-T8 | 文档、测试；不新增功能 | Phase 1 验收矩阵全过；用例只增；文档与实现一致；无用户目录写入；工作区仅预期改动 |

## 4. 并行与写域规则

* T1 完成后，T2 先做；T3/T4/T5 可并行（写域按上表拆分），T6 可与 T3/T4 并行（只依赖 T1）。
* T5 依赖 T3/T4 的 API 形态稳定后再接页面；T7 在 T5 路由/文档确定后做；T8 最后接启动链。
* 并行期间避免同时跑 `npm run build`/`npm test`（会抢 `dist/`）；用 `node ./node_modules/typescript/bin/tsc --noEmit` 做类型检查，最终由 Lead/测试角色统一跑全量。

## 5. 测试与门禁

* 每个任务至少：`npm run build` exit 0；`npm test` 全过（用例只增，不允许删除既有用例；如确需替换须说明等价覆盖）；相关集成测试/手工冒烟。
* 新增测试使用 `tests/helpers/tmp.ts` 的 `makeTempDir/cleanupTempDir`；不写用户目录；DPAPI 测试用临时 `dataDir` 与真实当前用户加密（仅 Windows）。
* 最终必跑：`npm run build`、`npm test`、`node scripts/release.mjs --check`、`node scripts/cli-probe.mjs --self-test`（若被环境 guard 拦截需说明并做等价验证）。
* 手工验收：托盘图标/点击打开/关闭页面服务仍在/退出释放；管理页 LLM 测试连接/保存/热生效；OpenViking 源新增/测试/重建索引；DSH streamable-http 接入 `/mcp`。

## 6. Phase 1 验收矩阵（完成定义）

| # | 验收 | 证据（指向报告/验收记录/测试；口径不变） |
| :-- | :--- | :--- |
| 1 | 启动后托盘图标常驻、无控制台窗口；单击打开 `/settings`；关闭页面服务仍运行；退出后端口/进程释放 | `tests/tray-host.test.ts`（16）+ `tests/tray-host-independent.test.ts`（12）；手工清单 M1–M14 见 `.tmp/m2/reports/t8-dev.md` §13（**待人工项逐条注明原因与步骤**）；验收记录 §1 行 1 / §2 |
| 2 | 管理页可配置 LLM 的 HTTP 接口、模型、默认思考强度、DPAPI key，并测试连接；保存热生效、重启后仍在；key 不回显/不落明文 | `tests/llm-settings-*.test.ts`（13 个文件，含 DPAPI 临时 dataDir 与 key 泄漏 canary）；真实网关待人工（R-42）；验收记录 §1 行 2 |
| 3 | 管理页可配置 OpenViking 源（单源兼容/多源、测试连接、热应用、按 source 重建索引）；非法/重复配置被拒绝 | `tests/sources-settings-*.test.ts` + `tests/web-console-rebuild-http.test.ts`（per-source 失败仍 200，R-50）；真实 OpenViking 待人工（R-43/R-44）；验收记录 §1 行 3 |
| 4 | `/mcp` 可被 DSH streamable-http 接入并调用 `synaptex_search`；stdio 仅内部兼容 | `tests/mcp-http.test.ts`（24）+ `mcp-http-service.test.ts`（8）+ `mcp-http-independent.test.ts`（27）；插件级 cordis 激活待人工（R-54）；验收记录 §1 行 4 |
| 5 | 全程无需用户 CLI；`npm test` 全过且用例只增；现有 API/MCP/配置/索引行为零回归 | `tests/t7-independent.test.ts`（用户命令扫描 0 命中）、`tests/package-surface.test.ts`（8 例）；`npm test` **1036 项 / 1035 pass / 1 skip / 0 fail**（基线 361 → 1036，只增）；`release.mjs --check` PASS；验收记录 §3 |
| 6 | 文档（architecture/plan/README/CHANGELOG/设计）与实现一致；独立审查 PASS、独立测试 PASS | 文档 delta 见 `.tmp/m2/reports/t9-dev.md`「T9-C/D1」段；独立审查/测试报告 `.tmp/m2/reports/t9-review.md` / `t9-test.md`（T9-F 产出）；验收记录 §1 行 6 + §4 残余风险 |

## 7. 收口与交付

* 每个任务完成时更新对应文档；T9 统一回填数字/状态。
* 提交：本地 commit（不 push、不改版本号）；建议每完成一个里程碑组提交一次（T1；T2-T4；T5-T7；T8-T9），由 Lead 执行。
* 交付物：代码、测试、`docs/web-console-design.md`、本任务清单状态、README/architecture/plan/CHANGELOG 更新、托盘宿主产物与启动说明。

## 8. 后续阶段（不在本次范围）

* **Phase 2**：管理页记忆后端查询开关（只改 OpenViking plugin 的 `mcpEnabled/autoRecall/noAutoInject/sessionHistoryPointer`，采集恒定）、索引重建高级操作/历史、日志/备份导出。
* **Phase 3**：`/sessions` 内容（数据源 A：Synaptex 自身 retrieval_log/feedback/stats；不接 DSH/OpenViking 完整会话）。

## 9. 详细规格与实现边界

实现层详细规格见 [m2-phase1-spec.md](m2-phase1-spec.md)，已把以下内容定到可执行粒度：

* 当前代码盘点与重构映射（`src/cli.ts`/`http.ts`/`config.ts`/`mcp.ts`/静态 DSH profile 等如何拆/删/替换）；
* Settings 服务、配置模型、备份/原子写/热应用事务；
* LLM 设置 → 内嵌 DSH 的 provider profile 生成、`reasoningEffort` 映射、DPAPI 密钥存储、测试连接、citation verifier；
* OpenViking 源配置的存储形态/校验/测试连接/热应用/索引重建；
* HTTP API 契约（含 CSRF/Origin/自定义头/错误格式）；
* Web 控制台页面结构与交互；
* HTTP MCP（Streamable HTTP 会话/工具/测试）；
* 无 CLI 的服务入口、托盘宿主具体文件与行为（PowerShell + WinForms + VBS 隐藏启动）、开机自启/单实例/日志；
* 自动化测试（Linux CI 可跑）与 Windows 手工验收清单、兼容回归要求。

实现时仍需验证并**报告**（不改变产品决策）：`bootDsh` 对运行时 profile 副本的兼容性、目标机 PowerShell 5.1 `ProtectedData` 可用性、`dsh-llm-pi-ai` 的 `api`/`reasoningEffort` 字段拼写、Linux CI 下 Windows-only 能力跳过策略。若验证结果要求调整实现，按规格 §11 的风险处理，不得静默降级或改回最小补丁。
