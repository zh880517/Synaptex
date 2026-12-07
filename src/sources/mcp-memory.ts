/**
 * MCP 记忆工具适配器（M1.3-T3，只读）。
 *
 * 一个 `MemoryToolSource` 实现，transport 支持两种形态（plan §2.6 / decisions Q4）：
 * - `url`：streamable HTTP MCP（如 `http://127.0.0.1:1933/mcp`），
 * - `command/args/env`：stdio 子进程（DSH stdio 代理）。
 * 两者都用已安装的 `@modelcontextprotocol/sdk` Client，不新增依赖。
 *
 * 生命周期（decisions Q10）：
 * - 懒连接：首次 `search` 才建 Client；单 Client 复用（单飞 `connectPromise`，并发首调只连一次）；
 * - `close()` 幂等：关 Client（stdio 子进程由 SDK transport 杀）；重复调用不抛；关后再次 `search` 会重新懒连接；
 * - 连接/调用失败时丢弃当前 Client，**下一次调用**重新连接（不无限重试，不在同一调用内反复重连）。
 *
 * 解析（plan §2.6）：MCP `find` 返回人读文本（如 `- [memory 76%] <uri>`），解析顺序：
 * 1) `structuredContent`（SDK 结构化工具 / 代理透传）；
 * 2) 文本为 JSON（`{"results":[{uri,score,abstract}]}` 等）；
 * 3) 人读文本正则（`Found N item(s):` + `- [memory NN%] <uri>` + 缩进正文）。
 * 空文本 / `Found 0 item(s):` 视为正常空结果；无法解析抛源级错误（由 Federation 降级，
 * **不抛穿**到接口层）。本适配器不打印 env/headers/URL，只读、不写盘。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { MemorySearchOptions, MemoryToolSource, ToolHit } from '../types.js';
import { TimeoutError, isTimeoutError, withAbortTimeout } from './timeout.js';

const DEFAULT_MCP_TIMEOUT_MS = 800;
const DEFAULT_SNIPPET_CHARS = 240;
const DEFAULT_MCP_TOOL = 'find';
const MAX_TITLE_CHARS = 80;
const MAX_ERROR_CHARS = 200;
/** MCP 协议错误码 RequestTimeout（SDK 内部请求超时）与 plan 的 timeout 错误统一映射。 */
const MCP_REQUEST_TIMEOUT_CODE = -32001;

/** McpMemorySource 构造参数（plan §2.6；T5 由规范化后的 MemoryToolConfig 构造）。 */
export interface McpMemorySourceOptions {
  id: string;
  /** streamable HTTP MCP endpoint；与 command 二选一。 */
  url?: string;
  /** stdio 可执行文件；与 url 二选一。 */
  command?: string;
  /** stdio 参数数组（仅 command 时有效）。 */
  args?: readonly string[];
  /** stdio 附加环境变量（仅 command 时有效；值可能含密钥，禁止打印）。 */
  env?: Record<string, string>;
  /** MCP 工具名；缺省 'find'。 */
  tool?: string;
  /** 默认 target_uri；scopeMap 未命中时使用。 */
  targetUri?: string;
  /** project → target_uri；命中时该源只查映射根，命中条目 project 继承请求 project。 */
  scopeMap?: Record<string, string>;
  /** 单工具超时（ms）；缺省 800。 */
  timeoutMs?: number;
  /** snippet 字符上限；缺省 240。 */
  snippetChars?: number;
  /** 测试注入：client 侧 transport 工厂（替代 url/command）；可返回 Promise。 */
  transportFactory?: () => Transport | Promise<Transport>;
}

/** 只取适配器用到的工具结果字段（SDK 返回类型含兼容旧协议的 union，这里归一化后使用）。 */
interface CallToolOutcome {
  content: ReadonlyArray<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

interface RawHit {
  uri: string;
  score: number;
  abstract: string;
}

interface FindTextItem {
  uri: string;
  score: number;
  body: string;
}

interface FindTextResult {
  items: FindTextItem[];
  /** `Found N item(s):` 声明的条数；无该行时 undefined。 */
  expected?: number;
}

type TargetResolution = { targetUri?: string; project?: string };

export class McpMemorySource implements MemoryToolSource {
  readonly id: string;

