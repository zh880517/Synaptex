import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createProjectMcpServer } from '../src/mcp.js';

function textOf(result: unknown): Record<string, unknown> {
  const text = (result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

test('project MCP exposes configure and routes redirect operations to the project manager', async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createProjectMcpServer(
    async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
    input => ({ status: input.operation ?? 'state' }),
    input => ({ status: 'redirected', operation: input.operation, path: input.path }),
  );
  const client = new Client({ name: 'project-mcp-test', version: '1' });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name), ['synaptex_answer', 'synaptex_project_configure']);
    const configured = await client.callTool({ name: 'synaptex_project_configure', arguments: { operation: 'plan', config: { version: 1, include: ['docs/**'], exclude: [] } } });
    assert.equal(textOf(configured).status, 'plan');
    const redirected = await client.callTool({ name: 'synaptex_project_configure', arguments: { operation: 'redirect-preview', path: 'D:\\next' } });
    assert.equal(textOf(redirected).status, 'redirected');
  } finally {
    await client.close();
    await server.close();
  }
});
