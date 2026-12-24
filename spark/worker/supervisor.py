"""Durable one-at-a-time inference behind the dispatcher's authenticated proxy."""
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import re
import shutil
import socketserver
import sqlite3
import subprocess
import tempfile
import threading
import time

from components import HERE, REGISTRY, verify

ROOT = Path(os.environ['OP_SPARK_STATE'])
MODEL_ROOT = Path(os.environ['OP_MODEL_ROOT'])
MIB = 1 << 20
UUID = r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
ROUTE = re.compile(r'/operations/('+UUID+r')(/result|/cancel|/ack)?')


CREATE_JOURNAL = """CREATE TABLE IF NOT EXISTS ops(id TEXT PRIMARY KEY,digest BLOB NOT NULL,body BLOB,
                 state TEXT NOT NULL,result BLOB,deadline REAL NOT NULL,terminal REAL,cancel INTEGER DEFAULT 0,handle TEXT,measurements TEXT,oom INTEGER NOT NULL DEFAULT 0,executions INTEGER NOT NULL DEFAULT 0)"""


def db():
    conn = sqlite3.connect(ROOT/'journal.sqlite', timeout=4, isolation_level=None)
    conn.row_factory = sqlite3.Row
    return conn


def space_ok():
    fs = os.statvfs(ROOT)
    return fs.f_bavail*fs.f_frsize >= (64 << 30) + 8*MIB and fs.f_favail >= fs.f_files*.05


def decode(body):
    n = int.from_bytes(body[:4], 'big')
    if not 0 < n <= min(65536,len(body)-4):
        raise ValueError()
    v = json.loads(body[4:4+n])
    if not isinstance(v,dict) or v.get('model') not in REGISTRY:
        raise ValueError()
    if v['model']=='qwen4-code':
        messages=v.get('messages')
        if (set(v)!={'model','operation','messages','temperature','max_tokens'} or v['operation']!='conversation'
                or v['temperature']!=0 or v['max_tokens']!=512 or not isinstance(messages,list)
                or len(messages)%2!=1 or len(messages)>31 or len(body)!=4+n):
            raise ValueError()
        for i,m in enumerate(messages):
            if (not isinstance(m,dict) or set(m)!={'role','content'} or m['role']!=('assistant' if i%2 else 'user')
                    or not isinstance(m['content'],str) or not 0<len(m['content'].encode())<=8192):
                raise ValueError()
        return v, []
    maximum={'qwen-image-21':10,'klein-4b':4,'z-image-turbo':0,'flux1-dev':0}[v['model']]
    if (set(v) != {'model','operation','prompt','size','steps','seed','frames'}
            or v['operation'] not in ('generate','edit') or not isinstance(v['frames'],list)
            or (v['operation']=='edit') != bool(v['frames']) or len(v['frames'])>maximum
            or v['size'] not in (512,1024) or not isinstance(v['prompt'],str) or not 1 <= len(v['prompt'].strip()) <= 2048
            or type(v['steps']) is not int or not 1 <= v['steps'] <= (8 if v['model']=='z-image-turbo' else 100) or type(v['seed']) is not int
            or not 0 <= v['seed'] < 2**32):
        raise ValueError()
    start=4+n
    images=[]
    for frame in v['frames']:
        if (not isinstance(frame,dict) or set(frame)!={'length','sha256'} or type(frame['length']) is not int
                or not 0<frame['length']<=8*MIB):
            raise ValueError()
        image=body[start:start+frame['length']]
        if len(image)!=frame['length'] or hashlib.sha256(image).hexdigest()!=frame['sha256']:
            raise ValueError()
        images.append(image)
        start+=len(image)
    if start!=len(body) or start-4-n>32*MIB:
        raise ValueError()
    return v, images


def memory():
    info=Path('/proc/meminfo').read_text()
    return {key:int(re.search(r'^'+key+r':\s+(\d+)',info,re.M)[1])*1024
            for key in ('MemAvailable','SwapFree')}


def headroom():
    required=int(os.environ['OP_SPARK_REQUIRED_MEMORY_BYTES'])
    return required>0 and memory()['MemAvailable']>=required


