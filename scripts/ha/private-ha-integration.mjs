// Disposable Linux/PostgreSQL integration. No production hosts, credentials or HA provider calls.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, openSync, closeSync, readFileSync, writeFileSync, statSync, existsSync, unlinkSync, renameSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.TRLKA_PRIVATE_FIXTURE, 'isolated-ci');
const workspace = resolve('.'), apiSource = join(workspace, 'api-source');
const fixture = join(process.env.RUNNER_TEMP, 'trlka-private-fixture');
const apiRequire = createRequire(join(apiSource, 'apps/api/package.json'));
const tsx = pathToFileURL(join(apiSource,'apps/api/node_modules/tsx/dist/loader.mjs')).href;
const { Pool } = apiRequire('pg');
const pepper = randomBytes(40).toString('hex');
const baseEnv = { ...process.env, NODE_ENV:'test', API_HOST:'127.0.0.1',
  TOKEN_PEPPER:pepper, INTERNAL_SIGNALING_SECRET:randomBytes(40).toString('hex'),
  IP_HASH_SALT:randomBytes(20).toString('hex'), TURNSTILE_SECRET_KEY:'isolated-fixture',
  CAPTCHA_BYPASS_LOCAL:'true', EMAIL_DELIVERY_MODE:'log',
  CHAT_UPLOAD_STORAGE_MAX_BYTES:String(2*1024**3), ALLOWED_ORIGIN:'http://127.0.0.1:1420' };
