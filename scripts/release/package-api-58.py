"""Package only verified API files, with safe, platform-independent Unix permissions."""
from hashlib import sha256
from pathlib import Path
import gzip
import json
import sys
import tarfile

source, metadata_path, output = map(Path, sys.argv[1:])
metadata = json.loads(metadata_path.read_bytes())
assert metadata['version'] == '0.4.0-beta.58'
allowed = {'dist', 'migrations', 'vendor', 'package.json', 'package-lock.json'}
assert {path.name for path in source.iterdir()} == allowed
files = {path.relative_to(source).as_posix(): path for path in source.rglob('*') if path.is_file()}
assert set(files) == set(metadata['sha256'])
for name, path in files.items():
    assert not path.is_symlink()
    assert sha256(path.read_bytes()).hexdigest() == metadata['sha256'][name]
with output.open('xb') as raw:
    with gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode='w', format=tarfile.PAX_FORMAT) as archive:
            for path in sorted(source.rglob('*')):
                assert not path.is_symlink()
                info = archive.gettarinfo(str(path), path.relative_to(source).as_posix())
                assert info.isfile() or info.isdir()
                info.uid = info.gid = info.mtime = 0
                info.uname = info.gname = 'root'
                info.mode = 0o755 if info.isdir() else 0o644
                if info.isfile():
                    with path.open('rb') as data:
                        archive.addfile(info, data)
                else:
                    archive.addfile(info)
print(json.dumps({'archive': str(output), 'bytes': output.stat().st_size,
                  'sha256': sha256(output.read_bytes()).hexdigest(),
                  'version': metadata['version'], 'source': metadata['source'],
                  'files': len(files), 'directoryMode': '0755', 'fileMode': '0644'}))
