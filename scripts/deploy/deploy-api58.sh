#!/usr/bin/env bash
# Prepared only. API56/57 -> API58, private storage remains disabled, signaling stays running.
set -Eeuo pipefail
umask 077
exec 9>/run/lock/trlka-api-deployment.lock
flock -n 9 || { echo 'Another API deployment is running' >&2; exit 1; }
archive=${1:?archive required}
archive_sha=${2:?archive SHA256 required}
baseline=${3:?fresh baseline JSON required}
metadata=${4:?artifact metadata JSON required}
script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
test -f "$script_dir/api58_database_access.py"
mode=${5:---check}
test "$mode" = --check || test "$mode" = --apply
stamp=$(date -u +%Y%m%dT%H%M%SZ)
current=/opt/freetalk/api
stage="/opt/freetalk/api-stage-58-${stamp}"
rollback="/opt/freetalk/api-rollback-58-${stamp}"
failed="/opt/freetalk/api-failed-58-${stamp}"
stopped=false
finished=false

check_baseline() {
  python3 - "$baseline" "$script_dir" <<'PY'
from pathlib import Path
from hashlib import sha256
import json,subprocess,sys
sys.path.insert(0,sys.argv[2])
from api58_database_access import checked_role
before=json.loads(Path(sys.argv[1]).read_bytes());root=Path('/opt/freetalk/api')
database_role=checked_role(before['apiDatabaseRole'])
assert subprocess.check_output(['runuser','-u','postgres','--','psql','-XAtq','-d','freetalk','-c',"SELECT count(*) FROM pg_roles WHERE rolname='%s' AND rolcanlogin AND NOT rolsuper"%database_role]).strip()==b'1','Expected an existing non-superuser application role'
assert before['role']=='primary' and before['version'] in ['0.4.0-beta.56','0.4.0-beta.57']
assert Path('/etc/trlka-ha/role').read_text().strip()=='primary'
assert json.loads((root/'package.json').read_bytes())['version']==before['version']
assert subprocess.check_output(['runuser','-u','postgres','--','psql','-d','freetalk','-Atc','SELECT pg_is_in_recovery()']).strip()==b'f'
assert before['schema'] in ['033_apple_voip_push','034_subscriptions_and_file_uploads']
assert subprocess.check_output(['runuser','-u','postgres','--','psql','-d','freetalk','-Atc','SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1']).decode().strip()==before['schema']
if before['schema']=='034_subscriptions_and_file_uploads':
    ready=subprocess.check_output(['runuser','-u','postgres','--','psql','-d','freetalk','-Atc',"SELECT to_regclass('subscription_grant_batches') IS NOT NULL AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name='user_subscriptions' AND column_name='lifetime' AND data_type='boolean') AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name='subscription_audit' AND column_name='lifetime' AND data_type='boolean') AND NOT EXISTS(SELECT 1 FROM message_files WHERE storage_key IS NOT NULL)"]).strip()
    assert ready==b't','Prior additive migration is not compatible with this retry'
for name,digest in before['sha256'].items():
    path=root/name
    assert (sha256(path.read_bytes()).hexdigest() if path.is_file() else None)==digest,f'Live source changed: {name}'
for service in ['api','signaling']:
    assert sha256(Path(f'/etc/freetalk/{service}.env').read_bytes()).hexdigest()==before[service+'EnvironmentSHA256']
    assert int(subprocess.check_output(['systemctl','show','--property=MainPID','--value',f'freetalk-{service}']))==before[service+'PID']
unit=Path(subprocess.check_output(['systemctl','show','--property=FragmentPath','--value','freetalk-api'],text=True).strip())
assert sha256(unit.read_bytes()).hexdigest()==before['apiUnitSHA256']
process_environment=Path(f"/proc/{before['apiPID']}/environ").read_bytes().split(b'\0')
assert not any(item.startswith(b'CHAT_UPLOAD_STORAGE_DIR=') and item.split(b'=',1)[1] for item in process_environment),'First rollout must keep private uploads disabled until HA storage is configured'
for line in Path('/etc/freetalk/api.env').read_text().splitlines():
    key,separator,value=line.partition('=')
    if separator and key.strip() in ['CHAT_UPLOAD_STORAGE_DIR','export CHAT_UPLOAD_STORAGE_DIR']:
        assert not value.strip().strip('\"\''),'Storage must also be disabled in the service environment file'
PY
}

