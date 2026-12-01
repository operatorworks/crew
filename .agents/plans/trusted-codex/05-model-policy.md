# W4 — Configured Codex models and immutable native tool policy

Status: Ready after three-seat constructive refinement and recorded bounded corrections. This work supersedes the interim gpt-5.4-only implementation at307940e. The user requires retirement of5.4 and prefers the current Switchboard host adapter's configured model strings, including6.2–5.6. There is no further product-choice gate.

## Design and ownership

Keep the existing public Switchboard host adapter and separate member/application executor entrypoints. Replace model-specific qualification with a uniform trusted native tool policy. Use the documented startup-only `model_catalog_json`. Preserve every bundled model and its metadata except `tool_mode="direct"`, `apply_patch_tool_type=null`, and `experimental_supported_tools=[]`. Keep fixed native restrictions, empty built-in catalog, subagents off, read-only confinement, strict checkpoints, bounded dispatch, current authorization, private output and usage order. No provider request/response filtering, alternate model routing, synthetic metadata entries or second native protocol.

Names matching a bundled prefix or one provider namespace suffix retain that entry’s restricted metadata; only unmatched names, including current6.2 names, use native fallback metadata. Pinned source establishes fallback tool_mode=None, patch=None and experimentaltools=[]; explicit code_mode and code_mode_only pins make this Direct. The configured model string is preserved in actual provider requests, native checkpoint identity and usage. Operator/provider availability remains an operator route property, as in Switchboard.

### Shared model contract

Propose `codexRouteModelSchema` in packages/client/src/contract.ts: nonempty, already trimmed, well-formed/control-free, <=256characters and <=256UTF8bytes. Allow Switchboard route aliases including slash/colon. Do not trim or rewrite accepted names. Refuse the identifiable gpt-5.4 family, including suffixes and provider-qualified names. Do not pretend to inspect an opaque alias's provider-side mapping. Apply the same contract at account/profile loading and both Codex entrypoints; snapshot profiles before asynchronous setup. Remove the old trusted model enum. Retirement rule: reject the identifiable token at any identifier boundary with /(?:^|[^a-z0-9])(?:chat)?gpt-5\.4(?![0-9])/i, including dotted, @-qualified and whitespace-separated names. Reject chatgpt-5.4, gpt-5.4, GPT-5.4, gpt-5.4-mini, gpt-5.4o, gpt-5.4.1, openai/gpt-5.4 and x:gpt-5.4:latest. Accept5.40,5.5,5.6,6.2 and opaque aliases unchanged. Invalid or retired Codex in a live account setting fails the whole setting as existing invalid-profile behavior does; no silently skipped engine. Historical member checkpoints with a different current model still refuse identity mismatch.

Derived live profile names must fit the existing128-byte contract including role suffixes. Preserve short safe model labels; use a stable model-SHA256 label for aliases/long labels that would exceed or violate that bound. The configured model itself remains unchanged.

Use6.2-sol in active defaults and positive fixtures; retain retirement negative tests, historical accounting reads and immutable historical evidence.

Capability codex object: checkpointFormat `trusted-codex-host-v2`, existing legacy refusal/native-storage/unknown-delivery fields, `modelPolicy:"configured-host-route"`, `retiredModelFamilies:["gpt-5.4"]`, `nativeToolPolicy:"registered-application-only"`. No finite supported-model list or live-provider availability claim. Keep versioned discovery's unknown-version/additive-field handling and refuse false v1 delivery guarantees. Regenerate OpenAPI.

## Runtime catalog loader

Proposed private module src/service/codex-model-policy.ts owns the offline read, bounded parsing, transformation and immutable `{contents:string,sha256:string,policyVersion:1,nativeVersion:"0.169.0"}` value. Strings avoid mutable Buffer capability state. Cache only a successful frozen value; concurrent first reads may be independent. Do not cache an aborted or failed promise or add an availability state machine.

