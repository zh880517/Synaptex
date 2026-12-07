/**
 * Phase 1 内置模型目录 + 思考强度映射（spec §3.2 / §4.1，决策 D5/D6）。
 *
 * 为什么需要本文件：`dsh-llm` 的模型能力（`resolveModelInfo().reasoning.efforts`）需要 DSH 在线，
 * 而设置页必须在 DSH 未启动时也能给出可选档位并校验。Phase 1 用内置目录，
 * **未来接入 DSH 时只替换 `modelCapability()` 的实现**，对外签名不变
 * （`modelCapability` / `availableEfforts` / `resolveEffort`）。
 *
 * 本文件是思考强度的**唯一事实源**（禁止在别处再拼档位表）：
 * 1. 渲染运行时 `cordis.patch.yml` 的 `reasoningEfforts` map（`llm-profile.ts`）；
 * 2. 保存/测试连接的校验（`llm.ts`、`llm-test.ts`）；
 * 3. 视图的 `availableReasoningEfforts`。
 *
 * 映射语义（已核实 `node_modules/@deepseek-ai/dsh-llm-pi-ai/src/catalog.ts:738-772`）：
 * - 档位名（`off`/`low`/`medium`/`high`）= profile 里 `reasoningEfforts` 的**键**；
 * - 线上拼写 = map 的**值**；只有 `off` 允许为 `null`（表示"支持，但不发送 reasoning 参数"）；
 * - 未声明的档位被适配器钉成"不支持"（运行时选到会抛 `UNSUPPORTED_REASONING_EFFORT`）。
 */
import type { ReasoningEffort } from '../types.js';
import { SettingsError } from './errors.js';

/** 显式档位：不含 `'auto'`（`auto` = 省略字段、交给适配器默认，不是一种模型能力）。 */
export type ExplicitEffort = Exclude<ReasoningEffort, 'auto'>;

/**
 * 可选档位来源：`catalog` = 命中内置目录；`fallback` = 未知模型退回固定枚举
 * （页面据此提示"未被模型确认"，见 docs/web-console-design.md §4.2）。
 */
export type EffortSource = 'catalog' | 'fallback';

export interface ModelCapability {
  /** 目录里的模型 id（与 `config.llm.model` 逐字比较，不做大小写/别名归一）。 */
  model: string;
  /** 该模型支持的显式档位；至少 1 项。 */
  efforts: readonly ExplicitEffort[];
  source: EffortSource;
}

/**
 * 未知模型退回的固定枚举（design §4.2「模型不暴露能力时退回固定枚举」）。
 * 与内置目录的 `deepseek-flash` 项一致：Phase 1 的唯一模型即是默认模型。
 */
export const FALLBACK_EFFORTS: readonly ExplicitEffort[] = ['off', 'low', 'medium', 'high'];

/**
 * Phase 1 内置目录（spec §3.2：`deepseek-flash` → off/low/medium/high）。
 *
 * TODO(Phase 2)：改为读 `runtime.ctx.get('llm').resolveModelInfo(route, model).reasoning.efforts`；
 * 该调用需要 DSH 在线，与"设置页在 DSH 未启动时也要可用"冲突，因此本期不做。
 */
export const BUILTIN_MODEL_CATALOG: readonly ModelCapability[] = [
  { model: 'deepseek-flash', efforts: ['off', 'low', 'medium', 'high'], source: 'catalog' },
];

/**
 * 档位 → 线上拼写（写进 `cordis.patch.yml` 的 `reasoningEfforts` map 值）。
 * `off: null` = 声明支持但请求里不发 `reasoning_effort`（适配器把 `off` 转成 undefined）。
 */
export const EFFORT_WIRE_VALUES: Readonly<Record<ExplicitEffort, string | null>> = {
  off: null,
  low: 'low',
  medium: 'medium',
  high: 'high',
};

/** 目录查询：命中返回目录项，未知模型返回固定的 fallback 项（`source='fallback'`）。 */
export function modelCapability(model: string): ModelCapability {
  const hit = BUILTIN_MODEL_CATALOG.find((entry) => entry.model === model);
  if (hit !== undefined) return hit;
  return { model, efforts: FALLBACK_EFFORTS, source: 'fallback' };
}

/** 供视图/错误详情用：该模型可选的显式档位（不含 `'auto'`，页面自行加 `auto` 项）。 */
export function availableEfforts(model: string): readonly ExplicitEffort[] {
  return modelCapability(model).efforts;
}

/** 非法档位错误：字段路径 + 可选档位列表（spec §4.3 要求「400 + 列出可选档位」）。 */
function unsupportedEffort(capability: ModelCapability, effort: string): SettingsError {
  const available = capability.efforts;
  return new SettingsError(
    `llm.reasoningEffort：模型 ${capability.model} 不支持思考强度 "${effort}"。`
      + `可选档位：auto/${available.join('/')}（auto = 交给模型默认，不写入请求）。`,
    {
      code: 'EINVALID',
      fields: [{
        path: 'llm.reasoningEffort',
        message: `llm.reasoningEffort：模型 ${capability.model} 不支持 "${effort}"，`
          + `可选：auto/${available.join('/')}`,
      }],
      details: { availableReasoningEfforts: [...available], model: capability.model },
    },
  );
}

/**
 * 在一个**显式**能力声明内解析档位（纯函数，便于用「只有 off」的目录项做负例测试）：
 * `'auto'` → `undefined`（调用方省略字段）；显式档位必须在 `capability.efforts` 内。
 */
export function resolveEffortWithin(
  capability: ModelCapability,
  effort: ReasoningEffort,
): ExplicitEffort | undefined {
  if (effort === 'auto') return undefined;
  if (!capability.efforts.includes(effort)) throw unsupportedEffort(capability, effort);
  return effort;
}

/** 同上，但按内置目录查模型能力。 */
export function resolveEffort(model: string, effort: ReasoningEffort): ExplicitEffort | undefined {
  return resolveEffortWithin(modelCapability(model), effort);
}

/** 该模型是否支持思考强度（只有 `off` 的目录项 = 非推理模型，渲染 `reasoningEfforts: false`）。 */
export function supportsReasoning(model: string): boolean {
  return modelCapability(model).efforts.some((effort) => effort !== 'off');
}
