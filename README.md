# Synaptex

本地知识检索网关。将本机 Markdown 目录或 OpenViking 知识库转成**章节级指针**，并按需用内嵌 DSH Agent 生成 **1~5 条最小关键点 + citations**，减少 Agent 读长文、占上下文。

> **使用入口**　从 Windows 托盘打开服务台 `/settings`，也可以直接使用检索页 `/` 或 HTTP `/mcp`。服务台的「状态与设置」弹框可配置 LLM、知识源、工作区和 MCP 接入。HTTP、Web、MCP 与内嵌 DSH 共用一个 Node 进程，无用户 CLI。
>
> **T7 已落地（2026-12-08）**：包内**无用户 bin**；用户入口 = 托盘宿主（T8）+ Web 控制台 + `POST /mcp`。旧命令只剩**内部维护**形态（`node dist/src/cli.js <cmd>`，见文末「内部维护命令」），不得写进安装/升级/发布说明。
>
> **T8 已落地（2026-12-08）**：托盘宿主已交付——**双击 `tray-host/synaptex-tray.vbs`** 即启（**无控制台窗口**、无需终端）；单击图标打开管理页、右键五项菜单、退出先优雅停服务。功能/排障/自启见 [tray-host/README.md](tray-host/README.md)。`tray-host/` **0.2.0 起随 npm 包发布**（覆盖 R-61 旧决定；`package.json#files` 与发布检查白名单均包含，已装包内的托盘入口由 `deploy/install.ps1` 创建快捷方式）。
>
> **T9 收口（2026-12-08）**：**R-48 已修** —— `index.db` 损坏（非 SQLite）时**降级不崩**：服务照常启动、只打一条「索引库不可读」日志，检索/控制台正常、`/api/answer` 503、重建仍映射 500 `EINDEX`；并补测 R-38/R-41/R-49/R-50/R-53/R-60。门禁：`npm test` **1036 项（78 个测试文件）/ 1035 pass / 1 skip / 0 fail**。
>
> **0.2.0 本地部署/更新（2026-12-21）**：包内开始携带 `tray-host/` 与 `deploy/`；新增 Windows 部署/更新/卸载/状态脚本（[deploy/README.md](deploy/README.md)）。修复 `POST /api/shutdown` 的退出码（原为 Node 顶层 await 未决 13，现为 0）；`npm test` 改为显式测试文件 glob，Node 24.9+ 与 Node 26 可运行。本地部署验收记录见 [docs/deployment-acceptance.md](docs/deployment-acceptance.md)。

## 文档

* [内嵌知识库架构和实测](docs/embedded-retrieval.md)、[优化进展](docs/optimization-plan.md)、[问答评测](docs/quality-evaluation.md)、[检索实验](docs/retrieval-experiments.md)和[部署验收](docs/deployment-acceptance.md)。本地目录支持混合检索，远端源保持原有检索策略。

* [架构说明](docs/architecture.md)：组件、数据模型、索引/检索/答案流程图、接口与限制。
* [后续开发计划](docs/development-plan.md)：M1 答案质量、多 KB/范围、记忆工具联邦、发布；M2 常驻桌面服务与 Web 控制台（设计）。
* [M2 设计：常驻桌面服务与 Web 控制台](docs/web-console-design.md)：托盘图标、管理页/会话页、HTTP MCP、LLM 设置、无 CLI 化（设计定稿）。
* [M2 Phase 1 实施任务清单](docs/m2-implementation-plan.md)：**§0 为全部需求/限制/决策的唯一来源**；任务/写域/依赖/门禁/验收，按本文开发到完成。
* [M2 Phase 1 详细实现规格](docs/m2-phase1-spec.md)：当前代码重构映射、Settings/LLM/DSH profile/DPAPI/源配置/API/页面/HTTP MCP/托盘/测试的落地契约。

## 要求

* Node `>=24.9.0 <25`（`package.json#engines`，发布目标是 Node 24 LTS）；开发机 Node 26 可构建/测试，但 `/api/answer` 与发布冒烟以 Node 24 为准。
* 知识源可选本地 Markdown 目录或 OpenViking。预设源仍为 `http://127.0.0.1:1933` 上的 `viking://resources/mlbb/battle`。只用本地目录时无需启动 OpenViking。
* `/api/answer` 需要 LLM key（默认环境变量 `LITLLM_API_KEY`）；纯检索不需要 DSH/LLM。

## 工作区独立文档索引

同一项目的多个分支可以分别检出到不同的目录。在希望启用的工作区根目录提交 `.synaptex/config.json` 即可，不需要在服务台注册知识源。只在可信的工作区启用。

```json
{
  "version": 1,
  "include": ["README.md", "docs/**/*.md"],
  "exclude": ["docs/archive/**"]
}
```

路径相对工作区根目录，用 `/` 分隔。支持 `*`、`?` 和独立路径段 `**`。必填 `include`，可省略 `exclude`，排除优先。只收录不超过 8 MiB 的 UTF-8 Markdown，跳过隐藏项、node_modules 和链接。建议在仓库根目录的 `.gitignore` 加入以下两行，避免提交数据库和辅助文件。

```gitignore
/.synaptex/*
!/.synaptex/config.json
```

在 MCP 调用 `synaptex_answer` 时传入实际检出目录，例如 `{"workspace":"D:/Projects/Game-release","query":"伤害如何计算？"}`。只检查指定根目录。首次访问自动创建 `.synaptex/index.db`，开始监听并校验当前内容。全文就绪即可搜索，首次建库超出请求时限时会提示稍后重试。向量由本机 Ollama 的 bge-m3 在后台补齐，缺失时使用全文检索。启用回答模型后，候选文档内容会发给已配置的回答模型。

有配置时只用本工作区文档，跳过全局知识源、工作区映射和代码工具。无回答模型时返回本库检索结果。非法配置会报错。删除配置会停止监听并保留数据库，下次请求沿用旧工作区流程。空闲 30 分钟释放连接，重新访问时自动校验。工作区索引不参与全局检索页的查询和重建。

在服务台「检索」选择工作区，或输入已配置的根目录绝对路径。点击命中标题即可预览带格式的 Markdown。参见[使用与排障](docs/knowledge/workspace-documents.md)和[开发任务及验证](docs/workspace-knowledge.md)。

## 安装

### Windows 本地部署（推荐）

前置：Windows 10/11、**Node 24.x**（`>=24.9.0 <25`）`node.exe` 在 `PATH` 首位、`npm.cmd` 可用。先拿到发布包 `synaptex-cli-0.2.0.tgz`（由维护者按下文构建和检查后打包，或包管理方提供）。

```powershell
$pkg = (Resolve-Path .\synaptex-cli-0.2.0.tgz).Path
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\install.ps1 -Package $pkg
# 可选：-InstallDir "D:\Apps\Synaptex" -DesktopShortcut -Autostart
```

`install.ps1` 会安装运行依赖到安装目录（默认 `%LOCALAPPDATA%\Programs\Synaptex`）、先在隔离数据目录做真实健康检查（`/health` 200 → `/api/shutdown` 202 → 退出码 0）、写安装标记并创建开始菜单快捷方式。完整流程、安全边界见 [deploy/README.md](deploy/README.md)。

