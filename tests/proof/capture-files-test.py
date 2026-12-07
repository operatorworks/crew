#!/usr/bin/env python3
"""Unprivileged real filesystem/archive tests, deliberately not a PG qualification."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import pwd
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
import uuid

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('capture', Path(__file__).resolve().parents[2] / 'deploy/vm/capture-files.py')
capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capture)


class FilesystemTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='crew-capture-test-')
        self.base = Path(self.temporary.name)
        self.root = self.base / 'state'
        self.root.mkdir(mode=0o750)

    def tearDown(self):
        self.temporary.cleanup()

    def entries(self, maximum=1024 * 1024, count=100):
        return capture.inspect_tree([(self.root, 'state/sdk')], maximum, count)

    def test_sqlite_wal_unicode_modes_links_and_raw_bytes_roundtrip(self):
        # Abrupt exit leaves a genuine committed WAL after the writer is gone.
        code = '''import os,sqlite3,sys
db=sqlite3.connect(sys.argv[1])
db.execute("PRAGMA journal_mode=WAL")
db.execute("CREATE TABLE sessions(value BLOB)")
db.execute("INSERT INTO sessions VALUES (?)", (b"private\\x00session\\xff",))
db.commit()
os._exit(0)
'''
        subprocess.run([sys.executable, '-c', code, str(self.root / 'sessions.sqlite')], check=True)
        self.assertTrue((self.root / 'sessions.sqlite-wal').exists())
        receipt = self.root / 'résumé 日本語.json'
        raw_receipt = b'{"inode":12345,"birthNs":998877,"opaque":"keep"}\n'
        receipt.write_bytes(raw_receipt)
        receipt.chmod(0o640)
        os.link(receipt, self.root / 'receipt-alias')
        (self.root / 'current').symlink_to(receipt.name)
        stale = socket.socket(socket.AF_UNIX)
        stale.bind(str(self.root / 'old.sock')); stale.close()
        image = self.base / 'logical-image'
        raw_image = os.urandom(1024 * 1024) + bytes(range(256)) * 4096
        image.write_bytes(raw_image); image.chmod(0o600)
        expected_files = {entry.name: entry.read_bytes() for entry in self.root.iterdir()
                          if entry.is_file() and not entry.is_symlink()}
        bundle = self.base / 'native.tar.gz'
        with bundle.open('wb') as stream, capture.archive_file(stream, 8 * 1024 * 1024) as archive:
            sha = capture.add_regular(archive, image, 'workspace/image.ext4', image.stat(), hash_bytes=True)
            capture.add_tree(archive, self.entries())
            capture.metadata(archive, 'metadata.json', {'uuid': 'owned-fixture', 'sha256': sha})
        self.assertEqual(sha, hashlib.sha256(raw_image).hexdigest())
        restored = self.base / 'restored'; restored.mkdir()
        with tarfile.open(bundle, 'r:gz') as archive:
            names = archive.getnames()
            self.assertNotIn('state/sdk/old.sock', names)
            self.assertTrue(all(not name.startswith('/') and '..' not in name.split('/') for name in names))
            self.assertEqual(archive.getmember('workspace/image.ext4').type, tarfile.REGTYPE)
            info = archive.getmember('state/sdk/' + receipt.name)
            self.assertEqual((info.mode, info.uid, info.gid), (0o640, os.getuid(), os.getgid()))
            archive.extractall(restored, filter='fully_trusted')
        target = restored / 'state/sdk'
        for name, data in expected_files.items():
            self.assertEqual((target / name).read_bytes(), data)
        self.assertEqual((restored / 'workspace/image.ext4').read_bytes(), raw_image)
        self.assertEqual((target / receipt.name).read_bytes(), raw_receipt)
        self.assertEqual(stat.S_IMODE((target / receipt.name).stat().st_mode), 0o640)
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o750)
        self.assertEqual((target / receipt.name).stat().st_ino, (target / 'receipt-alias').stat().st_ino)
        self.assertEqual(os.readlink(target / 'current'), receipt.name)
        with sqlite3.connect(target / 'sessions.sqlite') as db:
            self.assertEqual(db.execute('SELECT value FROM sessions').fetchone()[0], b'private\x00session\xff')

    def test_hardlinks_across_declared_roots_preserved(self):
        other = self.base / 'other'; other.mkdir()
        (self.root / 'file').write_bytes(b'opaque bytes')
        os.link(self.root / 'file', other / 'file')
        entries = capture.inspect_tree([(self.root, 'state/a'), (other, 'state/b')], 100, 10)
        output = io.BytesIO()
        with capture.archive_file(output, 8192) as archive:
            capture.add_tree(archive, entries)
        with tarfile.open(fileobj=io.BytesIO(output.getvalue())) as archive:
            self.assertTrue(archive.getmember('state/b/file').islnk())
            self.assertEqual(archive.getmember('state/b/file').linkname, 'state/a/file')

    def test_external_hardlink_rejected_before_copy(self):
        secret = self.base / 'credential'; secret.write_bytes(b'never read')
        os.link(secret, self.root / 'looks-like-state')
        with self.assertRaisesRegex(ValueError, 'External hardlink'):
            self.entries()

    def test_escaping_and_absolute_symlinks_rejected(self):
        for target in ('../credential', '/etc/passwd'):
            link = self.root / 'escape'; link.symlink_to(target)
            with self.assertRaises(ValueError):
                self.entries()
            link.unlink()
        (self.root / 'nested').mkdir()
        (self.root / 'nested/escape').symlink_to('../../credential')
        with self.assertRaises(ValueError):
            self.entries()

    def test_fifo_rejected(self):
        os.mkfifo(self.root / 'pipe')
        with self.assertRaisesRegex(ValueError, 'device or FIFO'):
            self.entries()

    def test_byte_and_file_caps(self):
        (self.root / 'data').write_bytes(b'x' * 100)
        with self.assertRaisesRegex(ValueError, 'logical byte'):
            self.entries(maximum=99)
        with self.assertRaisesRegex(ValueError, 'file limit'):
            self.entries(count=1)
        self.assertEqual(len(self.entries(maximum=100, count=2)), 2)

    def test_output_cap_leaves_prior_backup_unchanged(self):
        prior = self.base / 'old-generation'; prior.mkdir()
        old = prior / 'native.tar.gz'; old.write_bytes(os.urandom(4096))
        old_hash = hashlib.sha256(old.read_bytes()).hexdigest()
        (self.root / 'data').write_bytes(os.urandom(32768))
        output = self.base / 'new.tar.gz'
        with self.assertRaisesRegex(ValueError, 'byte limit'):
            with output.open('wb') as stream, capture.archive_file(stream, 1000) as archive:
                capture.add_tree(archive, self.entries())
        self.assertLessEqual(output.stat().st_size, 1000)
        self.assertEqual(hashlib.sha256(old.read_bytes()).hexdigest(), old_hash)

    def test_changed_source_detected(self):
        path = self.root / 'session'; path.write_bytes(b'first')
        entries = self.entries()
        path.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'Source changed'):
            with capture.archive_file(io.BytesIO(), 8192) as archive:
                capture.add_tree(archive, entries)

    def test_nanosecond_timestamp_in_archive(self):
        path = self.root / 'session'
        path.write_bytes(b'closed session')
        value = 1700000000123456789
        os.utime(path, ns=(value, value))
        output = io.BytesIO()
        with capture.archive_file(output, 8192) as archive:
            capture.add_tree(archive, self.entries())
        with tarfile.open(fileobj=io.BytesIO(output.getvalue())) as archive:
            self.assertEqual(archive.getmember('state/sdk/session').pax_headers['mtime'],
                             '1700000000.123456789')

    def test_owned_command_cap_timeout_and_reaping(self):
        for timeout, maximum, body in ((10, 10, 'os.write(1,b"x"*8192); time.sleep(60)'),
                                       (0.25, 1024, 'time.sleep(60)')):
            pidfile = self.base / ('child-' + str(maximum))
            script = 'import os,sys,time; open(sys.argv[1],"w").write(str(os.getpid())); ' + body
            with self.assertRaises(ValueError):
                capture.owned_command([sys.executable, '-I', '-S', '-c', script, str(pidfile)],
                    io.BytesIO(), maximum, self.base, env={'PATH': '/usr/bin:/bin'}, timeout=timeout)
            with self.assertRaises(ProcessLookupError):
                os.kill(int(pidfile.read_text()), 0)

    def test_owned_command_termination_reaps_child(self):
        helper = self.base / 'owned-command.py'
        helper.write_text('''import importlib.util,io,signal,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location('capture',sys.argv[1])
c=importlib.util.module_from_spec(spec);spec.loader.exec_module(c)
signal.signal(signal.SIGTERM,c.interrupted)
signal.signal(signal.SIGHUP,c.interrupted)
try:
 c.owned_command([sys.executable,'-I','-S','-c',
  'import os,sys,time;open(sys.argv[1],"w").write(str(os.getpid()));time.sleep(60)',sys.argv[2]],
  io.BytesIO(),1024,Path(sys.argv[3]),env={'PATH':'/usr/bin:/bin'})
except c.CaptureInterrupted:
 sys.exit(17)
''')
        for signum in (signal.SIGTERM, signal.SIGHUP):
            pidfile = self.base / ('termination-' + str(signum))
            process = subprocess.Popen([sys.executable, '-I', '-S', str(helper), capture.__file__,
                                        str(pidfile), str(self.base)])
            try:
                deadline = time.monotonic() + 5
                while not pidfile.exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue(pidfile.exists())
                child = int(pidfile.read_text())
                process.send_signal(signum)
                self.assertEqual(process.wait(timeout=10), 17)
                with self.assertRaises(ProcessLookupError):
                    os.kill(child, 0)
            finally:
                if process.poll() is None:
                    process.kill(); process.wait()

    def test_whole_account_home_refused(self):
        request = self.request()
        request['stateRoots'][0]['path'] = pwd.getpwuid(os.getuid()).pw_dir
        with self.assertRaisesRegex(ValueError, 'whole account homes'):
            capture.schema(request)

    def test_service_owned_ancestors_allow_explicit_subtree(self):
        # /tmp intentionally fails the production parent checks; use our real
        # account home to exercise the same ownership boundary as worker/jobs.
        with tempfile.TemporaryDirectory(dir=Path.home(), prefix='.crew-capture-test-') as temporary:
            path = Path(temporary) / 'jobs'; path.mkdir(mode=0o700)
            capture.protected(path, directory=True, uid=os.getuid(), gid=os.getgid(),
                              service_ancestors=True)
            with self.assertRaises(ValueError):
                capture.protected(path, directory=True, uid=os.getuid(), gid=os.getgid())

    def test_installer_deployment_paths_include_user_manager(self):
        installation = str(uuid.uuid4())
        commit = 'a' * 40
        path = self.base / 'deployment.json'
        path.write_text(json.dumps({'version': 1, 'installationId': installation,
            'hostname': 'crew.example.test', 'applicationCommit': commit, 'lockfileSha256': 'b' * 64,
            'release': '/opt/crew/releases/' + commit, 'runtime': '/opt/crew/runtime/' + commit + '/bin',
            'tools': {'node': 'c' * 64},
            'managedFiles': {'etc/systemd/system/user@2001.service.d/crew-delegate.conf': 'd' * 64},
            'servicesActivated': False, 'runtimeQualified': False}))
        self.assertEqual(capture.deployment_record({'deploymentFile': str(path),
                          'installationId': installation})['applicationCommit'], commit)

    def test_extended_attributes_refused_if_available(self):
        path = self.root / 'data'; path.write_bytes(b'bytes')
        try:
            os.setxattr(path, 'user.crew-test', b'opaque')
        except OSError:
            self.skipTest('Owned test filesystem does not support xattrs')
        with self.assertRaisesRegex(ValueError, 'Extended attributes'):
            self.entries()

    def request(self):
        return {'version': 1, **{key: str(uuid.uuid4()) for key in
                ('installationId', 'sourceInstance', 'generation', 'bootId')},
            'deploymentFile': '/var/lib/crew/deployment.json', 'imageReference': 'ubuntu-noble-test',
            'postgres': {'socketDirectory': str(self.base / 'socket'), 'port': 5432,
                'binaryDirectory': str(self.base / 'bin'), 'systemIdentifier': '12345',
                'application': 'crew', 'persistence': 'temporal', 'visibility': 'visibility'},
            'workspace': {'path': str(self.base / 'image'), 'uuid': str(uuid.uuid4()), 'bytes': 256 * 1024 ** 2},
            'stateRoots': [{'id': 'sdk', 'path': str(self.root), 'uid': os.getuid(), 'gid': os.getgid()}],
            'publicRoots': ['/etc/crew/public'], 'publicFiles': [],
            'diagnosticsDirectory': str(self.base / 'diagnostics'),
            'limits': {key: 1024 * 1024 for key in
                ('applicationBytes', 'temporalBytes', 'nativeBytes', 'configurationBytes', 'stateBytes')} |
                {'stateFiles': 100}}

    def test_strict_request_boundaries(self):
        capture.schema(self.request())
        changes = [('version', True), ('extra', 'metadata'), ('publicRoots', ['/etc/crew']),
                   ('publicFiles', ['/etc/crew/private/provider.json']), ('stateRoots', []),
                   ('imageReference', 'hidden\nvalue')]
        for key, value in changes:
            request = self.request(); request[key] = value
            if key == 'stateRoots':
                # Empty roots are allowed, but homes are not capture roots.
                request[key] = [{'id': 'sdk', 'path': '/root', 'uid': 0, 'gid': 0}]
            with self.subTest(key=key), self.assertRaises(ValueError):
                capture.schema(request)
        for field, value in [('applicationBytes', False), ('stateFiles', 1000001), ('nativeBytes', 0)]:
            request = self.request(); request['limits'][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                capture.schema(request)
        request = self.request(); request['postgres']['persistence'] = 'crew'
        with self.assertRaises(ValueError):
            capture.schema(request)
        with self.assertRaises(ValueError):
            capture.json_read(b'{"version":1,"version":2}')
        (self.base / 'alias').symlink_to(self.root, target_is_directory=True)
        request = self.request(); request['stateRoots'][0]['path'] = str(self.base / 'alias')
        with self.assertRaises(ValueError):
            capture.schema(request)

    @unittest.skipIf(os.getuid() == 0, 'This test checks unprivileged refusal')
    def test_cli_refuses_unprivileged_without_changes_or_path_leaks(self):
        request = self.base / 'private-request.json'; request.write_text(json.dumps(self.request()))
        destination = self.base / 'generation'; destination.mkdir()
        old = self.base / 'old-backup'; old.write_bytes(b'keep existing')
        result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[2] / 'deploy/vm/capture-files.py'),
            '--request', str(request), '--destination', str(destination)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, '')
        self.assertNotIn(str(self.base), result.stderr)
        self.assertEqual(list(destination.iterdir()), [])
        self.assertEqual(old.read_bytes(), b'keep existing')


if __name__ == '__main__':
    unittest.main(verbosity=2)
