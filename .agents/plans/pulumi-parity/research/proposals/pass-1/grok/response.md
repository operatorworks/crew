The sibling program is a standalone Go Pulumi project at `infra/pulumi/digitalocean` that reproduces the Terraform 1.17.3 / DigitalOcean provider 2.109.0 contract exactly: the same eight resources, the same two opt-in DNS records, the same eleven inputs, and the same six outputs. Terraform stays the other owner. Nothing imports state, shares a stack, or adds resources.

## Central idea

Encode `infra/digitalocean` as a Pulumi Go program whose pure validation matches `variables.tf`, whose cloud-init matches the Terraform-rendered user data for `deploy/vm/pins.json`, and whose resource graph matches `main.tf`, including which three resources are protected. Offline `pulumi.RunErr` plus `WithMocks` is the behavioral gate. A source parity test locks that graph to the Terraform files. Operator authentication remains only `DIGITALOCEAN_TOKEN`, `SPACES_ACCESS_KEY_ID`, and `SPACES_SECRET_ACCESS_KEY`.

Birbhomes is a read-only convention source for program shape: `runtime: go`, `package main`, `config.New(ctx, "")`, validate-then-deploy, `pulumi.Protect(true)`, `ctx.Export`, and in-process `WithMocks`. Its resources, CIDR rules, doctl token loading, live `GetSizes` call, and state directory are not part of this program.

## Constraints this plan keeps

The planning commit on `feat/pulumi-parity` (from `9d6aea13f42ec101a850b5037344e893c977b6c0`) contains only the plan and its research record. A later session implements and runs review-gauntlet. No PR, merge, cloud call, deploy, credential, issue-tracker edit, hub write, or other tmux session. Terraform changes are documentation cross-links only.

`has_active_users=false`, `backward_compatibility_required=false`, `feature_flags=not-applicable`. No feature flag and no URN aliases. The review panel is Opus, gpt-6.2-sol, and Grok. Every seat call runs with `CLAUDE_CODE_OAUTH_TOKEN` unset. No Fable or Astra.

## Evidence gaps

These are unresolved by the excerpts. Unit 0 resolves them from the pinned SDK and the Terraform 1.17.3 render before any resource arguments are written. If a gap cannot be resolved, stop. Do not invent a field and continue.

| Gap | Why it blocks |
|---|---|
| Pulumi bridge release whose provider dependency is exactly `digitalocean/digitalocean` 2.109.0 | Parity is provider behavior, not “some v4 SDK”. |
| Go types for volume, volume attachment, reserved IP, reserved-IP assignment, Spaces bucket, DNS record, and droplet `graceful_shutdown` | Only `NewSshKey`, `NewDroplet`, and `NewFirewall` appear in birbhomes. |
| Whether attachment and assignment IDs are strings or ints | Terraform interpolates attribute IDs. Atoi-on-a-string is not a contract. |
| Spaces output field that feeds `bucket_endpoint`, and reserved-IP / droplet IPv6 field names | Export names are fixed; SDK fields are not evidenced except droplet `ipv4Address` and SSH `fingerprint`. |
| How Pulumi config distinguishes an omitted key from an empty string | `dns_zone` is `null` by default and `nullable`. |
| Integer config API for `image_id` and `volume_gib` | Terraform types are numbers. No Pulumi `RequireInt` call is in evidence. |
| Whether `MockResourceArgs` exposes `Protect` | The birbhomes mock reads `TypeToken`, `Inputs`, and `Name` only. |
| `deploy/vm/pins.json` shape and the `yamlencode` bytes of `packages` | `systemPackages` is decoded and concatenated, but the JSON and the rendered YAML are not in the excerpts. |
| `cidrhost` acceptance versus `netip.ParsePrefix` | The fixture CIDRs and `/0` rejection are known; host-bit and leading-zero behavior is not. |
| Repo `go.mod` module path and the Go version the chosen SDK requires | No Go module is in the snapshot. |
| Full commit SHA of `actions/setup-go` | Existing pins are checkout `11d5960a326750d5838078e36cf38b85af677262` and setup-terraform `b9cd54a3c349d3f38e8881555d616ced269862dd` only. |
| Exact paragraphs at `deploy/vm/README.md:571` and `docs/native-clients.md:102` | The brief says those lines cover credential separation. The sentences around them are not included. |
| Provider env-var passthrough on the bridge | Terraform documents those three names. The bridge must be checked before the README promises them. |

