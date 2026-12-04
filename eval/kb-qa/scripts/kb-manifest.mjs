#!/usr/bin/env node
/**
 * 生成 KB 快照清单并计算 SHA256。
 *
 * 目的：dataset.json 的 manifestHash 必须能由仓库内文件复算，而不是靠不可追溯的临时脚本。
 * 输出 `kb-manifest.jsonl`（每行 {uri, modTime, size, isDir}，按 uri 排序），
 * hash = SHA256(文件字节)，与 dataset.json 的 kbSnapshot.manifestHash 对应。
 *
 * 用法（仓库根目录）：
 *   node eval/kb-qa/scripts/kb-manifest.mjs
 *   node eval/kb-qa/scripts/kb-manifest.mjs --base-url http://127.0.0.1:1933 \
 *     --uri viking://resources/mlbb/battle --out eval/kb-qa/kb-manifest.jsonl
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = path.resolve(SCRIPT_DIR, '..');

const DEFAULT_BASE_URL = 'http://127.0.0.1:1933';
const DEFAULT_URI = 'viking://resources/mlbb/battle';
const DEFAULT_OUT = path.join(EVAL_DIR, 'kb-manifest.jsonl');
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;
const TIMEOUT_MS = 15_000;

function parseArgs(argv) {
  const opts = { baseUrl: DEFAULT_BASE_URL, uri: DEFAULT_URI, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) {
      if (i + 1 >= argv.length) throw new Error(`参数 --${name} 缺少取值`);
      value = argv[i + 1];
      i += 1;
    }
    if (name === 'base-url') opts.baseUrl = value;
    else if (name === 'uri') opts.uri = value;
    else if (name === 'out') opts.out = path.resolve(process.cwd(), value);
    else throw new Error(`未知参数: --${name}`);
  }
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, '');
  return opts;
}

async function listPage(opts, offset) {
  const url =
    `${opts.baseUrl}/api/v1/fs/ls?uri=${encodeURIComponent(opts.uri)}` +
    `&recursive=true&simple=false&sort_by=name&limit=${PAGE_LIMIT}&offset=${offset}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  const payload = await response.json();
  return { rows: Array.isArray(payload?.result) ? payload.result : [], hasMore: payload?.has_more === true };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const entries = [];
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { rows, hasMore } = await listPage(opts, offset);
    entries.push(...rows);
    if (!hasMore || rows.length === 0) break;
    offset += rows.length;
  }
  if (entries.length === 0) throw new Error('fs/ls 返回空清单');

  const normalized = entries
    .map((row) => ({
      uri: String(row.uri),
      modTime: row.modTime ?? null,
      size: typeof row.size === 'number' ? row.size : 0,
      isDir: row.isDir === true,
    }))
    .sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));

  const text = normalized.map((row) => JSON.stringify(row)).join('\n') + '\n';
  mkdirSync(path.dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, text, 'utf8');

  const hash = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
  const files = normalized.filter((row) => !row.isDir).length;
  const dirs = normalized.length - files;
  console.log(
    JSON.stringify(
      {
        manifestFile: opts.out,
        manifestHash: hash,
        entries: normalized.length,
        files,
        dirs,
        method: 'SHA256 of kb-manifest.jsonl bytes; JSONL lines sorted by uri, fields {uri,modTime,size,isDir}',
      },
      null,
      2,
    ),
  );
}

await main();
