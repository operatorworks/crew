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
                self.assertEqual(describe(model)["state"], "ready")

    def test_preinference_evidence(self):
        from context_failure import classified, comfy_failure, publish
        with tempfile.TemporaryDirectory() as directory:
            spool = Path(directory)
            log = spool / 'backend.log'
            from test_phases import TRACE
            log.write_bytes(TRACE)
            self.assertTrue(comfy_failure(log))
            with log.open('ab') as stream:
                stream.write(b'ValueError: unrelated failure\n')
            self.assertFalse(comfy_failure(log))
            publish(spool, 'comfy_startup')
            self.assertTrue(classified(spool, 'comfy_startup'))
            self.assertFalse(classified(spool, 'flux_context'))
            evidence = spool / 'context.failure'
            encoded = evidence.read_bytes()
            for malformed in (b'', b'{}', encoded + b' ', encoded * 8):
                evidence.write_bytes(malformed)
                self.assertFalse(classified(spool, 'comfy_startup'))
            evidence.write_bytes(encoded)
            (spool / 'submitted').touch()
            self.assertFalse(classified(spool, 'comfy_startup'))

    def test_recovery_with_fresh_attempts(self):
        import contextlib
        import fcntl
        import io
        from context_failure import publish
        from subprocess import CompletedProcess
        for failures, expected in [(1, 0), (4, 0), (5, 77), ('workload', 77), ('other', 1), ('timeout', 77)]:
            with self.subTest(failures=failures), tempfile.TemporaryDirectory() as directory:
                job = Path(directory)
                lock = job / 'lock'
                lock.touch()
                (job / 'qualified-images').mkdir()
                settings = dict(width=512, height=512, steps=8, seed=42)
                request = dict(model='klein-4b', action='edit', settings=settings,
                               inputs=['input-0.png'], prompt='private fixture')
                raw = json.dumps(request)
                (job / 'request.json').write_text(raw)
                (job / 'input-0.png').write_bytes(b'original')
                action = dict(defaults=settings, maxPromptBytes=2048, inputs=dict(min=1))
                descriptor = dict(state='ready', actions=dict(edit=action))
                calls = []
                waits = []
                def child(argv, env, stdout, **kwargs):
                    spool = Path(env['OP_SPARK_SPOOL'])
                    self.assertNotIn(spool, calls)
                    calls.append(spool)
                    frame = spool / 'input/source1.png'
                    self.assertEqual(frame.read_bytes(), b'original')
                    frame.write_bytes(b'modified')
                    control = json.loads((spool / 'request.json').read_text())
                    self.assertEqual(control['seed'], 42)
                    if failures == 'workload':
                        stdout.write(b'out of memory')
                    elif failures == 'other':
                        return CompletedProcess(argv, 75)
                    elif failures == 'timeout' or (failures == 4 and sum(waits) < 197) or len(calls) <= failures:
                        publish(spool, 'comfy_startup')
                        stdout.write(b'out of memory')
                    else:
                        (spool / 'result.png').write_bytes(b'verified fixture')
                        return CompletedProcess(argv, 0)
                    return CompletedProcess(argv, 1)
                def backoff(delay):
                    with lock.open('rb') as client:
                        fcntl.flock(client, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.assertFalse(calls[-1].exists())
                    waits.append(delay)
                with patch.dict(os.environ, OP_SPARK_GPU_LOCK=str(lock), OP_MODEL_ROOT=directory,
                                OP_SPARK_STATE=directory):
                    run = runpy.run_path(str(HERE / 'image-backend'))['run']
                    with patch.dict(run.__globals__, describe=lambda _: descriptor), \
                            patch.object(Path, 'cwd', return_value=job), \
                            patch('resources.headroom', return_value=True), patch('resources.space_ok', return_value=True), \
                            patch('time.sleep', backoff), patch('time.monotonic', lambda: sum(waits) * (55 if failures == 'timeout' else 1)), patch('subprocess.run', child), \
                            contextlib.redirect_stdout(io.StringIO()) as events:
                        self.assertEqual(run(), expected)
                self.assertEqual(events.getvalue().splitlines(), ['{"event":"started"}'])
                self.assertEqual(waits, [5, 20, 60, 120][:min(failures, 4)] if type(failures) is int else [5] if failures == 'timeout' else [])
                self.assertEqual((job/'qualified-images/klein-4b.fault').exists(), failures == 'workload')
                self.assertEqual((job/'request.json').read_text(), raw)
                self.assertEqual((job/'result.png').exists(), expected == 0)
                self.assertTrue(all(not path.exists() for path in calls))

    def test_recovery_admission_expires_before_late_reacquisition(self):
        import fcntl
        with tempfile.TemporaryDirectory() as directory:
            job = Path(directory)
            lock = job / 'lock'
            lock.touch()
            settings = dict(width=512, height=512, steps=8, seed=42)
            request = dict(model='flux1-dev', action='generate', settings=settings, inputs=[], prompt='fixture')
            (job/'request.json').write_text(json.dumps(request))
            action = dict(defaults=settings, maxPromptBytes=2048)
            descriptor = dict(state='ready', actions=dict(generate=action))
            now = 0
            with patch.dict(os.environ, OP_SPARK_GPU_LOCK=str(lock), OP_MODEL_ROOT=directory,
                            OP_SPARK_STATE=directory), lock.open('rb') as contender:
                def sleep(seconds):
                    nonlocal now
                    if now == 0:
                        fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    now += seconds
                    if now == 270:
                        fcntl.flock(contender, fcntl.LOCK_UN)
                run = runpy.run_path(str(HERE/'image-backend'))['run']
                from unittest.mock import Mock
                launch = Mock(return_value='context')
                with patch.dict(run.__globals__, describe=lambda _: descriptor, launch=launch), \
                        patch('resources.headroom', return_value=True), patch('resources.space_ok',return_value=True), \
                        patch('time.monotonic',lambda: now),patch('time.sleep',sleep),patch.object(Path,'cwd',return_value=job):
                    self.assertEqual(run(),1)
                self.assertEqual(launch.call_count,1)
                self.assertEqual(now,270)
