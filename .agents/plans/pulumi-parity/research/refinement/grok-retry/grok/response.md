The selected design still holds: a typed `crew-digitalocean:installation` object, DigitalOcean SDK v4.86.0 on upstream `354fd6899da9a0cfd7daea3c7721a886d4ff3c1b`, Go CI for source drift, and manual Terraform fixture qualification. These corrections stay inside that design.

## Coverage

| Requirement | Plan location | Acceptance | Coverage |
| --- | --- | --- | --- |
| Sibling Go Pulumi program; Terraform remains a maintained path and is not behavior-edited | Overview, 01, 04 | Module at `infra/digitalocean-pulumi/`; Terraform diff is README cross-link only | Covered |
| Pin Terraform 1.17.3 and provider 2.109.0, bridged by Pulumi provider v4.86.0 / Go SDK v4.86.0 / Pulumi SDK v3.274.0 / Go 1.26.6 | 01, platform evidence | `go.mod` / `go.sum` pins; CLI and plugin versions documented | Covered |
| All 8 resources plus both opt-in DNS records, same arguments, names, dependencies, and lifecycle | 02 resource table | Mock capture for absent DNS, subdomain, and apex | Covered |
| Eleven variables: types, defaults, validations, descriptions, sensitivity | 01 table; 03 HCL inventory | Entry-point cases in 01; description strings in the Pulumi README | Partial: null-versus-default outcomes for `size` and `volume_gib` are unspecified; lossy numeric input is documented rather than rejected; secret handling has an escape hatch |
| Six stack outputs, same names and sources | 02 | Distinct synthetic values; DNS mode does not change the output set | Covered |
| Credentials stay provider environment inputs and stay out of program config, registrations, exports, and bootstrap | 01, 03, platform CheckConfig | Sentinel and credential-key absence; empty CheckConfig bag | Partial: local `go test` does not inject sentinels; real checkpoint bytes remain an explicit non-goal already recorded |
| Docs show both paths, including every doc that mentions the Terraform reference deployment | 03 | README cross-links and credential text for `infra/digitalocean/README.md`, `deploy/vm/README.md`, `docs/native-clients.md` | Partial: no acceptance check that those are the only hits |
| `pulumi.WithMocks` through the production entry point for every resource, validation, and output | 01, 03, 04 | Invalid config registers nothing; three DNS modes; resolved exports | Partial: mock IDs are not constrained to the integer conversion |
| Terraform parity check without a second CI toolchain | 03 | HCL inventory plus token digests in `go test`; `verify.py` unchanged; value compare during qualification | Partial: qualification and apex are not an exit command; digest proof is manual |
| CI: `go vet`, `go build`, `go test`, no cloud account, SHA-pinned actions, updated path filters | 03 | Ubuntu 24.04 job; checkout SHA reused; setup-go `924ae3a1…`; filters include both IaC trees, `deploy/vm/pins.json`, and the workflow | Covered |
| Mirror birbhomes where it fits; no doctl credential wrapper; passphrase covers secret-marked values only | 03, platform evidence | Private file backend and owner-only passphrase documented; no wrapper | Covered |
| No migration, new resources, Pulumi Cloud/ESC, `pulumi up`, or real credentials | Overview, 04 | Scope and rollback stated | Covered |
| Offline and fixture-only | 03, 04 | `-mod=readonly` tests; synthetic sentinels | Covered |
| Application context and no feature flag | Overview JSON | Digest `45964ada…` | Covered |
| Handoff: fresh session, then review gauntlet with Opus, Sol `gpt-6.2-sol`, and Grok; token unset; no Fable/Astra; no PR, merge, or hub | 04 | Gates and seat rules listed | Covered |
| Plan status Ready when context and panel coverage allow | Overview status is Draft | Cited `research/decision.md` is not in this packet | Unverified here |

## Findings

### 1. Blocking — config ingress can silently change numbers and defaults

**Location:** `01-config-and-runtime.md`, config loader and the eleven-key table.

**Evidence:** Platform probes show flat YAML collapses null and empty, unquoted YAML numbers can already be float64 before Go sees them, and only a quoted JSON document or a mapping of quoted numerics keeps tokens. `variables.tf` sets `nullable = true` only on `dns_zone`. `size` and `volume_gib` have defaults and no `nullable = false`. 01 says to decode one raw JSON object and to test missing, null, and empty as distinct, but it specifies the three outcomes only for `dns_zone`.

**Failure mode:** `Config.GetObject` or `json.Unmarshal` into `interface{}` / `float64` accepts the lossy path this design was chosen to avoid, so a large `image_id` can change before validation. Separately, JSON null on `size` or `volume_gib` can take the default and provision `s-4vcpu-8gb` or `100` GiB when Terraform keeps null and fails validation. A mock `RunInfo` that sets `Config` but leaves the default project name also makes the program read an empty `crew-digitalocean:installation`.