  private readonly tool: string;
  private readonly targetUriValue: string | undefined;
  private readonly scopeMap: Readonly<Record<string, string>> | undefined;
  private readonly timeoutMsValue: number;
  private readonly snippetChars: number;
  private readonly urlValue: string | undefined;
  private readonly commandValue: string | undefined;
  private readonly argsValue: readonly string[];
  private readonly envValue: Readonly<Record<string, string>> | undefined;
  private readonly transportFactory: (() => Transport | Promise<Transport>) | undefined;

  private client: Client | null = null;
  private connectPromise: Promise<Client> | null = null;
  private closePromise: Promise<void> | null = null;
  /** 已丢弃 Client 的异步关闭任务：`close()` 等待它们，避免子进程/句柄泄漏。 */
  private readonly cleanupJobs = new Set<Promise<void>>();

  constructor(options: McpMemorySourceOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new TypeError('MCP 记忆工具 options 需为对象');
    }
    const id = typeof options.id === 'string' ? options.id.trim() : '';
    if (id === '') throw new Error('MCP 记忆工具 id 不能为空');
    this.id = id;

    const factory = options.transportFactory;
    if (factory !== undefined && typeof factory !== 'function') {
      throw new TypeError(`MCP 记忆工具 ${this.id} transportFactory 需为函数`);
    }
    this.transportFactory = factory;

    const url = normalizedOptionalString(options.url);
    const command = normalizedOptionalString(options.command);
    if (factory === undefined) {
      if (url !== undefined && command !== undefined) {
        throw new Error(`MCP 记忆工具 ${this.id} 不能同时提供 url 和 command`);
      }
      if (url === undefined && command === undefined) {
        throw new Error(`MCP 记忆工具 ${this.id} 需提供 url 或 command（二选一）`);
      }
      if (command === undefined && (options.args !== undefined || options.env !== undefined)) {
        throw new Error(`MCP 记忆工具 ${this.id} 提供 args/env 时需同时提供 command`);
      }
    }
    this.urlValue = url;
    this.commandValue = command;
    this.argsValue = normalizedStringArray(options.args, `${this.id}.args`);
    this.envValue = normalizedStringRecord(options.env, `${this.id}.env`);

    const tool = normalizedOptionalString(options.tool) ?? DEFAULT_MCP_TOOL;
    if (tool === '') throw new Error(`MCP 记忆工具 ${this.id} tool 不能为空`);
    this.tool = tool;
    this.targetUriValue = normalizedOptionalString(options.targetUri);
    this.scopeMap = normalizedStringRecord(options.scopeMap, `${this.id}.scopeMap`);
    this.timeoutMsValue = integerInRange(
      options.timeoutMs,
      DEFAULT_MCP_TIMEOUT_MS,
      50,
      10_000,
      `${this.id}.timeoutMs`,
    );
    this.snippetChars = integerInRange(
      options.snippetChars,
      DEFAULT_SNIPPET_CHARS,
      1,
      10_000,
      `${this.id}.snippetChars`,
    );
  }

