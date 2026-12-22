# 测试与探针安全

本文记录 2026-12-05 的一次**AI 测试脚本误删真实用户目录**事故，以及此后测试/探针的硬规则与修复设计。
给所有在本仓库执行测试、探针、审查的 Agent 与开发者读。

## 一句话结论

测试和探针的**运行期临时文件只允许落在 `<repo>/.tmp/`**。任何清理操作，删除前都必须断言目标路径
**严格位于 `<repo>/.tmp/**` 内**；`.tmp/` 之外（仓库其它目录、用户目录、系统目录）一律拒绝删除，
守卫失败就停下报告。**禁止**把 `$HOME` / `%USERPROFILE%` / `%TEMP%` / `C:\Users\...` 作为写入或删除目标。

## 事故复盘

### 时间线（2026-12-05）

* **18:58**：上一轮团队的一个只读审查子 Agent 为验证 CLI 校验行为，用内联 PowerShell 写了一个探针：
  先建“临时目录”，跑 3 条只读 CLI，`finally` 里递归删掉这个目录。
* 脚本执行中，第一行赋值失败但脚本没有检查失败；后续命令继续使用**失败后残留的真实用户目录**路径。
* **约 57 秒后**（18:59 前后）脚本被中断；此时 `finally` 中的递归删除已经作用到真实用户目录。
* 结果：删掉了 `~/.dsh` 的大部分会话/凭据与 `~/.claude` 配置；部分被占用文件（如 `.cc-switch` 的 SQLite）
  因句柄占用删除失败，异常持续输出。

### 肇事脚本（危险示例，仅作反面教材，**禁止复现**）

```powershell
$home = Join-Path $env:TEMP ('synaptex-cli-probe-' + [guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $home | Out-Null
try {
  # ... 用 SYNAPTEX_HOME=$home 跑 3 条 CLI 探针 ...
} finally {
  Remove-Item -Recurse -Force $home
}
```

### 根因

1. **`$HOME` 是 PowerShell 只读自动变量，且变量名大小写不敏感**。`$home = ...` 赋值失败并报
   `无法覆盖变量 HOME，因为它是只读变量或常量`，但脚本没有检查 `$?` / `$ErrorActionPreference`，
   继续执行。
2. 赋值失败后 `$home` 仍是**真实的 `C:\Users\admin`**。`New-Item` 因目录已存在而失败（同样未检查），
   后续 CLI 探针实际以真实用户目录作为 `SYNAPTEX_HOME` 运行。
3. `finally { Remove-Item -Recurse -Force $home }` 因此递归删除了真实用户目录。
4. 更深层的问题：**临时目录建在仓库外**，清理没有做“目标是否在安全根内”的路径断言；
   只读审查角色也不应执行任何写/删探针。

### 破坏面与恢复状态

* 破坏面：`~/.dsh` 的大部分会话与凭据、`~/.claude` 配置被删除；`~/.cc-switch` 等被占用文件部分残留。
* 恢复状态（克制表述，不重新调查）：上一轮已重建 `~/.claude` 配置；`~/.dsh` 旧会话正文**无本地备份**
  （依据上一轮调查结论）。本文不重新调查、不承诺更多恢复。

### 证据路径（只读）

* `%TEMP%\dsh-subprocess-i0IMLK\dsh-subprocess-36520-33-a22efded0761-stderr.log`：L3-L13 记录
  `无法覆盖变量 HOME` 与 `Remove-Item` 对 `C:\Users\admin` 的删除错误。
