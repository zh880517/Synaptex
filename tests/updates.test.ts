import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { UpdateManager } from '../src/service/updates.js';
import { makeTempDir, cleanupTempDir } from './helpers/tmp.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa',{modulusLength:3072});
const modulus = publicKey.export({format:'jwk'}).n!;
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const part = (data: Buffer) => ({ size:data.length, sha256:digest(data) });

function fixture(t: TestContext) {
  const dir=makeTempDir('update-');
  const app=Buffer.from('app');
  const runtime=Buffer.from('runtime');
  const host=Buffer.from('host');
  const next=Buffer.from('changed');
  const manifest={ product:'Synaptex-win-x64',format:1,version:'1.0.0',sequence:1,channel:'stable',
    app:part(app), runtime:part(runtime), host:part(host) };
  const bytes=Buffer.from(JSON.stringify(manifest));
  const active=digest(bytes);
  const state={ current:active,history:[],highest:1,result:'installed' };
  writeFileSync(join(dir,active),bytes);
  writeFileSync(join(dir,active+'.sig'),sign('sha256',bytes,privateKey));
  writeFileSync(join(dir,'state.json'),JSON.stringify(state));
  for (const data of [app,runtime,host]) writeFileSync(join(dir,digest(data)+(data===host?'.exe':'')),data);
  const release={...manifest,version:'1.0.1',sequence:2,app:part(next)};
  const options={invalid:false,corrupt:false,indexing:false};
  const sent:string[]=[], paths:string[]=[];
  function open() {
    const manager=new UpdateManager({
      dir, active, modulus,feed:'https://example.invalid/releases',send:s=>sent.push(s),isIndexing:()=>options.indexing,
      request:async url => {
        const path=String(url);
        paths.push(path);
        const json=Buffer.from(JSON.stringify(release));
        if(path.endsWith('manifest.json')) return new Response(json);
        if(path.endsWith('manifest.sig')) return new Response(sign('sha256',options.invalid?app:json,privateKey));
        if(path.endsWith('app.zip')) return new Response(options.corrupt?app:next);
        throw Error('unexpected download');
      },
    });
    t.after(()=>manager.close());
    return manager;
  }
  t.after(()=>cleanupTempDir(dir));
  return {open,release,options,sent,paths};
}

test('签名、发布通道、序号与组件哈希分别校验，失败不能触发安装',async t=>{
  const {open,release,options,sent}=fixture(t);
  const manager=open();
  options.invalid=true;
  await assert.rejects(manager.action('check'),/签名/);
  options.invalid=false;
  release.channel='preview';
  await assert.rejects(manager.action('check'),/通道/);
  release.channel='stable'; release.sequence=1;
  assert.equal((await manager.action('check')).available,undefined);
  release.sequence=2;
  await manager.action('check');
  options.corrupt=true;
  await assert.rejects(manager.action('install'),/校验/);
  await assert.rejects(manager.action('rollback','0'.repeat(64)),/保留/);
  assert.deepEqual(sent,[]);
});

test('自动下载只取变化组件，等问答及索引结束才安装，切换时阻止新问答',async t=>{
  const {open,options,paths,sent}=fixture(t);
  const manager=open();
  let finish!:()=>void;
  const inFlight=manager.track(()=>new Promise<void>(resolve=>{finish=resolve;}));
  const result=await manager.action('automatic');
  assert.ok(result.waiting);
  assert.deepEqual(paths.map(p=>p.split('/').pop()),['manifest.json','manifest.sig','app.zip']);
  await delay(1150);
  assert.equal(sent.length,0);
  options.indexing=true;
  finish(); await inFlight;
  await delay(1050);
  assert.equal(sent.length,0);
  options.indexing=false;
  for(let i=0;i<50&&!sent.length;i++) await delay(50);
  assert.match(sent[0]!,/^@install:[0-9a-f]{64}\n$/);
  await assert.rejects(manager.track(async()=>true),/切换/);
});

test('检查、下载和安装可分开配置，设置持久化，重启后复用已验证的组件',async t=>{
  const {open,paths,release}=fixture(t);
  const config={check:true,download:false,install:false,hours:12,channel:'preview'};
  const m=open();
  await assert.rejects(m.action('settings',{...config,hours:0}));
  await m.action('settings',config);
  release.channel='preview';
  const second=open();
  assert.deepEqual(second.view().preferences,config);
  assert.equal((await second.action('automatic')).available?.ready,false);
  assert.equal(paths.length,2);
  assert.equal((await second.action('download')).waiting,false);
  await second.action('download');
  assert.equal(paths.length,3);
  assert.ok(paths.every(p=>p.includes('/preview/')));
});
