import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AnswerConfig, AppConfig, GatewayConfig, LlmConfig } from './types.js';

const DEFAULT_GATEWAY: GatewayConfig = {
  topK: 5,
  candidateLimit: 20,
  maxPerDoc: 2,
  docWeight: 0.45,
  lexWeight: 0.55,
  headingBonus: 0.15,
  bodyBonus: 0.03,
  existenceCoverage: 0.8,
  minLexical: 0,
  // 实测 unit rerank 未显示稳定增益（见 eval 报告），默认关闭；需要时显式调大。
  unitWeight: 0,
  // 实测图扩散在 80 条上拖低 sectionRecall/MRR，默认关闭；graph build 后可显式开启实验。
  graphWeight: 0,
};

const DEFAULT_LLM: LlmConfig = {
  baseUrl: 'https://llm.moontontech.net/v1',
  model: 'deepseek-flash',
  apiKeyEnv: 'LITLLM_API_KEY',
  api: 'chat-completions',
};

const DEFAULT_ANSWER: AnswerConfig = {
  mode: 'auto',
  candidateTopK: 15,
  timeoutMs: 30_000,
  // 默认不额外调 LLM 校验 citation（+2~4s）；strict 模式可开。
  verifyCitations: false,
  budget: {
    maxToolCalls: 6,
    maxSearchCalls: 4,
    maxExpandCalls: 2,
  },
};

export function defaultConfig(): AppConfig {
  return {
    openviking: {
      baseUrl: 'http://127.0.0.1:1933',
      kbUri: 'viking://resources/mlbb/battle',
      project: 'mltrunk',
    },
    server: {
      host: '127.0.0.1',
      port: 4318,
    },
    gateway: { ...DEFAULT_GATEWAY },
    llm: { ...DEFAULT_LLM },
    answer: { ...DEFAULT_ANSWER, budget: { ...DEFAULT_ANSWER.budget } },
  };
}

/** 数据目录：$SYNAPTEX_HOME > %APPDATA%/Synaptex > ~/.synaptex */
export function dataDir(): string {
  const envHome = process.env.SYNAPTEX_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'Synaptex');
  }
  return path.join(homedir(), '.synaptex');
}

export function configPath(): string {
  return path.join(dataDir(), 'config.json');
}

export function ensureDataDir(): string {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true });
  return dir;
}

function mergeConfig(input: Partial<AppConfig>): AppConfig {
  const base = defaultConfig();
  return {
    openviking: { ...base.openviking, ...(input.openviking ?? {}) },
    server: { ...base.server, ...(input.server ?? {}) },
    gateway: { ...base.gateway, ...(input.gateway ?? {}) },
    llm: { ...(base.llm ?? DEFAULT_LLM), ...(input.llm ?? {}) },
    answer: {
      ...(base.answer ?? DEFAULT_ANSWER),
      ...(input.answer ?? {}),
      budget: { ...(base.answer ?? DEFAULT_ANSWER).budget, ...(input.answer?.budget ?? {}) },
    },
  };
}

export function loadConfig(file = configPath()): AppConfig {
  if (!existsSync(file)) return defaultConfig();
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<AppConfig>;
  return mergeConfig(raw);
}

export function saveConfig(config: AppConfig, file = configPath()): void {
  ensureDataDir();
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/** 首次运行创建默认配置；已存在则不动。 */
export function initConfig(file = configPath()): { created: boolean; path: string } {
  if (existsSync(file)) return { created: false, path: file };
  saveConfig(defaultConfig(), file);
  return { created: true, path: file };
}
