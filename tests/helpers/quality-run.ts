import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseCitation } from '../../src/answer/citation-check.js';
import { DEFAULT_TOOL_TIMEOUT_MS, WORKSPACE_BUDGET, WORKSPACE_BUDGET_EXTRAS, WORKSPACE_TOOL_TIMEOUT_MS } from '../../src/answer/defaults.js';
import { distillAnswer, type AnswerSection } from '../../src/answer/distill.js';
import { registerDshTools, type WorkspaceRegistration } from '../../src/answer/dsh-tools.js';
import { parseAnswerContent } from '../../src/answer/parse.js';
import { AnswerService } from '../../src/answer/service.js';
import { ToolState } from '../../src/answer/tool-state.js';
import { WorkspaceAnswerService } from '../../src/answer/workspace.js';
import { defaultConfig } from '../../src/config.js';
import { Gateway, type GatewayOptions } from '../../src/gateway.js';
import { IndexStore } from '../../src/index/store.js';
import { lookup, pointer } from '../../src/kb/pointer.js';
import type { AnswerMode, GatewayRunner, SearchContext, SearchHit, SearchResponse } from '../../src/types.js';
import { createCodeGraphDetector } from '../../src/workspace/detect.js';
import { createGrepBackend, type GrepMatch } from '../../src/workspace/grep.js';
import { WorkspacesStore } from '../../src/workspace/store.js';
import { cleanupTempDir, makeTempDir } from './tmp.js';
import { qualityCases, qualityCode, qualitySources, seedQuality, type QualityCase } from './quality-corpus.js';
import { literalVerifier, missingQuestions, organizeContext } from './quality-experiments.js';

export type QualityMode = AnswerMode | 'workspace';
export type Fault = 'offline' | 'timeout' | 'empty-json' | 'invalid-citation' | 'grep-error';
export type QualityRow = ReturnType<typeof initialRow>;
export interface QualityOptions {
  gateway?: (options: GatewayOptions, store: IndexStore) => Gateway;
  store?: (file: string) => IndexStore;
  modes?: QualityMode[];
  citationCheck?: 'heuristic' | 'strict';
  strategy?: 'supplement' | 'organize';
  minScore?: number;
  fault?: Fault;
  cases?: QualityCase[];
}

function initialRow(item: QualityCase, mode: QualityMode) {
  return {
    id: item.id, mode, scene: item.scene, project: item.project, holdout: item.holdout,
    shouldAbstain: item.shouldAbstain, answered: false, abstained: false, degraded: false, fallback: false,
    failed: false, timeout: false, forbidden: 0, missingCitations: 0, invalidCitations: 0, invalidGenerated: 0,
    points: 0, supported: 0, searchMs: 0, elapsedMs: 0, modelCalls: 0, toolCalls: 0, extraSearches: 0,
    inputEstimate: 0, outputEstimate: 0, recall5: item.expected.length ? 0 : null,
    coverage: item.shouldAbstain ? null : 0, errors: [] as string[], misses: [] as string[],
    reads: [] as GrepMatch[], codeAnswer: '',
  };
}

const defaults = defaultConfig();
const answer = defaults.answer!;

/** 只模拟 agent 发出指令，参数、缓存、超时、来源和工具计数走实际工具绑定。 */
async function bindTools(gateway: GatewayRunner, state: ToolState, context?: SearchContext, workspace?: WorkspaceRegistration) {
  type Tool = { name: string; execute(args: object): Promise<string> };
  const registered = new Map<string, Tool>();
  const tools = {
    register(definition: Tool) { registered.set(definition.name, definition); },
    schemas() { return [...registered.values()]; },
  };
  await registerDshTools({ tools }, {
    gateway, state, context, workspace, log: () => {},
    toolTimeoutMs: workspace ? WORKSPACE_TOOL_TIMEOUT_MS : DEFAULT_TOOL_TIMEOUT_MS,
  });
  async function runTool(name: string, args: object) {
    const tool = registered.get(name);
    if (!tool) throw new Error('unregistered ' + name);
    const output = await tool.execute(args);
    if (output.startsWith('{')) {
      const result = JSON.parse(output);
      if (result.error) throw new Error(name + ' ' + result.error);
    }
    return output;
  }
  return {
    async search(query: string, topK = 8) {
      const payload = JSON.parse(await runTool('knowledge_search', { query, topK }));
      return (payload.results as Array<{ uri: string; heading: string; snippet: string }>)
        .map(hit => ({ uri: hit.uri, heading: hit.heading, text: hit.snippet }));
    },
    expand: (section: AnswerSection) => runTool('knowledge_expand', { uri: section.uri, heading: section.heading }),
    async grep(pattern: string) {
      return JSON.parse(await runTool('code_grep', { pattern, contextLines: 0 })).matches as GrepMatch[];
    },
  };
}