def execute(row, conn):
    with open(os.environ['OP_SPARK_GPU_LOCK'], 'r+b') as lease:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        baseline=memory()
        available=baseline['MemAvailable']
        minimum=available
        started=time.monotonic()
        required = int(os.environ['OP_SPARK_REQUIRED_MEMORY_BYTES'])
        if required <= 0 or available < required or not space_ok() or (ROOT/'admissions-suspended').exists():
            return
        expires = row['deadline']
        if expires <= time.time():
            conn.execute("UPDATE ops SET state='expired',body=NULL,terminal=? WHERE id=? AND state='accepted'",(time.time(),row['id']))
            return
        claimed = conn.execute("UPDATE ops SET state='running',executions=executions+1 WHERE id=? AND state='accepted'",(row['id'],))
        if not claimed.rowcount:
            return
        state, result = 'failed', None
        try:
            with tempfile.TemporaryDirectory(dir=ROOT, prefix='run-') as work:
                spool = Path(work)
                params,images=decode(row['body'])
                (spool/'request.json').write_text(json.dumps(params))
                (spool/'input').mkdir()
                for i,image in enumerate(images,1):
                    (spool/'input'/f'source{i}.png').write_bytes(image)
                output=spool/('result.txt' if params['model']=='qwen4-code' else 'result.png')
                last_handle=None
                with (spool/'run.log').open('wb') as log, subprocess.Popen([HERE/'isolated-comfy'],
                    env={**os.environ,'OP_SPARK_SPOOL':work,'OP_SPARK_MODEL':params['model']}, stdout=log,stderr=log) as child:
                    try:
                        while child.poll() is None:
                            minimum=min(minimum,memory()['MemAvailable'])
                            if last_handle is None and (spool/'handle').exists():
                                last_handle=(spool/'handle').read_text()
                                conn.execute('UPDATE ops SET handle=? WHERE id=?',(last_handle,row['id']))
                            cancel = conn.execute('SELECT cancel FROM ops WHERE id=?',(row['id'],)).fetchone()[0]
                            if cancel or time.time() >= expires:
                                child.kill()
                                break
                            time.sleep(.25)
                        code=child.wait(timeout=10)
                    finally:
                        if child.poll() is None:
                            child.kill()
                            child.wait()
                oom=False
                if (spool/'backend.log').exists():
                    with (spool/'backend.log').open('rb') as backend:
                        backend.seek(max(0,os.fstat(backend.fileno()).st_size-65536))
                        tail=backend.read().lower()
                        oom=b'out of memory' in tail or b'outofmemoryerror' in tail
                after=memory()
                receipt={'model':params['model'],'startedMonotonic':started,'finishedMonotonic':time.monotonic(),'seconds':round(time.monotonic()-started,3),
                         'before':baseline,'minimumAvailable':minimum,'after':after,
                         'inputs':[hashlib.sha256(image).hexdigest() for image in images]}
                conn.execute('UPDATE ops SET measurements=?,oom=? WHERE id=?',(json.dumps(receipt),oom,row['id']))
                if oom and conn.execute('SELECT count(*) FROM ops WHERE oom=1').fetchone()[0]>=2:
                    (ROOT/'admissions-suspended').touch()
                if code == 0:
                    opened=json.loads((spool/'opened.json').read_text())
                    receipt['opened']=[entry['sha256'] for entry in manifests[params['model']] if entry['file'] in opened]
                    conn.execute('UPDATE ops SET measurements=? WHERE id=?',(json.dumps(receipt),row['id']))
                if code == 0 and output.stat().st_size <= 8*MIB:
                    result=output.read_bytes()
                    state='succeeded'
        finally:
            conn.execute("""UPDATE ops SET state=CASE WHEN cancel THEN 'cancelled' ELSE ? END,
                result=CASE WHEN cancel THEN NULL ELSE ? END,body=NULL,terminal=? WHERE id=?""",
                (state,result,time.time(),row['id']))


