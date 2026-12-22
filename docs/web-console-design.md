# Synaptex 常驻桌面服务与 Web 控制台设计（M2 · 设计定稿）

> 状态：**设计定稿**（2026-12-07）；**T1-T8 已实现**（Web 控制台 / LLM+源设置 / 索引重建 / `/mcp` / 无用户 CLI / Windows 托盘宿主），T9 收口进行中（实现状态见 §12）。本文定义目标产品形态；**当前仓库已是「常驻服务 + Web 控制台 + HTTP MCP」，不再有面向用户的 CLI**（旧 CLI-first / stdio MCP 形态仅保留为内部维护命令）。
> 开发任务清单见 [m2-implementation-plan.md](m2-implementation-plan.md)；**所有需求、限制、已拍板决策、流程与验收以该文档 §0 为唯一来源**；实现层详细规格见 [m2-phase1-spec.md](m2-phase1-spec.md)。按其任务顺序开发到 Phase 1 验收完成。
> 目标一句话：Synaptex 作为 **Windows 常驻后台服务**运行，任务栏右下角有托盘图标；点击打开 **Web 控制台**（管理页 / 检索页 / 会话页），AI Agent 通过 **HTTP MCP** 查询；**不再提供面向用户的 CLI**。

## 1. 目标与不做什么

**目标**

* 常驻后台服务：开机自启（可选）、单实例、无控制台窗口、崩溃自动恢复、日志可查。
* 托盘图标：任务栏右下角常驻；单击打开后台管理页；右键菜单：打开管理页 / 打开会话页 / 复制服务地址 / 重启服务 / 退出。
* Web 控制台：管理页、检索页、会话页（会话页先占位，后续扩展）。
* MCP 查询接口：同一个 Web 服务上提供 Streamable HTTP `/mcp`，供 Agent 直接连接。
* **LLM 设置在管理页内完成**：连接、模型、API key、答案参数，可测试连接、保存、应用、清除。
* 所有配置与状态都可在管理页看到；不再需要用户打开终端。

**不做什么（本阶段）**

* 不做多用户/云端/公网访问；服务只绑定 `127.0.0.1`。
* 不做 CLI 产品入口（内部开发脚本除外）；不要求用户安装终端命令。
* 不改变 OpenViking 的采集逻辑；记忆采集保持后台运行（详见 §6）。
* 不做会话视图的完整内容（服务台保留占位入口与 API 契约，后续迭代）。

## 2. 运行架构

```text
┌─────────────────────────────── Windows 桌面 ───────────────────────────────┐
│  托盘宿主（Tray Host）                                                      │
│   · 托盘图标 / 右键菜单 / 开机自启 / 单实例 / 守护子进程                     │
│   · 单击 → 打开 http://127.0.0.1:<port>/settings                            │
└───────────────────────────────┬─────────────────────────────────────────────┘
                                │ 启动/守护
┌───────────────────────────────▼─────────────────────────────────────────────┐
│  Synaptex 常驻服务（Node，绑定 127.0.0.1:<port>，单进程）                    │
│  ├─ /            检索页（现有能力，后续可并入控制台导航）                    │
│  ├─ /settings    服务台：概览 / 检索 / 会话 + 状态与设置弹框（含 MCP 接入）     │
│  ├─ /sessions    旧入口 → 302 /settings#sessions（无独立旧页）              │
│  ├─ /mcp         MCP 查询接口（Streamable HTTP）                             │
│  ├─ /api/*       控制台 JSON API（设置读写、测试、诊断、统计）               │
│  ├─ Gateway / AnswerService                                                  │
│  └─ 内嵌 DSH Runtime（同进程，`src/dsh/boot.ts` 进程内 boot；                │
│       经 `AnswerService` / `DshAnswerer` 接口调用，不 spawn 独立进程）       │
│                                                                             │
│  数据目录（SYNAPTEX_HOME / %APPDATA%\Synaptex）：config.json、secrets、     │
│  index.db、日志、备份                                                       │
└─────────────────────────────────────────────────────────────────────────────┘
                                │
                    OpenViking HTTP / MCP（KB 索引、记忆、可选联邦）
```

### 2.0 进程模型（关键约束）

* **只有一个业务进程**：HTTP 服务、Web 控制台、MCP `/mcp`、Gateway、AnswerService、**内嵌 DSH Runtime** 全部在同一个 Node 进程内。
* DSH 以**库/运行时**方式嵌入：由 `src/dsh/boot.ts` 在进程内 boot，检索与答案通过 `AnswerService` / `DshAnswerer` 等接口调用；**不启动独立 DSH 进程/CLI，也不通过跨进程 IPC 调 DSH**。
* 托盘宿主只负责启动/守护这**一个**服务进程、打开页面、退出；它不承载业务，也不单独启动 DSH。
* 因此：管理页改 LLM 配置就是改本进程内 AnswerService/DSH 使用的配置；测试连接也在本进程内发起；`/mcp` 工具调用直接走进程内 Gateway/AnswerService。

### 2.1 托盘宿主实现（已拍板：Windows 原生宿主）

已拍板采用 **A. Windows 原生托盘宿主**（轻量 .NET/WinForms 或 PowerShell + NotifyIcon，启动/守护 Node 服务）：

* 仅 Windows、无控制台窗口、无 Electron 体积、无新增 Node 依赖；
* 托盘宿主只做“启动/守护/打开页面/退出”，业务逻辑全部留在 Node 服务内；
* Electron / Node 托盘库仅作为未来跨平台备选，不在本期实现。

### 2.2 生命周期

* 单实例：命名互斥/命名管道；第二次启动只唤起已有实例并打开管理页。
* 端口：**已定默认 `4318`**，可配置；被占用时管理页可见错误并可切换端口。
* 启动：**托盘宿主直接启动同一服务入口**（`tray-host/synaptex-tray.vbs` → `node dist/src/server/main.js`；开发/排障用 `npm run serve` 走同一入口）。旧过渡实现 `synaptex start` 已在 T7 删除；该进程内已包含内嵌 DSH，**不额外启动 DSH 子进程**；等待 `/health` 通过后显示托盘图标。
* 关闭：右键“退出” → 先 `POST /api/shutdown`（或信号）优雅关闭 HTTP/DB/内嵌 DSH，再退托盘宿主。
* 崩溃：托盘宿主监测子进程退出，自动重启并保留日志；连续失败在托盘菜单提示。
* 开机自启：**已定默认关闭**（启动文件夹/注册表 Run，安装时可选开启）。

## 3. 页面与导航

| 路由 | 页面 | 本期状态 |
| :--- | :--- | :--- |
| `/` | 检索页（现有 `web/index.html`） | 保留；顶部导航加入口 |
| `/settings` | 管理页（默认由托盘打开） | **本期实现骨架 + LLM 设置** |
| `/sessions` | 旧会话入口 | 302 → `/settings#sessions`（服务台会话视图；无独立旧页），API 返回空/未实现 |
| `/mcp` | MCP（Streamable HTTP） | 本期实现 |

检索页保留旧顶部导航（`检索` / `管理` / `会话`，会话入口指向 `/settings#sessions`）；服务台使用顶部栏 + 左侧服务导航；管理页为托盘单击默认页。

> **管理页布局（2026-12-14；分区于 2026-12-16 扩充）**：`/settings` 是服务台壳——**顶部栏**左侧为品牌标题 + 折叠按钮，右侧为“搜索功能 / 状态 / 设置”按钮；左侧是可收起的**服务入口**（概览 / 检索 / 会话），三个入口都在主区切换。检索视图提供快速检索（走 `/api/search`）并保留“打开完整检索页”链接，会话视图为 Phase 3 占位（占位内容直接在主区内，不再跳转旧页）；搜索按钮是命令面板（跳转服务视图与设置分区）。**状态与设置打开非全屏弹框**，弹框内部左侧是 **7 个设置分区**（服务状态 / LLM 设置 / OpenViking 源 / **工作区** / 记忆查询 / 日志与诊断 / MCP 接入；`#workspaces` 于 2026-12-16 插在 `#sources` 后，见 §4.7）。URL hash（`#status`/`#llm`/`#sources`/`#workspaces`/`#memory`/`#logs`/`#mcp`）可直达并自动打开弹框；主区用 `#overview`/`#search`/`#sessions` 切换，不再有每个视图重复的全局页头。旧 `/sessions` 只做 302 兼容跳转。