  /** 只读搜索：内存记忆 → ToolHit[]；失败抛源级错误，由 Federation 记录降级（不抛穿接口层）。 */
  async search(query: string, options: MemorySearchOptions): Promise<ToolHit[]> {
    const normalizedQuery = typeof query === 'string' ? query.trim() : '';
    if (normalizedQuery === '') throw new Error('MCP 记忆搜索 query 不能为空');
    if (typeof options !== 'object' || options === null) {
      throw new TypeError('MCP 记忆搜索 options 需为对象');
    }

    const target = this.resolveTarget(options.project);
    // 无适用 target（scopeMap 未命中且无 targetUri）：零连接、零请求，由调用方记 skipped。
    if (target === undefined) return [];

    const timeoutMs = callTimeout(options.timeoutMs, this.timeoutMsValue);
    // 连接（握手/子进程启动）用构造缺省 timeoutMs 保护；每调用可配的 timeoutMs 只约束工具调用。
    const client = await this.ensureClient(this.timeoutMsValue);
    let outcome: CallToolOutcome;
    try {
      const params: { name: string; arguments: Record<string, unknown> } = {
        name: this.tool,
        arguments: this.callArguments(normalizedQuery, target.targetUri, options.limit),
      };
      const raw: unknown = await withAbortTimeout(
        () => client.callTool(params, undefined, { timeout: timeoutMs }),
        timeoutMs,
        this.id,
      );
      outcome = normalizeOutcome(raw);
    } catch (error) {
      // 调用失败可能是连接已死（HTTP 会话关闭 / stdio 子进程退出 / 超时后连接状态不可信）：
      // 丢弃当前 Client，让**下一次** search 重新连接（Q10：连接错误下次重连一次）。
      this.discardClient(client);
      throw this.mapCallError(error, timeoutMs);
    }

    if (outcome.isError === true) {
      throw new Error(
        `MCP 工具返回错误: ${redactSensitiveText(truncate(textOf(outcome), MAX_ERROR_CHARS))}`,
      );
    }
    return this.parseOutcome(outcome, target.project);
  }

  /** 关闭 Client（stdio 子进程由 SDK transport 终止）；幂等，重复调用不抛。 */
  async close(): Promise<void> {
    if (this.closePromise === null) {
      const job = this.closeOnce();
      this.closePromise = job.finally(() => {
        this.closePromise = null;
      });
    }
    return this.closePromise;
  }

  private async closeOnce(): Promise<void> {
    // 关的过程中若还有首次连接在飞：先等它落地再关，避免“关完才连上”留下未关闭的 Client/子进程。
    const connecting = this.connectPromise;
    this.connectPromise = null;
    if (connecting !== null) {
      try {
        await connecting;
      } catch {
        // 连接失败本身无需再关闭；错误由发起 search 的调用方处理。
      }
    }
    const client = this.client;
    this.client = null;
    const jobs = [...this.cleanupJobs];
    if (client !== null) jobs.push(closeQuietly(client));
    await Promise.all(jobs);
  }

  // -------------------------------------------------------------------------
  // 连接生命周期
  // -------------------------------------------------------------------------

