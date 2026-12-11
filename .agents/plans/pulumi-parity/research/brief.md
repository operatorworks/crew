# Pulumi parity research brief

## Request

Create the implementation plan on feat/pulumi-parity in operatorworks/crew. A fresh session implements and runs review-gauntlet. This session writes, commits and pushes only the plan. No PR, merge, cloud calls, deploys, credentials, or Terraform changes beyond documentation cross-links. Leave the shared hub and other tmux sessions alone.

Add a sibling Go Pulumi DigitalOcean program with full behavioral parity to Terraform 1.17.3 / DigitalOcean 2.109.0. Cover every resource, variable (type, default, validation, description, sensitivity), and output. Provider authentication stays in DIGITALOCEAN_TOKEN and SPACES_ACCESS_KEY_ID / SPACES_SECRET_ACCESS_KEY only. Neither path can share ownership of the same installation. No state migration/import tooling, additional resources, cloud backend or ESC. Add offline Pulumi WithMocks checks covering all resources, validations and outputs, plus a source parity check if feasible. Add SHA-pinned fixture-only Go vet/build/test CI within infrastructure.yml and adjust path filters. Cross-link both implementations in deployment docs. Reference birbhomes infra and scripts/pulumi-local.py read-only for conventions.

Matt confirmed has_active_users=false, backward_compatibility_required=false, feature_flags=not-applicable. Preserve the Terraform contract as the requested feature baseline. No feature flag. The panel uses Opus, gpt-6.2-sol, Grok; no Fable or Astra. Unset CLAUDE_CODE_OAUTH_TOKEN for every seat call.

## Repository snapshot

HEAD and origin/main 9d6aea13f42ec101a850b5037344e893c977b6c0. Initial tracked, staged and untracked inventories empty. No applicable in-tree or ancestor AGENTS.md or CONTRIBUTING file found. Prior plan uses numbered files under .agents/plans/trusted-codex, fenced context and separate research records. Plan creation does not touch issue trackers. Source paths below are relative to crew unless prefixed birbhomes.

infra/digitalocean/ defines eight resources without DNS and ten with DNS. Eleven inputs and six public outputs. deploy/vm/pins.json drives bootstrap package pins and deploy/vm/README.md links deployment infra at its start. deploy/vm/README.md:571 and docs/native-clients.md:102 discuss credential separation and need language covering both paths. Existing CI watches Terraform and its workflow. Terraform mock tests cover one applied no-DNS fixture, one DNS plan and three validation failures. Go mocks can verify registration inputs and stack outputs, but do not prove provider serialization or real engine lifecycle behavior. Resolve SDK bridge version, numeric ID conversion, opt-in null, protect/replace behavior, config loading, and safe DIY state docs. Verify actual platform/API contracts before relying on them.

## Source excerpts

### infra/digitalocean/versions.tf

```text
     1	terraform {
     2	  required_version = "= 1.17.3"
     3	  required_providers {
     4	    digitalocean = {
     5	      source  = "digitalocean/digitalocean"
     6	      version = "= 2.109.0"
     7	    }
     8	  }
     9	}
    10
    11	# DIGITALOCEAN_TOKEN and SPACES_ACCESS_KEY_ID/SPACES_SECRET_ACCESS_KEY are
    12	# provider environment inputs. No credential is a Terraform variable/resource.
    13	provider "digitalocean" {}
```

### infra/digitalocean/variables.tf

```text
     1	variable "name" {
     2	  type        = string
     3	  description = "Unique installation resource name."
     4	  validation {
     5	    condition     = can(regex("^[a-z][a-z0-9-]{2,40}$", var.name))
     6	    error_message = "Use 3–41 lowercase letters, digits or hyphens, beginning with a letter."
     7	  }
     8	}
     9	variable "region" {
    10	  type        = string
    11	  description = "Explicit Droplet and block-volume region."
    12	  validation {
    13	    condition     = can(regex("^[a-z]{3}[0-9]+$", var.region))
    14	    error_message = "Supply a DigitalOcean region slug."
    15	  }
    16	}
    17	variable "image_id" {
    18	  type        = number
    19	  description = "Operator-reviewed numeric Ubuntu LTS image ID, pinned before plan/apply; rolling image slugs are not accepted."
    20	  validation {
    21	    condition     = var.image_id > 0 && floor(var.image_id) == var.image_id
    22	    error_message = "Supply the exact positive numeric image ID selected for this region."
    23	  }
    24	}
    25	variable "hostname" {
    26	  type        = string
    27	  description = "Operator-controlled public TLS hostname."
    28	  validation {
    29	    condition     = length(var.hostname) <= 253 && alltrue([for label in split(".", var.hostname) : length(label) <= 63]) && can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.hostname))
    30	    error_message = "Supply a lowercase fully qualified hostname without a wildcard or trailing dot."
    31	  }
    32	}
    33	variable "ssh_public_key" {
    34	  type        = string
    35	  description = "Public Ed25519 operator SSH key; never supply a private key. Import the resource if this key already exists in the account."
    36	  validation {
    37	    condition     = can(regex("^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [^\\r\\n]*)?$", var.ssh_public_key))
    38	    error_message = "Supply a single-line public Ed25519 SSH key."
    39	  }
    40	}
    41	variable "operator_cidrs" {
    42	  type        = set(string)
    43	  description = "IPv4/IPv6 operator networks allowed to SSH. Public /0 SSH access is rejected."
    44	  validation {
    45	    condition = length(var.operator_cidrs) > 0 && length(var.operator_cidrs) <= 32 && alltrue([
    46	      for cidr in var.operator_cidrs : can(cidrhost(cidr, 0)) && try(tonumber(split("/", cidr)[1]) > 0, false)
    47	    ])
    48	    error_message = "Supply 1–32 explicit valid CIDRs, with no IPv4 or IPv6 /0 network."
    49	  }
    50	}
    51	variable "size" {
    52	  type        = string
    53	  default     = "s-4vcpu-8gb"
    54	  description = "Initial unbenchmarked capacity default; actual two-job and isolation qualification is required."
    55	  validation {
    56	    condition     = can(regex("^[a-z0-9-]+$", var.size))
    57	    error_message = "Supply a size slug available in the selected region."
    58	  }
    59	}
    60	variable "volume_gib" {
    61	  type        = number
    62	  default     = 100
    63	  description = "Protected persistent data volume size in GiB."
    64	  validation {
    65	    condition     = var.volume_gib >= 100 && floor(var.volume_gib) == var.volume_gib
    66	    error_message = "Use an integer volume size of at least 100 GiB."
    67	  }
    68	}
    69	variable "spaces_region" {
    70	  type        = string
    71	  description = "Explicit Spaces backup region."
    72	  validation {
    73	    condition     = can(regex("^[a-z]{3}[0-9]+$", var.spaces_region))
    74	    error_message = "Supply a Spaces region slug."
    75	  }
    76	}
    77	variable "backup_bucket" {
    78	  type        = string
    79	  description = "Unique private Spaces backup bucket name."
    80	  validation {
    81	    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.backup_bucket))
    82	    error_message = "Use a 3–63 character lowercase bucket name."
    83	  }
    84	}
    85	variable "dns_zone" {
    86	  type        = string
    87	  default     = null
    88	  nullable    = true
    89	  description = "Optional existing DO-managed DNS zone. Only the named host's A/AAAA records are managed."
    90	  validation {
    91	    condition     = var.dns_zone == null ? true : var.hostname == var.dns_zone || endswith(var.hostname, ".${var.dns_zone}")
    92	    error_message = "The hostname must be the selected DNS zone or one of its subdomains."
    93	  }
    94	}
```

