import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock, patch
import sys

from components import HERE
from context_failure import classified

# This is the tail from the observed mem_get_info traceback, with paths removed.
CUDA_EXCEPTION = (
    b"torch.AcceleratorError: CUDA error: out of memory\n"
    b"Search for `cudaErrorMemoryAllocation' in the CUDA runtime documentation.\n"
    b"The CUDA driver logged these messages, which may provide useful details:\n"
    b"Returning 2 (CUDA_ERROR_OUT_OF_MEMORY) from cuDevicePrimaryCtxRetain\n"
)
TRACE = b'Traceback (most recent call last):\n  File "backend.py"\n' + CUDA_EXCEPTION


class PhaseTests(unittest.TestCase):
    def test_preinference_evidence(self):
        from context_failure import classified, comfy_failure, publish
        with tempfile.TemporaryDirectory() as directory:
            spool = Path(directory)
            log = spool / 'backend.log'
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

    def test_flux_context_and_weight_allocation(self):
        import other

        class AllocationError(RuntimeError):
            pass

        for phase in ("init", "memory", "weights", "denoise", "generic"):
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as directory:
                state = Path(directory)
                torch, diffusers = MagicMock(), MagicMock()
                torch.cuda.OutOfMemoryError = AllocationError
                pipeline = diffusers.FluxPipeline.from_pretrained.return_value
                boundary = {
                    "init": torch.cuda.init,
                    "memory": torch.cuda.mem_get_info,
                    "weights": pipeline.to,
                    "denoise": pipeline.to.return_value,
                    "generic": torch.cuda.init,
                }[phase]
                error = AllocationError("out of memory")
                if phase == "memory":
                    error = RuntimeError(CUDA_EXCEPTION.partition(b": ")[2].decode())
                if phase == "generic":
                    error = RuntimeError("unrelated error")
                boundary.side_effect = error
                with (
                    patch.dict(sys.modules, torch=torch, diffusers=diffusers),
                    patch.object(other, "STATE", state),
                ):
                    with self.assertRaises(RuntimeError):
                        other.flux(dict(prompt="fixture", size=512, steps=1, seed=0))
                self.assertEqual(classified(state, "flux_context"), phase in ("init", "memory"))

    def test_comfy_startup_and_ambiguous_submission(self):
        with patch.dict(sys.modules, PIL=MagicMock(), yaml=MagicMock()):
            import comfy
        for phase in ("startup", "unrelated", "readiness_timeout", "submission"):
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as directory:
                state = Path(directory)
                (state / "request.json").write_text(
                    json.dumps(dict(model="z-image-turbo", frames=[]))
                )
                server = MagicMock()
                early = phase in ("startup", "unrelated")
                server.poll.return_value = server.returncode = 1 if early else None

                def popen(*args, stdout, **kwargs):
                    stdout.write(TRACE)
                    if phase == "unrelated":
                        stdout.write(b"ValueError: unrelated error\n")
                    stdout.flush()
                    return server

                server.__enter__.return_value = server

                def fetch(path, *args):
                    if path == "/prompt" or phase == "readiness_timeout":
                        raise TimeoutError()
                    return b"{}"

                with (
                    patch.object(comfy, "STATE", state),
                    patch.object(comfy, "graph_for", return_value={}),
                    patch.object(comfy.yaml, "safe_dump", return_value=""),
                    patch.object(comfy, "fetch", fetch),
                    patch("subprocess.Popen", popen),
                    patch("time.sleep"),
                ):
                    with self.assertRaises((TimeoutError, RuntimeError)):
                        comfy.execute()
                self.assertEqual(classified(state, "comfy_startup"), phase == "startup")
                self.assertEqual((state / "submitted").exists(), phase == "submission")