## Assumptions

- One new standalone module lives at `infra/pulumi/digitalocean` with `package main` at the Pulumi project root. Pulumi’s Go runtime runs that `main`.
- The matching bridge still imports as `github.com/pulumi/pulumi-digitalocean/sdk/v4/go/digitalocean` and `github.com/pulumi/pulumi/sdk/v3/go/pulumi`. A different major version changes the import path and is allowed only when Unit 0 shows that major is the one that embeds provider 2.109.0.
- Terraform `for` over `systemPackages` is the render oracle. The Go builder sorts map keys and then matches the committed golden bytes. Lexicographic map order is an assumption the golden file confirms.
- `WithMocks` stays in-process and does not need the Pulumi CLI, a backend, or a token. That matches birbhomes’ tests.
- Omitted `size` and `volume_gib` take `s-4vcpu-8gb` and `100`. Omitted `dns_zone` means no records.
- Pulumi config keys are the Terraform variable names verbatim: `name`, `region`, `image_id`, `hostname`, `ssh_public_key`, `operator_cidrs`, `size`, `volume_gib`, `spaces_region`, `backup_bucket`, `dns_zone`.
- None of the eleven inputs is sensitive. No excerpt sets `sensitive = true`. Credentials are not config.
- `pulumi.Protect(true)` is the stand-in for `lifecycle { prevent_destroy = true }` on the volume, droplet, and bucket only. Unit 0 confirms it also blocks a replacement delete. SSH key, attachment, reserved IP, assignment, firewall, and DNS records stay unprotected, as in `main.tf`.
- `operator_cidrs` is a set: duplicate entries collapse, and the firewall receives `sort` of that set, matching `sort(tolist(var.operator_cidrs))`.
- Validation error text is the Terraform `error_message` strings, so tests can require those sentences.
- `pins.json` remains owned by `deploy/vm`. Both programs read it. The Pulumi path from `infra/pulumi/digitalocean` is `../../../deploy/vm/pins.json`, the same file `verify.py` copies from `source.parent.parent / 'deploy/vm/pins.json'`.

## Data and state ownership

| Data | Owner | Rule |
|---|---|---|
| Installation inputs | Operator stack config, gitignored | Same facts as the private tfvars. No credential keys. |
| The three credentials | Process environment | Provider reads them. They are not resources, config, or outputs. |
| Terraform state | Existing Terraform backend | Unchanged. Pulumi never opens it. |
| Pulumi state | Operator-local file backend | `PULUMI_BACKEND_URL` is a private `file://` directory. Passphrase file is owner-only, directory mode `0700`, umask `077`, following the hygiene in `scripts/pulumi-local.py`. Not the birbhomes state path. |
| Backend choice | Operator environment | No URL in `Pulumi.yaml`. No Pulumi Cloud. No ESC. |
| Cloud objects for one installation | Exactly one program | Same `name`, `${name}-data`, `${name}-operator`, `${name}-ingress`, and `backup_bucket` would collide. Dual use is unsupported. |
| `deploy/vm/pins.json` | `deploy/vm` | Read-only input to user data. |
| Plans and stack files | Operator, private | They hold resource IDs and network data even though credentials are absent. |

Project name is `crew-digitalocean`. There is no import command, no state converter, and no shared lock with Terraform. Passphrase loss stays unrecovered by tooling: a lost stack is not repaired by adopting the Terraform installation.

## Types and interfaces