**Correction:** Parse only the raw config string with a token-preserving decoder. Accept the two shapes the pinned CLI v3.274.0 actually emits for the documented syntaxes, and accept numeric fields only as exact integer tokens or decimal strings. Reject input that has already been decoded as float64. Render the canonical decimal for the Droplet image. On a disposable Terraform 1.17.3 fixture, lock omitted versus null versus `""` for `size`, `volume_gib`, and `dns_zone`, then encode those outcomes: omission applies defaults; null and `""` on the two defaulted non-null variables fail before registration. Set mock `RunInfo.Project` to `crew-digitalocean` and assert one successful run sees the injected object.

### 2. Blocking — CIDR procedure does not implement the Terraform oracle

**Location:** `01-config-and-runtime.md`, `operator_cidrs` row.

**Evidence:** Terraform 1.17.3 accepts `010.000.000.001/24`, `192.0.2.19/24`, and `192.0.2.0/024`, and rejects `192.0.2.0/+24`. Validation is `cidrhost` plus a base-10 prefix `> 0`. Firewall registration is `sort(tolist(var.operator_cidrs))` in `main.tf`. The plan’s normalization rewrites dotted octets only.

**Failure mode:** A canonical prefix parser rejects host bits, so `192.0.2.19/24` never reaches the firewall. Prefix text `/024` is unchanged by that normalization, so a canonical prefix grammar rejects a value Terraform accepts. A signed integer parse of the prefix accepts `+24`. Either result is a different SSH allowlist.

**Correction:** For the boolean check only, strip leading zeros in dotted octets, including an IPv6 dotted tail, then parse with a host-bit-tolerant CIDR parser. Parse the prefix with a base-10 grammar that allows leading zeros, rejects `+` and empty text, and requires a value greater than 0. Deduplicate and register the original spellings, sorted only on the firewall source list. Required fixtures are the four platform cases, both `/0` families, duplicates, and 33 unique networks.

### 3. Blocking — secret handling can disagree with Terraform sensitivity

**Location:** `01-config-and-runtime.md`, sensitivity paragraph.

**Evidence:** No variable in `variables.tf` sets `sensitive = true`. The request requires sensitivity parity. 01 says to treat all eleven inputs as public, then allows “reject secret-marked app inputs, or otherwise prove their classification is preserved.”

**Failure mode:** The second branch lets `--secret` stand. Pulumi then redacts preview values and stores ciphertext where Terraform stores plaintext. That is a different public-variable contract, and a rejected secret can still be echoed if the error includes the parsed value.

**Correction:** If `crew-digitalocean:installation` is secret-marked, fail before reading the value. Success-path tests assert it is absent from `ConfigSecretKeys`. Rejection errors include the key and the constraint and exclude the submitted value. Cover this with the SSH key and a CIDR.

### 4. Blocking — the cited mock pattern cannot drive the integer graph

**Location:** `02-resource-graph.md` integer conversion; `03-verification-ci-docs.md` mock pattern.

**Evidence:** VolumeAttachment, ReservedIpAssignment, and Firewall take integer Droplet IDs in the pinned SDK. 02 converts the Droplet ID once for those three consumers and keeps dependency metadata. The birbhomes mock in the packet returns `a.Name + "-id"` and stores one property map per type token. 03 says to follow that pattern, while also keying by type and logical name.

**Failure mode:** A non-numeric ID fails the checked conversion, so the three dependents never register. The usual repair is to weaken the conversion, which hides a broken graph. Copying inputs also makes `public_ipv6`, `backup_endpoint`, and `backup_bucket` equal to inputs, so the export test cannot see a swapped address or a config value substituted for a provider-returned bucket name. Keying by type alone keeps one of the two DNS records.

**Correction:** Key captures by type and logical name. Return a decimal Droplet ID, an SSH fingerprint different from the public key, and distinct computed values for reserved IP, Droplet IPv6, volume ID, bucket endpoint, and bucket name. Assert the three dependents receive the converted integer and that their `RegisterRPC` dependencies include the Droplet. Assert exports equal those computed values after the production `ctx.Export` path drains.

### 5. Improvement — bootstrap schema can change file mode and cloud-init shape

**Location:** `02-resource-graph.md`, `bootstrap.go`.

**Evidence:** `main.tf` builds `users` and `groups` as lists, `ssh_authorized_keys` as a list, `write_files` as a list, and `permissions = "0644"`. Packages are five strings followed by sorted `[name, version]` pairs. 02 requires parsed-YAML parity and says “0644” and “group.”

**Failure mode:** A numeric mode drops the leading zero and writes a different mode. Scalar `groups` or `users` is a different cloud-init document than the Terraform object. Semantic tests that only check hostname and package names still pass.

