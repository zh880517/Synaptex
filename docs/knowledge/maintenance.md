# 构建、升级和回归检查

## 从源码运行

先安装受支持的 Node.js，在仓库根目录依次执行 `npm ci`、`npm run build`、`npm run serve`。开发环境和正式服务使用独立的数据目录和端口，避免两个进程写同一个库。日常使用见[项目首页](../../README.md)。

## 打包和验证

运行 `npm test`、`node scripts/cli-probe.mjs --self-test` 和 `npm run release:check`。Windows 发布再运行 `scripts/windows/build.ps1` 生成独立 EXE，然后执行 `scripts/windows/upgrade.ps1`。脚本默认取 `.tmp/windows/Synaptex.exe`，自动请求管理员权限、停止旧服务、替换 EXE、启动服务并检查健康状态。项目不提供用户级 npm 安装或更新入口。

## 回滚

**独立服务回滚**：服务在线更新保留签名版本历史，可从服务台回退到保留版本。使用完整 EXE 升级前应先备份 `%ProgramData%\Synaptex` 和工作区文档。手工恢复时只使用与数据版本匹配的 EXE，不能让旧程序直接打开已迁移到 v3 的数据库。

**数据回滚**（迁移后检索异常、计数不对时）：

1. 停服务。
2. 将当前数据目录完整留存，包含新库及其 WAL、SHM 和日志，记录当前检索量和反馈数。
3. 在独立恢复目录中还原更新前的完整数据备份。只恢复数据库时，使用迁移前 checkpoint 后的 `index.db.bak-*` 作为 `index.db`，不要混用新库的 WAL 和 SHM。
4. 恢复匹配的旧程序，确认它指向恢复目录后再启动。**不能让旧程序直接打开 v3 库。**
5. 对照备份核对 `/api/stats` 的检索日志和反馈、各源文档数、代表性查询及引用正文。保留新旧副本，回退后新增的日志不会自动合并。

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
node scripts/browser/windows.mjs              # Windows 服务、DPAPI、MCP 和浏览器
```

浏览器脚本独立安装锁定的 Playwright Core，可用 `SYNAPTEX_TEST_BROWSER` 指定 Chromium 可执行文件。Windows 安装回归需要受支持的 Node 和 PowerShell 5.1。安装依赖需要 npm registry，KB 和模型请求只使用回环替身。

`dsh-check`（内部命令 `node dist/src/cli.js dsh-check`）需要受支持的 Node 和 DSH 依赖，作为手动冒烟，不进 `npm test`。