```go
type Installation struct {
    Name          string
    Region        string
    ImageID       int64   // positive integer; droplet image is its decimal string
    Hostname      string
    SSHPublicKey  string
    OperatorCIDRs []string // set semantics, unsorted input
    Size          string   // default s-4vcpu-8gb
    VolumeGiB     int      // default 100
    SpacesRegion  string
    BackupBucket  string
    DNSZone       *string  // nil only when the key is omitted
}

type rawConfig struct {
    Values   map[string]string // scalar keys present in stack config
    CIDRs    []string          // decoded operator_cidrs
    HasCIDRs bool
}

func parseInstallation(raw rawConfig) (Installation, error)
func (s Installation) Validate() error
func dnsLabel(hostname string, zone *string) string
func userData(s Installation, systemPackages map[string]string) (string, error)
func deploy(ctx *pulumi.Context, s Installation) error
```

`parseInstallation` and `Validate` are pure. `main` is the only place that calls `config.New`. `deploy` calls `Validate` and returns before any `digitalocean.New*` call when validation fails.

`Validate` implements the eleven conditions and these messages:

- `name`: `^[a-z][a-z0-9-]{2,40}$` — “Use 3–41 lowercase letters, digits or hyphens, beginning with a letter.”
- `region` and `spaces_region`: `^[a-z]{3}[0-9]+$` — “Supply a DigitalOcean region slug.” / “Supply a Spaces region slug.”
- `image_id`: integer value `> 0` — “Supply the exact positive numeric image ID selected for this region.”
- `hostname`: length `<= 253`, each label `<= 63`, and `^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$` — “Supply a lowercase fully qualified hostname without a wildcard or trailing dot.”
- `ssh_public_key`: `^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [^\r\n]*)?$` — “Supply a single-line public Ed25519 SSH key.” This is the Terraform regex, not `ssh.ParseAuthorizedKey`.
- `operator_cidrs`: 1–32 entries; each entry passes a CIDR check equivalent to `can(cidrhost(cidr, 0))` with prefix `> 0` — “Supply 1–32 explicit valid CIDRs, with no IPv4 or IPv6 /0 network.” Private and documentation prefixes are allowed. `192.0.2.0/24` and `2001:db8::/64` pass. `0.0.0.0/0` and `::/0` fail.
- `size`: `^[a-z0-9-]+$` — “Supply a size slug available in the selected region.”
- `volume_gib`: integer `>= 100` — “Use an integer volume size of at least 100 GiB.”
- `backup_bucket`: `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$` — “Use a 3–63 character lowercase bucket name.”
- `dns_zone`: when set, hostname equals the zone or ends with `.<zone>` — “The hostname must be the selected DNS zone or one of its subdomains.”

`dnsLabel` returns `@` when the hostname equals the zone, otherwise the hostname with `.<zone>` removed. Empty `dns_zone` is a validation error. Omitted `dns_zone` is nil.

Resource physical names and settings from `main.tf`:

| Logical registration | Physical name / arguments |
|---|---|
| SSH key | `${name}-operator`, the public key |
| Volume | `${name}-data`, region, size, filesystem `ext4`, description `Crew persistent data; exclusive attachment and explicit restore/cutover required`, protect |
| Droplet | `name`, region, image `strconv.FormatInt(imageID, 10)`, size, IPv6 on, monitoring on, graceful shutdown on, SSH fingerprints, user data, protect. `volume_ids` absent |
| Volume attachment | droplet id and volume id. Sole attachment owner |
| Reserved IP | region only |
| Assignment | droplet id and reserved address |
| Firewall | `${name}-ingress`, droplet id; inbound TCP 22 from sorted CIDRs; inbound TCP 80 and 443 from `0.0.0.0/0` and `::/0`; outbound TCP and UDP `1-65535` to those two destinations; outbound ICMP to those two destinations with no port |
| Spaces bucket | `backup_bucket`, `spaces_region`, ACL `private`, force-destroy false, versioning on, protect |
| A and AAAA records | Only when `DNSZone != nil`. Domain is the zone, name is `dnsLabel`, TTL 300, A is the reserved address, AAAA is the droplet IPv6 |