const children=[], checks=[];let db;
const apiSourceRevision=readFileSync(join(apiSource,'.git/HEAD'),'utf8').trim();assert.match(apiSourceRevision,/^[0-9a-f]{40}$/);
const report={passed:false,scope:'Isolated real API58 + PG16 physical replication + private mirror-before-publication and snapshots; no real SSH provider fencing or full HA chaos',apiSource:apiSourceRevision,productionTraffic:false,checks};
function run(file,args,env=baseEnv,cwd=workspace){ return execFileSync(file,args,{env,cwd,encoding:'utf8',timeout:90000,stdio:['ignore','pipe','pipe']}); }
function start(name,file,args,env=baseEnv,cwd=workspace){ const filePath=join(fixture,name+'.log');const fd=openSync(filePath,'w');try{const child=spawn(file,args,{env,cwd,stdio:['ignore',fd,fd]});child.fixtureLog=filePath;children.push(child);return child;}finally{closeSync(fd);} }
async function healthy(url,child){for(let i=0;i<100;i++){if(child.exitCode!==null){const text=readFileSync(child.fixtureLog,'utf8');throw Error('Isolated process exited: '+(text.match(/Error[^\n]*|ERR_[A-Z_]+|Cannot find[^\n]+/g)??[]).slice(0,8).join('; '));}try{if((await fetch(url+'/health')).ok)return;}catch{}await delay(100);}throw Error('Fixture health timeout');}
function privateCommand(action,port,expectSuccess=true,extra=[]){let out,error;try{out=run('python3',['scripts/ha/private_fixture.py',action,...extra],{...baseEnv,PGHOST:'127.0.0.1',PGPORT:String(port)});}catch(e){error=e;}if(expectSuccess){if(error)throw error;return JSON.parse(out);}assert(error,'Expected private consistency check to refuse missing data');return true;}
function pg(args){return run('runuser',['-u','postgres','--','/usr/lib/postgresql/16/bin/'+args[0],...args.slice(1)]);}
async function request(port,token,path,{method='GET',body,raw,headers={}}={}){
 const r=await fetch(`http://127.0.0.1:${port}${path}`,{method,headers:{authorization:`Bearer ${token}`,...(body?{'content-type':'application/json'}:{}),...headers},body:body?JSON.stringify(body):raw,signal:AbortSignal.timeout(path.endsWith('/complete')?150000:15000)});
 return {status:r.status,headers:r.headers,bytes:Buffer.from(await r.arrayBuffer())};
}
function payload(r){return JSON.parse(r.bytes.toString());}
try{
 const env={...baseEnv,DATABASE_URL:'postgresql://postgres@127.0.0.1:54329/freetalk',API_PORT:'18892',API_PUBLIC_URL:'http://127.0.0.1:18892',CHAT_UPLOAD_STORAGE_DIR:join(fixture,'source'),CHAT_UPLOAD_REQUIRE_MIRROR:'true',CHAT_UPLOAD_MIRROR_REQUEST_DIR:join(fixture,'queue'),CHAT_UPLOAD_MIRROR_RECEIPT_DIR:join(fixture,'mirror-control/receipts')};
 run(process.execPath,['apps/api/dist/migrate.js'],env,apiSource);
 db=new Pool({connectionString:env.DATABASE_URL});
 const hash=value=>createHash('sha256').update(pepper).update('\0').update(value).digest();
 const people={};
 for(const name of ['sender','viewer']){const id=randomUUID(),token=randomBytes(40).toString('base64url');await db.query("INSERT INTO users(id,email,username,display_name,password_hash,email_verified_at,birth_date) VALUES($1,$2,$3,$4,'fixture',now(),'1990-01-01')",[id,`${name}@example.invalid`,'ha_'+name,'HA '+name]);await db.query("INSERT INTO sessions(user_id,access_token_hash,refresh_token_hash,access_expires_at,refresh_expires_at) VALUES($1,$2,$3,now()+interval '2 hours',now()+interval '1 day')",[id,hash(token),hash(randomBytes(40).toString('hex'))]);people[name]={id,token};}
 await db.query("INSERT INTO user_subscriptions(user_id,lifetime,reason) VALUES($1,true,'isolated HA test')",[people.sender.id]);
 const chat=randomUUID();await db.query("INSERT INTO chats(id,type,title,created_by) VALUES($1,'group','Isolated HA',$2)",[chat,people.sender.id]);await db.query("INSERT INTO chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')",[chat,people.sender.id,people.viewer.id]);
 pg(['pg_basebackup','-h','127.0.0.1','-p','54329','-U','postgres','-D','/var/tmp/trlka-private-pg-reserve','-X','stream','-R','--checkpoint=fast','--no-password']);
 pg(['pg_ctl','-D','/var/tmp/trlka-private-pg-reserve','-l','/var/tmp/trlka-private-pg-reserve/server.log','-o','-h 127.0.0.1 -p 54330 -k /var/run/postgresql','-w','start']);
 const source=start('source-api',process.execPath,['--import',tsx,'apps/api/dist/server.js'],env,apiSource);await healthy('http://127.0.0.1:18892',source);
 const CHUNK=8*1024**2, partCount=128,first=Buffer.alloc(CHUNK,0x5a),last=Buffer.alloc(CHUNK,0x6b),size=CHUNK*partCount;
 const created=await request(18892,people.sender.token,`/v1/chats/${chat}/file-uploads`,{method:'POST',body:{filename:'ha-fixture.bin',mime:'application/octet-stream',size}});assert.equal(created.status,201);const upload=payload(created).upload.id;
 const uploadPath=`/v1/chats/${chat}/file-uploads/${upload}`;
 assert.equal((await request(18892,people.sender.token,uploadPath+'?offset=0',{method:'PUT',raw:first,headers:{'content-type':'application/octet-stream'}})).status,200);
 privateCommand('export',54329);const firstState=JSON.parse(readFileSync(join(fixture,'export/private-uploads.json'),'utf8'));assert.equal(firstState.uploads.length,0);assert.equal(firstState.parts.length,0);
 run('rsync',['-a','--delete',join(fixture,'export/'),join(fixture,'standby/')]);privateCommand('import',54330);privateCommand('promotion-check',54330);
 checks.push('Incomplete retryable pending upload is excluded from snapshots and does not block voice promotion gate');
 const replica=new Pool({connectionString:'postgresql://postgres@127.0.0.1:54330/freetalk'});
 await replica.query('SELECT pg_wal_replay_pause()');
 const tinyCreated=await request(18892,people.sender.token,`/v1/chats/${chat}/file-uploads`,{method:'POST',body:{filename:'lag-fixture.bin',size:64}});assert.equal(tinyCreated.status,201);const tiny=payload(tinyCreated).upload.id;
 const tinyPath=`/v1/chats/${chat}/file-uploads/${tiny}`;assert.equal((await request(18892,people.sender.token,tinyPath+'?offset=0',{method:'PUT',raw:Buffer.alloc(64,0x33),headers:{'content-type':'application/octet-stream'}})).status,200);
 const tinyCompletion=request(18892,people.sender.token,tinyPath+'/complete',{method:'POST'});
 for(let i=0;i<100&&!existsSync(join(fixture,'queue',tiny+'.request'));i++)await delay(50);
 privateCommand('mirror-prepare',54329);mkdirSync(join(fixture,'mirror-stage',tiny),{recursive:true});run('rsync',['-a',join(fixture,'export/upload-mirror',tiny)+'/',join(fixture,'mirror-stage',tiny)+'/']);
 privateCommand('mirror-receive',54330,false,[tiny]);
 assert(!existsSync(join(fixture,'mirror-control/receipts',tiny+'.json')));assert.equal((await db.query('SELECT count(*)::int n FROM message_files WHERE storage_key=$1',[tiny])).rows[0].n,0);
 await replica.query('SELECT pg_wal_replay_resume()');privateCommand('mirror-receive',54330,true,[tiny]);const tinyManifest=JSON.parse(readFileSync(join(fixture,'mirror-stage',tiny,'manifest.json'),'utf8'));privateCommand('mirror-ack',54329,true,[tiny,tinyManifest.sha256]);assert.equal((await tinyCompletion).status,201);
 checks.push('Real replica replay paused before upload creation: candidate WAL barrier refuses ACK/publication until committed row replays, then completion succeeds');
 const originalInode=statSync(join(fixture,'source',upload,'0.part')).ino;
 for(let offset=CHUNK;offset<size;offset+=CHUNK)assert.equal((await request(18892,people.sender.token,uploadPath+'?offset='+offset,{method:'PUT',raw:last,headers:{'content-type':'application/octet-stream'}})).status,200);
 assert.equal((await request(18892,people.sender.token,uploadPath+'?offset=0',{method:'PUT',raw:first,headers:{'content-type':'application/octet-stream'}})).status,409);
 assert.equal(statSync(join(fixture,'source',upload,'0.part')).ino,originalInode);
 privateCommand('export',54329);assert.equal(originalInode,statSync(join(fixture,'export/private/chat-uploads',upload,'0.part')).ino);
 const completion=request(18892,people.sender.token,uploadPath+'/complete',{method:'POST'});
 for(let i=0;i<100&&!existsSync(join(fixture,'queue',upload+'.request'));i++)await delay(50);
 assert(existsSync(join(fixture,'queue',upload+'.request')),'API did not request a mirror');
 assert.equal((await db.query('SELECT count(*)::int n FROM message_files WHERE storage_key=$1',[upload])).rows[0].n,0,'File published before reserve proof');
 const healthBegan=Date.now();assert((await fetch('http://127.0.0.1:18892/health')).ok);assert(Date.now()-healthBegan<1000,'Waiting mirror blocked health');
 privateCommand('mirror-prepare',54329);
 mkdirSync(join(fixture,'mirror-stage',upload),{recursive:true});run('rsync',['-a',join(fixture,'export/upload-mirror',upload) + '/',join(fixture,'mirror-stage',upload) + '/']);
 privateCommand('mirror-receive',54330,true,[upload]);
 const mirrorManifest=JSON.parse(readFileSync(join(fixture,'mirror-stage',upload,'manifest.json'),'utf8'));
 const expectedHash=createHash('sha256').update(first);for(let i=1;i<partCount;i++)expectedHash.update(last);assert.equal(mirrorManifest.sha256,expectedHash.digest('hex'));
 assert.equal((await db.query('SELECT count(*)::int n FROM message_files WHERE storage_key=$1',[upload])).rows[0].n,0,'File committed before ACK');
 privateCommand('mirror-ack',54329,true,[upload,mirrorManifest.sha256]);
 const completed=await completion;assert.equal(completed.status,201);const message=payload(completed).message.id;
 checks.push('API waits outside DB row lock; root mirror verifies full bytes and atomically publishes reserve directory before root ACK allows message commit');
 checks.push('Real migration034, valid sessions, Plus upload, committed hard-link inode and repeated-offset rejection');
 // Keep the reserve's original empty snapshot to prove published-file loss is refused.
 for(let i=0;i<100;i++){const q=await replica.query('SELECT received_size,status FROM chat_file_uploads WHERE id=$1',[upload]);if(q.rows[0]?.status==='complete')break;await delay(100);}
 assert.equal((await replica.query('SELECT status FROM chat_file_uploads WHERE id=$1',[upload])).rows[0].status,'complete');await replica.end();
 privateCommand('import',54330);privateCommand('promotion-check',54330);
 checks.push('Published mirrored file remains ready even when the older periodic snapshot contains no such file');
 unlinkSync(join(fixture,'reserve',upload,CHUNK+'.part'));privateCommand('promotion-check',54330,false);
 renameSync(join(fixture,'reserve',upload),join(fixture,'known-broken-copy'));
 privateCommand('mirror-receive',54330,true,[upload]);
 checks.push('A missing published chunk refuses final pre-promotion gate; repaired verified copy restores readiness');
 privateCommand('export',54329);run('rsync',['-a','--delete',join(fixture,'export/'),join(fixture,'standby/')]);privateCommand('import',54330);privateCommand('promotion-check',54330);
 const state=JSON.parse(readFileSync(join(fixture,'private-published.json'),'utf8'));assert.equal(state.parts.filter(p=>p.path.startsWith(upload+'/')).length,partCount);
 const uid=Number(run('id',['-u','freetalk']).trim());
 for(const path of [join(fixture,'reserve'),join(fixture,'reserve',upload)]){const s=statSync(path);assert.equal(s.mode&0o777,0o700);assert.equal(s.uid,uid);}
 for(const part of state.parts){const path=join(fixture,'reserve',part.path),s=statSync(path);assert.equal(s.mode&0o777,0o600);assert.equal(s.uid,uid);assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'),part.sha256);}
 checks.push('Fresh physical-replica snapshot imports all hashes with freetalk ownership,0700 directories and0600 chunks');
 // Promotion is confined to this disposable test PostgreSQL, never a live HA controller/provider.
 pg(['psql','-h','127.0.0.1','-p','54330','-d','freetalk','-Atc','SELECT pg_promote(true,10)']);
 const reserveEnv={...env,DATABASE_URL:'postgresql://postgres@127.0.0.1:54330/freetalk',API_PORT:'18893',API_PUBLIC_URL:'http://127.0.0.1:18893',CHAT_UPLOAD_STORAGE_DIR:join(fixture,'reserve')};
 const restored=start('reserve-api',process.execPath,['--import',tsx,'apps/api/dist/server.js'],reserveEnv,apiSource);await healthy('http://127.0.0.1:18893',restored);
 const startByte=CHUNK-5,endByte=CHUNK+11;const range=await request(18893,people.viewer.token,`/v1/messages/${message}/file`,{headers:{range:`bytes=${startByte}-${endByte}`}});assert.equal(range.status,206);assert.equal(range.headers.get('content-range'),`bytes ${startByte}-${endByte}/${size}`);assert(range.bytes.equals(Buffer.concat([first.subarray(CHUNK-5),last.subarray(0,12)])));
 checks.push('Actual API Range206 download spans the chunk boundary after isolated DB promotion and private-file restore');
 report.passed=true;report.fileBytes=size;report.parts=partCount;report.realPhysicalReplication=true;report.realProviderFencing=false;
}catch(error){report.error=String(error.message);process.exitCode=1;console.error(error);}finally{
 for(const child of children.reverse())child.kill();if(db)await db.end();mkdirSync('output/ha-private-review',{recursive:true});writeFileSync('output/ha-private-review/ha-integration-report.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}
