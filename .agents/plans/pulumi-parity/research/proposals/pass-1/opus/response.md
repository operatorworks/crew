# Pulumi parity approach: one Go contract, with the real Terraform module as test oracle

## Central idea

Add a sibling Go Pulumi program at `infra/digitalocean-pulumi/`. It ports the Terraform module into one declarative Go contract: a variable specification table, the resource graph, and the output set.

Three layers of offline checks prove parity:

1. **WithMocks tests** cover every resource, input attribute, resource option, validation and output.
2. **A static source parity test** parses the committed `.tf` files with `hashicorp/hcl/v2`. It fails if the Go contract drifts from the HCL in:
   - variable names, types, defaults, nullability, sensitivity, descriptions, error messages and regex literals
   - resource addresses and literal attributes
   - output names
3. **A differential oracle test**, behind a build tag and run in CI, does the following:
   - Stages a read-only copy of the Terraform module, the way `verify.py` does.
   - Generates a temporary `.tftest.hcl` from the shared validation case table and the Go-rendered `user_data` and outputs.
   - Runs real Terraform 1.17.3 against the mock provider.

   Terraform then confirms the Go program's accept/reject verdicts, its exact `user_data` bytes and its output values. No Terraform source changes.

To make byte-identical `user_data` possible, the program renders cloud-init with the same encoder library Terraform uses for `yamlencode`/`jsonencode`: `zclconf/go-cty-yaml` and `go-cty` stdlib. This is an assumption; Unit 0 verifies it.

## Data and state ownership

| Concern | Owner | Notes |
|---|---|---|
| Behavioral contract | Terraform HCL in `infra/digitalocean/` (baseline, unchanged) | The Go spec table is a mirror enforced by tests |
| Bootstrap package pins | `deploy/vm/pins.json` (shared, read-only to both) | Pulumi reads the same `../../deploy/vm/pins.json` relative path; the sibling directory keeps the depth identical |
| Terraform installation state | Operator-private Terraform state | Untouched |
| Pulumi installation state | Operator-private local file backend + passphrase secrets provider | No Pulumi Cloud, no ESC |
| Installation ownership | Exactly one tool per installation | Documented. No import or migration tooling. The program never sets `pulumi.Import` |
| Provider credentials | Operator process environment only (`DIGITALOCEAN_TOKEN`, `SPACES_ACCESS_KEY_ID`, `SPACES_SECRET_ACCESS_KEY`) | The program refuses to run if `digitalocean:token`, `digitalocean:spacesAccessId` or `digitalocean:spacesSecretKey` stack config is set |
| Operator values | Untracked `Pulumi.<stack>.yaml` | Covered by `.gitignore` in the program directory |
| Test fixtures | `testdata/fixture.json` and `testdata/cases.json` | The static test asserts the fixture equals the `variables {}` block in `installation.tftest.hcl` |

## Proposed types and interfaces

```go
// inputs.go — authoritative mirror of variables.tf
type VariableSpec struct {
    Name         string   // Terraform variable name, used verbatim as the Pulumi config key
    TFType       string   // "string" | "number" | "set(string)"
    Default      *string  // raw literal; nil = required (dns_zone: nil + Nullable)
    Nullable     bool
    Sensitive    bool     // false for all 11; asserted against HCL
    Description  string
    ErrorMessage string
    Patterns     []string // RE2 literals, compared to the regex() args in HCL
}
var Variables = []VariableSpec{ /* 11 entries in declaration order */ }

type RawConfig interface{ Lookup(key string) (raw string, present bool) }

type Inputs struct {
    Name, Region, Hostname, SSHPublicKey, Size, SpacesRegion, BackupBucket string
    ImageID       string   // canonical decimal from big.Rat, i.e. tostring() parity
    OperatorCIDRs []string // deduplicated (set semantics), then sorted
    VolumeGiB     int
    DNSZone       *string  // nil = Terraform null; "" is present and non-null
}
type VariableError struct{ Variable, Message string }
type VariableErrors []VariableError // Error() lists every failure in declaration order
func LoadInputs(src RawConfig) (Inputs, VariableErrors)

// bootstrap.go
type PackagePin struct{ Name, Version string }
func LoadPins(path string) ([]PackagePin, error)            // sorted by name, i.e. Terraform map iteration order
func RenderUserData(in Inputs, pins []PackagePin) (string, error) // "#cloud-config\n" + ctyyaml encoding

// deploy.go
type Outputs struct{ PublicIPv4, PublicIPv6, Hostname, VolumeID, BackupEndpoint, BackupBucket pulumi.StringOutput }
func Deploy(ctx *pulumi.Context, in Inputs, userData string) (*Outputs, error)
func run(ctx *pulumi.Context, src RawConfig, pinsPath string) error // validate → render → deploy → export
```

