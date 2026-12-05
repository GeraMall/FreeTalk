"""Read-only capture of an API56/57 baseline; never prints environment secrets."""
from pathlib import Path
from hashlib import sha256
import json
import subprocess
from api58_database_access import runtime_role

root = Path('/opt/freetalk/api')


def command(args):
    return subprocess.check_output(args, text=True).strip()


def digest(path):
    return sha256(path.read_bytes()).hexdigest() if path.is_file() else None


api_pid = int(command(['systemctl', 'show', '--property=MainPID', '--value', 'freetalk-api']))
signal_pid = int(command(['systemctl', 'show', '--property=MainPID', '--value', 'freetalk-signaling']))
assert api_pid > 0 and signal_pid > 0, 'Requires the currently running production services'
environment = {}
for entry in Path(f'/proc/{api_pid}/environ').read_bytes().split(b'\0'):
    if b'=' in entry:
        key, value = entry.split(b'=', 1)
        environment[key.decode()] = bool(value)
files = ['package.json', 'package-lock.json', 'dist/server.js', 'dist/app-version.js',
         'dist/social-routes.js', 'dist/chat-realtime.js', 'dist/pending-call-invitations.js',
         'dist/call-room-access.js', 'dist/call-invitation-state.js', 'dist/apple-voip.js',
         'dist/apple-voip-provider.js', 'migrations/033_apple_voip_push.sql']
unit = Path(command(['systemctl', 'show', '--property=FragmentPath', '--value', 'freetalk-api']))
result = {
    'role': Path('/etc/trlka-ha/role').read_text().strip(),
    'version': json.loads((root / 'package.json').read_bytes())['version'],
    'apiPID': api_pid, 'signalingPID': signal_pid,
    'apiDatabaseRole': runtime_role(api_pid),
    'sha256': {name: digest(root / name) for name in files},
    'apiEnvironmentSHA256': digest(Path('/etc/freetalk/api.env')),
    'signalingEnvironmentSHA256': digest(Path('/etc/freetalk/signaling.env')),
    'apiUnitSHA256': digest(unit),
    'apnsConfigured': all(environment.get(key, False) for key in
                          ['APNS_TEAM_ID', 'APNS_KEY_ID', 'APNS_PRIVATE_KEY_PATH']),
    'uploadStorageConfigured': environment.get('CHAT_UPLOAD_STORAGE_DIR', False),
    'schema': command(['runuser', '-u', 'postgres', '--', 'psql', '-d', 'freetalk', '-Atc',
                       'SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1']),
    'databaseInRecovery': command(['runuser', '-u', 'postgres', '--', 'psql', '-d', 'freetalk',
                                   '-Atc', 'SELECT pg_is_in_recovery()']),
}
assert result['role'] == 'primary' and result['databaseInRecovery'] == 'f'
assert result['version'] in ['0.4.0-beta.56', '0.4.0-beta.57']
assert result['schema'] in ['033_apple_voip_push','034_subscriptions_and_file_uploads']
if result['schema']=='034_subscriptions_and_file_uploads':
    ready=command(['runuser','-u','postgres','--','psql','-d','freetalk','-Atc',
        "SELECT to_regclass('subscription_grant_batches') IS NOT NULL AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name='user_subscriptions' AND column_name='lifetime' AND data_type='boolean') AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name='subscription_audit' AND column_name='lifetime' AND data_type='boolean') AND NOT EXISTS(SELECT 1 FROM message_files WHERE storage_key IS NOT NULL)"])
    assert ready=='t','A previous migration requires manual compatibility review before retry'
assert result['sha256']['dist/call-room-access.js'] == 'dd718995906dc7b3ccdab12c05a11a2ba3f71d9f600dd5ae167b1a4cb91d7b53'
print(json.dumps(result))
