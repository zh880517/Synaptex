import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { mcpConnection } from '../src/integration/project-files.js';

test('用户包 MCP 配置只使用命令名和 mcp 参数', () => {
  const connection = mcpConnection('http://127.0.0.1:4318/mcp/test', path.resolve('项目'));
  assert.deepEqual(connection.stdio, { command: 'synaptex', args: ['mcp'] });
});

test('MCP 配置不携带 URL、cwd 或旧进程路径', () => {
  const connection = mcpConnection('http://127.0.0.1:4318/mcp/test', path.resolve('项目'));
  assert.equal(connection.stdio.command, 'synaptex');
  assert.equal(Object.hasOwn(connection.stdio, 'cwd'), false);
  assert.equal(Object.hasOwn(connection.stdio, 'url'), false);
  assert.deepEqual(connection.stdio.args, ['mcp']);
});
