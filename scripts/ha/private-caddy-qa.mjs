// Isolated loopback Caddy logging checks using checksum-verified official binaries.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(process.platform,'linux');
const root=join(process.env.RUNNER_TEMP,'trlka-private-caddy');mkdirSync(root,{recursive:true});
const output='output/ha-private-review/caddy-report.json';mkdirSync('output/ha-private-review',{recursive:true});
const report={passed:false,productionChanges:false,versions:[]};
const key='11111111-1111-4111-8111-111111111111';
let child;
try{
 execFileSync('python3',['scripts/ha/prepare_private_caddy_patch.py','scripts/ha/fixtures/production-baseline',join(root,'patched')]);
 for(const [version,role] of [['2.11.7','reserve'],['2.11.9','primary']]){
  const directory=join(root,version);mkdirSync(directory);
  const filename=`caddy_${version}_linux_amd64.tar.gz`,base=`https://github.com/caddyserver/caddy/releases/download/v${version}/`;
  const [archive,checksums]=await Promise.all([fetch(base+filename).then(async r=>{assert(r.ok);return Buffer.from(await r.arrayBuffer());}),fetch(base+`caddy_${version}_checksums.txt`).then(async r=>{assert(r.ok);return r.text();})]);
  const expected=checksums.split('\n').find(line=>line.trim().endsWith(filename))?.trim().split(/\s+/)[0];assert(expected);
  const algorithm=expected.length===128?'sha512':'sha256';assert([64,128].includes(expected.length));
  assert.equal(createHash(algorithm).update(archive).digest('hex'),expected);
  const archivePath=join(directory,filename);writeFileSync(archivePath,archive);execFileSync('tar',['-xzf',archivePath,'-C',directory,'caddy']);
  const binary=join(directory,'caddy');assert(execFileSync(binary,['version'],{encoding:'utf8'}).startsWith('v'+version));
  const empty=join(directory,'unrelated-import.caddy');writeFileSync(empty,'# Isolated empty stand-in for unrelated Golosom import\n');
  const full=readFileSync(join(root,'patched','Caddyfile-'+role),'utf8').replace('import /etc/caddy/golosom.caddy','import '+empty);
  const fullPath=join(directory,'full.Caddyfile');writeFileSync(fullPath,full);execFileSync(binary,['adapt','--config',fullPath,'--adapter','caddyfile'],{stdio:['ignore','pipe','pipe']});
  const config=join(directory,'logging.Caddyfile');writeFileSync(config,`{\n admin off\n auto_https off\n}\nhttp://127.0.0.1:18894 {\n @trlka_private_download path_regexp ^/(?:api/)?v1/messages/[A-Fa-f0-9-]{36}/file$\n log_skip @trlka_private_download\n log {\n output stdout\n format json\n }\n respond "fixture"\n}\n`);
  const logPath=join(directory,'caddy.log'),fd=openSync(logPath,'w');child=spawn(binary,['run','--config',config],{stdio:['ignore',fd,fd]});closeSync(fd);
  let ready=false;for(let i=0;i<50;i++){try{if((await fetch('http://127.0.0.1:18894/ordinary?visible=fixture')).ok){ready=true;break;}}catch{}await delay(100);}assert(ready);
  for(const prefix of ['/api','']){const r=await fetch(`http://127.0.0.1:18894${prefix}/v1/messages/${key}/file?download=FAKE_TICKET_SECRET&range=visible`);assert.equal(r.status,200);await r.arrayBuffer();}
  await delay(250);const exited=once(child,'exit');child.kill('SIGTERM');await exited;child=undefined;
  const log=readFileSync(logPath,'utf8');assert(!log.includes('FAKE_TICKET_SECRET'));assert(log.includes('/ordinary?visible=fixture'));
  report.versions.push({version,officialChecksumAlgorithm:algorithm,officialChecksum:expected,archiveSHA256:createHash('sha256').update(archive).digest('hex'),fullCapturedConfigurationAdapted:true,unrelatedImportReplacedOnlyInFixture:true,scopedDownloadLogSuppressed:true,ordinaryAccessLogPreserved:true});
 }
 report.passed=true;
}catch(error){report.error=String(error.message);process.exitCode=1;console.error(error);}finally{if(child)child.kill('SIGTERM');writeFileSync(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));}