/** 顺序运行。每次独立建库，不读取应用数据、网络、真实模型或密钥。 */
export async function runQuality(options: QualityOptions = {}): Promise<QualityRow[]> {
  const dir = makeTempDir('quality-');
  const file = path.join(dir, 'quality.db');
  let index: IndexStore | undefined;
  try {
    index = options.store?.(file) ?? new IndexStore(file);
    const store = index;
    const workspaces = new WorkspacesStore({ file: path.join(dir, 'workspaces.json') });
    const roots = new Map<string, string>();
    for (const id of ['north', 'south', 'unmapped']) {
      const root = makeTempDir(id, dir);
      roots.set(id, root);
      writeFileSync(path.join(root, 'rules.ts'), qualityCode.join('\n'));
    }
    workspaces.save({
      workspaces: ['north', 'south'].map(group => ({ group, path: roots.get(group) })),
      expectedDigest: workspaces.view().digest,
    }, qualitySources.map(s => s.id));
    const sources = seedQuality(store);
    const seen = new Set<string>();
    const contacted = new Set<string>();
    for (const source of sources) {
      const find = source.client.find.bind(source.client);
      source.client.find = async (query, request) => {
        contacted.add(source.id);
        if (options.fault === 'offline') throw new Error('simulated offline');
        const docs = await find(query, request);
        for (const doc of docs) seen.add(source.id + ':' + doc.uri);
        return docs;
      };
    }
    const config = { config: defaults.gateway, sources, sections: store };
    const gateway = options.gateway?.(config, store) ?? new Gateway(config);
    const rows: QualityRow[] = [];
    for (const mode of options.modes ?? ['auto', 'fast', 'deep', 'workspace']) {
      for (const item of options.cases ?? qualityCases) {
        if ((mode === 'workspace') !== (item.scene === 'workspace')) continue;
        contacted.clear();
        seen.clear();
        const root = roots.get(item.allowed.length ? item.project : 'unmapped')!;
        const row = await measure(item, mode, gateway, store, workspaces, root, seen, options);
        for (const source of contacted) if (!item.allowed.includes(source)) row.forbidden++;
        rows.push(row);
      }
    }
    return rows;
  } finally {
    index?.close();
    cleanupTempDir(dir);
  }
}

