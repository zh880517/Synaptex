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
  // 默认启发式：纯词面校验，不产生 LLM 延迟；strict 才调 verifier。
  citationCheck: 'heuristic',
  // 启发式覆盖率下限：0.45 在 product-answer/auto2 抽检上约 80% precision（见 M1.1 Task A 报告）。
  citationMinSupport: 0.45,
  // strict 三档分流：覆盖率 ≥0.8 直接保留，不再调 verifier。
  citationKeepSupport: 0.8,
  // 默认开启通用 answerability：top1 lexical/score 双阈值，低于阈值直接弃权。
  answerability: 'heuristic',
  // 阈值由 20 条负样本 / 74 条旧正样本 / 10 条新多跳正样本的 top15 检索结果校准
  // （负样本弃权 18/20，旧正样本 0 误杀，新多跳 0 误杀；见 M1.1 Task D 报告）。
  answerabilityMinLexical: 0.045,
  answerabilityMinScore: 0.355,
  // M1.1b E2 实验后默认：单 section 2400（多跳 judge 覆盖 0.490→0.570，旧 80 0.610→0.582）。
  sectionTextLimit: 2_400,
  // 单次 prompt（不含 system 段）输入总字符硬护栏：15×(2400+headers) 约 36k，取 40000 留余量。
  promptCharLimit: 40_000,
  // 答案总字符预算；E2 定为 900；超预算时 parse 会把最后一条点按剩余预算截断。
  maxAnswerChars: 900,
  // 自条件化多跳指令由模型自行判断是否适用，不写代码分类器。
  multiHopPrompt: true,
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
  const baseAnswer = base.answer ?? DEFAULT_ANSWER;
  const mergedAnswer: AnswerConfig = {
    ...baseAnswer,
    ...(input.answer ?? {}),
    budget: { ...baseAnswer.budget, ...(input.answer?.budget ?? {}) },
  };
  // 兼容映射：显式 citationCheck 优先；否则 verifyCitations=true → strict，其余 → heuristic。
  mergedAnswer.citationCheck = input.answer?.citationCheck
    ?? (mergedAnswer.verifyCitations === true ? 'strict' : 'heuristic');
  return {
    openviking: { ...base.openviking, ...(input.openviking ?? {}) },
    server: { ...base.server, ...(input.server ?? {}) },
    gateway: { ...base.gateway, ...(input.gateway ?? {}) },
    llm: { ...(base.llm ?? DEFAULT_LLM), ...(input.llm ?? {}) },
    answer: mergedAnswer,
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

/**
 * init 落盘的默认配置：省略 citationCheck，让 mergeConfig 按 verifyCitations 推导。
 * 否则新配置会显式写死 'heuristic'，用户之后只改 verifyCitations=true 不会映射为 strict。
 */
function initConfigPayload(): AppConfig {
  const config = defaultConfig();
  if (config.answer) delete (config.answer as Partial<AnswerConfig>).citationCheck;
  return config;
}

/** 首次运行创建默认配置；已存在则不动。 */
export function initConfig(file = configPath()): { created: boolean; path: string } {
  if (existsSync(file)) return { created: false, path: file };
  saveConfig(initConfigPayload(), file);
  return { created: true, path: file };
}
