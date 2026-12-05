from pathlib import Path
from hashlib import sha256
import gzip,json,subprocess,sys,tarfile
ROOT=Path('.')
BASE,METADATA,OUT=map(Path,sys.argv[1:])
OUT.mkdir(exist_ok=False)
payload=OUT/'payload';(payload/'dist').mkdir(parents=True)
before=json.loads(METADATA.read_bytes())['sha256']
changed=['dist/server.js','dist/server.js.map','dist/account-deletion.js','dist/account-deletion.js.map','package.json','package-lock.json']
for name in changed[:4]:(payload/name).write_bytes((ROOT/'apps/api'/name).read_bytes())
package=json.loads((BASE/'package.json').read_bytes());package['version']='0.4.0-beta.59'
lock=json.loads((BASE/'package-lock.json').read_bytes());lock['version']=lock['packages']['']['version']='0.4.0-beta.59'
for name,value in [('package.json',package),('package-lock.json',lock)]:
 (payload/name).write_text(json.dumps(value,ensure_ascii=False,indent=2)+'\n',encoding='utf8',newline='\n')
for name,expected in before.items():
 if name in changed:continue
 actual=(ROOT/'apps/api'/name) if name.startswith('dist/') else BASE/name
 assert sha256(actual.read_bytes()).hexdigest()==expected,name
after=dict(before);after.update({name:sha256((payload/name).read_bytes()).hexdigest() for name in changed})
assert len(after)==155 and len(before)==153
metadata={'version':'0.4.0-beta.59','baselineVersion':'0.4.0-beta.58','source':subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip(),
 'baselineSource':'8d5a3acc51328da7a0fa8abc44a8d5847c319e05','changedFiles':changed,'beforeSHA256':before,'afterSHA256':after,
 'migrationsChanged':False,'dependenciesChanged':False,'environmentChanged':False,'runtimeWs':'8.23.1'}
(OUT/'metadata.json').write_text(json.dumps(metadata,indent=2)+'\n',encoding='utf8')
archive=OUT/'freetalk-api59-account-deletion.patch.tar.gz'
with archive.open('xb') as raw:
 with gzip.GzipFile(filename='',mode='wb',fileobj=raw,mtime=0) as compressed:
  with tarfile.open(fileobj=compressed,mode='w',format=tarfile.PAX_FORMAT) as tar:
   for name in sorted(changed):
    path=payload/name;info=tar.gettarinfo(str(path),name);info.uid=info.gid=info.mtime=0;info.uname=info.gname='root';info.mode=0o644
    with path.open('rb') as source:tar.addfile(info,source)
print(json.dumps({'archive':str(archive),'bytes':archive.stat().st_size,'sha256':sha256(archive.read_bytes()).hexdigest(),'source':metadata['source'],'changedFiles':changed,'unchangedBaselineFiles':149}))
