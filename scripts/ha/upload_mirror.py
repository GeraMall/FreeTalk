"""Root-only completed-upload mirror. No API SSH privileges or arbitrary paths.

The existing reserve pull key reads candidates and sends a narrowly authorized ACK.
API message commit must wait for the root-owned receipt; pending files are retryable.
"""
import datetime
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys
import time
import uuid
import private_uploads as private

QUEUE = Path('/var/lib/freetalk/upload-mirror-requests')
CANDIDATES = private.EXPORT / 'upload-mirror'
RECEIPTS = Path('/var/lib/trlka-upload-mirror/receipts')
STAGE = Path('/var/lib/trlka-upload-mirror/staging')
PUBLISHED = Path('/var/lib/trlka-upload-mirror/published')
SSH = ('ssh -i /root/.ssh/trlka_ha_pull -o BatchMode=yes -o StrictHostKeyChecking=yes '
       '-o UserKnownHostsFile=/root/.ssh/trlka_ha_known_hosts -o ConnectTimeout=10')
PEER = 'root@10.73.54.1:'
ACK = re.compile(r'\Atrlka-upload-ack ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) ([0-9a-f]{64})\Z')


def identifier(value):
    private.require(isinstance(value,str) and private.UUID.fullmatch(value), 'Invalid upload UUID')
    return value.lower()


def parse_ack(command):
    private.require(isinstance(command,str) and len(command)<200 and
                    not any(char in command for char in '\n\r\0'), 'Invalid SSH command')
    match=ACK.fullmatch(command)
    private.require(match is not None, 'Only the exact upload ACK is accepted')
    return match.group(1),match.group(2)


def candidate_row(key):
    key=identifier(key)
    text=private.sql("""SELECT row_to_json(item) FROM
      (SELECT id::text,size,received_size,status FROM chat_file_uploads
       WHERE id='%s'::uuid AND received_size=size AND status='active'
       AND message_id IS NULL AND expires_at>now()) item""" % key)
    private.require(bool(text),'Upload is not fully received and unpublished')
    row=json.loads(text)
    private.expected_parts([row])
    return row


def whole_digest(root,parts):
    digest=hashlib.sha256()
    for part in parts:
        path=root/part['name']
        private.regular(path,part['size'])
        part_hash=hashlib.sha256()
        with path.open('rb') as stream:
            for block in iter(lambda:stream.read(1024*1024),b''):
                digest.update(block);part_hash.update(block)
        private.require(part_hash.hexdigest()==part['sha256'],'Mirror chunk hash mismatch')
    return digest.hexdigest()


def manifest(path,allow_stale=False):
    info=private.regular(path)
    private.require(info.st_size<=1024*1024,'Mirror manifest is too large')
    value=json.loads(path.read_text())
    key=identifier(value.get('uploadId'))
    private.require(value.get('version')==1 and 1<=value.get('size',0)<=1024**3,'Invalid mirror manifest')
    private.require(type(value.get('preparedAt')) in (int,float) and time.time()>=value['preparedAt'] and
                    (allow_stale or time.time()-value['preparedAt']<600),'Mirror candidate is stale')
    private.require(re.fullmatch(r'[0-9a-f]{64}',value.get('sha256','')),'Invalid file digest')
    private.require(private.LSN.fullmatch(value.get('lsn','')),'Invalid candidate WAL barrier')
    expected=private.expected_parts([{'id':key,'size':value['size'],'received_size':value['size'],'status':'active'}])
    private.require(len(value['parts'])==len(expected),'Mirror part count differs')
    for offset,part in zip(range(0,value['size'],private.CHUNK),value['parts']):
        private.require(part.get('name')==f'{offset}.part' and part.get('size')==expected[f'{key}/{offset}.part'] and
                        re.fullmatch(r'[0-9a-f]{64}',part.get('sha256','')),'Invalid mirror part')
    return value