`main.go` only adapts the Pulumi config to `RawConfig`. It uses `config.New(ctx, "").Try(key)` so that a missing key is distinguishable from an explicit empty string, then calls `run`.

## Module boundaries and flow

The flow is `main` → `run` → `LoadInputs`. On any `VariableErrors`, it returns before registering a single resource. Otherwise it continues with `LoadPins` → `RenderUserData` → `Deploy` → `ctx.Export` × 6.

### Parity decisions

**Config keys.** Keys are the exact Terraform snake_case names (`crew-digitalocean:image_id`, …), not birbhomes-style camelCase. This makes the parity mapping mechanical.

**Config schema.** There is no `config:` schema in `Pulumi.yaml`. Its integer typing and required/optional semantics would pre-empt the Terraform validations with different behavior. Defaults live in the spec table.

**Types:**
- `number` fields are parsed with `math/big.Rat` from the raw string, so `"123"`, `1.0` and `1e3` behave like Terraform's conversion.
- `image_id` is rendered with `Rat.Num().String()`.
- `volume_gib` must also fit in `int`. This is a labeled divergence at absurd magnitudes, where Terraform fails later at the provider.
- `operator_cidrs` is parsed as a JSON array of strings. Null elements and non-strings are rejected. It is deduplicated before the 1–32 count, then sorted.

**Validators:**
- Regexes are copied verbatim, since both tools use Go RE2.
- `operator_cidrs` uses `net.ParseCIDR`, which accepts host bits like `cidrhost` does, plus a prefix-length check of `> 0`. It does **not** use birbhomes' stricter `netip` masking.
- The SSH key check is regex-only, not `ssh.ParseAuthorizedKey`.
- The `dns_zone` rule reads `hostname`, as in Terraform.
- All failures are collected rather than stopping at the first.

**Opt-in DNS.** An absent `dns_zone` means no records are registered. `dns_name` is `"@"` when the hostname equals the zone; otherwise it is the trimmed suffix.

**Resources and logical names** mirror the Terraform local names:

| Logical name | Resource | Notes |
|---|---|---|
| `operator` | SshKey | |
| `data` | Volume | Protected |
| `crew` | Droplet | Protected |
| `data` | VolumeAttachment | |
| `public` | ReservedIp | |
| `crew` | ReservedIpAssignment | |
| `crew` | Firewall | |
| `backups` | SpacesBucket | Protected |
| `ipv4`, `ipv6` | Record | Only when DNS is enabled |

**Numeric droplet ID.** It is converted with `droplet.ID().ToStringOutput().ApplyT(strconv.Atoi)` and used for:
- `VolumeAttachment.DropletId`
- `ReservedIpAssignment.DropletId`
- `Firewall.DropletIds`

A non-numeric ID fails the update.

**Protect and replace:**
- `pulumi.Protect(true)` exactly on the volume, droplet and bucket. This is the `prevent_destroy` equivalent, and it blocks both delete and replace.
- `pulumi.DeleteBeforeReplace(true)` on every resource. Terraform's default is destroy-then-create. Pulumi's create-first default would collide on the SSH public key, the single volume attachment and the reserved IP assignment.
- No `IgnoreChanges`, `RetainOnDelete` or `Import` options.

**Provider.** The program uses the default provider only, with no explicit provider resource and no data-source invokes. The mock `Call` rejects any invoke.

## Precise change points

New files under `infra/digitalocean-pulumi/`:
- `Pulumi.yaml` (name `crew-digitalocean`, `runtime: go`)
- `go.mod`, `go.sum`, `.gitignore` (`Pulumi.*.yaml`)
- `main.go`, `inputs.go`, `validate.go`, `bootstrap.go`, `deploy.go`
- `main_test.go`, `inputs_test.go`, `bootstrap_test.go`, `source_parity_test.go`
- `terraform_parity_test.go` (`//go:build terraformparity`)
- `testdata/fixture.json`, `testdata/cases.json`
- `README.md`

Edited files:

| File | Change |
|---|---|
| `.github/workflows/infrastructure.yml` | Add path filters `infra/digitalocean-pulumi/**` and `deploy/vm/pins.json` to both triggers (`pins.json` also feeds Terraform). Add job `pulumi`. |
| `infra/digitalocean/README.md` | One cross-link paragraph to the sibling (documentation only) |
| `deploy/vm/README.md` | Opening infra link names both implementations. Around line 571, the credential separation language covers both paths and the one-owner rule. |
| `docs/native-clients.md:102` | Same credential language for both paths |

Plan artifacts for this session go in `.agents/plans/pulumi-parity/`, as numbered files with fenced context and separate research records, mirroring `trusted-codex`. The planning session commits and pushes only those files.

## Dependency-ordered units