1. 从开始菜单启动 **Synaptex** → 托盘图标出现（无控制台窗口），单击或右键「打开管理页」→ `http://127.0.0.1:4318/settings`。
2. 在管理页配置「知识源」，测试连接并保存。本地目录首次使用要点击「重建索引」。打开 `http://127.0.0.1:4318/` 即可检索。需要生成回答时再配置 LLM。
3. MCP 客户端（DSH 等）指向 `http://127.0.0.1:4318/mcp`（Streamable HTTP，MCP 唯一入口）；stdio `mcp` 仅为内部兼容。
4. 安装/更新后的运行态、快捷方式归属：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\status.ps1`。卸载：`deploy\uninstall.ps1`（默认保留数据目录，`-PurgeData` 才删）。
5. 开机自启默认**关闭**（安装时加 `-Autostart` 可在启动文件夹创建 `Synaptex 托盘.lnk`；之后也可用已安装包内 `tray-host\install.ps1 -Enable/-Disable` 开关；不写注册表）。

### 从源码（开发）

> 开发/排障：`npm run serve`（= `node dist/src/server/main.js`）直接起服务，托盘会以 attach 只读模式托管（不接管/不 kill）；也可直接双击仓库内 `tray-host/synaptex-tray.vbs` 或运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File tray-host\synaptex-tray.ps1`（可见控制台）。设计见 [web-console-design.md](docs/web-console-design.md)。

```powershell
npm ci              # 按 package-lock.json 安装（开发机 Node 26 也可）
npm run build       # tsc → dist/
npm run serve       # 启动服务入口 http://127.0.0.1:4318（= node dist/src/server/main.js）
```

`npm ci` 需要访问公共 registry（DSH 依赖为 `0.2.2-rc.5` rc 包）；日常开发与 CI 统一用 `npm ci`，不要用 `npm install` 改写 lockfile。服务入口只有 `dist/src/server/main.js`；`dist/src/cli.js` 仅供内部维护（见文末）。

### 发布物（维护者打包）

发布形态是 `@synaptex/cli` 的 npm 包（**包内无用户可执行入口**：`package.json` 不声明 `bin`）。内网 registry 与凭据由发布方持有，安装/发布动作不在本仓库执行：

```powershell
npm ci
npm run build
npm test
node scripts/cli-probe.mjs --self-test
npm run release:check  # 检查当前构建的包清单，必须含 dist/src/server/main.js
npm pack               # 门禁通过后生成 tgz，不发布
```

包内只含 `dist/`（不含 `dist/tests/`）、`profiles/`、`web/`、`tray-host/`、`deploy/`、`README.md`、`CHANGELOG.md`、`LICENSE`、`NOTICE`（清单项数与字节数以 `node scripts/release.mjs --check --skip-build` 实测为准）。**没有** `synaptex` 可执行入口；服务入口是包内 `dist/src/server/main.js`（`node dist/src/server/main.js`）；`dist/src/cli.js` 仅为内部维护产物。`tray-host/` 随包发布，供 `deploy/install.ps1` 从包内安装托盘入口。

托盘的单击/右键五项菜单（管理页 / 会话页 / 复制服务地址 / 重启服务 / 退出）、退出/重启/崩溃恢复、日志与排障细节见 [tray-host/README.md](tray-host/README.md)。

### 第一次启动前的最小检查

* 若双击后没有图标：先看安装目录的 `node_modules\@synaptex\cli\dist\src\server\main.js` 是否存在、`node.exe` 是否在 PATH；安装器已用真实 `/health` 健康检查拦截绝大多数缺文件/缺依赖问题。
* 数据目录没有 `config.json` 是正常的：服务使用内置默认值；在 `/settings` 保存后才会写出。密钥只在保存后经 DPAPI 进入数据目录，日志/安装输出都不回显。
* 本工具面向 Windows；Linux/macOS 可跑服务源码与测试，但没有托盘部署脚本。

### 数据目录

