import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { configureProject } from '../src/workspace/project-configure.js';
import { SourceGrants } from '../src/workspace/source-grants.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

test('directory redirect rehashes external source grants for the new root', () => {
  const data = makeTempDir('redirect-grants-');
  const previous = makeTempDir('old-root-', data);
  const next = makeTempDir('new-root-', data);
  const external = makeTempDir('external-', data);
  try {
    const source = { id: 'external', name: '外部文档', root: external, include: ['**/*.md'], exclude: [] };
    for (const root of [previous, next]) {
      mkdirSync(path.join(root, '.synaptex'));
      writeFileSync(path.join(root, '.synaptex', 'config.json'), JSON.stringify({ version: 2, sources: [source] }));
    }
    const grants = new SourceGrants(data);
    grants.update(previous, [source], source);
    assert.equal(grants.allowed(previous, source), true);
    grants.redirect(previous, next);
    assert.equal(grants.allowed(next, source), true);
    assert.equal(grants.allowed(previous, source), true);
  } finally {
    cleanupTempDir(data);
  }
});

test('project configure refuses external sources without an existing service grant', () => {
  const root = makeTempDir('project-configure-external-');
  const external = makeTempDir('project-configure-source-', root);
  try {
    assert.throws(
      () => configureProject(root, {
        operation: 'plan',
        config: { version: 2, sources: [{ id: 'external', name: '外部', root: external, include: ['**/*.md'], exclude: [] }] },
      }),
      /必须先在服务台完成授权/,
    );
  } finally {
    cleanupTempDir(root);
  }
});

test('project configure rechecks external authorization before apply', () => {
  const root = makeTempDir('project-configure-auth-race-');
  const external = makeTempDir('project-configure-auth-source-', root);
  let authorized = true;
  try {
    const config = { version: 2 as const, sources: [{ id: 'external', name: '外部', root: external, include: ['**/*.md'], exclude: [] }] };
    const context = { sourceAuthorized: () => authorized };
    const planned = configureProject(root, { operation: 'plan', config }, context) as { confirmation: string; expectedDigest: string };
    authorized = false;
    assert.throws(
      () => configureProject(root, { operation: 'apply', confirmation: planned.confirmation, expectedDigest: planned.expectedDigest }, context),
      /必须先在服务台完成授权/,
    );
  } finally {
    cleanupTempDir(root);
  }
});
