// 手动检索对照。默认只读仓库，指定 --live 才读取本机 OpenViking。
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { defaultConfig } from '../dist/src/config.js';
import { Gateway } from '../dist/src/gateway.js';
import { makeTempDir } from '../dist/tests/helpers/tmp.js';
import { engineCases } from '../dist/tests/helpers/engine-cases.js';
import { chunks, dataset, embed, hash, vectors } from './helpers/engine-data.mjs';
import { dense, fuse, graph, lexical } from './helpers/engine-search.mjs';

const {values: args} = parseArgs({options:Object.fromEntries(['live','cases','cache','rerank'].map(s=>[s,{type:'string'}]))});
if (Boolean(args.live) !== Boolean(args.cases) || (args.live && !args.live.startsWith('viking://resources/'))) {
  throw Error('--live viking://resources/... and --cases FILE must be paired');
}
const cases = args.live ? JSON.parse(readFileSync(args.cases,'utf8').replace(/^\uFEFF/,'')) : engineCases;
const { sections: rows, client, files } = await dataset(args.live);
const gold = cases.map(({expected,kind},i) => {
  if (kind === 'absent' ? expected.length : !expected.length) throw Error('Invalid case '+i);
  return expected.map(([file,heading]) => {
    const hits = rows.filter(r => r.file === file && r.heading === heading);
    if (hits.length !== 1) throw Error('Case '+i+' section matches: '+hits.length);
    return hits[0].id;
  });
});
const parts = chunks(rows);
const matrix = await vectors(parts,args.cache);
const docs = Map.groupBy(rows, r => r.uri);
const gateway = client && new Gateway({client,config:defaultConfig().gateway,
  sections:{ getSections: uri => docs.get(uri) ?? null }});
const ft = lexical(rows), expand = graph(rows);
async function loadRanker(dir) {
  const require = createRequire(path.resolve(dir,'package.json'));
  const { AutoModelForSequenceClassification, AutoTokenizer, env } = require('@huggingface/transformers');
  env.allowRemoteModels = false;
  env.useFSCache = false;
  env.localModelPath = path.resolve(dir) + path.sep;
  const name = 'bge-reranker-base';
  const tokenizer = await AutoTokenizer.from_pretrained(name);
  const model = await AutoModelForSequenceClassification.from_pretrained(name,{
    dtype:'q8',session_options:{intraOpNumThreads:6}
  });
  return async (query, ids, best) => {
    const top = ids.slice(0,10);
    if (!top.length) return [];
    const inputs = tokenizer(top.map(()=>query),{text_pair:top.map(i=>parts[best.get(i).pos].text),
      padding:true,truncation:true,max_length:256});
    const {logits} = await model(inputs);
    return top.map((id,i)=>({id,logit:logits.data[i]})).sort((a,b)=>b.logit-a.logit);
  };
}
const ranker = args.rerank && await loadRanker(args.rerank);
const samples = [];
for (const [i,{query,kind}] of cases.entries()) {
  const submit = (strategy,ids,ms,failed=false) => {
    const expected = gold[i], first = ids.slice(0,5);
    const n = expected.filter(id=>first.includes(id)).length;
    samples.push({i,kind,strategy,ms,failed,first,expected,hit: +expected.includes(first[0]),
      recall:n / (expected.length || 1), complete:+(n === expected.length), nonempty:+!!ids.length});
  };
  let t = performance.now();
  if (gateway) {
    const result = await gateway.search(query,5);
    const ids = result.results.map(hit=>docs.get(hit.uri)?.find(r=>r.heading===hit.heading)?.id ?? -1);
    submit('OpenViking',ids,performance.now()-t,!!(result.degraded || result.error));
  }
  t = performance.now();
  const a = ft.find(query);
  const ftMs = performance.now()-t;
  submit('FTS5',a,ftMs);
  t = performance.now();
  const [q] = await embed([query]);
  const {ids:b,best} = dense(parts,matrix,q);
  submit('BGE',b,performance.now()-t);
  const combined = fuse([[1,b],[1,a]]);
  const hybridMs = ftMs+performance.now()-t;
  submit('RRF',combined,hybridMs);
  const extended = fuse([[1,b],[1,a],[0.45,expand(combined)]]);
  submit('RRF+graph',extended,ftMs+performance.now()-t);
  if (ranker) {
    const start = performance.now();
    const ranked = await ranker(query,combined,best);
    const ms = hybridMs + performance.now()-start;
    submit('RRF+CE',ranked.map(x=>x.id),ms);
    submit('CE>=0',ranked.filter(x=>x.logit>=0).map(x=>x.id),ms);
  }
}
ft.close();
const mean = (arr,key) => arr.length ? +(arr.reduce((v,s)=>v+s[key],0)/arr.length).toFixed(4) : null;
const summary = {};
for (const [name,group] of Map.groupBy(samples,s=>s.strategy)) {
  const pos = group.filter(s=>s.kind!=='absent');
  const times = group.map(s=>s.ms).sort((a,b)=>a-b);
  const ms = p => +times[Math.ceil(p*times.length)-1].toFixed(2);
  summary[name] = {top1:mean(pos,'hit'), recall5:mean(pos,'recall'),
    symbol:mean(pos.filter(s=>s.kind==='symbol'),'recall'),
    semantic:mean(pos.filter(s=>s.kind==='semantic'),'recall'),
    multiAll:mean(pos.filter(s=>s.kind==='multi'),'complete'),
    negativeHit:mean(group.filter(s=>s.kind==='absent'),'nonempty'),
    failures:group.filter(s=>s.failed).length,p50:ms(.5),p95:ms(.95)};
}
const dir = makeTempDir('engine-report-');
const meta = {node:process.version, files, sections:rows.length, chunks:parts.length, size:matrix.byteLength,
  cases:cases.length, questionsHash:hash(JSON.stringify(cases)), corpusHash:hash(JSON.stringify(parts))};
writeFileSync(path.join(dir,'report.json'),JSON.stringify({meta,summary,samples},null,2));
console.log(dir,meta);
console.table(summary);
if (samples.some(s=>s.failed)) process.exitCode = 1;