优先级：`$SYNAPTEX_HOME` > `%APPDATA%\Synaptex`（Windows）> `~/.synaptex`。要固定到指定目录时显式设置 `SYNAPTEX_HOME`（例：`$env:SYNAPTEX_HOME = "D:\synaptex-data"`）——升级/回滚前备份的就是这个目录。`config.json` 是配置（需备份），`index.db` 是派生索引（可在 `/settings` 点「重建索引」（`POST /api/index/rebuild`）重建；索引缺失时检索会实时查 OpenViking），`dsh-home/` 是内嵌 DSH 的隔离 HOME。`workspaces.json` 是「工作区 → 知识库组」映射（设置页「工作区」分区维护）：**独立文件，不写入 `config.json`，不参与配置导出/备份**（配置导出与 `config.json.bak-*` 备份列表都不含它；结构见 [架构说明 §24.2](docs/architecture.md#242-workspacesjson-存储与匹配)）。

日志在 `<dataDir>\logs\`：`tray.log`（托盘事件；事件/字段白名单 + 脱敏）、`service.out.log` / `service.err.log`（服务子进程 stdout/stderr，每次托盘启动/重启截断）。三份日志都不含密钥、请求头、响应体。服务本身不创建/写这些文件；`/settings` 的「日志 / 诊断」面板查看的是**进程内环形缓冲**（本次进程启动后的 `info/error` 诊断行），并可在托盘模式下只读查看上述 3 个文件的有界尾部。

### 许可证与第三方声明

`package.json#license` 为 `UNLICENSED`：内部专有软件，仅限授权内部使用，不授予再分发/子许可/发布/销售权利，详见 [LICENSE](LICENSE)。第三方组件各自按自身条款授权、不受本许可影响，见 [NOTICE](NOTICE)（17 个直接运行依赖均为 MIT；完整依赖图与版本以 `package-lock.json` 为准）。

## 升级

### 使用更新工具（Windows，推荐）

```powershell
$newPkg = (Resolve-Path .\synaptex-cli-0.2.0.tgz).Path
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\update.ps1 -Package $newPkg
# 自定义安装/数据目录：-InstallDir "D:\Apps\Synaptex" -DataDir "D:\SynaptexData"
```

`update.ps1` 会：新版本 staging 安装 + 隔离数据目录预检 → 停托盘/服务（细节见 `deploy/README.md`）→ 把旧安装与数据目录备份到 `<InstallDir>.backups\<时间>-<旧版本>-to-<新版本>\` → 替换安装目录 → 用**实际数据目录**做健康检查（`/health` 200、`/api/shutdown` 202、退出码 0）→ 失败自动恢复旧安装与旧数据，成功保留备份。成功后不自动重启托盘，请从开始菜单重新启动。要求当前已由 `deploy/install.ps1` 安装（有 `synaptex-install.json`）；同版本包会被拒绝。完整语义/排障见 [deploy/README.md](deploy/README.md)。

### 手工升级（源码/高级）

`index.db` 跨版本向前迁移（当前 schema v3）。手工步骤：

1. 停服务：关闭服务进程（终端 Ctrl+C / 托盘退出；SIGINT/SIGTERM 会关闭 DB/DSH）。
2. 备份数据目录（整目录复制到仓库外备份位置；至少 `config.json` + `index.db`）。
3. 替换发布物：优先用上面的 `deploy\update.ps1`；手工时换入新 tgz / 重新执行 `deploy\install.ps1` 前必须先卸载旧安装（或直接更新 `node_modules\@synaptex\cli` 并核对包内布局）。
4. 首次打开旧库时**自动迁移**：迁移写入前在同目录生成 `index.db.bak-<UTC yyyyMMddHHmmss>`（同秒冲突追加 `-2`、`-3`…）；备份失败则**不迁移**，服务可降级到无索引模式（不会写入半迁移库）；迁移失败时备份保留、错误消息含备份路径。已 v3 的库与全新空库不生成备份。迁移保留检索日志和反馈。旧正文无法证明来源，首次升级后请重建索引，重新读取各源。
5. 服务启动后看 `/settings` 概览 + `GET /api/stats`（检索量/延迟/degraded/反馈是否正常）；需要刷新索引时在页面点「重建索引」。
6. 跑人工回归清单；任一失败按「回滚」处理。

```powershell
npm test                                     # 全量测试
# 以下为内部维护抽检（非用户入口）：node dist/src/cli.js <cmd>
node dist/src/cli.js dsh-check               # 内嵌 DSH 自检
node dist/src/cli.js search 技能施法主链路   # 检索抽检（可加 --project/--scopes）
node dist/src/cli.js answer 技能施法主链路 --mode fast  # 答案与 citation 抽检（需 LLM key）
```

人工回归清单（DSH 升级 / KB 大版本 / schema 迁移 / 发布前均适用）：bump → build/test → dsh-check（内部命令）→ 检索抽检（project/scopes）→ 答案与 citation 抽检 → 迁移前备份 → 迁移后核对计数 → 发布 dry-run → publish。检索与答案质量以抽检和 `npm test` 为准，证据需人工记录；任一失败按「回滚」处理。

## 回滚

**更新工具备份**：成功的 `update.ps1` 会在 `<InstallDir 父目录>\<InstallDir 名>.backups\<时间>-<旧版本>-to-<新版本>\` 保留 `install\`（旧安装目录）与 `data\`（更新前数据目录副本）。需要手工回退时先退出托盘/停服务，再把 `install\` 移回 `<InstallDir>`、把 `data\` 复制回数据目录（先把现数据目录另存为独立副本）；失败自动回滚的证据也在同一目录。备份不会自动删除。

**数据回滚**（迁移后检索异常、计数不对时）：

1. 停服务。
2. 将当前数据目录完整留存，包含新库及其 WAL、SHM 和日志，记录当前检索量和反馈数。
3. 在独立恢复目录中还原更新前的完整数据备份。只恢复数据库时，使用迁移前 checkpoint 后的 `index.db.bak-*` 作为 `index.db`，不要混用新库的 WAL 和 SHM。
4. 恢复匹配的旧程序，确认它指向恢复目录后再启动。**不能让旧程序直接打开 v3 库。**
5. 对照备份核对 `/api/stats` 的检索日志和反馈、各源文档数、代表性查询及引用正文。保留新旧副本，回退后新增的日志不会自动合并。

## 发布

发布面（`private: false` + `license: UNLICENSED` + `files` 白名单 + `LICENSE`/`NOTICE`）与门禁脚本已就绪；**脚本与 CI 都不会执行 `npm publish`**，真正发布需要内网 registry 地址与凭据、人工执行：

1. 发布前检查：`npm run release:check`（= `scripts/release.mjs --check --skip-build`，本地演练）；正式发布用 `node scripts/release.mjs --check`（含 build），或直接在 `npm publish` 时由 `prepublishOnly` 自动跑同一检查。12 项：package.json / version / private / license / `files` 白名单（0.2.0 起含 `tray-host`、`deploy`）、LICENSE/NOTICE、CHANGELOG 可发布性、`npm pack` 清单、git 状态（dirty 仅 WARN，`--strict` 才 FAIL）、build。exit 0 = PASS；精确清单项数/字节数以当前 `release.mjs --check` 输出为准（CHANGELOG 已折为 `0.2.0 (2026-12-21)`，不应再有 Unreleased WARN）。
2. 打包：`npm pack` / `npm pack --pack-destination <dir>` 生成 tgz（**不发布**），核对清单（含 `dist/`、`profiles/`、`web/`、`tray-host/`、`deploy/`、`README.md`、`CHANGELOG.md`、`LICENSE`、`NOTICE`；无 `.bin/`、不含 `dist/tests`/`src`/`tests`）。
3. 内网 registry 人工 `npm publish`（需凭据；可先用 `npm publish --dry-run` 看清单）。
4. 发布后在新机器按本 README「安装」复验：用 `deploy\install.ps1 -Package <tgz>` 做干净安装 → 隔离健康检查通过 → 从开始菜单启动托盘并打开 `/settings`；再跑一次人工回归。

CI（`.github/workflows/ci.yml`，Node 24.x）覆盖 `npm ci` → `npm run build` → `node scripts/release.mjs --check --skip-build` → `npm test` → `node scripts/cli-probe.mjs --self-test` → `npm pack --dry-run` → 干净目录安装冒烟（断言 `dist/src/server/main.js` 存在、无 `.bin/synaptex`、启动后 `/health` 200、SIGTERM 优雅退出 0、端口释放）。CI **不跑**需要 live OpenViking/KB 的任何命令，也不跑 Windows 部署脚本；真实 KB/部署验收属发布前人工门禁。**已在本地 Node 24.24.0 + Windows PowerShell 5.1 实跑** `npm test`、`release.mjs --check`、`deploy/install.ps1`、`deploy/update.ps1`（成功与失败回滚）、`uninstall.ps1`（证据见 [部署验收记录](docs/deployment-acceptance.md)）；当前已知限制：publish 尚未执行（缺内网 registry/凭据）、CI 未在 GitHub Actions 真跑、真实 LLM/OpenViking 与托盘桌面交互待人工（详见 [开发计划 §6.4](docs/development-plan.md)）。

## 配置

### 在服务台切换主题和保存设置

在 `/settings` 打开右上角「状态与设置」。非全屏弹框顶部的 **Light / Dark** 适用于七个分区。点击或用方向键切换，当前分区、未保存的输入和检索结果都会保留。按 Esc 关闭。首次跟随系统，手动选择后同一浏览器、同一地址及端口的已打开页面会同步。浏览器只保存 `synaptex.theme` 的配色值，禁用存储时可在本页切换。主题无需保存或重启服务。

测试 LLM 连接后，页面会清空密钥输入，其他参数仍保留。要保存新密钥请重新填写。同页可交替保存 LLM 和知识源。其他页面抢先修改配置时，先核对自己的草稿再刷新并重新提交。普通回答需要密钥和索引，首次成功建库后即可使用。工作区路径映射单独保存。

`config.json` 关键默认值（完整说明见架构文档）：

```json
{
  "openviking": {
    "baseUrl": "http://127.0.0.1:1933",
    "kbUri": "viking://resources/mlbb/battle",
    "project": "mltrunk"
  },
  "server": { "host": "127.0.0.1", "port": 4318 },
  "gateway": {
    "topK": 5,
    "candidateLimit": 20,
    "maxPerDoc": 2,
    "docWeight": 0.45,
    "lexWeight": 0.55,
    "headingBonus": 0.15,
    "bodyBonus": 0.03,
    "existenceCoverage": 0.8,
    "globalWeight": 0.9,
    "globalQuota": 2,
    "sourceTimeoutMs": 5000
  },
  "llm": {
    "baseUrl": "https://llm.moontontech.net/v1",
    "model": "deepseek-flash",
    "apiKeyEnv": "LITLLM_API_KEY"
  },
  "answer": {
    "mode": "auto",
    "candidateTopK": 15,
    "timeoutMs": 30000,
    "verifyCitations": false,
    "citationCheck": "heuristic",
    "citationMinSupport": 0.45,
    "citationKeepSupport": 0.8,
    "answerability": "heuristic",
    "answerabilityMinLexical": 0.045,
    "answerabilityMinScore": 0.355,
    "sectionTextLimit": 2400,
    "promptCharLimit": 40000,
    "maxAnswerChars": 900,
    "multiHopPrompt": true,
    "budget": { "maxToolCalls": 6, "maxSearchCalls": 4, "maxExpandCalls": 2 }
  }
}
```

> 内置默认配置（无 `config.json` 时使用）与管理页保存都不写 `citationCheck`；若想沿用旧开关 `verifyCitations:true` 自动映射 strict，请删除示例中的 `citationCheck` 字段（显式值优先）。

### 本地 Markdown 知识库

1. 在「状态与设置 → 知识源」选单源的「本地 Markdown 目录」，或在多源列表点「+ 本地 Markdown」。填写运行服务的机器上的绝对目录和项目名。多源还需填写唯一的 id。
2. 测试连接只读扫描目录。保存后点击「重建索引」。服务只读取 UTF-8 的 `.md`，每篇最多 8 MiB，跳过点开头的文件及目录、node_modules 和符号链接。请选专用资料目录，避免把不需要检索的文件放进去。
3. 搜索页显示实际检索模式。本机 Ollama 在 `127.0.0.1:11434` 提供 `bge-m3` 时可用全文与向量混合检索。模型不可用时仍能全文搜索，模型恢复后再次重建可补齐缺失向量。检索无需回答模型密钥。生成回答时，所选片段可能发给已配置的回答模型。
4. 更新、删除、移动文件后再次重建。原文由目录管理，SQLite 保存当前索引，不提供版本历史。切换目录后旧索引不参与新目录的搜索。

配置文件沿用单源的 `openviking` 字段或多源的 `sources[]`。本地源固定使用 `"baseUrl": "local://markdown"`，`kbUri` 填绝对目录，例如 `"D:\\Knowledge\\docs"`。搜索返回的 `markdown://` URI 和章节指针可直接用于展开。

### 多 KB 配置（可选）

单 KB 只配 `openviking` 即可（启动时自动派生一个 `default` project source，行为与旧版一致）；需要多个 KB 时增加 `sources`，`openviking` 仍作为兼容字段/缺省：

```json
{
  "openviking": {
    "baseUrl": "http://127.0.0.1:1933",
    "kbUri": "viking://resources/mlbb/battle",
    "project": "mltrunk"
  },
  "defaultProject": "mltrunk",
  "sources": [
    {
      "id": "mlbb",
      "baseUrl": "http://127.0.0.1:1933",
      "kbUri": "viking://resources/mlbb/battle",
      "project": "mltrunk",
      "scope": "project",
      "enabled": true
    },
    {
      "id": "shared",
      "baseUrl": "http://127.0.0.1:1933",
      "kbUri": "viking://resources/shared",
      "project": "shared",
      "scope": "global",
      "enabled": true
    }
  ]
}
```

> 示例中的第二个 `kbUri` 需替换为你的真实 KB；当前验证过的真实 KB 只有 `viking://resources/mlbb/battle`，第二真实 KB 尚未验证。

* `scope: "project"` 的 source 只对同 `project` 的查询可见；`"global"` 跨项目可见，分数乘 `globalWeight`（默认 0.9）、最多保留 `globalQuota`（默认 2）条。
* 同一 `(baseUrl, kbUri)` 不能配两次；`sources` 非数组、字段缺失、`scope` 非 `project|global`、`enabled` 非布尔均启动 fail fast。
* `defaultProject` 缺省按 `openviking.project`（匹配时）→ 首个 enabled project source 派生；显式值不匹配任何 enabled project source 会启动报错。
* 只有 global source 时没有默认项目，检索只查 global。
* 文档以 `(sourceId, uri)` 区分。同名章节通过来源、正文版本和章节序号定位。`indexed:false` 表示仅当前请求可用的在线指针，需建库后再从 Web 展开。地址或知识库根变化后请重建。清单异常或超过 50 页仍有下一页时会报错，本轮保留缺失行。
* LLM 和知识源共用配置摘要，外部更改可能触发 409。只补密钥或首次成功建库都会刷新回答能力。连接测试会清空密钥输入，保存新密钥前请重新填写。
* 索引/检索按 source 归属：重建索引（`/settings` 或 `POST /api/index/rebuild`）逐个 source 构建，全部成功后才清理未配置 source 的旧文档。

### 记忆工具联邦（可选，默认关闭）

把 OpenViking 记忆 / DSH 记忆（MCP）作为**只读补充候选**接在检索结果尾部（`toolRefs`，最多 3 条），不改变 KB 排序、不参与答案 citation；未配置时零网络，输出与旧版逐字一致。

```json
{
  "memoryTools": [
    {
      "id": "ovmem",
      "transport": "http",
      "url": "http://127.0.0.1:1933",
      "searchPath": "/api/v1/search/find",
      "scopeMap": {
        "mltrunk": "viking://user/default/memories",
        "synaptex": "viking://user/default/peers/github.com-zh880517-synaptex/memories"
      },
      "timeoutMs": 800,
      "quota": 3
    },
    {
      "id": "dshmem",
      "transport": "mcp",
      "url": "http://127.0.0.1:1933/mcp",
      "tool": "find",
      "targetUri": "viking://user/default/memories",
      "timeoutMs": 800
    }
  ],
  "federation": { "enabled": false, "maxRefs": 3, "perToolLimit": 3, "timeoutMs": 800 }
}
```

* `federation.enabled` 默认 `false`（只有显式 `true` 才启用）；HTTP body / MCP 参数 / CLI 的 `federation:true|false` 只覆盖本次请求，**请求值优先于配置**。
* `scopeMap` 是 `project → target_uri`：命中时该源只查映射根，未映射且无 `targetUri` 时跳过该源（不跨项目查）；`targetUri` 是未命中时的默认记忆根。
* `transport: "http"` 请求体固定 `read_content:false`（只读、不复制正文）；`transport: "mcp"` 支持 `url`（streamable HTTP）或 `command/args/env`（stdio）。
* 超时/失败只降级该源（响应 `federation.degraded/errors` + stderr 一行），不影响 KB 结果与 HTTP 状态码；`timeoutMs` 范围 50..10000。
* 真实记忆根示例：`viking://user/default/memories`；不同项目用 `scopeMap` 收窄。真实记忆 find 实测 438~528ms（冷启可 >800ms），可调大 `timeoutMs`。

## 接口

HTTP：

| 接口 | 作用 |
| :--- | :--- |
| `GET /health`、`GET /api/config`、`GET /api/index/status` | 健康、非敏感配置、索引状态（多 source 时后两者附带 `sources`） |
| `POST /api/search` | `{query, topK?, project?, scopes?, federation?}` → section 指针 + `queryId`（联邦开启时尾部追加 `toolRefs`（≤3 条）/`federation` 状态） |
| `GET /api/section?uri=&heading=&sectionId=` | 传搜索结果中的原始标题和精确指针，可带 `project` 和重复的 `scopes`。旧请求仅在唯一命中时兼容，歧义返回 409，指针失效返回 404，未建库返回 503 |
| `POST /api/answer` | `{query, topK?, mode?, project?, scopes?}` → 1~5 条关键点 + citations |
| `POST /api/feedback` | `{queryId?, usedIds?, negative?}` |
| `GET /api/stats?since=` | 只读汇总检索量 / p50 / p95 / degraded / 反馈计数；`since` 可选（Unix ms 或 ISO 8601，含边界），无索引返回稳定零值 |
| `GET/HEAD /api/logs?source=buffer\|file&name=` | 运行日志尾部（缓冲 8 键；文件模式固定 3 个托盘日志名、≤64KB/≤200 行；只读、无需 CSRF） |
| `GET/HEAD /api/settings/export?what=config` | 脱敏 `config.json` 导出（`attachment`；不含 `secrets/llm.bin` 与 `ovcli.conf`；不落盘） |
| `GET/HEAD /api/settings/backups` | 已有 `config.json.bak-*` 列表（裸数组、倒序、≤200、无路径/内容） |
| `GET/HEAD /api/settings/backups/download?name=` | 单个备份**原样字节**下载（名单成员 + 路径 + ≤1MiB 守卫） |
| `GET/HEAD /api/settings/workspaces`、`PUT /api/settings/workspaces` | 工作区 → 知识库组映射视图 `{version, workspaces:[{path,group}], digest}` / 保存（`PUT` body `{workspaces, expectedDigest}`，需 CSRF 三条件与 digest 乐观锁；原子写 `<dataDir>/workspaces.json`；字段错 400、冲突 409 `ECONFLICT`；详见 [架构说明 §24.3](docs/architecture.md#243-设置-api-与页面)） |
| `GET/HEAD /api/integration/agents` | MCP 接入检测：手动接入提示词 + DSH / Claude Code / Codex 目录检测与配置片段（只读） |

`/api/integration/agents` 的 `server.tools` 仅 `synaptex_answer`；手动接入提示词与设置页 MCP 分区的工具表同步（仅 `synaptex_answer`，含 `workspace` 说明）。

`/api/search`、`/api/answer` 成功请求各向 stderr 输出一条单行 JSON 结构化日志（`event/query/queryChars/project/scopes/degraded/latencyMs/resultCount`，answer 另含 `mode/answerChars/citations/abstain`；query 截断到 120 字符，不打印请求头/密钥），可用 `createHttpServer({log:null})` 关闭。字段与口径见架构文档 §14。

`project` 为非空字符串；`scopes` 为 `["project","global"]` 子集（去重，空数组 400）。多 source 时响应追加 `sources`/`partial` 与命中归属 `source/project/scope`；单源省略归属字段，可附带 `sectionId`。`federation` 为可选布尔（非布尔 400）：缺省跟 `config.federation.enabled`，显式 true/false 只影响本次请求；关闭态响应不出现 `toolRefs`/`federation` 键。

`/api/answer` 与 MCP `synaptex_answer` **不接联邦**（答案/citation 仍以 KB 为准；MCP 工具面已收窄为仅 `synaptex_answer`）。

MCP（2026-12-16 起）：工具面**只有 `synaptex_answer`**（`synaptex_search` / `synaptex_expand` 已从 MCP 撤下；对应检索/展开能力保留在 HTTP `/api/search`、`/api/section`、`/api/answer` 与内嵌 DSH 内部 KB 工具）。`synaptex_answer` 入参 `query`（必填）+ 可选 `workspace`（项目根绝对路径）、`topK`、`mode`、`project`、`scopes`，**不接联邦**：

* 正常成功只返回一个 text block 的最终答案正文（纯文本，可含 Markdown；带 `workspace` 时代码引用直接写在正文，如 `src/gateway.ts:60-80`）；不返回 KB `results`/citations、代码结果数组或 DSH 信息。
* 带 `workspace` 且路径非绝对/不存在/不是目录 → `isError`。有根目录配置时使用[工作区独立文档索引](#工作区独立文档索引)。无配置时进入工作区代码增强流程（工作区 → 知识库组映射、KB 种子、CodeGraph/grep 代码工具、内嵌 DSH 一站解答，详见 [架构说明 §24](docs/architecture.md) 与 [设计依据](docs/workspace-code-answer-plan.md)）。
* **内嵌 DSH 不可用/未产出答案**（无 LLM key、启动/调用失败、超时、空答案、弃权）是唯一回退：返回 KB 命中 JSON `{query, degraded, results:[...], 按需 error/partial/sources}`（沿用原 `synaptex_search` 的结果形状），不含代码结果、不含 DSH 提示/字段；带 `workspace`、没有独立文档配置且未命中组映射时 `results: []`（不查 KB）。
* 不传 `workspace` 走既有 fast/deep/auto 逻辑，MCP 层把 `answer.points[].text` 按顺序以 `\n` 连接为纯文本；`points` 为空/弃权/degraded/文本为空同样按未产出答案回退 KB JSON（回退的 `error` 只保留 KB 侧错误，剔除 DSH 失败段）。
* 文档和源码只读。独立文档模式会写入工作区内的派生索引。旧工作区映射细节见架构文档 §24。

服务默认只监听 `127.0.0.1`，无鉴权，不面向公网。

## 当前状态

已实现：章节索引/增量刷新、章节重排、存在性 gate、fast/deep/auto 最小答案、citation 结构校验、工具预算/缓存/降级、HTTP/MCP/Web 控制台（**无用户 CLI**）、内嵌 DSH、`npm pack` 安装验证、**OpenViking 记忆查询开关（Phase 2 P2）**、**索引重建进度/历史（Phase 2 P3）**、**日志与备份导出（Phase 2 P4，见下）**。M1.1 新增：

> 历史里程碑注：以下各段保留当时口径；其中「`tray-host/` 不随 npm 包发布（R-61）」已在 **0.2.0 废止**——`tray-host/` 与 `deploy/` 随包发布，由 `deploy/install.ps1` 安装和创建托盘快捷方式（见文首与 [deploy/README.md](deploy/README.md)）。0.2.0 新增内容见 [CHANGELOG](CHANGELOG.md) 与 [部署验收记录](docs/deployment-acceptance.md)。

* citation 启发式校验（默认 `heuristic`，可切 `strict` 三档分流）；
* 通用 answerability 门禁（top1 词面/分数过低直接弃权，不算 degraded）；
* deep 单工具 8s 超时、agent 创建/`whenIdle` 各 15s 上限、同 query 结果缓存、search 结果上限 10。

M1.2 新增：

* 多 KB / 项目范围：`sources[]` 配置 + `defaultProject`，`scope` 支持 `project` / `global`；
* index.db v2（`documents.source_id/project`、`retrieval_log.project/scopes_json`、自动迁移）；
* Gateway 多 source 扇出（global 权重/配额、单源 5s 超时、部分失败 `partial` 降级）；
* HTTP/MCP/CLI 的 `project` / `scopes`（HTTP 空数组 400）；单源省略归属字段，可附带 `sectionId`；
* 真实旧库自动迁移 v2 + 真实 OpenViking 的单 source 检索回归已跑通（2026-12-06，结论见 git 历史）。

M1.3 新增（默认关闭；历史口径：下列 MCP `synaptex_search` 已于 2026-12-16 从 MCP 撤下，现 MCP 仅 `synaptex_answer`，见下文「工作区代码增强」与 [架构说明 §24](docs/architecture.md)）：

* 记忆工具只读联邦：`memoryTools[]`（`transport: http|mcp`）+ `federation.{enabled,maxRefs,perToolLimit,timeoutMs}` 配置；HTTP 适配器固定 `read_content:false`，MCP 适配器支持 streamable HTTP / stdio；
* 检索尾部 `toolRefs`（≤3 条，不参与 KB 排序与答案 citation）；单源超时 800ms 可配，失败只降级 `federation`，不影响 KB 三态；
* HTTP `/api/search` body `federation?`、MCP `synaptex_search` 参数、CLI `search --federation/--no-federation`；关闭态输出与 M1.2 逐字一致；
* `memoryTools[].url` 含 userinfo 凭据（如 `http://user:pass@host`）会在配置期被拒绝（错误只给半脱敏 URL）；运行期 HTTP/MCP 错误统一脱敏，`federation.errors` 不含凭据或完整 URL。
* 真实记忆 find 延迟抖动明显（冷启可超默认 800ms 超时），不设自动门禁、只作发布前人工观测，`timeoutMs` 可调。

M1.4 新增（发布与运维，2026-12-07）：

* 发布面：`package.json` `private:false` / `license:UNLICENSED` / `repository` / `homepage` / `bugs` / `files` 白名单（排除 `dist/tests`），新增 `LICENSE`、`NOTICE`；`npm pack` 实测 **162 项 / ≈346173 B（2026-12-09 P4 收口实测；P3 收口 158 项 / 321354 B、P2 收口 156 项 / 303496 B、T9 收口 154 项 / 278798 B、T7 收口 154 项 / 274329 B）**。
* 发布检查 `scripts/release.mjs`（`npm run release:check`，12 项 PASS/WARN/SKIP；`prepublishOnly` 复用同一检查、不 publish）+ GitHub Actions CI（Node 24.x：`npm ci`/build/release-check/test/probe/pack/干净目录安装冒烟（服务入口 + `/health`），不跑 live OpenViking 探针）。
* 升级/发布前人工回归清单：build/test → dsh-check → 检索抽检（project/scopes）→ 答案与 citation 抽检 → 迁移前备份 → 迁移后核对 → 发布 dry-run；自动门禁脚本已随阶段产物移除。
* 索引迁移前自动备份：旧库（`user_version<3` 且已有表）在迁移写入前复制 `index.db.bak-<UTC yyyyMMddHHmmss>`（同秒 `-2`；备份失败不迁移；迁移失败保留备份）。
* 可观测性：`GET /api/stats`（检索量 / p50 / p95 / degraded / 反馈，`?since=` 窗口）+ `/api/search`、`/api/answer` 单行 JSON 结构化日志（stderr，query ≤120 字符，不打印密钥）。
* 安装 / 升级 / 回滚 / 发布文档（本 README 新增章节）。

M2 T7 新增（无 CLI 迁移，2026-12-08）：

* **用户面退出**：删除 npm `bin` 与 `synaptex` 可执行入口；用户入口 = 托盘宿主（T8）+ Web 控制台 + `POST /mcp`，开发期用 `npm run serve`（= `node dist/src/server/main.js`，唯一服务入口）。
* **命令收敛 8 → 5**：删除 `init` / `check` / `start`；保留 `index/search/answer/mcp/dsh-check` 为**内部维护命令**（`node dist/src/cli.js <cmd>`，非用户入口）；退出码契约不变（未知/空命令 2、参数错 2、运行失败 1、成功 0）。
* **包面与门禁同步**：`package.json` 删 `bin` / `scripts.check` / `scripts.start`；CI 安装冒烟改为「服务入口 + `/health` + SIGTERM 退出 0 + 端口释放」，并负断言 `.bin/synaptex` 不存在；`npm pack` 清单 **154 项**（含 `dist/src/server/main.js` 与 `dist/src/cli.js`）、无 `.bin/`。
* **文档**：README 用户章节零裸命令；架构文档新增 §19「无 CLI 迁移」；`AGENTS.md` 门禁段补内部维护入口。

M2 T8 新增（原生 Windows 托盘宿主，2026-12-08）：

* **托盘四件套**：`tray-host/{synaptex-tray.ps1,synaptex-tray.vbs,install.ps1,README.md}`。双击 VBS 无控制台启动；单击图标打开管理页；右键五项菜单（管理页 / 会话页 / 复制服务地址 / 重启服务 / 退出）。
* **只守护一个服务进程**：`Global\SynaptexTray` 单实例（失败报错，不降级 `Local\`）；服务已由外部启动时 **attach 只读托管**（不接管/不 kill/不重启）；退出先 `POST /api/shutdown`（JSON + `X-Synaptex-Request: 1`、不带 Origin）→ 轮询 ≤10s → 超时经 CIM 命令行校验后才强杀子进程；崩溃按 1/2/5s 退避重启（60s 内最多 3 次）。
* **日志**：`<dataDir>/logs/tray.log`（托盘事件，脱敏）+ `service.out.log` / `service.err.log`（子进程输出，每次启动截断）。
* **开机自启默认关闭**：`install.ps1 -Enable/-Disable/-Status` 只写当前用户启动文件夹、**不写注册表**；`-Disable` 三条件校验（打印绝对路径 → 父目录断言 → 读回 `.lnk` 目标指向本仓库 vbs）不符即拒绝删除。
* **发布物边界**：`tray-host/` **不随 npm 包发布**（R-61 定稿，T9）：`files`（8 项）与 `scripts/release.mjs` 白名单都不含它，`npm pack` 162 项里 0 个 `tray-host/` 文件；托盘随仓库使用（从仓库内双击 VBS）。

M2 T9 新增（回归 / 安全 / 文档，2026-12-08）：

* **R-48 损坏索引库兜底**：`startService` 读 `index.db` 的所有路径（启动装配、每请求快照、启动统计）统一降级为「无索引」，只打**一条** `[service] 索引库不可读（…）` 日志；`ensure()` 语义不变（重建仍 `EINDEX` 500），`answer` 因无 sections 关闭（`/api/answer` 503）。用例：`tests/service-corrupt-index.test.ts`（9 例，含防御分支）。
* **补测**：死导出 `buildClientForSource` 删除（R-38）；probe 错误截断真触发（R-41）；真逃逸载荷 `/%2e%2e%2f…` + CSRF 错误码语义（R-49）；per-source 重建失败仍 `200 + ok:false + errors[]`、sources 路由 256KB 上限（R-50）；MCP 工具 schema/逐字错误文案/service 真实请求（R-53）；托盘预检失败「先清理 UI 再 exit 1」静态锁（R-60）。
* **文档同步**：architecture / development-plan / m2-implementation-plan / web-console-design / 本 README / CHANGELOG 与实现一致；**Phase 1 验收记录**（六行矩阵逐条证据 + M1–M14 手工项 + 残余风险 24 条）见 [docs/m2-phase1-acceptance.md](docs/m2-phase1-acceptance.md)，各节「已知限制」见 `docs/architecture.md`。

Phase 2 · P2 新增（记忆查询开关，2026-12-09）：

* **管理页「记忆查询开关」**：`/settings` 新增 `#memory` 区块——插件安装状态（`~/.dsh/profiles/*/package.json` 只读探测）、`ovcli.conf` 展示路径、查询四键（值 + 来源）、采集两键（只读）、`on/off/mixed` 状态、备份下拉与应用/恢复。
* **只写四个查询键**：`GET/POST /api/settings/openviking-memory`、`POST …/restore`；`on` = `{mcpEnabled:true, autoRecall:true, noAutoInject:false, sessionHistoryPointer:true}`（插件默认值显式 pin 到 `plugin.dsh`），`off` = 四键取反；**`enabled`/`autoCapture` 永不写**（采集恒定）。
* **写入安全**：digest 乐观锁 + 写前备份 `<file>.bak-<UTC14>` + 同目录 tmp/rename 原子替换 + 读回校验 + 白名单 diff（只允许那四条路径）+ 失败回滚；配置缺失/不可读返回 **503 `EUNAVAILABLE`**，坏 JSON/形状或 digest 冲突返回 **409 `ECONFLICT`**。
* **`off` 的真实效果**：不挂 OpenViking 的 MCP 查询工具与随包 skills，并**停止自动召回与注入**（`autoRecall:false`、`noAutoInject:true`）；**采集与写入不受影响**（`enabled`/`autoCapture` 本页永不修改）。写入后需**重启 DSH** 生效（本工具不自动重启）。视图是 **`ovcli.conf` 文件层解析值**（env 优先级更高、工作区 `.openviking/config.json` 可覆盖 `autoRecall`）。
* **已知限制**：无浏览器自动化（页面只做静态锁 + 真实 HTTP 200）；跨进程同时写时最后写入者胜出（可从备份恢复）；插件探测只认默认 `~/.dsh`（不读 `DSH_HOME`）。详见 `docs/architecture.md` §21.5。

Phase 2 · P3 新增（索引重建进度/历史，2026-12-09）：

* **管理页「重建进度 / 重建历史」**：都在 `/settings` 的 `#sources` 区块内（不新增 panel）——`#rebuild-status` 显示状态+phase / 当前 source / `done/total` / 文档四计数 / 耗时 / 错误摘要（idle「未在重建」）；`#rebuild-history` 6 列表格（完成时间（本地时区）/耗时/结果/范围（全部启用源或单源）/文档/失败摘要：首条常显、其余 ≤5 条折叠），空态「暂无重建记录」，历史读写 warning 单独显示，最多显示最近 20 条（服务端保留 50 次）。
* **两条只读路由**：`GET/HEAD /api/index/rebuild/status`（纯内存快照，12 键）、`GET/HEAD /api/index/rebuild/history?limit=`（缺省 20、钳位 1..50，坏历史 → 200 + `warnings`）；不需要 CSRF，`cache-control: no-store`。
* **旁路观测**：重建仍由 `POST /api/index/rebuild` 同步执行，响应/状态码逐字不变；`EBUSY`/参数错误**不进状态机、不写历史**；监控回调永不抛，历史写失败 best-effort（只记 warning，不影响重建）。
* **历史文件**：`<dataDir>/index-history.json`（`{version:1,entries:[…]}`，新在前、上限 **50**、原子写、不备份）；错误摘要经 URL userinfo 脱敏 + 控制字符清洗 + 单条 ≤300 字符 + 每条运行 ≤5 条。
* **页面轮询**：点击「重建索引」后 **1s** 轮询（递归 `setTimeout`，不重叠）；`POST` 在飞期间即使读到上一次的终态也继续轮询（否则重复重建看不到进行中进度），`POST` 返回后 `succeeded`/`failed` 才停并刷新历史；页面加载/刷新时若服务端仍在重建会自动接上轮询并禁用「重建索引」；`409 EBUSY` 提示「已有重建在运行」并继续轮询（不按失败处理）；最多 240 次兜底停止；失败只落本区块。
* **已知限制**：进程重启后 `running` 不保留（回到 `idle`，历史跨进程保留）；历史写失败可能缺一条记录；错误摘要 ≤3（状态）/≤5（历史）条；无取消/暂停/异步队列；同一 `dataDir` 多进程各持一份内存状态。详见 `docs/architecture.md` §22.5。

Phase 2 · P4 新增（日志与备份导出，2026-12-09）：

* **管理页「日志 / 诊断」**：`/settings` 的 `#logs` 面板显示进程内运行日志尾部（刷新按钮、最多 200 行/64KB、`dropped` 可见、来源显式）、3 个托盘日志文件（`tray.log`/`service.out.log`/`service.err.log`）的存在与大小，并按固定名查看**有界尾部**（≤64KB/≤200 行；文件不存在返回 200 空、不创建目录）；`#status` 提供入口链接。
* **四条只读路由**：`GET/HEAD /api/logs`（`source=buffer|file`）、`GET/HEAD /api/settings/export?what=config`（脱敏 `config.json`，`attachment`，不落盘）、`GET/HEAD /api/settings/backups`（裸数组）与 `/backups/download?name=`（原样字节）；全部只读、**无需 CSRF**。
* **日志口径**：环形缓冲 **500 条 / 256KB**，单条 ≤300 字符，FIFO 丢旧并累计 `dropped`；`startService` 的 `info/error` 统一 tee，缓冲异常不影响原 logger；脱敏四类（URL userinfo / `sk-` / `api_key=` / `Authorization` 整段）+ 控制字符清洗 + **无原始栈**。HTTP 访问日志与部分直写 stderr 的诊断行**不进缓冲**（known limit）。
* **导出/备份边界**：只导出 `config.json`（深层脱敏：敏感键与 `memoryTools[].headers/env` → `***`，URL userinfo 脱敏），**不含** `secrets/llm.bin` 与 `ovcli.conf`；备份只列/下载已有 `config.json.bak-*`（名字白名单 + `isStrictlyInside` + ≤1MiB），**不做**配置导入与整包数据目录备份/回滚（backlog）。
* **已知限制**：无浏览器自动化（页面静态锁 + 真实 HTTP）；托盘日志文件每次托盘启动截断；`level` 是**写入通道**不是严重度；备份下载为**原样字节**（可能含连接凭据，页面已提示勿外发）；备份下载仍有 `lstat→read` 竞态残余。详见 `docs/architecture.md` §23.6。

工作区代码增强与 `synaptex_answer` 一站解答（2026-12-16）：

* **MCP 工具面收窄（破坏性变更）**：`tools/list` 只保留 `synaptex_answer`（新增非必填 `workspace`）；`synaptex_search`/`synaptex_expand` 从 MCP 撤下（HTTP `/api/search`、`/api/section`、`/api/answer` 与内嵌 DSH 内部 KB 工具保留，契约不变）。正常成功由 JSON 结构变为纯文本答案正文；DSH 不可用/未产出答案时回退 KB 命中 JSON（沿用原 `synaptex_search` 结果形状，不含 DSH 提示；非 workspace 回退的 `error` 只保留 KB 侧错误段）。
* **工作区 → 知识库组映射**：`<dataDir>/workspaces.json`（`{version:1, workspaces:[{path,group}]}`，独立文件，不写入 `config.json`、不参与配置导出/备份；路径规范化后按**路径段最长前缀**匹配，Windows 不区分大小写、POSIX 区分；组必须是当前 source id，保存时不要求目录存在）+ `GET/HEAD/PUT /api/settings/workspaces`（PUT 需 CSRF、`expectedDigest` 16 位小写 hex 乐观锁、原子写；409 `ECONFLICT` / 400 字段级 / 503）。
* **设置页「工作区」分区**：第 3 个设置分区（排在 OpenViking 源之后；设置弹框共 **7 个分区**），表格维护路径/组（组下拉来自当前 source 列表），支持增删改/刷新/保存、字段级错误与 409 刷新；页面只用安全 DOM API，不预渲染映射内容。MCP 接入分区的工具表只列 `synaptex_answer`；`/api/integration/agents` 的 `server.tools=['synaptex_answer']` 与手动接入提示词同步。
* **CodeGraph 检测与代码工具（内嵌 DSH 内部工具，不暴露为 MCP 工具）**：真实 `codegraph` CLI 定位（`SYNAPTEX_CODEGRAPH_PATH` 优先；Windows 用平台包 `node.exe + lib/dist/bin/codegraph.js`，不经 `cmd.exe`）与工作区索引检测；仅内存正向缓存（不可用不缓存、并发单飞）；过期判定 = `pendingChanges` 任一 >0、`index.reindexRecommended===true`、或 `index.state` 存在（含空串）且 `!=='complete'`；过期先 `codegraph sync`（20s）、`status` 5s；失败清缓存并回退 grep，**永不 `init`**。`codegraph_search`/`codegraph_read`/`code_grep` 固定契约（路径限工作区、`codegraph_read` >8000 字符截断、工具失败返回 `CODE_TOOL_ERROR` 不抛异常；`code_grep` 后端顺序 `rg` → `git grep` → 内置 Node 扫描，`git grep` 仅覆盖已跟踪文件（无 `rg` 时未跟踪文件不命中），内置扫描跳过 `.git`/`node_modules`/`.codegraph`/`dist`/`build`、符号链接、二进制与 >1MiB 文件）。
* **带 `workspace` 的统一内嵌 DSH 流程**：KB 范围 = 组 source + 启用的 global source（内部 `workspaceScope`）；命中为空/低分/degraded/partial 不提前弃权，KB 种子交给 DSH；未命中组不查 KB、不注册 KB 工具。DSH prompt 要求即使 KB 足够也读相关代码、正文内用 workspace 相对路径 + 行范围引用、只输出答案正文；请求级固定预算（总 12 次调用，`knowledge_search` 4、`knowledge_expand` 2、`codegraph_search` 4、`codegraph_read` 4、`code_grep` 3；单工具 8s），整体 **55s 单一 deadline 从入口起算**（覆盖 KB 检索 + CodeGraph status/sync + DSH boot/create/followup/whenIdle），不读 `answer.budget`；最终正文按 `answer.maxAnswerChars`（默认 900）截断。
* **装配与运行期**：workspace store/detector/代码工具后端在 `startService` 构造一次并跨热应用复用（CodeGraph 正向缓存不丢）；CLI `mcp`（内部 stdio）与 HTTP `/mcp` 共用同一 `createMcpServer` 工具契约。
* **测试与冒烟**：新增 12 个测试文件（映射存储/设置 API/导出备份、CodeGraph 检测、代码工具、MCP 工具面、answer workspace 流程/并发隔离/运行期复用、设置页行为等），全量 `npm test` **1587** 项 / 109 个测试文件 / 0 fail / 1 skipped；真实 CodeGraph 手工冒烟（不纳入自动门禁）已执行并留证（含 F1 修复后的真实 `git grep` 复验：已跟踪命中、未跟踪不命中、参数不含 `-s`），见下方「测试」与架构文档 §24.6/§24.9/§24.10。

测试 **1587** 项（109 个测试文件，2026-12-16 工作区代码增强收口；用例只增：基线 1019 → 1036（T9）→ 1150（P2）→ 1237（P3）→ 1245（P3 返修 F1–F8）→ 1251（P3 独立测试）→ 1323（P4-A）→ 1363（P4-B）→ 1391（P4-C）→ 1434（P4-D 返修）→ 1445（P4 独立测试）→ 1451（管理页页签 +6）→ 1452（服务台壳 7 例，净 +1）→ 1459（MCP Agent 接入 +7）→ 1460（清理会话页残留 +1）→ 1461（MCP 接入移入设置弹框 +1）→ 1462（弹框叠加滚动锁 +1）→ 1566（第一轮工作区代码增强）→ 1587（第二轮修复/补测 +21））。

默认关闭（有实现，按需开启）：strict citation verifier（以延迟换支持率）、记忆工具联邦（`federation.enabled`）。

已知限制：

* 支持多 KB（`sources[]`）与 project/global 范围，但只有 `mlbb/battle` 一个真实 KB 验证；第二真实 KB 与跨项目 `must_not` 串味验证仍 blocked/未补。
* 记忆工具联邦默认关闭（`federation.enabled=false`）；未做答案路径接入/`toolRef` 展开；跨 peer 条目级过滤未做（`scopeMap` 只收窄目标根）；MCP 人读文本格式漂移会让该源降级；跨工具 `score` 不可比。真实记忆 find 438~528ms、冷启可 >800ms，默认 800ms 超时可能频繁 degraded（可调 `timeoutMs`）；live 延迟只做手工观测、不设自动门禁。
* citation 默认 heuristic 为启发式过滤，不承诺 90%；strict 三档分流支持率更高、延迟明显增加（可配置）。
* answerability 为启发式门禁（top1 词面/分数量阈值），不是模型级「无答案」检测；阈值按当前 KB 口径校准，换 KB/领域需重标。
* 多跳答案质量仍不足（M1.1b 部分达成，目标未达）；列入可选 M1.1c（两遍生成/按子问题检索/更强模型）。
* 存在性 gate 只覆盖“是否记录/支持/覆盖…”形式；通用拒答由 answerability 启发式补充，仍非模型级判定。
* 0.2.0 本地部署/更新工具已随包提供（[deploy/README.md](deploy/README.md)）；**尚未发布到内网 registry**（缺 registry 地址与凭据，publish 人工 blocked）、CI 未在 GitHub Actions 真跑。Node 24.24.0 本机已跑通 `npm test`、真实部署/更新/回滚冒烟（[部署验收记录](docs/deployment-acceptance.md)）；真实 LLM/OpenViking 网关与托盘桌面点击等人工项仍待验收，不能由自动门禁推断。
* T9 收口后的残余风险与整体边界（24 条已登记残余 + 待人工项）见 [T9 验收记录](docs/m2-phase1-acceptance.md) §4 与 `docs/architecture.md` 各节「已知限制」；其中 `tray-host/` 发布边界已由 0.2.0 覆盖。

## 测试

```powershell
npm test   # tsc + node --test "dist/tests/**/*.test.js"（Node 24.9+ / Node 26 均验证）
```

开发复测先完成构建。以下入口不随发布包分发，生成的报告留在仓库 `.tmp/tests/`。

```powershell
node scripts/quality.mjs                       # O1 / O5，合成标注、故障和候选对照
node dist/tests/retrieval-fts-benchmark.js     # O4，SQLite FTS5 分词和开销
node dist/tests/retrieval-experiment.js        # O4，远端、本地、混合和断网
node scripts/browser/run.mjs                  # O2 / O6，使用本机 Chrome 或 Edge
node scripts/browser/windows.mjs              # Windows 安装包、服务、DPAPI、MCP 和浏览器
```

浏览器脚本独立安装锁定的 Playwright Core，可用 `SYNAPTEX_TEST_BROWSER` 指定 Chromium 可执行文件。Windows 安装回归需要 Node 24 和 PowerShell 5.1。安装依赖需要 npm registry，KB 和模型请求只使用回环替身。

`dsh-check`（内部命令 `node dist/src/cli.js dsh-check`）需要 Node 24 + DSH 依赖，作为手动冒烟，不进 `npm test`。

真实 CodeGraph 手工冒烟不纳入自动门禁（`npm test` 全部离线、不触真实 CodeGraph/LLM）：2026-12-16 已执行并留证（CLI 定位、`status --json`、过期 `sync`、真实 `codegraph_search`/`codegraph_read`、不可用/failure 回退 grep、MCP 带 `workspace` 无 LLM key 的 KB 回退端到端），并在 F1 修复后复验真实 `git grep` 后端（无 `rg` 的 git 仓库：已跟踪文件命中、未跟踪文件不命中、参数不含 `-s`；记录见 `.tmp/workspace-code-answer/smoke-report.md`，gitignore 临时目录；残余限制与待人工见架构文档 §24.10）。

## 测试与探针安全

测试与探针的**所有运行期临时文件只落 `<repo>/.tmp/`**（测试为 `.tmp/tests`，探针为 `.tmp/cli-probe`），不写、不删任何用户目录（`C:\Users\...`、`$HOME`、`%USERPROFILE%`、`%TEMP%` 一律禁止）。测试统一用 `tests/helpers/tmp.ts` 的 `makeTempDir` / `cleanupTempDir`——二者只允许在 `.tmp/tests` 之下创建/删除（`cleanupTempDir` 连 `.tmp/tests` 根本身也拒绝）；CLI 探针一律用工作区内脚本：

```powershell
node scripts/cli-probe.mjs --self-test   # 路径守卫自检（不创建/不删除）
npm run probe:cli                        # 3 条只读 CLI 探针，JSON 摘要（走内部 search，非用户入口）
```

背景（2026-12-05 测试脚本误删用户目录事故）、根因、修复设计与今后规程见 [测试与探针安全](docs/testing-safety.md)。只读审查角色不得执行任何删除/写入探针。

## 开发

代码导航用 [CodeGraph](https://www.npmjs.com/package/@colbymchenry/codegraph)：

```powershell
codegraph init .
codegraph context "answer service fallback"
codegraph node Gateway.search
```

## 内部维护命令

> **内部维护，非用户入口**；只用于开发/排障/回归，不得写进安装/升级/发布说明。服务唯一入口是 `dist/src/server/main.js`（`npm run serve`）。退出码契约：未知/空命令 2、参数错 2、运行失败 1、成功 0。

```powershell
node dist/src/cli.js index                  # 从 OpenViking 增量构建/刷新本地章节索引
node dist/src/cli.js search 技能施法主链路   # 检索并以 JSON 输出（--project/--scopes/--federation）
node dist/src/cli.js answer 技能施法主链路 --mode fast  # 生成答案（需 LLM key）
node dist/src/cli.js mcp                    # stdio MCP（internal compatibility only）
node dist/src/cli.js dsh-check              # 启动/释放内嵌 DSH 最小核心并列出关键服务
```
