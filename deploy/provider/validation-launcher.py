#!/usr/bin/env python3
"""Host service for disposable provider validation, turns and offline recovery."""
import argparse
import asyncio
import contextlib
import json
import hashlib
import fcntl
import tempfile
import stat
from pathlib import Path
import os
import re
import socket
import struct
import uuid

OUTCOMES = {b'validated\n', b'invalid_credential\n', b'unsupported_runtime\n', b'unavailable\n'}
RUNNER = ['/usr/local/bin/node', '/app/src/service/provider-validator.ts']


async def command(*args):
    proc = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.DEVNULL,
                                                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), 30)
        if proc.returncode:
            raise RuntimeError()
        return out
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()


def invocation(cfg, name, turn=False, state=None, recovery=False):
    runner = [RUNNER[0], "/app/src/service/provider-runner.ts"] if turn else RUNNER
    memory = "1G" if turn else "256M"
    if cfg.oci_image:
        mount = ['--mount','type=bind,src='+state+',dst=/state'+(',readonly' if recovery else '')] if state else []
        return ['docker', 'run', '-i', '--name', name, '--pull=never', '--log-driver=none',
                '--network', ('none' if recovery else cfg.runner_network), '--label', 'crew.provider.validation='+cfg.installation, '--read-only',
                '--user', '31011:31011', *mount, '--cap-drop=ALL', '--security-opt=no-new-privileges',
                '--memory='+memory, '--pids-limit=64', '--ulimit', 'core=0', '--restart=no',
                '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m', '--entrypoint', runner[0],
                cfg.oci_image, runner[1]]
    mount = ['-p',('BindReadOnlyPaths=' if recovery else 'BindPaths=')+state+':/state'] if state else []
    if recovery:
        mount.extend(['-p','PrivateNetwork=yes'])
    return ['systemd-run', '--quiet', '--pipe', '--wait', '--collect', '--unit='+name,
            '-p', 'RootImage='+cfg.vm_root_image, *mount, '-p', 'PrivateDevices=yes',
            '-p','InaccessiblePaths=-/run/systemd/journal -/dev/log', '-p', 'ProtectSystem=strict', '-p', 'ProtectHome=yes', '-p', 'ProtectProc=invisible',
            '-p', 'TemporaryFileSystem=/tmp:size=16M,nosuid,nodev,noexec', '-p', 'NoNewPrivileges=yes',
            '-p', 'CapabilityBoundingSet=CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SETPCAP CAP_KILL', '-p', 'KillMode=control-group', '-p', 'TimeoutStopSec=3s', '-p', 'LimitCORE=0',
            '-p', 'MemoryMax='+memory, '-p', 'TasksMax=64', '-p', 'RuntimeMaxSec='+('175' if turn else '30'),
            '-p', 'BindsTo=crew-provider-validation-launcher.service',
            '/usr/bin/unshare', '--mount', '--pid', '--fork', '--kill-child', '--mount-proc',
            '/usr/bin/setpriv', '--reuid=2012', '--regid=2012', '--clear-groups',
            '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', *runner]


def record_runner(path, name):
    # Atomically publish a complete, exclusive marker before allowing execution.
    with tempfile.NamedTemporaryFile(dir=path.parent) as stream:
        stream.write(name.encode('ascii'))
        stream.flush()
        os.fsync(stream.fileno())
        os.link(stream.name,path)
        parent = os.open(path.parent,os.O_DIRECTORY|os.O_RDONLY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)


def private_state_root(cfg):
    # Only controller-returned identity selects a root. Its parents remain
    # root-owned. The runner receives just this open directory as /state.
    root = Path(cfg.state_dir)
    info = root.lstat()
    if root.resolve() != root or info.st_uid != 0 or info.st_mode & 0o077 or not stat.S_ISDIR(info.st_mode):
        raise RuntimeError()
    for parent in root.parents:
        info = parent.stat()
        if info.st_uid != 0 or info.st_mode & 0o022:
            raise RuntimeError()
    return root


