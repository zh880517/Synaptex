# Synaptex M2 Phase 1 详细实现规格

> 配套文档：[m2-implementation-plan.md](m2-implementation-plan.md)（任务/约束/验收）、[web-console-design.md](web-console-design.md)（产品设计定稿）。
> 本文补齐实现层契约：让开发会话不需要自行做产品/技术决策。实现若发现本文与设计冲突，按设计执行并先报告；若本文未覆盖且影响验收，先报告再补文档。

## 1. 当前代码盘点与重构映射

| 现状 | 问题 | 目标 |
| :--- | :--- | :--- |
| `src/cli.ts`（约 38KB） | 命令解析 + 服务启动 + Gateway/AnswerService/DSH 装配 + 旧实验命令混在一起 | 拆出 `src/runtime/`（`startService`/组装/热应用）与内部维护命令；用户可见 CLI 移除 |
| `src/http.ts` | server + 全部路由 + 业务拼装 + 日志 | 拆成 `src/server/`（createServer/router/static/CSRF）与业务服务 |
| `src/config.ts` | 配置类型/默认值/加载/保存 + sources/memoryTools 校验 | 保留类型与校验，新增 `settings/` 持久化/热应用/密钥/源管理 |
| `src/mcp.ts` | 只有 stdio 传输 | 保留工具定义，新增 `src/mcp-http.ts`（Streamable HTTP） |
| `profiles/synaptex/cordis.patch.yml` | provider `baseURL/api/model/keyEnv/reasoningEfforts` 写死，不读 Synaptex 配置 | 由 settings 生成运行时 patch（见 §3） |
| `src/answer/dsh-answerer.ts` | 只接收 provider/model；无思考强度 | 接收 `reasoningEffort` 并传入 `agentOptions`；复用进程内 DSH runtime |
| `src/answer/citation-verifier.ts` | 只支持 `${baseUrl}/chat/completions` | 与 LLM 设置对齐（Phase 1 固定 chat-completions 协议） |
| `web/index.html` | 单页内联样式/脚本，仅检索 | 保留检索页；新增 `/settings`、`/sessions` 页面与共享导航 |
| `package.json` | `bin: synaptex` 是当前用户入口 | 内部 launcher 化；用户入口由托盘/Web 承担 |
| `tests/` 361 例 | 现有 API/MCP/config 行为基线 | 不得删除既有用例；新增测试用临时目录/假服务 |

**必须删除/替换的旧路径**：用户可见 CLI 启动文档与 `bin`、CLI 内重复的 Gateway/AnswerService 装配、静态 profile 里的 LLM 写死配置、HTTP 路由里的业务拼装。不得保留 `if (m2)` 旁路或新旧双装配。

## 2. 进程、启动与模块边界

```text
托盘宿主（Windows 原生，见 §8）
  └─ 启动/守护 1 个 Node 进程：node dist/src/server/main.js
       └─ startService()  // 单进程内：
            Server(HTTP/静态/API/CSRF)
            SettingsService
            Gateway + IndexStore
            AnswerService（fast/deep + citation）
            DshRuntimeManager（进程内 bootDsh，经 AnswerService/DshAnswerer 调用）
            McpHttpServer（/mcp）
```

* `src/server/main.ts` 暴露 `startService(options): Promise<{ server; close() }>`；不解析 CLI 参数，参数来自 env/默认值（`SYNAPTEX_HOME`、`SYNAPTEX_PORT` 可选）。
* 保留内部维护入口（可继续用 `src/cli.ts` 但不出现在用户文档/`bin`）：`index`/`check` 等内部使用；用户入口=托盘/Web/HTTP MCP。
* 启动顺序：load settings → 打开 index.db（自动备份/迁移）→ 构建 Gateway → 有 key 则构建 AnswerService（内嵌 DSH 懒启动）→ 启动 HTTP server → 健康就绪。
* 关闭：`close()` 依次停止 HTTP、AnswerService/DSH、IndexStore；托盘退出先请求 `/api/shutdown` 再兜底 kill。
* 端口被占用：`startService` 抛错，托盘显示错误并允许换端口（配置/环境变量）；不得静默换端口。

## 3. Settings 服务与配置模型

### 3.1 配置来源与写入

