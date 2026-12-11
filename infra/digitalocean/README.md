# Reference VM infrastructure

This module defines one IPv6-enabled Droplet, one protected ext4 data volume, a stable IPv4 address, operator-only SSH ingress, public HTTP/HTTPS ingress, and a private versioned Spaces bucket. Optional DNS management touches only the selected hostname's A and AAAA records in an existing zone. HTTP port 80 supports Caddy certificate renewal and HTTPS redirects; application traffic uses 443.

Terraform is pinned to 1.17.3 and the DigitalOcean provider to 2.109.0. The committed dependency lock includes verified provider hashes for x64 and ARM64 on Linux and macOS. Supply an exact numeric Ubuntu LTS image ID selected in the target region. There is no rolling image slug or claimed verified image default. Record that ID in the reviewed private variable file before planning. The installation's host checks must qualify the actual image and confinement features before coding admission is enabled.

The initial `s-4vcpu-8gb` size and 100-GiB volume are unbenchmarked defaults. This module does not establish nested virtualization, kernel isolation support, two-job capacity, or deployment readiness. A mock-provider plan is not an account-backed plan. Cloud apply and real host qualification require separate operator execution.

The [Go Pulumi implementation](../digitalocean-pulumi/README.md) supports the same installation. Choose one IaC owner per installation.

## Validate locally

```sh
terraform fmt -check -recursive
terraform init -backend=false -input=false
terraform validate
terraform test
python3 verify.py
```

The tests use Terraform's mock provider and fixture-only public values. They require no cloud account and create no remote resources. `verify.py` copies only module source into an isolated directory, overrides provider credentials with synthetic sentinels, produces actual mock state and plans, and checks their resource types and credential separation. It excludes operator variable files and local backend state. This verifies the fixture data flow; it does not certify a real account plan or runtime image.

## Prepare an operator plan

Supply these nonsecret inputs in a private, untracked variable file: `name`, `region`, `image_id`, `hostname`, `ssh_public_key`, `operator_cidrs`, `spaces_region`, and `backup_bucket`. Optional inputs are `size`, `volume_gib`, and `dns_zone`. Only public Ed25519 SSH keys are accepted. If that key already exists in the DO account, import it into `digitalocean_ssh_key.operator` before planning.

Provide `DIGITALOCEAN_TOKEN`, `SPACES_ACCESS_KEY_ID`, and `SPACES_SECRET_ACCESS_KEY` through the operator process environment. The provider reads them directly. Do not add token/password/key resources or put credential values in variable files. Model, GitHub, database, APNs, TLS, and backup runtime credentials are installed separately on the VM.

```sh
terraform plan -var-file=/private/path/crew.tfvars -out=/private/path/crew.tfplan
terraform show /private/path/crew.tfplan
```

Inspect replacements and attachment changes before any authorized apply. Droplet, volume, and bucket destruction are protected. Changing cloud-init, the image, or SSH key binding can require a Droplet replacement; protection deliberately blocks it. Do not remove that protection until the old deployment has been drained and fenced and the replacement plan has been reviewed. Volume attachment has exactly one resource owner; do not also set Droplet `volume_ids`.

Bootstrap creates a public-key-only `crew-admin` account, installs basic public packages, and records the hostname and volume device path. It installs no service credentials and starts no coding services. Runtime updates belong in the repeatable VM installer rather than cloud-init edits.

Keep state and saved plans private even though credential values are excluded. They contain operational resource identities and network configuration. A successful plan does not authorize provisioning, DNS changes, deployment cutover, or destruction.

The resource boundaries follow DigitalOcean's [Droplet replacement and attachment rules](https://docs.digitalocean.com/reference/terraform/reference/resources/droplet/) and [private Spaces bucket configuration](https://docs.digitalocean.com/reference/terraform/reference/resources/spaces_bucket/).
