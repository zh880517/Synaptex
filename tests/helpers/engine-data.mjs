// 手动评测。真实库仅使用 loopback 读接口，正文不写盘。
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { OpenVikingClient } from '../../dist/src/kb/openviking.js';
import { parseSections } from '../../dist/src/kb/section.js';
import { WORKSPACE_ROOT, makeTempDir } from '../../dist/tests/helpers/tmp.js';

export const hash = data => createHash('sha256').update(data).digest('hex');
export async function dataset(root) {
  const sections = [];
  const documents = new Map();
  const client = root ? new OpenVikingClient({ baseUrl: 'http://127.0.0.1:1933', kbUri: root }) : null;
  const files = client ? (await client.listFiles()).map(f => f.uri) : [
    // 离线评测同时使用技术参考和操作指南，工作区的线上索引范围保持独立。
    'README.md', ...readdirSync(path.join(WORKSPACE_ROOT, 'docs'), { recursive: true })
      .map(f => f.split(path.sep).join('/'))
      .filter(f => f.endsWith('.md') && !['embedded-retrieval.md', 'workspace-doc-quality.md'].includes(path.posix.basename(f)))
      .map(f => 'docs/' + f),
  ];
  for (const uri of files.sort()) {
    const file = root ? uri.slice(root.length + 1) : uri;
    const content = client ? await client.readContent(uri) : readFileSync(path.join(WORKSPACE_ROOT, file), 'utf8');
    documents.set(file, content);
    const title = content.match(/^# (.+)$/m)?.[1] ?? '';
    for (const s of parseSections(uri, content)) {
      sections.push({ ...s, file, title, id: sections.length });
    }
  }
  return { client, sections, files: files.length, documents };
}

export function chunks(rows) {
  const result = [];
  for (const {id, file, title, heading, text} of rows) {
    const prefix = [path.basename(file), title, heading].join(' ').slice(0, 240);
    for (let i = 0; ; i += 640) {
      result.push({ id, text: prefix + '\n' + text.slice(i, i + 768) });
      if (i + 768 >= text.length) break;
    }
  }
  return result;
}

export async function embed(input) {
  const response = await fetch('http://127.0.0.1:11434/api/embed', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bge-m3', input, truncate: false }),
  });
  if (!response.ok) throw Error('Ollama ' + response.status + ' ' + (await response.text()).slice(0, 180));
  const { embeddings } = await response.json();
  if (embeddings.length !== input.length || embeddings.some(e => e.length !== 1024 || !e.every(Number.isFinite))) {
    throw Error('Unexpected embedding shape');
  }
  return embeddings.map(v => Float32Array.from(v));
}

export async function vectors(parts, cache) {
  const key = hash(JSON.stringify(parts));
  const filename = key + '.f32';
  if (cache) {
    const bytes = readFileSync(path.join(cache, filename));
    if (bytes.length !== parts.length * 4096) throw Error('Invalid vector cache');
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  }
  const dir = makeTempDir('engine-vec-');
  const result = new Float32Array(parts.length * 1024);
  const start = performance.now();
  for (let i = 0; i < parts.length; i += 8) {
    const batch = await embed(parts.slice(i, i + 8).map(p => p.text));
    batch.forEach((v, j) => result.set(v, (i + j) * 1024));
    if (i % 400 === 0) console.log(i, '/', parts.length, Math.round(performance.now() - start), 'ms');
  }
  writeFileSync(path.join(dir, filename), Buffer.from(result.buffer));
  console.log({ dir, key, bytes: result.byteLength, buildMs: performance.now() - start });
  return result;
}
