import hashlib
import http.client
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import uuid

HERE = Path(__file__).resolve().parent


class SocketConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(3)
        self.sock.connect(self.host)


class ServiceTests(unittest.TestCase):
    def test_submit_read_ack_and_replay_after_restart(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            state = root / "state"
            state.mkdir()
            args = [sys.executable, "-BS", HERE / "service.py", "--state", state,
                    "--identity", root / "identity", "--backend", HERE / "fake-backend"]
            proc = subprocess.Popen([*args, "--initialize"])
            def request(method, path, body=None, headers=None):
                conn = SocketConnection(str(state / "worker.sock"))
                try:
                    conn.request(method, path, body=body, headers=headers or {})
                    response = conn.getresponse()
                    data = response.read()
                    return response.status, (json.loads(data) if response.getheader("Content-Type") == "application/json" else data)
                finally:
                    conn.close()
            def wait_for(fn):
                for _ in range(150):
                    try:
                        result = fn()
                        if result:
                            return result
                    except (FileNotFoundError, ConnectionRefusedError):
                        pass
                    time.sleep(.05)
                self.fail("daemon timed out")
            try:
                model, = wait_for(lambda: request("GET", "/v1/catalog")[1]["models"])
                op = "/v1/operations/" + str(uuid.uuid4())
                status = request("GET", op)[1]
                self.assertEqual(status["state"], "unknown")
                body = json.dumps({"model": model["id"], "action": "generate", "inputs": [],
                                   "settings": model["actions"]["generate"]["defaults"], "prompt": "test"})
                headers = {"Journal-Installation": status["installation"], "Journal-Generation": str(status["generation"]),
                           "Operation-Digest": hashlib.sha256(body.encode()).hexdigest()}
                self.assertEqual(request("PUT", op, body, {**headers, "Journal-Generation": "0"})[0], 409)
                self.assertEqual(request("PUT", op, body, headers)[0], 200)
                wait_for(lambda: request("GET", op)[1]["state"] == "succeeded")
                self.assertEqual(request("GET", op+"/result", headers=headers)[1][:8], b"\x89PNG\r\n\x1a\n")
                self.assertEqual(request("POST", op+"/ack", headers=headers)[0], 200)
                proc.terminate()
                proc.wait(timeout=4)
                proc = subprocess.Popen(args)
                self.assertEqual(wait_for(lambda: request("PUT", op, body, headers))[1]["state"], "succeeded")
                self.assertEqual(request("GET", op+"/result", headers=headers)[0], 404)
            finally:
                proc.terminate()
                proc.wait(timeout=4)
