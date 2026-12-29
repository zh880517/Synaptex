import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDiagnostics } from '../src/service/diagnostics.js';
import { createLogBuffer } from '../src/service/log-buffer.js';

test('诊断门面只暴露进程内日志缓冲', () => {
  const buffer = createLogBuffer();
  buffer.info('hello');
  const diagnostics = createDiagnostics({ dataDir: '.', buffer });
  assert.deepEqual(Object.keys(diagnostics.logs()).sort(), ['dropped', 'limit', 'lines', 'source', 'total', 'truncated', 'warnings']);
  assert.equal(diagnostics.logs().source, 'buffer');
  assert.equal(diagnostics.logs().lines[0]?.message, 'hello');
  assert.equal(["file", "Log"].join('') in diagnostics, false);
});

test('诊断配置导出会隐藏敏感字段', () => {
  const diagnostics = createDiagnostics({ dataDir: '.', buffer: createLogBuffer() });
  const view = diagnostics.exportConfig({
    exists: true,
    invalid: [],
    raw: { apiKey: 'secret-value', url: 'http://user:pass@example.test' },
  });
  assert.equal(view.text.includes('secret-value'), false);
  assert.equal(view.text.includes('user:pass@'), false);
});