**U0 – Version and API gate.** This is a research record only.
- Find the `pulumi-digitalocean` Go SDK release whose provider `go.mod` requires upstream `terraform-provider-digitalocean v2.109.0`. **If none exists, stop and ask Matt;** do not substitute a nearby version.
- Pin `pulumi/sdk/v3`.
- Read Terraform v1.17.3's `go.mod` for the `go-cty` and `go-cty-yaml` versions, and confirm that `yamlencode`/`jsonencode` map to those functions.
- Confirm the SDK fields with `go doc` (see Verification).
- Confirm the provider's env var names for Spaces.
- Confirm whether `MockResourceArgs.RegisterRPC` exposes `Protect`, `DeleteBeforeReplace` and `ImportId`.
- Resolve the `actions/setup-go` commit SHA and the Go toolchain version.

**U1 – Scaffold.** Module, `Pulumi.yaml`, `.gitignore`, and a `main.go` adapter.

**U2 – Inputs and validators.** Includes `cases.json`, with every rule boundary for all 11 variables, cross-variable DNS cases and multi-failure cases. Go-only cases (missing required values, type-conversion errors) and the labeled divergences carry a `terraform: "skip"` field plus a reason.

**U3 – Bootstrap rendering.** Pins loading and cty rendering. Tests check:
- The YAML structure is semantically correct.
- The `/etc/crew/bootstrap.json` content is byte-exact.
- No sentinel string appears.

**U4 – Deploy, options and outputs, plus WithMocks tests.**
- Fixture without DNS: exactly 8 type tokens and every attribute.
- Firewall rules exact: SSH from sorted operator CIDRs; 80 and 443 from `0.0.0.0/0`, `::/0`; outbound tcp, udp and icmp.
- DNS subdomain gives 10 resources with name `crew`; the DNS apex gives `@`.
- Invalid input registers zero resources.
- Exact option matrix.
- Six outputs with mock values: IPv4 `203.0.113.10`, IPv6 `2001:db8::1`, droplet ID `123456789`, plus a fixed volume UUID and bucket endpoint.
- With sentinel credentials in the environment, none appears in any input or output, and any provider registration carries no credential inputs.
- Provider-namespace credential config is rejected.
- A non-numeric droplet ID surfaces an error.

**U5 – Static source parity test.** Parses `variables.tf`, `main.tf`, `outputs.tf` and the `variables` block of `tests/installation.tftest.hcl`. Literal resource attributes are compared generically: snake_case → camelCase, checked against the mock inputs. `lifecycle.prevent_destroy` maps to the expected `Protect`.

**U6 – Differential oracle.** Stages the module in the same way `verify.py` does:
- Copies only the source files, lockfile and `pins.json`.
- Scrubs `TF_VAR_*`, `TF_CLI_ARGS*`, `TF_DATA_DIR` and `TF_WORKSPACE`, and sets the sentinels.

It then generates `tests/parity.tftest.hcl` with `hclwrite`:
- Mock defaults that equal the Go mock values.
- One `run` per case. A `command = plan` run lists `expect_failures` equal to the Go-computed failing variable set.
- One `command = apply` run asserting that `user_data == file("go_user_data.txt")` and that all six outputs and firewall sources match.

Finally it runs `init -lockfile=readonly` and `test -json`, and reports any mismatched run names.

**U7 – CI.** New `pulumi` job:
- `ubuntu-24.04`, timeout 10 minutes, `working-directory: infra/digitalocean-pulumi`
- SHA-pinned checkout (same SHA as the Terraform job)
- SHA-pinned `actions/setup-go` with `go-version-file: go.mod`
- SHA-pinned `setup-terraform` (same SHA, 1.17.3, wrapper off)
- Sentinel credential env vars

No Pulumi CLI, no plugins, no secrets.

**U8 – Docs.** New README covering:
- Inputs table with the exact descriptions.
- The DIY state flow, following `pulumi-local.py` conventions without the doctl coupling: explicit `pulumi login file://<private dir>`, `umask 077`, an owner-only state directory, a `chmod 600` passphrase file via `PULUMI_CONFIG_PASSPHRASE_FILE`, and `PULUMI_SKIP_UPDATE_CHECK=true`.
- `pulumi preview --diff` as the plan equivalent.
- The protect semantics.
- The one-owner rule. A pre-existing SSH key may be imported with `pulumi import` only if no other IaC installation owns it.
- The same disclaimers as the Terraform README: not an account-backed plan, and no qualification claims.

Then the cross-links.

**U9 – Full verification**, then review-gauntlet in the implementing session.
- Panel: Opus, gpt-6.2-sol and Grok; no Fable or Astra.
- `CLAUDE_CODE_OAUTH_TOKEN` is unset for every seat call.

## Compatibility and failure recovery