### infra/digitalocean/main.tf

```text
     1	locals {
     2	  volume_name     = "${var.name}-data"
     3	  dns_name        = var.dns_zone == null ? null : var.hostname == var.dns_zone ? "@" : trimsuffix(var.hostname, ".${var.dns_zone}")
     4	  system_packages = jsondecode(file("${path.module}/../../deploy/vm/pins.json")).systemPackages
     5	  bootstrap = {
     6	    package_update = true
     7	    packages       = concat(["ca-certificates", "curl", "gnupg", "unzip", "jq"], [for name, version in local.system_packages : [name, version]])
     8	    users = [{
     9	      name                = "crew-admin"
    10	      groups              = ["sudo"]
    11	      shell               = "/bin/bash"
    12	      sudo                = "ALL=(ALL) NOPASSWD:ALL"
    13	      lock_passwd         = true
    14	      ssh_authorized_keys = [var.ssh_public_key]
    15	    }]
    16	    ssh_pwauth = false
    17	    write_files = [{
    18	      path        = "/etc/crew/bootstrap.json"
    19	      owner       = "root:root"
    20	      permissions = "0644"
    21	      content = jsonencode({
    22	        hostname      = var.hostname
    23	        volume_device = "/dev/disk/by-id/scsi-0DO_Volume_${local.volume_name}"
    24	      })
    25	    }]
    26	  }
    27	}
    28
    29	resource "digitalocean_ssh_key" "operator" {
    30	  name       = "${var.name}-operator"
    31	  public_key = var.ssh_public_key
    32	}
    33
    34	resource "digitalocean_volume" "data" {
    35	  region                  = var.region
    36	  name                    = local.volume_name
    37	  size                    = var.volume_gib
    38	  initial_filesystem_type = "ext4"
    39	  description             = "Crew persistent data; exclusive attachment and explicit restore/cutover required"
    40	  lifecycle { prevent_destroy = true }
    41	}
    42
    43	resource "digitalocean_droplet" "crew" {
    44	  name              = var.name
    45	  region            = var.region
    46	  image             = tostring(var.image_id)
    47	  size              = var.size
    48	  ipv6              = true
    49	  monitoring        = true
    50	  graceful_shutdown = true
    51	  ssh_keys          = [digitalocean_ssh_key.operator.fingerprint]
    52	  user_data         = "#cloud-config\n${yamlencode(local.bootstrap)}"
    53	  lifecycle { prevent_destroy = true }
    54	}
    55
    56	# This is the only attachment owner; volume_ids is deliberately absent above.
    57	resource "digitalocean_volume_attachment" "data" {
    58	  droplet_id = digitalocean_droplet.crew.id
    59	  volume_id  = digitalocean_volume.data.id
    60	}
    61
    62	resource "digitalocean_reserved_ip" "public" { region = var.region }
    63	resource "digitalocean_reserved_ip_assignment" "crew" {
    64	  droplet_id = digitalocean_droplet.crew.id
    65	  ip_address = digitalocean_reserved_ip.public.ip_address
    66	}
    67
    68	resource "digitalocean_firewall" "crew" {
    69	  name        = "${var.name}-ingress"
    70	  droplet_ids = [digitalocean_droplet.crew.id]
    71	  inbound_rule {
    72	    protocol         = "tcp"
    73	    port_range       = "22"
    74	    source_addresses = sort(tolist(var.operator_cidrs))
    75	  }
    76	  dynamic "inbound_rule" {
    77	    for_each = ["80", "443"]
    78	    content {
    79	      protocol         = "tcp"
    80	      port_range       = inbound_rule.value
    81	      source_addresses = ["0.0.0.0/0", "::/0"]
    82	    }
    83	  }
    84	  dynamic "outbound_rule" {
    85	    for_each = ["tcp", "udp"]
    86	    content {
    87	      protocol              = outbound_rule.value
    88	      port_range            = "1-65535"
    89	      destination_addresses = ["0.0.0.0/0", "::/0"]
    90	    }
    91	  }
    92	  outbound_rule {
    93	    protocol              = "icmp"
    94	    destination_addresses = ["0.0.0.0/0", "::/0"]
    95	  }
    96	}
    97
    98	resource "digitalocean_spaces_bucket" "backups" {
    99	  name          = var.backup_bucket
   100	  region        = var.spaces_region
   101	  acl           = "private"
   102	  force_destroy = false
   103	  versioning { enabled = true }
   104	  lifecycle { prevent_destroy = true }
   105	}
   106
   107	resource "digitalocean_record" "ipv4" {
   108	  count  = var.dns_zone == null ? 0 : 1
   109	  domain = var.dns_zone
   110	  name   = local.dns_name
   111	  type   = "A"
   112	  value  = digitalocean_reserved_ip.public.ip_address
   113	  ttl    = 300
   114	}
   115	resource "digitalocean_record" "ipv6" {
   116	  count  = var.dns_zone == null ? 0 : 1
   117	  domain = var.dns_zone
   118	  name   = local.dns_name
   119	  type   = "AAAA"
   120	  value  = digitalocean_droplet.crew.ipv6_address
   121	  ttl    = 300
   122	}
```

