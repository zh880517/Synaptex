import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync, statSync } from 'node:fs';
import { createHistoryStore, HISTORY_RETENTION_MS } from '../src/service/history.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

describe('history store', () => {
  it('persists records and removes entries older than 30 days', () => {
    const dir = makeTempDir('history-');
    try {
      let now = 1_800_000_000_000;
      const history = createHistoryStore(dir, () => now);
      history.record({ kind: 'ai', query: 'new', answer: 'ok' });
      history.record({ kind: 'dsh', query: 'old', createdAt: now - HISTORY_RETENTION_MS - 1 });
      assert.equal(history.list().length, 1);
      assert.equal(history.list('ai')[0]?.query, 'new');
      now += 1;
      history.close?.();
      const reopened = createHistoryStore(dir, () => now);
      assert.equal(reopened.list().length, 1);
      assert.equal(reopened.list()[0]?.kind, 'ai');
      reopened.close?.();
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('listing history filters expired rows without rewriting the file', () => {
    const dir = makeTempDir('history-readonly-');
    try {
      let now = 1_800_000_000_000;
      const history = createHistoryStore(dir, () => now);
      history.record({ kind: 'ai', query: 'kept' });
      history.close?.();
      const file = `${dir}/history.json`;
      const before = readFileSync(file, 'utf8');
      const mtime = statSync(file).mtimeMs;
      const reopened = createHistoryStore(dir, () => now);
      now += HISTORY_RETENTION_MS + 1;
      assert.deepEqual(reopened.list(), []);
      assert.equal(readFileSync(file, 'utf8'), before);
      assert.equal(statSync(file).mtimeMs, mtime);
      reopened.close?.();
    } finally {
      cleanupTempDir(dir);
    }
  });
});
