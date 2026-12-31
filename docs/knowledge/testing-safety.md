# 测试与探针安全

## 运行期临时文件只能写入仓库 `.tmp`

测试和探针的运行期文件只能位于 `<repo>/.tmp/`，不得把系统临时目录、用户目录或凭据目录作为写入或删除目标。删除前必须确认目标属于本次运行创建的 `.tmp` 子目录，守卫失败就停止并报告。

## 测试临时目录使用统一入口

测试通过 `tests/helpers/tmp.ts` 的 `makeTempDir` 创建目录，通过 `cleanupTempDir` 清理目录。两个函数都拒绝根目录本身、路径穿越、跨盘路径和符号链接解析后越出 `<repo>/.tmp/tests` 的路径，清理器也拒绝直接删除符号链接。

## CLI 探针使用固定目录和自检

CLI 探针统一运行 `node scripts/cli-probe.mjs`，数据目录位于 `<repo>/.tmp/cli-probe/`。探针会在创建、写入和清理前检查词法路径与物理路径，`--self-test` 只验证守卫，不创建或删除文件。

## 只读审查不得执行写入探针

代码审查和测试审查角色只运行仓库已有的构建、测试和自检命令，不执行临时脚本、删除命令或用户目录探针。PowerShell 不得使用 `$HOME` 或 `$home` 作为临时变量，命令失败必须检查退出状态。

## 静态扫描是辅助门禁

`tests/temp-safety.test.ts` 扫描常见的用户目录、系统临时目录和危险删除模式，并验证 CLI 探针自检没有副作用。扫描规则不是完整安全边界，新增脚本仍需人工确认路径和清理范围。

## 维护验证命令

在仓库根目录依次运行 `npm run build`、`npm test`、`node scripts/cli-probe.mjs --self-test`。需要生成质量报告时使用 `npm run build` 后运行 `node scripts/quality.mjs`，报告会保留在 `.tmp/tests` 供复核，不得移到仓库外。

## 生产数据目录与测试目录分开

服务运行期可以按产品约定使用 `%APPDATA%\Synaptex` 或 `~/.synaptex`，这不属于测试临时目录。涉及服务数据的测试必须显式设置 `SYNAPTEX_HOME` 到 `makeTempDir` 创建的目录，并在用例结束时清理。
