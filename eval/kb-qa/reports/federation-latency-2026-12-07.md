# M1.3 记忆工具联邦延迟评测

- 生成时间：2026-12-07T03:13:33.320Z
- 模式：mock（本进程 mock 记忆 HTTP 服务）
- Node：v26.13.1（win32-x64）
- 被测代码：`dist/src/federation.js`（FederatedGateway）+ `dist/src/sources/http-memory.js`（HttpMemorySource）
- 查询数：30；查询集：eval/kb-qa/queries.jsonl 前 N 条

## 运行命令

```powershell
node eval/kb-qa/adapters/federation-latency.mjs --count 30 --mock-delay 200 --fail-every 5
```

## 参数

| 参数 | 值 | 说明 |
| :--- | :--- | :--- |
| `--count` | 30 | 每侧测量轮数 |
| `--kb-delay` | 0ms | fake KB gateway 固定延迟（默认 0） |
| `--mock-delay` | 200ms | mock 记忆服务正常响应固定延迟 |
| `--fail-every` | 5 | 每 N 条注入一次 HTTP 500（0=不注入） |
| `--latency-timeout` | 800ms | 延迟对比用的单源超时 |
| `--timeout-ms` | 50ms | 超时用例的单源超时（配 `--mock-timeout-delay` 1000ms） |

## off / on 延迟（ms）

| 口径 | p50 | p95 | mean | max |
| :--- | ---: | ---: | ---: | ---: |
| off（裸 fake gateway） | 0 | 0.1 | 0 | 0.1 |
| on（FederatedGateway，请求级 federation=true） | 203 | 216.8 | 170.6 | 217 |
| **增量（on - off）** | 203 | **216.7** | 170.6 | — |

> 门禁只判 **p95 增量 ≤300ms**；mock 下的绝对延迟不代表真实环境（真实记忆 find 实测 438~528ms，冷启可 >800ms）。

## 一致性与联邦观测

| 指标 | 值 |
| :--- | :--- |
| `resultsIdentical`（on/off 的 `results` 深度相等） | **true** |
| KB 其它字段不变（去掉 `toolRefs/federation/latencyMs` 后逐字相等） | **true** |
| `toolRefs` 非空次数 | 24 / 30 |
| 联邦 degraded 次数（HTTP 500 注入） | 6 / 30 |
| 主测量中的超时次数 | 0 / 30 |

## 超时用例（独立子轮，50ms 超时 vs 1000ms 延迟）

| 指标 | 值 |
| :--- | :--- |
| 轮数 | 10 |
| `timeoutsRecorded`（errors 含 timeout） | **10** |
| 超时率 | 1 |
| degraded 率 | 1 |
| KB `results` 不变 | **true** |
| KB 其它字段不变 | **true** |
| on 耗时 p50/p95/max | 61.6 / 63 / 63 ms |

> 超时只体现在响应 `federation.degraded/errors`，KB 的 `results/degraded/partial/error` 与 HTTP 状态码不变。

## 门禁判定

| 检查项 | 阈值 | 实测 | 判定 |
| :--- | :--- | :--- | :--- |
| p95DeltaMs | <= 300 | 216.7 | PASS |
| resultsIdentical | true | true | PASS |
| kbFieldsIdentical | true | true | PASS |
| refsNonEmpty | >= 1 | 24 | PASS |
| timeoutsRecorded | >= 1 | 10 | PASS |

**总判定：PASS**（mock 口径：p95 增量 ≤300ms、resultsIdentical=true、timeoutsRecorded≥1）

## 方法与边界

* off = 直接调用 fake KB gateway；on = 真实 `FederatedGateway`（配置级 enabled=true + 请求级 `federation=true`），其记忆源是真实 `HttpMemorySource` 指向本进程 mock `node:http` 服务。
* 计时口径：单查询整段 `await search(...)`；`latencyMs` 由 wrapper 覆盖为总耗时。nearest-rank p95。
* 每 `--fail-every` 条注入一次 HTTP 500（立即返回，不抬高 p95 上界），用于验证「记忆源失败只降级联邦」。
* **不覆盖**：真实 OpenViking embedding 延迟/限流/冷启、MCP transport、跨 peer 串味。真实环境数字用 `--live` 手工补（见 README「M1.3 联邦延迟（mock）门禁」）。
* mock 只验证「联邦自身开销」：串行调用记忆工具，故增量约等于 mock 固定延迟 + 少量调度开销。

## 复跑

```powershell
npm run build
node eval/kb-qa/adapters/federation-latency.mjs --count 30 --mock-delay 200
node eval/kb-qa/adapters/federation-latency.mjs --live --count 20   # 手工，需真实 OpenViking，不设门禁
```

