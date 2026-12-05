"""Private upload snapshot helpers. Draft: no installation or production writes implied.

Only committed immutable .part files are exported. No live upload is deleted here.
The caller retains the existing HA export/import locks, role checks and final marker.
"""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import select
import stat
import subprocess
import sys
import time
import uuid

QUOTA = 2 * 1024**3
RESERVE = 1536 * 1024**2
CHUNK = 8 * 1024**2
MAX_ROWS = 10000
MAX_PARTS = 65536
REPLAY_ATTEMPTS = 30
LIVE = Path('/var/lib/freetalk/chat-uploads')
EXPORT = Path('/var/lib/trlka-ha-export')
STANDBY = Path('/var/lib/trlka-ha-standby-files')
PUBLISHED = Path('/var/lib/trlka-ha-controller/private-uploads-published.json')
UUID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', re.I)
LSN = re.compile(r'^[0-9a-f]+/[0-9a-f]+$', re.I)


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def sql(statement):
    result = subprocess.run(['runuser', '-u', 'postgres', '--', 'psql', '-d', 'freetalk',
                             '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', statement],
                            capture_output=True, text=True, timeout=35)
    require(result.returncode == 0, 'Private upload database check failed')
    return result.stdout.strip()


def role(expected):
    require(os.geteuid() == 0, 'Root is required')
    require(Path('/etc/trlka-ha/role').read_text().strip() == expected, 'Wrong HA role')
    require(sql('SELECT pg_is_in_recovery()') == ('f' if expected == 'primary' else 't'),
            'Database role differs from HA role')
    if expected == 'primary':
        subprocess.run(['python3','/usr/local/lib/trlka-ha/primary_guard.py'],check=True,timeout=10)
    if expected == 'reserve':
        for name in ['freetalk-api', 'freetalk-signaling']:
            status = subprocess.run(['systemctl', 'is-active', name], capture_output=True, text=True)
            require(status.stdout.strip() != 'active', 'Reserve application must be inactive')


def regular(path, expected=None):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode), 'Private upload is a link or non-regular file')
    if expected is not None:
        require(info.st_size == expected, 'Private upload chunk size differs')
    return info


def directory(path):
    require(stat.S_ISDIR(path.lstat().st_mode), 'Private upload directory is a link or special file')


def digest(path):
    before = regular(path)
    with path.open('rb') as stream:
        value = hashlib.file_digest(stream, 'sha256').hexdigest()
    after = regular(path)
    require((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) ==
            (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns),
            'Chunk changed while snapshot was hashed')
    return value


def atomic_json(path, value, mode=0o600):
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.new')
    with temporary.open('x', encoding='utf8') as stream:
        os.chmod(temporary, mode)
        json.dump(value, stream, separators=(',', ':'))
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
    parent = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)


def expected_parts(rows):
    require(len(rows) <= MAX_ROWS, 'Too many private upload rows for bounded HA snapshot')
    result = {}
    reserved = 0
    seen = set()
    for row in rows:
        key, size, received = row['id'], row['size'], row['received_size']
        require(UUID.fullmatch(key) and type(size) is int and type(received) is int,
                'Invalid private upload metadata')
        require(key not in seen, 'Duplicate private upload metadata')
        seen.add(key)
        require(1 <= size <= 1024**3 and 0 <= received <= size, 'Invalid private upload size')
        require(received == size or received % CHUNK == 0, 'Invalid committed upload offset')
        require(row['status'] in ['active', 'complete'], 'Invalid upload status')
        require(row['status'] != 'complete' or received == size, 'Incomplete completed upload')
        reserved += size
        for offset in range(0, received, CHUNK):
            result[f'{key}/{offset}.part'] = min(CHUNK, size - offset)
    require(reserved <= QUOTA and sum(result.values()) <= QUOTA,
            'Private upload reservation exceeds the 2 GiB HA quota')
    require(len(result) <= MAX_PARTS, 'Too many private upload chunks')
    return result


