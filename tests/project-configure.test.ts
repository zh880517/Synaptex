import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configureProject } from '../src/workspace/project-configure.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

test('project configure supports plan/apply and idempotent apply', () => {
  const root = makeTempDir('project-configure-');
  try {
    const config = { version: 1 as const, include: ['docs/**'], exclude: [] };
    const planned = configureProject(root, { operation: 'plan', config }) as {
      confirmation: string; expectedDigest: string; status: string;
    };
    assert.equal(planned.status, 'planned');
    assert.match(planned.confirmation, /^[0-9a-f-]{36}$/);
    const applied = configureProject(root, {
      operation: 'apply', confirmation: planned.confirmation, expectedDigest: planned.expectedDigest,
    }) as { status: string; idempotent: boolean };
    assert.equal(applied.status, 'applied');
    assert.equal(applied.idempotent, false);
    const secondPlan = configureProject(root, { operation: 'plan', config }) as { confirmation: string; expectedDigest: string };
    const second = configureProject(root, { operation: 'apply', confirmation: secondPlan.confirmation, expectedDigest: secondPlan.expectedDigest }) as { idempotent: boolean };
    assert.equal(second.idempotent, true);
  } finally {
    cleanupTempDir(root);
  }
});

test('project configure rejects changed config after plan', () => {
  const root = makeTempDir('project-configure-conflict-');
  try {
    const planned = configureProject(root, { operation: 'plan', config: { version: 1, include: ['docs/**'], exclude: [] } }) as { confirmation: string; expectedDigest: string };
    assert.throws(
      () => configureProject(root, { operation: 'apply', confirmation: planned.confirmation, expectedDigest: '0000000000000000' }),
      /配置已变化/,
    );
  } finally {
    cleanupTempDir(root);
  }
});

