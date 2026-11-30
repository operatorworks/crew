# Selected revised design

Source307940e on codex/trusted-codex; user scope changed after the earlier plan/implementation, so selection was reopened. The user requires5.4 retirement and prefers the current Switchboard configured Codex model set (6.2–5.6 included). Original application context remains user-confirmed: no active users/backcompat, no feature flags. Earlier scope-specific proposals/refinement/gauntlet are superseded; historical source safety evidence remains useful, not approval for the new scope.

## Criteria declared before proposals

Hard constraints: modern configured model support and5.4 retirement; registered-only invocable catalog; durable authorization/receipts/generation/privacy/checkpoint safety; one maintained public native adapter; no silent model fallback/provider filtering/API billing or observer authority. Score1–5: supported seams/evidence, clear ownership/types, smallest runtime/deployment mechanism, configured model coverage without fake metadata/stale enums, and concrete bounds/recovery/native verification.

## Independent proposals and comparison

| Candidate | Seams | Ownership | Simplicity | Models | Verification | Result |
|---|---:|---:|---:|---:|---:|---|
| Opus initial: runtime-derived pinned catalog in each private home |5|4|4|3|4|20; reject writable per-thread catalog and narrow regex, keep offline derivation/pin |
| Sol: generated packaged artifact plus persistent file and sealed launcher descriptor |5|5|2|5|5|22; retain immutable-consumed-bytes and global retirement, reject extra release/durable file state |
| Grok: runtime catalog/file, synthesize absent model entry |3|4|3|2|3|15; retain configured-route ownership, reject invented metadata, narrow128char regex and member-retirement omission |
| Opus bounded alternative: runtime-derived immutable policy and sealed descriptor, no catalog file/artifact |5|5|5|5|4|24; selected with refinements below |

All three independent revised proposals completed through their subscription CLIs and were read end-to-end. They converged on model_catalog_json as the supported mechanism; do not claim three fundamental mechanisms. One bounded divergence asked for a viable lifecycle without persistent catalog or release artifact, not a contrived alternative. The result removes durable state while preserving Sol's immutable delivery guarantee. Final source does not combine incompatible runtime/build artifact architectures.

## Adopted refinements and rejections

Choose the bounded Opus lifecycle as base. Loader owns bounded clean-env offline read/pinned source metadata and immutable string; shared public route-model schema owns new model admission; executor owns snapshot/checkpoint and launch; existing C launcher owns bounded exact-length stream to sealed memfd; trusted store owns authorization, deferred/atomic batch release and receipts. No new file namespace, release artifact, generic session-policy API or dependency fork.

Use actual Switchboard route semantics, allowing aliases/slashes and rejecting surrounding whitespace rather than trimming silently. Bound256UTF8bytes for Crew usage attribution. Reject identifiable5.4 family in account/member/trusted paths, retain historical reads. Unknown names keep native fallback metadata; pinned source proves no patch/experimental tool metadata and optional tool_mode. Explicit code_mode_only=false plus existing code_mode=false makes fallback Direct. Do not fabricate a partial/full model entry or copy another model's context limits.

Use immutable strings instead of test-only mutation hooks/private mutable Buffers/brands and per-launch rehash APIs. One expected-byte-count environment field selects the Codex-only descriptor mode; do not create an independently inconsistent enable/length pair. Parent-death binding precedes reads; exact length and all four seals precede exec. Every application launch uses the same snapshot, including history verification. The caller registers the child in launched before awaiting ready; final teardown kills and reaps it on write failure, abort or abandonment. No filesystem/network permission broadening.

Bind catalog policy/native version/exact SHA to existing policyDigest in strict inner checkpointv2; avoid redundant duplicate snapshot/digest fields and new error-code taxonomy. Keep normal member checkpoint format. Cache only successful immutable policy values; do not memoize failed/aborted promises or add a process-wide availability state machine. Public engine capabilities describe implemented support, not credential/runtime readiness, as before; policy-loading failure refuses before claim. No eager global catalog load needed for unrelated engines.

Native sealed-catalog startup and matching restore are measured for5.6/6.1/6.2. A plain startup-catalog probe passes11 configured profiles. Raw clean-env dump pin is9e01cd50ec8c4ba6d782413d1154cb2dbe1da63e014d622631b0603bc19659d6,745260bytes, no files. Full production loader, negative descriptor cases, empty/native/alias matrix and cross-architecture CI remain required. No personal account, paid inference or provider-side metadata/config was changed.

## Existing review corrections retained

All307940e safety fixes remain. Add the supported partial-review corrections: a Codex buffered result's released marker is deferred until all batch release checks pass transactionally; ambient native configuration is checked after writers stop before checkpoint return/verification. Conservative refusal of changed history remains intentional, avoiding private native history parsing or silent acceptance. Known invalid profile/model/catalog failures should refuse before claim where validated at the host boundary. A claimed native failure still uses explicit conservative recovery; no new retry protocol is introduced.

## Closure

The user supplied the model decision; no further product approval is pending. All three fresh constructive refinements completed on snapshot a3f88b450e0ff2f81c2afadaf5c1bc42e391547c367239961321e839c4a933c5. Bounded decisions were clarified and source-audited without changing the architecture; see research/refinement/model-policy-dispositions.md. Plan Ready. If a material architecture correction remains, one focused follow-up to all3; otherwise Ready then implement05, full gates, fresh gauntlet sizing/both phases, correctness approval and authorized merge/main push. Current full artifacts: ~/.codex/artifacts/crew-trusted-codex-01a22df7/model-scope-replan. Initial source-proposal prompt SHA2569be5f172ec09370caf91e4e50845878afad199a1bc8ab574079d3750f980076e. Current selected refinement hash recorded with its immutable packet on launch.