@contextlib.contextmanager
def upload_rows(locked=False):
    """Hold row-share locks only while names are hard-linked, never during hashing."""
    exists = sql("SELECT to_regclass('public.chat_file_uploads') IS NOT NULL") == 't'
    if not exists:
        yield {'uploads': [], 'lsn': sql('SELECT COALESCE(pg_last_wal_replay_lsn(),pg_current_wal_lsn())')}
        return
    process = subprocess.Popen(['runuser', '-u', 'postgres', '--', 'stdbuf', '-oL', 'psql', '-d', 'freetalk',
                                '-XAtq', '-v', 'ON_ERROR_STOP=1'],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True)
    query = """BEGIN; SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='30s';
    SELECT jsonb_build_object('lsn',COALESCE(pg_last_wal_replay_lsn(),pg_current_wal_lsn()),
    'uploads',(SELECT COALESCE(jsonb_agg(item),'[]'::jsonb) FROM
    (SELECT id::text,size,received_size,status FROM chat_file_uploads
      WHERE received_size=size ORDER BY id LIMIT 10001%s) item));
    """ % (' FOR SHARE' if locked else '')
    try:
        process.stdin.write(query)
        process.stdin.flush()
        require(bool(select.select([process.stdout], [], [], 35)[0]), 'Upload snapshot query timed out')
        row = process.stdout.readline()
        require(bool(row), 'Upload snapshot query did not return data')
        value = json.loads(row)
        require(LSN.fullmatch(value['lsn']), 'Invalid snapshot WAL position')
        expected_parts(value['uploads'])
        yield value
        if locked:
            process.stdin.write('SELECT pg_current_wal_flush_lsn();\n')
            process.stdin.flush()
            require(bool(select.select([process.stdout], [], [], 10)[0]), 'WAL capture timed out')
            value['lsn'] = process.stdout.readline().strip()
            require(LSN.fullmatch(value['lsn']), 'Invalid captured WAL position')
        process.stdin.write('COMMIT;\n\\q\n')
        process.stdin.flush()
        process.communicate(timeout=10)
        require(process.returncode == 0, 'Upload snapshot transaction did not commit')
    except BaseException:
        process.kill()
        process.communicate(timeout=5)
        raise


def ensure_space(path, additional):
    space = os.statvfs(path)
    require(space.f_bavail * space.f_frsize >= additional + RESERVE,
            'Private snapshot would leave less than 1.5 GiB free')


def link_part(source, destination, size):
    directory(source.parent)
    regular(source, size)
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory(destination.parent)
    temporary = destination.with_name(destination.name + '.' + uuid.uuid4().hex + '.new')
    os.link(source, temporary, follow_symlinks=False)
    try:
        regular(temporary, size)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def owned_prune(root, previous, keep):
    """Unlink only a manifest-listed HA copy with the exact previously verified hash.

    Never recurse or remove the live source directory, unknown files or an upload root.
    """
    for entry in previous.get('parts', []):
        name = entry['path']
        if name in keep:
            continue
        require(valid_part(name), 'Invalid previous private manifest path')
        path = root / name
        if not path.exists():
            continue
        require(digest(path) == entry['sha256'], 'Retired HA copy changed; refusing removal')
        path.unlink()
        try:
            path.parent.rmdir()
        except OSError:
            pass


def valid_part(name):
    parts = Path(name).parts
    return (len(parts) == 2 and UUID.fullmatch(parts[0]) and
            re.fullmatch(r'(0|[1-9][0-9]*)\.part', parts[1]) and
            int(parts[1][:-5]) % CHUNK == 0)


def load_state(path):
    require(regular(path).st_size <= 32 * 1024**2, 'Private manifest is too large')
    value = json.loads(path.read_text())
    require(value.get('version') == 1 and value.get('quotaBytes') == QUOTA, 'Wrong private manifest')
    require(LSN.fullmatch(value['lsn']), 'Invalid private manifest LSN')
    wanted = expected_parts(value['uploads'])
    require(len(value['parts']) == len(wanted), 'Private chunk manifest count differs')
    actual = {}
    for part in value['parts']:
        name = part['path']
        require(valid_part(name) and name not in actual and wanted.get(name) == part['size'],
                'Private chunk manifest differs from committed offsets')
        require(re.fullmatch(r'[0-9a-f]{64}', part['sha256']), 'Invalid private digest')
        actual[name] = part
    return value


def verify_tree(root, state):
    directory(root)
    actual = set()
    for child in root.iterdir():
        require(UUID.fullmatch(child.name), 'Unknown private snapshot directory')
        directory(child)
        for path in child.iterdir():
            regular(path)
            name = path.relative_to(root).as_posix()
            require(valid_part(name), 'Unknown private snapshot file')
            actual.add(name)
    require(actual == {part['path'] for part in state['parts']}, 'Private snapshot file set differs')
    for part in state['parts']:
        path = root / part['path']
        regular(path, part['size'])
        require(digest(path) == part['sha256'], 'Private snapshot hash mismatch')


def export_private():
    role('primary')
    directory(LIVE)
    root = EXPORT / 'private' / 'chat-uploads'
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory(EXPORT / 'private')
    state_path = EXPORT / 'private-uploads.json'
    previous = load_state(state_path) if state_path.exists() else {'parts': []}
    ensure_space(EXPORT, QUOTA)  # Reserve room even if old/new chunks cannot share inodes.
    with upload_rows(locked=True) as snapshot:
        wanted = expected_parts(snapshot['uploads'])
        for row in snapshot['uploads']:
            directory(LIVE / row['id'])
            (root / row['id']).mkdir(mode=0o700, exist_ok=True)
        for name, size in wanted.items():
            link_part(LIVE / name, root / name, size)
    parts = [{'path': name, 'size': size, 'sha256': digest(root / name)}
             for name, size in sorted(wanted.items())]
    owned_prune(root, previous, wanted)
    state = {'version': 1, 'createdAt': time.time(), 'quotaBytes': QUOTA,
             'lsn': snapshot['lsn'], 'uploads': snapshot['uploads'], 'parts': parts}
    verify_tree(root, state)
    atomic_json(state_path, state)