### 3.1 外观与导航

点击服务台右上角的「设置」，在弹框顶部选择 Light 或 Dark。鼠标点击和方向键均立即生效，不需要保存。切换时当前分区、输入草稿和检索结果保持原样。两个页面共用灰阶界面、焦点框和本地 SVG，成功、警告、错误仍有对应的提示色。窄屏下弹框留有外边距，可横向滚动分区标签，长路径和长日志在内容区换行。

首次加载跟随系统配色。手动选择后，同源标签页同步，刷新后仍保留选择。仅 `web/theme.js` 在样式加载前读取同源浏览器存储中的 `synaptex.theme`，只写入 `light` 或 `dark`。无效值回到系统设置，存储受限时仍能切换本页。切换主题不会写服务配置或触发热更新。

选中分区会更新地址锚点。重建进行中刷新可返回源分区继续显示进度，关闭弹框或按 Esc 恢复主区锚点。

### 3.2 模块与回归

管理页使用浏览器原生 ES Modules。`web/console.js` 负责一次性装配和全局刷新。`api.js` 统一 HTTP 与 CSRF，`ui.js` 负责 DOM、字段错误、冲突提示和按钮状态。`state.js` 保存本页视图及草稿，`config.js` 统一检查 LLM 和源的摘要。工作区映射独立检查 `workspaces.json` 的摘要。`shell.js` 管理服务台导航和快速检索，`status.js`、`llm.js`、`sources.js`、`workspaces.js`、`memory.js`、`logs.js`、`integration.js` 分别维护七个分区。`rebuild.js` 控制重建和轮询生命周期。

开发验证在仓库根运行 `npm run build` 后执行 `node scripts/browser/run.mjs`，可在末尾传入隔离安装的 `node_modules/@synaptex/cli` 路径。脚本在仓库 `.tmp/tests` 内按独立锁文件安装 Playwright Core，启动新浏览器配置和真实 `startService` 实例。默认寻找本机 Chrome 或 Edge，也可用 `SYNAPTEX_TEST_BROWSER` 指定 Chromium 可执行文件。测试使用本地 HTTP 模拟源、模型连接响应和内存密钥存储，日志错误用单次拦截注入。输出目录包含 `report.json` 和双主题截图。验证覆盖 1280、768、390、320 像素视口、配置冲突、首次建库和重建刷新、工作区校验与保存、日志失败与恢复。

需要复现 F3 时，在包含完整历史的检出中为单次运行设置 `SYNAPTEX_TEST_PRE_F3=1`。脚本只用 `8d8dde2` 的旧 `console.js` 替换首次页面响应，其余仍使用当前服务。预期在测试连接后因 URL 草稿丢失而失败。正常回归不设该变量。

Windows CI 在 PowerShell 5.1 和 Node 24 下执行部署、托盘与服务入口测试，再运行 `node scripts/browser/windows.mjs`。它会打包并安装到独立目录，通过安装入口验证健康检查和退出，调用 `scripts/installed-smoke.mjs`，最后用已安装包跑浏览器回归。Linux 任务保留全量测试与安装冒烟。桌面托盘交互、登录自启和真实模型效果按[部署记录](deployment-acceptance.md)分别验收。

## 4. 管理页设计

### 4.1 服务状态

* 版本、运行时长、端口、数据目录、单实例/托盘状态；
* OpenViking 连通性（`/health` 与一次轻量 find）；
* 索引状态（documents/sections/source）、`/api/stats` 摘要（检索量、degraded、p50/p95、反馈）；
* 最近错误/日志入口（**P4 已实现**：`#status` 的「日志与备份：见下方『日志 / 诊断』」锚点）。

### 4.2 LLM 设置（本设计新增，必须包含）

当前实现已有 `config.llm`（`src/config.ts` 的 `DEFAULT_LLM`）与答案参数，但从未有 UI。管理页的 LLM 区块包含：

**连接**

| 字段 | 说明 | 默认 |
| :--- | :--- | :--- |
| `baseUrl` | LLM 的 HTTP 接口地址（OpenAI 兼容端点） | 现有默认（`https://llm.moontontech.net/v1`） |
| `api` | HTTP 协议：`chat-completions`（预留 responses） | `chat-completions` |
| `model` | 模型名 | `deepseek-flash` |
| **`reasoningEffort`** | **默认思考强度**：`auto`（跟随模型/服务端默认）或模型支持的档位（如 `off/low/medium/high`） | **`auto`（已拍板）**，后台可配置 |
| `apiKeyEnv` | 读取密钥的环境变量名 | `LITLLM_API_KEY` |
| API Key | 页面输入/更新/清除；**不回显**，只显示“已配置/未配置” | 空 |

**思考强度（reasoningEffort）说明**

* 这是所有 Synaptex 发起的 LLM 调用的**默认思考强度**：fast/deep 答案、以及可选的 citation verifier 都使用同一默认值；
* 管理页按模型能力展示可选档位：优先通过 DSH `dsh-llm` 的模型元数据（`resolveModelInfo` 的 `reasoning.efforts`）读取；模型不暴露能力时退回固定枚举 `auto/off/low/medium/high`，并在页面提示“未被模型确认”；
* 保存后写入 `config.llm.reasoningEffort`；发起请求时映射到 DSH `LlmCallControls.reasoningEffort`（或该 provider 的等价请求字段），未知/不支持的档位在保存或测试阶段被拒绝并给出模型支持列表；
* 后续可扩展到“按 answer.mode 覆盖”（如 fast 用 off、deep 用 medium），本期先做单一默认值。

**答案参数（可折叠高级项）**

* `answer.mode`：`auto|fast|deep`（默认 auto）；
* `answer.candidateTopK`、`answer.timeoutMs`；
* `citationCheck`（`off|heuristic|strict`）、`citationMinSupport`、`citationKeepSupport`；
* `answerability`（`off|heuristic`）与阈值；
* 工具预算（`maxToolCalls/maxSearchCalls/maxExpandCalls`）——只读展示或高级编辑。

**操作**

* 测试连接由当前服务进程调用 `GET {baseUrl}/models` 或最小 chat completion，总超时 10 秒。结果只显示成功或失败原因，不打印密钥。测试结束会清空密钥输入，保留其他草稿。保存新密钥前请重新填写。
* **保存并应用（热应用，已拍板）**：写 `config.json`（原子替换）+ 密钥安全存储后，**在进程内热重建/更新** Gateway、AnswerService、DSH 调用配置（LLM、答案参数、检索参数），无需重启服务；只有底层 DSH 运行时确实无法热更新时，才回退为“重启服务”并在页面明确提示。
* **清除密钥**：删除本地密钥，仅保留 `apiKeyEnv`。
* **状态**：当前模型、是否具备 key、最近一次测试结果/时间；`/api/answer` 是否可用（无 key 或尚未建库时返回 503，分别提示补 Key 或重建索引）。

**密钥安全（必须）**

* `config.json` **不存明文 key**。
* **已拍板：Windows DPAPI**（按当前用户加密）保存到 `dataDir/secrets/llm.bin`，文件 ACL 仅当前用户；页面只回显“已配置”。
* 兼容：继续支持 `apiKeyEnv` 环境变量（优先级：本地密钥 > 环境变量，或按实现明确并在页面显示来源）。
* 任何日志、错误、`/api/config` 输出都不包含 key；测试按钮不把 key 发到前端。

### 4.3 OpenViking 源配置（本期必须）

管理页必须能配置 OpenViking 数据源（兼容旧单源，支持多源）：

**单源（旧配置）**：`openviking.baseUrl` / `kbUri` / `project`，页面显示为默认源；
**多源**：`sources[]` 每项字段：

| 字段 | 说明 |
| :--- | :--- |
| `id` | 源唯一标识（非空、唯一） |
| `baseUrl` | OpenViking HTTP 地址（http/https，禁止 URL userinfo） |
| `kbUri` | KB 根 URI（如 `viking://resources/mlbb/battle`） |
| `project` | 归属项目 |
| `scope` | `project` / `global` |
| `enabled` | 是否参与检索 |
| `defaultProject` | 默认项目（显式或派生；必须匹配某个 enabled project source） |