User data is `#cloud-config\n` plus the bootstrap document: `package_update` true; packages are `ca-certificates`, `curl`, `gnupg`, `unzip`, `jq`, then the pinned packages; user `crew-admin` in `sudo`, shell `/bin/bash`, sudo `ALL=(ALL) NOPASSWD:ALL`, password locked, one authorized key; `ssh_pwauth` false; `/etc/crew/bootstrap.json` owned `root:root` mode `0644` with `hostname` and `volume_device` `/dev/disk/by-id/scsi-0DO_Volume_${name}-data`. The device path is computed from `name`, not from the volume id, so user data does not depend on the volume resource.

Exports, and no others: `public_ipv4`, `public_ipv6`, `hostname`, `volume_id`, `backup_endpoint`, `backup_bucket`.

SDK argument identifiers are filled in only from Unit 0’s reading of the module that embeds provider 2.109.0. Expected token shapes, already evidenced for the first three, are `digitalocean:index/sshKey:SshKey`, `digitalocean:index/droplet:Droplet`, and `digitalocean:index/firewall:Firewall`. The other seven tokens are recorded in that unit and then asserted by the tests.

## Module boundaries and flow

`infra/pulumi/digitalocean` holds `Pulumi.yaml`, `go.mod`, `go.sum`, `main.go`, `main_test.go`, `testdata/user-data.golden`, and `README.md`.

`Pulumi.yaml` is only:

```yaml
name: crew-digitalocean
description: DigitalOcean installation with parity to infra/digitalocean (Terraform 1.17.3, provider 2.109.0)
runtime: go
```

Flow in `main`: build `rawConfig` from project config → `parseInstallation` → `deploy`. `deploy` validates, reads `pins.json`, builds user data, then registers resources serially in dependency order and returns the constructor error unchanged: SSH key, volume, droplet, attachment, reserved IP, assignment, firewall, bucket, then the two records. Independent resources stay in that source order so a failure is attributable; the engine still sees the real output dependencies. Exports happen after the graph is registered.

Tests call `deploy` with a struct, the same split birbhomes uses, so the mock never needs a stack file. Config parsing is covered through `parseInstallation`.

## Precise change points

Add:

- `infra/pulumi/digitalocean/Pulumi.yaml`
- `infra/pulumi/digitalocean/go.mod` and `go.sum`, require directives pinned to the Unit 0 bridge and the `pulumi/sdk/v3` it builds with
- `infra/pulumi/digitalocean/main.go` — `parseInstallation`, `Validate`, `dnsLabel`, `userData`, `deploy`, `main`
- `infra/pulumi/digitalocean/main_test.go` — mocks, validation table, output asserts, source parity
- `infra/pulumi/digitalocean/testdata/user-data.golden` — one Terraform 1.17.3 `yamlencode` of the fixture bootstrap
- `infra/pulumi/digitalocean/README.md` — contract, local checks, operator config, local backend, protection, credential rule
- `.agents/plans/trusted-codex/` numbered plan and a separate research record for the Unit 0 results

Edit:

- `.github/workflows/infrastructure.yml` — union the path filters; add a `pulumi` job. Leave the `terraform` job steps and the existing action SHAs as they are.
- `infra/digitalocean/README.md` — one sibling paragraph and the same-installation rule.
- `deploy/vm/README.md` — at the opening infra link, name both programs. At the credential-separation paragraph around line 571, state that both programs read the same three environment variables and do not share state.
- `docs/native-clients.md` — at the credential-separation paragraph around line 102, the same two-path sentence.

Do not edit `versions.tf`, `variables.tf`, `main.tf`, `outputs.tf`, `verify.py`, `tests/installation.tftest.hcl`, `.terraform.lock.hcl`, `deploy/vm/pins.json`, or anything under birbhomes. Do not add a helper that reads doctl config.

Path filters become the current two entries plus `infra/pulumi/digitalocean/**` and `deploy/vm/pins.json`. The pins file is included because user data is part of the contract and a pins-only change would otherwise skip both jobs. Both jobs run when the union matches.