Run the exact pinned codexExecutable() `debug models --bundled` with an empty private temporary HOME/CODEX_HOME/TMPDIR, PATHempty, no inherited environment/credentials/configuration, closed stdin, <=5second deadline, SIGKILL on timeout/abort, and <=2MiB stdout/stderr. Disable analytics/feedback with recognized arguments. Remove the temporary directory on every exit. This is a supported offline metadata read, not an agent/model turn.

Require raw SHA256 `9e01cd50ec8c4ba6d782413d1154cb2dbe1da63e014d622631b0603bc19659d6` for the locked0.169.0 dump. Validate top-level models array, bounded unique slugs and object entries. Preserve all other metadata; canonicalize the transformed native JSON and compute the digest of the exact UTF8 string passed to each launch. Bound transformed bytes <=2MiB. Require transformed SHA256867e480d92be38bbf2662b348ace5c4700bb5eac3805b1df0e0b7371d07ea6d6 and744955UTF8bytes as well. Hash raw bytes before decoding; canonical JSON sorts object keys, preserves array order and has no insignificant whitespace. The read uses the same absolute pinned binary path as launches; errors are fixed and never embed child output. This pinned offline debug subcommand runs without agent input/credentials in a clean directory; no new agent privilege is granted by this metadata read.

No checked-in745KB data artifact or per-thread catalog file. Native pin changes require explicit requalification and updated digest. Do not equate this content pin with a cryptographic proof of executable integrity; the package lock owns that provenance.

Trusted runner loads/validates policy before begin so a missing binary or drifted catalog leaves work queued. The application entrypoint validates its strict checkpoint, snapshots instructions/declarations and obtains the immutable policy before launching. Actual code may reuse the successful module cache; no extra public policy injection API is needed.

## Exact consumed bytes: descriptor3 and sealed memory

Every application app-server launch, including settled-history verification, supplies the same catalog string on a host-only extra pipe at descriptor3. Append fixed startup config `model_catalog_json="/proc/self/fd/3"`. Use one Codex-only environment value `BIRBCREW_NATIVE_CATALOG_BYTES=<exact UTF8 length>` to select the mode and expected length. The member lane does not enable it. Native/member-launch.c gains a small bounded helper; filesystem/network and seccomp permissions stay unchanged.

After PR_SET_PDEATHSIG/getppid binding and before any blocking read or confinement setup, the launcher rejects the catalog variable on non-Codex paths, validates strictly decimal length1..2MiB and descriptor3 as FIFO or SOCK_STREAM (libuv uses a socketpair), clears O_NONBLOCK or handles EAGAIN, and rejects every other descriptor type. Copy exactly N through bounded chunks with EINTR/short-write and zero-write handling, then require EOF (an extra byte refuses). Use memfd_create(MFD_CLOEXEC|MFD_NOEXEC_SEAL), available on supported Landlock ABI4 kernels; supply old-header flag constants where needed. It implies sealing support and the executable seal. Reject empty, truncated, excessive or failed input before exec. Require memfd size N; seal WRITE/GROW/SHRINK/SEAL in addition to the implicit EXEC seal, rewind, replace descriptor3 without CLOEXEC, close originals, unset the environment value, and preserve only descriptor3 when final close_range runs for application Codex. Ordinary Codex still closes from3; existing Pi/Claude channel behavior stays intact. No catalog pathname or broader read permission is introduced.

The async Switchboard spawn seam supports PromiseLike. Keep BorrowLauncher synchronous with a private ready promise: return child/processExit/channel/ready, register that child immediately in launched before awaiting ready, and install persistent pipe error and abort/close bookkeeping before starting the write. ready writes exact UTF8 bytes, calls end and observes writable completion; late errors remain handled. Final cleanup owns every child even if the spawn promise is abandoned. processExit observes close, not an error event as proof of exit.

Wrap each application codexHostAdapter.open (original and verifier) in a10-second startup deadline covering spawn, backpressure, EOF and native initialization. Use a cancellable timer/AbortController combined with the original turn signal; clear the timer after open settles, preserving later caller cancellation without an uncancellable10-second abort. Timeout/abort kills and reaps registered children before the turn exits. Test a nonreading child and exact input without EOF as bounded timeout failures, not exit126 parse failures. Reuse the existing launcher lifecycle and fixed startup pins. No new public generic executor policy seam.

