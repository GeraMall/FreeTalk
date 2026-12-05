#!/usr/bin/env bash
# API58 must be healthy first. No environment, Caddy, TURN or role changes.
set -Eeuo pipefail
umask 077
artifact=${1:?bundle required}
metadata=${2:?artifact metadata required}
baseline=${3:?fresh signaling21 baseline required}
mode=${4:---check}
test "$mode" = --check || test "$mode" = --apply
exec 9>/run/lock/trlka-api-deployment.lock
flock -n 9 || { echo 'Another API/signaling deployment is running' >&2; exit 1; }
current=/opt/freetalk/server.bundle.mjs
stamp=$(date -u +%Y%m%dT%H%M%SZ)
stage="/opt/freetalk/server.bundle.stage-22-${stamp}.mjs"
rollback="/opt/freetalk/server.bundle.rollback-22-${stamp}.mjs"
stopped=false
finished=false
api_pid=$(systemctl show --property=MainPID --value freetalk-api)

guard() {
  python3 /usr/local/lib/trlka-ha/primary_guard.py
  python3 - "$baseline" "$api_pid" <<'PY'
from pathlib import Path
from hashlib import sha256
import json,subprocess,sys,urllib.request
before=json.loads(Path(sys.argv[1]).read_bytes())
assert Path('/etc/trlka-ha/role').read_text().strip()==before['role']=='primary'
path=Path('/opt/freetalk/server.bundle.mjs')
assert path.is_file() and not path.is_symlink()
assert sha256(path.read_bytes()).hexdigest()==before['bundleSHA256']
assert int(subprocess.check_output(['systemctl','show','--property=MainPID','--value','freetalk-signaling']))==before['signalingPID']
assert subprocess.check_output(['systemctl','show','--property=MainPID','--value','freetalk-api']).decode().strip()==sys.argv[2]
for service in ['signaling','api']:
    assert sha256(Path(f'/etc/freetalk/{service}.env').read_bytes()).hexdigest()==before[service+'EnvironmentSHA256']
assert sha256(subprocess.check_output(['systemctl','cat','freetalk-signaling'])).hexdigest()==before['effectiveUnitSHA256']
assert sha256(Path('/etc/caddy/Caddyfile').read_bytes()).hexdigest()==before['caddySHA256']
environment={}
for entry in Path(f"/proc/{before['signalingPID']}/environ").read_bytes().split(b'\0'):
    if b'=' in entry:
        key,value=entry.split(b'=',1);environment[key.decode()]=value.decode()
selected={name:environment.get(name) for name in before['protectedEnvironmentNames']}
assert sha256(json.dumps(selected,sort_keys=True,separators=(',',':')).encode()).hexdigest()==before['protectedEnvironmentSHA256']
assert json.load(urllib.request.urlopen('http://127.0.0.1:8790/health',timeout=2))['version']=='0.4.0-beta.58','Install healthy API58 before signaling22'
assert json.load(urllib.request.urlopen('http://127.0.0.1:8787/health',timeout=2))['version']=='0.1.21'
PY
  /opt/node-v22/bin/node /root/trlka-ha/check-active-rooms.mjs --require-empty
}

restore() {
  status=$?
  trap - ERR
  if [[ "$stopped" == true && "$finished" == false ]]; then
    systemctl stop freetalk-signaling || true
    if [[ -f "$rollback" ]]; then install -o freetalk -g freetalk -m 0644 "$rollback" "$current"; fi
    systemctl start freetalk-signaling
    restored=false
    for _ in $(seq 1 20); do
      if curl -fsS --connect-timeout 1 --max-time 1 http://127.0.0.1:8787/health | grep -Fq '"version":"0.1.21"'; then restored=true; break; fi
      sleep 0.5
    done
    if [[ "$restored" != true ]]; then echo 'CRITICAL: signaling rollback health not confirmed' >&2; fi
    echo 'Signaling22 failed; old bundle restored without environment/Caddy changes' >&2
  else
    echo 'Signaling22 guard/staging failed; live service was not replaced' >&2
  fi
  exit "$status"
}
trap restore ERR

python3 - "$artifact" "$metadata" "$baseline" <<'PY'
from pathlib import Path
from hashlib import sha256
import json,sys
path=Path(sys.argv[1]);metadata=json.loads(Path(sys.argv[2]).read_bytes());before=json.loads(Path(sys.argv[3]).read_bytes())
assert path.is_file() and not path.is_symlink()
assert metadata['version']=='0.1.22' and metadata['wsVersion']=='8.23.1'
assert metadata['wholeLiveBundleReproduced'] is True
assert metadata['baselineBundleSha256']==before['bundleSHA256']=='4c6228c683ede9be8226f6e20f724080bc4b335bae58a394ff42f8946179f54b'
assert metadata['bytes']==path.stat().st_size
assert sha256(path.read_bytes()).hexdigest()==metadata['sha256']
assert set(metadata['environmentNames']).issubset(set(before['protectedEnvironmentNames']))
PY
guard
if [[ "$mode" == --check ]]; then echo 'SIGNALING22_CHECKED; no code/config/data changed'; exit 0; fi
test ! -e "$stage"
test ! -e "$rollback"
install -o freetalk -g freetalk -m 0644 "$artifact" "$stage"
/opt/node-v22/bin/node --check "$stage"
install -o root -g root -m 0600 "$current" "$rollback"
guard
stopped=true
systemctl stop freetalk-signaling
mv "$stage" "$current"
systemctl start freetalk-signaling
healthy=false
for _ in $(seq 1 20); do
  if curl -fsS --connect-timeout 1 --max-time 1 http://127.0.0.1:8787/health | grep -Fq '"version":"0.1.22"'; then healthy=true; break; fi
  sleep 0.5
done
test "$healthy" = true
python3 - "$baseline" "$api_pid" "$metadata" <<'PY'
from pathlib import Path
from hashlib import sha256
import json,subprocess,sys
before=json.loads(Path(sys.argv[1]).read_bytes());metadata=json.loads(Path(sys.argv[3]).read_bytes())
assert sha256(Path('/opt/freetalk/server.bundle.mjs').read_bytes()).hexdigest()==metadata['sha256']
assert subprocess.check_output(['systemctl','show','--property=MainPID','--value','freetalk-api']).decode().strip()==sys.argv[2]
for service in ['signaling','api']:
    assert sha256(Path(f'/etc/freetalk/{service}.env').read_bytes()).hexdigest()==before[service+'EnvironmentSHA256']
assert sha256(subprocess.check_output(['systemctl','cat','freetalk-signaling'])).hexdigest()==before['effectiveUnitSHA256']
assert sha256(Path('/etc/caddy/Caddyfile').read_bytes()).hexdigest()==before['caddySHA256']
pid=int(subprocess.check_output(['systemctl','show','--property=MainPID','--value','freetalk-signaling']))
environment={}
for entry in Path(f'/proc/{pid}/environ').read_bytes().split(b'\0'):
    if b'=' in entry:
        key,value=entry.split(b'=',1);environment[key.decode()]=value.decode()
selected={name:environment.get(name) for name in before['protectedEnvironmentNames']}
assert sha256(json.dumps(selected,sort_keys=True,separators=(',',':')).encode()).hexdigest()==before['protectedEnvironmentSHA256'],'Runtime ICE/TURN/auth settings changed'
PY
finished=true
trap - ERR
printf 'SIGNALING22_DEPLOYED apiPID=%s rollback=%s\n' "$api_pid" "$rollback"
