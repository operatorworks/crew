"""Materialize only built-in nodes. Source order is part of the request digest."""
import json
from pathlib import Path
from components import HERE, REGISTRY


def graph_for(r):
    model, size = r['model'], r['size']
    graph = json.loads((HERE/'turbo-workflow.json').read_text())

    def node(kind, **inputs):
        return {'class_type':kind,'inputs':inputs}

    files = {role:Path(p).name for p,role in REGISTRY[model]['files'].items()}
    graph['1']['inputs']['unet_name'] = files['transformer']
    graph['2']['inputs']['clip_name'] = files['encoder']
    graph['3']['inputs']['vae_name'] = files['vae']
    graph['4']['inputs']['text'] = r['prompt']
    graph['7']['inputs'].update(width=size, height=size)
    graph['8']['inputs'].update(steps=r['steps'], seed=r['seed'])
    if model == 'z-image-turbo':
        return graph
    del graph['6']
    sources = []
    for i in range(len(r['frames'])):
        name = 'source'+str(i+1)
        graph[name] = node('LoadImage',image=name+'.png')
        sources.append([name,0])
    if model == 'qwen-image-21':
        graph['2']['inputs']['type'] = 'qwen_image'
        graph['4'] = node('TextEncodeQwenImage21',clip=['2',0],vae=['3',0],prompt=r['prompt'],
                          negative_prompt='',resolution=size)
        for i,source in enumerate(sources,1):
            graph['4']['inputs']['images.image_'+str(i)]=source
        del graph['5']
        del graph['7']
        graph['8']['inputs']['latent_image']=['4',2]
        graph['8']['inputs'].update(model=['1',0],negative=['4',1],cfg=4.0,sampler_name='euler')
        return graph
    if model != 'klein-4b':
        raise ValueError('unsupported workflow')
    graph['2']['inputs']['type']='flux2'
    graph['7']['class_type']='EmptyFlux2LatentImage'
    pos,neg=['4',0],['5',0]
    for i,source in enumerate(sources):
        latent='latent'+str(i)
        graph[latent]=node('VAEEncode',pixels=source,vae=['3',0])
        p,n='pos'+str(i),'neg'+str(i)
        graph[p]=node('ReferenceLatent',conditioning=pos,latent=[latent,0])
        graph[n]=node('ReferenceLatent',conditioning=neg,latent=[latent,0])
        pos,neg=[p,0],[n,0]
    graph['guider']=node('CFGGuider',model=['1',0],positive=pos,negative=neg,cfg=1)
    graph['noise']=node('RandomNoise',noise_seed=r['seed'])
    graph['sigmas']=node('Flux2Scheduler',steps=r['steps'],width=size,height=size)
    graph['sampler']=node('KSamplerSelect',sampler_name='euler')
    graph['8']=node('SamplerCustomAdvanced',noise=['noise',0],guider=['guider',0],sampler=['sampler',0],
                    sigmas=['sigmas',0],latent_image=['7',0])
    return graph
