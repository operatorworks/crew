# Plan review: `pulumi-parity`

The selected architecture can meet every hard constraint: native Go, one structured config object, the pinned v4.86.0 bridge, a Go-side source-drift check and manual Terraform-fixture qualification. Every finding below is a correction inside the existing plan. None requires a different architecture.

## Requirement coverage map

| # | Explicit requirement | Plan location | Acceptance criterion in plan | Status |
|---|---|---|---|---|
| R1 | Go Pulumi program, DO provider, sibling directory | 01 intro | CI `go build`, `go vet` | Covered |
| R2 | Every Terraform resource | 02 table (8 core + 2 DNS) | Mock capture of the full resource set in three DNS modes | Covered |
| R3 | Variable types and defaults | 01 table | Defaults and overrides tested through the real entry point | Covered. Explicit-null semantics for defaulted keys are unspecified (F3). |
| R4 | Variable validations | 01 table and test list | Positive and negative cases; no registration after invalid config | Covered. The CIDR prefix-length gap is F5. |
| R5 | Variable descriptions | 01 (README reference table) | **None machine-checked.** The contract test parses HCL descriptions but has no Pulumi-side artifact to compare against. | **Partial** (F6) |
| R6 | Sensitivity | 01 (all public; secret-marked rejection) | Test via `ConfigSecretKeys` | Covered. The "or otherwise prove" either/or is unresolved (F4). |
| R7 | Outputs | 02 last paragraph | Distinct synthetic values, shape invariant across DNS modes | Covered. The observation method is undecided (F7). |
| R8 | Same behavior | 02, 03 qualification, Gates | Replacement and protection semantics "verified in the pinned engine" | **Partial**: no offline procedure exists (F1) |
| R9 | No credentials in state or config; env-only provider inputs | 01 guard, 03 sentinels, platform plugin probe | Sentinel and field absence; CheckConfig evidence | Covered. The checks are vacuous locally (F2) and the guard is self-contradictory (F4). |
| R10 | Terraform untouched except cross-links | Overview, 04 worktree check | `git diff` review | Covered |
| R11 | Update `infra/digitalocean/README.md` **and any other docs** mentioning the deployment | 03 last paragraph (three named files) | "links resolve" | **Partial**: no discovery step for "any other docs" (F9) |
| R12 | `pulumi.WithMocks` tests for every resource, validation and output | 03 | Listed assertions | Covered |
| R13 | Parity check against the Terraform source | 03 contract check | Manual mutation proof in temporary copies | Covered. The proof is one-off rather than regression-tested (F8). |
| R14 | CI job: vet, build and test, no creds, SHA-pinned actions, path filters | 03 | Job spec | Covered. It lacks a fmt-equivalent and a timeout (F10). |
| R15 | Mirror birbhomes conventions where they fit | 03 (mock pattern, local backend and passphrase docs) | README content | Covered. Following its mock-ID pattern literally breaks the Droplet ID conversion (F11). |
| R16 | Non-goals: no deploy, migration, ESC or Cloud | Overview, 04 | Scope statements | Covered |
| R17 | Follow AGENTS.md and CONTRIBUTING | — | — | **Missing** (F9) |
| R18 | No real secrets; offline-testable | 03, 04 | Sentinels; no API network after deps | Covered |
| R19 | Plan deliverable: `.agents/plans` conventions, research artifacts, `application_context`, Status Ready if panel allows | Overview | Status is `Draft`; `research/decision.md` and panel coverage are not in the packet | **Partial / unverifiable** (F12) |
| R20 | Fresh-Codex handoff and `$review-gauntlet` with Opus, Sol `gpt-6.2-sol` and Grok; token unset; no Fable or Astra; no PR, merge or hub | 04 | Gauntlet paragraph | Covered. The base SHA and push authority are unstated (F12). |
| R21 | Pins traceable to Terraform 1.17.3 and provider 2.109.0 | 01, platform | Gitlink match `354fd68…` | Covered |

## Findings

### F1 — Blocking — Gates; 02 para 2 ("verify protected replacement semantics in the pinned engine")
- **Evidence:**
  - Gates require resolving "replacement semantics locally with the pinned toolchain" and stopping if protection can't be preserved.
  - Go mocks never run Diff or engine step generation.
  - There is no state to replace, and `pulumi up` is out of scope.
  - 03 says "Do not explain away unsupported observation as a passing test."