def retire_copy(root,value):
    """Retire only a verified helper-owned copy, never LIVE or an unknown file."""
    private.require(root.parent in [CANDIDATES,STAGE] and root != private.LIVE,'Unsafe copy retirement')
    private.directory(root)
    private.require({p.name for p in root.iterdir()}=={p['name'] for p in value['parts']}|{'manifest.json'},'Unknown copy contents; preserving data')
    private.require(whole_digest(root,value['parts'])==value['sha256'],'Changed copy; preserving data')
    for part in value['parts']:(root/part['name']).unlink()
    (root/'manifest.json').unlink()
    root.rmdir()


def no_longer_pending(key):
    # A database failure must not be confused with a positive cancellation result.
    return private.sql("SELECT NOT EXISTS(SELECT 1 FROM chat_file_uploads WHERE id='%s'::uuid AND received_size=size AND status='active' AND message_id IS NULL AND expires_at>now())" % identifier(key))=='t'


def cleanup_candidates():
    for path in CANDIDATES.iterdir():
        if re.fullmatch(r'\.[0-9a-f-]{36}\.preparing-[0-9a-f]{32}',path.name):
            owner_path=path/'owner.json'
            if not owner_path.exists():
                full=path/'manifest.json'
                if full.exists():
                    value=manifest(full,allow_stale=True)
                    if time.time()-value['preparedAt']>=120:retire_copy(path,value)
                else:
                    info=path.lstat()
                    if info.st_uid==0 and info.st_mode&0o777==0o700 and time.time()-info.st_mtime>=120 and not any(path.iterdir()):path.rmdir()
                continue
            private.require(private.regular(owner_path).st_uid==0,'Unowned partial candidate')
            owner=json.loads(owner_path.read_text())
            if time.time()-owner.get('createdAt',time.time())<120:continue
            identifier(owner['uploadId'])
            allowed={part['name']:part['size'] for part in owner['parts']}
            private.require(all(re.fullmatch(r'(0|[1-9][0-9]*)\.part',name) and size<=private.CHUNK for name,size in allowed.items()),'Invalid partial candidate owner manifest')
            private.require({item.name for item in path.iterdir()}<=set(allowed)|{'owner.json','manifest.json'},'Unknown partial copy contents; preserving data')
            for name,size in allowed.items():
                part=path/name
                if part.exists():private.regular(part,size);part.unlink()
            for name in ['manifest.json','owner.json']:
                item=path/name
                if item.exists():private.regular(item);item.unlink()
            path.rmdir()
            continue
        if not private.UUID.fullmatch(path.name):continue
        value=manifest(path/'manifest.json',allow_stale=True)
        if time.time()-value['preparedAt']>=600 or no_longer_pending(path.name):
            retire_copy(path,value)
            marker=QUEUE/(path.name+'.request')
            if marker.exists() and no_longer_pending(path.name):
                private.regular(marker);marker.unlink()
    if RECEIPTS.exists():
        for path in RECEIPTS.iterdir():
            if not re.fullmatch(r'[0-9a-f-]{36}\.json',path.name):continue
            info=private.regular(path)
            private.require(info.st_uid==0 and info.st_size<=4096,'Unowned receipt')
            if time.time()-info.st_mtime>3600 and no_longer_pending(path.name[:-5]):path.unlink()


def live_bytes():
    if not private.LIVE.exists():return 0
    total=0
    for directory in private.LIVE.iterdir():
        identifier(directory.name);private.directory(directory)
        for path in directory.iterdir():
            private.require(re.fullmatch(r'(0|[1-9][0-9]*)\.part',path.name),'Unknown live private file; preserving it')
            total+=private.regular(path).st_size
    return total


