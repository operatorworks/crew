"""Run one small, offline runner probe before admitting a model on the paired API."""
import os
import sys

if os.environ.get('OP_SPARK_E2E') != '1':
    sys.exit('Spark live qualification requires OP_SPARK_E2E=1')

import argparse
import fcntl
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import time
import uuid

worker=Path(__file__).resolve().parents[1]/'worker'
sys.path.insert(0,str(worker))
from components import REGISTRY,verify
from resources import memory,space_ok

parser=argparse.ArgumentParser()
parser.add_argument('--model',choices=REGISTRY,required=True)
args=parser.parse_args()
model=args.model
root=Path(os.environ['OP_SPARK_STATE'])
manifest=worker/'z-image-turbo.json' if model=='z-image-turbo' else root/'manifests'/(model+'.json')
model_files=json.loads(manifest.read_text())
verify(Path(os.environ['OP_MODEL_ROOT']),model,model_files)
steps={'z-image-turbo':8,'klein-4b':4,'qwen-image-21':25,'flux1-dev':28}
if model=='qwen4-code':
    control={'model':model,'operation':'conversation','messages':[{'role':'user','content':'Return the Python expression for two plus two.'}],'max_tokens':512,'temperature':0}
else:
    control={'model':model,'operation':'generate','prompt':'A single red cup on a plain white table.',
             'size':512,'seed':42,'steps':steps[model],'frames':[]}
os.umask(0o077)
evidence=Path(os.environ['OP_SPARK_EVIDENCE'])/str(uuid.uuid4())
evidence.mkdir(parents=True)
# Use the operator's established cooperative lock. Creation of a private lock
# here would not coordinate the first cold load with existing GPU consumers.
with open(os.environ['OP_SPARK_GPU_LOCK'],'r+b') as lease:
    fcntl.flock(lease,fcntl.LOCK_EX|fcntl.LOCK_NB)
    before=memory()
    required=int(os.environ['OP_SPARK_REQUIRED_MEMORY_BYTES'])
    if not space_ok() or required<=0 or before['MemAvailable']<required:
        sys.exit('insufficient resources for cold qualification')
    lowest=before['MemAvailable']
    with tempfile.TemporaryDirectory(dir=root) as path:
        spool=Path(path)
        (spool/'request.json').write_text(json.dumps(control))
        started=time.monotonic()
        with (evidence/'runner.log').open('wb') as log, subprocess.Popen([worker/'isolated-comfy'],
            env={**os.environ,'OP_SPARK_MODEL':model,'OP_SPARK_SPOOL':path},stdout=log,stderr=log) as child:
            try:
                while child.poll() is None:
                    if time.monotonic()-started>600:
                        raise TimeoutError('runner deadline')
                    lowest=min(lowest,memory()['MemAvailable'])
                    time.sleep(.25)
                if child.returncode:raise RuntimeError('runner failed')
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
        result='result.txt' if model=='qwen4-code' else 'result.png'
        binary=(spool/result).read_bytes()
        if not 0<len(binary)<=(8192 if model=='qwen4-code' else 8<<20):
            raise ValueError('invalid runner result')
        (evidence/result).write_bytes(binary)
        opened=json.loads((spool/'opened.json').read_text())
        projection={'model':model,'case':'cold-text' if model=='qwen4-code' else 'cold-generation',
                    'outputSha256':hashlib.sha256(binary).hexdigest(),
                    'openedSha256':[c['sha256'] for c in model_files if c['file'] in opened],
                    'elapsedSeconds':round(time.monotonic()-started,3),'before':before,'after':memory(),
                    'minimumAvailable':lowest,'bytes':len(binary)}
        (evidence/'cold.json').write_text(json.dumps(projection))
if model != 'qwen4-code':
    qualified = root / 'qualified-images'
    qualified.mkdir(exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(mode='w', dir=qualified, delete=False) as record:
        json.dump({'manifest': model_files, 'size': control['size'], 'steps': control['steps'],
                   'seed': control['seed']}, record)
        record.flush()
        os.fsync(record.fileno())
    os.replace(record.name, qualified / (model+'.json'))
print(evidence)
