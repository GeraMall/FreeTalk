"""CI-only adapter: real PostgreSQL, private temporary paths, no HA provider actions."""
import importlib.util
import json
import os
from pathlib import Path
import sys

assert os.environ.get('GITHUB_ACTIONS') == 'true'
assert os.environ.get('TRLKA_PRIVATE_FIXTURE') == 'isolated-ci'
assert os.environ.get('PGHOST') == '127.0.0.1'
assert os.environ.get('PGPORT') in ['54329', '54330']
root = Path(os.environ['RUNNER_TEMP']).resolve() / 'trlka-private-fixture'
assert root.resolve().is_relative_to(Path(os.environ['RUNNER_TEMP']).resolve())
spec = importlib.util.spec_from_file_location('private_uploads', Path(__file__).with_name('private_uploads.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m.LIVE = root / ('source' if os.environ['PGPORT'] == '54329' else 'reserve')
m.EXPORT = root / 'export'
m.STANDBY = root / 'standby'
m.PUBLISHED = root / 'private-published.json'
m.REPLAY_ATTEMPTS = 3


def fixture_role(expected):
    wanted = 'f' if expected == 'primary' else 't'
    m.require(m.sql('SELECT pg_is_in_recovery()') == wanted, 'Fixture DB role differs')
    # The runner starts no reserve API until the private promotion gate has passed.


m.role = fixture_role
if sys.argv[1].startswith('mirror-'):
    sys.modules['private_uploads']=m
    import upload_mirror as mirror
    mirror.QUEUE=root/'queue'
    mirror.CANDIDATES=m.EXPORT/'upload-mirror'
    mirror.RECEIPTS=root/'mirror-control'/'receipts'
    mirror.STAGE=root/'mirror-stage'
    mirror.PUBLISHED=root/'mirror-control'/'published'
    mirror.STAGE.mkdir(mode=0o700,exist_ok=True)
    if sys.argv[1]=='mirror-prepare':mirror.prepare()
    elif sys.argv[1]=='mirror-receive':mirror.receive_candidate(mirror.STAGE/sys.argv[2],sys.argv[2])
    elif sys.argv[1]=='mirror-ack':mirror.accept_ack(sys.argv[2],sys.argv[3])
    else:raise RuntimeError('Unknown fixture mirror operation')
elif sys.argv[1] == 'export':
    m.export_private()
elif sys.argv[1] == 'import':
    m.import_private()
elif sys.argv[1] == 'check':
    m.check_current_files()
elif sys.argv[1] == 'promotion-check':
    m.promotion_ready()
else:
    raise RuntimeError('Unknown isolated fixture action')
print(json.dumps({'passed': True, 'action': sys.argv[1]}))
