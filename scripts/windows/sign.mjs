// Signing key comes only from the release environment. No private key is included in a package.
import { createPrivateKey, createPublicKey, createHash, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [stage, version, channel, source, sequence] = process.argv.slice(2);
const feed = source === 'disabled' ? '' : source;
if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version) || !['stable','preview'].includes(channel)
    || !Number.isSafeInteger(+sequence) || +sequence <= 0) throw Error('Invalid release');
if (feed && (!/^(?:https:\/\/|http:\/\/127\.0\.0\.1:)[^\s"\\]+$/.test(feed) || new URL(feed).username || new URL(feed).password)) throw Error('Invalid feed');
const key = createPrivateKey(process.env.SYNAPTEX_SIGNING_KEY.replaceAll('\\n','\n'));
const pub = createPublicKey(key);
const jwk = pub.export({format:'jwk'});
if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 3072 || jwk.e !== 'AQAB') throw Error('Use RSA 3072+ with exponent 65537');
function component(file) {
  const bytes = readFileSync(join(stage,file));
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}
const manifest = { product:'Synaptex-win-x64', format:1, version, channel, sequence:+sequence,
  app:component('app.zip'), runtime:component('runtime.zip'), host:component('host.exe') };
const data = Buffer.from(JSON.stringify(manifest));
const digest = createHash('sha256').update(data).digest('hex');
writeFileSync(join(stage,'manifest.json'),data);
writeFileSync(join(stage,'manifest.sig'),sign('sha256',data,key));
writeFileSync(join(stage,'BuildIds.cs'),'static class BuildIds { public const string BaseId="'+digest+
  '", Modulus="'+Buffer.from(jwk.n,'base64url').toString('base64')+'", Feed="'+feed+'"; }');
console.log('Signed',version,channel,sequence,digest);
