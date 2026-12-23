// Explicit local acceptance only: a test-signed service and this loopback feed must share a disposable key.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { makeTempDir, cleanupTempDir } from '../dist/tests/helpers/tmp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const base = 'http://127.0.0.1:4318/api/updates';
const key = process.env.SYNAPTEX_SIGNING_KEY;
delete process.env.SYNAPTEX_SIGNING_KEY;
assert.ok(key);
const client = new Client({name:'upgrade-continuity',version:'1'});
const tools = async () => assert.deepEqual((await client.listTools()).tools.map(t=>t.name),['synaptex_answer']);
const stage = resolve('.tmp/windows');
const tmp = makeTempDir('update-live-');
const manifest = JSON.parse(readFileSync(join(stage,'manifest.json')));
assert.equal(manifest.sequence,1);
const good = join(tmp,'good.zip'), bad = join(tmp,'bad.zip');
writeFileSync(join(tmp,'acceptance.txt'),'new version');
execFileSync('tar.exe',['-acf',good,'--exclude=*.map','dist/src','web','profiles','package.json','LICENSE','NOTICE','-C',tmp,'acceptance.txt']);
mkdirSync(join(tmp,'dist/src/server'),{recursive:true});
mkdirSync(join(tmp,'web'));
writeFileSync(join(tmp,'dist/src/server/main.js'),'process.exit(1);');
writeFileSync(join(tmp,'web/settings.html'),'failed boot fixture');
execFileSync('tar.exe',['-acf',bad,'-C',tmp,'dist','web']);
let mode='bad-signature';
const hits=[];
const server=createServer((req,res)=>{
  hits.push(req.url);
  const bytes = readFileSync(mode==='broken' ? bad : good);
  const sequence=mode==='broken'?3:2;
  const release = Buffer.from(JSON.stringify({...manifest,version:'0.2.0-local.'+sequence,sequence,
    app:{size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}}));
  if(req.url==='/stable/manifest.json') return res.end(release);
  if(req.url==='/stable/manifest.sig') return res.end(sign('sha256',mode==='bad-signature'?Buffer.from('invalid'):release,key));
  if(req.url==='/stable/app.zip') return res.end(mode==='corrupt'?Buffer.alloc(bytes.length):bytes);
  res.writeHead(404).end();
});
await new Promise((ok,fail)=>server.once('error',fail).listen(19372,'127.0.0.1',ok));
async function api(action,value,expected=200) {
  const r=await fetch(base,action ? {method:'POST',headers:{'X-Synaptex-Request':'1','Content-Type':'application/json'},
    body:JSON.stringify({action,value})}:{});
  const data=await r.json();
  assert.equal(r.status,expected,JSON.stringify(data));
  return data;
}
async function until(test) {
  for(let i=0; i<180; i++) {
    try { const v=await api(); if (test(v) && !v.switching && !v.waiting) return v; } catch {}
    await wait(1000);
  }
  throw Error('No expected state');
}
try {
  const start=await until(v=>v.enabled && v.sequence===1);
  await client.connect(new StdioClientTransport({command:'C:/Program Files/Synaptex/Synaptex.exe',args:['mcp'],cwd:process.cwd()}));
  await tools();
  console.log('ready',start.version);
  assert.equal(start.preferences.check,true);
  assert.match((await api('check',undefined,400)).error.message,/签名/);
  mode='corrupt';
  await api('check');
  assert.match((await api('download',undefined,400)).error.message,/校验/);
  console.log('rejected wrong signature and bad zip');
  mode='good';
  const downloaded=await api('download');
  assert.ok(downloaded.available.ready);
  console.log('downloaded',downloaded.downloaded,'bytes');
  console.log('waiting for scheduled automatic installation');
  const updated=await until(v=>v.sequence===2 && v.result==='updated');
  assert.equal(updated.history.length,1);
  await tools();
  assert.equal(updated.preferences.check,true);
  assert.equal((await (await fetch('http://127.0.0.1:4318/api/settings/overview')).json()).version,updated.version);
  await api('settings',{...start.preferences,check:false});
  console.log('upgraded',updated.version);
  await api('rollback',updated.history[0].id);
  await until(v=>v.sequence===1 && v.result==='rolled-back');
  await tools();
  assert.equal((await api('check')).available,undefined);
  console.log('manual rollback OK, skipped old update');
  mode='broken';
  await api('check');
  await api('install');
  const final=await until(v=>v.sequence===1 && v.result==='recovered');
  assert.equal(final.version,start.version);
  await tools();
  await api('settings',start.preferences);
  assert.ok(!hits.some(url=>url.endsWith('runtime.zip')||url.endsWith('host.exe')));
  console.log('failed boot auto-rollback OK; only app.zip requested',hits);
} finally {
  await client.close();
  server.close();
  cleanupTempDir(tmp);
}