* 唯一持久化文件：`<dataDir>/config.json`（现有）；保留 `SYNAPTEX_HOME > %APPDATA%\Synaptex > ~/.synaptex` 解析。
* 写入规则：读旧文件 → 合并新值 → **完整校验** → 备份 `config.json.bak-<UTC yyyyMMddHHmmss>` → 临时文件 + `rename` 原子替换；失败不部分写入，保留备份路径。
* 热应用事务：校验通过 → 构建新组件（Gateway/AnswerService/DSH）→ 成功后原子切换引用并 dispose 旧组件（等待在途请求，超时后记录）；任一步失败 → 丢弃新组件、保留旧组件、回滚 config 文件到备份并返回错误。不得先改配置后补组件。
* 配置兼容：保留现有 `openviking`、`sources`、`defaultProject`、`gateway`、`answer`、`memoryTools`、`federation` 字段；新增只增字段，读取不影响旧配置。

### 3.2 新增/调整的字段

```ts
// config.llm 扩展
interface LlmConfig {
  baseUrl: string;                 // HTTP 接口
  api: 'chat-completions';         // Phase 1 固定；未来再扩 responses
  model: string;
  apiKeyEnv: string;
  reasoningEffort: 'auto' | 'off' | 'low' | 'medium' | 'high'; // 默认 'auto'
}

// settings 服务对外视图（GET /api/settings/llm）
interface LlmSettingsView {
  baseUrl: string;
  api: 'chat-completions';
  model: string;
  reasoningEffort: string;         // 'auto' 或具体档位
  apiKeyEnv: string;
  keyConfigured: boolean;
  keySource: 'dpapi' | 'env' | 'none';
  availableReasoningEfforts: string[]; // 来自模型能力/内置目录；最少含 off/low/medium/high（若支持）
  answer: { mode: 'auto'|'fast'|'deep'; candidateTopK: number; timeoutMs: number; citationCheck: 'off'|'heuristic'|'strict' };
}
```

* 旧配置没有 `reasoningEffort` 时读取默认 `auto`；未知值保存时拒绝。
* `availableReasoningEfforts` 来源：Phase 1 用内置模型目录（`deepseek-flash`: off/low/medium/high）；如未来接入 `dsh-llm` 模型发现，再替换数据源。
* 配置文件中**不得**出现 LLM key 明文。

## 4. LLM 设置与内嵌 DSH 的接线

### 4.1 生成运行时 DSH profile

当前 `profiles/synaptex/cordis.patch.yml` 写死了 `llm-pi-ai` 的 provider 配置，必须改为由 settings 生成：

1. 在 `<dataDir>/dsh-profile/` 生成运行时 profile 副本（`package.json`、`cordis.patch.yml` 等；从包内 `profiles/synaptex` 复制，避免写只读安装目录）。
2. 生成 `cordis.patch.yml` 时，`dsh-llm-pi-ai.providers.litllm` 使用设置值：
   ```yaml
   apiKeyEnv: <config.llm.apiKeyEnv>
   api: openai-completions          # 由 chat-completions 映射
   baseURL: <config.llm.baseUrl>
   models:
     - id: <config.llm.model>
       contextWindow: 1000000
       reasoningEfforts: { off: null, low: low, medium: medium, high: high }
   ```
3. `bootDsh()` 支持传入运行时 profile 目录；DshAnswerer 的 `agentOptions`：
   ```ts
   { provider: 'litllm', model: config.llm.model,
     ...(reasoningEffort !== 'auto' ? { reasoningEffort } : {}) }
   ```
   `auto` 时省略，交给适配器默认；显式档位必须属于该模型 `reasoningEfforts`。
4. `apiKeyEnv` 的密钥来源：优先本地 DPAPI key；若存在，启动/热应用时在**进程内**设置 `process.env[apiKeyEnv] = <decrypted key>`（不写文件、不打印）；否则读环境变量。UI 显示来源；两者都无则 answer 不可用（沿用现有 503/空答案逻辑）。

### 4.2 DPAPI 密钥存储

* 生产 Windows：`dataDir/secrets/llm.bin`，内容为 base64 DPAPI blob（按当前用户加密）。
* 实现方式：Node 无原生 DPAPI；用 Windows PowerShell 5.1 的 `System.Security.Cryptography.ProtectedData` 做加密/解密：
  - 通过 `child_process.spawn` 调 `powershell.exe -NoProfile -NonInteractive -Command <脚本>`；
  - 明文/key 通过 **stdin** 传入，绝不放在命令行参数或日志；stdout 返回 base64 密文，解密同理；
  - 文件写入后可选 `icacls` 限制当前用户；DPAPI 本身已绑定用户。
