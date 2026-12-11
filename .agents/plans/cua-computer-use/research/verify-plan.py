#!/usr/bin/env python3
"""Validate this planning artifact without running application or desktop tests."""
from pathlib import Path
import hashlib
import json
import re
import subprocess

plan = Path(__file__).resolve().parent.parent
repo = plan.parents[2]
assert plan.is_relative_to(repo)
files = sorted(plan.glob('[0-9][0-9]-*.md'))
assert len(files) == 8
assert [int(p.name[:2]) for p in files] == list(range(8))
overview = files[0].read_text()
block = re.search(r'## Application context\s+```json\n(.*?)\n```', overview, re.S)
assert block
context = json.loads(block.group(1))['application_context']
assert context['has_active_users'] is False
assert context['backward_compatibility_required'] is False
assert context['feature_flags'] == 'not-appropriate'
message = '\0'.join(['implementation-plan-application-context-v1', 'false', 'false', 'not-appropriate', context['confirmed_at']])
assert hashlib.sha256(message.encode()).hexdigest() == context['confirmation_digest']
links = 0
for p in files:
    for target in re.findall(r'\]\(([^)]+)\)', p.read_text()):
        if target.startswith(('https://', 'http://', '#')):
            continue
        target = target.split('#')[0]
        assert (p.parent / target).resolve().is_relative_to(repo), (p.name, target)
        assert (p.parent / target).exists(), (p.name, target)
        links += 1
inventory = json.loads((plan / 'research/source-inventory.json').read_text())
assert subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=repo, text=True).strip() == inventory['commit']
for name, digest in inventory['relevant_tracked_sha256'].items():
    assert hashlib.sha256((repo / name).read_bytes()).hexdigest() == digest, name
assert not subprocess.check_output(['git', 'diff', '--name-only'], cwd=repo, text=True).strip()
phases = {}
for phase in ['proposals', 'refinement']:
    phases[phase] = {}
    for attempt in sorted((plan / 'research' / phase).iterdir()):
        if not attempt.is_dir():
            continue
        seats = {}
        for file in sorted(attempt.glob('*/metadata.json')):
            value = json.loads(file.read_text())
            seats[file.parent.name] = value['status']
        phases[phase][attempt.name] = seats
        if any(seats.get(seat) != 'complete' for seat in ['opus', 'sol', 'grok']):
            assert 'Status: Blocked' in overview
local_changes = {}
for name in ['refinement', 'followup', 'final-candidate']:
    snapshot = plan / 'research' / (name + '-snapshot.json')
    if snapshot.exists():
        record = json.loads(snapshot.read_text())
        packet = plan / 'research' / (name + '-packet.md')
        assert hashlib.sha256(packet.read_bytes()).hexdigest() == record['packet_sha256']
        assert packet.stat().st_size <= 96 * 1024
        local_changes[name] = [p.name for p in files if
            hashlib.sha256(p.read_bytes()).hexdigest() != record['plan_files'][p.name]]
        if name == 'final-candidate':
            assert record['status'] == 'candidate-unreviewed'
            assert not local_changes[name]
print(json.dumps({'status': 'passed', 'numbered_documents': len(files), 'local_links': links,
                  'context_digest': 'valid', 'tracked_source': 'unchanged',
                  'panel': phases, 'changed_since_review_snapshots': local_changes, 'application_runtime_tests': 'not run'}, indent=2))
