import json
import re
from pathlib import Path
import subprocess
import time
import urllib.request

from context_failure import FLUX_CONTEXT, driver_failure, publish
from components import REGISTRY

STATE=Path('/state')


def flux(r):
    import torch
    from diffusers import FluxPipeline
    try:
        torch.cuda.init()
        torch.cuda.mem_get_info()
    except RuntimeError as error:
        if isinstance(error, torch.cuda.OutOfMemoryError) or driver_failure(str(error).encode()):
            publish(STATE, FLUX_CONTEXT)
        raise
    (STATE / 'submitted').touch(exist_ok=False)
    pipe=FluxPipeline.from_pretrained('/weights/aoxo/flux.1dev-abliteratedv2',
                                      torch_dtype=torch.float16,local_files_only=True).to('cuda')
    result=pipe(r['prompt'],width=r['size'],height=r['size'],num_inference_steps=r['steps'],
                guidance_scale=3.5,generator=torch.Generator('cuda').manual_seed(r['seed'])).images[0]
    if result.size != (r['size'], r['size']):
        raise ValueError('unexpected image dimensions')
    result.save(STATE/'result.png',format='PNG')


def chat(r):
    def post(path,v):
        req=urllib.request.Request('http://127.0.0.1:8188'+path,data=json.dumps(v).encode(),
                                   headers={'Content-Type':'application/json'})
        with urllib.request.urlopen(req,timeout=540) as res:
            data=res.read(65537)
            if len(data)>65536:
                raise ValueError('oversize response')
            return json.loads(data)
    filename=next(p for p in REGISTRY['qwen4-code']['files'] if '00001-of-' in p)
    with (STATE/'backend.log').open('wb') as log, subprocess.Popen([
        '/llama/llama-server','-m',str(Path('/weights')/filename),'-ngl','all','-c','8192',
        '--parallel','1','--host','127.0.0.1','--port','8188','--no-context-shift',
        '--no-webui','--jinja','--offline'],stdout=log,stderr=log) as server:
        try:
            for _ in range(300):
                if server.poll() is not None:
                    raise RuntimeError('llama failed')
                try:
                    with urllib.request.urlopen('http://127.0.0.1:8188/health',timeout=2) as res:
                        if res.status==200:break
                except OSError:time.sleep(.5)
            with (STATE/'backend.log').open('rb') as backend:
                startup=backend.read(2 << 20)
            offload=re.search(rb'offloaded (\d+)/(\d+) layers to GPU',startup)
            if not offload or int(offload[1])==0 or offload[1]!=offload[2]:
                raise RuntimeError('full GPU offload required')
            prompt=post('/apply-template',{'messages':r['messages']})['prompt']
            tokens=post('/tokenize',{'content':prompt,'add_special':True})['tokens']
            if len(tokens)+512>8192:raise ValueError('context overflow')
            reply=post('/v1/chat/completions',{'messages':r['messages'],'temperature':0,'max_tokens':512})
            text=reply['choices'][0]['message']['content'].encode()
            if not 0<len(text)<=8192:raise ValueError('invalid reply')
            (STATE/'result.txt').write_bytes(text)
        finally:
            server.terminate()
            try:server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


if __name__=='__main__':
    value=json.loads((STATE/'request.json').read_bytes())
    if value['model']=='qwen4-code':chat(value)
    elif value['model']=='flux1-dev':flux(value)
    else:raise ValueError('unknown runner')