## Checkpoint and durable release

Bump inner trusted checkpoint formatVersion to2; retain the member checkpoint and outer trusted envelope formats. Bind catalog policy version, native version and exact catalog SHA into the existing canonical policyDigest together with binding, instructions, ordered application declarations and actual fixed native settings. The strict envelope need not duplicate these fields outside policyDigest. Old v1, model/policy changes, null inner state, missing storage/history and byte mismatches refuse; no fresh-session retry or migration. The same immutable catalog value is used for original and verification launches.

Retain the post-writer-stop public adapter expected-history verification. A changed history is conservatively refused before commit; do not parse private native history or silently accept appended records. Existing recovery retains completed effects and uncertainty rather than rerunning them.

Correct the buffered batch receipt boundary: Codex dispatch may authorize/read a result privately while deferring its `released` marker. Use store.dispatch(..., releaseMode:"immediate"|"deferred"="immediate"); only the backend runner selects deferred for Codex. Its existing beforeToolResults invokes store.recheckRelease. That operation checks completed persisted rows without requiring released=true, rechecks all settled call identities, argument digests, generation and current release permissions in one transaction, then mark the batch released only when all pass, immediately before adapter continuation. Pi/Claude keep their existing immediate release path. Native delivery remains unknown and acknowledged=false. Replay of an already released receipt keeps its historical released knowledge.

Before returning a checkpoint, explicitly stop/close the successful verification adapter and then run the final guard; finally remains an idempotent safety net. Preserve a primary execution failure if cleanup also fails and retain only a bounded cleanup diagnostic.

Factor the ambient native-configuration guard and run it at startup, after stopping the first writer before verifier startup, and after final verifier teardown before returning a checkpoint. A cache/config file created during the turn must prevent checkpoint commitment. This introduces no catalog file to validate or repair.

## Verification

1. Real locked binary metadata dump: clean credentials/configuration environment, raw pin, transformed size/content and exact bytes. Failure leaves queued work unclaimed. No GET/models or paid inference.
2. Launcher boundary: valid sealed descriptor is readable by real Codex; a small native fixture verifies its contents/digest, all four seals, EPERM on write, and ordinary descriptor closure. Missing/wrong descriptor type, malformed length, under/over-length, empty/truncated input and wrong engine fail126 before native execution. Exercise cancellation/early writer failure without leaked child/descriptor. Native startup rejects invalid JSON rather than ignoring policy.
3. Native catalog matrix: actual provider model equals configured string; empty and nonempty catalogs; fresh and restored sessions; registered roundtrip; forced shell/exec/wait/patch/image/plan/user-input/subagent/clock refusals; no canary effect. Include all bundled ordinary model families plus6.2-sol/astra and an opaque unbundled alias. Preserve metadata rather than making up unknown model capabilities.
4. Existing cold PostgreSQL restart, durable identity replay/uncertainty, ownership, authorization/revocation, rotation, cancellation, erasure, context bound and usage tests remain. Add deferred-batch release flags, ambient-file creation before commit, v1 checkpoint refusal, policy digest tamper, and positive configured-model coverage. Retired5.4 fails in member/trusted/profile admission before credentials, model traffic or durable claim.
5. Update all active positive Codex fixtures/defaults to6.2-sol, retaining deliberate6.1 code-mode coverage for the ordinary member lane. Preserve historical evidence and read compatibility for past usage records.
6. Run npm run build; npm run test:trusted with disposable PG; npm test; npm run test:proxy; node --test tests/service/store.test.ts; npm run test:usage:capture; npm run test:client; npm run test:memories; provider/account tests; fresh-DB npm run test:api; npm run check:openapi; git diff --check. Also run node --test tests/service/providers.test.ts tests/service/codex-subscription.test.ts and npm run test:telemetry. Local real ARM64 Linux6.17 and existing GitHub Ubuntu24.04 x86_64 native/launcher jobs must assert the same raw/transformed pins; no additional hardware matrix is required. Broader changed fixture/profile checks and remote native/client/consumer CI must pass. No paid inference.
7. Commit/push selectively with inspected tree/parent/remote SHA checks, then restart gauntlet sizing and both complete phases on the final branch. Require correctness approval and complete maintainability before merge/main push; user already authorized those actions. Update bn issue/request with actual evidence only after completion.