**操作**

* 新增 / 编辑 / 删除 / 启停源；
* **校验**：id 非空且唯一、`baseUrl` 合法且不含凭据、`kbUri`/`project` 非空、scope 枚举、同一 `(baseUrl,kbUri)` 不重复、`defaultProject` 必须匹配 enabled project source；
* **测试连接**：对选中源做一次轻量调用（`/health` + `fs/ls` 或 `find`），显示连通性/延迟/错误；
* **应用**：热更新进程内 Gateway 的 `sources`（无需重启）；新增/修改 `kbUri`/`baseUrl` 后提示“需重建索引”，并可直接在页面触发重建（按 source 增量/全量，带进度与结果）；
* 删除源：二次确认；提示索引中该 source 的数据会在重建/prune 时清理；
* 索引状态按 source 展示 documents/sections；
* 认证：本地 dev 无鉴权；如未来接远端需要鉴权，规划 `headers`/`apiKeyEnv`（本期至少禁止 URL userinfo，不把 key 发到前端）。

### 4.4 检索与知识库

* 默认 project/scopes；
* 索引操作：`重建索引`（需确认/进度/结果）、索引状态；
* **P3 已实现（2026-12-09）——重建进度与历史**：点击「重建索引」后**每秒轮询** `GET /api/index/rebuild/status`
  （状态+phase / 当前 source / `done/total` / 文档四计数 / 耗时 / 错误摘要；idle 显示「未在重建」），`POST` 返回后进入
  `succeeded`/`failed` 即停并刷新 `GET /api/index/rebuild/history?limit=20`（`POST` 在飞期间读到上一次终态**不停**，
  否则重复重建看不到进度）；页面加载/刷新时若发现 `running` 自动接上轮询，并在 `running` 期间禁用「重建索引」按钮
  （409 `EBUSY` 提示「已有重建在运行」且**继续轮询**）。历史表 6 列（完成时间（本地时区）/耗时/结果/**范围**（全部启用源或单源）/
  文档/失败摘要：首条常显、其余 ≤5 条折叠），空态「暂无重建记录」，本表最多显示 20 条（服务端保留最近 50 次）。
  历史读写失败/坏历史以 `#rebuild-history-warnings` 的 warning 显示。失败只落本区块，不打断轮询。
* 网关参数（topK/candidateLimit/maxPerDoc/globalWeight/globalQuota/sourceTimeoutMs）。

### 4.5 记忆后端（OpenViking）——**P2 已实现（2026-12-09）**

* **载体**：`~/.openviking/ovcli.conf`（可被 `OPENVIKING_CLI_CONFIG_FILE` 覆盖）里的 **`plugin.dsh` 节**；本页只写
  `mcpEnabled / autoRecall / noAutoInject / sessionHistoryPointer` 四个键，**永远不写 `enabled` / `autoCapture`**（采集恒定）。
* **真值表**：`on` = `{mcpEnabled:true, autoRecall:true, noAutoInject:false, sessionHistoryPointer:true}`（= 插件四键默认值，
  显式 pin 到 `plugin.dsh`，避免共享 `plugin` 或 `ov.conf` legacy 段的旧值把它关掉）；`off` = 四键**取反**。
* **`off` 的真实副作用**：`mcpEnabled:false` 让插件在挂 MCP 工具与随包 skills **之前**返回 → 不挂 OpenViking 的 MCP 查询工具与
  skills；同时 `autoRecall:false` **停止自动召回**、`noAutoInject:true` **停止 profile 注入**、`sessionHistoryPointer:false`
  关掉会话历史指针。**采集与写入不受影响**（`enabled`/`autoCapture` 不在写入白名单里；采集/提交钩子在 `return` 之前注册）。
* **口径（页面必须写明）**：展示的是 **ovcli.conf 的文件层解析值**（`plugin.dsh` > `plugin` > 插件默认）；DSH 进程环境变量
  优先级更高、工作区 `.openviking/config.json` 也可能覆盖 `autoRecall`——页面不假装是「运行期实际生效值」。
* **应用**：备份 `<file>.bak-<UTC14>`（同秒 `-2` 递补）→ 原子替换（只写四键）→ **读回校验**（文本逐字相等 → 重新
  `JSON.parse` → 四键 == 目标值、`enabled`/`autoCapture` == 写前基线）→ 任一不符**回滚**到写前原文并报错。
* **恢复**：整文件回到某个备份（逐字节写回，不重新序列化；恢复前先备份当前态，恢复本身可再恢复）。**采集守卫**：若备份会改变
  `enabled`/`autoCapture`（按 `plugin.dsh` > `plugin` > 默认的有效值比较），一律 `ERESTORE` 拒绝、不写盘（采集恒定）；
  当前文件坏 JSON/形状非法时跳过该比较（坏文件本身就是恢复对象），这是「文件存在但不可解析」的**唯一补救路径**。
* **提示**：写入后**重启 DSH 生效**（本工具不 spawn、不重启 DSH）；插件安装状态按 `~/.dsh/profiles/*/package.json` 的
  `dsh.profile.bundles` 只读探测（不读 `DSH_HOME` 环境变量）。

### 4.6 日志 / 诊断 / 备份——**P4 已实现（2026-12-09）**

* **运行日志尾部**：`#logs` 面板展示进程内环形缓冲（本次进程启动后，500 条 / 256KB / 单条 ≤300 字符；`info/error`
  统一 tee，缓冲异常不影响原 logger）；`GET/HEAD /api/logs?source=buffer` 返回 8 键，`dropped` 可见，最多 200 行 / 64KB。
  **口径**：`level` 是写入通道（不是严重度）；HTTP 访问日志与部分直写 stderr 的诊断行**不进缓冲**；进程重启清空。
* **托盘日志文件（只读补充）**：`#logs` 列出 `<dataDir>/logs` 的 `tray.log` / `service.out.log` / `service.err.log`
  的存在与大小；`GET/HEAD /api/logs?source=file&name=` 只接受这 3 个固定名，读取**有界尾部**（≤64KB / ≤200 行，丢半行），
  文件不存在返回 200 空且**不创建目录**；非普通文件/打不开降级为 warning。托盘每次启动会截断 `service.{out,err}.log`。
* **结构化检索日志**：`/api/stats` 聚合已由 T5 覆盖，P4 不重复实现，面板提供入口链接。
* **配置导出（密钥脱敏）**：`GET/HEAD /api/settings/export?what=config` → 200 脱敏 `config.json`（`attachment`，**不落盘**）；
  敏感键与 `memoryTools[].headers/env` → `***`、URL userinfo 脱敏；**不导出** `ovcli.conf` 与 `secrets/llm.bin`；未知/重复 `what` → 400。
* **备份可见/下载**：`GET/HEAD /api/settings/backups` → 已有 `config.json.bak-*` 裸数组（倒序、≤200）；
  `/backups/download?name=` → 原样字节（名单成员 + 路径 + ≤1MiB 守卫；可能含连接凭据，页面提示勿外发）。
* **配置导入 / 整包数据目录备份回滚**：**仍为 backlog**（原文标「（后续）」）；P4 不做。
* **诊断**（OpenViking 连通性 / 索引完整性 / DSH 运行时 / `/mcp` 自检）：已由既有能力覆盖，P4 只做入口汇总。

### 4.7 工作区 → 知识库组映射——**2026-12-16 已实现**

