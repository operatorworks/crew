import json
import unittest
import os
from pathlib import Path
import runpy
import tempfile
import time
from unittest.mock import patch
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

    def test_oom_cooldown_rechecks_existing_qualification(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
                "OP_MODEL_ROOT": directory, "OP_SPARK_STATE": directory}):
            adapter = runpy.run_path(str(HERE / "image-backend"))
            describe = adapter["describe"]
            qualified = Path(directory) / "qualified-images"
            qualified.mkdir()
            model = "z-image-turbo"
            fault = qualified / (model + ".fault")
            fault.touch()
            self.assertEqual(describe(model)["reason"], "backend_unavailable")
            # A request already admitted before discovery refreshed can wait for cooldown.
            job = Path(directory)
            lock = job / "gpu.lock"
            lock.touch()
            (job / "request.json").write_text(json.dumps({"model": model, "settings": {}}))
            with patch.dict(os.environ, {"OP_SPARK_GPU_LOCK": str(lock)}), patch.object(Path, "cwd", return_value=job), \
                    patch("resources.headroom", return_value=True), patch("resources.space_ok", return_value=True):
                self.assertEqual(adapter["run"](), 75)
            past = time.time() - 61
            os.utime(fault, (past, past))
            self.assertEqual(describe(model)["reason"], "unqualified")
            record = {"manifest": json.loads((HERE / (model + ".json")).read_bytes()),
                      "size": 512, "seed": 42, "steps": 8}
            (qualified / (model + ".json")).write_text(json.dumps(record))
            with patch.dict(describe.__globals__, {"verify_components": lambda *_: None}):
                self.assertEqual(describe(model)["actions"]["generate"]["seed"], {"min": 42, "max": 42})
                record["generateSeedRange"] = {"min": 0, "max": 255}
                (qualified / (model + ".json")).write_text(json.dumps(record))
                self.assertEqual(describe(model)["actions"]["generate"]["seed"], record["generateSeedRange"])
