"""Pure parser/guard regression checks, never SSH or production paths."""
import os
from pathlib import Path
import sys
import types
import unittest
from unittest import mock

if os.name=='nt':sys.modules.setdefault('pwd',types.SimpleNamespace())
sys.path.insert(0,str(Path(__file__).resolve().parent))
import upload_mirror as mirror
import patch_mirror_ssh_key as key_patch

KEY='11111111-1111-4111-8111-111111111111'
HASH='a'*64


class MirrorTrustChecks(unittest.TestCase):
    def test_exact_ack(self):
        self.assertEqual(mirror.parse_ack(f'trlka-upload-ack {KEY} {HASH}'),(KEY,HASH))

    def test_malicious_commands_rejected(self):
        for command in [f'trlka-upload-ack {KEY} {HASH}\n',f'trlka-upload-ack {KEY} {HASH};id',
                        f'trlka-upload-ack ../etc/passwd {HASH}',f'trlka-upload-ack {KEY} wrong',
                        f'trlka-upload-ack {KEY} {HASH} extra',f'trlka-upload-ack "{KEY}" {HASH}',
                        f'trlka-upload-ack  {KEY} {HASH}',f'trlka-upload-ack {KEY} $(id)',
                        'sh -c id',f'trlka-upload-ack {KEY}\r {HASH}']:
            with self.subTest(command=command),self.assertRaises(RuntimeError):mirror.parse_ack(command)

    def test_unprivileged_endpoint_rejected(self):
        with mock.patch.object(mirror.os,'geteuid',return_value=1001,create=True),self.assertRaises(RuntimeError):mirror.ssh_command()

    def test_existing_readonly_rsync_delegation_unchanged(self):
        command='rsync --server --sender -logDtpre.iLsfxCIvu . ./'
        with mock.patch.object(mirror.os,'geteuid',return_value=0,create=True),mock.patch.dict(os.environ,{'SSH_ORIGINAL_COMMAND':command}),mock.patch.object(mirror.os,'execv',side_effect=OSError('intercepted')) as execute:
            with self.assertRaises(OSError):mirror.ssh_command()
            execute.assert_called_once_with('/usr/bin/rrsync',['rrsync','-ro',str(mirror.private.EXPORT)])
            self.assertEqual(os.environ['SSH_ORIGINAL_COMMAND'],command)

    def test_no_shell_tokens_even_on_rsync_prefix(self):
        with mock.patch.object(mirror.os,'geteuid',return_value=0,create=True):
            for suffix in [';id','\nsh','|id','$(id)','`id`']:
                with mock.patch.dict(os.environ,{'SSH_ORIGINAL_COMMAND':'rsync --server --sender '+suffix}),self.assertRaises(RuntimeError):mirror.ssh_command()

    def test_key_bytes_and_every_other_restriction_preserved(self):
        owner=b'ssh-ed25519 OWNER_PUBLIC_KEY owner\n'
        peer=b'from="10.73.54.2",restrict,'+key_patch.OLD+b' ssh-ed25519 RESERVE_PUBLIC_KEY peer\n'
        value=key_patch.proposed(owner+peer)
        self.assertEqual(value.splitlines()[0],owner.rstrip(b'\n'))
        self.assertEqual(value.replace(key_patch.NEW,key_patch.OLD),owner+peer)
        self.assertIn(b'from="10.73.54.2",restrict,',value)
        with self.assertRaises(RuntimeError):key_patch.proposed(owner+peer+peer)
        with self.assertRaises(RuntimeError):key_patch.proposed(owner)


if __name__=='__main__':unittest.main()
