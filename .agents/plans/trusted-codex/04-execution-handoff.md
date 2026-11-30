# Execution handoff

Read 00 through 03, then research/decision.md for design rationale. Source baseline is 72bcd1f; preserve unrelated untracked older plans. The current branch is codex/trusted-codex. No production implementation has occurred at planning time.

## Ordered work

1. Finish planning seats/refinement, resolve blockers and mark Ready. Check source HEAD and context digest still match.
2. W1: add typed application entrypoint and checkpoint policy in codex.ts; trusted-codex.ts maps bounded native input. Add trusted native config pins and conservative continuations while preserving launcher/transcript order.
3. W1 integration: route Codex through trusted-native.ts/trusted-runner.ts; preserve store ownership, private output and usage order.
4. W2: real native catalog/checkpoint tests, Codex native/runner matrix, revocation/cancellation/rotation/recovery cases; run relevant focused gates before expanding.
5. W3: shared supported-engine declaration, capability/client/OpenAPI and documentation; add submit eligibility gate; run all required W2 commands once changes settle.
6. Inspect diff and stage only this plan and requested source/tests/docs. Commit and push explicit branch after preflight; create/attach a reviewable PR if appropriate and require initial native/client CI to pass before starting the gauntlet. Existing origin is canonical operatorworks/crew (old mattsp1290/crew redirected and confused bn; local remote was corrected). Auth has repo/workflow scopes and ADMIN permission.
7. Run review-gauntlet with artifacts outside repository: fresh Opus sizing, planned independent CLI correctness panel, verified fixes and exact commit/push checkpoint; then fresh maintainability packet for the full revised branch, verified fixes/checkpoint. Both phases run even when correctness is clean. Repeat with the existing planned seats as required until correctness approves; a failure/missing seat or failed gate is not approval. No empty commits.
8. Require the recorded user answer accepting the final model scope before merge or request fulfillment. After that answer, green required CI and completed gauntlet/approval, merge to main and push as authorized. Prefer a reviewable PR if appropriate; attach any created PR. Verify origin/main SHA and clean local main, then update/close crew-3v97 and fulfill crew-r-gzqm through bn using actual commit, PR and test evidence. Do not manually commit hub files.

Implementation changes may run sequentially in one checkout; source authority and shared codex.ts must have one writer. Use a clean isolated worktree if unrelated files would fail gauntlet readiness. Do not switch/rebase/reset/force-push during an active gauntlet.

## Definition of done

All eight request criteria have concrete tested/documented coverage; no unreviewed native protocol duplication, authority expansion or credentials in persisted payloads; empty/nonempty catalogs strictly qualified; old checkpoint recovery explicit; Claude/Pi/member regressions pass; correct public capabilities and generated spec; all required independent planning/refinement and both gauntlet phases complete; first-phase correctness approval obtained; final model scope confirmed by the user; commits pushed and main merged/pushed with remote verification; tracker evidence reconciled. No required work remains.

Deferred: live provider acceptance, deployment/provisioning, positive provider-delivery qualification beyond current Switchboard evidence, automatic external-effect reconciliation and a general plugin platform. None is required by this bounded backend request.
