import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeConfigAtomic } from '../settings/config-store.js';

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const part = z.object({sha256: hash, size: z.number().int().positive().max(1024 ** 3)}).strict();
const manifest = z.object({
  product: z.literal('Synaptex-win-x64'), format: z.literal(1),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/).max(80),
  sequence: z.number().int().positive().safe(), channel: z.enum(['stable','preview']),
  runtime: part, app: part, host: part,
}).strict();
const policy = z.object({
  channel: z.enum(['stable','preview']), check: z.boolean(), download: z.boolean(),
  install: z.boolean(), hours: z.number().int().min(1).max(168),
}).strict();
const defaults: z.infer<typeof policy> = {channel:'stable',check:true,download:true,install:true,hours:6};
type Manifest = z.infer<typeof manifest>;
type Candidate = {id: string; release: Manifest; ready: boolean};
type Options = {
  dir: string; active: string; modulus: string; feed: string;
  send: (command: string) => void;
  request?: typeof fetch;
  isIndexing?: () => boolean;
};
const files = {app:'app.zip',runtime:'runtime.zip',host:'host.exe'} as const;
const kinds = ['app','runtime','host'] as const;
const stateSchema = z.object({current:hash,history:z.array(hash).max(2),highest:z.number().int(),result:z.string()});
const errorText = (e: unknown) => e instanceof Error ? e.message.slice(0,180) : '更新失败';

export function verifyManifest(bytes: Buffer, signature: Buffer, modulus: string) {
  const key = createPublicKey({format:'jwk',key:{kty:'RSA',e:'AQAB',n:Buffer.from(modulus,'base64').toString('base64url')}});
  if (!verify('sha256',bytes,key,signature)) throw Error('更新清单签名无效');
  return manifest.parse(JSON.parse(bytes.toString('utf8')));
}

export class UpdateManager {
  private prefs = defaults;
  private available?: Candidate;
  private source = '';
  private busy = false;
  private waiting?: string;
  private timer?: NodeJS.Timeout;
  private checkTimer?: NodeJS.Timeout;
  private readonly abort = new AbortController();
  private readonly settings: string;
  private readonly active: Manifest;
  private lastCheck?: string;
  private error?: string;
  private received = 0;
  private tasks = 0;
  private switching = false;

  constructor(private readonly options: Options) {
    this.settings = join(options.dir,'preferences.json');
    if (existsSync(this.settings)) this.prefs = policy.parse(JSON.parse(readFileSync(this.settings,'utf8')));
    this.active = this.load(options.active);
  }

  private load(id: string) {
    const name = join(this.options.dir,hash.parse(id));
    const bytes = readFileSync(name);
    if (digest(bytes) !== id) throw Error('清单内容异常');
    return verifyManifest(bytes,readFileSync(name+'.sig'),this.options.modulus);
  }

  private state() {
    return stateSchema.parse(JSON.parse(readFileSync(join(this.options.dir,'state.json'),'utf8')));
  }

  start() { this.schedule(60_000); }
  close() {
    this.abort.abort();
    clearTimeout(this.timer);
    clearTimeout(this.checkTimer);
  }

  private schedule(ms = this.prefs.hours * 3600_000) {
    clearTimeout(this.checkTimer);
    if (!this.prefs.check || !this.options.feed || this.abort.signal.aborted) return;
    this.checkTimer = setTimeout(() => {
      void this.action('automatic').catch(() => {}).finally(() => this.schedule());
    },ms).unref();
  }

  async track<T>(run: () => Promise<T>): Promise<T> {
    if (this.switching) throw Error('后台正在切换版本，请稍后重试');
    this.tasks++;
    try { return await run(); } finally { this.tasks--; }
  }

  get draining() { return this.switching; }

  view() {
    const state = this.state();
    return { enabled:true, configured:!!this.options.feed, preferences:this.prefs,
      version:this.active.version, sequence:this.active.sequence, lastCheck:this.lastCheck,
      busy:this.busy, error:this.error, downloaded:this.received, waiting:!!this.waiting, switching:this.switching,
      result:state.result, history:state.history.map(id => ({ id,version:this.load(id).version })),
      available:this.available && {version:this.available.release.version, ready:this.available.ready,
        size:kinds.reduce((n,k) => n+(this.available!.release[k].sha256 === this.active[k].sha256 ? 0 : this.available!.release[k].size),0)} };
  }

