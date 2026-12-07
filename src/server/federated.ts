/**
 * `/api/search` 实际使用的网关（HTTP 侧接线）：
 * - 无 memoryTools（未配置/空数组）→ 裸 gateway，请求级 federation 只进 context 不生效（M0 路径不变）；
 * - 有 memoryTools → 委托 `src/service/federated.ts` 包一层 `FederatedGateway`，
 *   enabled 取 config.federation.enabled，请求体 `federation` 由 wrapper 在 SearchContext 上覆盖。
 *
 * 单层保证：`startService` 只把裸 gateway + memoryTools 交给 `createHttpServer`，
 * wrapper 只在这里安装一次。
 */
import { resolveDefaultProject } from '../config.js';
import { buildFederatedSearchGateway } from '../service/federated.js';
import type { GatewayRunner } from '../types.js';
import type { HttpServerOptions } from './types.js';

export function buildHttpSearchGateway(options: HttpServerOptions): GatewayRunner {
  const tools = options.memoryTools;
  if (tools === undefined || tools.length === 0) return options.gateway;
  const defaultProject = options.defaultProject ?? resolveDefaultProject(options.config).project;
  return buildFederatedSearchGateway(options.config, options.gateway, tools, defaultProject);
}
