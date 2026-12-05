"""Bounded local filesystem regression checks. No production paths or DB are used."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import types
import unittest
import uuid

if os.name == 'nt':
    sys.modules.setdefault('pwd', types.SimpleNamespace())
spec = importlib.util.spec_from_file_location('private_uploads', Path(__file__).with_name('private_uploads.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
WORKSPACE = Path(__file__).resolve().parents[2]
FIXTURE = WORKSPACE / 'output' / 'ha-private-review' / ('tests-' + uuid.uuid4().hex)
assert FIXTURE.resolve().is_relative_to(WORKSPACE / 'output')
FIXTURE.mkdir(parents=True)
KEY = '11111111-1111-4111-8111-111111111111'


class PrivateUploadChecks(unittest.TestCase):
    def fixture(self):
        root = FIXTURE / uuid.uuid4().hex
        root.mkdir()
        (root / KEY).mkdir()
        return root

    def row(self, size=8, received=8):
        return {'id': KEY, 'size': size, 'received_size': received, 'status': 'complete'}

    def state(self, root):
        data = b'12345678'
        (root / KEY / '0.part').write_bytes(data)
        return {'version': 1, 'quotaBytes': module.QUOTA, 'lsn': '0/ABCD',
                'uploads': [self.row()], 'parts': [{'path': KEY + '/0.part', 'size': 8,
                'sha256': hashlib.sha256(data).hexdigest()}]}

    def test_committed_offsets_and_quota(self):
        self.assertEqual(module.expected_parts([self.row()]), {KEY + '/0.part': 8})
        with self.assertRaises(RuntimeError):
            module.expected_parts([self.row(), self.row()])
        with self.assertRaises(RuntimeError):
            module.expected_parts([self.row(module.CHUNK + 1, module.CHUNK - 1)])
        rows = [dict(self.row(1024**3, 0), id=str(uuid.uuid4()), status='active') for _ in range(3)]
        with self.assertRaises(RuntimeError):
            module.expected_parts(rows)

    def test_full_manifest_and_corruption(self):
        root = self.fixture()
        state = self.state(root)
        module.verify_tree(root, state)
        (root / KEY / '0.part').write_bytes(b'87654321')
        with self.assertRaises(RuntimeError):
            module.verify_tree(root, state)

    def test_extra_file_and_traversal_rejected(self):
        root = self.fixture()
        state = self.state(root)
        (root / KEY / 'unexpected').write_bytes(b'preserve')
        with self.assertRaises(RuntimeError):
            module.verify_tree(root, state)
        self.assertFalse(module.valid_part('../outside.part'))
        self.assertFalse(module.valid_part(KEY + '/../../outside.part'))
        self.assertFalse(module.valid_part(KEY + '/1.part'))

    def test_atomic_hard_link_publication(self):
        source = self.fixture()
        target = self.fixture()
        state = self.state(source)
        module.link_part(source / KEY / '0.part', target / KEY / '0.part', 8)
        module.verify_tree(target, state)
        self.assertEqual((source / KEY / '0.part').stat().st_ino,
                         (target / KEY / '0.part').stat().st_ino)

    def test_prune_only_owned_exact_copy(self):
        root = self.fixture()
        state = self.state(root)
        unknown = root / KEY / '8388608.part'
        unknown.write_bytes(b'unknown-user-data')
        module.owned_prune(root, state, set())
        self.assertTrue(unknown.exists())
        self.assertFalse((root / KEY / '0.part').exists())
        root2 = self.fixture()
        state2 = self.state(root2)
        (root2 / KEY / '0.part').write_bytes(b'changed!')
        with self.assertRaises(RuntimeError):
            module.owned_prune(root2, state2, set())
        self.assertTrue((root2 / KEY / '0.part').exists())


if __name__ == '__main__':
    unittest.main()
