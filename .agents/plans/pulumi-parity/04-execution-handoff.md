# 04 Execution handoff

Start in a fresh Codex session on `feat/pulumi-parity`. Read the [overview](00-overview.md), the work packages, and the [platform evidence](research/platform.md) before editing. Confirm the branch, a clean checkout, and the Terraform source snapshot at pin `9d6aea13f42ec101a850b5037344e893c977b6c0`. Re-read applicable AGENTS.md and contributor guidance and check root Go module/workspace policy. None applied at the planning snapshot. If Terraform or package pins changed after planning, trace the change through both implementations and refresh the parity baseline before proceeding. Keep the reference checkout read-only and the shared beans hub and other sessions untouched.

| Order | Work | Exit check |
| --- | --- | --- |
| 1 | [Go project and config](01-config-and-runtime.md), including provider pin and config ingress probes | Go dependency verification and the full config contract through the ordinary program entry point |
| 2 | [Bootstrap, resource graph and outputs](02-resource-graph.md) | Mock captures of all registered resources, options, references, and resolved exports in all DNS modes |
| 3 | [Verification, CI and docs](03-verification-ci-docs.md) | Offline Go tests, independent Terraform parity check, SHA-pinned CI and bidirectional operator documentation |

Establish the typed settings and provider signature boundaries first. Docs and test fixture writing can proceed once those contracts are fixed. Keep the program and its actual registration path as the source of mock evidence.

Run in `infra/digitalocean-pulumi`:

```sh
test -z "$(gofmt -l .)"
go mod verify
go vet -mod=readonly ./...
build_dir=$(mktemp -d)
go build -mod=readonly -o "$build_dir/crew-digitalocean" .
go test -mod=readonly -count=1 ./...
```

Run in `infra/digitalocean`:

```sh
terraform fmt -check -recursive
terraform init -backend=false -input=false -lockfile=readonly
terraform validate
python3 verify.py
```

Complete the [fixture qualification in 03](03-verification-ci-docs.md) for CLI ingress, the pinned Go program, replacement behavior and credential handling. Run `git diff --check` and check the worktree for local settings, credentials, state, binaries, or Terraform changes beyond the cross-link. Read all changed docs and confirm links resolve. Confirm fixture tests pass without DigitalOcean network access after dependency acquisition.

After the implementation is committed and the branch worktree is clean, invoke `$review-gauntlet` against `origin/main` and record the actual merge base, expected to be the source pin above. Push checkpoints only to `origin/feat/pulumi-parity`. Include only Opus, Sol `gpt-6.2-sol` and Grok subscription CLI seats. Unset `CLAUDE_CODE_OAUTH_TOKEN` for all calls and exclude all Fable and Astra models. Preserve the user's no-PR, no-merge and no-hub constraints across both gauntlet checkpoints. Supply the actual quality gates, source drift evidence and credential boundary evidence in the review packets. Complete correctness and maintainability with the verified commit and push checkpoints.

Definition of done is identical installation behavior through both independently supported IaC paths, all eleven public config contracts and six outputs, complete offline coverage, successful existing Terraform verification, documented private local operation, and a clean reviewed branch. Roll back an unshipped implementation by reverting the Pulumi change on the feature branch. Leave any future production state and resource lifecycle to approved operator procedures. No deployment, migration, adoption tooling, host qualification or cross-repo changes are in scope.