def work():
    conn=db()
    while True:
        now=time.time()
        conn.execute("UPDATE ops SET state='expired',body=NULL,terminal=? WHERE state='accepted' AND deadline<=?",(now,now))
        conn.execute("UPDATE ops SET result=NULL,state='expired' WHERE result IS NOT NULL AND terminal<?",(now-86400,))
        conn.execute("DELETE FROM ops WHERE terminal<?",(now-172800,))
        row=conn.execute("SELECT * FROM ops WHERE state='accepted' ORDER BY deadline LIMIT 1").fetchone()
        if row is not None:
            try:
                execute(row,conn)
            except (OSError, ValueError, subprocess.SubprocessError):
                pass
        time.sleep(.4)


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def reply(self, status, value):
        is_result=isinstance(value,bytes)
        payload=value if is_result else json.dumps(value).encode()
        self.send_response(status)
        self.send_header('Content-Type','application/octet-stream' if is_result else 'application/json')
        self.send_header('Content-Length',str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def dispatch(self):
        self.connection.settimeout(5)
        match=ROUTE.fullmatch(self.path)
        if not match:
            return self.reply(404,{})
        op,action=match.groups()
        try:
            size=int(self.headers.get('Content-Length','0'))
            if self.headers.get('Transfer-Encoding') or not 0<=size<=32*MIB+65540:
                return self.reply(413,{})
            body=self.rfile.read(size)
            if len(body)!=size:
                return self.reply(400,{})
            if self.command=='PUT':
                params,_=decode(body)
                if params['model'] not in verified:
                    return self.reply(503,{})
            elif size:
                return self.reply(400,{})
        except (ValueError,TypeError,OSError):
            return self.reply(400,{})
        conn=db()
        try:
            conn.execute('BEGIN IMMEDIATE')
            row=conn.execute('SELECT * FROM ops WHERE id=?',(op,)).fetchone()
            status,value=200,{}
            if self.command=='PUT' and action is None:
                digest=hashlib.sha256(body).digest()
                if row is None:
                    if not headroom() or (ROOT/'admissions-suspended').exists() or not space_ok() or conn.execute('SELECT count(*) FROM ops').fetchone()[0]>=256:
                        status=429
                    else:
                        conn.execute("INSERT INTO ops(id,digest,body,state,deadline) VALUES(?,?,?,'accepted',?)",
                                     (op,digest,body,time.time()+600))
                        value={'state':'accepted'}
                elif row['digest']!=digest:
                    status=409
                else:
                    value={'state':row['state']}
            elif not row and action=='/cancel' and self.command=='POST':
                if conn.execute('SELECT count(*) FROM ops').fetchone()[0]>=256:
                    status=429
                else:
                    conn.execute("INSERT INTO ops(id,digest,state,deadline,terminal,cancel) VALUES(?,X'','cancelled',?,?,1)",(op,time.time(),time.time()))
                    value={'state':'cancelled'}
            elif not row:
                status=404
            elif self.command=='GET' and not action:
                value={'state':row['state']}
            elif self.command=='GET' and action=='/result' and row['result']:
                value=row['result']
            elif self.command=='POST' and action=='/ack' and row['terminal']:
                conn.execute("UPDATE ops SET state='acknowledged',result=NULL WHERE id=?",(op,))
                value={'state':'acknowledged'}
            elif self.command=='POST' and action=='/cancel':
                conn.execute("""UPDATE ops SET cancel=1,state=CASE WHEN state='accepted' THEN 'cancelled' ELSE state END,
                             terminal=CASE WHEN state='accepted' THEN ? ELSE terminal END WHERE id=?""",(time.time(),op))
                value={'state':conn.execute('SELECT state FROM ops WHERE id=?',(op,)).fetchone()[0]}
            else:
                status=409
            conn.commit()
        finally:
            conn.close()
        self.reply(status,value)

    do_PUT=do_GET=do_POST=dispatch


def recover_journal():
    conn=db()
    conn.execute(CREATE_JOURNAL)
    conn.execute("UPDATE ops SET state='indeterminate',body=NULL,terminal=? WHERE state='running'",(time.time(),))
    conn.close()
    for old in ROOT.glob('run-*'):
        shutil.rmtree(old)


if __name__=='__main__':
    os.umask(0o077)
    ROOT.mkdir(mode=0o700,parents=True,exist_ok=True)
    singleton=open(ROOT/'supervisor.lock','a+b')
    fcntl.flock(singleton,fcntl.LOCK_EX|fcntl.LOCK_NB)
    verified=set()
    manifests={}
    for model,profile in REGISTRY.items():
        if not (MODEL_ROOT/profile['directory']).is_dir():continue
        manifest=HERE/(model+'.json') if model=='z-image-turbo' else ROOT/'manifests'/(model+'.json')
        if manifest.is_file():
            manifests[model]=json.loads(manifest.read_text())
            verify(MODEL_ROOT,model,manifests[model])
            verified.add(model)
    recover_journal()
    sock=ROOT/'worker.sock'
    sock.unlink(missing_ok=True)
    with socketserver.UnixStreamServer(str(sock),Handler) as listener:
        threading.Thread(target=work,daemon=True).start()
        listener.serve_forever()
