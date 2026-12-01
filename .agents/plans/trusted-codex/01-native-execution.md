# W1 — Native execution and durable authority

Current model-policy specification: [05-model-policy.md](05-model-policy.md) supersedes interim5.4-only examples and the old checkpoint/capability shape.

Historical implementation evidence is in research/implementation-deviations.md;05 is the single normative model/descriptor/checkpoint specification.

Prerequisite: Ready plan; locked dependencies and native launcher built. Existing paths: src/service/codex.ts, trusted-native.ts, trusted-native-types.ts, trusted-runner.ts, trusted-context.ts. The final native boundary calls runCodexApplicationTurn directly; no forwarding-only Codex bridge is needed.

## Interfaces before logic

Keep the runCodexTurn/CodexProfile interface shape for member callers; shared route-model validation now retires5.4 as specified in05. Add proposed CodexApplicationInput and runCodexApplicationTurn in codex.ts. Derive common fields from the existing member input; application input requires context, binding, declarations, dispatch and checkpoint, and exposes no onText or fixture hold. Add a private discriminated execution union with lane member or trusted-application. Both entrypoints call one private proxy transport wrapper, preserving the existing proxy/subscription exclusion and finally-close. Shared internal proxy/execution helpers consume that union; lane selection fixes all native policy and cannot be selected by model output.

Build a bounded TrustedDriverInput in trusted-native.ts and call the application entrypoint directly. Its required releaseBudget is distinct from the application authorization hook. Preserve the exact adapter target.nativeToolCallId, tool name, original arguments and signal. This is backend code, never observer-provided authority. Keep native protocol, credential routes and process lifetime in codex.ts, with the vendored codexHostAdapter as the single protocol owner.

## Policy and native lifecycle

Trusted adapter open always receives declarations mapped from name/description/inputSchema, including an explicit empty array; builtInTools:[]; subagents:off; read-only sandbox; trusted context in fixed instructions. Append proposed codexTrustedConfigArgs to borrowLauncher only on the application lane: the fixed trusted restriction set and05’s immutable startup catalog, including explicit code_mode_only=false. Preserve codexPinnedConfigArgs, member built-ins and request_user_input decline behavior. No arbitrary launch arguments become observer inputs.

Enforce the 65,536-byte combined transcript plus pending-item bound before accepting each delta, not only at item completion. Preserve transcript event ordering and fail promptly even if a provider never completes the oversized item. Reuse current private directory checks, ambient configuration refusal, profile authorization, proxy/API/subscription route logic, bounded transcript sequencing and finally teardown. Keep existing codex storage paths; do not duplicate confinement or add a second transcript protocol. Trusted requests never pass a text observer callback. Existing native tool/schema and trusted store limits still apply.

Validate a pending set's declared names before releasing any application calls. Reject unexpected approvals and undeclared interactions, with zero handler calls for those interactions. Dispatch sequentially through the supplied bounded callback and allow store failures to abort the turn. Construct trusted continuations with native text result and effect:{kind:unknown}, delivery:{kind:unknown}; do not reuse the member helper's known-none effect assertion. Correlate delivery to answered targets; call the durable acknowledgement callback only for positively confirmed delivery. Current pin emits unknown, so acknowledged stays false. A successful model response never upgrades that knowledge.

## Checkpoints

Add a strict tagged application checkpoint in codex.ts, conceptually {kind:trusted-codex-host, formatVersion:2, policyDigest, native:CodexCheckpoint}. These entrypoints exist at307940e; revise the inner checkpoint to v2 as05 specifies. Derive its native validator from the existing checkpointSchema and require non-null fingerprint. Compute policyDigest canonically from trusted binding, context, ordered declarations mapped to namespace application, a versioned trusted instruction preamble, codexPinnedConfigArgs, codexTrustedConfigArgs, builtInTools:[], subagents:off, and sandbox:read-only, plus native catalog policy version/native version/exact catalog SHA. Build this digest and the adapter open arguments from the same application policy value, including the exact instruction string. These fixed constants describe native restrictions, not host-selectable flags. Do not serialize callbacks, credentials, route resolution or arbitrary launch configuration.

The existing trusted-native outer envelope still binds engine/thread/binding/context/full bounded manifest. On restore require both envelopes, identity/model match, original session ID and expected history. Reject a member-shaped or pre-adapter checkpoint, missing private volume, changed catalog/context/binding/model, null fingerprint or history mismatch. Before claiming a Codex request, store.begin must derive established-session status from completed trusted_requests in the same generation. If a current-generation completed request exists but checkpoint is null, throw conflict with the fixed diagnostic message Trusted Codex checkpoint is missing for an established generation before marking the queue head running or touching native storage. This catches combined checkpoint/volume loss without a new schema column. A direct lower-level native caller uses checkpoint:null as an explicit fresh-session declaration; continuation callers must supply the checkpoint. A null checkpoint against an existing native directory fails explicitly; no recursive replacement and no fallback open without resume. Native storage errors must be bounded and must not embed arbitrary profile content.

Rotation uses the store-minted new native thread UUID and null checkpoint. The store fences stale releases, acknowledgements and publication. Failed native execution does not overwrite the committed checkpoint; advanced history against the old fingerprint requires recovery/rotation.

## Store integration and repeated identities

Remove both Codex refusal branches only after the native entrypoint exists. Route all three engines explicitly after existing common validation. Keep profile owner/member checks, admitted leases, usage write-before-commit and private result publication. TrustedContextStore retains dispatch validation, fresh authorization, operation IDs, handler execution, completed-result replay, uncertainty, limits and release.

Retain the common native wrapper's duplicate returned-identity refusal. Do not cache results in the native driver or retry a native pending callback after process loss. If native continuation cannot be restored, fail the turn and use the store's explicit uncertain recovery classification. Completed persisted-result reuse remains the store.dispatch contract: the exact same persisted identity under the same live claim rechecks authorization and returns the completed receipt without executing again; an orphaned admission reports uncertainty. Prove this with a Codex-owned claim and real persisted identities, while retaining Claude/Pi behavior.

The native app-server can refuse an undeclared call before the adapter emits a pending call; a harmless final reply containing the refusal is acceptable when there are zero handler calls and receipts. Do not require a whole-turn exception when the native router already denied the invocation. Application pending calls still require exact declared name matching; never strip arbitrary namespace prefixes.

No SQL migration is expected. Reuse existing request idempotency and recovery. Do not auto-retry uncertain handlers. Cancellation reaps the native process through existing cleanup but makes no claim about remote effects.

Gate: npm run build; focused real trusted Codex tests; existing Codex qualification, member proxy and usage capture regressions. Full required checks are in W2.
