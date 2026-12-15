/**
 * MCP 接入信息（只读检测 + 配置片段）：
 *
 * - 只检查本机是否**存在** DSH / Claude Code / Codex 的用户目录，不读取它们的配置内容；
 * - 不写入任何外部工具配置：页面只展示目标路径、配置片段和手动接入提示词，由用户复制/合并；
 * - 所有路径只在展示层折叠为 `~/...`，不改变实际检测位置。
 */
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export type AgentIntegrationId = 'dsh' | 'claude' | 'codex';
export type AgentConfigFormat = 'yaml' | 'json' | 'toml';

export interface McpAgentIntegration {
  id: AgentIntegrationId;
  label: string;
  detected: boolean;
  /** 展示用目录（`~/...`）。 */
  path: string;
  /** 展示用配置文件（`~/...`）；未检测到目录也给出预期目标。 */
  configPath: string;
  format: AgentConfigFormat;
  /** DSH 当前检测到的 profile 目录名（其它工具为空）。 */
  profiles?: readonly string[];
  snippet: string;
  instructions: string;
}

export interface McpIntegrationView {
  server: {
    name: 'synaptex';
    transport: 'streamable-http';
    url: string;
    tools: readonly string[];
  };
  manual: {
    prompt: string;
  };
  agents: readonly McpAgentIntegration[];
}

export interface BuildMcpIntegrationOptions {
  mcpUrl: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

const TOOL_NAMES = ['synaptex_search', 'synaptex_answer', 'synaptex_expand'] as const;

function displayPath(target: string, home: string): string {
  const relative = path.relative(home, target);
  if (relative === '') return '~';
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    return `~/${relative.split(path.sep).join('/')}`;
  }
  return target;
}

function readProfileNames(profilesDir: string): string[] {
  try {
    return readdirSync(profilesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function manualPrompt(url: string): string {
  return [
    '你正在接入本机 Synaptex 提供的 MCP 服务。请把它加入你自己的 MCP 工具配置并验证：',
    '',
    '  serverName: synaptex',
    '  transport: streamable-http',
    `  url: ${url}`,
    '',
    '接入后调用 tools/list，确认存在以下三个工具：',
    '  - synaptex_search：按章节检索知识库',
    '  - synaptex_answer：生成 1~5 条关键点 + citations（需要 Synaptex 侧 LLM key）',
    '  - synaptex_expand：展开单个 section 正文',
    '然后用 synaptex_search 查询“技能”做一次端到端验证。',
    '',
    '注意：只修改你自己的 MCP 配置；已有同名 server 先检查并复用/更新，不要重复添加；',
    '不要修改 Synaptex 的配置。服务只监听 127.0.0.1，不要尝试公网访问。',
  ].join('\n');
}

export function buildMcpIntegrationView(options: BuildMcpIntegrationOptions): McpIntegrationView {
  const home = path.resolve(options.home ?? homedir());
  const env = options.env ?? process.env;
  const url = String(options.mcpUrl || '').trim().replace(/\/+$/, '')
    || 'http://127.0.0.1:4318/mcp';

  const dshHome = path.join(home, '.dsh');
  const dshProfilesDir = path.join(dshHome, 'profiles');
  const dshProfiles = readProfileNames(dshProfilesDir);
  const dshDetected = existsSync(dshHome) || dshProfiles.length > 0;
  const dshProfileName = dshProfiles.length === 1 ? dshProfiles[0]! : '<profile>';
  const dshConfig = path.join(dshProfilesDir, dshProfileName, 'cordis.patch.yml');
  const dshSnippet = [
    '- insert:',
    '    - id: synaptex-mcp',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: synaptex',
    '        transport: streamable-http',
    `        url: ${url}`,
    '        failOnStartupError: true',
  ].join('\n');

  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim()
    ? path.resolve(env.CLAUDE_CONFIG_DIR.trim())
    : path.join(home, '.claude');
  const claudeJson = path.join(home, '.claude.json');
  const claudeDetected = existsSync(claudeJson) || existsSync(claudeHome);
  const claudeSnippet = JSON.stringify({
    mcpServers: {
      synaptex: {
        type: 'http',
        url,
      },
    },
  }, null, 2);

  const codexHome = env.CODEX_HOME?.trim()
    ? path.resolve(env.CODEX_HOME.trim())
    : path.join(home, '.codex');
  const codexConfig = path.join(codexHome, 'config.toml');
  const codexDetected = existsSync(codexHome);
  const codexSnippet = [
    '[mcp_servers.synaptex]',
    `url = "${url}"`,
  ].join('\n');

  const profilesText = dshProfiles.length === 0
    ? '未检测到 profile 子目录，请按实际 profile 名替换 <profile>'
    : dshProfiles.length === 1
      ? `profile：${dshProfiles[0]}`
      : `检测到 profile：${dshProfiles.join(' / ')}，请选择 DSH 当前使用的那个`;

  return {
    server: {
      name: 'synaptex',
      transport: 'streamable-http',
      url,
      tools: [...TOOL_NAMES],
    },
    manual: {
      prompt: manualPrompt(url),
    },
    agents: [
      {
        id: 'dsh',
        label: 'DSH',
        detected: dshDetected,
        path: displayPath(dshHome, home),
        configPath: displayPath(dshConfig, home),
        format: 'yaml',
        profiles: dshProfiles,
        snippet: dshSnippet,
        instructions: `把下面的 insert 条目追加到 DSH 当前 profile 的 ${displayPath(dshConfig, home)}（${profilesText}），重启 DSH 生效。`,
      },
      {
        id: 'claude',
        label: 'Claude Code',
        detected: claudeDetected,
        path: displayPath(claudeHome, home),
        configPath: displayPath(claudeJson, home),
        format: 'json',
        snippet: claudeSnippet,
        instructions: `把 synaptex 条目合并进 ${displayPath(claudeJson, home)} 的 mcpServers（不要覆盖其他 server），重启 Claude Code；也可以运行 claude mcp add --transport http synaptex ${url}。`,
      },
      {
        id: 'codex',
        label: 'Codex',
        detected: codexDetected,
        path: displayPath(codexHome, home),
        configPath: displayPath(codexConfig, home),
        format: 'toml',
        snippet: codexSnippet,
        instructions: `把下面的表追加到 ${displayPath(codexConfig, home)}（用户级；也可放在项目的 .codex/config.toml），重启 Codex。`,
      },
    ],
  };
}
