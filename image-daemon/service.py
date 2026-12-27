"""Image execution daemon. Serve only through the private mutual-TLS proxy."""
import argparse
import base64
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import re
import selectors
import signal
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from catalog import load_catalog, validate_job
from journal import Journal, advance_generation, initialize_identity

MAX_RESULT = 8 << 20
MAX_BODY = (44 << 20) + 65536
ROUTE = re.compile(r"/v1/operations/([a-f0-9-]{36})(/result|/cancel|/ack)?")


def read_request(body, job):
    request = json.loads(body)
    files = []
    for index, encoded in enumerate(request.pop("inputs")):
        data = base64.b64decode(encoded, validate=True)
        if len(data) > MAX_RESULT or index >= 10:
            raise ValueError("invalid input")
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            extension = "png"
        elif data.startswith(b"\xff\xd8\xff"):
            extension = "jpg"
        else:
            raise ValueError("unrecognized input media")
        name = f"input-{index}.{extension}"
        (job / name).write_bytes(data)
        files.append(name)
    request["inputs"] = files
    (job / "request.json").write_text(json.dumps(request))


class Service:
    def __init__(self, journal, backend, root):
        self.journal = journal
        self.backend = backend
        self.root = root
        self.catalog = {"version": 1, "complete": False, "models": []}
        self.verified_at = 0.0

    def snapshot(self):
        if time.monotonic() - self.verified_at < 30:
            return self.catalog
        return {"version": 1, "complete": False, "models": [
            {"id": model["id"], "label": model["label"], "state": "preparing", "reason": "verifying"}
            for model in self.catalog["models"]
        ]}

    def inventory(self):
        while True:
            try:
                with subprocess.Popen([self.backend, "describe"], stdout=subprocess.PIPE, bufsize=0,
                                      start_new_session=True) as child:
                    data = bytearray()
                    until = time.monotonic() + 300
                    try:
                        with selectors.DefaultSelector() as events:
                            events.register(child.stdout, selectors.EVENT_READ)
                            while len(data) <= 262144:
                                if not events.select(max(0, until-time.monotonic())):
                                    raise ValueError("inventory deadline")
                                block = os.read(child.stdout.fileno(), 8192)
                                if not block:
                                    break
                                data.extend(block)
                        if len(data) > 262144:
                            raise ValueError("oversized catalog")
                        if child.wait(timeout=max(0, until-time.monotonic())):
                            raise ValueError("inventory failed")
                    finally:
                        if child.poll() is None:
                            os.killpg(child.pid, signal.SIGKILL)
                    if len(data) > 262144:
                        raise ValueError("oversized catalog")
                    self.catalog = load_catalog(data)
                    self.verified_at = time.monotonic()
            except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
                self.catalog = {"version": 1, "complete": False, "models": []}
            time.sleep(15)

    def render(self, row):
        with tempfile.TemporaryDirectory(dir=self.root) as directory:
            job = Path(directory)
            read_request(row["body"], job)
            with subprocess.Popen([sys.executable, "-BS", Path(__file__).with_name("backend-child.py"), str(os.getpid()), self.backend, "run"], cwd=job, start_new_session=True,
                                  stdout=subprocess.PIPE, bufsize=0) as child:
                started = False
                message = bytearray()
                try:
                    with selectors.DefaultSelector() as selector:
                        selector.register(child.stdout, selectors.EVENT_READ)
                        while True:
                            if selector.select(.1):
                                block = os.read(child.stdout.fileno(), 64)
                                message.extend(block)
                                if len(message) > 64:
                                    raise ValueError("invalid backend event")
                                if not started and message.endswith(b"\n"):
                                    if json.loads(message) != {"event": "started"}:
                                        raise ValueError("invalid backend event")
                                    with self.journal.transaction() as conn:
                                        conn.execute("UPDATE operations SET state='running' WHERE id=?", (row["id"],))
                                    started = True
                                if not block and child.poll() is not None:
                                    break
                            if self.journal.status(row["id"])["cancel"]:
                                return "cancelled", None
                            if time.time() >= row["deadline"]:
                                return "indeterminate", None
                    if child.returncode == 75 and not message:
                        return "accepted", None
                    if child.returncode == 77 and started:
                        return "resource_exhausted", None
                    if child.returncode or not started:
                        return "failed", None
                    with (job / "result.png").open("rb") as source:
                        result = source.read(MAX_RESULT + 1)
                    if not 0 < len(result) <= MAX_RESULT:
                        raise ValueError("invalid output")
                    return "succeeded", result
                finally:
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass

    def worker(self):
        while True:
            row = self.journal.claim()
            if row:
                try:
                    state, result = self.render(row)
                except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
                    state, result = "indeterminate", None
                with self.journal.transaction() as conn:
                    conn.execute("""UPDATE operations SET
                        state=CASE WHEN ?='accepted' AND cancel THEN 'cancelled' ELSE ? END,
                        result=?, body=CASE WHEN ?='accepted' AND NOT cancel THEN body END
                        WHERE id=?""", (state, state, result, state, row["id"]))
            time.sleep(.2)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, payload):
        binary = isinstance(payload, bytes)
        data = payload if binary else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Type", "image/png" if binary else "application/json")
        self.end_headers()
        self.wfile.write(data)

    def handle_request(self):
        service = self.server.service
        journal = service.journal
        if self.path == "/v1/catalog" and self.command == "GET":
            return self.reply(200, service.snapshot())
        match = ROUTE.fullmatch(self.path)
        if not match:
            return self.reply(404, {})
        operation, action = match.groups()
        try:
            if str(uuid.UUID(operation)) != operation:
                raise ValueError()
            if self.command == "GET" and not action:
                return self.reply(200, journal.status(operation))
            expected = {"installation": self.headers.get("Journal-Installation"),
                        "generation": int(self.headers.get("Journal-Generation", "-1"))}
            if expected != journal.identity:
                return self.reply(409, journal.identity)
            if self.command == "PUT" and not action:
                length = int(self.headers["Content-Length"])
                if not 0 < length <= MAX_BODY:
                    return self.reply(413, {})
                body = self.rfile.read(length)
                if len(body) != length or hashlib.sha256(body).hexdigest() != self.headers.get("Operation-Digest"):
                    return self.reply(400, {})
                if journal.status(operation)["state"] == "unknown":
                    validate_job(body, service.snapshot())
                return self.reply(200, journal.accept(operation, body, expected))
            if self.command == "POST" and action == "/cancel":
                return self.reply(200, journal.cancel(operation, self.headers.get("Operation-Digest", "")))
            with journal.transaction() as conn:
                if self.command == "GET" and action == "/result":
                    row = conn.execute("SELECT result FROM operations WHERE id=?", (operation,)).fetchone()
                    result = row and row["result"]
                elif self.command == "POST" and action == "/ack":
                    conn.execute("UPDATE operations SET result=NULL WHERE id=? AND state='succeeded'", (operation,))
                    result = True
                else:
                    result = None
            if result is True:
                return self.reply(200, journal.status(operation))
            return self.reply(200 if result is not None else 404, result if result is not None else {})
        except (KeyError, TypeError, ValueError):
            return self.reply(400, {})

    do_GET = do_POST = do_PUT = handle_request


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True


def main():
    parser = argparse.ArgumentParser()
    for name in ("state", "identity", "backend"):
        parser.add_argument("--" + name, type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--initialize", action="store_true")
    mode.add_argument("--restore", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    root = args.state.resolve()
    identity_path = args.identity.resolve()
    if identity_path.is_relative_to(root):
        parser.error("store identity outside backed-up state")
    with root.joinpath("daemon.lock").open("ab") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.initialize:
            identity = initialize_identity(identity_path)
        elif args.restore:
            identity = advance_generation(identity_path)
        else:
            identity = json.loads(identity_path.read_text())
        journal = Journal(root / "operations.sqlite", identity, initialize=args.initialize, restore=args.restore)
        sock = root / "worker.sock"
        sock.unlink(missing_ok=True)
        with Server(str(sock), Handler) as server:
            service = Service(journal, args.backend.resolve(), root)
            server.service = service
            for target in (service.inventory, service.worker):
                threading.Thread(target=target, daemon=True).start()
            server.serve_forever()


if __name__ == "__main__":
    main()
