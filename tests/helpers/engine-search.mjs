import { DatabaseSync } from 'node:sqlite';
import { FTS_TOKENIZER, matchExpression } from '../../dist/src/index/fts-terms.js';
import { indexTerms } from '../../dist/src/index/fts-terms.js';
import path from 'node:path';

export function lexical(rows) {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE ft USING fts5(file,heading,body,tokenize=${FTS_TOKENIZER})`);
  const insert = db.prepare('INSERT INTO ft(rowid,file,heading,body) VALUES(?,?,?,?)');
  for (const {id, file, heading, text} of rows) {
    insert.run(id, indexTerms(file).join(' '), indexTerms(heading).join(' '), indexTerms(text).join(' '));
  }
  const stmt = db.prepare('SELECT rowid FROM ft WHERE ft MATCH ? ORDER BY bm25(ft,2,4,1), rowid LIMIT 50');
  return {
    find(query) {
      const match = matchExpression(query);
      return match ? stmt.all(match).map(x => x.rowid) : [];
    },
    close: () => db.close(),
  };
}

export function dense(parts, matrix, q) {
  const best = new Map();
  for (let i = 0; i < parts.length; i++) {
    let score = 0;
    for (let j = 0; j < q.length; j++) score += q[j] * matrix[i*q.length+j];
    const id = parts[i].id;
    if (!best.has(id) || score > best.get(id).score) best.set(id, { score, pos:i });
  }
  const ids = [...best.keys()].sort((a,b) => best.get(b).score - best.get(a).score).slice(0,50);
  return {ids, best};
}

export function fuse(lists) {
  const scores = new Map();
  for (const [weight, ids] of lists) ids.forEach((id,i) =>
    scores.set(id, (scores.get(id) ?? 0) + weight / (20 + i + 1)));
  return [...scores.keys()].sort((a,b) => scores.get(b) - scores.get(a));
}

// 仅从正文生成边，显式链接及跨文档共享的低频代码标识符。无金标输入。
export function graph(rows) {
  const edges = rows.map(() => new Map());
  const symbols = new Map(), files = new Map();
  for (const {file,id,heading,text} of rows) {
    if (!files.has(file)) files.set(file, []);
    files.get(file).push(id);
    for (const s of new Set((heading+' '+text).match(/\b[A-Za-z_][\w.]{6,}\b/g))) {
      if (!/[a-z][A-Z]|[_.]/.test(s)) continue;
      if (!symbols.has(s)) symbols.set(s, []);
      symbols.get(s).push(id);
    }
  }
  function link(i,j,w) {
    if (rows[i].file !== rows[j].file) edges[i].set(j, (edges[i].get(j) ?? 0) + w);
  }
  for (const ids of symbols.values()) {
    if (ids.length < 2 || ids.length > 8) continue;
    for (const i of ids) for (const j of ids) link(i,j,1/ids.length);
  }
  for (const {file,id,text} of rows) {
    for (const [,target] of text.matchAll(/\]\(([^)#]+\.md)(?:#[^)]*)?\)/g)) {
      const ids = files.get(path.posix.join(path.posix.dirname(file),target));
      if (ids) for (const j of ids) link(id,j,1/ids.length);
    }
  }
  return ids => {
    const scores = new Map();
    ids.slice(0,5).forEach((id,k) => {
      for (const [j,w] of edges[id]) scores.set(j,(scores.get(j) ?? 0) + w/(1+k));
    });
    return [...scores.keys()].sort((a,b) => scores.get(b) - scores.get(a)).slice(0,15);
  };
}
