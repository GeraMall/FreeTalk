"""Prepare scoped log-only changes, never write live Caddy configuration."""
from pathlib import Path
import difflib
import hashlib
import json
import sys

MATCHER = ("\t@trlka_private_download path_regexp ^/(?:api/)?v1/messages/[A-Fa-f0-9-]{36}/file$\n"
           "\tlog_skip @trlka_private_download\n")


def main():
    before, destination = map(Path, sys.argv[1:])
    if destination.exists():
        raise RuntimeError('Choose a new review directory')
    destination.mkdir(parents=True)
    metadata = {}
    for role, anchor in [('primary', '(trlka_api) {\n'),
                         ('reserve', 'freetalk.191-44-38-60.sslip.io {\n')]:
        filename = 'Caddyfile-' + role
        original = (before / filename).read_text()
        if original.count(anchor) != 1:
            raise RuntimeError('Caddy source changed; review actual configuration')
        proposed = original.replace(anchor, anchor + MATCHER, 1)
        (destination / filename).write_text(proposed, newline='\n')
        (destination / (filename + '.patch')).write_text(''.join(difflib.unified_diff(
            original.splitlines(True), proposed.splitlines(True),
            fromfile=filename+'.before', tofile=filename+'.proposed')), newline='\n')
        metadata[role] = {'beforeSHA256': hashlib.sha256(original.encode()).hexdigest(),
                          'afterSHA256': hashlib.sha256(proposed.encode()).hexdigest()}
    (destination / 'source-hashes.json').write_text(json.dumps(metadata, indent=2)+'\n')
    print(json.dumps({'reviewOnly': True, 'output': str(destination)}))


if __name__ == '__main__':
    main()
