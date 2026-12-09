# Synaptex M2 Phase 2 验收记录（P1 / P2 / P3 / P4，2026-12-09）

> 本文记录 **Phase 2 首批任务**（P1 R-30 清理、P2 OpenViking 记忆查询开关、P3 索引重建进度/历史、P4 日志与备份导出）的交付与验收证据。
> 需求来源：[m2-implementation-plan.md](m2-implementation-plan.md) §0 F11/S5/S6/S7 + §8；产品设计：[web-console-design.md](web-console-design.md) §4.4/§4.5/§4.6/§5/§9；实现方案：`.tmp/m2/reports/p2-plan.md`、`p3-plan.md`、`p4-plan.md`（过程产物，不入库）。

## 1. 交付范围与状态

| 任务 | 内容 | 状态 | 提交 |
| :-- | :--- | :--- | :--- |
| P1 | R-30 死导出清理 + 现码核实（`LlmKeyManager.state()` 从未存在） | **DONE** | `b188092` |
| P2 | 记忆查询开关：门面/API/装配/页面/文档（`plugin.dsh` 四键，采集恒定） | **DONE** | `1532fd8` + 本组文档提交 |
| P3 | 索引重建进度/历史：监控状态机/历史文件/两条只读路由/页面轮询/文档（重建 POST 语义不变） | **DONE** | `ed82c76` + 本组文档提交 |
| P4 | 日志与备份导出：环形缓冲/只读诊断门面/4 条只读路由/`#logs` 页面/文档（导出脱敏，不落盘） | **DONE** | `6f2e585` + 本组文档提交 |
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

## 3. P3 验收矩阵（board §12.10.3 六条）

| # | 验收项 | 证据 | 结论 |
| :-- | :--- | :--- | :--- |
| 1 | **进度可观测**：重建中 `GET/HEAD /api/index/rebuild/status` 返回 12 键（`state/phase/ok/startedAt/finishedAt/elapsedMs/sourceId/sourceCount/currentSource/progress/totals/errors`）；running 有 phase 与 done/total，终态有 `ok`+totals，failed 有脱敏 errors；idle 不补零 | `tests/rebuild-monitor.test.ts`（49）+ `rebuild-monitor-api.test.ts`（20，精确键集/HEAD/405/503）；独立测试 T0（逐 phase）、T1（真实 HTTP 精确 12 键）；口径以 `p3-plan.md` §7.1 的 `state/ok/errors` 表达（board 建议形态 `{running,error}` 未逐字实现，D2 已裁决） | 通过 |
| 2 | **历史**：倒序、上限 50、每条起止/耗时/结果/错误摘要；重启后仍在 | H1–H3/H19、E2、E6、T0（同 dataDir 新实例 idle + 历史保留）、T1（真实 HTTP 落盘 `version:1`） | 通过 |
| 3 | **兼容**：`POST /api/index/rebuild` 响应 11 键逐字不变；`EBUSY→409`、`EINDEX→500`、`EINVALID→400`；既有 rebuild 用例零回归 | E1/E3/E4/E5、T1/T2（精确 11 键）、`sources-settings-rebuild` 19/19、`web-console-rebuild-http` 1/1 | 通过 |
| 4 | **安全**：错误摘要无 key/凭据/完整敏感 URL（userinfo 单点脱敏）、历史原子写、路径守卫、无栈 | H16/H17/H4/M5（canary）、T2（真实 partial 响应无密钥/无栈）、T0（写失败零 tmp 残留/路径越界 `EINVALID`）；`redactTextUserinfo` 单点化 | 通过 |
| 5 | **页面**：`#sources` 内两个小节、1s 轮询、`POST` 在飞时不停、终态才停、409 继续轮询、刷新自恢复、历史 warning 独立展示 | 静态锁 16 例（W1–W16）+ 返修 F1–F5；T3a/T3b 用 `node:vm` **真跑原函数**验证调度时序与停止竞态，T3c 变异自检；**浏览器像素级交互待人工（M5–M9）** | 通过（自动化） |
| 6 | **门禁**：build/test/tsc/probe 绿；用例只增（1150 → 1251）；pack 清单合理 | 见 §5 | 通过 |

## 4. P4 验收矩阵（board §12.11.4 七条）