* 非 Windows / PowerShell 不可用：`SecretStore.available=false`，保存 key 返回明确错误（不允许明文 fallback、不允许静默忽略）。
* `SecretStore` 接口（供测试替换）：
  ```ts
  interface SecretStore {
    available(): boolean;
    has(): boolean;
    get(): Promise<string | undefined>;
    set(value: string): Promise<void>;
    clear(): Promise<void>;
  }
  ```
* 测试：使用内存/临时 fake SecretStore；DPAPI 集成测试仅在 Windows 手工执行（CI 为 Linux，不跑）。

### 4.3 测试连接

* `POST /api/settings/llm/test`：用当前设置（或 body 覆盖）发一次轻量请求：
  - 优先 `GET {baseUrl}/models`（Bearer key）；不支持时回退最小 `POST {baseUrl}/chat/completions`；
  - 超时 10s；只返回 `{ok, latencyMs, model, detail?}`；detail 不含 key/完整 headers；
  - 验证思考强度：若显式档位不在 `availableReasoningEfforts` 内，返回 400 并列出可选档位。

### 4.4 Citation verifier（strict 时）

* Phase 1 固定 `api=chat-completions`：继续调用 `${baseUrl}/chat/completions`；
* 请求体带 `model` 与（显式时）`reasoning_effort`；失败保持现有“保留原答案”行为；
* key 来源与 DSH 一致（本地 DPAPI 优先）。

## 5. OpenViking 源配置

复用现有 `resolveSources/validateSources/resolveDefaultProject`（`src/config.ts`）并抽出可复用服务：

* **存储形态**：
  * 单源：只写 `openviking.baseUrl/kbUri/project`，不写 `sources`（保持旧配置）；页面把派生源展示为默认源。
  * 多源：写 `sources[]` + 可选 `defaultProject`；保留 `openviking` 原值但不再参与（或显式删除需页面确认；实现选择需在文档/报告说明）。
* **校验**（复用 + 补充）：id 非空唯一；baseUrl 合法且不含 userinfo；kbUri/project 非空；scope∈{project,global}；`(baseUrl,kbUri)` 不重复；`defaultProject` 必须匹配 enabled project source；非法返回 400 和字段级错误。
* **测试连接**：用现有 `OpenVikingClient`（或同等 HTTP）对源执行 `GET /health` + `fs/ls`（或一次 `find`），返回 `{ok, latencyMs, documents?}`；超时/错误映射为可读信息。
* **热应用**：用新 sources 重建 Gateway（单进程），不改 index.db；返回 `{applied:true, requiresIndexRebuild:boolean}`。
* **索引重建**：抽出 `rebuildIndexForSources`（从 CLI 现有逐 source build 逻辑迁移），按 source 增量/全量；API 返回进度/结果。**已交付口径（T9 R-40 裁决，与 `architecture.md` §16.5 一致）**：HTTP 重建返回 **200 + `ok:false` + `errors[]`**（单 source 失败不升级为 500）；**500 仅 `EINDEX`、409 仅 `EBUSY`**；有失败时**不 prune**；内部维护命令 `node dist/src/cli.js index` 失败退出码 **1**。
* **索引状态**：`/api/settings/sources` 附每 source `documents/sections`（`IndexStore.countsBySource()`）。

### 5.1 API 草案

| 方法/路径 | 请求 | 响应/规则 |
| :--- | :--- | :--- |
| `GET /api/settings/sources` | — | `{mode:'single'|'multi', openviking?, sources?, defaultProject?, index:{bySource:[...]}}`（baseUrl 脱敏，不含密钥） |
| `PUT /api/settings/sources` | `{mode, openviking?, sources?, defaultProject?}` | 校验 → 写配置 → 热应用；400 字段错误；返回 `requiresIndexRebuild` |
| `POST /api/settings/sources/test` | `{source}` 或 `{mode,...}` | `{ok, latencyMs, detail?}` |
| `POST /api/index/rebuild` | `{sourceId?}` | `{ok, sources:[{id,indexed,removed,failed}], errors?}`；长任务可同步执行（Phase 1 可接受），超时/错误可见 |

## 6. HTTP 控制台 API

### 6.1 通用规则

