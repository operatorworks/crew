"""Exercise accepted operations with the real adapter and a CPU runner."""

import hashlib
import json
import os
from pathlib import Path
import signal
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import uuid

from components import HERE

DAEMON = HERE.parents[1] / "image-daemon"
sys.path.insert(0, str(DAEMON))
from test_service import SocketConnection


class DaemonRecoveryTests(unittest.TestCase):
    def exercise(self, scenario, model):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / "state"
            state.mkdir()
            (root / "gpu.lock").touch()
            settings = dict(width=512, height=512, steps=1, seed=0)
            qualified = root / "qualified-images"
            qualified.mkdir()
            manifest = []
            if model == "z-image-turbo":
                manifest = json.loads((HERE / "z-image-turbo.json").read_bytes())
                (root / "z-image-turbo.json").write_text(json.dumps(manifest))
            else:
                (root / "manifests").mkdir()
                (root / "manifests" / (model + ".json")).write_text(json.dumps(manifest))
            record = dict(manifest=manifest, size=512, steps=1, seed=0)
            (qualified / (model + ".json")).write_text(json.dumps(record))
            wrapper = root / "adapter"
            wrapper.write_text(f"""#!/usr/bin/python3 -BS
import json, os, runpy, sys
from pathlib import Path
sys.path.insert(0, {str(HERE)!r})
import resources
resources.space_ok = resources.headroom = lambda: True
run = runpy.run_path({str(HERE / "image-backend")!r})['run']
run.__globals__.update(HERE=Path({directory!r}),verify_components=lambda *_: None)
if sys.argv[1] == 'describe':
    print(json.dumps(dict(version=1,complete=True,models=[run.__globals__['describe']({model!r})])))
else:
    Path({str(root / "adapter.pid")!r}).write_text(str(os.getpid()))
    sys.exit(run())
""")
            wrapper.chmod(0o700)
            runner = root / "isolated-comfy"
            runner.write_text(f"""#!/usr/bin/python3 -BS
import os, sys, time, runpy, struct, zlib
from pathlib import Path
sys.path.insert(0, {str(HERE)!r})
from context_failure import publish
spool = Path(os.environ['OP_SPARK_SPOOL'])
root = Path({directory!r})
if not (root/'first').exists():
    (root/'first').touch()
    publish(spool, {"flux_context" if model == "flux1-dev" else "comfy_startup"!r})
    sys.exit(1)
if {scenario!r} == 'kill':
    (root/'runner.pid').write_text(str(os.getpid()))
    time.sleep(60)
chunk = runpy.run_path({str(DAEMON / "fake-backend")!r})['chunk']
(spool/'result.png').write_bytes(b'\\x89PNG\\r\\n\\x1a\\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',512,512,8,2,0,0,0))
    +chunk(b'IDAT',zlib.compress(bytes((1+512*3)*512)))+chunk(b'IEND',b''))
""")
            runner.chmod(0o700)
            env = dict(
                os.environ,
                OP_SPARK_STATE=directory,
                OP_MODEL_ROOT=directory,
                OP_SPARK_GPU_LOCK=str(root / "gpu.lock"),
            )
            def check_ready():
                catalog = json.loads(subprocess.check_output([wrapper, "describe"], env=env))
                self.assertEqual(catalog["models"][0]["state"], "ready")

            entry = DAEMON / "service.py"
            if scenario == "deadline":
                entry = root / "daemon.py"
                entry.write_text(f"""import sys, runpy, time
sys.path.insert(0, {str(DAEMON)!r})
from journal import Journal
original = Journal.accept
def accept(self, operation, body, expected):
    result = original(self, operation, body, expected)
    with self.transaction() as conn:
        conn.execute('UPDATE operations SET deadline=? WHERE id=?',(time.time()+2,operation))
    return result
Journal.accept = accept
runpy.run_path({str(DAEMON / "service.py")!r},run_name='__main__')
""")
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-BS",
                    entry,
                    "--initialize",
                    "--state",
                    state,
                    "--identity",
                    root / "identity",
                    "--backend",
                    wrapper,
                ],
                env=env,
            )

            def call(method, path, body=None, headers=None):
                conn = SocketConnection(str(state / "worker.sock"))
                try:
                    conn.request(method, path, body, headers or {})
                    response = conn.getresponse()
                    raw = response.read()
                    return response.status, json.loads(raw) if response.getheader(
                        "Content-Type"
                    ) == "application/json" else raw
                finally:
                    conn.close()

            def wait(check):
                end = time.monotonic() + 18
                while time.monotonic() < end:
                    try:
                        if check():
                            return
                    except (FileNotFoundError, ConnectionRefusedError):
                        pass
                    time.sleep(0.05)
                self.fail(f"{scenario} timed out")

            try:
                wait(lambda: call("GET", "/v1/catalog")[1]["models"])
                body = json.dumps(
                    dict(
                        model=model,
                        action="generate",
                        inputs=[],
                        settings=settings,
                        prompt="fixture",
                    )
                )

                def submit():
                    op = "/v1/operations/" + str(uuid.uuid4())
                    receipt = call("GET", op)[1]
                    headers = {
                        "Journal-Installation": receipt["installation"],
                        "Journal-Generation": str(receipt["generation"]),
                        "Operation-Digest": hashlib.sha256(body.encode()).hexdigest(),
                    }
                    self.assertEqual(call("PUT", op, body, headers)[0], 200)
                    return op, headers

                op, headers = submit()
                diagnostics = root / "image-recovery.log"
                wait(lambda: diagnostics.is_file() and diagnostics.stat().st_size)
                event = json.loads(diagnostics.read_text().splitlines()[0])
                self.assertEqual(set(event), {"phase", "attempt", "elapsed", "outcome", "wait", "status"})
                self.assertEqual(event["outcome"], "context_allocation")
                wait(lambda: call("GET", op)[1]["state"] == "running")
                self.assertEqual(call("GET", "/v1/catalog")[1]["models"][0]["state"], "ready")
                check_ready()
                if scenario == "success":
                    second, _ = submit()
                    for receipt in (op, second):
                        wait(lambda: call("GET", receipt)[1]["state"] == "succeeded")
                        status, png = call("GET", receipt + "/result", headers=headers)
                        self.assertEqual(status, 200)
                        self.assertEqual(struct.unpack(">II", png[16:24]), (512, 512))
                elif scenario == "cancel":
                    self.assertEqual(call("POST", op + "/cancel", headers=headers)[0], 200)
                    wait(lambda: call("GET", op)[1]["state"] == "cancelled")
                elif scenario == "kill":
                    wait(lambda: (root / "runner.pid").exists())
                    os.kill(int((root / "adapter.pid").read_text()), signal.SIGKILL)
                    wait(lambda: call("GET", op)[1]["state"] == "failed")
                    pid = int((root / "runner.pid").read_text())
                    stat = Path(f"/proc/{pid}/stat")
                    wait(lambda: not stat.exists() or stat.read_text().split()[2] == "Z")
                else:
                    wait(lambda: call("GET", op)[1]["state"] == "indeterminate")
                check_ready()
                if scenario != "success":
                    self.assertNotEqual(call("GET", op + "/result", headers=headers)[0], 200)
                import fcntl

                with (root / "gpu.lock").open("rb") as lease:
                    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                proc.terminate()
                proc.wait(timeout=5)

    def test_recovery_and_queued_success(self):
        for model in ("z-image-turbo", "flux1-dev"):
            with self.subTest(model=model):
                self.exercise("success", model)

    def test_cancel_during_backoff(self):
        self.exercise("cancel", "flux1-dev")

    def test_kill_during_relaunch(self):
        self.exercise("kill", "z-image-turbo")

    def test_deadline_during_backoff(self):
        self.exercise("deadline", "flux1-dev")
