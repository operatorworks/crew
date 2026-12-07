#!/usr/bin/env python3
"""Reject subordinate-ID collisions without changing host accounts."""
import importlib.util
from pathlib import Path

source = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('crew_rootless', source / 'deploy/vm/rootless.py')
rootless = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rootless)

mapping = rootless.subordinate_mapping('existing:100000:65536\n', 200000)
assert mapping == 'existing:100000:65536\ncrew-execution:200000:65536\n'
assert rootless.subordinate_mapping(mapping, 200000) == mapping
for content, start in [('existing:100000:65536\n', 150000),
                       ('existing:250000:65536\n', 200000),
                       ('crew-execution:100000:65536\n', 200000),
                       ('2001:200000:65536\n', 200000),
                       ('crew-execution:200000:65536\ncrew-execution:200000:65536\n', 200000),
                       ('', 1000), ('', 2**32 - 65536)]:
    try:
        rootless.subordinate_mapping(content, start)
    except ValueError:
        continue
    raise AssertionError('Conflicting subordinate ID intervals were accepted')
print('Subordinate-ID intervals preserve unrelated mappings, repeat exactly, and reject collisions or drift')