* 只 bind `127.0.0.1`；JSON API 返回 `application/json`。
* 写接口（PUT/POST 除 `/api/search`、`/api/answer`、`/api/feedback` 等既有只读/业务接口）必须：
  * `Content-Type: application/json`；
  * `X-Synaptex-Request: 1` 自定义头；
  * `Origin` 存在时必须等于 `http://127.0.0.1:<port>`；否则 403。
  （自定义头触发浏览器 CORS 预检，普通表单/跨站请求无法伪造；不设 CORS 允许头。）
* 错误格式：`{error:{code,message,fields?}}`；不泄漏内部路径/密钥。
* 请求体大小限制（如 256KB）；JSON 解析失败 400。

### 6.2 端点

* `GET /api/settings/llm`：返回 §3.2 视图；key 不返回。
* `PUT /api/settings/llm`：`{baseUrl, api, model, reasoningEffort, apiKeyEnv, apiKey?, clearKey?, answer?}`；校验/写配置/热应用；`apiKey` 只在内存中处理。
* `POST /api/settings/llm/test`：见 §4.3。
* `GET/PUT /api/settings/sources`、`POST /api/settings/sources/test`、`POST /api/index/rebuild`：见 §5.1。
* `GET /api/settings/overview`：版本/端口/数据目录/OpenViking 连通性/索引状态/`/api/stats` 摘要/托盘状态（可并入 `/api/config`，但新增更清晰）。
* `GET /api/sessions`：Phase 1 返回 `{supported:false, reason:'coming in Phase 3'}` 或空列表；不得假装有数据。
* `POST /api/shutdown`：仅本机同源，触发优雅退出（托盘/页面用）。
* 既有端点（`/health`、`/api/config`、`/api/index/status`、`/api/stats`、`/api/search`、`/api/answer`、`/api/section`、`/api/feedback`）保持响应兼容（现有测试锁定）。

## 7. Web 控制台页面

文件：`web/index.html`（检索页，保留）、`web/settings.html`、`web/sessions.html`、共享 `web/console.css`/`web/console.js`（避免内联重复；若实现选择内联也可，但必须共享导航与 CSRF 头）。

* 导航：检索 / 管理 / 会话；`/settings` 为托盘单击默认页。
* `/settings` 区块（按设计 §4）：
  1. 服务状态（版本/端口/数据目录/OpenViking/索引/统计/日志入口）；
  2. **LLM 设置**：HTTP 接口（baseUrl）、协议（Phase 1 固定显示 chat-completions）、模型、默认思考强度下拉（auto/off/low/medium/high）、apiKeyEnv、API Key 输入（占位符“已配置”时不显示明文）、测试连接、保存/清除、答案参数（可折叠）；
  3. **OpenViking 源配置**：单/多源切换、源列表（id/baseUrl/kbUri/project/scope/enabled）、新增/编辑/删除/启停、测试连接、保存并应用、重建索引、按 source 展示文档/章节数；
  4. 日志/备份入口（Phase 1 可只展示路径/最近日志）。
* `/sessions`：占位页，显示“Phase 3 提供：本服务检索/答案/反馈请求记录”，不读取 DSH/OpenViking 完整会话。
* 表单交互：fetch 带 `X-Synaptex-Request:1`；成功/失败提示；保存前确认；保存中禁用按钮；错误按字段显示；不把 key 回显到 DOM。
* 静态路由：`GET /settings`、`/sessions` 返回对应 HTML；`GET /` 检索页；其余静态资源从 `web/` 提供（防路径穿越）。

## 8. 原生 Windows 托盘宿主

Phase 1 采用**零 Node 新依赖**的 Windows 原生方案：

* 文件：`tray-host/synaptex-tray.ps1`（PowerShell 5.1 + WinForms `NotifyIcon`）、`tray-host/synaptex-tray.vbs`（`wscript` 隐藏控制台启动 ps1）、`tray-host/install.ps1`（可选创建启动文件夹快捷方式）、`tray-host/README.md`。
* 启动：
  * VBS 以隐藏窗口运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File synaptex-tray.ps1`（无控制台窗口）；
  * 脚本用命名 Mutex `Global\SynaptexTray` 保证单实例；已有实例则唤起管理页；
  * 定位仓库/安装目录（脚本所在目录的父目录）；`Get-Command node` 找 Node；启动 `node dist/src/server/main.js`（`Start-Process -WindowStyle Hidden`，工作目录=项目根，环境继承 `SYNAPTEX_HOME` 等）；
  * 轮询 `http://127.0.0.1:4318/health`（超时比如 30s），失败显示 balloon 并保留日志。
