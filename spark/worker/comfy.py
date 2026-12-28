"""Execute one normalized Turbo operation in the worker's private network namespace."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import time
from urllib.parse import urlencode
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler, Request

from PIL import Image, ImageOps, ImageStat
import yaml

from components import REGISTRY
from context_failure import COMFY_STARTUP, comfy_failure, publish
from workflows import graph_for

LIMIT = 8 << 20
ORIGIN = 'http://127.0.0.1:8188'
STATE = Path('/state')


class RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('unexpected backend redirect')


def fetch(path, body=None, limit=1 << 20):
    client = build_opener(ProxyHandler({}), RejectRedirect())
    data = json.dumps(body).encode() if body is not None else None
    req = Request(ORIGIN + "/api" + path, data=data, headers={'Content-Type': 'application/json'})
    with client.open(req, timeout=10) as response:
        value = response.read(limit + 1)
    if len(value) > limit:
        raise ValueError('oversized backend response')
    return value


def cuda():
    import torch
    a = torch.ones((4, 4), dtype=torch.bfloat16, device='cuda')
    if (a @ a).sum().item() != 64 or torch.cuda.get_device_capability() != (12, 1):
        raise RuntimeError('CUDA BF16 qualification failed')
    print(json.dumps({'torch': torch.__version__, 'cuda': torch.version.cuda,
                      'capability': list(torch.cuda.get_device_capability())}), flush=True)


def execute(probe=False):
    request = json.loads((STATE / 'request.json').read_bytes())
    if request['model']=='qwen-image-21' and request['frames']:
        # The native node derives the target aspect ratio from its first reference.
        # Fit that reference into the requested square while preserving its shape.
        first=STATE/'input'/'source1.png'
        with Image.open(first, formats=['PNG']) as source:
            size=request['size']
            square=ImageOps.pad(source.convert('RGB'), (size, size), color='white')
        square.save(first, format='PNG')
    graph = graph_for(request)
    paths = {}
    for file, role in REGISTRY[request['model']]['files'].items():
        directory = {'encoder':'text_encoders','transformer':'diffusion_models','vae':'vae'}[role]
        paths[directory] = str((Path('/weights') / file).parent)
    (STATE / 'paths.yaml').write_text(yaml.safe_dump({'turbo':paths}))
    cmd = [sys.executable, '/comfy/main.py', '--offline', '--disable-all-custom-nodes',
           '--disable-metadata', '--base-directory', '/state', '--extra-model-paths-config',
           '/state/paths.yaml', '--listen', '127.0.0.1', '--port', '8188']
    with (STATE / 'backend.log').open('wb') as log, subprocess.Popen(cmd, stdout=log, stderr=log) as server:
        try:
            deadline = time.monotonic() + 580
            for _ in range(180):
                if server.poll() is not None:
                    if server.returncode and comfy_failure(STATE / 'backend.log'):
                        publish(STATE, COMFY_STARTUP)
                    raise RuntimeError('backend failed to start')
                try:
                    fetch('/system_stats')
                    break
                except OSError:
                    time.sleep(0.5)
            else:
                raise TimeoutError('backend readiness timeout')
            for node in graph.values():
                kind = node['class_type']
                info = json.loads(fetch('/object_info/'+kind))[kind]['input']
                declared = {**info['required'], **info.get('optional', {})}
                for key in ('unet_name','clip_name','vae_name'):
                    if key in node['inputs']:
                        spec=declared[key]
                        choices=spec[0] if isinstance(spec[0],list) else spec[1].get('options',[])
                        if node['inputs'][key] not in choices:
                            raise ValueError('component unavailable to workflow')
                if any(name.split('.')[0] not in declared and name not in declared for name in node['inputs']):
                    raise ValueError('workflow input mismatch')
            if probe:
                print(json.dumps({'workflow':'validated','nodes':len(graph)}),flush=True)
                return
            (STATE / 'submitted').touch(exist_ok=False)
            handle = json.loads(fetch('/prompt', {'prompt':graph}))['prompt_id']
            (STATE / 'handle').write_text(handle)
            while time.monotonic() < deadline:
                history = json.loads(fetch('/history/' + handle)).get(handle)
                if history:
                    break
                time.sleep(0.5)
            else:
                raise TimeoutError()
            if history['status']['status_str'] != 'success' or set(history['outputs']) != {'10'}:
                raise RuntimeError('unexpected workflow result')
            [image] = history['outputs']['10']['images']
            if (image['type'] != 'output' or image['subfolder'] != '' or
                    Path(image['filename']).name != image['filename'] or not image['filename'].endswith('.png')):
                raise ValueError('invalid output locator')
            raw = fetch('/view?' + urlencode({k:image[k] for k in ('type','subfolder','filename')}), limit=LIMIT)
            with Image.open(io.BytesIO(raw), formats=['PNG']) as opened:
                if opened.size != (request['size'],request['size']) or opened.n_frames != 1:
                    raise ValueError('unexpected image dimensions')
                rgb = opened.convert('RGB')
                clean = Image.frombytes('RGB', rgb.size, rgb.tobytes())
            output = io.BytesIO()
            clean.save(output, format='PNG')
            png = output.getvalue()
            if len(png) > LIMIT:
                raise ValueError('oversized PNG')
            (STATE / 'result.tmp').write_bytes(png)
            (STATE / 'result.tmp').replace(STATE / 'result.png')
            print(json.dumps({'sha256':hashlib.sha256(png).hexdigest(),'bytes':len(png),
                              'nonuniform':max(ImageStat.Stat(clean).var)>0}),flush=True)
        finally:
            server.terminate()
            try:
                server.wait(timeout=8)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--cuda-probe', action='store_true')
    parser.add_argument('--graph-probe', action='store_true')
    args = parser.parse_args()
    if args.cuda_probe:
        cuda()
    else:
        execute(args.graph_probe)