- **Failure mode:** This is a stop-gate with no executable offline method. The implementer will either mark the plan Blocked or quietly downgrade the check, which the plan forbids.
- **Correction:** Split the claim.
  - **CI acceptance:** assert `Protect` on Droplet, Volume and Bucket, and `DeleteBeforeReplace` on all resources, from `RegisterRPC`.
  - **One qualification step (optional, recorded):** run `pulumi stack import` on a fabricated checkpoint with fixture IDs into a disposable file backend. Then run `pulumi preview --diff` with changed `image_id` and SSH key, using fixture sentinels and both endpoints on loopback port 1, like the existing plugin probe, so any API call fails closed. Record that preview reports protected-replace refusal and delete-first ordering.
  - **If that preview needs an API call:** record the documented Pulumi semantics as the limit and remove this item from the stop gate.

### F2 — Improvement — 03 para 3; 04 local gates
- **Evidence:** The sentinel-absence checks depend on env sentinels being present. CI sets them, but the 04 local `go test` command does not.
- **Failure mode:** Local runs and any CI job edit that drops the `env:` block pass vacuously.
- **Correction:** Tests set the three sentinels themselves with `t.Setenv` (no `t.Parallel` in those tests). Each test asserts the value is non-empty before scanning. The CI env block becomes belt-and-braces.

### F3 — Improvement — 01 table (`size`, `volume_gib`) and "Test missing, JSON null and the empty string distinctly"
- **Evidence:** Both variables have defaults and leave `nullable` at its default of `true`. Under Terraform's documented nullable semantics, an explicit `null` overrides the default. The validations then fail: `regex` on null, and `null >= 100`. The plan names the three cases but gives the expected result only for `dns_zone`.
- **Failure mode:** A presence-aware decoder written the idiomatic Go way maps null to absent and applies the default. Pulumi would then accept input that Terraform rejects.
- **Correction:** Add an expected-outcome column for each key:
  - Absent: use the default if one exists, otherwise fail as required.
  - Explicit null: accepted only for `dns_zone` (DNS disabled); reject on every other key.
  - Empty string: reject everywhere, since every regex and the DNS suffix rule fail on it.

  Qualify the null rows with the disposable Terraform fixture before pinning them.

### F4 — Improvement — 01 credential and secret paragraph
- **Evidence:** The plan says "Reject credential config keys from the DigitalOcean namespace" and also "Never read or pass the three provider values in Go." The keys are never enumerated. Secret-marked app inputs get "reject … or otherwise prove."
- **Failure mode:** The implementer must either read `digitalocean:*` values, against the plan, or skip the guard. An either/or leaves two incompatible test contracts.
- **Correction:**
  - Name the exact keys from v4.86.0 `provider/resources.go` (expected `token`, `spacesAccessId`, `spacesSecretKey`).
  - Specify a presence-only check: `ctx.GetConfig` is consulted, then the value is discarded and never logged or formatted.
  - State that the guard runs before the first registration. No default-provider resource then reaches the checkpoint.
  - Choose **reject** for a secret-marked `crew-digitalocean:installation`. Test both the plaintext and the `ConfigSecretKeys` variants of the credential keys.

### F5 — Improvement — 01 `operator_cidrs` row; platform Terraform probe
- **Evidence:** Terraform accepted `192.0.2.0/024` and rejected `/+24`. The plan's normalization covers only dotted-octet leading zeros.
- **Failure mode:** Stdlib prefix parsing may reject leading-zero prefix lengths, contradicting a pinned positive case. A lenient numeric parse may accept a sign.
- **Correction:**
  - Parse the prefix length as ASCII digits only, leading zeros allowed, range-checked per family.
  - Treat `/00` and `/000` as `/0` and reject them.
  - Add all four probed strings plus `/00` and an IPv6 `/0128` as table cases.

### F6 — Improvement — 01 "config reference table in the proposed Pulumi README"; 03 contract check
- **Evidence:** The contract test parses HCL descriptions and the validation inventory. On the Pulumi side, descriptions exist only as README prose, and error messages are "source validation messages" with no comparison.
- **Failure mode:** Description or message drift can't turn CI red, so R5 has no acceptance criterion.
- **Correction:**
  - Add one Go `inputSpec` table (key, type, default, nullable, description, error message) that the loader uses for errors.
  - The contract test compares it field by field with the parsed HCL `description` and `error_message`.
  - A second assertion checks that the README table contains each description verbatim.

### F7 — Improvement — 03 para 1 (export observation)
- **Evidence:** The plan offers either a recording export callback or a local stub monitor.
- **Failure mode:** Two designs, with the second much larger.
- **Correction:**
  - Have `deploy` return an ordered `map[string]pulumi.Output`, and have the entry function export it through a single `exportAll(ctx, outs)`.
  - Tests await the returned outputs after `RunErr` and assert exactly six keys and their values.
  - Drop the stub-monitor option.