def cleanup_published():
    if not PUBLISHED.exists():return
    for record in PUBLISHED.iterdir():
        if not re.fullmatch(r'[0-9a-f-]{36}\.json',record.name):continue
        value=manifest(record,allow_stale=True);key=identifier(record.name[:-5])
        private.require(value['uploadId']==key,'Wrong published mirror record')
        # DB absence is not cancellation until the candidate's committed row WAL
        # has replayed. Otherwise a lagging standby could delete acknowledged bytes.
        private.wait_replay(value['lsn'])
        unused=private.sql("""SELECT NOT EXISTS(SELECT 1 FROM chat_file_uploads WHERE id='%s'::uuid AND status='active' AND expires_at>now())
          AND NOT EXISTS(SELECT 1 FROM message_files file JOIN messages message ON message.id=file.message_id WHERE file.storage_key='%s'::uuid AND (message.expires_at IS NULL OR message.expires_at>now()))"""%(key,key))=='t'
        if not unused:continue
        target=private.LIVE/key
        if target.exists():
            private.directory(target)
            private.require({p.name for p in target.iterdir()}=={p['name'] for p in value['parts']},'Unknown orphan contents; preserving them')
            private.require(whole_digest(target,value['parts'])==value['sha256'],'Changed orphan; preserving it')
            for part in value['parts']:(target/part['name']).unlink()
            target.rmdir()
        record.unlink()


