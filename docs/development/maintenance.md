# 构建、升级和回归检查

## 从源码运行

先安装受支持的 Node.js，在仓库根目录依次执行 `npm ci`、`npm run build`、`npm run serve`。开发环境和正式服务使用独立的数据目录和端口，避免两个进程写同一个库。日常使用见[项目首页](../../README.md)。

## 打包和验证

运行 `npm test`、`node scripts/cli-probe.mjs --self-test` 和 `npm run release:check`。通过后用 `npm pack` 生成安装包。部署前核对版本、变更记录和包清单，按[部署指南](../../deploy/README.md)在隔离环境中验证启动、更新和回滚。

## 回滚

**更新工具备份**：成功的 `update.ps1` 会在 `<InstallDir 父目录>\<InstallDir 名>.backups\<时间>-<旧版本>-to-<新版本>\` 保留 `install\`（旧安装目录）与 `data\`（更新前数据目录副本）。需要手工回退时先退出托盘/停服务，再把 `install\` 移回 `<InstallDir>`、把 `data\` 复制回数据目录（先把现数据目录另存为独立副本）；失败自动回滚的证据也在同一目录。备份不会自动删除。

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
node scripts/browser/windows.mjs              # Windows 安装包、服务、DPAPI、MCP 和浏览器
```

浏览器脚本独立安装锁定的 Playwright Core，可用 `SYNAPTEX_TEST_BROWSER` 指定 Chromium 可执行文件。Windows 安装回归需要受支持的 Node 和 PowerShell 5.1。安装依赖需要 npm registry，KB 和模型请求只使用回环替身。

`dsh-check`（内部命令 `node dist/src/cli.js dsh-check`）需要受支持的 Node 和 DSH 依赖，作为手动冒烟，不进 `npm test`。
