# Reference VM infrastructure with Pulumi

This Go program provisions the same DigitalOcean installation as
[the Terraform module](../digitalocean/README.md). Choose one IaC owner per
installation. Each stack owns one Droplet, data volume and attachment, reserved
IPv4 address and assignment, firewall, operator SSH key, and versioned Spaces
bucket. DNS is opt-in and manages only the hostname's A and AAAA records in an
existing DigitalOcean zone. Use a dedicated operator SSH key or arrange its
adoption into the chosen stack before planning if the key already exists in the
account. Keep attachment ownership in the separate attachment resource.

The Droplet, volume and backup bucket are protected. Image, cloud-init or SSH
binding changes can trigger a blocked Droplet replacement. Keep protection in
place until the deployment has been drained and fenced and the replacement
plan has been reviewed. See the [VM guide](../../deploy/vm/README.md) for runtime
installation and separate service credentials.

## Local project and private state

Use Go 1.26.6, Pulumi CLI v3.274.0 and DigitalOcean plugin v4.86.0. The pinned
Go SDKs are Pulumi v3.274.0 and DigitalOcean v4.86.0. Work from this directory
in a checkout that includes the shared `deploy/vm/pins.json`.

Create an owner-only passphrase file outside the repository and store its
passphrase using your usual private credential process. Initialize a stack on
the explicit file backend and keep its settings file outside source control.

```sh
umask 077
install -d -m 700 "$HOME/.local/state/crew-pulumi"
chmod 600 "$HOME/.local/state/crew-pulumi/passphrase"
export PULUMI_BACKEND_URL="file://$HOME/.local/state/crew-pulumi"
export PULUMI_CONFIG_PASSPHRASE_FILE="$HOME/.local/state/crew-pulumi/passphrase"
pulumi plugin install resource digitalocean v4.86.0
pulumi stack init crew --secrets-provider passphrase
```

Move the generated `Pulumi.crew.yaml` to an owner-only settings directory and
keep its secrets-provider metadata. Add the configuration below and point the
preview at that file. Keep state and saved plans private. Passphrase encryption
covers secret-marked values. Retain protected state backups and the passphrase
for recovery.

Supply `DIGITALOCEAN_TOKEN`, `SPACES_ACCESS_KEY_ID` and
`SPACES_SECRET_ACCESS_KEY` through the operator process environment for the
default provider. Keep provider credentials out of Pulumi config, cloud-init,
and runtime settings. Installation config and the six exports are public
values. The program rejects a secret-marked installation object and credential
keys in the DigitalOcean config namespace.

```sh
pulumi preview --stack crew --config-file /private/path/Pulumi.crew.yaml --refresh=false
```

Review the actual account preview separately from the offline fixtures.
Provisioning and host qualification require separate operator execution.

## Installation settings

Use one structured object in the stack settings file. Quote `image_id` and
`volume_gib` as decimal strings so the CLI carries exact digits. Omit optional
keys to select defaults. Only `dns_zone` accepts explicit null.

```yaml
config:
  crew-digitalocean:installation:
    name: crew-example
    region: nyc3
    image_id: "123456789" # Replace with the reviewed Ubuntu LTS image ID.
    hostname: crew.example.com
    ssh_public_key: ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZpeHR1cmVPbmx5Tm9MaXZlQWNjZXNzS2V5 fixture-only
    operator_cidrs: ["192.0.2.0/24", "2001:db8::/64"]
    size: s-4vcpu-8gb
    volume_gib: "100"
    spaces_region: nyc3
    backup_bucket: crew-example-backups
    dns_zone: null
```

| Key | Settings type | Default | Description |
| --- | --- | --- | --- |
| `name` | string | Required | Unique installation resource name. |
| `region` | string | Required | Explicit Droplet and block-volume region. |
| `image_id` | Integer as a quoted decimal string | Required | Operator-reviewed numeric Ubuntu LTS image ID, pinned before plan/apply; rolling image slugs are not accepted. |
| `hostname` | string | Required | Operator-controlled public TLS hostname. |
| `ssh_public_key` | string | Required | Public Ed25519 operator SSH key; never supply a private key. Import the resource if this key already exists in the account. |
| `operator_cidrs` | set(string) | Required | IPv4/IPv6 operator networks allowed to SSH. Public /0 SSH access is rejected. |
| `size` | string | `"s-4vcpu-8gb"` | Initial unbenchmarked capacity default; actual two-job and isolation qualification is required. |
| `volume_gib` | Integer as a quoted decimal string | `"100"` | Protected persistent data volume size in GiB. |
| `spaces_region` | string | Required | Explicit Spaces backup region. |
| `backup_bucket` | string | Required | Unique private Spaces backup bucket name. |
| `dns_zone` | string | `null` | Optional existing DO-managed DNS zone. Only the named host's A/AAAA records are managed. |

Set `dns_zone` to the hostname or one of its parent domains to manage DNS.
Allow one to 32 distinct operator CIDRs; public IPv4 and IPv6 /0 networks are
rejected. HTTP and HTTPS ingress are public.

## Outputs

| Export | Value |
| --- | --- |
| `public_ipv4` | Reserved public IPv4 address |
| `public_ipv6` | Droplet IPv6 address |
| `hostname` | Configured TLS hostname |
| `volume_id` | Persistent volume ID |
| `backup_endpoint` | Spaces bucket endpoint |
| `backup_bucket` | Provider-returned Spaces bucket name |

## Verify locally

`config.go` loads and validates installation settings, `bootstrap.go` renders
cloud-init from the shared VM pins, and `main.go` registers resources and exports
outputs. The Go tests run the actual program with synthetic registrations and
check the Terraform declarations and normalized source digests.

```sh
test -z "$(gofmt -l .)"
go mod verify
go vet -mod=readonly ./...
build_dir=$(mktemp -d)
go build -mod=readonly -o "$build_dir/crew-digitalocean" .
go test -mod=readonly -count=1 ./...
```

After Go dependencies are available, these checks need neither a cloud account
nor Terraform or Pulumi executables.
