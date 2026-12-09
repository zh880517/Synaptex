# Synaptex M2 Phase 2 验收记录（P1 / P2，2026-12-09）

> 本文记录 **Phase 2 首批任务**（P1 R-30 清理、P2 OpenViking 记忆查询开关）的交付与验收证据。
> 需求来源：[m2-implementation-plan.md](m2-implementation-plan.md) §0 F11/S5/S6/S7 + §8；产品设计：[web-console-design.md](web-console-design.md) §4.5/§5/§9；实现方案：`.tmp/m2/reports/p2-plan.md`（过程产物，不入库）。

## 1. 交付范围与状态

| 任务 | 内容 | 状态 | 提交 |
| :-- | :--- | :--- | :--- |
| P1 | R-30 死导出清理 + 现码核实（`LlmKeyManager.state()` 从未存在） | **DONE** | `b188092` |
| P2 | 记忆查询开关：门面/API/装配/页面/文档（`plugin.dsh` 四键，采集恒定） | **DONE** | `1532fd8` + 本组文档提交 |
| P3 | 索引重建高级操作/历史 | 未开始 | — |
| P4 | 日志与备份导出 | 未开始 | — |
| P5 | Phase 3 会话页内容 | 本期不做（Q4） | — |

## 2. P2 验收矩阵（board §12.3 九条）

| # | 验收项 | 证据 | 结论 |
| :-- | :--- | :--- | :--- |
| 1 | 状态显示：插件安装、`ovcli.conf` 路径（展示用）、四键解析值与来源；不显示凭据 | `GET /api/settings/openviking-memory`；`tests/openviking-memory.test.ts` P/S 组、`openviking-memory-api.test.ts` GET 契约；`dshHome` 注入探测 E9 | 通过 |
| 2 | `query on`：只置四键默认（`mcpEnabled:true/autoRecall:true/noAutoInject:false/sessionHistoryPointer:true`），`enabled`/`autoCapture` 不变 | 真值表常量 + 全树 diff 白名单（4 叶）+ 写前写后采集键断言；A 组 A1/A2/A6/A7/A8/A9；API POST | 通过 |
| 3 | `query off`：四键取反；采集仍生效 | 同上；A 组 A1/A6；e2e E2（四键取反、采集键不变）；页面披露“停止自动召回/注入，采集与写入不受影响” | 通过 |
| 4 | 写前备份：命名/位置可见；失败不部分写 | 备份 `.bak-<UTC14>`（同秒 `-2`）、`view.backups`；A4/A5/F5；API 409 文件未变 | 通过 |
| 5 | 原子写：临时文件 + rename（与 Phase 1 同语义） | 复用 `config-store` 的 `writeConfigAtomic`；F6/F7/F8；失败注入回滚 | 通过 |
| 6 | 可恢复：查看备份/恢复原值；采集不被静默改变；坏文件可补救 | `restore()` 名称/路径守卫 + 采集键漂移 `ERESTORE` 拒绝 + 坏 JSON 可恢复；R1–R9、D5、API restore 7 例、e2e E7 | 通过 |
| 7 | 提示“重启 DSH 生效”；不自动重启/不 spawn | `restartRequired:true` + 页面 hint；源码无 `child_process`；W8 | 通过 |
| 8 | HTTP 契约：GET/HEAD、POST、restore、CSRF 三条件 | `routes-settings.ts`；29 例 API 测试（405/CSRF/400/409/413/503/500）；既有 `/api/settings/*` 零回归 | 通过 |
| 9 | 测试安全：只写 `.tmp/**`，不碰真实 home | 全部用例注入 `confPath`/`dshHome`/`home`；构造期零 IO（fs spy）；`temp-safety.test.ts` 全仓扫描 0 命中 | 通过 |

## 3. 门禁（2026-12-09 本机）

```powershell
npm run build                              # exit 0
npm test                                   # 1150 tests / 1149 pass / 1 skip / 0 fail（83 个测试文件）
node ./node_modules/typescript/bin/tsc --noEmit   # exit 0
node scripts/cli-probe.mjs --self-test     # SELFTEST OK
node scripts/release.mjs --check --skip-build      # PASS（提交前 9 PASS / 2 WARN / 1 SKIP；WARN=CHANGELOG Unreleased + git dirty）
npm pack --dry-run --json                  # 156 项 / 303496 B（tray-host 0、dist/tests 0、无 .bin）
git diff --check                           # exit 0
```

用例演进：P2 起点 1036（82 文件）→ **1150（83 文件）**，新增 114、零删除（门面 60 / API 29 / service 11 / 页面 11 / gaps 3）。

## 4. 已知限制与残余风险

1. **视图是文件层解析值**：`plugin.dsh` > `plugin` > 插件默认；DSH 进程环境变量优先级最高，工作区 `.openviking/config.json` 可覆盖 `autoRecall`——页面已注明，运行期真值可能不同。
2. **`off` 的副作用**：移除 MCP 查询工具与随包 skills，并停止自动召回/注入；**采集与写入不受影响**（本页永不写 `enabled`/`autoCapture`）。
3. **restore 采集守卫**：备份若会改变 `enabled`/`autoCapture`（有效值比较）→ `ERESTORE` 拒绝、不写盘；坏 JSON/形状非法时跳过比较（唯一补救路径，恢复前先备份坏字节）。
4. **跨进程写窗口**：无文件锁；与其它进程同时写 `ovcli.conf` 可能互相覆盖（登记）。
5. **插件安装探测**只覆盖默认 `~/.dsh`（可用 `dshHome` 注入）；自定义安装位置可能显示“未检测到”。
6. **浏览器交互无自动化**：页面为静态锁 + 真实服务端到端；`关闭查询 → 重启 DSH → 观察工具消失/采集仍写入` 需手工验收（见 §5）。
7. **POSIX 权限**：写入后文件 mode 0o600（安全方向）。

## 5. 手工验收（待人工，未执行）

| # | 步骤 | 期望 | 结论 |
| :-- | :--- | :--- | :--- |
| M1 | 打开 `/settings`，记录当前四键/路径/备份 | 与 `~/.openviking/ovcli.conf` 的 `plugin.dsh` 一致；页面无凭据 | 未执行·待人工（需桌面） |
| M2 | 选择 `query off` → 应用 → 重启 DSH → 打开 DSH 会话 | OpenViking MCP 查询工具与 skills 消失；自动召回/注入停止；采集仍写入（可在 OpenViking 侧看到新记忆） | 未执行·待人工 |
| M3 | 点“恢复”回备份 → 重启 DSH | 四键恢复；采集开关不变；工具/召回恢复 | 未执行·待人工 |
| M4 | 制造坏 JSON 后打开页面 | 页面只允许“恢复”，应用/开关禁用；恢复后可再回退 | 未执行·待人工（服务端行为已由 R8 覆盖） |

## 6. 提交与证据

```text
P1: b188092 chore(P1): remove zero-consumer settings exports and correct R-30
P2: 1532fd8 feat(P2): OpenViking memory query switch with guarded ovcli.conf writes
P2 docs: 本次文档提交（README/CHANGELOG/design/architecture/本记录）
```

* 报告：`.tmp/m2/reports/p2-dev.md`（实现）、`p2-review.md`（审查 F1–F9 与复核）、`p2-test.md`（独立测试，48 组断言 + 3 例补测）。
* 未 push、未改版本号（`0.1.0`）、未 `npm install`、未 publish。
