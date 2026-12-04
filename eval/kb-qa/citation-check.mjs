#!/usr/bin/env node
/**
 * citation 正确性抽检：取 answer 的 citation → 读对应 section 正文 → LLM 判断是否支持该结论。
 *
 * 用法：node eval/kb-qa/citation-check.mjs --home <SYNAPTEX_HOME> \
 *   --run <run.jsonl> --out <report.md> [--limit 20]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function parseArgs(argv) {
  const opts = {
    run: null,
    home: null,
    out: null,
    limit: 20,
    model: 'deepseek-flash',
    baseUrl: 'https://llm.moontontech.net/v1',
    apiKeyEnv: 'LITLLM_API_KEY',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) { value = argv[i + 1]; i += 1; }
    if (name === 'run') opts.run = path.resolve(value);
    else if (name === 'home') opts.home = path.resolve(value);
    else if (name === 'out') opts.out = path.resolve(value);
    else if (name === 'limit') opts.limit = Number.parseInt(value, 10);
    else if (name === 'model') opts.model = value;
    else if (name === 'base-url') opts.baseUrl = value.replace(/\/+$/, '');
    else if (name === 'api-key-env') opts.apiKeyEnv = value;
    else throw new Error(`未知参数: --${name}`);
  }
  if (!opts.run || !opts.home) throw new Error('必须传 --run 和 --home');
  const apiKey = process.env[opts.apiKeyEnv]?.trim();
  if (!apiKey) throw new Error(`环境变量 ${opts.apiKeyEnv} 未设置`);
  opts.apiKey = apiKey;
  opts.out ??= opts.run.replace(/\.jsonl$/, '.citation.md');
  return opts;
}

async function judgeSupport(opts, point, sectionText) {
  const response = await fetch(`${opts.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: '判断给定 KB section 是否支持结论。只输出 JSON：{"supported":true|false,"reason":"简短原因"}。section 没提到、只部分相关、或结论超出 section，都算 false。',
        },
        { role: 'user', content: `结论：${point}\n\nKB section：\n${sectionText.slice(0, 5000)}` },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`judge HTTP ${response.status}: ${text.slice(0, 200)}`);
  const payload = JSON.parse(text);
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('judge 空 content');
  return JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const db = new DatabaseSync(path.join(opts.home, 'index.db'));
  const rows = readFileSync(opts.run, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const selected = rows.filter((row) => row.answer?.points?.length).slice(0, opts.limit);
  const records = [];
  for (const row of selected) {
    for (const point of row.answer.points) {
      const citation = point.citations?.[0];
      if (!citation) continue;
      const hash = citation.indexOf('#');
      const uri = citation.slice(0, hash);
      const heading = citation.slice(hash + 1);
      const section = db.prepare('SELECT text FROM sections WHERE uri = ? AND heading = ?').get(uri, heading);
      if (!section) {
        records.push({ id: row.id, citation, supported: false, reason: 'missing section' });
        continue;
      }
      const verdict = await judgeSupport(opts, point.text, String(section.text));
      records.push({ id: row.id, citation, supported: verdict.supported === true, reason: String(verdict.reason ?? '') });
    }
  }
  db.close();
  const supported = records.filter((record) => record.supported).length;
  const summary = {
    sampled: records.length,
    supported,
    supportRate: records.length ? Math.round((supported / records.length) * 1000) / 1000 : null,
    missing: records.filter((record) => record.reason === 'missing section').length,
  };
  const lines = [
    '# Citation 正确性抽检',
    '',
    `- run：\`${opts.run}\``,
    `- 抽检答案点：${summary.sampled}`,
    '',
    '| 指标 | 值 |',
    '| :--- | ---: |',
    `| 被 section 支持 | ${summary.supported}/${summary.sampled} |`,
    `| 支持率 | ${summary.supportRate ?? '—'} |`,
    `| citation 指向缺失 section | ${summary.missing} |`,
    '',
    '## 明细',
    '',
    '| id | supported | reason |',
    '| :--- | :--- | :--- |',
  ];
  for (const record of records) {
    lines.push(`| ${record.id} | ${record.supported ? 'yes' : 'no'} | ${record.reason.replace(/\|/g, '/').slice(0, 120)} |`);
  }
  writeFileSync(opts.out, `${lines.join('\n')}\n`, 'utf8');
  writeFileSync(opts.out.replace(/\.md$/, '.json'), `${JSON.stringify({ summary, records }, null, 2)}\n`, 'utf8');
  console.log(`wrote ${opts.out}`);
  console.log(JSON.stringify(summary));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