def pin_state(cfg, member, name):
    root = private_state_root(cfg)
    identity = hashlib.sha256(json.dumps([member[key] for key in (
        'ownerId','memberId','conversationId','engine','profile')]).encode()).hexdigest()
    fence = root / (identity+'.active')
    record_runner(fence,name)
    try:
        directory = root / identity
        directory.mkdir(mode=0o700,exist_ok=True)
        fd = os.open(directory,os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY)
        try:
            os.fchown(fd,cfg.runner_host_uid,cfg.runner_host_uid)
            os.fchmod(fd,0o700)
        except BaseException:
            os.close(fd)
            raise
    except BaseException:
        fence.unlink()
        raise
    return fd, fence, directory


async def acknowledge_death(cfg, ticket):
    async with asyncio.timeout(5):
        control, sender = await asyncio.open_unix_connection(cfg.resolver_socket)
        try:
            sender.write(b'stopped '+ticket.encode()+b'\n')
            await sender.drain()
            if await control.readline() != b'stopped\n':
                raise RuntimeError()
        finally:
            sender.close()


async def stop_vm_runner(name):
    # Collected transient units have already stopped. list-units distinguishes
    # an empty match from a failed connection to the service manager.
    if await command('systemctl','list-units','--no-legend','--plain','--state=active,activating,deactivating,reloading',name+'.service'):
        await command('systemctl','stop',name+'.service')


async def stop_runner(cfg, proc, name):
    if proc.returncode is None:
        proc.kill()
    # The service/container can still hold our pipes after the client exits.
    # Stop its process tree before waiting for those file descriptors to close.
    if cfg.oci_image:
        await command('docker','rm','-f',name)
    else:
        await stop_vm_runner(name)
    await asyncio.wait_for(proc.wait(),10)


async def reconcile_deaths(cfg, root):
    for marker in sorted(root.glob('*.active')) + sorted(root.glob('*.launch')):
        if not marker.is_file() or marker.is_symlink() or marker.stat().st_uid != 0:
            raise RuntimeError()
        name = marker.read_text()
        if not re.fullmatch(r'crew-provider-[0-9a-f-]{36}', name):
            raise RuntimeError()
        if cfg.oci_image:
            # Reaping was scoped to this installation. Confirm the exact name is gone.
            if await command('docker','ps','-aq','--filter','name=^/'+name+'$'):
                raise RuntimeError()
        else:
            await stop_vm_runner(name)
        if marker.suffix == '.launch':
            await acknowledge_death(cfg,str(uuid.UUID(marker.stem)))
        marker.unlink()


