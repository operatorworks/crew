# Pulumi parity for DigitalOcean reference infrastructure

Status: Ready. Implementation has not started.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-applicable",
    "confirmation_digest": "45964ada2884aaa3d4b234b0732715cf822667ee43ba7d93e424f037a535fd3c",
    "confirmed_at": "2026-12-11T03:58:17Z"
  }
}
```

Matt confirmed the context in the planning request. Use no feature flag. Terraform remains a maintained deployment path and defines this feature's parity contract.

## Outcome

Add a sibling Go Pulumi deployment at `infra/digitalocean-pulumi/`. This is an additive infrastructure, verification and documentation change. Keep the Terraform files as the baseline and edit its README only for the cross-link. The Pulumi program reproduces eight core resources, two opt-in DNS records, all eleven public variable contracts, and all six public outputs.

| Outcome | Work and acceptance |
| --- | --- |
| Typed config and equivalent defaults, descriptions, sensitivity and validation | [01](01-config-and-runtime.md). The real Go entry point accepts the pinned positive and negative cases. No registration follows invalid config. |
| Equivalent deployment graph and bootstrap | [02](02-resource-graph.md). Mock fixtures prove fields, references, options, protection, cloud-init structure and each export in three DNS modes. |
| Credentials exclusively in the provider environment | [01](01-config-and-runtime.md) and [03](03-verification-ci-docs.md). Field and sentinel absence checks cover program payloads and the real plugin configuration boundary. |
| Maintained Terraform and Pulumi paths | [03](03-verification-ci-docs.md). Both jobs run fixture-only, source drift is checked, and deployment docs link both implementations. |
| Verified implementation handoff | [04](04-execution-handoff.md). A fresh session implements, runs local gates and runs the subscription review gauntlet. |

## Design and evidence

Project-scoped installation config feeds validated Go settings. Settings and the shared VM pin manifest feed deterministic cloud-init. The generated DigitalOcean SDK registers the same dependency graph and exports its results. The pinned v4.86.0 plugin wraps the exact Terraform 2.109.0 upstream gitlink. The default provider reads its own environment. Operators choose one owner per installation and keep Pulumi state and settings in private local storage. The local passphrase protects secret-marked data. The implementation does not introduce a second credential path.

Keep the Terraform mock job, and add a Go-only mock job plus a Terraform source contract check. Use Terraform fixture frames to check corresponding values during qualification. See the [research brief](research/brief.md), [selection record](research/decision.md) and [platform evidence](research/platform.md).

All three subscription seats completed both stages. Opus reported claude-opus-5-5 and Grok reported grok-4.7. Sol ran with requested model gpt-6.2-sol and the CLI supplied no returned identity. Grok's first refinement hit the runner timeout. Its bounded retry succeeded on the same packet. The final reviewed refinement packet SHA-256 is `dbe4a20b325f931cf300f0be8802be9aed0c8c81377cc37ce523bfd0c2966630`. Local refinements after that snapshot tighten lossless config, fixture gates and source evidence within the selected design. No planning blockers remain. See the [evidence index](research/evidence-index.md) and [finding dispositions](research/refinement/dispositions.md).

This plan authorizes source, tests, CI and documentation only in the implementation session. No deployment, cloud credentials, shared state, extra resources, migration, cloud backend, ESC, PR or merge. No external repository change is required.

## Gates

Resolve config decoding, provider argument conversions, state credential isolation and replacement semantics locally with the pinned toolchain. Stop before shipping if the pinned bridge cannot preserve an input, dependency, protection rule or credential boundary. The existing Terraform fixture suite passed. The Go tests and CI are implementation deliverables.

## Work order

- [01 — Go project and inputs](01-config-and-runtime.md)
- [02 — Resource graph and outputs](02-resource-graph.md)
- [03 — Verification, CI and docs](03-verification-ci-docs.md)
- [04 — Execution handoff](04-execution-handoff.md)