## Evidence and tradeoff

Disposable native startup-catalog probes pass5.6/6.1/6.2 and eleven model strings overall. Sealed descriptor startup/roundtrip/restoration passes5.6/6.1/6.2 under the existing launcher restrictions. Clean metadata dump matches the pin and creates no files. These establish planning feasibility, not production implementation or complete qualification.

Choose runtime-derived immutable bytes plus a sealed per-process descriptor over persistent private catalog files or a generated release artifact. The small launcher/stream change closes file replacement and in-place mutation ambiguity and eliminates new durable file/recovery state. Both input provenance and consumed bytes are explicit. No active users/backward compatibility or feature flags are required. No upstream Switchboard/native fork is necessary; if the production native/error/fallback qualification fails, stop rather than weakening isolation or selecting another model.


## Source audit and bounded matrix

[The native tool audit](research/native-tool-policy-audit.md) is normative for gated metadata fields, actual wire items and control ownership. It covers the four distinct tool-gating tuples of the pinned dump. Structural comparison must prove every non-policy field remains unchanged; native smoke representatives plus unmatched/qualified aliases cover lookup paths. Full durable cases run on6.2-sol; do not multiply the entire SQL recovery suite by every model. Empty application declarations still require the native model catalog on every launch. A missing/invalid catalog must never become an optional no-policy launch.

Usage keeps exact model attribution and existing prices.get behavior: known operator fixture rates produce estimates; absent/unknown prices yield attributed token rows with null estimates. Test both and never invent rates or substitute another model. Metadata dump/provider calls make zero GET/models and zero paid inference.

## Verified correctness-review corrections

Tool declarations use canonical nested JSON Schema order before reaching Switchboard; direct callers’ manifests are snapshotted for limits as well as checkpoints. Each tool has an independent execution deadline; a fresh finite batch-release budget covers final authorization and local handoff, as clarified below. Store-owned generation checks now fence every bounded local native channel write under the session lock, releasing before waiting for a model segment. This closes the interval between release admission and local handoff without a second native protocol or a provider-delivery promise. Prelaunch account authorization/subscription waits are abortable; late credential results cannot start native work. The retired-family predicate includes all identifier boundaries, and OpenAPI carries the exact retired-family array bounds.

Second correctness-round clarification: per-invocation execution budgets finish
when each call returns; never charge earlier calls for later sequential siblings.
Final batch release starts a fresh finite budget (minimum registered deadline),
which applies to permission checks and guarded local writes, not model response
waiting. A scoped batch guard exists only around adapter.continue; its signal is
used by the outbound channel, not the turn lifetime. Store-owned write fencing
rechecks release authority/arguments under the session lock immediately before
sending. Aborted backpressured writes close stdin, kill and reap the reader before
the fence releases. Snapshot all native profile wrappers before admission; hash
reserved role-suffix/hash-namespace model labels to keep profile names distinct.

Control waits also honor the same budget: an aborted pool checkout releases any
late-arriving client, and an aborted pre-write SQL operation discards its client.
Once a native write enters, the transaction retains its lock until writer cleanup
settles; only then may cancellation discard the control connection. Connection
failure signals the write and prevents entry after an asynchronous policy lookup.
A failed connection or cancellation never attests provider delivery or rollback
of already-admitted work. Authorization decisions remain point-in-time; publish
policy changes through versioned invalidation for generation serialization.

The final maintenance pass separates the application's void `beforeToolResults`
authorization hook from the driver's required `releaseBudget` signal. The native
boundary calls the Codex application entrypoint directly, without a forwarding
module. The catalog loader verifies the installed platform package's audited
version before reading metadata and publishes its success cache only after
private temporary-directory cleanup. The package lock still owns executable
provenance; this version gate is not a binary-integrity attestation.