restore_on_error() {
  code=$?
  trap - ERR
  if [[ "$stopped" == true && "$finished" == false ]]; then
    systemctl stop freetalk-api || true
    if [[ -d "$rollback" ]]; then
      if [[ -d "$current" ]]; then mv "$current" "$failed"; fi
      mv "$rollback" "$current"
    fi
    # Migration034 is additive; first rollout cannot have created disk-backed files.
    systemctl start freetalk-api
    restored=false
    expected_version=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$baseline")
    for _ in $(seq 1 20); do
      if curl -fsS --connect-timeout 1 --max-time 1 http://127.0.0.1:8790/health | grep -Fq "\"version\":\"${expected_version}\""; then restored=true; break; fi
      sleep 0.5
    done
    if [[ "$restored" != true ]]; then echo 'CRITICAL: rollback health was not confirmed; manual recovery required' >&2; fi
    echo 'API58 failed; previous API restored. Do not roll back user data.' >&2
  else
    echo 'API58 preflight/staging failed; live API was not swapped.' >&2
  fi
  exit "$code"
}
trap restore_on_error ERR

test -f "$archive"
test "$(sha256sum "$archive" | cut -d' ' -f1)" = "$archive_sha"
python3 /usr/local/lib/trlka-ha/primary_guard.py
check_baseline
/opt/node-v22/bin/node /root/trlka-ha/check-active-rooms.mjs --require-empty
python3 - "$archive" "$metadata" <<'PY'
from pathlib import PurePosixPath,Path
from hashlib import sha256
import json,sys,tarfile
metadata=json.loads(Path(sys.argv[2]).read_bytes())
assert metadata['version']=='0.4.0-beta.58' and metadata['runtimeWs']=='8.23.1'
assert metadata['requiresMigration']=='034_subscriptions_and_file_uploads'
with tarfile.open(sys.argv[1],'r:gz') as archive:
    files={}
    for entry in archive.getmembers():
        path=PurePosixPath(entry.name)
        assert not path.is_absolute() and '..' not in path.parts
        assert entry.isfile() or entry.isdir(),'Links/special files are forbidden'
        assert path.parts and path.parts[0] in {'dist','migrations','vendor','package.json','package-lock.json'}
        if entry.isfile():
            assert entry.name not in files,'Duplicate archive member'
            files[entry.name]=entry
    assert set(files)==set(metadata['sha256']),'Archive/metadata file set differs'
    for name,entry in files.items():
        digest=sha256()
        with archive.extractfile(entry) as source:
            for block in iter(lambda:source.read(1024*1024),b''):digest.update(block)
        assert digest.hexdigest()==metadata['sha256'][name],name
PY
if [[ "$mode" == --check ]]; then
  echo 'API58_BASELINE_AND_ARCHIVE_CHECKED; no server mutation performed'
  exit 0
fi

