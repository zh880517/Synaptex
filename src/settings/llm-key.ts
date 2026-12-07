/**
 * LLM key 的来源判定与进程内注入（spec §4.1-4，决策 D3；I-3 修复：注入改为**租约**语义）。
 *
 * 优先级 **DPAPI > 环境变量**（design §4.2 允许二选一，这里取 DPAPI 优先，视图 `keySource` 如实显示）。
 * 读 key 的**唯一**消费点仍是 `process.env[apiKeyEnv]`（`CitationVerifier` 惰性读取、DSH 适配器按
 * launch-environment 快照读取），因此本模块只负责"把该名字的环境变量摆成正确状态"。
 *
 * env 租约（I-3）：
 * - 每次注入前记录**注入前状态**（不存在 / 旧值；用户自己导出的同名变量）；
 * - 成功 = 保留新值（记录继续持有旧值，供 `clear()`/`close()` 精确恢复，而不是删除用户变量）；
 * - 失败/回滚 = 精确还原（原来没有 → delete；原来有 → 恢复原值），绝不把明文 key 留在 env。
 *
 * 已知风险 R3（spec §4.1 已定、Phase 2 再改）：注入 `process.env` 后，值对
 * ①DSH 的 launch-environment 快照（`src/dsh/boot.ts`，任何 DSH 插件可读）
 * ②每个 MCP 记忆工具 stdio 子进程（继承全量 env）可见。
 * Phase 2 的做法是写 DSH 凭据库（`<dshHome>/credentials.json`），本期不做。
 *
 * 约束：本文件**不打印**变量名与值，只允许打印 `source=dpapi|env|none`。
 */
import type { LlmConfig } from '../types.js';
import type { SecretStore } from './llm-secret-store.js';

export type KeySource = 'dpapi' | 'env' | 'none';

/** env 注入的撤销凭据（I-3：失败时精确还原注入前的状态）。 */
export interface EnvInjectionLease {
  /**
   * 精确撤销本次注入：把目标变量还原为注入前的状态
   * （原来不存在 → delete；原来有值 → 恢复原值）。已被后续 `sync()` 接管时同样还原到最初快照。
   */
  undo(): void;
}

/** 注入前的 env 快照（`present=false` = 变量原来不存在）。 */
interface EnvSnapshot {
  present: boolean;
  value?: string;
}

interface InjectedEnv {
  name: string;
  value: string;
  previous: EnvSnapshot;
}

export interface LlmKeyManager {
  /** 只读判定（不注入、不落盘）：dpapi 有 → 'dpapi'；env 有 → 'env'；否则 'none'。 */
  source(llm: LlmConfig | undefined): KeySource;
  /** 按 `llm.apiKeyEnv` 注入/撤销 `process.env`；返回最终来源。幂等。 */
  sync(llm: LlmConfig | undefined): Promise<KeySource>;
  /**
   * 仅内存租约：把"本次准备保存的 key"临时放进 env（变量名给 `apiKeyEnv`），供同一次事务里的组件构建
   * （`buildAnswerService` 按 env 判定 answer 是否可用）看到它。不落盘。
   * - `key` 有值 → 注入并返回 undo；
   * - `key === undefined`（显式清除意图）→ 撤销当前注入、恢复用户原值，返回 undefined；
   * - `apiKeyEnv === undefined` / key 空白 → 不改 env，返回 undefined。
   */
  preview(apiKeyEnv: string | undefined, key: string | undefined): EnvInjectionLease | undefined;
  /** 撤销当前注入并恢复注入前状态（`close()` / `clearKey` 用）；用户自己导出的值原样恢复。 */
  clear(): void;
  /** 当前有效的 key（DPAPI 优先，回退 env）；返回值**不落日志**。 */
  current(llm: LlmConfig | undefined): Promise<string | undefined>;
}

export interface LlmKeyManagerOptions {
  secret: SecretStore;
  /** 缺省 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 只允许打 source/错误码，不允许打变量名与值。 */
  log?: (line: string) => void;
}