### infra/digitalocean/outputs.tf

```text
     1	output "public_ipv4" { value = digitalocean_reserved_ip.public.ip_address }
     2	output "public_ipv6" { value = digitalocean_droplet.crew.ipv6_address }
     3	output "hostname" { value = var.hostname }
     4	output "volume_id" { value = digitalocean_volume.data.id }
     5	output "backup_endpoint" { value = digitalocean_spaces_bucket.backups.endpoint }
     6	output "backup_bucket" { value = digitalocean_spaces_bucket.backups.name }
```

### infra/digitalocean/README.md

```text
     1	# Reference VM infrastructure
     2
     3	This module defines one IPv6-enabled Droplet, one protected ext4 data volume, a stable IPv4 address, operator-only SSH ingress, public HTTP/HTTPS ingress, and a private versioned Spaces bucket. Optional DNS management touches only the selected hostname's A and AAAA records in an existing zone. HTTP port 80 supports Caddy certificate renewal and HTTPS redirects; application traffic uses 443.
     4
     5	Terraform is pinned to 1.17.3 and the DigitalOcean provider to 2.109.0. The committed dependency lock includes verified provider hashes for x64 and ARM64 on Linux and macOS. Supply an exact numeric Ubuntu LTS image ID selected in the target region. There is no rolling image slug or claimed verified image default. Record that ID in the reviewed private variable file before planning. The installation's host checks must qualify the actual image and confinement features before coding admission is enabled.
     6
     7	The initial `s-4vcpu-8gb` size and 100-GiB volume are unbenchmarked defaults. This module does not establish nested virtualization, kernel isolation support, two-job capacity, or deployment readiness. A mock-provider plan is not an account-backed plan. Cloud apply and real host qualification require separate operator execution.
     8
     9	## Validate locally
    10
    11	```sh
    12	terraform fmt -check -recursive
    13	terraform init -backend=false -input=false
    14	terraform validate
    15	terraform test
    16	python3 verify.py
    17	```
    18
    19	The tests use Terraform's mock provider and fixture-only public values. They require no cloud account and create no remote resources. `verify.py` copies only module source into an isolated directory, overrides provider credentials with synthetic sentinels, produces actual mock state and plans, and checks their resource types and credential separation. It excludes operator variable files and local backend state. This verifies the fixture data flow; it does not certify a real account plan or runtime image.
    20
    21	## Prepare an operator plan
    22
    23	Supply these nonsecret inputs in a private, untracked variable file: `name`, `region`, `image_id`, `hostname`, `ssh_public_key`, `operator_cidrs`, `spaces_region`, and `backup_bucket`. Optional inputs are `size`, `volume_gib`, and `dns_zone`. Only public Ed25519 SSH keys are accepted. If that key already exists in the DO account, import it into `digitalocean_ssh_key.operator` before planning.
    24
    25	Provide `DIGITALOCEAN_TOKEN`, `SPACES_ACCESS_KEY_ID`, and `SPACES_SECRET_ACCESS_KEY` through the operator process environment. The provider reads them directly. Do not add token/password/key resources or put credential values in variable files. Model, GitHub, database, APNs, TLS, and backup runtime credentials are installed separately on the VM.
    26
    27	```sh
    28	terraform plan -var-file=/private/path/crew.tfvars -out=/private/path/crew.tfplan
    29	terraform show /private/path/crew.tfplan
    30	```
    31
    32	Inspect replacements and attachment changes before any authorized apply. Droplet, volume, and bucket destruction are protected. Changing cloud-init, the image, or SSH key binding can require a Droplet replacement; protection deliberately blocks it. Do not remove that protection until the old deployment has been drained and fenced and the replacement plan has been reviewed. Volume attachment has exactly one resource owner; do not also set Droplet `volume_ids`.
    33
    34	Bootstrap creates a public-key-only `crew-admin` account, installs basic public packages, and records the hostname and volume device path. It installs no service credentials and starts no coding services. Runtime updates belong in the repeatable VM installer rather than cloud-init edits.
    35
    36	Keep state and saved plans private even though credential values are excluded. They contain operational resource identities and network configuration. A successful plan does not authorize provisioning, DNS changes, deployment cutover, or destruction.
    37
    38	The resource boundaries follow DigitalOcean's [Droplet replacement and attachment rules](https://docs.digitalocean.com/reference/terraform/reference/resources/droplet/) and [private Spaces bucket configuration](https://docs.digitalocean.com/reference/terraform/reference/resources/spaces_bucket/).
```