* 托盘交互：单击=打开 `http://127.0.0.1:4318/settings`（默认浏览器）；右键菜单：打开管理页/打开会话页/复制服务地址/重启服务/退出。
* 退出：先 `POST /api/shutdown`（带 CSRF 头）等待退出，再兜底结束子进程；移除图标。
* 重启：优雅停止后重新启动子进程。
* 日志：`<dataDir>/logs/tray.log`（启动/健康失败/重启/退出）；日志不记录密钥。
* 开机自启默认关闭；`install.ps1` 可选创建当前用户启动文件夹快捷方式（不写系统级注册表）。
* 测试：Windows 手工验收清单（§10）；CI（Linux）只做 PowerShell 语法静态检查可选，不执行托盘。

## 9. 无 CLI 与打包

* 新增 `src/server/main.ts`（服务入口），`npm run serve` 内部使用；托盘宿主直接 `node dist/src/server/main.js`。
* `package.json`：
  * 移除用户可见 `bin`（或至少不再宣传；Phase 1 目标删除 `bin.synaptex`）；
  * `scripts` 保留内部开发/构建/测试/发布检查；新增 `serve`；
  * `files` 如发布托盘则加入 `tray-host/`；`web/` 已包含。
* README：用户安装/启动改为“双击托盘宿主/快捷方式”，不再以 CLI 作为产品入口；内部开发命令可保留在“开发”章节但明确非用户入口。
* 旧 CLI 命令按设计 §7 迁移：`init/index/check` → 管理页/启动自动初始化；`search/answer` → Web/API/MCP；`start` → 托盘；`mcp` stdio → `/mcp`（stdio 仅内部兼容）；`dsh-check` → 管理页自检。
* 删除旧 CLI 用户命令时，需删除对应 README/package 入口；内部维护命令可暂留但不得出现在用户文档，且不得成为第二套启动/装配路径。

## 10. 测试与验收补充

### 10.1 自动化测试（Linux CI 可跑）

* Settings：JSON 校验/默认值/备份/原子写（临时目录）；配置兼容（旧 config 无新字段）。
* LLM：fake SecretStore；测试连接 mock HTTP；思考强度合法/非法；热应用失败回滚；API 视图不返回 key。
* Sources：单/多源校验、增删改、测试连接 mock、热应用、按 source 重建索引（临时 index.db）。
* Web：`/settings`、`/sessions` 200；POST 缺 CSRF/Origin/JSON 分别 403/400；表单成功路径调用真实设置服务。
* MCP HTTP：SDK client 初始化、tools/list、`synaptex_search` 调用、关闭。
* 既有 361 例全过、用例只增；CI Node24 Linux 下不得依赖 DPAPI/托盘。

### 10.2 Windows 手工验收

1. 双击托盘启动器：出现托盘图标，无控制台窗口；单击打开 `/settings`。
2. 关闭页面，服务仍运行；退出托盘后进程/端口释放。
3. 管理页配置 LLM（HTTP 接口/模型/思考强度/key）→ 测试连接 → 保存 → 新请求使用新配置（可重启验证持久化）；key 不出现在 `config.json`/日志/页面。
4. 管理页配置 OpenViking 源（多源/启停/测试连接）→ 热应用 → 重建索引 → 检索命中新源。
5. DSH 以 streamable-http 接入 `/mcp` 并调用 `synaptex_search`。

### 10.3 兼容回归

* 对比重构前后既有 HTTP/MCP/config/index 行为；现有测试不得删减；
* 若必须改测试（如 CLI 移除），在报告中说明等价覆盖与替换理由。

## 11. 风险与需报告项

* `profiles/synaptex` 静态 provider 改为生成式：需验证 `bootDsh` 对运行时 profile 副本的兼容（`installAnchor`/`loadProfileDirectory`）；若不可行，改为在 `bootDsh` 内构造 patches，报告方案。
* DPAPI 依赖 Windows PowerShell 5.1 的 `ProtectedData`；若目标机器不可用，保存 key 失败并提示，不得明文降级。
* 托盘宿主为 Windows-only，CI Linux 无法自动验收；必须手工清单 + 明确未验证项。
* 若 `dsh-llm-pi-ai` 的 `api` 值/`reasoningEffort` 字段与本文不一致，以 DSH 文档为准并在报告中记录（不得静默忽略思考强度）。
* 端口占用、单实例冲突、DSH 热重启失败等边界必须在页面/日志给出可见错误。