  private async *chunks(url: string, limit: number) {
    const response = await (this.options.request ?? fetch)(url,{
      signal:AbortSignal.any([this.abort.signal,AbortSignal.timeout(limit > 65536 ? 600_000 : 30_000)]),
      headers:{'User-Agent':'Synaptex-Updater'},
    });
    if (!response.ok || !response.body) throw Error('更新源 HTTP '+response.status);
    if (response.url && url.startsWith('https:') && !response.url.startsWith('https:')) throw Error('更新源跳转无效');
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw Error('更新文件超过大小限制');
      yield chunk;
    }
  }

  private async read(url: string, limit: number) {
    const chunks: Buffer[] = [];
    for await (const chunk of this.chunks(url,limit)) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }

  private async address() {
    const feed = this.options.feed.replace(/\/$/,'');
    if (!feed) throw Error('此构建未配置发布源');
    const repo = /^https:\/\/github.com\/([\w.-]+\/[\w.-]+)$/.exec(feed);
    if (!repo) return feed + '/' + this.prefs.channel;
    const data = JSON.parse((await this.read('https://api.github.com/repos/'+repo[1]+'/releases?per_page=30',4194304)).toString());
    const item = data.find((r: any) => !r.draft && r.prerelease === (this.prefs.channel === 'preview')
      && r.assets?.some((a: any) => a.name === 'manifest.json'));
    if (!item) throw Error('当前通道暂无发布包');
    return feed+'/releases/download/'+encodeURIComponent(item.tag_name);
  }

  private async check() {
    this.lastCheck = new Date().toISOString();
    this.available = undefined;
    this.received = 0;
    this.source = await this.address();
    const bytes = await this.read(this.source+'/manifest.json',16384);
    const sig = await this.read(this.source+'/manifest.sig',1024);
    const release = verifyManifest(bytes,sig,this.options.modulus);
    if (release.channel !== this.prefs.channel) throw Error('发布通道不一致');
    if (release.sequence <= this.state().highest) return;
    const id = digest(bytes);
    const file = join(this.options.dir,id);
    writeFileSync(file,bytes);
    writeFileSync(file+'.sig',sig);
    this.available = { id, release, ready:false };
  }

  private async download(candidate: Candidate) {
    for (const k of kinds) {
      const component = candidate.release[k];
      const file = join(this.options.dir,component.sha256 + (k==='host'?'.exe':''));
      if (existsSync(file)) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        if (hash.digest('hex') === component.sha256) continue;
      }
      const hash = createHash('sha256');
      let size = 0;
      await pipeline(this.chunks(this.source+'/'+files[k],component.size), async function* (source) {
        for await (const chunk of source) {
          size += chunk.length;
          hash.update(chunk);
          yield chunk;
        }
      },createWriteStream(file+'.part'));
      if (size !== component.size || hash.digest('hex') !== component.sha256) throw Error(files[k]+' 校验失败');
      renameSync(file+'.part',file);
      this.received += size;
    }
    candidate.ready = true;
  }

  private queue(id: string, rollback = false) {
    this.waiting = id;
    const next = () => {
      if (this.abort.signal.aborted || this.waiting !== id) return;
      if (this.tasks || this.busy || this.options.isIndexing?.()) { this.timer = setTimeout(next,1000).unref(); return; }
      this.switching = true;
      this.options.send((rollback ? '@restore:' : '@install:')+id+'\n');
    };
    this.timer = setTimeout(next,1000).unref();
  }

  async action(action: string, value?: unknown) {
    if (this.busy || this.switching || this.waiting) throw Error('有更新正在执行');
    this.busy=true;
    this.error=undefined;
    try {
      if (action === 'settings') {
        const prefs = policy.parse(value);
        writeConfigAtomic(this.settings,JSON.stringify(prefs));
        if (this.prefs.channel !== prefs.channel) this.available=undefined;
        this.prefs=prefs;
        this.schedule();
      } else if (action === 'rollback') {
        const id = hash.parse(value);
        if (!this.state().history.includes(id)) throw Error('请选择保留的版本');
        this.load(id);
        this.queue(id,true);
      } else {
        if (!['check','automatic','download','install'].includes(action)) throw Error('未知更新操作');
        if (action === 'check' || action === 'automatic') await this.check();
        const candidate = this.available;
        if (!candidate && (action === 'install' || action === 'download')) throw Error('请先检查更新');
        if (candidate && (action === 'install' || action === 'download' || (action === 'automatic' && this.prefs.download))) {
          await this.download(candidate);
          if (action === 'install' || (action === 'automatic' && this.prefs.install)) this.queue(candidate.id);
        }
      }
    } catch (e) {
      this.error=errorText(e);
      throw e;
    } finally { this.busy=false; }
    return this.view();
  }
}