**Correction:** Assert the decoded document against the Terraform object: string permissions `0644`, list-valued users, groups, authorized keys, and write_files, boolean `package_update`, `lock_passwd`, and `ssh_pwauth`, and the mixed packages list. Compare parsed nested JSON for `/etc/crew/bootstrap.json` with only `hostname` and `/dev/disk/by-id/scsi-0DO_Volume_<name>-data`.

### 6. Improvement — shared pins file and credential checks are easy to “fix” incorrectly

**Location:** `02-resource-graph.md` pins load; `03-verification-ci-docs.md` sentinel checks; `04-execution-handoff.md` local commands.

**Evidence:** `main.tf` reads only `.systemPackages` from `../../deploy/vm/pins.json`. The pins excerpt has a sibling key before `systemPackages`. Workflow sentinels are `CREW_FIXTURE_SECRET_SENTINEL_DO`, `CREW_FIXTURE_SECRET_SENTINEL_SPACES_ID`, and `CREW_FIXTURE_SECRET_SENTINEL_SPACES_SECRET`. Platform evidence points at `provider/resources.go` for credential attributes and names `token` only. 04’s `go test` command does not set those variables. 03 says CI env injection is sufficient.

**Failure mode:** Reusing the installation decoder’s unknown-key rejection makes the real pins file fail. Editing `deploy/vm/pins.json` then changes Terraform bootstrap too. Sentinel inspection passes locally when the variables are unset. A guard that guesses Spaces config names, or scans every namespace for `token`, either misses `digitalocean:` credentials or fails unrelated projects.

**Correction:** Decode `systemPackages` and ignore sibling keys. On pins failure, stop before registration and leave the shared file unchanged. The test process sets and restores the three sentinels, then asserts those values and the provider credential property names are absent from registrations, exports, and bootstrap. Take the three attribute names from pinned `provider/resources.go` and reject them only in the `digitalocean` namespace. Include one unrelated namespace key in the success fixture.

### 7. Improvement — source-drift CI can stay green while behavior drifts

**Location:** `03-verification-ci-docs.md`; `04-execution-handoff.md` step 3.

**Evidence:** 03 pins token digests of `versions.tf`, `variables.tf`, `main.tf`, and `outputs.tf`, and compares declarations. Qualification against fixture state is manual. `tests/installation.tftest.hcl` covers subdomain DNS (`crew`) and does not cover apex `@`. `main.tf` sets `prevent_destroy` only on the volume, Droplet, and bucket, and sets no `create_before_destroy`. Platform evidence gives the provider pair 2.109.0 ↔ v4.86.0 ↔ `354fd6899da9a0cfd7daea3c7721a886d4ff3c1b`.

**Failure mode:** A regex comment strip changes digest input when a string contains `#`. A digest refresh can be approved while `create_before_destroy` or the SDK pin is stale. The handoff’s “parity check” can mean the digest alone, so fixture values and apex `@` are never compared. The one-time comment-versus-argument proof disappears after implementation.

**Correction:** Filter HCL comment and whitespace tokens after a real parse. Compare effective `prevent_destroy` and `create_before_destroy` for every resource. Keep the digest red unless the parity map’s provider pair still matches `go.mod`. Add Go tests on temporary HCL copies: validation edit, resource-argument edit, and output-expression edit fail; a comment-only edit passes. In the step 3 exit check, compare Go captures to `verify.py` frames for the existing state and DNS plan, and compare apex `@` on a disposable Terraform copy. Do not modify committed Terraform tests.

### 8. Improvement — operator docs and a few contract edges are thinner than the Terraform path

**Location:** `01-config-and-runtime.md` volume bound; `02-resource-graph.md` firewall; `03-verification-ci-docs.md` README list.

**Evidence:** Terraform’s volume condition is `>= 100` and a whole number, with message `Use an integer volume size of at least 100 GiB.` 01 adds an SDK integer bound. Firewall order in `main.tf` is SSH, then 80, then 443, then TCP egress, UDP egress, and ICMP with no port range; world addresses are `0.0.0.0/0`, then `::/0`. The Terraform README documents SSH import and that image, cloud-init, and SSH-binding changes are blocked by protection. The Pulumi README list does not include those procedures. The request covers every doc that mentions the reference deployment.

**Failure mode:** Operators get a Pulumi-only volume error, a different rule order, or a Droplet replacement they do not know protection will refuse. A fourth Terraform-only doc stays unchanged because the plan names three files and has no search check. Description text can drift in the README while the HCL digest is updated separately.

**Correction:** Keep the SDK bound as a separate bridge error; use the Terraform message for the Terraform condition. Preserve firewall rule order, address order, and an absent ICMP port property. Add the import and replacement warnings to the Pulumi README. Assert the eleven verbatim descriptions from `variables.tf` in the parity map and against the README. Search the repo for the Terraform reference path and credential wording, and update or explicitly exclude each hit. For setup-go, set `cache-dependency-path` to workspace-relative `infra/digitalocean-pulumi/go.sum`.
