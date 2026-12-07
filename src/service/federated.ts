/**
 * 记忆工具联邦装配的唯一实现（M1.3）：
 * - `buildFederatedSearchGateway`：只有 tools 非空才包 `FederatedGateway`（关闭态引用不变）；
 * - `logFederationBanner`：配置了记忆工具才输出一行诊断（关闭态零新日志）。
 *
 * 历史上 CLI 与 HTTP 各有一份派生逻辑（`src/cli.ts` + `src/http.ts`），T1 收敛到这里，
 * 避免「service 与 http 各包一层」导致 toolRefs/federation 翻倍。
 */
import { resolveMemoryTools } from '../config.js';
import type { FederationTool } from '../federation.js';
import { buildFederatedGateway } from '../sources/index.js';
import type { AppConfig, GatewayRunner, MemoryToolSource } from '../types.js';

/**
 * 构造检索用网关：只有配置了记忆工具（tools 非空）才包 FederatedGateway。
 * `enabled` 取 config.federation.enabled；请求级 federation 开关通过 `context.federation` 覆盖
 * （请求显式值优先，见 plan §2.3）。
 */
export function buildFederatedSearchGateway(
  config: AppConfig,
  gateway: GatewayRunner,
  tools: readonly FederationTool[],
  defaultProject?: string,
  warn?: (message: string) => void,
): GatewayRunner {
  if (tools.length === 0) return gateway;
  const resolved = resolveMemoryTools(config);
  const emitWarn = warn ?? ((message: string) => console.error(message));
  return buildFederatedGateway(gateway, tools, {
    enabled: resolved.enabled,
    maxRefs: resolved.maxRefs,
    perToolLimit: resolved.perToolLimit,
    timeoutMs: resolved.timeoutMs,
    ...(defaultProject === undefined ? {} : { defaultProject }),
    warn: emitWarn,
  });
}

/** 配置了记忆工具才多打一行诊断（关闭态无新日志；JSON 命令不打印到 stdout）。 */
export function logFederationBanner(
  config: AppConfig,
  tools: readonly MemoryToolSource[],
  log: (message: string) => void,
): void {
  if (tools.length === 0) return;
  const resolved = resolveMemoryTools(config);
  const transportById = new Map(resolved.tools.map((tool) => [tool.id, tool.transport ?? 'http']));
  const list = tools.map((tool) => `${tool.id}:${transportById.get(tool.id) ?? 'http'}`).join(',');
  log(`[federation] tools=${list} enabled=${resolved.enabled}`);
}