### F8 — Improvement — 03 para 2 (mutation proof "in temporary copies")
- **Evidence:** Drift sensitivity is proven once, manually.
- **Failure mode:** A later change to the normalizer, such as also dropping string-literal tokens, silently weakens detection.
- **Correction:** Add a Go test that loads the real `.tf` bytes and applies in-memory mutations: a validation regex, a resource argument and an output expression. It asserts the digests change, and that a comment-only and a whitespace-only edit leave them unchanged.

### F9 — Improvement — 04 preflight (missing)
- **Evidence:** The request requires following AGENTS.md and CONTRIBUTING, and updating "any other docs" that mention the deployment. 03 names three files and gives no discovery step. The packet doesn't show whether the repo has a root `go.mod` or `go.work`, or what Go version it uses.
- **Failure mode:** Convention violations, missed doc mentions, or a nested module colliding with a workspace or toolchain policy.
- **Correction:** Add a step-0 preflight to 04:
  - Read the AGENTS.md and CONTRIBUTING files that apply.
  - Run `rg -n 'infra/digitalocean|Terraform' -g '*.md'` and record the doc set to edit.
  - Check for a root `go.mod` or `go.work` and its Go and toolchain policy, and record the result.
  - Treat unresolved conflicts as plan amendments, not silent choices.

### F10 — Improvement — 03 CI job; 04 gates
- **Evidence:** The Terraform job runs `fmt -check` and has `timeout-minutes: 10`. The Pulumi job has neither. `go mod verify` runs locally but not in CI.
- **Failure mode:** Format drift and hung jobs go unflagged, and local and CI gates diverge.
- **Correction:**
  - Add `test -z "$(gofmt -l .)"` and `go mod verify` as CI steps.
  - Set `timeout-minutes` (the Pulumi SDK download makes about 15 reasonable).
  - Mirror the same list in the 04 local gates.

### F11 — Improvement — 02 para 1 (checked Droplet ID conversion); 03 "Follow birbhomes' Go mock pattern"
- **Evidence:** The birbhomes mock returns `a.Name + "-id"`. The plan converts the Droplet ID with a checked integer parse for three consumers.
- **Failure mode:** A literal port makes every graph test fail on `"crew-id"`. Alternatively, an implementer may loosen the conversion to make tests pass.
- **Correction:**
  - The mock returns numeric IDs for Droplet, such as Terraform's `123456789`.
  - Distinct non-numeric IDs are allowed elsewhere.
  - Add one negative test: a non-numeric Droplet ID surfaces as a run error with no silent zero.
  - Also require `pulumi.WithMocks` to use the project name read from `Pulumi.yaml`. Otherwise injected `crew-digitalocean:installation` keys diverge from the real namespace.

### F12 — Improvement — Overview status; 04 gauntlet paragraph
- **Evidence:**
  - The status reads "Draft for constructive refinement." The request wants Ready when the confirmed context and panel coverage allow.
  - Panel coverage and `research/decision.md` are not in this packet.
  - 04 says "against the recorded base" and "push checkpoints," but records no base SHA and does not say whether the implementation session may push.
- **Failure mode:** The fresh session may diff against the wrong base or make an unconfirmed outward push.
- **Correction:**
  - Record `git merge-base origin/main HEAD` in 04.
  - State that the implementation session may push only to `origin/feat/pulumi-parity`, with no PR or merge.
  - Set the status to Ready only after the overview lists the seats that actually reviewed the plan. Without that evidence, it stays unverifiable here.

### F13 — Improvement — 03 README content list
- **Evidence:** The `ssh_public_key` description and the Terraform README tell operators to import an existing SSH key. The Pulumi README list omits this.
- **Failure mode:** A Pulumi operator with an existing key hits a create conflict with no documented remedy.
- **Correction:** Document `pulumi import digitalocean:index/sshKey:SshKey operator <id>` against the logical name `operator`. This is single-resource adoption, not the excluded TF-to-Pulumi migration tooling.

### F14 — Improvement — 01 numeric transport; platform CLI ingress probe
- **Evidence:** Tests inject config through `RunInfo.Config`, which bypasses the CLI YAML layer where float64 rounding happens. A JSON number from the JSON-string form looks the same in Go as an unquoted YAML number the CLI already rounded.
- **Failure mode:** "Require the lossless representations" can't be enforced. An out-of-range unquoted value is silently altered, and no CI test can catch it.
- **Correction:**
  - Accept a numeric field either as a decimal string or as a JSON number whose token is an integer literal within ±2^53.
  - Reject any other JSON number with an instruction to quote it.
  - Keep the CLI probe as recorded qualification evidence, and state that CI covers only the Go decoder boundary.