function envValue(env: NodeJS.ProcessEnv, name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const raw = env[name];
  const trimmed = raw?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

export function createLlmKeyManager(options: LlmKeyManagerOptions): LlmKeyManager {
  const env = options.env ?? process.env;
  const secret = options.secret;
  const log = options.log ?? (() => undefined);
  let injected: InjectedEnv | undefined;
  let lastSource: KeySource = 'none';

  const capture = (name: string): EnvSnapshot => {
    const raw = env[name];
    return raw === undefined ? { present: false } : { present: true, value: raw };
  };

  const restore = (name: string, snapshot: EnvSnapshot): void => {
    if (snapshot.present && snapshot.value !== undefined) env[name] = snapshot.value;
    else delete env[name];
  };

  /** 当前 env 里的值是否仍是我们注入的那一份。 */
  const owned = (name: string): boolean =>
    injected !== undefined && injected.name === name && env[name] === injected.value;

  /**
   * 注入一个值并记录注入前快照；若同一个变量已经由我们注入，则**沿用最初的快照**
   * （preview → beforePersist 的 sync 不能把"注入前的用户值"覆盖成"preview 的值"）。
   */
  const setOwned = (name: string, value: string): void => {
    const previous = injected !== undefined && owned(name) ? injected.previous : capture(name);
    env[name] = value;
    injected = { name, value, previous };
  };

  /** 撤销注入：只在值仍是我们注入的时才还原，避免覆盖用户/其它模块的改动。 */
  const revoke = (name?: string): void => {
    if (injected === undefined) return;
    if (name !== undefined && injected.name !== name) return;
    const current = injected;
    injected = undefined;
    if (env[current.name] === current.value) restore(current.name, current.previous);
  };

  const storeHas = (): boolean => {
    try {
      return secret.has();
    } catch {
      // `has()` 的实现约定不抛；真抛了按"未配置"处理，不让设置页 500。
      return false;
    }
  };

  const source = (llm: LlmConfig | undefined): KeySource => {
    if (llm === undefined) return 'none';
    if (storeHas()) return 'dpapi';
    return envValue(env, llm.apiKeyEnv) === undefined ? 'none' : 'env';
  };

  return {
    source,
    async sync(llm: LlmConfig | undefined): Promise<KeySource> {
      if (llm === undefined) {
        revoke();
        lastSource = 'none';
        return 'none';
      }
      // apiKeyEnv 改名：先撤旧名（恢复用户原值），否则旧变量里的 key 会残留、keySource 也会判定错。
      if (injected !== undefined && injected.name !== llm.apiKeyEnv) revoke();
      let stored: string | undefined;
      if (storeHas()) {
        try {
          stored = await secret.get();
        } catch (err) {
          // 解密失败（换用户/换机器）：按"未配置"降级，但仍让 env 里的值可用。
          log(`[settings] 读取 DPAPI 密钥失败，已按未配置处理：${err instanceof Error ? err.name : 'unknown'}`);
          stored = undefined;
        }
      }
      if (stored !== undefined) {
        const name = llm.apiKeyEnv;
        if (injected !== undefined && injected.name === name) {
          // 已由我们注入：值变化才重写，并保留最初的注入前快照（I-3）。
          if (env[name] !== stored || injected.value !== stored) setOwned(name, stored);
        } else if (env[name] !== stored) {
          // env 里已有同值 = 用户自己导出的同名变量：不接管（close() 时不会被删）。
          setOwned(name, stored);
        }
      } else {
        revoke(llm.apiKeyEnv);
      }
      lastSource = source(llm);
      log(`[settings] LLM key source=${lastSource}`);
      return lastSource;
    },
    preview(apiKeyEnv: string | undefined, key: string | undefined): EnvInjectionLease | undefined {
      if (apiKeyEnv === undefined) return undefined;
      // 不同变量：先把旧名的注入还原（同一事务内 preview 只服务一个 apiKeyEnv）。
      if (injected !== undefined && injected.name !== apiKeyEnv) revoke();
      const plain = key?.trim();
      if (plain === undefined || plain === '') {
        // 显式清除意图：让 build 看到"没有我们注入的 key"（用户自己的变量保持原样）。
        revoke(apiKeyEnv);
        return undefined;
      }
      const previous = injected !== undefined && owned(apiKeyEnv)
        ? injected.previous
        : capture(apiKeyEnv);
      setOwned(apiKeyEnv, plain);
      const name = apiKeyEnv;
      return {
        undo: () => {
          // 记录仍指向本次注入（或已被 sync 以同值接管）→ 按注入前快照还原并清记录。
          if (injected !== undefined && injected.name === name && env[name] === plain) {
            const snapshot = injected.previous;
            injected = undefined;
            restore(name, snapshot);
            return;
          }
          // 记录已被别的事务清掉，但值仍是本次注入的明文：至少不能把明文留在 env（I-3）。
          if (env[name] === plain) restore(name, previous);
        },
      };
    },
    clear(): void {
      revoke();
      lastSource = 'none';
    },
    async current(llm: LlmConfig | undefined): Promise<string | undefined> {
      if (llm === undefined) return undefined;
      if (storeHas()) {
        try {
          const stored = await secret.get();
          if (stored !== undefined) return stored;
        } catch {
          // 落到 env 兜底。
        }
      }
      return envValue(env, llm.apiKeyEnv);
    },
  };
}