The new job uses `ubuntu-24.04`, `timeout-minutes: 10`, `contents: read`, working directory `infra/pulumi/digitalocean`, and the three sentinel environment values already used by the Terraform job. Steps: checkout at the existing SHA, `actions/setup-go` at a full SHA chosen in Unit 0 for the SDK’s Go version, then `go vet ./...`, `go test ./...`, and `go build -o /dev/null .`. No `pulumi/actions`, no login, no preview, no up.

## Dependency-ordered units

1. **Contract record.** Resolve the bridge that depends on provider 2.109.0, the Go version, setup-go’s full SHA, each SDK field and ID type, `Protect` replacement behavior, config presence and integer APIs, env-var names, and `MockResourceArgs` option visibility. Render the fixture user data with Terraform 1.17.3 and save the golden. Stop if the bridge is not exact.
2. **Skeleton.** `Pulumi.yaml`, `go.mod`, and `go.sum` for that bridge. `go test` of an empty suite passes with no network except the module download already checksummed in `go.sum`.
3. **Config and validation.** `parseInstallation` and `Validate`, including defaults, omitted `dns_zone`, empty `dns_zone` rejected, and every error string. No DigitalOcean import in this code path.
4. **User data.** Builder plus golden byte compare for the fixture `name` and pins. Sentinel substrings `CREW_FIXTURE_SECRET_SENTINEL` are absent.
5. **Graph.** `deploy` registers the resources and exports. Constructor errors return immediately. Protected set is the volume, droplet, and bucket.
6. **WithMocks.** Cases below. A validation failure leaves the mock resource map empty.
7. **Source parity.** The test reads `../../digitalocean/main.tf` and `outputs.tf` and checks the resource-type set and the six output names against the tables above. It reads `variables.tf` and checks the eleven names, defaults (`s-4vcpu-8gb`, `100`, null `dns_zone`), and that no variable is marked sensitive.
8. **Workflow.** The `pulumi` job and the path union. The Terraform job’s commands stay intact.
9. **Doc cross-links.** The four documentation edits. No Terraform logic diff.
10. **Review gauntlet.** The implementation session runs it with Opus, gpt-6.2-sol, and Grok, with `CLAUDE_CODE_OAUTH_TOKEN` unset in every seat. No Fable or Astra.

Mock fixture, taken from `tests/installation.tftest.hcl`: name `crew-fixture`, region `nyc3`, image `123456789`, hostname `crew.example.com`, the fixture Ed25519 line, CIDRs `192.0.2.0/24` and `2001:db8::/64`, Spaces region `nyc3`, bucket `crew-fixture-backups`. Droplet mock outputs id `123456789` and IPv6 `2001:db8::1`. Reserved IP mock output `203.0.113.10`. Volume id and bucket endpoint are mock-supplied strings echoed to `volume_id` and `backup_endpoint`; the test checks the echo, not a guessed URL format.

Required mock cases:

- No DNS: exactly the eight non-DNS tokens; zero DNS resources; volume 100 and `ext4`; bucket private, force-destroy false, versioning on; droplet image `123456789`, IPv6, monitoring, graceful shutdown, no volume ids, user-data prefix `#cloud-config\n`; firewall name `crew-fixture-ingress` and the SSH/HTTP/HTTPS/outbound split; outputs `203.0.113.10`, `2001:db8::1`, `crew.example.com`, the mock volume id, the mock endpoint, `crew-fixture-backups`.
- `dns_zone=example.com`: ten resources; both records named `crew`, types A and AAAA, TTL 300, values from the mocks.
- Apex: hostname and zone `example.com` produce record name `@`.
- Defaults: omitted size and volume yield `s-4vcpu-8gb` and 100.
- Rejections with an empty resource map: `0.0.0.0/0` plus `::/0`; image `0`; zone `other.example`; plus one failing value for name, region, hostname, SSH key, empty CIDR list, 33 CIDRs, size, volume `99`, Spaces region, and bucket. Also a non-integer image and a non-integer volume at the parser.
- Protect: if Unit 0 shows the flag on `MockResourceArgs`, assert it on those three tokens only. If the mock hides options, the parity test asserts `pulumi.Protect(true)` is passed only for the volume, droplet, and bucket registrations, and the README states that mocks do not execute protect.

