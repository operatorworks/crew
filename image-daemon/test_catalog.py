import copy
import json
from pathlib import Path
import subprocess
import unittest
from catalog import load_catalog

HERE = Path(__file__).resolve().parent


class CatalogTests(unittest.TestCase):
    def test_validate_full_snapshot_atomically(self):
        original = json.loads(subprocess.check_output([HERE/"fake-backend", "describe"]))
        model = original["models"][0]
        for change in (
            lambda c: c["models"].append(model),
            lambda c: c["models"][0]["actions"]["generate"]["defaults"].update(width=95),
            lambda c: c["models"][0]["actions"]["edit"]["inputs"].update(min=3),
            lambda c: c["models"][0]["actions"]["edit"]["inputs"].update(types=["image/png"] * 2),
            lambda c: c["models"][0].update(label="bad\nname"),
        ):
            value = copy.deepcopy(original)
            change(value)
            with self.assertRaises(ValueError):
                load_catalog(json.dumps(value).encode())
        model["actions"]["future"] = {"opaque": True}
        original["complete"] = False
        snapshot = load_catalog(json.dumps(original).encode())
        self.assertFalse(snapshot["complete"])
        self.assertNotIn("future", snapshot["models"][0]["actions"])
