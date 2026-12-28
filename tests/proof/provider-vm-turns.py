"""Exercise native turn cleanup on the disposable systemd guest."""
import hashlib
import json
from pathlib import Path
import contextlib
import socket
import socketserver
import subprocess
import sys
import threading
import time
import uuid

member = dict(ownerId='owner', memberId='member', conversationId='conversation', profile='fixture', engine='claude')
requests = {}
stopped = {}


class Resolver(socketserver.StreamRequestHandler):
    def handle(self):
        request = self.rfile.readline().decode().strip()
        if request == 'health':
            self.wfile.write(b'available\n')
            return
        if request.startswith('stopped '):
            stopped[request.split()[1]].set()
            self.wfile.write(b'stopped\n')
            return
        self.wfile.write(json.dumps(dict(member, purpose='recovery' if requests[request] == 'recover-run' else 'turn')).encode()+b'\n')
        assert self.rfile.readline() == b'consume\n'
        text = requests[request]
        self.wfile.write(json.dumps(dict(member=member, promptDigest=hashlib.sha256(text.encode()).hexdigest())).encode()+b'\n')
        self.rfile.read(1)


client = """
import socket,sys
sock=socket.socket(socket.AF_UNIX)
sock.settimeout(30)
sock.connect('/tmp/turn.sock')
sock.sendall(sys.stdin.buffer.readline())
print(sock.makefile('rb').readline().decode(), end='')
"""
state = Path('/var/lib/crew-provider-proof-state')
with socketserver.ThreadingUnixStreamServer('/tmp/resolver.sock', Resolver) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    # All four runner slots are occupied by controllers holding a handshake.
    # The authenticated health channel still renews existing pollers.
    with contextlib.ExitStack() as stack:
        for _ in range(4):
            held = stack.enter_context(socket.socket(socket.AF_UNIX))
            held.settimeout(15)
            held.connect('/tmp/provider.sock')
            held.sendall(b'validate\n')
            assert held.makefile('rb').readline() == b'ready\n'
        health = subprocess.run([sys.executable,'-c',client],user=2011,group=2011,extra_groups=[],
                                input=b'{"purpose":"health"}\n',capture_output=True,timeout=10,check=True)
        assert len(bytes.fromhex(health.stdout.decode().strip())) == 16
        denied = subprocess.run([sys.executable,'-c',client],user=2012,group=2012,extra_groups=[],
                                input=b'{"purpose":"health"}\n',capture_output=True,timeout=5)
        assert denied.returncode != 0 and not denied.stdout
    time.sleep(1)
    for text in ('fail-run', 'normal', 'recover-run', 'hold-run', 'normal', 'restart-run', 'normal'):
        ticket = str(uuid.uuid4())
        stopped[ticket] = threading.Event()
        requests[ticket] = text
        proc = subprocess.Popen([sys.executable, '-c', client], user=2011, group=2011, extra_groups=[],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        proc.stdin.write(json.dumps(dict(id=ticket,text=text)).encode()+b'\n')
        proc.stdin.close()
        if text in ('hold-run','restart-run'):
            for attempt in range(200):
                if list(state.glob('*/seen')) and list(state.glob('*.active')):
                    break
                time.sleep(.05)
            else:
                raise AssertionError('native runner did not start')
            if text == 'restart-run':
                subprocess.run(['systemctl','restart','crew-provider-validation-launcher.service'],check=True,timeout=25)
            else:
                proc.kill()
        result = proc.stdout.read()
        proc.wait(timeout=30)
        assert stopped[ticket].wait(15), 'missing physical stop confirmation for '+text
        assert not list(state.glob('*.active')), 'native state still fenced'
        if text in ('normal','recover-run'):
            assert json.loads(result)['text'] == 'fixture'
            for mark in state.glob('*/seen'):
                mark.unlink()
        else:
            assert not result
    server.shutdown()
print('VM restricted turns, runner failure, supervisor loss, launcher restart, offline recovery and native state reuse passed')