- `has_active_users=false` and no backward compatibility is required. The Terraform path is byte-unchanged apart from the README cross-link. There is no feature flag. Reverting the program is a single revert, and no state is touched.
- **Accidental dual ownership:**
  - The bucket name and SSH public key collide at create.
  - The droplet, reserved IP or firewall may already have been created by then.
  - Recovery is documented: use `pulumi destroy` for the unprotected resources. Protected ones need an explicit reviewed `pulumi state unprotect` first. Never touch Terraform state.
- **An interrupted `up`** is recovered with `pulumi refresh`, then re-running `up`. Handling of pending operations depends on the pinned CLI and is recorded in U0.
- **Missing or malformed `pins.json`** is a hard error before any resources are registered.

## Verification commands

Run from `infra/digitalocean-pulumi` unless noted.

U0 (module download only, no cloud):

```sh
go doc github.com/pulumi/pulumi-digitalocean/sdk/v4/go/digitalocean.DropletArgs
# Repeat for VolumeArgs, VolumeAttachmentArgs, FirewallArgs, ReservedIpAssignmentArgs,
# RecordArgs, SpacesBucketArgs, SpacesBucket
go mod download -json github.com/hashicorp/terraform@v1.17.3
```

Then read that module's `go.mod` for the `go-cty` and `go-cty-yaml` versions.

Go checks:

```sh
test -z "$(gofmt -l .)"
go mod verify
go vet ./... && go vet -tags terraformparity ./...
go build ./...
DIGITALOCEAN_TOKEN=CREW_FIXTURE_SECRET_SENTINEL_DO \
SPACES_ACCESS_KEY_ID=CREW_FIXTURE_SECRET_SENTINEL_SPACES_ID \
SPACES_SECRET_ACCESS_KEY=CREW_FIXTURE_SECRET_SENTINEL_SPACES_SECRET \
go test -count=1 ./...
```

Repeat the last command with `-tags terraformparity -run TestTerraformParity`. It requires Terraform 1.17.3 on `PATH`.

Terraform baseline is unchanged. Run the existing commands in `infra/digitalocean`:

```sh
terraform fmt -check -recursive
terraform init -backend=false -input=false -lockfile=readonly
terraform validate
python3 verify.py
```

Repository checks:

```sh
git diff --exit-code origin/main -- infra/digitalocean ':!infra/digitalocean/README.md'
grep -c 'uses:' .github/workflows/infrastructure.yml
grep -cE 'uses: [^@ ]+@[0-9a-f]{40}$' .github/workflows/infrastructure.yml
```

The two `grep` counts must be equal.

## Main tradeoff

The Go job gains a Terraform install, a provider download from the registry, cty dependencies and a test generator. In return, parity is **proven by running the real baseline** rather than asserted by hand-mirrored expectations. That covers validation verdicts, cross-variable rules, `user_data` bytes and outputs, and the Go side cannot silently drift from the HCL.

## Rejected alternative

**Go-only parity:**
- hand-ported validators and a case table
- `yaml.v3` with semantic-only `user_data` comparison
- the static HCL test
- no Terraform in the Go job

It is cheaper and simpler. I rejected it because a validation port that is wrong in both the code and the test passes undetected. Edges like `cidrhost` acceptance and cross-variable DNS failures are exactly where that happens.

## Uncertainty that would change the choice

The deciding question is whether Terraform 1.17.3's `terraform test` gives clean per-run verdicts for generated cases. In particular: with `expect_failures` naming several variables at once, and with the cross-variable `dns_zone` rule. A second, smaller question is whether the pinned `go-cty-yaml` reproduces `yamlencode` bytes exactly.

If either fails, I would switch to the rejected Go-only alternative and keep U5. Separately, a missing exact 2.109.0 bridge is a stop-and-ask blocker, not a design switch.

## Assumptions and evidence gaps

- **Unknown file contents:** `pins.json` (assumed to be a string→string `systemPackages` map), and the exact text at `deploy/vm/README.md:571` and `docs/native-clients.md:102`.
- **Pulumi SDK behavior:**
  - Whether `pulumi.RunErr` + `WithMocks` reads `PULUMI_CONFIG`. Tests bypass this through `run(ctx, mapSource, …)`.
  - Whether default-provider registrations reach the mock.
  - Whether Pulumi state ever persists env-derived provider credentials. This cannot be proven offline without a real engine run, which is excluded; the docs keep state private either way.
- **Program-level behavior:**
  - The project working directory at run time, which affects resolving `pins.json`.
  - Leading-zero IPv4 octets: Terraform's CIDR parser may differ from Go's `net`. This is a labeled divergence case.
- **Not verified:**
  - Real lifecycle behavior: provider serialization, ForceNew replacement, and protect enforcement against a real engine. Mocks prove registration only.
  - Whether `pulumi import` documentation counts as "import tooling". It is treated as parity with the existing README guidance, not as tooling.