def prepare():
    private.role('primary')
    CANDIDATES.mkdir(mode=0o700,parents=True,exist_ok=True)
    private.directory(CANDIDATES)
    private.directory(QUEUE)
    cleanup_candidates()
    candidates=[]
    for marker in sorted(QUEUE.iterdir())[:128]:
        if not re.fullmatch(r'[0-9a-f-]{36}\.request',marker.name):
            continue
        key=identifier(marker.name[:-8])
        private.require(private.regular(marker).st_size<=1024,'Invalid request marker')
        if no_longer_pending(key):
            marker.unlink()
            continue
        row=candidate_row(key)
        target=CANDIDATES/key
        if not target.exists():
            preparing=CANDIDATES/('.'+key+'.preparing-'+uuid.uuid4().hex)
            preparing.mkdir(mode=0o700)
            private.atomic_json(preparing/'owner.json',{'version':1,'uploadId':key,'createdAt':time.time(),
              'parts':[{'name':Path(name).name,'size':size} for name,size in private.expected_parts([row]).items()]})
            for name,size in private.expected_parts([row]).items():
                # Anchor both directory traversals; never follow API-created links.
                source_fd=os.open(private.LIVE,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
                try:
                    upload_fd=os.open(key,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=source_fd)
                    try:
                        part=Path(name).name
                        os.link(part,preparing/part,src_dir_fd=upload_fd,follow_symlinks=False)
                        private.regular(preparing/part,size)
                    finally:os.close(upload_fd)
                finally:os.close(source_fd)
            parts=[{'name':Path(name).name,'size':size,'sha256':private.digest(preparing/Path(name).name)}
                   for name,size in private.expected_parts([row]).items()]
            value={'version':1,'uploadId':key,'size':row['size'],'preparedAt':time.time(),'parts':parts,
                   'lsn':private.sql('SELECT pg_current_wal_insert_lsn()')}
            value['sha256']=whole_digest(preparing,parts)
            private.atomic_json(preparing/'manifest.json',value)
            (preparing/'owner.json').unlink()
            os.rename(preparing,target)
            descriptor=os.open(CANDIDATES,os.O_RDONLY|os.O_DIRECTORY)
            try:os.fsync(descriptor)
            finally:os.close(descriptor)
        value=manifest(target/'manifest.json')
        private.require(value['size']==row['size'],'Candidate size changed')
        candidates.append(key)
    private.atomic_json(CANDIDATES/'index.json',{'version':1,'candidates':candidates})


def accept_ack(key,digest):
    private.role('primary')
    value=manifest(CANDIDATES/identifier(key)/'manifest.json')
    private.require(value['uploadId']==key and value['sha256']==digest,'ACK does not match a root candidate')
    row=candidate_row(key)
    private.require(row['size']==value['size'],'Candidate no longer matches upload')
    RECEIPTS.mkdir(mode=0o755,parents=True,exist_ok=True)
    for path in [RECEIPTS.parent,RECEIPTS]:
        info=path.lstat()
        private.require(info.st_uid==0 and not info.st_mode&0o022 and not path.is_symlink(),'Unsafe receipt directory')
    os.chmod(RECEIPTS.parent,0o755)
    os.chmod(RECEIPTS,0o755)
    receipt={'version':1,'uploadId':key,'size':value['size'],'sha256':digest,
             'mirroredAt':datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z')}
    private.atomic_json(RECEIPTS/(key+'.json'),receipt,0o644)


def receive_candidate(root,key,existing_only=False):
    private.role('reserve')
    value=manifest(root/'manifest.json')
    private.require(value['uploadId']==identifier(key),'Wrong mirror upload')
    private.wait_replay(value['lsn'])
    if not existing_only:
        private.require({p.name for p in root.iterdir()}=={p['name'] for p in value['parts']}|{'manifest.json'},'Unexpected mirror contents')
        private.require(whole_digest(root,value['parts'])==value['sha256'],'Whole-file mirror hash mismatch')
        for part in value['parts']:
            descriptor=os.open(root/part['name'],os.O_RDONLY|os.O_NOFOLLOW)
            try:os.fsync(descriptor)
            finally:os.close(descriptor)
    private.ensure_space(private.LIVE.parent,0)
    private.LIVE.mkdir(mode=0o700,exist_ok=True)
    private.directory(private.LIVE)
    account=pwd.getpwnam('freetalk')
    os.chown(private.LIVE,account.pw_uid,account.pw_gid);os.chmod(private.LIVE,0o700)
    target=private.LIVE/key
    private.require(not existing_only or target.exists(),'Existing-only publication is missing')
    private.require(live_bytes()+(0 if target.exists() else value['size'])<=private.QUOTA,'Reserve private-data quota is full')
    if target.exists():
        private.directory(target)
        private.require({p.name for p in target.iterdir()}=={p['name'] for p in value['parts']},'Existing private upload is incomplete or unknown')
        private.require(whole_digest(target,value['parts'])==value['sha256'],'Existing private upload differs')
        for part in value['parts']:
            descriptor=os.open(target/part['name'],os.O_RDONLY|os.O_NOFOLLOW)
            try:os.fsync(descriptor)
            finally:os.close(descriptor)
    else:
        # Build an API-inaccessible complete directory, then publish its name atomically.
        ready=STAGE/(key+'.ready-'+uuid.uuid4().hex)
        ready.mkdir(mode=0o700)
        for part in value['parts']:
            os.link(root/part['name'],ready/part['name'],follow_symlinks=False)
            os.chown(ready/part['name'],account.pw_uid,account.pw_gid)
            os.chmod(ready/part['name'],0o600)
        os.chown(ready,account.pw_uid,account.pw_gid)
        ready_descriptor=os.open(ready,os.O_RDONLY|os.O_DIRECTORY)
        try:os.fsync(ready_descriptor)
        finally:os.close(ready_descriptor)
        descriptor=os.open(private.LIVE,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            os.rename(ready,key,dst_dir_fd=descriptor)
            os.fsync(descriptor)
        finally:os.close(descriptor)
    private.role('reserve')
    PUBLISHED.mkdir(mode=0o700,parents=True,exist_ok=True)
    private.atomic_json(PUBLISHED/(key+'.json'),value)
    return value


def cleanup_staging(active):
    for root in STAGE.iterdir():
        if not private.UUID.fullmatch(root.name) or not (root/'manifest.json').exists():continue
        value=manifest(root/'manifest.json',allow_stale=True)
        key=identifier(root.name)
        private.require(value['uploadId']==key,'Wrong staged mirror record')
        target=private.LIVE/key
        if target.exists():
            try:
                private.directory(target)
                if {p.name for p in target.iterdir()}=={p['name'] for p in value['parts']} and whole_digest(target,value['parts'])==value['sha256']:
                    # A durable complete LIVE copy is already present. Staging is redundant.
                    allowed={part['name']:part['size'] for part in value['parts']}
                    private.require({p.name for p in root.iterdir()}<=set(allowed)|{'manifest.json'},'Unknown staged files; preserving')
                    for name,size in allowed.items():
                        path=root/name
                        if path.exists():private.regular(path,size);path.unlink()
                    (root/'manifest.json').unlink();root.rmdir()
                    continue
            except FileNotFoundError:pass
        if key in active:continue
        published=private.sql("SELECT EXISTS(SELECT 1 FROM message_files file JOIN messages message ON message.id=file.message_id WHERE file.storage_key='%s'::uuid AND (message.expires_at IS NULL OR message.expires_at>now()))"%key)=='t'
        if published:continue  # Preserve a possible last recovery copy.
        allowed={part['name']:part['size'] for part in value['parts']}
        private.require({p.name for p in root.iterdir()}<=set(allowed)|{'manifest.json'},'Unknown staged files; preserving')
        for name,size in allowed.items():
            path=root/name
            if path.exists():private.regular(path,size);path.unlink()
        (root/'manifest.json').unlink();root.rmdir()


def pull():
    import fcntl
    private.role('reserve')
    STAGE.mkdir(mode=0o700,parents=True,exist_ok=True)
    with Path('/run/lock/trlka-ha-private-storage.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        private.ensure_space(STAGE,0)
        subprocess.run(['rsync','-a','--timeout=30','-e',SSH,PEER+'upload-mirror/index.json',str(STAGE/'index.json')],check=True,timeout=40)
        index=json.loads((STAGE/'index.json').read_text())
        private.require(index.get('version')==1 and len(index.get('candidates',[]))<=128,'Invalid mirror index')
        for key in index['candidates']:identifier(key)
        cleanup_staging(set(index['candidates']))
        cleanup_published()
        for key in index['candidates']:
            key=identifier(key)
            incoming=STAGE/key
            incoming.mkdir(mode=0o700,exist_ok=True)
            subprocess.run(['rsync','-a','--timeout=30','-e',SSH,
                            PEER+'upload-mirror/'+key+'/manifest.json',str(incoming/'manifest.json')],check=True,timeout=40)
            description=manifest(incoming/'manifest.json')
            existing=private.LIVE/key
            if existing.exists():
                value=receive_candidate(incoming,key,existing_only=True)
            else:
                missing=sum(part['size'] for part in description['parts'] if not (incoming/part['name']).exists())
                private.ensure_space(STAGE,missing+private.CHUNK)
                subprocess.run(['rsync','-a','--checksum','--timeout=30','--bwlimit=12500','-e',SSH,
                                PEER+'upload-mirror/'+key+'/',str(incoming)+'/'],check=True,timeout=150)
                value=receive_candidate(incoming,key)
            subprocess.run(['ssh','-i','/root/.ssh/trlka_ha_pull','-o','BatchMode=yes',
                            '-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile=/root/.ssh/trlka_ha_known_hosts',
                            '-o','ConnectTimeout=10','root@10.73.54.1',
                            'trlka-upload-ack '+key+' '+value['sha256']],check=True,timeout=15)
            cleanup_staging(set(index['candidates']))


def ssh_command():
    private.require(os.geteuid()==0,'Mirror SSH endpoint requires root')
    command=os.environ.get('SSH_ORIGINAL_COMMAND','')
    private.require(len(command)<=4096 and not any(c in command for c in '\n\r\0;&|`$<>'),'Invalid SSH command')
    if command.startswith('rsync --server --sender '):
        # Preserve the original key's read-only rsync semantics and original command.
        os.execv('/usr/bin/rrsync',['rrsync','-ro',str(private.EXPORT)])
    key,digest=parse_ack(command)
    accept_ack(key,digest)


if __name__=='__main__':
    private.require(os.geteuid()==0,'Root is required')
    operation=sys.argv[1] if len(sys.argv)==2 else ''
    if operation=='prepare':prepare()
    elif operation=='pull':pull()
    elif operation=='ssh':ssh_command()
    else:raise RuntimeError('Expected prepare, pull, or ssh')
