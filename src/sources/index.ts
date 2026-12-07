/**
 * 记忆工具工厂 + 联邦接线薄层（M1.3 T5）。
 *
 * 职责边界：
 * - `createMemoryTools(config)`：按 `resolveMemoryTools(config)` 派生已校验的工具配置，构造
 *   真实适配器（http → `HttpMemorySource`，mcp → `McpMemorySource`），并给每个适配器挂上
 *   Federation（T4）需要的配置元数据（enabled/targetUri/scopeMap/quota/timeoutMs）。
 * - `closeMemoryTools(tools)`：逐个 `close?.()`（`Promise.allSettled`，单源失败不抛），可重复调用。
 * - `buildFederatedGateway(gateway, tools, options)`：**只有 tools 非空**才包 `FederatedGateway`
 *   （关闭态/无工具时返回裸 gateway，响应逐字不变）；enabled 传 `config.federation.enabled`，
 *   请求级 `context.federation` 由 wrapper 内覆盖。
 *
 * 关键实现约束（T4 交接）：适配器是 class 实例，方法在原型上；包装必须用**薄对象逐方法转发**，
 * 禁止 `{...source}` / `Object.assign({}, source)`（会丢原型方法）。本文件不触网、不落盘。
 */
import { resolveMemoryTools } from '../config.js';
import { FederatedGateway } from '../federation.js';
import type { FederationTool } from '../federation.js';
import type { AppConfig, GatewayRunner, MemoryToolConfig, MemoryToolSource } from '../types.js';
import { HttpMemorySource } from './http-memory.js';
import { McpMemorySource } from './mcp-memory.js';

/** 测试注入点：按单个工具配置构造适配器（缺省按 transport 构造真实适配器）。 */
export interface CreateMemoryToolsOptions {
  createSource?: (config: MemoryToolConfig) => MemoryToolSource;
}

/** 构造联邦 wrapper 的接线参数（= 配置派生值 + 可观测/默认 project）。 */
export interface FederationWiringOptions {
  /** 配置级开关（`config.federation.enabled`）。 */
  enabled: boolean;
  /** toolRefs 总上限。 */
  maxRefs: number;
  /** 每工具候选条数。 */
  perToolLimit: number;
  /** 默认单工具超时（ms）。 */
  timeoutMs: number;
  /** 有效 project 缺省（context.project 缺省时使用）。 */
  defaultProject?: string;
  /** 失败源一行 warning（CLI 接 console.error）；缺省静默。 */
  warn?: (message: string) => void;
}

/**
 * 按配置构造记忆工具（已挂 Federation 元数据的薄包装）。
 * 未配置 `memoryTools` 时返回空数组——调用方据此**不得**安装 wrapper（关闭态零改动）。
 */
export function createMemoryTools(
  config: AppConfig,
  options: CreateMemoryToolsOptions = {},
): FederationTool[] {
  const resolved = resolveMemoryTools(config);
  const createSource = options.createSource ?? createMemoryToolSource;
  return resolved.tools.map((toolConfig) => wrapMemoryTool(createSource(toolConfig), toolConfig));
}

/**
 * 缺省适配器工厂：http → `HttpMemorySource`，mcp → `McpMemorySource`。
 * 配置层（`resolveMemoryTools`/`validateMemoryTools`）已做 fail-fast 校验，这里只做构造期兜底。
 */
export function createMemoryToolSource(config: MemoryToolConfig): MemoryToolSource {
  if ((config.transport ?? 'http') === 'mcp') {
    return new McpMemorySource({
      id: config.id,
      ...(config.url === undefined ? {} : { url: config.url }),
      ...(config.command === undefined ? {} : { command: config.command }),
      ...(config.args === undefined ? {} : { args: config.args }),
      ...(config.env === undefined ? {} : { env: config.env }),
      ...(config.tool === undefined ? {} : { tool: config.tool }),
      ...(config.targetUri === undefined ? {} : { targetUri: config.targetUri }),
      ...(config.scopeMap === undefined ? {} : { scopeMap: config.scopeMap }),
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      ...(config.snippetChars === undefined ? {} : { snippetChars: config.snippetChars }),
    });
  }
  const url = config.url;
  if (url === undefined) throw new Error(`memoryTools(${config.id}) transport=http 缺少 url`);
  return new HttpMemorySource({
    id: config.id,
    url,
    ...(config.searchPath === undefined ? {} : { searchPath: config.searchPath }),
    ...(config.targetUri === undefined ? {} : { targetUri: config.targetUri }),
    ...(config.scopeMap === undefined ? {} : { scopeMap: config.scopeMap }),
    ...(config.apiKeyEnv === undefined ? {} : { apiKeyEnv: config.apiKeyEnv }),
    ...(config.headers === undefined ? {} : { headers: config.headers }),
    ...(config.scoreThreshold === undefined ? {} : { scoreThreshold: config.scoreThreshold }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
    ...(config.quota === undefined ? {} : { quota: config.quota }),
    ...(config.snippetChars === undefined ? {} : { snippetChars: config.snippetChars }),
  });
}

/**
 * 薄包装：只用转发函数保留 `id/search/close`，并挂 T4 需要的配置元数据。
 * `close` 首次调用才转发到底层适配器，之后复用同一 promise → 幂等（重复关闭不会二次执行）。
 */
export function wrapMemoryTool(
  source: MemoryToolSource,
  config: MemoryToolConfig,
): FederationTool {
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    try {
      closing = Promise.resolve(source.close?.());
    } catch (error) {
      closing = Promise.reject(error);
    }
    return closing;
  };
  return {
    id: source.id,
    enabled: config.enabled !== false,
    ...(config.targetUri === undefined ? {} : { targetUri: config.targetUri }),
    ...(config.scopeMap === undefined ? {} : { scopeMap: config.scopeMap }),
    ...(config.quota === undefined ? {} : { quota: config.quota }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
    search: (query, searchOptions) => source.search(query, searchOptions),
    close,
  };
}

/**
 * 关闭全部记忆工具：逐个 `close?.()`，用 `Promise.allSettled` 保证单源失败不影响其它源与进程退出。
 * 可重复调用（薄包装 close 幂等；对无 `close` 的适配器安全 no-op）。
 */
export async function closeMemoryTools(tools: readonly MemoryToolSource[]): Promise<void> {
  await Promise.allSettled(
    tools.map(async (tool) => {
      await tool.close?.();
    }),
  );
}

/** 兼容别名（任务书写 `disposeMemoryTools`；与 `closeMemoryTools` 完全等价）。 */
export const disposeMemoryTools = closeMemoryTools;

/**
 * 只有 tools 非空才构造 `FederatedGateway`；否则返回裸 gateway（引用相等，零额外键）。
 * enabled 传配置值；请求级 `context.federation` 由 wrapper 覆盖（显式值优先）。
 */
export function buildFederatedGateway(
  gateway: GatewayRunner,
  tools: readonly FederationTool[],
  options: FederationWiringOptions,
): GatewayRunner {
  if (tools.length === 0) return gateway;
  return new FederatedGateway({
    gateway,
    tools,
    enabled: options.enabled,
    maxRefs: options.maxRefs,
    perToolLimit: options.perToolLimit,
    timeoutMs: options.timeoutMs,
    ...(options.defaultProject === undefined ? {} : { defaultProject: options.defaultProject }),
    ...(options.warn === undefined ? {} : { warn: options.warn }),
  });
}