* 工作区是弹框第 4 个分区，位于 OpenViking 源之后。可从命令面板或 `/settings#workspaces` 直达。超过 60 个字符的路径会在输入框下方完整换行显示。
* **页面内容**：表格展示 `路径` / `组`；组下拉来自 `GET /api/settings/sources` 返回的当前 source 列表（不新增组列表接口），缺失组显示 `xxx（源不存在）` 供修正；支持新增行、删除行、编辑路径/组、刷新、保存；行字段 `data-field="workspaces[i].path|group"` 用于定位服务端 400 的 `fields[].path`；无映射时显示空态提示。
* **接口**：`GET/HEAD /api/settings/workspaces` → `{version:1, workspaces:[{path,group}], digest}`（不写盘、无需 CSRF）；`PUT /api/settings/workspaces` body `{workspaces, expectedDigest}`（顶层只允许这两个键，条目只允许 `path`/`group`；`expectedDigest` 必填 16 位小写 hex），成功返回同 GET 最新视图；写接口沿用 CSRF 三条件；字段错 400 `EINVALID`+fields、digest 冲突 409 `ECONFLICT`、方法不符 405 `allow: GET, PUT`、缺门面/读失败 503 `EUNAVAILABLE`（详见 `docs/architecture.md` §24.2/§24.3）。
* **持久化与校验**：`<dataDir>/workspaces.json`（`{version:1, workspaces:[{path,group}]}`，同目录临时文件 + rename 原子写）；**不写入 `config.json`，不参与配置导出/备份**（导出与 `backups` 列表均不含它）；路径必须为非空绝对路径，规范化后不得重复（Windows 不区分大小写比较），最长路径段前缀匹配（`mlbb` 不匹配 `mlbb2`），保存不要求目录存在；组必须是当前 `resolveSources(config)` 的 source id（之后被删除则运行期未映射 + 日志警告，视图仍展示待修正）；**保存不做 CodeGraph 检测**（首次使用该工作区请求时检测）。
* **交互**：保存成功更新 digest/rows 并提示；409 提示冲突并重新拉取最新映射（`loadWorkspaces`）；400 通过 `showRequestError`/字段错误提示定位到字段；`refreshAll()` 以独立错误块加载映射（失败只落本区块，不影响其它分区）；`web/workspaces.js` 函数：`workspaceError`、`workspaceSourceIds`、`workspaceRowsFromView`、`blankWorkspace`、`workspaceRow`、`renderWorkspaceRows`、`renderWorkspaces`、`onWorkspacesAdd`、`loadWorkspaces`、`workspacesSaveBody`、`onWorkspacesSave`、`onWorkspacesRefresh`。
* **前端约束**：只用 `createElement`/`textContent` 等安全 API，无 `innerHTML`/`eval`/Storage/Blob；`web/settings.html` 为静态壳，不把路径/组内容预渲染进 HTML。
* **测试**：`tests/web-console-tabs.test.ts`（7 分区/顺序/ARIA/`hidden`/MCP 工具表仅 `synaptex_answer`）、`tests/web-console-workspaces-page.test.ts`（`node:vm` 假 DOM/api 行为级：load、保存成功 body 含 trim 后路径与 `expectedDigest`、409 重新拉取、400 字段级错误、安全 DOM 静态锁）、`tests/workspace-settings-api.test.ts`、`tests/workspace-export-backup.test.ts`。浏览器回归见 §3.2。

## 5. 接口草案

| 方法/路径 | 用途 |
| :--- | :--- |
| `GET /health` | 存活/版本（已有） |
| `GET /api/stats` | 检索量/延迟/degraded/反馈（已有） |
| `GET /api/settings/llm` | 返回 LLM 设置（`baseUrl/api/model/reasoningEffort/apiKeyEnv`；key 只返回 `configured: true/false`；附模型支持的思考强度列表） |
| `PUT /api/settings/llm` | 保存 HTTP 接口/模型/默认思考强度/答案参数；body 可带新 key；原子写 config + secrets |
| `POST /api/settings/llm/test` | 测试连接与思考强度是否被模型接受（不落盘、不打印 key） |
| `POST /api/settings/llm/key` | 更新/清除密钥（或并入 `PUT`） |
| `GET /api/settings/sources` | OpenViking 源列表（脱敏 baseUrl，不含密钥）+ defaultProject + 索引状态 |
| `POST /api/settings/sources` | 新增/编辑/删除/启停源（或拆为 PUT/DELETE 子路由）；校验失败 400 |
| `POST /api/settings/sources/test` | 对指定源做连通性测试（health + ls/find），不落盘 |
| `POST /api/index/rebuild` | 触发索引重建（按 source 增量/全量，带进度/结果） |
| `GET /api/index/rebuild/status` | **P3 已实现**：重建进度快照（纯内存；`state/phase/ok/startedAt/finishedAt/elapsedMs/sourceId/sourceCount/currentSource/progress/totals/errors`） |
| `GET /api/index/rebuild/history` | **P3 已实现**：重建历史（`?limit=` 缺省 20、钳位 1..50；`items/total/limit/warnings/storage`） |
| `GET /api/settings/openviking-memory` | 当前查询开关状态与配置路径（**已实现**，P2） |
| `POST /api/settings/openviking-memory` | `{queryAccess:"on"|"off"}`；采集键不动；备份+原子写（**已实现**，P2） |
| `POST /api/settings/openviking-memory/restore` | `{name}`（备份文件名）；整份文件回到该备份（**已实现**，P2/D6） |
| `GET/HEAD /api/settings/workspaces` | 工作区 → 知识库组映射视图 `{version, workspaces:[{path,group}], digest}`（**已实现，2026-12-16**） |
| `PUT /api/settings/workspaces` | 保存映射 `{workspaces, expectedDigest}`（CSRF + 乐观锁 + 原子写 `<dataDir>/workspaces.json`；400/409/403/405/503；**已实现，2026-12-16**） |
| `GET /api/integration/agents` | MCP 接入检测：手动提示词 + DSH / Claude Code / Codex 目录检测与配置片段（**已实现**；`server.tools` 仅 `synaptex_answer`） |
| `GET /api/sessions` | 会话页占位数据（本期返回未实现） |
| `POST /mcp` | MCP Streamable HTTP 查询接口（**工具面仅 `synaptex_answer`**；可选 `workspace`，正常纯文本、DSH 不可用/未产出回退 KB JSON；2026-12-16） |
| `POST /api/shutdown` | 托盘/页面请求优雅退出（本地回环 + 同源保护） |

所有写接口要求：仅回环地址、同源/自定义头校验（防 CSRF）、JSON 校验失败原样拒绝、错误不泄漏密钥。

记忆查询相关错误映射（P2）：`EUNAVAILABLE`（配置文件缺失/不可读）→ **503**；`ECONFLICT`（digest 不匹配、坏 JSON、形状非法）→ **409**；
`ERESTORE`（备份名非法/不存在/不可解析，或**备份会改变采集开关**）→ **400**；`EBACKUP` / `EWRITE`（备份或写入/读回校验失败）→ **500**，且错误体沿用
`{error:{code,message,fields?}}`，不回显文件内容。

## 6. MCP 接口与 Agent 接入

* `/mcp` 使用 MCP Streamable HTTP，复用 `src/mcp.ts` 的 `createMcpServer()` 工具定义（**2026-12-16 起工具面仅 `synaptex_answer`**，可选 `workspace`；`synaptex_search` / `synaptex_expand` 已从 MCP 撤下，对应检索/展开能力保留在 HTTP `/api/search`、`/api/section`、`/api/answer` 与内嵌 DSH 内部 KB 工具），与 stdio 共用同一份契约；工具调用直接走**本进程内**的 Gateway/AnswerService，`synaptex_answer` 经内嵌 DSH 接口执行，不 spawn 独立 DSH 进程。正常成功返回纯文本最终答案正文；内嵌 DSH 不可用/未产出答案时回退 KB 命中 JSON（不含 DSH 提示/代码结果）；带 `workspace` 时走工作区代码增强流程（`docs/architecture.md` §24）。
* DSH 接入用 `@deepseek-ai/dsh-mcp-client`：`transport: streamable-http`、`url: http://127.0.0.1:4318/mcp`、`serverName: synaptex`。
* 过渡期 stdio 入口保留为内部兼容，但**不再作为产品文档入口**；M2 实施完成后评估移除。
* 若同时使用 OpenViking 插件：建议在管理页把“查询”关掉（§4.5），保留其采集；Agent 只看到 Synaptex 的 1 个工具（`synaptex_answer`），避免上下文膨胀。

**Agent 接入（2026-12-14）**：设置弹框的 MCP 分区提供两种方式——① 手动接入：给一段提示词，用户复制到任意可对话 Agent，由 Agent 自己写 MCP 配置；② 常用工具：只读检测本机 `~/.dsh`、`~/.claude(.json)`、`~/.codex`，检测到目录后才显示“接入”按钮，点击打开配置向导（DSH YAML / Claude JSON / Codex TOML 片段 + 复制），**不自动改写外部工具配置**。目录检测与片段由 `GET/HEAD /api/integration/agents` 提供。

## 7. 无 CLI 化与迁移

