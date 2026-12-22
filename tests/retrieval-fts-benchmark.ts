/** 离线分词对照。每种方案一个进程，峰值 RSS 含相同的 Node/ICU 运行时。 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { FTS_TOKENIZER, indexTerms, matchExpression } from '../src/index/fts-terms.js';
import { makeTempDir } from './helpers/tmp.js';

const strategies = ['unicode61', 'trigram', 'terms'] as const;
type Strategy = typeof strategies[number];
const cases = [
  ['检索', '支持本地检索模块'],
  ['Refresh_User', '版本 Refresh_User 成功'],
  ['C++', '添加 C++ 编译器'],
  ['sync-index.ts', 'src/sync-index.ts'],
  ['双库Reader.sync', '新版双库Reader.sync流程'],
  ['503', '请求返回503代表暂不可用'],
] as const;

function compare(strategy: Strategy) {
  const db = new DatabaseSync(':memory:');
  try {
    const sections = 1024;
    const changed = 64;
    const tokenizer = strategy === 'terms' ? FTS_TOKENIZER : strategy;
    const terms = (text: string) => strategy === 'terms' ? indexTerms(text).join(' ') : text;
    const text = (id: number) => {
      const content = cases[id - 1]?.[1] ?? '缓存说明 Refresh.User src/sync.index.ts C 语言 Reader.read';
      return terms(content + ' 安装与使用、连接失败后核对配置文件、停止服务再备份。 版本 v' + id);
    };
    const start = performance.now();
    db.exec(`CREATE VIRTUAL TABLE ft USING fts5(body, tokenize=${tokenizer}); BEGIN`);
    const insert = db.prepare('INSERT INTO ft(rowid, body) VALUES(?, ?)');
    for (let id = 1; id <= sections; id++) insert.run(id, text(id));
    db.exec('COMMIT');
    const buildMs = performance.now() - start;
    const bytes = db.prepare('SELECT page_size*page_count AS bytes FROM pragma_page_size,pragma_page_count').get()!.bytes;
    const updateStart = performance.now();
    db.exec('BEGIN');
    const update = db.prepare('UPDATE ft SET body=? WHERE rowid=?');
    for (let id = 1; id <= changed; id++) update.run(text(id) + ' update', id);
    db.exec('COMMIT');
    const updateMs = performance.now() - updateStart;
    // 同分时把干扰项靠前，避免恰好因样本写入顺序命中。
    const lookup = db.prepare('SELECT rowid FROM ft WHERE ft MATCH ? ORDER BY rank, rowid DESC LIMIT 5');
    const top5 = cases.map(([query], i) => {
      const match = strategy === 'terms' ? matchExpression(query) : '"' + query + '"';
      return { query, hit: lookup.all(match).some(row => row.rowid === i + 1) };
    });
    return {
      strategy, node: process.version, sqlite: db.prepare('SELECT sqlite_version() AS v').get()!.v,
      sections, changed, bytes, buildMs, updateMs, peakKiB: process.resourceUsage().maxRSS, top5,
    };
  } finally {
    db.close();
  }
}

const strategy = strategies.find(item => item === process.argv[2]);
if (strategy) {
  console.log(JSON.stringify(compare(strategy)));
} else {
  const report = strategies.map(name => JSON.parse(execFileSync(
    process.execPath, [fileURLToPath(import.meta.url), name], { encoding: 'utf8', windowsHide: true },
  )));
  const file = path.join(makeTempDir('retrieval-fts-'), 'tokenizers.json');
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(file);
  console.table(report.map(({ top5, ...result }) => ({
    ...result, missing: top5.filter((c: { hit: boolean }) => !c.hit).map((c: { query: string }) => c.query).join(' '),
  })));
}