### infra/digitalocean/verify.py

```text
     1	#!/usr/bin/env python3
     2	"""Exercise the actual Terraform mock plan/state producer with synthetic secrets."""
     3	import argparse
     4	import json
     5	import os
     6	from pathlib import Path
     7	import shutil
     8	import subprocess
     9	import tempfile
    10
    11	parser = argparse.ArgumentParser(description=__doc__)
    12	parser.add_argument('--terraform', default='terraform')
    13	args = parser.parse_args()
    14	binary = shutil.which(args.terraform)
    15	if not binary:
    16	    parser.error('Terraform 1.17.3 is required')
    17	version = json.loads(subprocess.check_output([binary, 'version', '-json']))
    18	if version['terraform_version'] != '1.17.3':
    19	    parser.error('Use the pinned Terraform 1.17.3')
    20
    21	source = Path(__file__).resolve().parent
    22	env = {key: value for key, value in os.environ.items()
    23	       if not key.startswith(('TF_VAR_', 'TF_CLI_ARGS')) and key not in ('TF_DATA_DIR', 'TF_WORKSPACE')}
    24	sentinels = {
    25	    'DIGITALOCEAN_TOKEN': 'CREW_FIXTURE_SECRET_SENTINEL_DO',
    26	    'SPACES_ACCESS_KEY_ID': 'CREW_FIXTURE_SECRET_SENTINEL_SPACES_ID',
    27	    'SPACES_SECRET_ACCESS_KEY': 'CREW_FIXTURE_SECRET_SENTINEL_SPACES_SECRET',
    28	}
    29	env.update(sentinels)
    30	with tempfile.TemporaryDirectory(prefix='crew-infra-fixture-') as directory:
    31	    stage = Path(directory)
    32	    root = stage / 'infra/digitalocean'
    33	    pins_src = source.parent.parent / 'deploy/vm/pins.json'
    34	    pins_dst = stage / 'deploy/vm/pins.json'
    35	    pins_dst.parent.mkdir(parents=True, exist_ok=True)
    36	    shutil.copyfile(pins_src, pins_dst)
    37	    # Exclude any operator tfvars, local state, plans or backend metadata.
    38	    for name in ('versions.tf', 'variables.tf', 'main.tf', 'outputs.tf', '.terraform.lock.hcl', 'tests/installation.tftest.hcl'):
    39	        destination = root / name
    40	        destination.parent.mkdir(parents=True, exist_ok=True)
    41	        shutil.copyfile(source / name, destination)
    42	    subprocess.run([binary, 'init', '-backend=false', '-input=false', '-lockfile=readonly'], cwd=root, env=env,
    43	                   check=True, stdout=subprocess.DEVNULL)
    44	    result = subprocess.run([binary, 'test', '-json', '-verbose'], cwd=root, env=env,
    45	                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False)
    46	    frames = [json.loads(line) for line in result.stdout.splitlines()]
    47	    summary = next(frame['test_summary'] for frame in frames if frame.get('type') == 'test_summary')
    48	    if result.returncode or summary.get('status') != 'pass':
    49	        raise SystemExit('Terraform mock checks failed; run terraform test for fixture diagnostics')
    50	    states = [frame['test_state'] for frame in frames if frame.get('type') == 'test_state']
    51	    plans = [frame['test_plan'] for frame in frames if frame.get('type') == 'test_plan']
    52	    if len(states) != 1 or not plans:
    53	        raise SystemExit('Missing actual mock state or plan evidence')
    54	    allowed = {'digitalocean_ssh_key', 'digitalocean_volume', 'digitalocean_droplet', 'digitalocean_volume_attachment',
    55	               'digitalocean_reserved_ip', 'digitalocean_reserved_ip_assignment', 'digitalocean_firewall', 'digitalocean_spaces_bucket'}
    56	    resources = states[0]['root_module']['resources']
    57	    if {resource['type'] for resource in resources} != allowed:
    58	        raise SystemExit('Unexpected resource in fixture state; credential resources are forbidden')
    59	    for evidence in states + plans:
    60	        encoded = json.dumps(evidence)
    61	        if any(secret in encoded for secret in sentinels.values()):
    62	            raise SystemExit('A synthetic provider credential reached Terraform state or plan output')
    63	    print('Terraform: five mock checks, owned state, plans, and synthetic credential separation passed; no cloud resources used.')
```

### infra/digitalocean/tests/installation.tftest.hcl

