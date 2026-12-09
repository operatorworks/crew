#!/usr/bin/env python3
"""Exercise the actual Terraform mock plan/state producer with synthetic secrets."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--terraform', default='terraform')
args = parser.parse_args()
binary = shutil.which(args.terraform)
if not binary:
    parser.error('Terraform 1.17.3 is required')
repository = Path(__file__).resolve().parents[2]
module = Path('infra/digitalocean')
env = {key: value for key, value in os.environ.items()
       if not key.startswith('TF_')}
sentinels = {
    'DIGITALOCEAN_TOKEN': 'CREW_FIXTURE_SECRET_SENTINEL_DO',
    'SPACES_ACCESS_KEY_ID': 'CREW_FIXTURE_SECRET_SENTINEL_SPACES_ID',
    'SPACES_SECRET_ACCESS_KEY': 'CREW_FIXTURE_SECRET_SENTINEL_SPACES_SECRET',
}
env.update(sentinels)
with tempfile.TemporaryDirectory(prefix='crew-infra-fixture-') as directory:
    fixture = Path(directory)
    root = fixture / module
    cli_config = fixture / 'mock.tfrc'
    cli_config.write_text('disable_checkpoint = true\nprovider_installation {\n  direct {}\n}\n')
    env['TF_CLI_CONFIG_FILE'] = str(cli_config)
    version = json.loads(subprocess.check_output([binary, 'version', '-json'], env=env))
    if version['terraform_version'] != '1.17.3':
        parser.error('Use the pinned Terraform 1.17.3')
    # Preserve the module's relative path to its package pins. Copy only
    # checked-in inputs; the fixture has no local operator config or state.
    inputs = [module / name for name in ('versions.tf', 'variables.tf', 'main.tf', 'outputs.tf',
        '.terraform.lock.hcl', 'tests/installation.tftest.hcl')]
    inputs.append(Path('deploy/vm/pins.json'))
    for path in inputs:
        destination = fixture / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(repository / path, destination)
    subprocess.run([binary, 'init', '-backend=false', '-input=false', '-lockfile=readonly'], cwd=root, env=env,
                   check=True, stdout=subprocess.DEVNULL)
    result = subprocess.run([binary, 'test', '-json', '-verbose'], cwd=root, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False)
    frames = [json.loads(line) for line in result.stdout.splitlines()]
    summary = next(frame['test_summary'] for frame in frames if frame.get('type') == 'test_summary')
    if result.returncode or summary.get('status') != 'pass':
        raise SystemExit('Terraform mock checks failed; run terraform test for fixture diagnostics')
    states = [frame['test_state'] for frame in frames if frame.get('type') == 'test_state']
    plans = [frame['test_plan'] for frame in frames if frame.get('type') == 'test_plan']
    if len(states) != 1 or not plans:
        raise SystemExit('Missing actual mock state or plan evidence')
    allowed = {'digitalocean_ssh_key', 'digitalocean_volume', 'digitalocean_droplet', 'digitalocean_volume_attachment',
               'digitalocean_reserved_ip', 'digitalocean_reserved_ip_assignment', 'digitalocean_firewall', 'digitalocean_spaces_bucket'}
    resources = states[0]['root_module']['resources']
    if {resource['type'] for resource in resources} != allowed:
        raise SystemExit('Unexpected resource in fixture state; credential resources are forbidden')
    for evidence in states + plans:
        encoded = json.dumps(evidence)
        if any(secret in encoded for secret in sentinels.values()):
            raise SystemExit('A synthetic provider credential reached Terraform state or plan output')
    print('Terraform: five mock checks, owned state, plans, and synthetic credential separation passed; no cloud resources used.')
