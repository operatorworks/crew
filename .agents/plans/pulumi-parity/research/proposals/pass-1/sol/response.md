## Central idea

Add `infra/digitalocean-pulumi` as a standalone Go Pulumi project. Decode and validate the installation settings, read the shared VM package pins, and render cloud-init before registering any resources. Register the same eight DigitalOcean resources as Terraform, plus the same two DNS records when opted in. Keep the Terraform source as the parity baseline and check it from the Pulumi test suite.

**Design decisions.** Use a single structured project config object, `crew-digitalocean:installation`, with the eleven Terraform variable names as fields. Use the typed DigitalOcean Go SDK and one DIY file backend per installation. The nested config object gives the decoder a place to distinguish an omitted field, JSON null, and a literal string. The project name, directory name, and config envelope are proposed choices.

**Scope.** This response proposes the plan only. The plan-writing session would put the next numbered plan under `.agents/plans/trusted-codex` on `feat/pulumi-parity` in `operatorworks/crew`, following the fenced context and separate research record convention. That session would commit and push only the plan. A fresh session would implement it and run `review-gauntlet` with Opus, gpt-6.2-sol, and Grok, with `CLAUDE_CODE_OAUTH_TOKEN` unset for every seat call. Fable and Astra are excluded. Leave issue trackers, the shared hub, and other tmux sessions alone. No PR, merge, cloud calls, deploys, credential handling, or Terraform changes beyond documentation cross-links. Matt confirmed there are no active users, no backward-compatibility requirement, and no feature flag. The pinned Terraform contract remains the baseline.

## Data and state ownership

- Terraform or Pulumi owns an installation for its entire lifetime under this plan. Operators select one path before provisioning and use distinct installation identities, SSH keys, bucket names, and DNS record names for separate installations. Local state cannot detect ownership in another backend or account. Put that ownership check in the operator procedure.
- The Pulumi stack owns its resource identities and dependencies in a private DIY backend outside the repository. Use an explicit local backend and stack, owner-only storage, and private checkpoint backups. Keep stack config and preview artifacts private as well. A passphrase protects Pulumi secrets. Treat the full checkpoint as private because it contains resource identities and network settings. No cloud backend, ESC, state migration, or import tooling.
- The provider takes authentication from `DIGITALOCEAN_TOKEN`, `SPACES_ACCESS_KEY_ID`, and `SPACES_SECRET_ACCESS_KEY` alone. The program has no credential fields or explicit provider resource. Reject DigitalOcean provider config overrides and verify the selected bridge’s environment lookup before relying on the default provider. Model, GitHub, database, APNs, TLS, and backup runtime credentials remain under the VM’s runtime provisioning path.
- `deploy/vm/pins.json` remains the only package pin source. The Pulumi program reads it from the repository at startup. Read the birbhomes project and helper for Go project layout, mocks, project working directory, and private local state conventions. Crew receives provider environment variables directly from the operator process.

## Input contract

The Pulumi README should preserve the Terraform descriptions and validation messages. All eleven inputs are nonsecret. Defaults apply to omitted fields. Empty strings and zero values go through validation.