```text
     1	mock_provider "digitalocean" {
     2	  mock_resource "digitalocean_droplet" {
     3	    defaults = { id = "123456789", ipv6_address = "2001:db8::1" }
     4	  }
     5	  mock_resource "digitalocean_reserved_ip" {
     6	    defaults = { ip_address = "203.0.113.10" }
     7	  }
     8	}
     9
    10	variables {
    11	  name           = "crew-fixture"
    12	  region         = "nyc3"
    13	  image_id       = 123456789
    14	  hostname       = "crew.example.com"
    15	  ssh_public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZpeHR1cmVPbmx5Tm9MaXZlQWNjZXNzS2V5 fixture-only"
    16	  operator_cidrs = ["192.0.2.0/24", "2001:db8::/64"]
    17	  spaces_region  = "nyc3"
    18	  backup_bucket  = "crew-fixture-backups"
    19	}
    20
    21	run "private_bootstrap_and_backups" {
    22	  command = apply
    23	  assert {
    24	    condition     = digitalocean_spaces_bucket.backups.acl == "private" && !digitalocean_spaces_bucket.backups.force_destroy
    25	    error_message = "Backups must remain private and protected from nonempty deletion."
    26	  }
    27	  assert {
    28	    condition     = digitalocean_volume.data.size == 100 && digitalocean_volume.data.initial_filesystem_type == "ext4"
    29	    error_message = "Preserve the explicit persistent filesystem and baseline capacity."
    30	  }
    31	  assert {
    32	    condition     = length(digitalocean_record.ipv4) == 0 && length(digitalocean_record.ipv6) == 0
    33	    error_message = "DNS management must be opt-in."
    34	  }
    35	  assert {
    36	    condition = alltrue([
    37	      for rule in digitalocean_firewall.crew.inbound_rule :
    38	      rule.port_range == "22" ? toset(rule.source_addresses) == var.operator_cidrs : contains(["80", "443"], rule.port_range)
    39	    ])
    40	    error_message = "Only operator SSH and public HTTP/HTTPS may enter the VM."
    41	  }
    42	  assert {
    43	    condition     = startswith(digitalocean_droplet.crew.user_data, "#cloud-config\n") && !strcontains(digitalocean_droplet.crew.user_data, "CREW_FIXTURE_SECRET_SENTINEL")
    44	    error_message = "Bootstrap must contain only public configuration, not provider environment credentials."
    45	  }
    46	}
    47
    48	run "only_named_dns_records" {
    49	  command = plan
    50	  variables { dns_zone = "example.com" }
    51	  assert {
    52	    condition     = digitalocean_record.ipv4[0].name == "crew" && digitalocean_record.ipv6[0].name == "crew"
    53	    error_message = "DNS management must remain limited to the selected hostname."
    54	  }
    55	}
    56
    57	run "reject_world_ssh" {
    58	  command = plan
    59	  variables { operator_cidrs = ["0.0.0.0/0", "::/0"] }
    60	  expect_failures = [var.operator_cidrs]
    61	}
    62	run "reject_rolling_or_invalid_image" {
    63	  command = plan
    64	  variables { image_id = 0 }
    65	  expect_failures = [var.image_id]
    66	}
    67	run "reject_unrelated_dns_zone" {
    68	  command = plan
    69	  variables { dns_zone = "other.example" }
    70	  expect_failures = [var.dns_zone]
    71	}
```

### .github/workflows/infrastructure.yml

```text
     1	name: Reference infrastructure (fixture only)
     2	on:
     3	  pull_request:
     4	    paths: ['infra/digitalocean/**', '.github/workflows/infrastructure.yml']
     5	  push:
     6	    paths: ['infra/digitalocean/**', '.github/workflows/infrastructure.yml']
     7	permissions:
     8	  contents: read
     9	jobs:
    10	  terraform:
    11	    runs-on: ubuntu-24.04
    12	    timeout-minutes: 10
    13	    defaults:
    14	      run:
    15	        working-directory: infra/digitalocean
    16	    steps:
    17	      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
    18	      - uses: hashicorp/setup-terraform@b9cd54a3c349d3f38e8881555d616ced269862dd
    19	        with:
    20	          terraform_version: 1.17.3
    21	          terraform_wrapper: false
    22	      - run: terraform fmt -check -recursive
    23	      - run: terraform init -backend=false -input=false -lockfile=readonly
    24	      - run: terraform validate
    25	      - name: Mock-provider checks without a cloud account
    26	        env:
    27	          DIGITALOCEAN_TOKEN: CREW_FIXTURE_SECRET_SENTINEL_DO
    28	          SPACES_ACCESS_KEY_ID: CREW_FIXTURE_SECRET_SENTINEL_SPACES_ID
    29	          SPACES_SECRET_ACCESS_KEY: CREW_FIXTURE_SECRET_SENTINEL_SPACES_SECRET
    30	        run: python3 verify.py
```

### birbhomes/infra/Pulumi.yaml

```text
     1	name: birbhomes-netbird
     2	description: DigitalOcean foundation for the self-hosted birb.homes NetBird deployment
     3	runtime: go
```

### birbhomes/infra/main.go

