import json
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest
import uuid

from journal import Journal, advance_generation, initialize_identity

BACKEND = Path(__file__).resolve().with_name("fake-backend")


class ProtocolTests(unittest.TestCase):
    def test_rectangular_render_and_ordered_edit(self):
        catalog = json.loads(subprocess.check_output([BACKEND, "describe"]))
        model, = catalog["models"]
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp)
            request = {"model": model["id"], "action": "generate", "prompt": "sample", "inputs": [],
                       "settings": {**model["actions"]["generate"]["defaults"], "width": 96}}
            def render():
                (job / "request.json").write_text(json.dumps(request))
                started = subprocess.check_output([BACKEND, "run"], cwd=job)
                self.assertEqual(json.loads(started), {"event": "started"})
                data = (job / "result.png").read_bytes()
                self.assertEqual(struct.unpack(">II", data[16:24]), (96, 64))
                return data
            first = render()
            request["prompt"] = "second"
            second = render()
            request.update(action="edit", inputs=["input-0.png", "input-1.png"])
            for name, data in zip(request["inputs"], (first, second)):
                (job / name).write_bytes(data)
            before = render()
            for name, data in zip(request["inputs"], (second, first)):
                (job / name).write_bytes(data)
            self.assertNotEqual(before, render())

    def test_restore_fences_and_quarantines(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "journal"
            identity_path = root / "generation"
            old = initialize_identity(identity_path)
            journal = Journal(path, old, initialize=True)
            op = str(uuid.uuid4())
            journal.accept(op, b"original", old)
            self.assertEqual(journal.accept(op, b"original", old)["state"], "accepted")
            with self.assertRaises(ValueError):
                journal.accept(op, b"changed", old)
            journal.claim()
            new = advance_generation(identity_path)
            restored = Journal(path, new, restore=True)
            self.assertEqual(restored.status(op)["state"], "indeterminate")
            with self.assertRaises(ValueError):
                restored.accept(op, b"original", old)
            self.assertIsNone(restored.claim())

    def test_prestart_deadline_and_cancel_tombstone(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            identity = initialize_identity(root / "identity")
            journal = Journal(root / "journal", identity, initialize=True)
            op = str(uuid.uuid4())
            response = journal.accept(op, b"fixture", identity)
            with journal.transaction() as conn:
                conn.execute("UPDATE operations SET deadline=0")
            self.assertIsNone(journal.claim())
            self.assertEqual(journal.status(op)["state"], "not_started")
            second = str(uuid.uuid4())
            journal.cancel(second, response["digest"])
            self.assertEqual(journal.accept(second, b"fixture", identity)["state"], "cancelled")
            self.assertIsNone(journal.claim())

    def test_daemon_parent_death_cleans_backend_descendants(self):
        import os
        import signal
        import sys
        import time

        helper = Path(__file__).resolve().with_name("backend-child.py")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pidfile = root / "child.pid"
            parent_program = """
import os, subprocess, sys, time
backend = "import subprocess,sys,time; p=subprocess.Popen([sys.executable,'-S','-c','import time;time.sleep(150)']); open(sys.argv[1],'w').write(str(p.pid));time.sleep(150)"
subprocess.Popen([sys.executable,'-BS',sys.argv[1],str(os.getpid()),sys.executable,'-BS','-c',backend,sys.argv[2]],start_new_session=True)
time.sleep(150)
"""
            parent = subprocess.Popen([sys.executable, "-BS", "-c", parent_program, helper, pidfile])
            pid = None
            try:
                for _ in range(200):
                    if pidfile.exists() and pidfile.read_text():
                        pid = int(pidfile.read_text())
                        break
                    time.sleep(.025)
                self.assertIsNotNone(pid)
                parent.kill()
                parent.wait(timeout=4)
                stat = Path(f"/proc/{pid}/stat")
                for _ in range(100):
                    if not stat.exists() or stat.read_text().split(") ", 1)[1].startswith("Z"):
                        break
                    time.sleep(.025)
                else:
                    self.fail("backend descendant survived its daemon")
            finally:
                if parent.poll() is None:
                    parent.kill()
                    parent.wait()
                if pid:
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass

    def test_resource_exhaustion_survives_restart_and_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            identity = initialize_identity(root / "identity")
            journal = Journal(root / "journal", identity, initialize=True)
            op = str(uuid.uuid4())
            journal.accept(op, b"fixture", identity)
            with journal.transaction() as conn:
                conn.execute("UPDATE operations SET state='resource_exhausted',body=NULL WHERE id=?", (op,))
            restarted = Journal(root / "journal", identity)
            receipt = restarted.accept(op, b"fixture", identity)
            self.assertEqual((receipt["state"], receipt["reason"]), ("failed", "resource_exhausted"))
            self.assertIsNone(restarted.claim())