  /** 懒连接 + 单飞：并发首次调用只建一个 Client。 */
  private async ensureClient(timeoutMs: number): Promise<Client> {
    if (this.client !== null) return this.client;
    if (this.connectPromise === null) {
      const job = this.connectClient(timeoutMs);
      this.connectPromise = job.finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  private async connectClient(timeoutMs: number): Promise<Client> {
    const label = this.id;
    let transport: Transport;
    try {
      transport = await this.createTransport();
    } catch (error) {
      throw new Error(`MCP 连接失败: ${redactSensitiveText(truncate(messageOf(error), MAX_ERROR_CHARS))}`);
    }
    const client = new Client({ name: 'synaptex-mcp-memory', version: '0.1.0' });
    try {
      await withAbortTimeout(() => client.connect(transport, { timeout: timeoutMs }), timeoutMs, label);
    } catch (error) {
      await closeQuietly(client);
      if (isTimeoutLike(error) || isSdkRequestTimeout(error)) throw new TimeoutError(timeoutMs, label);
      throw new Error(`MCP 连接失败: ${redactSensitiveText(truncate(messageOf(error), MAX_ERROR_CHARS))}`);
    }
    this.client = client;
    return client;
  }

  private async createTransport(): Promise<Transport> {
    if (this.transportFactory !== undefined) return this.transportFactory();
    if (this.urlValue !== undefined) return new StreamableHTTPClientTransport(new URL(this.urlValue));
    if (this.commandValue !== undefined) {
      // 复刻 DSH 代理：继承父进程环境 + 配置附加变量（含 OPENVIKING_* 之类的密钥，不打印）。
      const env = { ...processEnvRecord(), ...(this.envValue ?? {}) };
      return new StdioClientTransport({
        command: this.commandValue,
        args: [...this.argsValue],
        env,
      });
    }
    throw new Error('MCP 适配器缺少传输配置（url 或 command）');
  }

  /** 丢弃不可用的 Client：后台关闭（不阻塞本次错误返回），由 `close()` 统一等待。 */
  private discardClient(client: Client): void {
    if (this.client === client) this.client = null;
    const job = closeQuietly(client);
    this.cleanupJobs.add(job);
    void job.then(() => {
      this.cleanupJobs.delete(job);
    });
  }

  // -------------------------------------------------------------------------
  // 调用参数 / 错误映射
  // -------------------------------------------------------------------------

  /** scopeMap[project] → 请求 project；否则默认 targetUri；都无 → undefined（返回空、零请求）。 */
  private resolveTarget(project: string | undefined): TargetResolution | undefined {
    const normalizedProject = typeof project === 'string' ? project.trim() : '';
    // 只认自有键（S-2：防 project='__proto__'/'constructor'/'toString' 等原型链键误命中）。
    if (
      normalizedProject !== ''
      && this.scopeMap !== undefined
      && Object.hasOwn(this.scopeMap, normalizedProject)
    ) {
      const mapped = this.scopeMap[normalizedProject];
      if (typeof mapped === 'string' && mapped !== '') {
        return { targetUri: mapped, project: normalizedProject };
      }
    }
    if (this.targetUriValue !== undefined) return { targetUri: this.targetUriValue };
    return undefined;
  }

  /** MCP `find` 调用参数：`{query, target_uri?, limit}`（OpenViking find schema）。 */
  private callArguments(query: string, targetUri: string | undefined, limit: number): Record<string, unknown> {
    const args: Record<string, unknown> = { query };
    if (targetUri !== undefined) args['target_uri'] = targetUri;
    args['limit'] = limit;
    return args;
  }

  private mapCallError(error: unknown, timeoutMs: number): Error {
    if (isTimeoutLike(error) || isSdkRequestTimeout(error)) return new TimeoutError(timeoutMs, this.id);
    return new Error(`MCP 调用失败: ${redactSensitiveText(truncate(messageOf(error), MAX_ERROR_CHARS))}`);
  }

  // -------------------------------------------------------------------------
  // 结果解析：结构化 → JSON 文本 → 人读文本
  // -------------------------------------------------------------------------

  private parseOutcome(outcome: CallToolOutcome, project: string | undefined): ToolHit[] {
    const structured = outcome.structuredContent;
    if (structured !== undefined && structured !== null) {
      const raw = rawHitsFromJson(structured);
      if (raw !== null) return this.toToolHits(raw, project);
    }

    const text = textOf(outcome).trim();
    if (text === '') return [];

    const fromJson = rawHitsFromTextJson(text);
    if (fromJson !== null) return this.toToolHits(fromJson, project);

    const parsed = parseFindText(text);
    if (parsed === null) throw new Error('MCP 返回无法解析的文本');
    if (parsed.expected !== undefined && parsed.items.length !== parsed.expected) {
      throw new Error(`MCP 返回条数不一致：期望 ${parsed.expected} 条，实际解析 ${parsed.items.length} 条`);
    }
    return this.toToolHits(
      parsed.items.map((item) => ({ uri: item.uri, score: item.score, abstract: item.body })),
      project,
    );
  }

  private toToolHits(raws: readonly RawHit[], project: string | undefined): ToolHit[] {
    const hits: ToolHit[] = [];
    for (const raw of raws) {
      hits.push({
        toolId: this.id,
        entryId: raw.uri,
        title: titleOf(raw.uri, raw.abstract),
        snippet: snippetOf(raw.abstract, this.snippetChars),
        score: raw.score,
        ...(project === undefined ? {} : { project }),
      });
    }
    return hits;
  }
}

// ---------------------------------------------------------------------------
// 解析 / 小工具（模块私有；与 HTTP 适配器各自实现约 10 行，避免写域交叉）
// ---------------------------------------------------------------------------

/** `Found N item(s):` 行。 */
const COUNT_HEADER = /^Found\s+(\d+)\s+item\(s\)\s*:\s*$/i;
/** 条目头：`- [memory 76%] viking://...` / `- [resource 71%] viking://...`。 */
const ITEM_HEADER = /^-\s+\[(?:memory|resource)\s+(\d+(?:\.\d+)?)%\]\s+(\S+)\s*$/i;
/** OpenViking find 文本尾部提示行（不计入最后一条的 snippet）。 */
const EXPAND_TRAILER = /^Use the read tool to expand\b/i;

/** 人读文本 → 条目；无任何可识别头部返回 null（视为格式未知）。 */
function parseFindText(text: string): FindTextResult | null {
  const lines = text.split(/\r?\n/);
  const items: FindTextItem[] = [];
  let expected: number | undefined;
  let sawHeader = false;
  let current: { uri: string; score: number; body: string[] } | null = null;

  const flush = (): void => {
    if (current === null) return;
    items.push({ uri: current.uri, score: current.score, body: current.body.join('\n') });
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const count = COUNT_HEADER.exec(trimmed);
    if (count !== null) {
      sawHeader = true;
      expected = Number(count[1]);
      continue;
    }
    if (EXPAND_TRAILER.test(trimmed)) {
      flush();
      continue;
    }
    const header = ITEM_HEADER.exec(trimmed);
    if (header !== null) {
      sawHeader = true;
      flush();
      current = { uri: (header[2] ?? '').trim(), score: Number(header[1]) / 100, body: [] };
      continue;
    }
    if (current !== null) current.body.push(line.replace(/^ {4}/, ''));
  }
  flush();

  if (!sawHeader && items.length === 0) return null;
  return expected === undefined ? { items } : { items, expected };
}

/** 文本若是 JSON（或 JSON 字符串）→ 兼容字段映射；不是 JSON/形状未知返回 null。 */
function rawHitsFromTextJson(text: string): RawHit[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return rawHitsFromJson(parsed);
}

/** JSON（结构化工具/代理）→ RawHit[]；形状未知返回 null（继续走文本解析）。 */
function rawHitsFromJson(value: unknown): RawHit[] | null {
  const list = jsonResultArray(value);
  if (list === null) return null;
  const hits: RawHit[] = [];
  for (const item of list) {
    const hit = rawHitOf(item);
    if (hit !== null) hits.push(hit);
  }
  return hits;
}

/**
 * 兼容多种形状：
 * - 数组 → 直接条目数组；
 * - `{results|memories|resources|items|hits: [...]}`（OpenViking / KB / 迁移期兼容）；
 * - 单个 `{uri,...}` 对象。
 */
function jsonResultArray(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return null;
  for (const key of ['results', 'memories', 'resources', 'items', 'hits']) {
    const candidate = value[key];
    if (Array.isArray(candidate)) return candidate;
  }
  if (typeof value['uri'] === 'string') return [value];
  return null;
}

function rawHitOf(item: unknown): RawHit | null {
  if (!isRecord(item)) return null;
  const uri = typeof item['uri'] === 'string' ? item['uri'].trim() : '';
  if (uri === '') return null;
  const score = numericScore(item['score']);
  if (score === null) return null;
  const abstract = firstString(item['abstract'], item['snippet'], item['content'], item['title']) ?? '';
  return { uri, score, abstract };
}

/** 分数：有限 number 或数字字符串；其余（含 NaN/Infinity/缺省）返回 null（丢弃该条）。 */
function numericScore(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 归一化 callTool 结果：只保留 content(文本) / structuredContent / isError；形状异常抛源级错误。 */
function normalizeOutcome(value: unknown): CallToolOutcome {
  if (!isRecord(value) || !Array.isArray(value['content'])) {
    throw new Error('MCP 工具返回形状异常（缺 content 数组）');
  }
  const content: Array<{ type: string; text?: string }> = [];
  for (const item of value['content']) {
    if (!isRecord(item) || typeof item['type'] !== 'string') continue;
    content.push(
      typeof item['text'] === 'string' ? { type: item['type'], text: item['text'] } : { type: item['type'] },
    );
  }
  return {
    content,
    structuredContent: value['structuredContent'],
    isError: value['isError'] === true,
  };
}

function textOf(outcome: CallToolOutcome): string {
  return outcome.content
    .flatMap((item) => (item.type === 'text' && typeof item.text === 'string' ? [item.text] : []))
    .join('\n');
}

function firstString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

/** 标题：abstract 首个 Markdown 标题行（`# x`）→ 去 `#`/trim；否则 uri basename（去 `.md`）；≤80 字符。 */
function titleOf(uri: string, abstract: string): string {
  for (const line of abstract.split(/\r?\n/)) {
    const match = /^\s*#{1,6}\s+(.+?)\s*$/.exec(line);
    if (match === null) continue;
    const title = truncate(match[1] ?? '', MAX_TITLE_CHARS);
    if (title !== '') return title;
  }
  const base = uriBasename(uri);
  return truncate(base === '' ? uri : base, MAX_TITLE_CHARS);
}

function uriBasename(uri: string): string {
  const withoutQuery = uri.split(/[?#]/, 1)[0] ?? uri;
  const parts = withoutQuery.split('/').filter((part) => part !== '');
  const last = parts.length > 0 ? parts[parts.length - 1] ?? '' : '';
  return last.replace(/\.md$/i, '');
}

/** snippet：压缩空白后截断到 snippetChars；不含请求正文（MCP find 本身只回 abstract）。 */
function snippetOf(abstract: string, limit: number): string {
  return abstract.replace(/\s+/g, ' ').trim().slice(0, limit);
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimeoutLike(error: unknown): boolean {
  return isTimeoutError(error);
}

/** SDK 请求超时（McpError code=-32001 / message "Request timed out"）按 plan 统一为 TimeoutError。 */
function isSdkRequestTimeout(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { code?: unknown; message?: unknown };
  if (record.code === MCP_REQUEST_TIMEOUT_CODE) return true;
  return typeof record.message === 'string' && /request timed out/i.test(record.message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 错误文本脱敏（S-1）：把 URL userinfo 替换为 `***`，并把 http(s) URL 收敛为 origin
 * （去掉 path/query/fragment），避免凭据/完整 URL 进入 `federation.errors`。
 */
function redactSensitiveText(text: string): string {
  const userinfoRedacted = text.replace(/\b(https?:\/\/)[^/\s@]*@/gi, '$1***@');
  return userinfoRedacted.replace(/\bhttps?:\/\/[^\s)'"<>`]+/gi, (match) => {
    try {
      const url = new URL(match);
      const auth = url.username === '' ? '' : '***@';
      return `${url.protocol}//${auth}${url.host}`;
    } catch {
      return '<url>';
    }
  });
}

function closeQuietly(client: Client): Promise<void> {
  return client.close().catch(() => {
    // 连接已不可用时 close 可能抛；关闭失败不得覆盖原错误，也不再向调用方传播。
  });
}

function processEnvRecord(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

// ---------------------------------------------------------------------------
// 构造参数规范化（config 层已校验；这里是防御性检查，避免测试/误用传入坏值）
// ---------------------------------------------------------------------------

function normalizedOptionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function normalizedStringArray(value: unknown, label: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new TypeError(`MCP 记忆工具 ${label} 需为字符串数组`);
  }
  return [...value];
}

function normalizedStringRecord(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.values(value).some((item) => typeof item !== 'string')) {
    throw new TypeError(`MCP 记忆工具 ${label} 需为字符串映射`);
  }
  const record: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') record[key] = item;
  }
  return record;
}

function integerInRange(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`MCP 记忆工具 ${label} 需为 ${min}..${max} 的整数，实际: ${String(value)}`);
  }
  return value;
}

/** 单次调用超时：优先 options.timeoutMs（Federation 每工具传入），否则构造缺省；非法值向上抛。 */
function callTimeout(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`MCP 记忆搜索 timeoutMs 需为 > 0 的有限毫秒数，实际: ${String(value)}`);
  }
  return value;
}