| Field | Type and default | Description and validation |
| --- | --- | --- |
| `name` | Required string | Unique installation resource name. Match `^[a-z][a-z0-9-]{2,40}$`. |
| `region` | Required string | Explicit Droplet and block-volume region. Match `^[a-z]{3}[0-9]+$`. |
| `image_id` | Required number | Operator-reviewed numeric Ubuntu LTS image ID, pinned before plan/apply. Require a positive integer and pass its decimal representation as the Droplet image. |
| `hostname` | Required string | Operator-controlled public TLS hostname. Apply the exact Terraform FQDN expression, with a 253-character total limit and 63-character label limit. |
| `ssh_public_key` | Required string | Public Ed25519 operator SSH key. Use the exact Terraform single-line pattern, including its optional comment. The Terraform description’s existing-key import instruction applies to the Terraform path. The Pulumi instructions specify a fresh key when the account already has the supplied key. |
| `operator_cidrs` | Required set of strings | IPv4/IPv6 operator networks allowed to SSH. Deduplicate by exact string, require 1–32 distinct entries, match Terraform `cidrhost` acceptance, and reject both families’ `/0` prefixes. Sort the original strings for registration. |
| `size` | String, `s-4vcpu-8gb` | Initial unbenchmarked capacity default. Two-job capacity and isolation still require qualification. Match `^[a-z0-9-]+$`. |
| `volume_gib` | Number, `100` | Protected persistent data volume size in GiB. Require an integer of at least 100. |
| `spaces_region` | Required string | Explicit Spaces backup region. Match `^[a-z]{3}[0-9]+$`. |
| `backup_bucket` | Required string | Unique private Spaces backup bucket name. Match `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`. |
| `dns_zone` | Nullable string, `null` | Optional existing DigitalOcean-managed zone. Manage only the selected host’s A and AAAA records. Accept null, a zone equal to the hostname, or a zone preceded by a dot in the hostname suffix. |

Preserve JSON number tokens through validation so fractional input cannot round into an integer and large image IDs cannot silently change. Convert the validated image ID directly to decimal text. Check that the volume size is exactly representable by the selected SDK and bridge before registering resources. Preserve CIDR spellings and SSH key text. Use the Terraform predicates as the baseline for edge cases such as CIDRs containing host bits, exact duplicates, numeric coercion, and explicit nulls. Verify those cases against the pinned Terraform CLI where the excerpts leave behavior open. A string value of `"null"` is a string and goes through DNS suffix validation.

## Module boundaries and resource flow

| Proposed change point | Responsibility |
| --- | --- |
| `infra/digitalocean-pulumi/Pulumi.yaml`, `go.mod`, `go.sum` | Declare the Go project and pin the Go toolchain, Pulumi SDK, DigitalOcean SDK, and direct serialization and test dependencies. |
| `main.go`, `config.go` | `loadSettings(ConfigReader) (Settings, error)` decodes a raw object with field presence, applies defaults, and validates it. `Settings` holds ordinary strings, a sorted CIDR slice, exact validated image and volume values, and `*string` for the optional zone. Keep the config-reader interface limited to reading the installation object and detecting provider config overrides. |
| `bootstrap.go` | `loadPins` reads the shared manifest relative to the project working directory. `renderBootstrap(Settings, SystemPackages)` returns deterministic cloud-init. Validate the manifest before resource registration and keep the input path injectable for fixtures. |
| `installation.go` | `registerInstallation(*pulumi.Context, Settings, string) (InstallationOutputs, error)` owns typed resource registration, the numeric-ID adapter, and output dependencies. Publish the returned fields through a small export function that tests can observe while forwarding to `ctx.Export`. |
| `config_test.go`, `installation_test.go`, `parity_test.go` | Exercise the config entry point, `WithMocks` resource and export behavior, and read-only Terraform source parity. |
| `.github/workflows/infrastructure.yml` | Add a fixture-only Go job with full-SHA-pinned checkout and Go setup. Add `infra/digitalocean-pulumi/**` and `deploy/vm/pins.json` to both path filters and retain the current Terraform and workflow paths. Keep the existing Terraform job and read-only permissions. |
| `infra/digitalocean-pulumi/README.md`, `infra/digitalocean/README.md`, `deploy/vm/README.md`, `docs/native-clients.md` | Document the Pulumi inputs, fixture checks, local state, ownership, environment variables, and protection. Cross-link the implementation READMEs. Link both paths from the VM deployment introduction and update the credential-separation paragraphs in the VM and native-client docs. The Terraform README edit is a documentation cross-link. |

