"""Create review-only patched HA files from captured originals; never install them."""
import difflib
import hashlib
import json
from pathlib import Path
import sys


def replace_once(text, old, new):
    if text.count(old) != 1:
        raise RuntimeError('Captured HA source differs; review the new baseline')
    return text.replace(old, new, 1)


def main():
    before, output = map(Path, sys.argv[1:])
    if output.exists():
        raise RuntimeError('Choose a new review directory')
    output.mkdir(parents=True)
    sources = {}
    changes = {}
    for name in ['primary-export.sh', 'reserve-sync.sh', 'snapshot_manifest.py', 'auto_failover.py']:
        sources[name] = (before / name).read_text()
        changes[name] = sources[name]
    changes['primary-export.sh'] = replace_once(changes['primary-export.sh'],
        'python3 /usr/local/lib/trlka-ha/snapshot_manifest.py create "$root"',
        'python3 /usr/local/lib/trlka-ha/private_uploads.py export\n'
        'python3 /usr/local/lib/trlka-ha/snapshot_manifest.py create "$root"')
    changes['reserve-sync.sh'] = replace_once(changes['reserve-sync.sh'],
        '# Download into staging first;',
        'python3 /usr/local/lib/trlka-ha/private_uploads.py pull-check\n# Download into staging first;')
    changes['reserve-sync.sh'] = replace_once(changes['reserve-sync.sh'],
        'rsync -aH --delete --timeout=120 -e "$ssh" root@10.73.54.1:./ "$root/"',
        'rsync -aH --delete --exclude=/upload-mirror/*** --exclude=/private/*** --timeout=120 -e "$ssh" root@10.73.54.1:./ "$root/"\n'
        'install -d -m 700 "$root/private/chat-uploads"\n'
        'rsync -aH --delete --chown=freetalk:freetalk --chmod=D700,F600 --link-dest=/var/lib/freetalk/chat-uploads --timeout=120 -e "$ssh" root@10.73.54.1:private/chat-uploads/ "$root/private/chat-uploads/"')
    changes['reserve-sync.sh'] = replace_once(changes['reserve-sync.sh'],
        'python3 - "$digest" <<\'PY\'',
        'python3 /usr/local/lib/trlka-ha/private_uploads.py import\n'
        'python3 - "$digest" <<\'PY\'')
    manifest = changes['snapshot_manifest.py']
    manifest = replace_once(manifest,
        "PAYLOAD=('api','www','config','caddy','server.bundle.mjs','Caddyfile.failover')",
        "BASE_PAYLOAD=('api','www','config','caddy','server.bundle.mjs','Caddyfile.failover')\n"
        "PAYLOAD=BASE_PAYLOAD+('private','private-uploads.json')")
    manifest = replace_once(manifest, 'def entries(root):', 'def entries(root,payload=PAYLOAD):')
    manifest = replace_once(manifest, 'for name in PAYLOAD:', 'for name in payload:')
    manifest = replace_once(manifest,
        "if manifest.get('version')!=1 or entries(root)!=manifest.get('entries'):",
        "version=manifest.get('version')\n    payload=BASE_PAYLOAD if version==1 else PAYLOAD\n"
        "    if version not in (1,2) or entries(root,payload)!=manifest.get('entries'):")
    manifest = replace_once(manifest, "manifest={'version':1,", "manifest={'version':2,")
    changes['snapshot_manifest.py'] = manifest
    controller = changes['auto_failover.py']
    controller = replace_once(controller,
        "and config.read_bytes()==(root/'Caddyfile.failover').read_bytes())",
        "and config.read_bytes()==(root/'Caddyfile.failover').read_bytes()\n"
        "                and self.private_uploads_ready())")
    controller = replace_once(controller, '    def freeze_sync(self):',
        "    def private_uploads_ready(self):\n"
        "        try:\n"
        "            run('python3','/usr/local/lib/trlka-ha/private_uploads.py','check',timeout=20)\n"
        "            return True\n"
        "        except Exception:return False\n"
        "    def check_private_uploads_before_promotion(self):\n"
        "        run('python3','/usr/local/lib/trlka-ha/private_uploads.py','promotion-check',timeout=45)\n"
        "    def freeze_sync(self):")
    controller = replace_once(controller,
        '            self.runtime.freeze_sync()\n            self.db.promote()',
        '            self.runtime.freeze_sync()\n'
        '            self.runtime.check_private_uploads_before_promotion()\n'
        '            self.db.promote()')
    controller = replace_once(controller,
        "        run('systemctl','stop','trlka-ha-sync.timer')",
        "        run('systemctl','stop','trlka-upload-pull.timer','trlka-upload-pull.service',timeout=10)\n"
        "        run('systemctl','stop','trlka-ha-sync.timer')")
    changes['auto_failover.py'] = controller
    metadata = {}
    for name, text in changes.items():
        (output / name).write_text(text, newline='\n')
        (output / (name + '.patch')).write_text(''.join(difflib.unified_diff(
            sources[name].splitlines(True), text.splitlines(True),
            fromfile=name + '.before', tofile=name + '.proposed')), newline='\n')
        metadata[name] = {'beforeSHA256': hashlib.sha256(sources[name].encode()).hexdigest(),
                          'afterSHA256': hashlib.sha256(text.encode()).hexdigest()}
    (output / 'patch-source-hashes.json').write_text(json.dumps(metadata, indent=2)+'\n')
    print(json.dumps({'reviewOnly': True, 'files': list(changes), 'output': str(output)}))


if __name__ == '__main__':
    main()
