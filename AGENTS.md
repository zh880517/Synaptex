# AGENTS.md

Synaptex：本地知识检索网关（OpenViking KB → 章节级索引 → 最小答案），提供 HTTP、Web 控制台、MCP 和 `synaptex` 用户命令入口。
Node `>=24.9.0 <25 || >=26.0.0 <27`（推荐系统 Node 26.x，无需并行安装多个版本）。

## 开发收尾

每次功能开发或修复完成后，按项目 Skill [synaptex-docs](.agents/skills/synaptex-docs/SKILL.md) 核对、更新并验证可检索的项目文档。在提交前完成这一步。纯内部改动没有新的读者决策时，无需制造文档变动。

## 文档目录规则

`docs/` 只保留 `knowledge/` 和 `evaluation/` 两个目录。

- `docs/knowledge/` 只收录已经确认的产品行为、功能说明、系统架构、代码架构、接口契约和维护约束。该目录由 `.synaptex/config.json` 收录进项目知识库，供 AI 理解项目和定位代码时检索。
- `docs/evaluation/` 只保留未完成、待处理、待重跑或仍需跟踪的计划和验收事项。`plans/` 放任务，`verification/` 放当前验收与评测。
- 已完成的原始验收和实验记录移到仓库根目录 `archive/verification/`，不进入知识库。稳定结论先提炼到 `docs/knowledge/`，再归档原始记录。
- 同一主题需要同时说明产品行为和实现依据时，产品行为写进 `docs/knowledge/`，评测目录只保留未决事项或复测记录，并链接到知识正文。不要把未决计划、验收前状态和历史实验数据写进知识库。

## 门禁命令

```powershell
npm run build        # tsc → dist/
npm test             # build + node --test "dist/tests/**/*.test.js"（Node 24.9+ / 26）
node scripts/cli-probe.mjs --self-test   # 探针路径守卫自检（不创建/不删除）
npm run serve        # 服务入口 = node dist/src/server/main.js

# 内部维护命令（非用户入口；只在"开发/维护"语境使用，不得写进安装/升级/发布说明）
node dist/src/cli.js index | search <q> | answer <q> | mcp | dsh-check
```

改动代码后必须自跑 `npm run build` 与相关测试；用例数只能增。不改版本号、不 build 产物入库、不 commit（除非明确授权）。

## 测试 / 探针硬规则（2026-12-05 事故后）

1. **运行期临时文件只落 `<repo>/.tmp/`**（测试用 `.tmp/tests`，探针用 `.tmp/cli-probe`）；`.tmp/` 已 gitignore。
2. 测试统一用 `tests/helpers/tmp.ts` 的 `makeTempDir` / `cleanupTempDir`；不要自己拼临时目录。
3. **禁止**把 `os.tmpdir()` / `os.homedir()` / `C:\Users\admin` / `$HOME` / `%USERPROFILE%` 作为写入或删除目标；
   `tests/` 下出现 `tmpdir()` / `homedir()` / `process.env.TEMP|TMP|USERPROFILE|HOME` 会被
   `tests/temp-safety.test.ts` 静态扫描判失败。**例外**：`temp-safety.test.ts` 的兜底用例只做**纯判定断言**
   或传注入 remover 的 spy（断言“未发起删除”），**绝不把真实目录交给删除函数**。静态扫描覆盖常见模式，
   **非完备**（不覆盖仓库外脚本与全部语言/写法），仍依赖规程与人工审查。
4. 清理前必须断言目标**严格位于 `<repo>/.tmp/**`**：`makeTempDir` / `cleanupTempDir` 只允许
   `<repo>/.tmp/tests` 之下（`cleanupTempDir` 连 `TEMP_ROOT` 本身也拒绝，非法 prefix/parent 直接抛错），
   探针只允许 `<repo>/.tmp/cli-probe` 之下。守卫失败就停下报告，绝不“强制删除”。
5. CLI 探针一律 `node scripts/cli-probe.mjs`（或 `npm run probe:cli`），不要写内联 PowerShell / Bash 探针。
6. 只读审查角色（code review / test）不得执行任何删除或写入探针；只跑仓库内已有门禁与只读命令。
7. 临时目录变量不要用 `$home` / `$HOME` 之类命名，改用 `$probeDir` 等非保留名。

## PowerShell 陷阱

* `$HOME` 是**只读自动变量**且变量名**大小写不敏感**：`$home = ...` 会静默失败，随后用的仍是真实用户目录。
* 赋值/管道命令要检查 `$?` / `$LASTEXITCODE` / `-ErrorAction Stop`，不要假设赋值成功。
* 删除前先 `Resolve-Path` 并打印绝对路径，确认位于仓库内；路径参数用 `-LiteralPath`。
* 递归删除只允许针对 `<repo>/.tmp/**` 的、由本次运行创建并已断言过的目录。

事故记录（时间线、根因、证据路径、残余风险）见 [docs/knowledge/testing-safety.md](docs/knowledge/testing-safety.md)。