Cloud-init starts with `#cloud-config\n`. It updates package metadata and includes `ca-certificates`, `curl`, `gnupg`, `unzip`, and `jq`, followed by sorted package/version pairs from the shared pins. It creates `crew-admin` with the `sudo` group, `/bin/bash`, `ALL=(ALL) NOPASSWD:ALL`, a locked password, and the supplied public key. It disables password SSH and writes `/etc/crew/bootstrap.json` as `root:root` with mode `0644`. The JSON contains `hostname` and `volume_device`, with device path `/dev/disk/by-id/scsi-0DO_Volume_<name>-data`. Test the parsed YAML and embedded JSON for parity and test deterministic rendering for repeat previews.

Register the graph with fixed logical names derived from the Terraform labels:

| Resource | Inputs, dependencies, and protection |
| --- | --- |
| SSH key `operator` | Cloud name `<name>-operator` and the supplied public key. |
| Volume `data` | Cloud name `<name>-data`, `region`, `volume_gib`, initial filesystem `ext4`, and description `Crew persistent data; exclusive attachment and explicit restore/cutover required`. Protect it. |
| Droplet `crew` | `name`, `region`, decimal image ID string, `size`, IPv6, monitoring, graceful shutdown, SSH key fingerprint, and rendered cloud-init. Protect it. Omit `volume_ids`. |
| Volume attachment `data` | Numeric Droplet ID and the volume ID. This is the sole attachment owner. |
| Reserved IP `public` | `region`. |
| Reserved IP assignment `crew` | Numeric Droplet ID and the reserved IPv4 address. |
| Firewall `crew` | Cloud name `<name>-ingress` and numeric Droplet ID. Inbound TCP 22 from the sorted operator CIDRs, TCP 80 and 443 from `0.0.0.0/0` and `::/0`. Outbound TCP and UDP `1-65535` and ICMP to both public ranges. Omit the ICMP port range. |
| Spaces bucket `backups` | `backup_bucket`, `spaces_region`, private ACL, versioning enabled, and `force_destroy=false`. Protect it. |
| DNS records `ipv4` and `ipv6` | Register only for a non-null zone. Use `@` at the apex or strip the dot and zone suffix for a subdomain. Set TTL 300. A uses the reserved IPv4 address and AAAA uses the Droplet IPv6 address. Use the existing zone directly. |

Convert the Droplet resource ID once, inside its output dependency, to the SDK’s numeric input type. Check decimal syntax, positivity, overflow, and exact bridge representation. Pass the resulting output to the attachment, IP assignment, and firewall. An unresolved preview ID should stay unresolved. A malformed known ID should produce an actionable error and never become zero or a rounded ID.

Export exactly six public strings. `public_ipv4` comes from the reserved IP, `public_ipv6` from the Droplet, `hostname` from settings, `volume_id` from the volume resource ID, and `backup_endpoint` and `backup_bucket` from the bucket endpoint and name. Preserve Terraform’s direct output dependencies, including the A record’s dependency on the IP itself.

## Dependency-ordered implementation and verification

1. **Resolve the SDK and engine contracts.** Inspect the candidate bridge’s upstream provider version, generated argument and output types, schema defaults, authentication lookup, and update and replacement behavior. Check DNS null and numeric config transport, protected replacements, the Go program’s working directory, and explicit DIY backend selection. Record the actual dependency versions and setup action SHA before wiring CI.
2. **Implement settings and bootstrap.** Cover all eleven fields with table-driven tests for required values, defaults, overrides, wrong types, and validation boundaries. Include CIDR deduplication and sorting, both `/0` families, valid CIDRs with host bits where Terraform accepts them, image and volume numeric boundaries, and omitted, null, apex, subdomain, and unrelated DNS values. Invalid config or pins must fail before registration.
3. **Implement the graph and fixture checks.** Use `pulumi.RunErr` with `pulumi.WithMocks`. Capture registrations by type and logical name so the two records remain independently observable. Supply fixture provider outputs and a numeric Droplet ID. Reject unexpected invokes. Assert eight and ten DigitalOcean registrations, all intended properties and omitted fields, dependency values, parsed bootstrap, and the six actual exported names and resolved values. Cover malformed numeric IDs and assert zero registrations for invalid settings. Check protection on the three intended resources using an option-observation mechanism supported by the selected SDK. Scan captured resource properties, cloud-init, and exports for synthetic credential sentinels.
4. **Add `TestTerraformSourceParity`.** Read the pinned Terraform module with an HCL parser from the Go test. Compare the declared input metadata, defaults, validation expressions and messages, resource identities, DNS counts, lifecycle guards, and output expressions against reviewed expectations tied to the Pulumi fixtures. Add a normalized resource-body comparison so a change to a Terraform rule or argument forces parity review. This is a source drift check. The mock tests independently check the Pulumi registrations and resolved exports.
5. **Wire CI and write the operator docs.** Run Go checks with fixtures and synthetic environment values only. Document the explicit local backend, state privacy, and ownership procedures. Run both sets of checks and then the requested review panel in the fresh session.

