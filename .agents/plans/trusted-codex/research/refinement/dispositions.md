# Refinement dispositions

Historical refinement snapshot, checked against72bcd1f before implementation.
The dispositions below preserve that planning evidence; current model-policy
decisions are in[05-model-policy.md](../../05-model-policy.md) and
[decision.md](../decision.md).

## Sol

1. Accepted blocking: codexTranscript.delta appends pending without checking bytes until publish. W1 now requires combined transcript/pending byte guard per delta; W2 real provider test must fail before oversized item completes, with no commit.
2. Accepted blocking: zero application calls cannot prove native built-ins are disabled. W2 now requires explicit unsupported native tool results and no successful native canary output/action, across empty/nonempty and restored catalogs.
3. Accepted improvement: combined lost checkpoint/native volume needs durable freshness authority. W1 now checks completed requests in the same generation before Codex claim; null checkpoint in an established generation fails before native storage creation. Existing SQL fields suffice; no migration. Lower-level checkpoint:null explicitly declares fresh execution and cannot substitute for store-mediated continuation.
4. Accepted improvement: recover first requires current output and per-operation historical receipt authorization; denial rolls back. W3 now states this before recovery steps; revoked-output test restores authorized readback before recovery.

## Opus

F1 accepted existing design clarification: trusted acknowledgement requires event.delivery.kind confirmed and an answered target; member path retains behavior. W2 explicitly asserts acknowledged=false on successful real Codex round trip. Rejected implementation-mirroring fake confirmed-event test: current native adapter never produces it, so no extra public helper is justified solely for synthetic coverage; the typed branch and real unknown-delivery success assertion are the relevant proof.

F2 partly accepted: exact declared bare-name matching and real non-member tool-name test with raw call identity are now explicit. Rejected unsupported reserved-name expansion: the separate application branch never invokes member declineUserInput, native tools are disabled and dynamic tools live in application namespace. Rejecting legitimate registered names would add an unrequested restriction. The review's claim that the nonempty probe executed no call is incorrect: nonempty-catalog-probe.py asserts first.text includes catalog-result, and its three requests are call/result plus later recall; recalled none is the later recall output. Clarified W2 probe prose and preserved script/log evidence.

F3 accepted state-transition/recovery proof: admitted (trusted-context.ts:181-204) releases leases in finally and does not settle running request. W2 now verifies busy → recover → finishRotation → releaseHeld → successful fresh session with no replay. Rejected moving authorization/subscription before mkdir solely as a planning requirement: current lifecycle safely classifies failure as an interrupted request and rotates, and member behavior must remain stable. Operator profile failure may leave storage; the explicit recovery path covers it without pretending dispatch occurred.

F4 rejected a new operator error hierarchy and exhaustive code-to-recovery table: requested explicit refusals and bounded/sanitized errors suffice. Durable request/session phase selects recovery, not an invented error taxonomy. New checkpoint/FS refusal messages must not include arbitrary path/profile/credential content, as W1 already requires.

F5 accepted: W1 policyDigest inputs now enumerate versioned instructions, canonical binding/context/ordered namespaced declarations, both config arrays, builtin list, subagent and sandbox settings. Verify restored checkpoints reject a policy-digest mismatch; no test-only ability to mutate production constants is needed.

F6 accepted cold process definition: a separate Node backend process uses a new store/pool and reads checkpoint from PostgreSQL. Rejected requiring a separate process for every pure prelaunch refusal case; those checks do not depend on adapter memory.

F7 accepted explicit public shape: W3 defines literal codex checkpointFormat/legacyCheckpoints/requiresNativeState/toolResultDelivery fields and shared engine list; client parses actual integrationCapabilities. A per-engine-entry platform is unnecessary for this bounded addition.

F8 accepted retention accuracy: nativeStateForDeletion (trusted-context.ts:387-395) enumerates all trusted generation IDs; database erase does not delete native files. W2 covers old/current Codex enumeration and W3 documents operator volume cleanup. Rejected inventing an automatic member-deletion path: none was shown and existing API explicitly delegates private-volume deletion to operators. New storage namespace remains rejected, preserving the established inventory.

F9 accepted fail-rather-than-skip native CI qualification, client/generator path filters, isolated container command and public 64-KiB snapshot boundary. Existing build creates launcher and npm ci supplies locked binary; baseline tests actually ran without skips. Do not demand a 256-KiB store snapshot beyond the 64-KiB public contract. Adjust CI timeout only if actual suite completion requires it, and do not report a speed measurement from functional timing.

F10 rejected mandatory new preclaim static-profile validation layer: current runner checks ownership and native profile through the existing execution path; misconfiguration retains the same explicit recovery guarantee. No requirement promises bad operator configurations leave no claimed request. Avoid duplicate validators or expanding store admission to runtime credential policy. Profile failure/recovery tests remain useful.

## Closure review