| # | 验收项 | 证据 | 结论 |
| :-- | :--- | :--- | :--- |
| 1 | **日志**：`GET/HEAD /api/logs?limit=200` 200 + 8 键；`lines` ≤200/JSON ≤64KB；`limit` 钳位（0/999/abc/缺省→200，1→1）；空缓冲 `lines:[]`；响应不含令牌/凭据原文；`source=buffer\|file`；文件模式固定 3 名/400/不存在 200 不创建；HEAD/405/503 | `log-buffer` 33、`logs-api` 24、`diagnostics` 51、`logs-service` 12；独立 I1/I2/I2b（真实 123KB 文件尾/220 行长行/空缓冲）；`API` 精确 8 键 | 通过 |
| 2 | **导出**：`?what=config` 200 + 五项头；body = 脱敏 config（`apiKeyEnv` 保留、`memoryTools[].url` userinfo、`headers/env` 整块 `***`）；`what` 非法/重复 → 400；**dataDir 文件集合/mtime 不变**；>1MiB 400；坏 JSON 503；字段级 invalid 200 | `settings-export-api` 43（A/B/E 组）、`diagnostics` G1–G9；独立 I4（真实坏 config → 503）/I5（真实深层脱敏） | 通过 |
| 3 | **备份**：200 **裸数组** 3 键/倒序/空 `[]`/≤200/HEAD/503；下载 200 + 头 + **body 与磁盘 `Buffer.equals`**（含非法 UTF-8）；穿越/空/非 bak/名单外/0 字节/非普通/>1MiB → 400；读失败 503；405 | `settings-export-api` C/D 组、`diagnostics` F 组；独立 I6（真实 0B/>1MiB/目录/非法 UTF-8 备份 + 字节保真） | 通过 |
| 4 | **页面**：`/settings` 200 含 `#logs` 新 DOM、`#status` 入口、旧「本版本不提供」已删、CSP 不变；无 `innerHTML`/Storage/Blob；`<a download>`；错误/空态/告警态互斥 | `web-console-logs-page` 20（W1–W15/P1–P5）、`logs-service` S1–S12；独立 I7/I8（`renderBackupRows` 真跑、15 id 双向交叉锁） | 通过（自动化） |
| 5 | **兼容**：既有 14 路由与 `/nope` 404 形状、`POST /api/index/rebuild` 11 键/状态码不变；既有测试零改动 | `logs-api` F1/F2、`logs-service` S12、独立 I9；`git diff --stat tests/` 只新增文件 | 通过 |
| 6 | **门禁**：build/test/tsc/probe 绿；用例只增（起点 1251）；pack 清单合理 | 见 §5 | 通过 |
| 7 | **安全**：只读接口不写 dataDir（请求前后 `readdirSync` 相等、`logs/` 不创建）；S7 扫描通过 | `diagnostics` A4、`settings-export-api` E1/E2、`logs-service` S7/S11、独立 I3（五只读请求前后目录/mtime/内容不变） | 通过 |

## 5. 门禁（2026-12-09 本机）

```powershell
npm run build                              # exit 0
npm test                                   # 1445 tests / 211 suites / 1444 pass / 1 skip / 0 fail（95 个测试文件）
node ./node_modules/typescript/bin/tsc --noEmit   # exit 0
node scripts/cli-probe.mjs --self-test     # SELFTEST OK
node scripts/release.mjs --check --skip-build      # PASS（提交前 9 PASS / 2 WARN / 1 SKIP；WARN=CHANGELOG Unreleased + git dirty）
npm pack --dry-run --json                  # 162 项 / ≈346173 B（tray-host 0、dist/tests 0、无 .bin）
git diff --check                           # exit 0
```

用例演进：P2 收口 1150（83 文件）→ P3 独立测试 1251（88 文件）→ P4 开发 1434（95 文件）→ P4 独立测试 **1445（95 文件，+11）**，零删除。P4 六文件 183 + 独立 11 = 194（`log-buffer` 33 / `diagnostics` 51 / `logs-api` 24 / `settings-export-api` 43 / `logs-service` 12 / `web-console-logs-page` 20 / `p4-independent` 11）；唯一 skip 仍是既有 POSIX `0o600` 用例。