Run the following from the proposed `infra/digitalocean-pulumi` directory after implementation. The Terraform parity test is also included in the full Go suite.

```sh
go mod verify
go vet -mod=readonly ./...
go build -mod=readonly ./...
go test -mod=readonly -count=1 ./...
go test -mod=readonly -count=1 -run '^TestTerraformSourceParity$' .
```

Run the baseline commands from `infra/digitalocean`. The CI workflow supplies the read-only lockfile argument, the README supplies `terraform test`, and `verify.py` checks Terraform 1.17.3 and inspects isolated mock plan and state evidence.

```sh
terraform fmt -check -recursive
terraform init -backend=false -input=false -lockfile=readonly
terraform validate
terraform test
python3 verify.py
```

These checks use fixtures. Fetching pinned build dependencies for initialization is separate from DigitalOcean access.

## Compatibility, recovery, and the decision gate

Apply Pulumi protection to the Droplet, volume, and bucket. Verify how the selected bridge marks replacements, especially for cloud-init, image, and SSH key binding, and how the engine handles a protected replacement. Also verify volume and bucket lifecycle behavior and the omitted ICMP port range against the selected schema. Pulumi protection and Terraform `prevent_destroy` belong to different engines. Document any differences that affect removal, replacement, and recovery. Keep protection removal an explicit operator decision after drain, fencing, and review.

For an interrupted operation, retain the same backend, stack, and logical names. Preserve the checkpoint and reconcile the interrupted operation against the current installation before retrying with the owning tool. If a provider operation succeeded without a recorded identity, stop and resolve the discrepancy before retrying. Starting from empty state or switching tools can create competing ownership. The docs should cover operator recovery without adding cleanup, import, or migration code.

**Evidence gaps.** The birbhomes excerpts demonstrate Go SDK usage, a project-local launcher, and mock patterns. They do not identify the exact DigitalOcean bridge version, prove its credential lookup, or establish how it serializes Crew’s arguments. The exact Go toolchain and setup action SHA, the actual pin-manifest shape, config null transport, CIDR parser edge cases, numeric representations, and the engine’s lifecycle behavior require verification in the fresh session. `WithMocks` proves registration and export behavior within the Go program. It cannot prove provider wire serialization, account behavior, host qualification, or real lifecycle execution.

**Main tradeoff.** The Go program duplicates a small amount of Terraform intent and needs deliberate drift checks. In return it gives Crew a typed, independently maintainable Pulumi entry point with a fixture-only test path. A credible alternative is one-way generation from Terraform HCL. That would reduce hand-maintained mappings, but would still need project-specific handling for presence-sensitive config, shared pins, exact numeric conversion, and lifecycle protection.

**What would change the choice.** The deciding uncertainty is whether a pinned stock bridge can preserve the DigitalOcean 2.109.0 behavior this graph depends on. If no stock release can represent a required field, preserve environment-only authentication, or enforce the required replacement behavior, the stock-SDK design is blocked. Reassess the provider pin or bridge choice before implementing around the gap. A passing Go mock suite would leave that decision unresolved.
