#!/usr/bin/env python3
"""Offline save-to-turn proof with PostgreSQL, Temporal and credential-spying OCI runners."""
import contextlib
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import uuid


def run(*args):
    return subprocess.check_output(args, text=True).strip()


def wait_for(check):
    for _ in range(150):
        if check():
            return
        time.sleep(.1)
    raise TimeoutError("Disposable service did not start")


def main():
    temporal_cli = os.environ.get('TEMPORAL_CLI') or shutil.which('temporal')
    if not temporal_cli:
        raise RuntimeError("Set TEMPORAL_CLI to the pinned Temporal CLI")
    name = 'crew-provider-proof-'+uuid.uuid4().hex
    with tempfile.TemporaryDirectory() as directory, contextlib.ExitStack() as cleanup:
        root = Path(directory)
        sockets = root/'socket'
        sockets.mkdir()
        (root/'Dockerfile').write_text('FROM node:24.22.3-bookworm-slim\n'
            'COPY fixture.mjs /app/src/service/provider-runner.ts\nCOPY fixture.mjs /app/src/service/provider-validator.ts\n')
        (root/'fixture.mjs').write_text("""
import fs from 'node:fs';
if (process.getuid() !== 31011 || fs.existsSync('/var/run/docker.sock') ||
    fs.existsSync('/run/crew-provider-validation') || fs.existsSync('/etc/crew-provider-credentials')) process.exit(2);
if (!/^CapEff:\\s+0+$/m.test(fs.readFileSync('/proc/self/status','utf8'))) process.exit(3);
try { fs.writeFileSync('/privilege-test','x'); process.exit(4); } catch {}
process.stdout.write('ready\\n');
let data = ''; for await (const chunk of process.stdin) data += chunk;
const input = JSON.parse(data);
if (input.purpose === 'qualify') { process.stdout.write('qualified\\n'); process.exit(0); }
if (!/^proof-[a-f0-9]{64}$/.test(input.secrets.apiKey) || Object.keys(input.secrets).length !== 1) process.exit(5);
if (JSON.stringify([process.argv,process.env]).includes(input.secrets.apiKey)) process.exit(6);
if (input.member && ['claude','codex'].includes(input.member.engine)) {
  fs.writeFileSync('/state/native-fixture', input.member.conversationId,{flag:'wx',mode:0o600});
}
if (input.text === 'hold') { await new Promise(resolve => setTimeout(resolve,120000)); }

const result = process.argv[1].includes('validator') ? (input.template.id === 'denied' ? 'invalid_credential' : 'validated') : JSON.stringify({
    kind:'complete',text:'fixture reply',checkpoint:{version:1,engine:input.member.engine,state:{}}});
process.stdout.write(result+'\\n');
""")
        image = run('docker','build','-q','-t',name,directory)
        cleanup.callback(run,'docker','image','rm',name)
        postgres = name+'-db'
        run('docker','run','--rm','-d','--name',postgres,'-e','POSTGRES_HOST_AUTH_METHOD=trust',
            '-p','127.0.0.1::5432','postgres:17')
        cleanup.callback(run,'docker','rm','-f',postgres)
        wait_for(lambda: subprocess.run(['docker','exec',postgres,'pg_isready','-U','postgres'],
                                        stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode == 0)
        volume = run('docker','volume','create',name)
        cleanup.callback(run,'docker','volume','rm',volume)
        state = run('docker','volume','inspect','-f','{{.Mountpoint}}',volume)
        run('docker','run','--rm','--network','none','-v',volume+':/state','python:3.13.12-slim-bookworm','chmod','0700','/state')
        launcher = Path('deploy/provider/validation-launcher.py').resolve()
        run('docker','run','--rm','-d','--name',name,'--network=none','-v',state+':'+state,
            '-v','/usr/bin/docker:/usr/bin/docker:ro','-v','/var/run/docker.sock:/var/run/docker.sock',
            '-v',f'{launcher}:/launcher.py:ro','-v',f'{sockets}:/run/test','python:3.13.12-slim-bookworm',
            'python','-I','/launcher.py','--socket','/run/test/validation.sock','--installation',str(uuid.uuid4()),
            '--turn-socket','/run/test/turn.sock','--resolver-socket','/run/test/resolver.sock',
            '--supervisor-uid',str(os.getuid()),'--supervisor-gid',str(os.getgid()),
            '--controller-uid',str(os.getuid()),'--controller-gid',str(os.getgid()),
            '--state-dir',state,'--runner-network','none','--oci-image',image)
        cleanup.callback(run,'docker','rm','-f',name)
        wait_for(lambda: (sockets/'validation.sock').exists())
        with socket.socket() as listener:
            listener.bind(('127.0.0.1',0))
            port = str(listener.getsockname()[1])
        temporal = subprocess.Popen([temporal_cli,'server','start-dev','--headless','--ip','127.0.0.1',
            '--port',port,'--namespace',name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            wait_for(lambda: subprocess.run([temporal_cli,'operator','cluster','health','--address','127.0.0.1:'+port],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0)
            environment = {key:os.environ[key] for key in ('HOME','PATH','LANG') if key in os.environ}
            subprocess.run(['node','--test','tests/proof/provider-managed.mts'], check=True, timeout=230, env={
                **environment,'DD_TRACE_ENABLED':'false','PROOF_DIR':directory,'PROOF_POSTGRES':postgres,'PROOF_VOLUME':volume,
                'BIRBCREW_TEST_DATABASE_URL':'postgresql://postgres@'+run('docker','port',postgres,'5432/tcp')+'/postgres',
                'BIRBCREW_TEMPORAL_ADDRESS':'127.0.0.1:'+port,'BIRBCREW_TEMPORAL_NAMESPACE':name})
        finally:
            temporal.terminate()
            temporal.wait(timeout=15)


if __name__ == '__main__':
    main()
