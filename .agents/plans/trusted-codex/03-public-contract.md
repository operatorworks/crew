# W3 — Public capability contract and recovery

Current model-policy specification: [05-model-policy.md](05-model-policy.md) supersedes interim5.4-only examples and the old checkpoint/capability shape.

Historical implementation evidence is in research/implementation-deviations.md;05 is the single normative model/descriptor/checkpoint specification.

Prerequisite: implemented and qualified W1/W2. Existing change points are packages/client/src/contract.ts capabilitiesSchema, src/service/domain.ts engineTraits, src/service/integration-api.ts integrationCapabilities.trustedContext, docs/trusted-application-context.md, packages/client/openapi.json and scripts/generate-openapi.mjs. Also correct explicit removal claims in docs/usage-metering.md and the trusted-lane evidence row in docs/member-capabilities.md. Update README/integration documentation only where existing engine claims become inaccurate.

## One supported-engine declaration

Add proposed trustedContextEngineSchema in the public client contract, extracted from engineSchema for claude/codex/pi. Use its options for capability reporting and its parser for domain.trustedContext; keep other engine traits unchanged. Add a typed optional trustedContext capability in capabilitiesSchema following existing optional capability patterns. When present, it states version:1, transport:operator-configured-local-runtime, httpSubmission:false, engines from the shared schema, and codex:{checkpointFormat:trusted-codex-host-v2, legacyCheckpoints:refused-recover-and-rotate, requiresNativeState:true, toolResultDelivery:unknown, modelPolicy:configured-host-route, retiredModelFamilies:[gpt-5.4], nativeToolPolicy:registered-application-only}. Use exact literal types for these fields and test the actual integrationCapabilities object through the client schema. An absent supported-engine list provides no evidence of support. No observer submission endpoint is added.

Keep store.open/begin engine checks and add the eligibility check to submit before any new durable admission. Public capability reporting describes backend support, not configured credential readiness. Test all engine values and confirm no trusted session/request is inserted for cursor/opencode. Regenerate the OpenAPI artifact with npm run openapi; verify npm run check:openapi and client/API tests.

## Document actual guarantees

Document only registered tools, including empty catalog; built-ins/subagents disabled; private text publication; native volume and strict tagged checkpoint requirements; unsupported old checkpoints; unknown native delivery (completed/released receipts may remain acknowledged=false); cancellation and external-effect uncertainty; unchanged usage behavior and supported CodexProfile/proxy/API/subscription credential paths. Credentials belong in operator profiles, never context or persisted checkpoint state.

Recovery requires current output authorization and fresh receipt authorization for every retained operation under its original scope/version. Denial rolls back the transition: restore appropriate authority before retrying, and do not proceed to finishRotation after a denied recover. Recovery instructions must follow actual store preconditions:

1. If a request is running after cancellation/failure/checkpoint refusal, stop the worker/native activity, then call recover(key), which returns busy while leases survive. With no live lease it marks the interrupted request uncertain, holds later work, increments generation, clears checkpoint, assigns a fresh native thread and enters draining. Do not call invalidate on that already-draining generation.
2. Reconcile retained operation receipts under current output and historical receipt authority. recover(key, requestId) repeats readback without another generation advance. No recovery operation reruns handlers.
3. Call finishRotation(key) once leases drain; explicitly releaseHeld(key, id, run|cancel) in durable queue order. Start fresh work only after application authorization is current. A cancelled or uncertain request is not silently requeued.
4. A missing-checkpoint conflict with the fixed diagnostic message occurs before claim and leaves the request queued, so recover is not its remedy. If no request is running but an active session has unusable state, use invalidate(key, expectedGeneration, nextSnapshot), with a changed scope or version as required by the store, to enter draining and clear state, then finishRotation and explicitly release held work. Preserve request/receipt digest fences and reconcile effects before choosing subsequent work.

An explicit refusal is acceptable; deleting receipts or replacing missing checkpoints silently is not. Cold pending-native-call continuation is not promised. Rollback to the old service revision again refuses Codex trusted execution and requires the same operator reconciliation before retry.

Rotated Codex directories retain historical native transcripts until operator cleanup. nativeStateForDeletion enumerates all generation UUIDs while draining; erase clears database content and keeps replay fences, but does not delete private files or provider-held data. Existing owner-erasure HTTP capability applies to its documented text-member lane and must not be described as automatic trusted Codex volume deletion. No new member-deletion or automatic scope-directory cleanup is proposed.
