"""Guarded file-aware API58 ->59 only. No schema/dependency/env/unit/HA changes."""
from pathlib import Path
from hashlib import sha256
import fcntl,json,os,subprocess,sys,tarfile,time,urllib.request,uuid
CURRENT=Path('/opt/freetalk/api')
CHANGED={'dist/server.js','dist/server.js.map','dist/account-deletion.js','dist/account-deletion.js.map','package.json','package-lock.json'}
STORAGE=['CHAT_UPLOAD_STORAGE_DIR','CHAT_UPLOAD_STORAGE_MAX_BYTES','CHAT_UPLOAD_REQUIRE_MIRROR','CHAT_UPLOAD_MIRROR_REQUEST_DIR','CHAT_UPLOAD_MIRROR_RECEIPT_DIR']
def need(ok,text):
 if not ok:raise RuntimeError(text)
def cmd(args,timeout=15):return subprocess.check_output(args,text=True,timeout=timeout).strip()
def digest(path):return sha256(Path(path).read_bytes()).hexdigest()
def health(port):return json.load(urllib.request.urlopen(f'http://127.0.0.1:{port}/health',timeout=2))['version']
def pid(service):return int(cmd(['systemctl','show','--property=MainPID','--value',service]))
def sql(text):return cmd(['runuser','-u','postgres','--','psql','-XAtq','-v','ON_ERROR_STOP=1','-d','freetalk','-c',text])
def role():
 need(os.geteuid()==0 and Path('/etc/trlka-ha/role').read_text().strip()=='primary','Primary root required')
 need(sql('SELECT pg_is_in_recovery()')=='f','Primary DB required')
 subprocess.run(['python3','/usr/local/lib/trlka-ha/primary_guard.py'],check=True,timeout=10)
def rooms():subprocess.run(['/opt/node-v22/bin/node','/root/trlka-ha/check-active-rooms.mjs','--require-empty'],check=True,timeout=10)
def storage_hash(api_pid):
 environment=dict(x.split(b'=',1) for x in Path(f'/proc/{api_pid}/environ').read_bytes().split(b'\0') if b'=' in x)
 return sha256(json.dumps({key:environment.get(key.encode(),b'').decode() for key in STORAGE},sort_keys=True).encode()).hexdigest()
def files(root,expected):
 need(not root.is_symlink() and not (root/'dist').is_symlink(),'Unexpected source directory link')
 for name,value in expected.items():
  path=root/name;need(path.is_file() and not path.is_symlink() and digest(path)==value,'Compiled source differs: '+name)
def capture(meta):
 role();need(health(8790)=='0.4.0-beta.58' and health(8787)=='0.1.22','Healthy API58 and signaling22 required')
 need(sql('SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1')=='034_subscriptions_and_file_uploads','Schema changed')
 need(all(not os.path.lexists(CURRENT/name) for name in CHANGED-set(meta['beforeSHA256'])),'Unexpected pre-existing new helper path/link')
 files(CURRENT,meta['beforeSHA256'])
 return {'version':1,'apiPID':pid('freetalk-api'),'signalingPID':pid('freetalk-signaling'),
  'apiEnv':digest('/etc/freetalk/api.env'),'signalingEnv':digest('/etc/freetalk/signaling.env'),
  'apiUnit':sha256(subprocess.check_output(['systemctl','cat','freetalk-api'])).hexdigest(),
  'signalingUnit':sha256(subprocess.check_output(['systemctl','cat','freetalk-signaling'])).hexdigest(),
  'caddy':digest('/etc/caddy/Caddyfile'),'signalingBundle':digest('/opt/freetalk/server.bundle.mjs'),
  'globalGuard':digest('/root/trlka-ha/check-active-rooms.mjs'),'storageEnvironment':storage_hash(pid('freetalk-api'))}
def archive_check(archive,expected_sha,meta):
 need(meta['version']=='0.4.0-beta.59' and meta['baselineVersion']=='0.4.0-beta.58','Wrong patch version')
 need(set(meta['changedFiles'])==CHANGED and len(meta['beforeSHA256'])==153 and len(meta['afterSHA256'])==155,'Unexpected file set')
 need(all(meta['afterSHA256'][name]==value for name,value in meta['beforeSHA256'].items() if name not in CHANGED),'Protected code/migration/storage blob changed')
 need(all(not os.path.lexists(CURRENT/name) for name in CHANGED-set(meta['beforeSHA256'])),'Unexpected pre-existing new helper path/link')
 need(digest(archive)==expected_sha,'Patch archive hash mismatch')
 with tarfile.open(archive,'r:gz') as tar:
  members=tar.getmembers();need(len(members)==6 and {m.name for m in members}==CHANGED,'Unexpected archive members')
  for member in members:
   need(member.isfile() and member.size<=1024*1024 and member.mode==0o644,'Unsafe archive member')
   need(sha256(tar.extractfile(member).read()).hexdigest()==meta['afterSHA256'][member.name],'Patch entry differs')
  old=json.loads((CURRENT/'package.json').read_bytes());new=json.load(tar.extractfile('package.json'))
  need(old['version']=='0.4.0-beta.58' and new['version']=='0.4.0-beta.59','Wrong package version')
  old['version']=new['version'];need(old==new,'Dependency or package settings changed')
  old=json.loads((CURRENT/'package-lock.json').read_bytes());new=json.load(tar.extractfile('package-lock.json'))
  old['version']=old['packages']['']['version']='0.4.0-beta.59';need(old==new,'Dependency lock changed')