async def serve(cfg):
    root = private_state_root(cfg) if cfg.state_dir else None
    if root:
        # Hold the open description for this server's entire life.
        ownership = (root / '.launcher.lock').open('a')
        fcntl.flock(ownership,fcntl.LOCK_EX | fcntl.LOCK_NB)

    label = 'crew.provider.validation='+cfg.installation
    if cfg.oci_image:
        # Reap validation containers from this installation after a launcher crash.
        for old in (await command('docker', 'ps', '-aq', '--filter', 'label='+label)).splitlines():
            if not re.fullmatch(rb'[a-f0-9]{12,64}', old):
                raise RuntimeError()
            await command('docker', 'rm', '-f', old.decode())
    if root:
        await reconcile_deaths(cfg,root)
    generation = uuid.uuid4().hex.encode()
    quota = asyncio.Semaphore(4)

    async def accept(reader, writer):
        proc = None
        name = 'crew-provider-'+str(uuid.uuid4())
        watcher = None
        try:
            sock = writer.get_extra_info('socket')
            _, uid, _ = struct.unpack('3i', sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != cfg.controller_uid or quota.locked():
                return
            async with quota, asyncio.timeout(35):
                if await reader.readline() != b'validate\n':
                    return
                proc = await asyncio.create_subprocess_exec(*invocation(cfg, name), stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=1024)
                if await proc.stdout.readline() != b'ready\n':
                    return
                writer.write(b'ready\n')
                await writer.drain()
                descriptor = await reader.readline()
                if not descriptor.endswith(b'\n') or len(descriptor) > 98304:
                    return
                proc.stdin.write(descriptor)
                await proc.stdin.drain()
                proc.stdin.close()
                watcher = asyncio.create_task(reader.read(1))
                outcome = asyncio.create_task(proc.stdout.readline())
                try:
                    await asyncio.wait([watcher, outcome], return_when=asyncio.FIRST_COMPLETED)
                    if watcher.done() or outcome.result() not in OUTCOMES or await proc.wait() != 0:
                        return
                    writer.write(outcome.result())
                    await writer.drain()
                finally:
                    outcome.cancel()
                    await asyncio.gather(outcome, return_exceptions=True)
        except (ValueError, OSError, TimeoutError, RuntimeError):
            pass
        finally:
            if watcher:
                watcher.cancel()
                await asyncio.gather(watcher, return_exceptions=True)
            try:
                if proc:
                    await stop_runner(cfg,proc,name)
            finally:
                writer.close()

    def peer_uid(writer):
        peer = writer.get_extra_info('socket')
        return struct.unpack('3i',peer.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))[1]

    @contextlib.asynccontextmanager
    async def resolver_connection():
        control, resolver = await asyncio.open_unix_connection(cfg.resolver_socket, limit=98304)
        try:
            if peer_uid(resolver) != cfg.controller_uid:
                raise RuntimeError()
            yield control, resolver
        finally:
            resolver.close()

    async def health(writer):
        async with resolver_connection() as (control,resolver):
            resolver.write(b'health\n')
            await resolver.drain()
            if await control.readline() == b'available\n':
                writer.write(generation+b'\n')
                await writer.drain()

    class UnconfirmedRunnerDeath(RuntimeError):
        pass

    @contextlib.asynccontextmanager
    async def member_runner(name, mount=None, recovery=False):
        proc = await asyncio.create_subprocess_exec(*invocation(cfg,name,True,mount,recovery),
            stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,limit=5*1024*1024)
        try:
            if await proc.stdout.readline() != b'ready\n':
                raise RuntimeError()
            yield proc
        finally:
            try:
                await stop_runner(cfg,proc,name)
            except BaseException as error:
                raise UnconfirmedRunnerDeath() from error

    async def exchange(proc, payload, reader, control=None):
        if reader.at_eof() or (control and control.at_eof()):
            return
        proc.stdin.write(json.dumps(payload,separators=(',',':')).encode()+b'\n')
        await proc.stdin.drain()
        proc.stdin.close()
        output = asyncio.create_task(proc.stdout.readline())
        tasks = [output,asyncio.create_task(reader.read(1))]
        if control:
            tasks.append(asyncio.create_task(control.read(1)))
        try:
            done, _ = await asyncio.wait(tasks,return_when=asyncio.FIRST_COMPLETED)
            if done == {output} and await proc.wait() == 0:
                return output.result()
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks,return_exceptions=True)

    async def qualify(reader, msg):
        if set(msg) != {'purpose','engine','template'} or msg['engine'] not in {'pi','claude','codex','cursor','opencode'}:
            return
        if msg['engine'] in {'claude','codex'} and not root:
            return
        async with member_runner('crew-provider-'+str(uuid.uuid4())) as proc:
            return await exchange(proc,{'purpose':'qualify','template':msg['template']},reader)

    async def run_turn(reader, writer, msg):
        if root is None or set(msg) - {'id','text','checkpoint','projectContext'}:
            return
        ticket = str(uuid.UUID(msg.pop('id')))
        name = 'crew-provider-'+str(uuid.uuid4())
        async with resolver_connection() as (control,resolver):
            resolver.write(ticket.encode()+b'\n')
            await resolver.drain()
            member = json.loads(await control.readline())
            recovery = member.pop('purpose') == 'recovery'
            launch_marker = root / (ticket+'.launch')
            record_runner(launch_marker,name)
            pinned = None
            confirmed = True
            result = None
            try:
                if member['engine'] in {'codex','claude'}:
                    pinned = pin_state(cfg,member,name)
                # Only root-controlled ancestors select the bind. Pin its inode
                # until backend death has been confirmed.
                mount = str(pinned[2]) if pinned else None
                async with member_runner(name,mount,recovery) as proc:
                    if reader.at_eof():
                        result = None
                    else:
                        resolver.write(b'consume\n')
                        await resolver.drain()
                        scope = json.loads(await control.readline())
                        if scope['member'] != member or hashlib.sha256(msg['text'].encode()).hexdigest() != scope.pop('promptDigest'):
                            raise ValueError()
                        result = await exchange(proc,{**msg,**scope},reader,control)
            except UnconfirmedRunnerDeath:
                confirmed = False
                raise
            finally:
                try:
                    if confirmed:
                        if pinned:
                            if not os.path.samestat(os.fstat(pinned[0]),pinned[2].lstat()):
                                raise RuntimeError()
                            pinned[1].unlink()
                        # Codex holds the native admission row until this response
                        # closes. Release that reader before asking SQL to record death.
                        try:
                            if result:
                                writer.write(result)
                                await writer.drain()
                        finally:
                            writer.close()
                            await acknowledge_death(cfg,ticket)
                            launch_marker.unlink()
                finally:
                    if pinned:
                        os.close(pinned[0])

    async def turn(reader, writer):
        try:
            if peer_uid(writer) != cfg.supervisor_uid:
                return
            async with asyncio.timeout(3):
                msg = json.loads(await reader.readline())
                if msg == {'purpose':'health'}:
                    await health(writer)
                    return
            if not isinstance(msg,dict) or quota.locked():
                return
            async with quota,asyncio.timeout(170):
                if msg.get('purpose') == 'qualify':
                    result = await qualify(reader,msg)
                    if result:
                        writer.write(result)
                        await writer.drain()
                else:
                    await run_turn(reader,writer,msg)
        except (OSError,ValueError,KeyError,TypeError,RuntimeError,TimeoutError):
            pass
        finally:
            writer.close()

    if cfg.turn_socket:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(cfg.turn_socket)
        turns = await asyncio.start_unix_server(turn,cfg.turn_socket,limit=6*1024*1024)
        os.chown(cfg.turn_socket,0,cfg.supervisor_gid)
        os.chmod(cfg.turn_socket,0o660)
    with contextlib.suppress(FileNotFoundError):
        os.unlink(cfg.socket)
    with contextlib.ExitStack() as stack:
        server = await asyncio.start_unix_server(accept, cfg.socket, limit=98304)
        stack.callback(os.unlink, cfg.socket)
        os.chown(cfg.socket, 0, cfg.controller_gid)
        os.chmod(cfg.socket, 0o660)
        async with server:
            await server.serve_forever()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--socket', required=True)
    parser.add_argument('--installation', required=True, type=lambda value: str(uuid.UUID(value)))
    parser.add_argument('--controller-uid', required=True, type=int)
    parser.add_argument('--controller-gid', required=True, type=int)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--oci-image')
    target.add_argument('--vm-root-image')
    parser.add_argument('--turn-socket')
    parser.add_argument('--resolver-socket')
    parser.add_argument('--supervisor-uid',type=int)
    parser.add_argument('--supervisor-gid',type=int)
    parser.add_argument('--state-dir')
    parser.add_argument('--runner-host-uid',type=int,default=31011)
    parser.add_argument('--runner-network', help='approved OCI egress network')
    args = parser.parse_args()
    if args.oci_image and not args.runner_network:
        parser.error('OCI runners require an explicit network')
    if args.turn_socket and not all([args.resolver_socket,args.supervisor_uid,args.supervisor_gid]):
        parser.error('Turn socket requires resolver socket and supervisor identity')
    if args.oci_image and not re.fullmatch(r'(?:[a-z0-9./:_-]+@)?sha256:[0-9a-f]{64}', args.oci_image):
        parser.error('A digest-pinned image is required')
    asyncio.run(serve(args))
