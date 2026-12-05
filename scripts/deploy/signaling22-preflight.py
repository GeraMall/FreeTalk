"""Read-only capture. Actual environment values are hashed, never printed."""
from pathlib import Path
from hashlib import sha256
from datetime import datetime, timezone
import json
import subprocess
import urllib.request

NAMES = ['ACCOUNT_API_URL','ALLOWED_ORIGIN','INTERNAL_SIGNALING_SECRET','LOCAL_TURN_URLS',
         'LOCAL_TURN_SECRET','PORT','SIGNALING_ALLOW_INSECURE_DEVELOPMENT','SIGNALING_LOCATION',
         'TURN_BROKER_TOKEN','TURN_BROKER_URL','TURN_CREDENTIAL_TTL_SECONDS','TURN_KEY_API_TOKEN',
         'TURN_KEY_ID','WS_NO_BUFFER_UTIL','WS_NO_UTF_8_VALIDATE']


def command(args):
    return subprocess.check_output(args, text=True).strip()


def digest(path):
    return sha256(Path(path).read_bytes()).hexdigest()


pid = int(command(['systemctl','show','--property=MainPID','--value','freetalk-signaling']))
assert pid > 0
environment = {}
for entry in Path(f'/proc/{pid}/environ').read_bytes().split(b'\0'):
    if b'=' in entry:
        key,value = entry.split(b'=',1)
        environment[key.decode()] = value.decode()
selected = {name:environment.get(name) for name in NAMES}
bundle = Path('/opt/freetalk/server.bundle.mjs')
assert bundle.is_file() and not bundle.is_symlink()
health = json.load(urllib.request.urlopen('http://127.0.0.1:8787/health',timeout=2))
api_health = json.load(urllib.request.urlopen('http://127.0.0.1:8790/health',timeout=2))
result = {
    'capturedAt':datetime.now(timezone.utc).isoformat(),
    'role':Path('/etc/trlka-ha/role').read_text().strip(),
    'version':health['version'],'signalingPID':pid,
    'bundleSHA256':digest(bundle),'bundleBytes':bundle.stat().st_size,
    'signalingEnvironmentSHA256':digest('/etc/freetalk/signaling.env'),
    'apiEnvironmentSHA256':digest('/etc/freetalk/api.env'),
    'effectiveUnitSHA256':sha256(subprocess.check_output(['systemctl','cat','freetalk-signaling'])).hexdigest(),
    'caddySHA256':digest('/etc/caddy/Caddyfile'),
    'protectedEnvironmentNames':NAMES,
    'protectedEnvironmentSHA256':sha256(json.dumps(selected,sort_keys=True,separators=(',',':')).encode()).hexdigest(),
    'environmentPresence':{name:bool(environment.get(name)) for name in NAMES},
    'apiVersionAtCapture':api_health['version'],
}
assert result['role']=='primary' and result['version']=='0.1.21'
assert result['bundleSHA256']=='4c6228c683ede9be8226f6e20f724080bc4b335bae58a394ff42f8946179f54b'
print(json.dumps(result))