def wait(version):
 for _ in range(30):
  try:
   if health(8790)==version:return True
  except Exception:pass
  time.sleep(0.5)
 return False
def acquire(path):
 file=Path(path).open('a');deadline=time.monotonic()+30
 while True:
  try:fcntl.flock(file,fcntl.LOCK_EX|fcntl.LOCK_NB);return file
  except BlockingIOError:
   if time.monotonic()>=deadline:file.close();raise RuntimeError('Deployment/export lock unavailable within30seconds')
   time.sleep(0.25)
def main():
 mode=sys.argv[1]
 need(mode in ['baseline','check','apply'],'Expected baseline/check/apply')
 if mode=='baseline':
  meta=json.loads(Path(sys.argv[2]).read_bytes());state=capture(meta);rooms()
  out=Path(sys.argv[3]);descriptor=os.open(out,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
  with os.fdopen(descriptor,'w') as stream:json.dump(state,stream);stream.write('\n')
  print('API59_FRESH_BASELINE_CAPTURED');return
 archive,expected_sha,metadata,baseline=map(str,sys.argv[2:])
 meta=json.loads(Path(metadata).read_bytes());before=json.loads(Path(baseline).read_bytes())
 # Same global -> export lock order as the static release controller. Hold through rollback.
 with acquire('/run/lock/trlka-api-deployment.lock'),acquire('/run/lock/trlka-ha-export.lock'):
  archive_check(archive,expected_sha,meta);need(capture(meta)==before,'Fresh baseline changed');rooms()
  if mode=='check':print('API59_PATCH_AND_BASELINE_CHECKED no live code changed');return
  suffix=time.strftime('%Y%m%dT%H%M%SZ',time.gmtime())+'-'+uuid.uuid4().hex[:6]
  stage=Path('/opt/freetalk/api-stage-59-'+suffix);rollback=Path('/opt/freetalk/api-rollback-59-'+suffix);failed=Path('/opt/freetalk/api-failed-59-'+suffix)
  for path in [stage,rollback,failed]:need(path.parent==CURRENT.parent and not os.path.lexists(path),'Unsafe/existing staging target')
  subprocess.run(['cp','-a','--reflink=auto','--',str(CURRENT),str(stage)],check=True,timeout=90)
  need(not (stage/'dist').is_symlink(),'Staged dist is a link')
  with tarfile.open(archive,'r:gz') as tar:
   for member in tar.getmembers():
    target=stage/member.name;info=(CURRENT/'package.json').stat()
    with target.open('wb') as output:output.write(tar.extractfile(member).read())
    os.chmod(target,0o644);os.chown(target,info.st_uid,info.st_gid)
  files(stage,meta['afterSHA256'])
  for name in ['dist/server.js','dist/account-deletion.js']:subprocess.run(['/opt/node-v22/bin/node','--check',str(stage/name)],check=True,timeout=10)
  need(capture(meta)==before,'Baseline changed during staging');rooms()
  stopped=False
  try:
   stopped=True;subprocess.run(['systemctl','stop','freetalk-api'],check=True,timeout=30)
   os.rename(CURRENT,rollback);os.rename(stage,CURRENT)
   subprocess.run(['systemctl','start','freetalk-api'],check=True,timeout=30);need(wait('0.4.0-beta.59'),'API59 health not confirmed')
   files(CURRENT,meta['afterSHA256'])
   need(pid('freetalk-signaling')==before['signalingPID'] and health(8787)=='0.1.22','Signaling changed')
   for path,key in [('/etc/freetalk/api.env','apiEnv'),('/etc/freetalk/signaling.env','signalingEnv'),('/etc/caddy/Caddyfile','caddy'),('/opt/freetalk/server.bundle.mjs','signalingBundle'),('/root/trlka-ha/check-active-rooms.mjs','globalGuard')]:need(digest(path)==before[key],'Protected configuration changed')
   for service,key in [('freetalk-api','apiUnit'),('freetalk-signaling','signalingUnit')]:need(sha256(subprocess.check_output(['systemctl','cat',service])).hexdigest()==before[key],'Service unit changed')
   need(storage_hash(pid('freetalk-api'))==before['storageEnvironment'],'Storage runtime settings changed')
   need(sql('SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1')=='034_subscriptions_and_file_uploads','Schema changed')
   result={'apiVersion':health(8790),'signalingVersion':health(8787),'changedFiles':6,'schemaUnchanged':True,'configurationAndStorageUnchanged':True,'rollback':str(rollback)}
   proof=Path('/root/trlka-ha/release239/api59-installed-proof.json');proof.write_text(json.dumps(result)+'\n');proof.chmod(0o600)
   print(json.dumps(result))
  except BaseException:
   if stopped:
    subprocess.run(['systemctl','stop','freetalk-api'],check=True,timeout=30)
    if rollback.exists():
     if CURRENT.exists():os.rename(CURRENT,failed)
     os.rename(rollback,CURRENT)
    subprocess.run(['systemctl','start','freetalk-api'],check=True,timeout=30)
    need(wait('0.4.0-beta.58'),'CRITICAL file-awareAPI58 rollback health not confirmed')
    print('API59_FAILED restored file-aware API58 health; all database/private files preserved',file=sys.stderr)
   raise
if __name__=='__main__':
 try:main()
 except Exception as error:print(type(error).__name__+': '+str(error),file=sys.stderr);sys.exit(1)