test ! -e "$stage"
test ! -e "$rollback"
test ! -e "$failed"
install -d "$stage"
tar -xzf "$archive" -C "$stage"
find "$stage" -type d -exec chmod 0755 {} +
find "$stage" -type f -exec chmod 0644 {} +
(cd "$stage" && PATH="/opt/node-v22/bin:$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
python3 - "$stage" "$metadata" "$current" <<'PY'
from pathlib import Path
from hashlib import sha256
import json,sys
stage=Path(sys.argv[1]);metadata=json.loads(Path(sys.argv[2]).read_bytes());current=Path(sys.argv[3])
assert json.loads((stage/'package.json').read_bytes())['version']=='0.4.0-beta.58'
for name,digest in metadata['sha256'].items(): assert sha256((stage/name).read_bytes()).hexdigest()==digest,name
old=json.loads((current/'package.json').read_bytes());new=json.loads((stage/'package.json').read_bytes())
assert old['dependencies']==new['dependencies']
assert new['overrides']==dict(old.get('overrides',{}),ws='8.23.1')
assert (stage/'node_modules/@freetalk/config').resolve()==stage/'vendor/config'
assert (stage/'node_modules/@freetalk/protocol').resolve()==stage/'vendor/protocol'
for name in ['call-room-access','call-invitation-state','apple-voip','apple-voip-provider']:
    assert (stage/f'dist/{name}.js').read_bytes()==(current/f'dist/{name}.js').read_bytes(),name
old_migrations={file.name:sha256(file.read_bytes()).hexdigest() for file in (current/'migrations').glob('*.sql')}
new_migrations={file.name:sha256(file.read_bytes()).hexdigest() for file in (stage/'migrations').glob('*.sql')}
assert all(new_migrations[name]==digest for name,digest in old_migrations.items())
assert set(new_migrations)-set(old_migrations)=={'034_subscriptions_and_file_uploads.sql'}
assert json.loads((stage/'node_modules/ws/package.json').read_bytes())['version']=='8.23.1'
PY
chown -R freetalk:freetalk "$stage"
find "$stage" -type d -exec chmod 0755 {} +
find "$stage" -type f -exec chmod 0644 {} +
for name in server social-routes chat-file-uploads chat-file-storage file-download-tickets subscriptions call-room-access; do
  /opt/node-v22/bin/node --check "$stage/dist/$name.js"
done
# A consistent backup is retained; it is never automatically restored over newer user messages.
runuser -u postgres -- pg_dump -Fc -d freetalk > "/root/trlka-ha/api58-before-${stamp}.dump"
python3 /usr/local/lib/trlka-ha/primary_guard.py
check_baseline
/opt/node-v22/bin/node /root/trlka-ha/check-active-rooms.mjs --require-empty
stopped=true
systemctl stop freetalk-api
python3 - "$stage/migrations/034_subscriptions_and_file_uploads.sql" "$baseline" "$script_dir" <<'PY'
from pathlib import Path
import json,subprocess,sys
sys.path.insert(0,sys.argv[3])
from api58_database_access import grant_sql
database_role=json.loads(Path(sys.argv[2]).read_bytes())['apiDatabaseRole']
sql=Path(sys.argv[1]).read_text().strip()
assert sql.startswith('BEGIN;') and sql.endswith('COMMIT;')
grants=grant_sql(database_role)
sql="SET lock_timeout='5s'; SET statement_timeout='60s';\n"+sql[:-len('COMMIT;')]+grants+"INSERT INTO schema_migrations(name) VALUES('034_subscriptions_and_file_uploads');\nCOMMIT;\n"
current=subprocess.check_output(['runuser','-u','postgres','--','psql','-d','freetalk','-Atc','SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1']).strip()
if current==b'033_apple_voip_push':
    subprocess.run(['runuser','-u','postgres','--','psql','-X','-v','ON_ERROR_STOP=1','-d','freetalk'],input=sql,text=True,check=True,timeout=90)
else:
    assert current==b'034_subscriptions_and_file_uploads','Migration changed during deployment'
    subprocess.run(['runuser','-u','postgres','--','psql','-X','-v','ON_ERROR_STOP=1','-d','freetalk'],input="BEGIN;SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';\n"+grants+'COMMIT;\n',text=True,check=True,timeout=90)
PY
mv "$current" "$rollback"
mv "$stage" "$current"
systemctl start freetalk-api
healthy=false
for _ in $(seq 1 20); do
  if curl -fsS --connect-timeout 1 --max-time 1 http://127.0.0.1:8790/health | grep -Fq '"version":"0.4.0-beta.58"'; then healthy=true; break; fi
  sleep 0.5
done
test "$healthy" = true
test "$(curl -sS --connect-timeout 1 --max-time 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:8790/v1/me/subscription)" = 401
python3 "$script_dir/api58_database_access.py" check "$(systemctl show --property=MainPID --value freetalk-api)" "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["apiDatabaseRole"])' "$baseline")"
python3 - "$baseline" <<'PY'
from pathlib import Path
from hashlib import sha256
import json,subprocess,sys
before=json.loads(Path(sys.argv[1]).read_bytes())
api_pid=int(subprocess.check_output(['systemctl','show','--property=MainPID','--value','freetalk-api']))
process_environment=Path(f'/proc/{api_pid}/environ').read_bytes().split(b'\0')
assert not any(item.startswith(b'CHAT_UPLOAD_STORAGE_DIR=') and item.split(b'=',1)[1] for item in process_environment),'First rollout unexpectedly enabled private uploads at runtime'
for service in ['api','signaling']:
    assert sha256(Path(f'/etc/freetalk/{service}.env').read_bytes()).hexdigest()==before[service+'EnvironmentSHA256']
assert int(subprocess.check_output(['systemctl','show','--property=MainPID','--value','freetalk-signaling']))==before['signalingPID']
assert subprocess.check_output(['runuser','-u','postgres','--','psql','-d','freetalk','-Atc','SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1']).strip()==b'034_subscriptions_and_file_uploads'
assert subprocess.check_output(['runuser','-u','postgres','--','psql','-d','freetalk','-Atc','SELECT count(*) FROM message_files WHERE storage_key IS NOT NULL']).strip()==b'0'
PY
finished=true
trap - ERR
printf 'API58_DEPLOYED storage=disabled checkout=disabled rollback=%s\n' "$rollback"