def wait_replay(lsn):
    require(LSN.fullmatch(lsn), 'Invalid replay requirement')
    for _ in range(REPLAY_ATTEMPTS):
        if sql("SELECT pg_is_in_recovery() AND NOT pg_is_wal_replay_paused() AND "
               "COALESCE(pg_last_wal_replay_lsn()>='%s'::pg_lsn,false)" % lsn) == 't':
            return
        time.sleep(1)
    raise RuntimeError('Private snapshot WAL has not replayed')


def check_current_files(root=None):
    root=LIVE if root is None else root
    if sql("SELECT to_regclass('public.chat_file_uploads') IS NOT NULL") != 't':
        return
    # Retryable pending uploads must never prevent voice failover. Only a file
    # already committed into a published message is a durability requirement.
    rows = json.loads(sql("""SELECT COALESCE(json_agg(item),'[]'::json) FROM
      (SELECT upload.id::text,upload.size,upload.received_size,upload.status
       FROM chat_file_uploads upload JOIN message_files file ON file.storage_key=upload.id
       JOIN messages message ON message.id=file.message_id
       WHERE upload.status='complete' AND
       (message.expires_at IS NULL OR message.expires_at>now())
       ORDER BY upload.id LIMIT 10001) item"""))
    for name, size in expected_parts(rows).items():
        directory((root / name).parent)
        regular(root / name, size)


def import_private():
    role('reserve')
    state = load_state(STANDBY / 'private-uploads.json')
    directory(STANDBY / 'private')
    source = STANDBY / 'private' / 'chat-uploads'
    verify_tree(source, state)
    wait_replay(state['lsn'])
    LIVE.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory(LIVE)
    account = pwd.getpwnam('freetalk')
    os.chown(LIVE, account.pw_uid, account.pw_gid)
    os.chmod(LIVE, 0o700)
    # Incoming files are already on this filesystem; publication uses hard links.
    ensure_space(LIVE, 0)
    previous = load_state(PUBLISHED) if PUBLISHED.exists() else {'parts': []}
    for row in state['uploads']:
        path = LIVE / row['id']
        path.mkdir(mode=0o700, exist_ok=True)
        directory(path)
        os.chown(path, account.pw_uid, account.pw_gid)
        os.chmod(path, 0o700)
    for part in state['parts']:
        link_part(source / part['path'], LIVE / part['path'], part['size'])
        os.chown(LIVE / part['path'], account.pw_uid, account.pw_gid)
        os.chmod(LIVE / part['path'], 0o600)
    # Do not remove unknown user data. A previously published HA copy can retire
    # only when the current replayed DB no longer references that part.
    with upload_rows() as current:
        keep = set(expected_parts(current['uploads'])) | {part['path'] for part in state['parts']}
    owned_prune(LIVE, previous, keep)
    check_current_files()
    atomic_json(PUBLISHED, state)


def promotion_ready():
    role('reserve')
    # Call AFTER fencing and BEFORE pg_promote. Consume every WAL record already
    # received/flushed, not only the older witness eligibility barrier.
    previous = None
    for _ in range(5):
        receive = sql('SELECT pg_last_wal_receive_lsn()')
        require(LSN.fullmatch(receive), 'No final received WAL barrier')
        wait_replay(receive)
        check_current_files()
        after = sql('SELECT pg_last_wal_receive_lsn()')
        if after == receive and previous == receive:
            return
        previous = receive if after == receive else None
        time.sleep(1)
    raise RuntimeError('Final received WAL position is not stable')


def main():
    require(len(sys.argv) == 2, 'Expected export, import, check, pull-check, or promotion-check')
    if sys.argv[1] == 'export':
        export_private()
    elif sys.argv[1] == 'import':
        import fcntl
        with Path('/run/lock/trlka-ha-private-storage.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            import_private()
    elif sys.argv[1] == 'check':
        role('reserve')
        check_current_files()
    elif sys.argv[1] == 'pull-check':
        role('reserve')
        ensure_space(STANDBY, QUOTA)
    elif sys.argv[1] == 'promotion-check':
        promotion_ready()
    else:
        raise RuntimeError('Unknown private upload operation')
    print('TRLKA_PRIVATE_UPLOADS_OK')


if __name__ == '__main__':
    main()