目标产品入口只有：托盘图标、Web 控制台、HTTP `/mcp`。现有 CLI 子命令的迁移：

| 现有 CLI | 目标形态 |
| :--- | :--- |
| `synaptex init` | 首次启动自动创建；或管理页“初始化/修复配置” |
| `synaptex index` | 管理页“重建索引”（带进度/结果） |
| `synaptex check` | 管理页“自检”/服务状态 |
| `synaptex search/answer` | 检索页、`/api/search`、`/api/answer`、MCP 工具 |
| `synaptex start` | 托盘宿主启动（内部 launcher） |
| `synaptex mcp` | HTTP `/mcp`（stdio 仅内部兼容） |
| `synaptex dsh-check` | 管理页“内嵌 DSH 自检” |

实施后 `package.json` 的 `bin`/CLI 文档退出产品面；开发/CI 仍可用 npm scripts/内部脚本，但不对用户宣传。

> **实施状态（T7/T8，2026-12-08）**：`bin` 已删除；`init` 由首次启动自动创建取代；`index`/`check`/`search`/`answer` 的用户入口已由管理页、检索页与 HTTP API 取代；`start` 由托盘宿主直接启动 `node dist/src/server/main.js` 取代；仅 `index`/`search`/`answer`/`mcp`(stdio)/`dsh-check` 作为**内部维护命令**保留（`src/cli.ts`，不写进安装/升级说明）。

## 8. 安全与边界

* 仅绑定 `127.0.0.1`，不监听公网；托盘/页面不提供远程访问开关（如未来需要另设计鉴权）。
* 管理页写配置需要显式“应用”；写前备份（config.json、ovcli.conf），失败不部分写入。
* LLM key：DPAPI 加密存储，页面/日志/错误不泄漏；支持清除与来源显示。
* OpenViking 采集：只改查询键，绝不改 `enabled/autoCapture`；`~/.openviking` 写入前备份。
* 与 OpenViking 插件的关系：M2 只做“查询开关”管理，不接管其采集；插件仍由 DSH 加载。

## 9. 分期与验收

**Phase 1（最小可用）**

* 托盘宿主 + 单实例/自启/退出/重启；
* Web 控制台骨架（导航 + `/settings` + `/sessions` 占位）；
* **LLM 设置**（HTTP 接口/模型/默认思考强度/key/测试/保存/清除）与答案基础参数；
* **OpenViking 源配置**（单源旧配置兼容 + 多 sources 新增/编辑/启停/测试连接；热应用；按 source 重建索引）；
* HTTP `/mcp`；
* 产品文档改为“无 CLI”；内部 launcher 仅启动服务。

验收：

1. 双击/自启后托盘出现，无控制台窗口；单击打开 `/settings`；
2. 关闭页面服务仍运行；右键退出后进程与端口释放；
3. 管理页可配置 LLM 的 **HTTP 接口（baseUrl/api）**、**模型**、**默认思考强度（reasoningEffort）**与 answer 参数，并测试连接/模型能力；保存后**热生效（无需重启）**、重启后仍在；key 不回显、不落 `config.json` 明文；不支持的思考强度被拒绝并给出可选档位；
4. 管理页可新增/编辑/启停 OpenViking 源、测试连接并热应用；旧单源配置兼容；重复/非法配置（重复 id、重复 baseUrl+kbUri、无 project 等）被拒绝；新增/修改源后可触发按 source 重建索引；
5. `/mcp` 可被 DSH 以 streamable-http 接入并调用 `synaptex_answer`（2026-12-16 起 MCP 工具面仅此一个，见 §4.7/§6）；
6. 全程无需终端命令。

**Phase 2**：索引重建高级操作（进度/历史，**P3 已实现**）、记忆查询开关（**P2 已实现**）、日志与备份导出（**P4 已实现**）。

**Phase 3**：会话页（数据源 **A**，已拍板）——展示 Synaptex 自身的检索/答案/反馈请求记录：queryId、时间、project、命中 section、答案要点、延迟、反馈；DSH/OpenViking 的完整会话历史（数据源 B）不在本期，若后续需要另立设计。

## 10. 实现原则：允许重构，禁止“最小改动打补丁”

M2 不是在现有 CLI-first 代码上加一个页面/开关，而是一次**产品形态重构**；设计明确授权实现阶段重构代码，**禁止为了最小 diff 在原有路径上打补丁**。

**允许且要求**

* 拆分现有单体：`src/cli.ts`（命令解析/服务启动/内嵌 DSH 装配）、`src/http.ts`（server + 路由 + 业务拼装）、`src/config.ts`（配置加载/校验）等可以按职责重组；
* 新增清晰的服务边界（示例）：`src/server/`（HTTP server、路由、静态页）、`src/settings/`（配置模型、持久化、热应用）、`src/mcp-http/`（Streamable HTTP 传输）、`src/dsh-runtime/`（内嵌 DSH 生命周期）、`src/tray-host/`（原生 Windows 托盘宿主）；
* 删除/替换旧的用户可见 CLI 入口、旧的启动装配路径；必要时保留内部 launcher，但不得以“用户兼容”为名保留 CLI 产品面；
* 配置读写/热应用统一到一个 settings 服务（LLM、OpenViking 源、检索参数、记忆开关共用同一套校验/备份/原子写/热重建逻辑）；
* 旧代码中的重复逻辑（如多处 `loadConfig`/`buildGateway`/`startServer` 拼装）应合并为单一装配路径；
* 行为兼容通过测试锁定：现有 `/api/*` JSON、MCP 工具契约、`config.json` 兼容、`index.db` schema 与迁移语义不变（除非另有设计）。

**禁止**

* 在旧函数/旧命令上追加 `if (m2)`、布尔开关、旁路分支来“先跑起来”；
* 同时保留新旧两套 bootstrap、两套配置加载、两套路由/两套 MCP 注册；
* 以“最小改动/不破坏现有代码”为理由留下死代码、重复实现或双写路径；
* 为了省事复制一份逻辑到新模块而不迁移/删除旧实现。

**重构验收（代码审查必查）**

1. 新模块边界清晰，旧路径被替换或删除，而不是并存；
2. 没有 `if (m2)`/兼容开关式补丁；
3. 现有 API/MCP/配置/索引兼容行为有测试（新旧行为对照）；
4. 文档（architecture/plan/README/本设计）同步到重构后结构；
5. 若某段旧代码暂不能删，必须写明原因、负责人与删除条件，不能长期双轨。

## 11. 已拍板事项

**已拍板（2026-12-07）**

1. 托盘宿主：**A. Windows 原生宿主**（.NET/WinForms 或 PowerShell + NotifyIcon）；
2. LLM key 存储：**Windows DPAPI 本地加密**（`dataDir/secrets/llm.bin`，仅当前用户可读）；
3. 配置应用：**热应用**（进程内重建 Gateway/AnswerService/DSH 调用配置；底层不支持时才回退重启并提示）；
4. 默认端口：**4318**；开机自启：默认关闭（安装时可选）；
5. 会话页数据来源：**A**——展示 Synaptex 自身请求记录（`retrieval_log` / `feedback` / `/api/stats`）：按 queryId/时间/project 展示一次检索/答案的 query、命中 section、答案要点、延迟、反馈；不接 DSH/OpenViking 完整会话（B 后续如需另立项）；
6. 默认思考强度：缺省 **`auto`**，后台可配置；本期不做按 answer.mode 分档（后续再加）。

**需求补充（2026-12-07）**

* 管理页必须可配置 **OpenViking 源**：单源旧配置兼容 + 多 `sources[]` 新增/编辑/启停/测试连接/热应用，新增或修改源后可按 source 重建索引（见 §4.3）；已纳入 Phase 1 范围。

> 至此设计无阻塞待拍板项；实现细节（如托盘宿主选用 .NET 还是 PowerShell、热应用的重建边界）在实现计划中确定，不改变上述产品决策。

## 12. 实现状态（M2 Phase 1 · T1–T8，2026-12-08；Phase 2 · P2–P4，2026-12-09；2026-12-16 工作区代码增强）

