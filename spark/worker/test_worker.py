import json
import unittest
from components import HERE, validate
from workflows import graph_for


class WorkerTests(unittest.TestCase):
    def test_public_manifest_rejects_private_or_missing_components(self):
        data=json.loads((HERE/'z-image-turbo.json').read_text())
        validate('z-image-turbo',data)
        for invalid in [data[:-1],data+[data[0]],[dict(data[0],destination='sentinel'),*data[1:]],
                        [dict(data[0],file='../outside'),*data[1:]]]:
            with self.assertRaises(ValueError):
                validate('z-image-turbo',invalid)

    def test_every_ordered_slot_and_binding(self):
        for model,count in [('qwen-image-21',10),('klein-4b',4)]:
            images=[bytes([i]) for i in range(count)]
            req={"model":model,"size":512,"steps":8,"seed":42,"prompt":"test","frames":images}
            graph=graph_for(req)
            for i in range(count):
                key='source'+str(i+1)
                self.assertEqual(graph[key]['inputs']['image'],key+'.png')
                if model=='qwen-image-21':
                    self.assertEqual(graph['4']['inputs']['images.image_'+str(i+1)],[key,0])
                else:
                    self.assertEqual(graph['latent'+str(i)]['inputs']['pixels'],[key,0])