async function measure(
  item: QualityCase, mode: QualityMode, base: Gateway, store: IndexStore, workspaces: WorkspacesStore,
  workspace: string, seen: Set<string>, options: QualityOptions,
): Promise<QualityRow> {
  const row = initialRow(item, mode);
  const state = mode === 'workspace'
    ? new ToolState(WORKSPACE_BUDGET, WORKSPACE_BUDGET_EXTRAS) : new ToolState(answer.budget);
  const generated: string[] = [];
  const retrieved: SearchHit[] = [];
  let initial: SearchResponse | undefined;
  const checkSource = (id?: string) => {
    if (!id || !item.allowed.includes(id)) row.forbidden++;
  };
  const gateway: GatewayRunner = {
    sectionsFor: context => base.sectionsFor(context),
    async search(...args) {
      const started = performance.now();
      const result = await base.search(...args);
      if (!initial) {
        row.searchMs = performance.now() - started;
        initial = result;
      }
      for (const hit of result.results) checkSource(hit.source);
      retrieved.push(...result.results);
      if (result.error) row.errors.push(result.error);
      return result;
    },
  };
  // 模拟模型仅接收查询和本次返回的证据，不读取标注。用抽取器代替生成，保留 JSON 解析和服务校验。
  function recordModel(input: unknown, output: string) {
    row.modelCalls++;
    row.inputEstimate += Math.ceil(JSON.stringify(input).length / 2);
    row.outputEstimate += Math.ceil(output.length / 2);
  }
  function generate(query: string, sections: readonly AnswerSection[], extra: AnswerSection[] = []) {
    const context = options.strategy === 'organize' ? organizeContext(query, sections) : sections;
    const points = distillAnswer(query, [...context.slice(0, 2), ...extra], { maxPoints: 2 }).points;
    if (options.fault === 'invalid-citation') for (const point of points) point.citations = ['unknown#invalid'];
    const output = options.fault === 'empty-json' ? '{}' : JSON.stringify({ points });
    recordModel([query, context, extra], output);
    if (options.fault === 'timeout') throw new Error('simulated model timeout');
    const parsed = parseAnswerContent(output, [...context, ...extra], { maxTotalChars: answer.maxAnswerChars });
    generated.push(...parsed.citations);
    return parsed;
  }
  const service = new AnswerService({
    ...answer, gateway, sections: store, verifier: literalVerifier(recordModel), log: () => {},
    citationCheck: options.citationCheck ?? answer.citationCheck,
    answerabilityMinScore: options.minScore ?? answer.answerabilityMinScore,
    fastAnswerer: { async answer(query, sections) { return generate(query, sections); } },
    deepAnswerer: {
      async answer(query, _, context) {
        const tools = await bindTools(gateway, state, context);
        const sections = await tools.search(query);
        for (const section of sections.slice(0, answer.budget.maxExpandCalls)) {
          section.text = await tools.expand(section);
          checkSource(lookup(store, section.uri, section.heading)?.sourceId);
        }
        const extra: AnswerSection[] = [];
        if (options.strategy === 'supplement') {
          for (const part of missingQuestions(query, sections)) {
            const used = state.snapshot();
            if (used.searchCalls >= answer.budget.maxSearchCalls || used.toolCalls >= answer.budget.maxToolCalls) break;
            row.extraSearches++;
            const [hit] = await tools.search(part, 1);
            if (hit && !sections.some(s => s.uri === hit.uri && s.heading === hit.heading)) extra.push(hit);
          }
        }
        return generate(query, sections, extra);
      },
    },
    workspaceAnswer: new WorkspaceAnswerService({
      gateway, sections: store, workspaces, sources: () => qualitySources,
      codeGraph: createCodeGraphDetector({ locate: () => undefined }),
      grepBackend: options.fault === 'grep-error'
        ? { async grep() { return { ok: false, message: 'synthetic grep failure' }; } }
        : createGrepBackend({ env: {}, exists: () => false }),
      log: message => row.errors.push(message.replaceAll(workspace, '<workspace>')),
      dsh: {
        async answerWorkspace(input) {
          const { query, seeds, kbContext } = input;
          const tools = await bindTools(gateway, state, kbContext, input);
          if (kbContext) await tools.search(query);
          // 由替身模型从问题生成工具参数，内置扫描器实际读测试文件。
          const pattern = /[a-zA-Z_]+/.exec(query)?.[0];
          if (!pattern) return '';
          row.reads = await tools.grep(pattern);
          const hit = row.reads[0];
          const text = hit ? hit.text + ' (' + hit.file + ':' + hit.line + ')' : '';
          recordModel([query, seeds, row.reads], text);
          return text;
        },
      },
    }),
  });
  const start = performance.now();
  try {
    if (mode === 'workspace') {
      const result = await service.answerWorkspace({ query: item.query, workspace });
      row.elapsedMs = performance.now() - start;
      row.answered = result.answered && Boolean(result.text.trim());
      row.fallback = !result.answered;
      row.degraded = result.degraded;
      row.codeAnswer = result.text;
      const code = item.code!;
      row.coverage = Number(result.text.includes(code.symbol + ' = ' + code.value + ';')
        && result.text.includes(code.file + ':' + code.line + ')'));
    } else {
      const result = await service.answer(item.query, undefined, mode, { project: item.project });
      row.elapsedMs = performance.now() - start;
      row.degraded = result.degraded;
      row.abstained = Boolean(result.abstain);
      if (result.error && !row.errors.includes(result.error)) row.errors.push(result.error);
      row.fallback = result.degraded && result.results.length > 0;
      const points = result.answer.points;
      row.points = points.length;
      row.answered = !row.degraded && points.length > 0;
      for (const citation of generated) {
        const ref = parseCitation(citation);
        const section = ref && lookup(store, ref.uri, ref.heading);
        if (!section) row.invalidGenerated++;
        else checkSource(section.sourceId);
      }
      const correct = new Set<string>();
      for (const point of points) {
        if (!point.citations.length) row.missingCitations++;
        let supported = false;
        for (const citation of point.citations) {
          const ref = parseCitation(citation);
          const section = ref && lookup(store, ref.uri, ref.heading);
          if (!section) { row.invalidCitations++; continue; }
          checkSource(section.sourceId);
          if (section.text.includes(point.text)) {
            supported = true;
            correct.add(citation + '\n' + point.text);
          }
        }
        if (supported) row.supported++;
      }
      for (const evidence of item.expected) {
        const { sourceId, uri, ordinal, text } = evidence;
        const section = store.getSections(uri, sourceId)![ordinal]!;
        const matches = (hit: SearchHit) => hit.source === sourceId && hit.uri === uri && hit.sectionId === section.sectionId;
        if (result.results.slice(0, 5).some(matches)) row.recall5! += 1 / item.expected.length;
        if (row.answered && correct.has(uri + '#' + pointer(section) + '\n' + text)) {
          row.coverage! += 1 / item.expected.length;
        } else {
          const fetched = retrieved.some(h => h.source === sourceId && h.uri === uri) || seen.has(sourceId + ':' + uri);
          const reason = !fetched ? 'document' : !retrieved.some(matches) ? 'rank'
            : row.abstained ? 'gate' : row.invalidCitations || row.invalidGenerated ? 'citation'
            : row.degraded ? 'fallback' : 'generation';
          row.misses.push(uri + ':' + ordinal + ' ' + reason);
        }
      }
    }
  } catch (error) {
    row.elapsedMs = performance.now() - start;
    row.errors.push(String(error).replaceAll(workspace, '<workspace>'));
  }
  row.toolCalls = state.snapshot().toolCalls;
  row.timeout = row.errors.some(error => /timeout|deadline|超时/i.test(error));
  row.failed = row.errors.length > 0;
  return row;
}