> 落地基线：T1-T4 已完成；T5 交付「页面 + 静态服务 + 设置/索引 HTTP 路由 + CSRF」；**`/mcp` 由 T6 落地**（§12.1/§12.3）；**T7 完成无用户 CLI 迁移**（8 → 5 条内部维护命令）；**T8 落地 Windows 原生托盘宿主**（§12.5）；T9 收口完成。**Phase 2 P2「记忆查询开关」**（§4.5/§12.6，`docs/architecture.md` §21）、**P3「重建进度/历史」**（§4.4/§12.7，§22）、**P4「日志与备份导出」**（§4.6/§12.8，§23）均已实现。
> 代码指针均相对 `src/`（行号以本文落盘时为准；测试见 `tests/web-console-*.test.ts`、`tests/http-csrf.test.ts`、`tests/mcp-http*.test.ts`、`tests/tray-host*.test.ts`、`tests/openviking-memory*.test.ts`、`tests/rebuild-monitor*.test.ts`、`tests/logs-*.test.ts`、`tests/settings-export-api.test.ts`）。

### 12.1 §3 页面与导航

| 路由 | 状态 | 实现位置 |
| :--- | :--- | :--- |
| `/` | **已实现（保留检索页 + 统一导航/样式链接）** | `web/index.html`；`server/static.ts` 的 `PAGE_ROUTES` |
| `/settings` | **已实现（服务台壳：左侧可收起服务入口 + 右上角“状态与设置”非全屏弹框；弹框内部左侧为 7 个设置分区，`#workspaces` 位于 `#sources` 后，含 MCP 接入）** | `web/settings.html`、`web/console.js`、`web/console.css` |
| `/sessions` | **旧入口兼容**：302 → `/settings#sessions`；会话占位已并入服务台视图（不取数、不造假数据） | `src/server/routes-console.ts`、`web/settings.html` |
| `/mcp` | **已实现（T6）**：`POST` Streamable HTTP（无状态、JSON 响应、无 `Mcp-Session-Id`）；非 POST → `405` + `allow: POST`；`/mcp/` → 404 | `src/mcp-http/`；`server/router.ts` 挂载（详见 `docs/architecture.md` §18） |

* 旧顶部导航（`nav.syn-nav`）只保留在检索页；服务台使用独立的顶部栏 + 左侧服务导航（`syn-topbar` / `syn-app-nav`）。`/sessions` 仅做兼容跳转，不再有独立静态旧页。

### 12.2 §4 管理页区块

| 设计条目 | 状态 | 说明 / 指针 |
| :--- | :--- | :--- |
| §4.1 版本/运行时长/端口/数据目录 | 已实现 | `GET /api/settings/overview`（`server/overview.ts`） |
| §4.1 OpenViking 连通性 | 已实现（默认不探测） | 页面按钮触发 `POST /api/settings/sources/test`；overview 仅 `?probe=1` 才探测 |
| §4.1 索引状态 + `/api/stats` 摘要 | 已实现 | overview 的 `index` / `stats` 段（复用 `HttpIndex`，读失败退零值） |
| §4.1 最近错误/日志入口 | **已实现（P4）** | `#status` 的入口锚点 + `#logs` 面板（缓冲尾部 / 托盘文件只读尾部 / 导出 / 备份） |
| §4.2 LLM 全字段 + 测试连接 + 保存/清除 + 答案参数（可折叠） | 已实现 | `web/settings.html` 的 `#llm`；`GET/PUT /api/settings/llm`、`POST /api/settings/llm/test`（`server/routes-settings.ts`） |
| §4.2 key 不回显/不落明文/来源显示 | 已实现 | 视图无 key 字段；`type="password"` 输入永不回填；落盘 `config.json` 无 key（I2 canary 断言） |
| §4.2 思考强度按模型能力展示/校验 | 已实现 | `availableReasoningEfforts` + `source==='fallback'` 提示；非法档位 400 + 可选档位 |
| §4.3 单源/多源、增删改启停、测试连接、热应用、按 source 重建、索引状态 | 已实现 | `GET/PUT /api/settings/sources`、`POST /api/settings/sources/test`、`POST /api/index/rebuild` |
| §4.3 删除源二次确认 | 已实现 | 行内「删除」+ 保存时确认（`window.confirm`） |
| §4.4 检索/知识库参数（topK/网关权重等） | **未实现**（无写路由，页面不提供输入框） | 避免"有 UI 无接口"的假功能 |
| §4.4 重建进度/历史（P3） | **已实现（P3，2026-12-09）** | `web/settings.html` 的 `#rebuild-status`/`#rebuild-history`（都在 `#sources` 内）；`GET /api/index/rebuild/{status,history}` + 页面 1s 轮询（`src/settings/rebuild-monitor.ts`，见 `docs/architecture.md` §22） |
| §4.5 记忆后端查询开关 | **已实现（P2，2026-12-09）** | `web/settings.html` 的 `#memory`；`GET/POST /api/settings/openviking-memory`、`POST …/restore`（`src/settings/openviking-memory.ts`，见 `docs/architecture.md` §21） |
| §4.6 日志在线查看 / 配置导出 / 备份可见下载 | **已实现（P4，2026-12-09）** | `#logs` 面板 + `GET/HEAD /api/logs`、`/api/settings/export?what=config`、`/api/settings/backups`、`/api/settings/backups/download`（`src/service/{log-buffer,diagnostics}.ts`，见 `docs/architecture.md` §23） |
| §4.6 配置导入 / 数据目录整包备份回滚 | **backlog**（原文标「（后续）」） | P4 不做；不伪造入口 |
| §4.7 工作区 → 知识库组映射编辑页 | **已实现（2026-12-16）** | `#workspaces` 分区 + `GET/HEAD/PUT /api/settings/workspaces`（`src/workspace/{store,settings}.ts`、`src/server/routes-settings.ts`；见 `docs/architecture.md` §24.2/§24.3 与 §12.9） |

### 12.3 §5 接口草案

| 草案条目 | 状态 | 实际契约 |
| :--- | :--- | :--- |
| `GET /api/settings/llm` | 已实现 | `LlmSettingsView`（无 key 字段、无 digest） |
| `PUT /api/settings/llm` | 已实现 | `LlmSettingsSaveInput` → `LlmSettingsSaveResult` |
| `POST /api/settings/llm/test` | 已实现 | 200 + `{ok,latencyMs,model,detail?}`；连接失败也是 200 |
| `POST /api/settings/llm/key` | **未实现（按裁决并入 PUT）** | 清除密钥 = `PUT {clearKey:true}`（Q2） |
| `GET/PUT /api/settings/sources`、`POST .../test` | 已实现 | 形状见 `docs/architecture.md` §16.5 |
| `POST /api/index/rebuild` | 已实现（同步执行） | 200 + `SourcesRebuildResult`；并发 409 `EBUSY` |
| `GET /api/settings/overview` | 已实现 | 形状见 `docs/architecture.md` §17.2 |
| `GET /api/sessions` | 已实现（恒定占位） | `{supported:false, reason:'coming in Phase 3', items:[]}` |
| `POST /api/shutdown` | 已实现 | 202 `{ok:true, closing:true}`；先写响应再退出 |
| `GET /api/settings/openviking-memory` | **已实现（P2）** | `OpenVikingMemoryView`（视图键集见 `docs/architecture.md` §21.4；不含任何凭据） |
| `POST /api/settings/openviking-memory` | **已实现（P2）** | `{queryAccess:'on'|'off', expectedDigest?}` → `{applied,noop,queryAccess,changed,backupPath?,digest,restartRequired,view}` |
| `POST /api/settings/openviking-memory/restore` | **已实现（P2）** | `{name \| backup, expectedDigest?}` → `{restoredFrom,…}`；整文件回备份，恢复前先备份当前态 |
| `GET/HEAD /api/logs` | **已实现（P4）** | `?source=buffer\|file&name=&limit=` → 8 键视图；`source` 缺省 buffer；固定 3 个托盘日志名；≤200 行/64KB；400/405/503/500（`docs/architecture.md` §23.4） |
| `GET/HEAD /api/settings/export?what=config` | **已实现（P4）** | 200 脱敏 `config.json` 裸文本 + `attachment`；不落盘；`what` 非法/重复 → 400；>1MiB → 400；缺依赖/坏 JSON → 503 |
| `GET/HEAD /api/settings/backups` | **已实现（P4）** | 200 **裸数组** `[{name,createdAt,size}]`（倒序、≤200、无 path/内容）；503（缺 `listBackups`） |
| `GET/HEAD /api/settings/backups/download?name=` | **已实现（P4）** | 200 原样字节 + `attachment; filename="<name>"`；名单成员/路径/≤1MiB 守卫；非法 400、读失败 503 |
| `GET/HEAD/PUT /api/settings/workspaces` | **已实现（2026-12-16）** | GET/HEAD 200 `{version,workspaces,digest}`；PUT 200 同视图（原子写 `<dataDir>/workspaces.json`；400/409/403/405/503）；`src/workspace/store.ts`、`routes-settings.ts`；契约见 `docs/architecture.md` §24.2/§24.3 |
| `POST /mcp` | **已实现（T6；2026-12-16 工具面切换）**：MCP Streamable HTTP，JSON-RPC 2.0、无 session、JSON 响应；工具面仅 `synaptex_answer`（可选 `workspace`；正常纯文本/回退 KB JSON），协议与工具面见 `docs/architecture.md` §18/§24.8 | — |