```text
     1	package main
     2
     3	import (
     4		"bytes"
     5		_ "embed"
     6		"fmt"
     7		"net/mail"
     8		"net/netip"
     9		"os"
    10		"strings"
    11		"text/template"
    12
    13		"github.com/pulumi/pulumi-digitalocean/sdk/v4/go/digitalocean"
    14		"github.com/pulumi/pulumi/sdk/v3/go/pulumi"
    15		"github.com/pulumi/pulumi/sdk/v3/go/pulumi/config"
    16		"golang.org/x/crypto/ssh"
    17	)
    18
    19	//go:embed cloud-init.yaml.tmpl
    20	var cloudInit string
    21
    22	type settings struct {
    23		Region, SSHKey string
    24		AdminCIDRs     []string
    25		PublicHTTPS    bool
    26		AlertEmail     string
    27	}
    28
    29	func validate(s settings) error {
    30		if s.AlertEmail != "" {
    31			if _, err := mail.ParseAddress(s.AlertEmail); err != nil {
    32				return fmt.Errorf("invalid alertEmail: %w", err)
    33			}
    34		}
    35		if s.Region != "nyc1" && s.Region != "nyc2" && s.Region != "nyc3" {
    36			return fmt.Errorf("region must be an NYC region; review price and locality before extending")
    37		}
    38		_, _, _, rest, err := ssh.ParseAuthorizedKey([]byte(s.SSHKey))
    39		if err != nil || len(bytes.TrimSpace(rest)) != 0 || strings.ContainsAny(s.SSHKey, "\r\n") {
    40			return fmt.Errorf("sshPublicKeyFile must contain exactly one authorized public key")
    41		}
    42		if len(s.AdminCIDRs) == 0 {
    43			return fmt.Errorf("adminCIDRs must contain an administrative source prefix")
    44		}
    45		for _, cidr := range s.AdminCIDRs {
    46			p, err := netip.ParsePrefix(cidr)
    47			if err != nil || p.Bits() == 0 || p != p.Masked() {
    48				return fmt.Errorf("invalid or unrestricted administrative CIDR %q", cidr)
    49			}
    50			if !p.Addr().IsGlobalUnicast() || p.Addr().IsPrivate() {
    51				return fmt.Errorf("administrative CIDR must use the public egress address: %q", cidr)
    52			}
    53		}
    54		return nil
    55	}
    56
    57	func deploy(ctx *pulumi.Context, s settings) error {
    58		if err := validate(s); err != nil {
    59			return err
    60		}
    61		sizes, err := digitalocean.GetSizes(ctx, &digitalocean.GetSizesArgs{Filters: []digitalocean.GetSizesFilter{
    62			{Key: "slug", Values: []string{"s-1vcpu-2gb"}},
    63			{Key: "regions", Values: []string{s.Region}},
    64		}}, nil)
    65		if err != nil {
    66			return fmt.Errorf("verify live size and price: %w", err)
    67		}
    68		if len(sizes.Sizes) != 1 || !sizes.Sizes[0].Available || sizes.Sizes[0].Memory < 2048 {
    69			return fmt.Errorf("bundled 2 GB plan unavailable in %s", s.Region)
    70		}
    71		monthly := sizes.Sizes[0].PriceMonthly * 1.2
    72		if monthly <= 0 || monthly >= 20 {
    73			return fmt.Errorf("droplet plus weekly backup is $%.2f/month; requires review against $20 budget", monthly)
    74		}
    75		t, err := template.New("cloud-init").Parse(cloudInit)
    76		if err != nil {
    77			return err
    78		}
    79		var userData bytes.Buffer
    80		if err := t.Execute(&userData, s); err != nil {
    81			return err
    82		}
    83		key, err := digitalocean.NewSshKey(ctx, "netbird-admin", &digitalocean.SshKeyArgs{
    84			Name: pulumi.String("birbhomes-netbird-admin"), PublicKey: pulumi.String(s.SSHKey),
    85		}, pulumi.Protect(true))
    86		if err != nil {
    87			return err
    88		}
    89		tag, err := digitalocean.NewTag(ctx, "netbird", &digitalocean.TagArgs{Name: pulumi.String("birbhomes-netbird")})
    90		if err != nil {
    91			return err
    92		}
    93		admin := pulumi.ToStringArray(s.AdminCIDRs)
    94		public := pulumi.StringArray{pulumi.String("0.0.0.0/0"), pulumi.String("::/0")}
    95		https := admin
    96		if s.PublicHTTPS {
    97			https = public
    98		}
    99		// Attach by tag and create before the VM so there is no unfiltered bootstrap window.
   100		firewall, err := digitalocean.NewFirewall(ctx, "netbird", &digitalocean.FirewallArgs{
   101			Name: pulumi.String("birbhomes-netbird"), Tags: pulumi.StringArray{tag.Name},
   102			InboundRules: digitalocean.FirewallInboundRuleArray{
   103				&digitalocean.FirewallInboundRuleArgs{Protocol: pulumi.String("tcp"), PortRange: pulumi.String("22"), SourceAddresses: admin},
   104				&digitalocean.FirewallInboundRuleArgs{Protocol: pulumi.String("tcp"), PortRange: pulumi.String("80"), SourceAddresses: public},
   105				&digitalocean.FirewallInboundRuleArgs{Protocol: pulumi.String("tcp"), PortRange: pulumi.String("443"), SourceAddresses: https},
   106				&digitalocean.FirewallInboundRuleArgs{Protocol: pulumi.String("udp"), PortRange: pulumi.String("3478"), SourceAddresses: public},
   107				&digitalocean.FirewallInboundRuleArgs{Protocol: pulumi.String("udp"), PortRange: pulumi.String("51820"), SourceAddresses: public},
   108			},
   109			OutboundRules: digitalocean.FirewallOutboundRuleArray{
   110				&digitalocean.FirewallOutboundRuleArgs{Protocol: pulumi.String("tcp"), PortRange: pulumi.String("1-65535"), DestinationAddresses: public},
   111				&digitalocean.FirewallOutboundRuleArgs{Protocol: pulumi.String("udp"), PortRange: pulumi.String("1-65535"), DestinationAddresses: public},
   112				&digitalocean.FirewallOutboundRuleArgs{Protocol: pulumi.String("icmp"), DestinationAddresses: public},
   113			},
   114		}, pulumi.Protect(true))
   115		if err != nil {
   116			return err
   117		}
   118		vm, err := digitalocean.NewDroplet(ctx, "netbird", &digitalocean.DropletArgs{
   119			Name: pulumi.String("birbhomes-netbird"), Region: pulumi.String(s.Region),
   120			Image: pulumi.String("ubuntu-24-04-x64"), Size: pulumi.String("s-1vcpu-2gb"),
   121			SshKeys: pulumi.StringArray{key.Fingerprint}, Tags: pulumi.StringArray{tag.Name},
   122			Backups: pulumi.Bool(true), BackupPolicy: &digitalocean.DropletBackupPolicyArgs{
   123				Plan: pulumi.String("weekly"), Weekday: pulumi.String("SUN"), Hour: pulumi.Int(4),
   124			},
   125			Monitoring: pulumi.Bool(true), Ipv6: pulumi.Bool(false),
   126			UserData: pulumi.String(userData.String()),
   127		}, pulumi.DependsOn([]pulumi.Resource{firewall}), pulumi.Protect(true))
   128		if err != nil {
   129			return err
   130		}
   131		if s.AlertEmail != "" {
   132			for _, metric := range []string{"memory", "disk"} {
   133				_, err := digitalocean.NewMonitorAlert(ctx, "netbird-"+metric, &digitalocean.MonitorAlertArgs{
   134					Description: pulumi.String("NetBird " + metric + " usage above 85%"),
   135					Type:        pulumi.String("v1/insights/droplet/" + metric + "_utilization_percent"),
   136					Compare:     pulumi.String("GreaterThan"), Value: pulumi.Float64(85), Window: pulumi.String("5m"),
   137					Enabled: pulumi.Bool(true), Tags: pulumi.StringArray{tag.Name},
   138					Alerts: &digitalocean.MonitorAlertAlertsArgs{Emails: pulumi.StringArray{pulumi.String(s.AlertEmail)}},
   139				})
   140				if err != nil {
   141					return err
   142				}
   143			}
   144		}
   145		ctx.Export("dropletId", vm.ID())
   146		ctx.Export("ipv4", vm.Ipv4Address)
   147		ctx.Export("managementURL", pulumi.String("https://netbird.birb.homes"))
   148		ctx.Export("publicHTTPS", pulumi.Bool(s.PublicHTTPS))
   149		ctx.Export("monthlyUSDExcludingTaxAndOverage", pulumi.Float64(monthly))
   150		ctx.Export("ssh", pulumi.Sprintf("ssh infra-admin@%s", vm.Ipv4Address))
   151		return nil
   152	}
   153
   154	func main() {
   155		pulumi.Run(func(ctx *pulumi.Context) error {
   156			c := config.New(ctx, "")
   157			region := c.Get("region")
   158			if region == "" {
   159				region = "nyc3"
   160			}
   161			var cidrs []string
   162			if err := c.GetObject("adminCIDRs", &cidrs); err != nil {
   163				return err
   164			}
   165			key, err := os.ReadFile(c.Require("sshPublicKeyFile"))
   166			if err != nil {
   167				return fmt.Errorf("read admin public key: %w", err)
   168			}
   169			return deploy(ctx, settings{Region: region, SSHKey: strings.TrimSpace(string(key)), AdminCIDRs: cidrs, PublicHTTPS: c.GetBool("publicHTTPS"), AlertEmail: c.Get("alertEmail")})
   170		})
   171	}
```

