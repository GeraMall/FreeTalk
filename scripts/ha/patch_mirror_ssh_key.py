"""Narrow same-key forced-command replacement. Check mode is read-only.

Apply is a separate operator action after peer review. Never creates an SSH key.
"""
import argparse
import hashlib
import os
from pathlib import Path
import tempfile

AUTHORIZED=Path('/root/.ssh/authorized_keys')
OLD=b'command="/usr/bin/rrsync -ro /var/lib/trlka-ha-export"'
NEW=b'command="/usr/local/lib/trlka-ha/upload_mirror_ssh"'


def proposed(contents):
    if contents.count(OLD)!=1:raise RuntimeError('Expected exactly one original read-only HA key')
    before=contents.splitlines(keepends=True)
    after=contents.replace(OLD,NEW,1).splitlines(keepends=True)
    if len(before)!=len(after):raise RuntimeError('SSH line count changed')
    for first,second in zip(before,after):
        if OLD not in first:
            if first!=second:raise RuntimeError('An unrelated owner key changed')
        elif first.replace(OLD,NEW,1)!=second:raise RuntimeError('Key bytes/restrictions changed')
    return b''.join(after)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('expected_sha256')
    parser.add_argument('--apply',action='store_true')
    args=parser.parse_args()
    if os.geteuid()!=0:raise RuntimeError('Root is required')
    info=AUTHORIZED.lstat()
    if not AUTHORIZED.is_file() or AUTHORIZED.is_symlink() or info.st_uid!=0 or info.st_mode&0o077:
        raise RuntimeError('Unsafe authorized_keys ownership/mode')
    before=AUTHORIZED.read_bytes()
    if hashlib.sha256(before).hexdigest()!=args.expected_sha256:raise RuntimeError('Whole authorized_keys baseline changed')
    after=proposed(before)
    if args.apply:
        backup=Path('/root/trlka-ha')/('authorized_keys.before-upload-mirror-'+args.expected_sha256)
        if backup.exists():
            if backup.read_bytes()!=before:raise RuntimeError('SSH backup differs')
        else:
            with backup.open('xb') as stream:
                os.fchmod(stream.fileno(),0o600);stream.write(before);stream.flush();os.fsync(stream.fileno())
        fd,name=tempfile.mkstemp(dir=AUTHORIZED.parent,prefix='.upload-mirror-key-')
        try:
            with os.fdopen(fd,'wb') as stream:
                os.fchmod(stream.fileno(),0o600);stream.write(after);stream.flush();os.fsync(stream.fileno())
            if AUTHORIZED.read_bytes()!=before:raise RuntimeError('SSH keys changed before publication')
            os.replace(name,AUTHORIZED)
            parent=os.open(AUTHORIZED.parent,os.O_RDONLY|os.O_DIRECTORY)
            try:os.fsync(parent)
            finally:os.close(parent)
        finally:
            if Path(name).exists():Path(name).unlink()
    print('SSH_MIRROR_KEY_'+('APPLIED' if args.apply else 'CHECKED')+' owner_key_and_key_material_unchanged')


if __name__=='__main__':main()