### 12.4 与设计的偏差（已裁决 / 已登记）

1. 写接口的 `Origin` 允许集是**同端口回环三写法**（`127.0.0.1` / `localhost` / `[::1]`），设计 §4 只写 `127.0.0.1`（Q3 裁决：同一监听器的同源等价写法，端口强校验）。
2. overview 的 `tray` 段固定 `{supported:false, reason}`：托盘宿主是独立进程，服务侧不可探测（Q7，不假装有数据）。
3. `/settings` 加 `Content-Security-Policy`；`/` 不加（内联脚本页，加 CSP 只能 `'unsafe-inline'`，Q9）；`/sessions` 只是 302 兼容跳转。
4. 页面**不提供**无接口能力的输入项。**已收口**：记忆开关（P2）、重建进度/历史（P3）、日志查看/导出/备份下载（P4）均已随各自接口上线；网关/检索参数仍无写接口、页面继续不提供。
5. `/mcp` **不复用**控制台 CSRF：MCP 客户端非浏览器（不带 `Origin` / `X-Synaptex-Request`），套用守卫会让 DSH 全部 403；仍只 bind 回环，控制台写接口守卫不受影响（`docs/architecture.md` §18.3）。
6. `dsh-check`（内嵌 DSH 自检）**无页面等价物**：它是内部维护命令（`node dist/src/cli.js dsh-check`），管理页只展示 DSH profile 路径与 answer 开关，不提供触发自检的接口（`docs/architecture.md` §19.1）。
7. 2026-12-16：MCP 工具面由 3 个收窄为仅 `synaptex_answer`（破坏性变更）；正常返回纯文本、DSH 不可用/未产出回退 KB 命中 JSON；`synaptex_search`/`synaptex_expand` 保留为 HTTP 与内嵌 DSH 内部能力（`docs/architecture.md` §24.1/§24.8）。

### 12.5 T7 / T8 实现状态（2026-12-08）

| 项 | 状态 | 证据 / 指针 |
| :--- | :--- | :--- |
| 用户面退出（无 CLI） | **已实现（T7）** | `package.json#bin` 删除；`src/cli.ts` 只剩 5 条内部维护命令（`index` / `search` / `answer` / `mcp` / `dsh-check`）；`tests/t7-independent.test.ts` 锁「README 零裸用户命令」 |
| 托盘四件套（vbs / ps1 / install.ps1 / README） | **已实现（T8）** | `tray-host/`：`synaptex-tray.vbs`（无控制台启动）→ `synaptex-tray.ps1`（NotifyIcon + 守护 + 五项菜单）→ `install.ps1`（启动文件夹自启，三条件删除守卫）；静态/函数级证据见 `tests/tray-host*.test.ts` |
| 门禁耦合 | **已实现（T8）** | 托盘只调 `node dist/src/server/main.js` 与 `/health`、`POST /api/shutdown`；不 spawn 业务、不 boot DSH |
| 发布物边界 | **已登记（R-61）** | `tray-host/` **不随 npm 包发布**（`package.json#files` 与 `release.mjs` 白名单均不含；`npm pack` 156 项），随仓库使用（`docs/architecture.md` §13/§20.5） |

### 12.6 Phase 2 · P2 记忆查询开关（2026-12-09，已实现）

| 项 | 状态 | 证据 / 指针 |
| :--- | :--- | :--- |
| 门面（视图 / 写事务 / 恢复） | **已实现** | `src/settings/openviking-memory.ts`（`createOpenVikingMemory`）；真值表与事务见 `docs/architecture.md` §21.2/§21.3 |
| HTTP 三条路由 | **已实现** | `GET/HEAD /api/settings/openviking-memory`、`POST` 同路径、`POST …/restore`；契约与错误映射见 §5/§12.3 与 `docs/architecture.md` §21.4 |
| 管理页区块 `#memory` | **已实现** | `web/settings.html` + `web/memory.js`（只读视图 / 应用 / 恢复 / 备份选择 / 重启提示）；静态锁 `tests/web-console-memory-page.test.ts` |
| 装配与注入 | **已实现** | `startService({ openvikingMemory })` → `consoleDeps.openvikingMemory`（构造期零 IO）；e2e `tests/openviking-memory-service.test.ts` |
| 用例 | **+114（1036 → 1150）** | `tests/openviking-memory.test.ts`（60）、`openviking-memory-api.test.ts`（29）、`openviking-memory-service.test.ts`（11）、`web-console-memory-page.test.ts`（11）、`openviking-memory-gaps.test.ts`（3） |

**已知限制（如实登记）**

1. 浏览器回归覆盖记忆分区的进入和布局。记忆开关的应用、恢复和冲突提示仍需人工点验。
2. **跨进程写窗口**：`ovcli.conf` 的写事务只在**本进程内**用 digest 乐观锁 + 临时文件原子替换保护；另一个进程（如用户手改、DSH 插件自身）在「读 → 写」窗口内改名/改内容时，最后写入者胜出——旧值可从 `.bak-*` 备份恢复。
3. **插件探测只认默认 DSH 根**：按 `~/.dsh/profiles/*/package.json` 只读探测；不读 `DSH_HOME` 环境变量（会被内嵌 boot 覆写），自定义 DSH home 暂不支持。
4. **视图口径**：显示的是 `ovcli.conf` 文件层解析值，不是 DSH 运行期实际生效值（env 优先级更高、工作区 `.openviking/config.json` 可覆盖 `autoRecall`）。

### 12.7 Phase 2 · P3 索引重建进度/历史（2026-12-09，已实现）

| 项 | 状态 | 证据 / 指针 |
| :--- | :--- | :--- |
| 门面（状态机 / 历史） | **已实现** | `src/settings/rebuild-monitor.ts`（`createRebuildMonitor`）；状态机/phase 见 `docs/architecture.md` §22.2，历史文件见 §22.3 |
| HTTP 两条只读路由 | **已实现** | `GET/HEAD /api/index/rebuild/{status,history}`（无需 CSRF；`limit` 钳位）；契约见 `docs/architecture.md` §22.4 |
| 管理页区块（`#sources` 内） | **已实现** | `web/settings.html` 的 `#rebuild-status`/`#rebuild-history` + `web/rebuild.js` 1s 轮询；静态锁 `tests/rebuild-monitor-page.test.ts` |
| 装配与注入 | **已实现** | `startService({ rebuildMonitor })` → `createRebuildMonitor` → `sourcesSettings` + `consoleDeps.rebuildMonitor` + `ServiceHandle.rebuildMonitor`（构造期零 IO）；e2e `tests/rebuild-monitor-service.test.ts` |
| 用例 | **+101（1150 → 1251；95 开发 + 6 独立测试）** | `tests/rebuild-monitor.test.ts`（49）、`rebuild-monitor-api.test.ts`（20）、`rebuild-monitor-service.test.ts`（10）、`rebuild-monitor-page.test.ts`（16）、`tests/rebuild-monitor-independent.test.ts`（6，真实 HTTP/monitor/坏历史 + `node:vm` 真跑轮询调度）；F1 的轮询停止判定由 `node:vm` **真跑纯函数** + 静态锁双保险 |

**已知限制（如实登记）**