The byte bound and durable missing-checkpoint guard materially tighten implementation boundaries, so all three seats must review the revised full plan in one focused follow-up after first-pass reports are complete. Prior reports are evidence, not approval of the revised snapshot.

## Incomplete Grok first pass and recovery

Grok first refinement exceeded the 600-second generation timeout (615.66 seconds including preflight), exit 124, no final report; metadata/raw diagnostics preserved under refinement/pass-1/grok. This is not usage exhaustion and authorizes no provider substitution. Its incomplete reasoning is not a completed review and supplies no accepted finding. The selected design was materially tightened using verified Sol/Opus findings, requiring the focused all-seat closure pass. Run all three fresh against the same revised packet; use 1800 seconds to correct the observed generation timeout. This is Grok's one retry and the others' required material-change follow-up. Completion requires a valid final constructive report from all three for that revised packet hash; a second Grok failure leaves the plan Blocked with saved artifacts.

## Focused closure — Sol

Valid final report for the revised snapshot: all eight criteria covered; No material findings. No claim of production qualification.

## Focused closure — Opus

Valid final report: No blocking findings remain. Six improvements verified and disposed as ordinary implementation/test clarifications, without another architecture change:

F1 accepted clarification already within W1's shared proxy/execution helper: both entrypoints use one private proxy wrapper and preserve proxy/subscription exclusion. W2's actual scoped-proxy trusted runner is explicit.
F2 accepted: native canary must be read-observable (e.g. echo nonce), provider function_call_output for the exact id must say unsupported/refused, and sandbox/exec errors do not count. Stop if built-in executes; never hide it with host filtering. The earlier undeclared native probe was real (script and log archived under research/verification), but it was omitted from the shared packet; no claim that reviewers inspected that omitted log. Production test remains required. A fake adapter-pending undeclared name is not a replacement for real native refusal qualification; exact pending-name guard is reviewed statically and any naturally surfaced undeclared call must fail before dispatch.
F3 accepted bounded explicit missing-checkpoint message with existing conflict code, no new hierarchy. Since this leaves work queued, docs map it to idle invalidation (changed scope/version), not running-request recover. Erase is terminal: session() refuses deleted sessions (trusted-context.ts:98), erase sets phase deleted (:403); add Codex erase→submit/begin stale assertion while retaining operator native-volume cleanup.
F4 already specified and verified: current codex.ts:203 creates thread leaf exclusively, non-recursively. Preserve this and test pre-created leaf; restore never recreates missing storage.
F5 accepted full initial CI gate before gauntlet, including required native prerequisites and path filters. Rejected mandatory partial-feature push before completing the matrix: initial complete implementation will be pushed/CI-checked before the gauntlet as the user requested; no need to create a separate release stage. During an active gauntlet do not change branch/rebase/reset/force-push; verified fix checkpoints are explicitly permitted by the gauntlet skill.
F6 accepted clarification: the valid 64-KiB store snapshot must pass a real app-server request, not just store.open. If that actual public bound fails qualification, stop and resolve it before claiming readiness.

## Focused closure — Grok

Valid final report for the same reviewed packet; no architecture change or blocking finding. Five improvement-level wiring clarifications accepted:

1. Combined-loss test is store/runner-level: current-generation completed request, SQL checkpoint null, next head remains queued, no launch; conflict maps to idle invalidate with changed scope/version. Lower native helper still treats null/no directory as explicitly fresh. This is already the intended W1 split and is now explicit in W2.
2. Context rotation uses invalidate with a changed scope/version while a handler is blocked, then verifies stale release/commit fail and the next generation sees new context. recover is the separate interrupted-request classification and does not replace the snapshot.
3. Receipt replay precedes recovery: live claim completes/releases → same identity/args dispatch again with handler count one → deny commit → restore read authority → recover → inspect completed/released/unacknowledged receipt. Orphan uncertainty is a separate claim.
4. Assert trusted continuation effect/delivery kinds are unknown as a meaningful boundary-payload check, alongside actual native/store success assertions. Reuse a dedicated continuation factory with the exact pending target and inspect that production wiring uses it; do not weaken this to the receipt acknowledgement bit alone.
5. Cold child reuses the same operator stateDir and loads its checkpoint from PostgreSQL through a fresh pool. Build native open arguments and policy digest from one application policy value. Existing trusted_generations and nativeStateForDeletion already preserve all generation UUIDs; review packet omitted that existing function/table, so no new history column or migration is needed.

All three final refinement seats completed for packet SHA256 4107212eb2fc7cb06a966261f4f6d3cce4a537a3cf9cbdfde978f8bfda3f89fa. Sol reports No material findings; Opus reports No blocking findings; Grok reports remaining improvements only. All material corrections have evidence-backed dispositions; no unresolved blocking product/design decision remains. These ordinary final wording/test-sequencing clarifications do not change the reviewed ownership, interfaces, invariants or architecture and require no further review loop.