## 6. 已知限制与残余风险

1. **视图是文件层解析值**：`plugin.dsh` > `plugin` > 插件默认；DSH 进程环境变量优先级最高，工作区 `.openviking/config.json` 可覆盖 `autoRecall`——页面已注明，运行期真值可能不同。
2. **`off` 的副作用**：移除 MCP 查询工具与随包 skills，并停止自动召回/注入；**采集与写入不受影响**（本页永不写 `enabled`/`autoCapture`）。
3. **restore 采集守卫**：备份若会改变 `enabled`/`autoCapture`（有效值比较）→ `ERESTORE` 拒绝、不写盘；坏 JSON/形状非法时跳过比较（唯一补救路径，恢复前先备份坏字节）。
4. **跨进程写窗口**：无文件锁；与其它进程同时写 `ovcli.conf` 可能互相覆盖（登记）。
5. **插件安装探测**只覆盖默认 `~/.dsh`（可用 `dshHome` 注入）；自定义安装位置可能显示“未检测到”。
6. **浏览器交互无自动化**：页面为静态锁 + 真实服务端到端；`关闭查询 → 重启 DSH → 观察工具消失/采集仍写入` 需手工验收（见 §7）。
7. **POSIX 权限**：写入后文件 mode 0o600（安全方向）。
8. **P3 进程重启后 running 不保留**：状态机是纯内存，重启后 `status` 回到 `idle`；历史跨进程保留（不伪造上次运行）。
9. **P3 历史写失败 best-effort**：只记 `lastHistoryError` + 一行日志，`POST` 仍成功；该次运行可能缺一条历史。
10. **P3 错误摘要上限**：状态视图 ≤3 条、历史 ≤5 条、单条 ≤300 字符；完整文档级失败仍在重建响应的 `sources[].failed` 里，历史/状态都不存原始 stack。
11. **P3 无取消/暂停/异步队列**：重建仍是同步 HTTP 调用（页面等待上限 180s），监控只观测不能中断；重复点击得到 `EBUSY`。
12. **P3 单实例内存口径**：同一 `dataDir` 多进程各持一份状态机（互斥只在进程内），历史文件按最后写入者胜出。
13. **P3 页面 4 项只有静态锁**（F2 自恢复 / F3 EBUSY 文案 / F4 warning 渲染 / F5 列表渲染），180s `AbortError` 分支无用例——已登记 backlog（`p3-test.md` §4.2）。
14. **既有 95 例的 3 处测试卫生小瑕疵**（死语句 `tests/rebuild-monitor.test.ts:606`、G6 只断言两项、G1 只比键集）均非永真断言，不影响结论；已登记 backlog。
15. **P4 旁路日志不进缓冲**：HTTP 访问日志、请求级 500、快照降级、MCP 内部错误、DSH boot 诊断直接写 stderr；页面已注明（P4-R7）。
16. **P4 `level` 是写入通道不是严重度**：`[answer] …` 走 `error` 通道，页面显示 error 徽标但语义是通道（P4-R8）。
17. **P4 托盘日志每次启动截断**：`service.{out,err}.log` 只保留本次进程输出；尾部读取如实返回 `sizeBytes`/`truncated`（P4-R12）。
18. **P4 备份下载原样字节**：可能含 `memoryTools[].headers/env` 凭据；仅本机回环、无 CORS、名单守卫，页面提示勿外发；不含 `secrets/llm.bin`（O3）。
19. **P4 无浏览器自动化**：页面静态锁 + 真实 HTTP；刷新/查看尾部/导出/备份下载/错误态交互需人工点验（M10–M15）。
20. **P4 竞态残余**：日志侧已根锚定 + `O_NOFOLLOW` 收窄；备份下载 `lstat→statFile→readFile` 仍有极小窗口（P4-C F5），本机单用户信任边界。
21. **P4 不做**：配置导入、`<dataDir>` 整包备份/回滚（design `:202` 标「（后续）」）、日志轮转/级别配置/远程上报；记 backlog。
22. **P4 POSIX 权限/宿主注入形态**：备份/导出未在 Windows 之外实测 `0o600`；`deepRedact` 对 `Date/Buffer/undefined` 宿主注入形态不特殊处理（生产 raw 来自 JSON）。