1. **进程重启后 running 不保留**：状态机是纯内存，重启后 `status` 回到 `idle`（历史跨进程保留，不伪造上次运行）。
2. **历史写失败 best-effort**：只记 `lastHistoryError` + 一行日志，`POST` 仍成功；该次运行可能缺一条历史。
3. **错误摘要上限**：状态视图 ≤3 条、历史 ≤5 条、单条 ≤300 字符；完整文档级失败仍在重建响应的 `sources[].failed` 里。
4. **无取消/暂停/异步队列**：重建仍是同步 HTTP 调用（页面等待上限 180s），监控只观测不能中断；重复点击得到 `EBUSY`。
5. **单实例内存口径**：同一 `dataDir` 多进程各持一份状态机（互斥只在进程内），历史文件按最后写入者胜出。

### 12.8 Phase 2 · P4 日志与备份导出（2026-12-09，已实现）

| 项 | 状态 | 证据 / 指针 |
| :--- | :--- | :--- |
| 环形缓冲 + tee | **已实现** | `src/service/log-buffer.ts`（500 条 / 256KB / 单条 300 / `dropped` / 深拷贝）；`startService` 的 `info/error` 唯一 tee 点（`src/service/service.ts`）；`ServiceHandle.logs` |
| 只读诊断门面 | **已实现** | `src/service/diagnostics.ts`（日志尾部/文件尾部/导出/备份）；`DiagnosticsFs` 注入；日志目录 `realpath(dataDir)` 根锚定 + `O_NOFOLLOW` + 有界尾读 |
| HTTP 四条只读路由 | **已实现** | `GET/HEAD /api/logs`、`/api/settings/export?what=config`、`/api/settings/backups`、`/api/settings/backups/download?name=`（无需 CSRF；契约与错误映射见 §5/§12.3 与 `docs/architecture.md` §23.4） |
| 管理页 `#logs` 面板 | **已实现** | `web/settings.html` 的 `#logs`（缓冲尾部/刷新/托盘 3 文件只读尾部/导出/备份/两路错误态/告警）+ `#status` 入口；静态锁 + 服务级 e2e `tests/web-console-logs-page.test.ts` / `tests/logs-service.test.ts` |
| 装配与注入 | **已实现** | `startService({ diagnostics })` → `createLogBuffer` + `createDiagnostics` → `consoleDeps.logs` + `ServiceHandle.logs`（构造期零 IO）；e2e `tests/logs-service.test.ts` |
| 用例 | **+194（1251 → 1445；183 开发 + 11 独立）** | `log-buffer`（33）、`diagnostics`（51）、`logs-api`（24）、`settings-export-api`（43）、`logs-service`（12）、`web-console-logs-page`（20）、`p4-independent`（11，真实 HTTP/磁盘/坏文件/`node:vm`） |

**已知限制（如实登记）**

1. **旁路日志不进缓冲**：HTTP 访问日志、请求级 500、快照降级、MCP 内部错误、DSH boot 诊断直接写 stderr；页面文案已注明。
2. **`level` 是写入通道不是严重度**：`[answer] …` 走 `error` 通道，页面显示 error 徽标但语义是通道。
3. **托盘日志每次启动截断**：`service.{out,err}.log` 只保留本次进程输出；尾部读取如实返回 `sizeBytes`/`truncated`。
4. **备份下载原样字节**：可能含 `memoryTools[].headers/env` 凭据；仅本机回环、无 CORS、名单守卫，页面提示勿外发；不含 `secrets/llm.bin`。
5. 浏览器回归覆盖日志刷新、单路读取失败与恢复、保存后的备份列表。查看托盘日志尾部、配置导出和备份下载的点击交互仍需人工点验。
6. **竞态残余**：日志侧已用根锚定 + `O_NOFOLLOW` 收窄；备份下载 `lstat→statFile→readFile` 仍有极小窗口（P4-C F5），本机单用户信任边界。
7. **不做**：配置导入、`<dataDir>` 整包备份/回滚（design `:202` 标「（后续）」）、日志轮转/级别配置/远程上报（backlog）。
8. **POSIX 权限**：备份/导出未在 Windows 之外实测 `0o600`；`deepRedact` 对 `Date/Buffer/undefined` 宿主注入形态不特殊处理（生产 raw 来自 JSON）。

### 12.9 工作区代码增强与 `synaptex_answer` 一站解答（2026-12-16，已实现）

| 项 | 状态 | 证据 / 指针 |
| :--- | :--- | :--- |
| 工作区映射存储 `<dataDir>/workspaces.json` | **已实现** | `src/workspace/store.ts`（校验/规范化/最长前缀/原子写）、`src/workspace/settings.ts`（view/save 门面）；错误/字段见 `docs/architecture.md` §24.2 |
| HTTP 三条路由 `GET/HEAD/PUT /api/settings/workspaces` | **已实现** | `src/server/routes-settings.ts`（CSRF/字段白名单/409/405/503）；`tests/workspace-settings-api.test.ts`、`tests/workspace-export-backup.test.ts` |
| 设置页 `#workspaces` 分区 | **已实现** | `web/settings.html`（第 4 分区，位于 `#sources` 后；弹框 7 分区）、`web/workspaces.js`（安全 DOM、字段级错误、409 刷新）；`tests/web-console-tabs.test.ts`、`tests/web-console-workspaces-page.test.ts` |
| 工作区→组 + CodeGraph + 代码工具 + DSH workspace 流程 | **已实现** | `src/workspace/*`、`src/answer/workspace.ts`、`src/answer/dsh-answerer.ts`、`src/answer/tool-state.ts`、`src/gateway.ts`（`workspaceScope`）；契约见 `docs/architecture.md` §24 |
| MCP 工具面切换与 KB 回退 JSON | **已实现** | `src/mcp.ts`（仅 `synaptex_answer` + 可选 `workspace`、纯文本、回退 KB JSON、DSH 错误段过滤）、`src/integration/agents.ts`；`tests/mcp-workspace.test.ts`、`tests/mcp.test.ts`、`tests/agent-integration.test.ts` |
| 装配与热应用复用 | **已实现** | `startService` 构造一次 `WorkspaceRuntime` 并跨热应用保留（`src/service/service.ts`、`src/service/assemble.ts`）；CLI `commandMcp` 同装配（`src/cli.ts`）；`tests/workspace-runtime-reuse.test.ts`、`tests/workspace-cli-mcp.test.ts` |
| 测试 / 门禁 | **已实现** | 全量 `npm test` 1587 项 / 109 测试文件 / 0 fail / 1 skipped（2026-12-16）；真实 CodeGraph 手工冒烟证据 `.tmp/workspace-code-answer/smoke-report.md`（不纳入自动门禁） |

**已知限制（如实登记）**

1. 工作区映射页已补浏览器回归，覆盖分区直达、字段错误、保存、刷新和长路径。工作区文件的 409 冲突使用 `node:vm` 和真实 HTTP 接口验证。
2. 带 `workspace` 的真实内嵌 DSH/LLM 端到端未在无 key 环境执行（无 key 时走 KB 回退路径已真实端到端验证）；代码工具/CodeGraph 真实 backend 与 DSH 工具注册已分别真实/离线验证，完整模型调用待人工/有 key 时验收。
3. CodeGraph CLI 会从工作区路径向上解析已索引项目；位于已索引仓库内的临时/子目录工作区可能解析到祖先项目索引（2026-12-16 冒烟观察）；无自身索引的独立工作区按未初始化处理（离线单测覆盖）。
4. F1（`git grep` 参数误带 `-s` 导致 git 2.56.1 exit 129）已于 2026-12-16 修复并完成真机复验：`code_grep` 在无 `rg` 的 git 仓库走 `git grep`，参数为 `-C <workspace> grep --no-color -n -F -I -C <n> -e <pattern> -- <path>`（无 `-s`）；`tests/workspace-code-tools.test.ts` 有完整参数序列严格断言。
5. `git grep` 仅覆盖已跟踪文件：无 `rg` 时未跟踪文件不会被 `code_grep` 命中（内置扫描只在非 git 目录或 `git grep` 失败时使用，会包含未跟踪文件并跳过排除目录/符号链接/二进制/>1MiB）；提供 `rg` 时优先走 `rg`。
6. CLI stdio 端到端未自动执行（静态装配锁 + 无索引最小退出用例）；真实 stdio 客户端会话待人工。
