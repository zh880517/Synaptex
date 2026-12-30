# 构建、测试与 npm 发布维护

## 运行项目门禁

改动代码后在仓库根目录运行 `npm run build`、`npm test` 和 `node scripts/cli-probe.mjs --self-test`。测试和探针的运行期文件只能落在仓库 `.tmp/`，不得写入用户目录或系统目录。

## 检查 npm 包面

使用 `npm pack --dry-run` 检查包只包含 `dist`、`profiles`、`web`、README、变更记录、许可和声明文件。`bin.synaptex` 必须指向 `dist/src/cli.js`，包面不能包含测试、旧安装脚本或签名资产。

## 发布和升级

发布前运行 `npm run release:check`，确认入口、Web 资源和包面清单完整。升级通过 npm 在用户前缀安装新版本，服务页面不提供包下载或安装操作。升级后重新执行 `synaptex --help`、`GET /health` 和项目 MCP 检查。

## 文档收口

稳定的当前行为写入 `docs/knowledge/`，未完成计划和复测事项写入 `docs/evaluation/`。修改知识文档后先构建，再运行 `node .agents/skills/synaptex-docs/scripts/check.mjs <文档路径>` 和 `node tests/workspace-doc-quality.mjs --evidence`。

## 运行浏览器和集成检查

浏览器脚本使用仓库 `.tmp/` 沙箱，并通过 `SYNAPTEX_HOME` 指向沙箱目录。项目集成检查应从临时工作区启动，不要覆盖用户的 MCP 配置或业务索引。

## 故障恢复边界

迁移只保留经过新包校验的业务配置、可读索引和工作区登记。无法校验的数据库由新服务重建，旧运行时、发布缓存、服务身份和密钥密文不能作为恢复输入。
