# Selection record

## Criteria set before proposals

1. Preserve all Terraform inputs, outputs, resource relationships, lifecycle semantics, and bootstrap behavior.
2. Keep provider credentials out of stack settings, resource inputs, outputs, and persisted state. Keep local operator state private with a credible recovery path.
3. Detect Terraform drift and exercise normal program entry points offline with actionable errors.
4. Minimize maintained layers, local tooling, and CI cost while retaining clear contracts and pinned dependencies.
5. Give operators a consistent choice of deployment paths and explicit ownership boundaries.

Hard constraints include full parity, Go Pulumi DigitalOcean, offline mock verification, fixture-only CI, provider environment credentials, no Terraform behavior changes, no new managed resources, no deployment and no migration tooling.

## Compared proposals

Scores use 1–5 on criteria 1–5 in order. Scores reflect the approaches as proposed and the independent probes in [platform evidence](platform.md).

| Seat | Approach | Scores | Hard-constraint check |
| --- | --- | --- | --- |
| Opus | Typed Go with flat config, cty byte-for-byte bootstrap and generated Terraform differential tests in CI | 4 / 5 / 5 / 2 / 4 | Flat ingress collapses explicit null into empty. The proposed bare Go CIDR parser rejects a Terraform-accepted IPv4 spelling. Both are correctable. |
| Sol | Typed Go with a structured installation config, normal entry-point mocks and static HCL drift checks | 5 / 5 / 4 / 5 / 5 | Can meet the boundary with the pinned provider, documented lossless transport and the additional parity edge checks. |
| Grok | Deeper directory, flat config and basic declaration inventory plus a fixture golden | 3 / 4 / 3 / 5 / 4 | Flat ingress and int64 image parsing narrow the contract. Inventory alone misses body changes. |

All three converged on typed standalone Go registrations and one IaC owner per installation. They differed materially in config transport and the parity oracle. Sol uses a structured input and an in-process source watch, Opus proposes a live Terraform mock differential in CI, and Grok uses a Terraform-produced golden plus a narrower source inventory. These differences affect the code boundary, the CI dependency graph and drift detection. No second design round was needed.

## Selection

Choose the structured installation object and ordinary Go SDK resource registrations in a direct sibling. The actual CLI transports nested null and empty distinctly. Flat YAML null and empty collapse. A JSON scalar object or quoted numeric fields protects exact numeric transport. Adopt Opus's Terraform delete-first semantics and targeted Terraform-side validation comparison during qualification. Adopt Grok's scope discipline on state setup and fixtures traceable to Terraform. Use normalized HCL source pins plus structured inventory and mock assertions, preserving Terraform as the explicit reference without putting Terraform execution in the Go CI job. Prefer deterministic parsed cloud-init parity over an additional production encoder dependency and byte-layout coupling.

Keep the provider versions and script scope in [platform evidence](platform.md). Use the exact same upstream gitlink. Verified plugin CheckConfig returned an empty config property map even with fixture credential env vars present. Protect the three resources and expect delete-first replacements consistently. A plan gate checks both SDK and engine semantics. The plan records provider checkpoint limits without requesting credentials or provisioning.

All three proposal responses completed with the same packet SHA-256 `8063ee9a0ee5246fd3b6577a61ab2b9fb907e375a2a1bca4abaf6f538e12b62c`. Opus reported claude-opus-5-5, Sol was requested as gpt-6.2-sol and supplied no returned model identity, and Grok reported grok-4.7. No fallback was used. Two proposals mislocated the planning directory in parts of their answers. The user's explicit `.agents/plans/pulumi-parity/` path controls.