## 7. 手工验收（待人工，未执行）

| # | 步骤 | 期望 | 结论 |
| :-- | :--- | :--- | :--- |
| M1 | 打开 `/settings`，记录当前四键/路径/备份 | 与 `~/.openviking/ovcli.conf` 的 `plugin.dsh` 一致；页面无凭据 | 未执行·待人工（需桌面） |
| M2 | 选择 `query off` → 应用 → 重启 DSH → 打开 DSH 会话 | OpenViking MCP 查询工具与 skills 消失；自动召回/注入停止；采集仍写入（可在 OpenViking 侧看到新记忆） | 未执行·待人工 |
| M3 | 点“恢复”回备份 → 重启 DSH | 四键恢复；采集开关不变；工具/召回恢复 | 未执行·待人工 |
| M4 | 制造坏 JSON 后打开页面 | 页面只允许“恢复”，应用/开关禁用；恢复后可再回退 | 未执行·待人工（服务端行为已由 R8 覆盖） |
| M5 | 连续两次点击「重建索引」 | 第二次也能看到进行中进度（不因上一次终态停止轮询）；完成后历史有两条且新在前 | 未执行·待人工 |
| M6 | 重建过程中刷新页面（或另开 tab） | 自动接上 1s 轮询并禁用「重建索引」，终态后按钮恢复 | 未执行·待人工 |
| M7 | 重建进行中再点一次（或第二客户端触发） | 提示「已有重建在运行」且继续轮询，不显示“重建失败” | 未执行·待人工 |
| M8 | 写坏 `index-history.json` 后打开页面 | 历史区显示 warning（不是只有“暂无重建记录”），重建仍可用 | 未执行·待人工 |
| M9 | 制造 >180s 的重建（或临时改小超时） | 提示超时后仍继续轮询到终态，按钮保持禁用 | 未执行·待人工 |
| M10 | 打开 `/settings` → `#logs` → 点「刷新日志」 | 显示本次进程启动后的日志行（含「Synaptex 已启动」）；`dropped`/来源口径可见；无凭据原文 | 未执行·待人工 |
| M11 | 托盘模式下对 3 个文件点「查看尾部」 | 显示有界尾部；不存在的文件提示「文件不存在」且不创建目录 | 未执行·待人工 |
| M12 | 点「下载配置（已脱敏）」 | 浏览器下载 `config.json`；不含 `apiKey`/URL userinfo/`headers/env` 值 | 未执行·待人工 |
| M13 | 有 `config.json.bak-*` 时查看备份列表并下载 | 倒序、时间/大小正确；下载与原文件字节一致；页面提示「原样，勿外发」 | 未执行·待人工 |
| M14 | DevTools 让 `/api/logs` 500、`/api/settings/backups` 200（及反向） | 失败区块显示错误且不被另一路成功清掉；备份失败不显示「暂无备份」；日志失败清旧尾部 | 未执行·待人工 |
| M15 | 写坏 `config.json` 后打开页面并点导出 | 导出返回 503（页面可见错误）；修好后恢复可导出；`index-history.json` 等其它文件不受影响 | 未执行·待人工 |

## 8. 提交与证据

```text
P1: b188092 chore(P1): remove zero-consumer settings exports and correct R-30
P2: 1532fd8 feat(P2): OpenViking memory query switch with guarded ovcli.conf writes
P2 docs: 1b4886b docs(P2): add Phase 2 acceptance record and sync memory switch documentation
P3: ed82c76 feat(P3): index rebuild progress and history with read-only endpoints
P3 docs: 957fdf3 docs(P3): document rebuild monitor and sync Phase 2 acceptance
P4: 6f2e585 feat(P4): read-only log tail, redacted config export and backup download
P4 docs: 本次文档提交（README/CHANGELOG/web-console-design/architecture/本记录/m2-progress）
```

* 报告：`.tmp/m2/reports/p2-{dev,review,test}.md`；P3 见 `p3-{plan,dev,review,test}.md`；P4 见 `p4-{plan,dev,review,test}.md`（方案 D1–D6/O1–O6、实现 + 多轮返修、审查 F1–F14 与复核、独立测试 + 11 例）。
* 未 push、未改版本号（`0.1.0`）、未 `npm install`、未 publish。
