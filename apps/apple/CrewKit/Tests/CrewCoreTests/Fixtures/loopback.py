"""Start owned HTTP receivers on ephemeral loopback ports."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import socket
import sys
import threading

root = Path(sys.argv[1])
snapshot = Path(__file__).with_name("snapshot.sse").read_bytes()
lock = threading.Lock()
expected_bearer = "Bearer crewd.10000000-0000-4000-8000-000000000048." + "A" * 43


def record(scenario, event, **fields):
    with lock, (root / "events.jsonl").open("a") as stream:
        stream.write(json.dumps({"scenario": scenario, "kind": event, **fields}) + "\n")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def record(self, event, **fields):
        record(self.server.scenario, event, **fields)

    def response(self, status, length, content_type="application/json", **headers):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Connection", "close")
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        self.close_connection = True

    def wait_for_client(self, label):
        self.connection.settimeout(15)
        try:
            if self.connection.recv(1) != b"":
                self.record("unexpected_bytes")
                return
        except (ConnectionResetError, BrokenPipeError):
            pass
        except socket.timeout:
            self.record("close_timeout")
            return
        self.record(label)

    def do_GET(self):
        if self.server.scenario == "receiver":
            self.record("receiver", path=self.path, authorization=self.headers.get("Authorization") is not None)
            self.response(204, 0)
            return
        self.record("request", path=self.path, method="GET", authorization=self.headers.get("Authorization") == expected_bearer)
        if self.server.scenario == "redirect":
            self.response(307, 0, Location=f"http://127.0.0.1:{receiver.server_port}/redirect-target")
            return
        if self.server.scenario == "rest" and self.path == "/body":
            self.response(200, 1048576, "application/octet-stream")
            self.wfile.write(b"x" * 8192)
            self.wait_for_client("rest_body_closed")
            return
        self.wait_for_client("rest_headers_closed")

    def do_POST(self):
        cursor = self.headers.get("Last-Event-ID")
        input_data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.record("request", path=self.path, method="POST", cursor=cursor,
               authorization=self.headers.get("Authorization") == expected_bearer)
        if self.server.scenario != "observation" or not self.path.endswith("/events"):
            self.response(400, 0)
            return
        if cursor is not None:
            self.response(410, 0)
            return
        if (root / "finish").exists():
            event = {"type": "RUN_FINISHED", "threadId": input_data["threadId"], "runId": input_data["runId"]}
            body = snapshot + b"data: " + json.dumps(event).encode() + b"\n\n"
            label = "terminal_closed"
        else:
            body = snapshot
            label = "observer_closed"
        # Leave the body open so receipt of EOF proves client-side cleanup.
        self.response(200, len(body) + 1024, "text/event-stream")
        self.wfile.write(body)
        self.wait_for_client(label)


servers = {}
for scenario in ("redirect", "rest", "observation", "receiver"):
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.scenario = scenario
    servers[scenario] = server
receiver = servers["receiver"]
for server in servers.values():
    threading.Thread(target=server.serve_forever, daemon=True).start()
(root / "ports.tmp").write_text(json.dumps({scenario: server.server_port for scenario, server in servers.items()}))
(root / "ports.tmp").replace(root / "ports.json")
threading.Event().wait()