* `%TEMP%\dsh-team\2026-12-05-m1.2\`：当轮设计/审查/报告。

> 这些路径属于个人目录，**只允许读，严禁写入或删除**。

## 修复设计

### 1. 测试临时目录统一入口：`tests/helpers/tmp.ts`

* `WORKSPACE_ROOT`：从 `import.meta.url` 向上找 `name === '@synaptex/cli'` 的 `package.json`。
* `TEMP_ROOT = <repo>/.tmp/tests`；`makeTempDir(prefix, parent?)` **只允许在 `TEMP_ROOT` 之下**建目录：
  `prefix` 必须非空、不含 `/` `\`、不是 `.`/`..`、不含 NUL；`parent` 若传入必须**严格**位于 `TEMP_ROOT` 之下
  （`TEMP_ROOT` 本身也拒绝）；创建结果再次断言严格在 `TEMP_ROOT` 之下。非法参数抛 `Error`。
* `cleanupTempDir(dir, remover?)`：目标必须**严格位于 `TEMP_ROOT` 之下**（`TEMP_ROOT` 本身也拒绝），
  否则抛错且**不调用删除器**；空值直接返回。删除动作由可注入的 `TempDirRemover` 执行，默认递归强制删除。
* `isInsideWorkspace` / `assertInsideWorkspace`：基于 `path.relative` 判断，兼容 Windows 盘符/大小写；
  仍导出，但**只作“位于工作区内”的纯判定**，不再是删除能力的边界。
* 运行期**不主动写用户目录**；唯一的例外是下面的兜底回归用例，它以纯判定/注入 remover 的方式只读引用
  `os.tmpdir()` / `os.homedir()`，不会把它们交给任何删除函数。

### 2. 迁移既有测试

当时 7 个测试文件的 `mkdtempSync(...)` 改为 `makeTempDir(...)`，`rmSync(...)` 改为 `cleanupTempDir(...)`；测试语义不变。

### 3. 安全 CLI 探针：`scripts/cli-probe.mjs`

* 纯 Node ESM，替代内联 PowerShell；`node scripts/cli-probe.mjs`（`npm run probe:cli`）。
* 探针目录固定为 `<repo>/.tmp/cli-probe/`；**创建/候选/清理三处都断言严格位于该目录之下**
  （`assertInsideProbeParent`，探针根 `.tmp/cli-probe` 本身也拒绝），`finally` 删除前**再次断言**。
* `--self-test`：断言守卫拒绝系统临时目录、用户主目录、仓库上级目录、`<repo>/src`、探针根 `.tmp/cli-probe` 本身；
  **不创建、不删除任何东西**，通过时打印 `SELFTEST OK`。
* 正常模式要求先 `npm run build`；用最小 config（不可达 `baseUrl`，不发外部网络请求）跑 3 条只读 CLI，
  输出 JSON 摘要。

### 4. 回归用例：`tests/temp-safety.test.ts`

* 真实行为断言：`makeTempDir` 返回目录存在、严格位于 `.tmp/tests` 下（含嵌套 `parent`），
  `cleanupTempDir` 后消失；非法 `prefix`/`parent` 一律抛错且不创建。
* 拒绝删除：对 `os.homedir()`、`os.tmpdir()`、仓库上级目录、`<repo>/src`、`TEMP_ROOT` 本身逐个
  `cleanupTempDir(target, spy)`，断言抛错且注入的 spy **未被调用**（`removed.length === 0`，证明**没有发起任何删除**）、
  存在的目标仍存在。真实目录/系统临时目录**只**用于纯判定断言或 spy，绝不交给默认删除函数。
* 静态扫描：纯函数 `scanSourceText(relativePath, text)` 返回 `文件:行号: 模式`。用例先注入危险样本
  （`tmpdir()`/`homedir()`/`process.env.TEMP`、`$home =`、`Remove-Item ... $home`、`Remove-Item ... C:\Users\`、
  `rm -rf ~`、`Remove-Item ... $env:TEMP`）断言**非空且行号精确**，干净样本 0 命中；再扫描仓库
  `src`/`tests`/`scripts`/`web`/`profiles`（跳过 node_modules/dist/.tmp/.git，
  扩展名 `.ts/.mjs/.js/.ps1/.sh/.cmd/.bat`，自排除 `tests/temp-safety.test.ts`），命中即 `assert.fail` 列出全部
  `文件:行号: 模式`。
* 子进程跑 `scripts/cli-probe.mjs --self-test`：断言 exit 0、输出 `SELFTEST OK`，并快照断言**零副作用**
  （`.tmp/cli-probe` 条目名、`%TEMP%` 下 `synaptex-*` 条目名前后 `deepEqual`，用户主目录仍存在）；断言 `.gitignore` 含 `.tmp/`。
* 涉及数据目录的用例（`tests/answer.test.ts` 的 `initConfig`）在用例内把 `SYNAPTEX_HOME` 指向临时目录、
  `finally` 还原，避免在干净机器上创建默认数据目录。

### 5. 规约与门禁

* 根 `AGENTS.md`：门禁命令、测试/探针硬规则、PowerShell 陷阱。
* `.gitignore`：`.tmp/` 不入库。
* 测试/探针运行期不写用户目录：**涉及数据目录的测试**需显式覆盖 `SYNAPTEX_HOME`
  （`initConfig` 用例已在用例内指向临时目录并还原）；**CLI 探针**由 `scripts/cli-probe.mjs` 自动覆盖到
  `.tmp/cli-probe/` 下的 `probeHome`。

## 今后规程

1. 需要临时目录 → 只用 `tests/helpers/tmp.ts`；需要临时 CLI 数据目录 → 只用 `scripts/cli-probe.mjs` 的模式。
   唯一例外是 `tests/temp-safety.test.ts` 的兜底用例：它只做**纯判定断言**或传注入 remover 的 spy，
   **绝不把真实目录交给删除函数**。
2. 写脚本前先问：**这个删除的目标路径严格位于 `<repo>/.tmp/**` 内吗？** 不确定就停下来报告，不执行删除。
3. PowerShell 中不要用 `$home` / `$HOME` 命名变量；命令失败要显式处理，不假设赋值/创建成功。
4. 只读审查角色不执行任何删除/写入探针，只跑仓库内已有门禁。
5. `temp-safety` 的静态扫描覆盖**常见**危险模式（固定扩展名 + 固定正则），**非完备**：它不能保证拦住
   仓库外脚本、别名/大小写变体或全部语言/写法。扫描命中时修测试/脚本，不要改扫描器绕过；扫描未命中也
   不代表安全，仍依赖规程与人工审查。

## 如何验证

```powershell
npm run build
npm test                                  # 应全部通过；运行期临时目录只在 <repo>/.tmp/tests
node scripts/cli-probe.mjs --self-test    # 输出 SELFTEST OK，exit 0
npm run probe:cli                         # 3 条只读探针，JSON 摘要；退出后 .tmp/cli-probe 下无残留
git status --porcelain                    # .tmp/ 不应出现在变更里
Get-ChildItem <repo>\.tmp -Force          # 只应有 tests/ 等本地目录，且可随时整体删除
```

负面验证（已自动化）：`tests/temp-safety.test.ts` 用 `scanSourceText` 对注入的危险样本断言**非空且行号精确**
（`tmpdir()`/`homedir()`/`process.env.TEMP`、`$home =`、`Remove-Item ... $home`、`Remove-Item ... C:\Users\`、
`rm -rf ~`、`Remove-Item ... $env:TEMP`），对干净样本断言 0 命中；因此扫描器“能报错”不依赖手工负验证。
手工补充（可选）：临时在任一测试文件里写 `tmpdir()` 后跑 `npm test`，`temp-safety` 应报
`tests/xxx.test.ts:<行号>: /\btmpdir\s*\(/`；验证后立即还原。

## 残余风险

* **产品运行期默认数据目录仍是 `%APPDATA%\Synaptex`（Windows）/ `~/.synaptex`**：这是产品行为，
  不是测试行为；涉及数据目录的测试需显式覆盖 `SYNAPTEX_HOME`（`initConfig` 用例已覆盖），CLI 探针由脚本覆盖。
* **路径守卫是词法判定，不做 `realpath`**：不解析 symlink/junction 逃逸（当前仓库无此场景）；如未来需要，
  按真实路径解析再断言。守卫也依赖传入绝对路径（相对路径会随 `process.cwd()` 变化）。
* 静态扫描只覆盖仓库内固定目录/扩展名与固定正则，**非完备**：无法防御仓库外脚本、别名/大小写变体、
  仓库根级脚本或全部语言/写法；仍依赖规程与人工审查。
* `.tmp` **之外**的历史残留（例如 `%TEMP%` 下旧版本留下的 `synaptex-*`）不会被自动清理；
  清理属工作区外删除，必须人工确认。
* 文档目录允许出现危险示例代码（如本文），扫描器只覆盖源码目录，避免把教学示例误判为违规。

## 2026-12-22　评测、浏览器和安装后的回归

- O1/O4/O5 的独立开发脚本和 O2 的浏览器、Windows 安装脚本都从 `dist/tests/helpers/tmp.js` 使用同一目录工厂。先构建再运行。逐题报告、截图和服务日志留在 `.tmp/tests`，不加入 Git。只通过 `cleanupTempDir` 清理脚本自己创建的夹具。
- 浏览器测试把临时配置、浏览器 profile、Playwright Core 和缓存放在本次目录。测试服务使用回环替身，记忆查询设置指向测试目录。Windows 安装脚本显式指定三种快捷方式、安装和数据目录。安装后的服务冒烟仅接受解析后位于 `.tmp/tests` 内的包入口，另建数据、工作区和合成密钥。独立进程经锁 PID 与项目标识确认，使用 HTTP 优雅退出。
- 运行全量门禁时保留系统临时目录的正常判定。路径安全测试会用系统路径作为仓库外反例，通过注入的 spy 验证零删除。不要把整套门禁的系统 TEMP 改指测试子目录。缓存、日志单独指定仓库内路径，浏览器及安装进程在各自范围重定向临时文件。