## Compatibility and failure recovery

The Terraform module’s behavior, pins, and workflow steps stay. There is no Pulumi stack to migrate and no compatibility shim.

| Failure | Recovery |
|---|---|
| Parse or validate error | `deploy` returns before registration. Mocks observe an empty map. The operator fixes config. |
| Missing or unreadable `pins.json` | The program returns the read error. No resources are registered. |
| DigitalOcean constructor error | Return that error. Pulumi state, on a real run, remains the engine’s record. Terraform is not a repair tool for that state. |
| Protected droplet, volume, or bucket would be replaced or destroyed | The update fails. The operator uses the existing rule from `infra/digitalocean/README.md`: drain and fence the old deployment, review the replacement, and only then remove protection. The program does not unprotect itself. |
| Image, cloud-init, or SSH-key change forces droplet replacement | Same protection failure. Document it next to the Terraform warning. |
| Bridge is not provider 2.109.0, or an ID type cannot carry the Terraform interpolation | Unit 0 stops the implementation. No nearby bridge is pinned as a substitute. |
| Passphrase or local state lost | No import and no adoption of the Terraform installation. A new installation needs a new name and bucket. |
| Both programs pointed at one installation | Unsupported. There is no reconciler. The operator stops and keeps a single owner. |
| CI | The new job is red. It has no deploy step to roll back. |

An existing account SSH key is an operator fact, as in the Terraform README. This program does not ship `pulumi import`. Creating `${name}-operator` fails if that key is already in the account; the operator picks a distinct installation or removes the cloud key outside this repo.

## Verification commands

Regression of the documentation-only Terraform edit, from `infra/digitalocean`, using the commands in that README and the lockfile init in `infrastructure.yml`:

```sh
terraform fmt -check -recursive
terraform init -backend=false -input=false -lockfile=readonly
terraform validate
terraform test
python3 verify.py
```

`verify.py` itself requires Terraform `1.17.3` and expects one mock state whose types are the eight non-DNS resources, plus plans, with the three sentinels absent from state and plan JSON.

Pulumi, from `infra/pulumi/digitalocean`, which is also the workflow job:

```sh
go vet ./...
go test ./...
go build -o /dev/null .
```

`go test` is the offline gate: every resource token, every validation message, and all six exports. It does not prove provider serialization or a real engine lifecycle. That limit is written in the Pulumi README in the same spirit as the Terraform README’s statement that a mock plan is not an account-backed plan.

No `pulumi preview`, `pulumi up`, or provider login is a verification command.

## Main tradeoff

In-process mocks plus a source parity test and a Terraform-rendered user-data golden keep the gate offline, SHA-pinned, and free of credentials and of Pulumi Cloud. The cost is that a wrong SDK field still compiles only if Unit 0 copied it correctly, and CI will not catch a later provider serialization change until an operator runs a real preview. Unit 0 is the control for that risk: arguments are copied from the bridge that embeds provider 2.109.0, and the golden file is produced by Terraform 1.17.3 rather than by a Go YAML library’s default style.

## Rejected alternative

Running a Terraform-to-Pulumi converter and checking in its output. That would look like parity with less hand writing, but the converter would choose the bridge, the URN names, null handling for `dns_zone`, and protect behavior without the Unit 0 stop condition. It would not add the WithMocks matrix, the sentinel checks, the pins golden, the workflow path union, or the two-owner documentation. Those are the parts the request actually adds on top of the resource graph. A generated tree would still have to be rewritten to meet them, and a wrong provider pin would already be committed.

## Uncertainty that would change the choice

If no published Pulumi DigitalOcean bridge depends on terraform-provider-digitalocean `2.109.0`, this hand-written sibling is the wrong artifact. The implementation stops after the research record and reports the nearest bridge and the schema delta. Pinning a nearby SDK and calling it parity would violate the requested baseline. A second, narrower reversal: if that exact bridge types volume-attachment or reserved-IP assignment IDs as integers while the provider 2.109.0 resource IDs are opaque strings, the graph cannot be registered honestly and the same stop applies.