### birbhomes/infra/main_test.go

```text
     1	package main
     2
     3	import (
     4		"crypto/ed25519"
     5		"crypto/rand"
     6		"fmt"
     7		"os/exec"
     8		"strings"
     9		"sync"
    10		"testing"
    11
    12		"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
    13		"github.com/pulumi/pulumi/sdk/v3/go/pulumi"
    14		"golang.org/x/crypto/ssh"
    15		"gopkg.in/yaml.v3"
    16	)
    17
    18	type mockCloud struct {
    19		mu        sync.Mutex
    20		resources map[string]resource.PropertyMap
    21		price     float64
    22	}
    23
    24	func (m *mockCloud) Call(a pulumi.MockCallArgs) (resource.PropertyMap, error) {
    25		if a.Token != "digitalocean:index/getSizes:getSizes" {
    26			return nil, fmt.Errorf("unexpected API: %s", a.Token)
    27		}
    28		return resource.NewPropertyMapFromMap(map[string]interface{}{"sizes": []interface{}{map[string]interface{}{
    29			"slug": "s-1vcpu-2gb", "available": true, "memory": 2048, "priceMonthly": m.price,
    30		}}}), nil
    31	}
    32
    33	func (m *mockCloud) NewResource(a pulumi.MockResourceArgs) (string, resource.PropertyMap, error) {
    34		m.mu.Lock()
    35		defer m.mu.Unlock()
    36		m.resources[a.TypeToken] = a.Inputs
    37		out := a.Inputs.Copy()
    38		if a.TypeToken == "digitalocean:index/sshKey:SshKey" {
    39			out["fingerprint"] = resource.NewStringProperty("test-fingerprint")
    40		}
    41		if a.TypeToken == "digitalocean:index/droplet:Droplet" {
    42			out["ipv4Address"] = resource.NewStringProperty("192.0.2.1")
    43		}
    44		return a.Name + "-id", out, nil
    45	}
    46
    47	func testSettings(t *testing.T) settings {
    48		t.Helper()
    49		pub, _, err := ed25519.GenerateKey(rand.Reader)
    50		if err != nil {
    51			t.Fatal(err)
    52		}
    53		key, err := ssh.NewPublicKey(pub)
    54		if err != nil {
    55			t.Fatal(err)
    56		}
    57		return settings{Region: "nyc3", SSHKey: strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key))), AdminCIDRs: []string{"203.0.113.7/32"}}
    58	}
    59
    60	func TestFirewallBootstrapAndPublicModes(t *testing.T) {
    61		for _, public := range []bool{false, true} {
    62			t.Run(fmt.Sprint(public), func(t *testing.T) {
    63				s := testSettings(t)
    64				s.PublicHTTPS = public
    65				m := &mockCloud{price: 12, resources: map[string]resource.PropertyMap{}}
    66				err := pulumi.RunErr(func(ctx *pulumi.Context) error { return deploy(ctx, s) }, pulumi.WithMocks("test", "test", m))
    67				if err != nil {
    68					t.Fatal(err)
    69				}
    70				rules := m.resources["digitalocean:index/firewall:Firewall"]["inboundRules"].ArrayValue()
    71				if len(rules) != 5 {
    72					t.Fatalf("unexpected exposure: %v", rules)
    73				}
    74				for _, rule := range rules {
    75					r := rule.ObjectValue()
    76					port := r["portRange"].StringValue()
    77					sources := r["sourceAddresses"].ArrayValue()
    78					if port == "22" || (port == "443" && !public) {
    79						if len(sources) != 1 || sources[0].StringValue() != s.AdminCIDRs[0] {
    80							t.Fatalf("admin-only port %s exposed: %v", port, sources)
    81						}
    82					}
    83					if port == "443" && public && sources[0].StringValue() != "0.0.0.0/0" {
    84						t.Fatal("public HTTPS transition failed")
    85					}
    86				}
    87				vm := m.resources["digitalocean:index/droplet:Droplet"]
    88				if !vm["backups"].BoolValue() || vm["backupPolicy"].ObjectValue()["plan"].StringValue() != "weekly" {
    89					t.Fatal("weekly backup missing")
    90				}
    91				var cloud struct {
    92					WriteFiles []struct {
    93						Path    string
    94						Content string
    95					} `yaml:"write_files"`
    96					SSHPwauth bool `yaml:"ssh_pwauth"`
    97				}
    98				if err := yaml.Unmarshal([]byte(vm["userData"].StringValue()), &cloud); err != nil {
    99					t.Fatal(err)
   100				}
   101				if cloud.SSHPwauth {
   102					t.Fatal("password SSH enabled")
   103				}
   104				found := false
   105				for _, f := range cloud.WriteFiles {
   106					if f.Path == "/usr/local/sbin/netbird-host-bootstrap" {
   107						found = true
   108						cmd := exec.Command("bash", "-n")
   109						cmd.Stdin = strings.NewReader(f.Content)
   110						if out, err := cmd.CombinedOutput(); err != nil {
   111							t.Fatalf("rendered bootstrap invalid: %v %s", err, out)
   112						}
   113					}
   114				}
   115				if !found {
   116					t.Fatal("bootstrap absent")
   117				}
   118			})
   119		}
   120	}
   121
   122	func TestBudgetStopsBeforeResources(t *testing.T) {
   123		m := &mockCloud{price: 18, resources: map[string]resource.PropertyMap{}}
   124		s := testSettings(t)
   125		err := pulumi.RunErr(func(ctx *pulumi.Context) error { return deploy(ctx, s) }, pulumi.WithMocks("test", "test", m))
   126		if err == nil || !strings.Contains(err.Error(), "budget") {
   127			t.Fatalf("expected budget rejection: %v", err)
   128		}
   129		if len(m.resources) != 0 {
   130			t.Fatal("resources registered before budget check")
   131		}
   132	}
   133
   134	func TestRejectUnsafeInputs(t *testing.T) {
   135		for _, cidr := range []string{"0.0.0.0/0", "::/0", "10.0.0.106/32", "203.0.113.7/24", "bad"} {
   136			s := testSettings(t)
   137			s.AdminCIDRs = []string{cidr}
   138			if validate(s) == nil {
   139				t.Errorf("accepted %s", cidr)
   140			}
   141		}
   142		s := testSettings(t)
   143		s.SSHKey += "\n" + s.SSHKey
   144		if validate(s) == nil {
   145			t.Fatal("accepted multiple SSH keys")
   146		}
   147	}
```

### birbhomes/scripts/pulumi-local.py

```text
     1	#!/usr/bin/env python3
     2	"""Run the project with local encrypted state and the default doctl credential.
     3
     4	Requires PyYAML. Credentials are inherited in memory, never passed in argv.
     5	"""
     6	import os
     7	from pathlib import Path
     8	import subprocess
     9	import sys
    10	import yaml
    11
    12	home = Path.home()
    13	state = home / '.local/state/birbhomes-pulumi'
    14	passphrase = home / '.config/birbhomes/pulumi-passphrase'
    15	binary = home / '.local/share/birbhomes/tools/pulumi/pulumi'
    16	config = yaml.safe_load((home / '.config/doctl/config.yaml').read_text())
    17	if config.get('context', 'default') != 'default':
    18	    raise SystemExit('Select the reviewed default doctl context before running this helper.')
    19	token = config.get('access-token')
    20	if not token:
    21	    raise SystemExit('Run doctl auth init first.')
    22	if not passphrase.exists():
    23	    raise SystemExit('Create the protected Pulumi passphrase file before initializing state.')
    24	if passphrase.stat().st_mode & 0o077:
    25	    raise SystemExit('Pulumi passphrase file must be owner-only (chmod 600).')
    26	os.umask(0o077)
    27	state.mkdir(parents=True, exist_ok=True, mode=0o700)
    28	env = dict(os.environ, DIGITALOCEAN_TOKEN=token,
    29	           PULUMI_CONFIG_PASSPHRASE=passphrase.read_text().strip(),
    30	           PULUMI_BACKEND_URL=state.as_uri(),
    31	           PULUMI_SKIP_UPDATE_CHECK='true')
    32	env['PATH'] = str(binary.parent) + os.pathsep + env['PATH']
    33	raise SystemExit(subprocess.call([str(binary), *sys.argv[1:]],
    34	    cwd=Path(__file__).resolve().parents[1] / 'infra', env=env))
```
