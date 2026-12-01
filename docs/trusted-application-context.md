# Trusted application context and registered tools

Implemented by Forg, an AI agent, for request `birbcrew-r-sab0`.

This is a **backend-only integration seam**, not a new observer endpoint or a
plugin system. A trusted application authenticates its user, chooses the exact
scope/context version, registers executable handlers at deployment time, and
provides a fresh authorization callback. Never derive any of those permissions
from a prompt, AG-UI `context`, forwarded properties, or client-selected labels.
The existing observer gateway continues to reject those inputs.

## What is supported

- A bounded snapshot (64 KiB UTF-8), one opaque scope and version, and at most
  eight registered tools per application. Tool schemas are explicit JSON object
  schemas with `additionalProperties: false`; argument/result limits and a
  deadline are mandatory. Unregistered tools and missing authorization deny.
- Claude, Pi, and the Switchboard-backed Codex adapter expose only the registered catalog.
  Native built-ins remain disabled, including when the catalog is empty. All three engines use the isolated
  launcher. Pi's SDK runs in a confined worker with no network; the backend
  process still runs each registered tool handler and the model request (see
  [native confinement](verification.md#native-confinement)).
  Codex uses app-server dynamic tools in the `application` namespace. It disables
  native shell, image, plan, user-input, web, plugin, and subagent capabilities.
  A native unsupported-tool refusal may finish as a harmless reply without
  invoking an application handler.
- Native checkpoints bind engine, owner/conversation scope, version, generation,
  context and tool manifest. Rotation creates a fresh engine-native session;
  old transcripts are **not** summarized into the new context. Cold restoration
  requires the matching checkpoint and, for Claude/Codex, the private volume.
  Missing/mismatched restoration fails; it does not silently create a replacement.
- One PostgreSQL-backed queue keeps the logical conversation and request IDs
  stable across generations. This is an alternative execution lane for a
  conversation with **no legacy member turns**, not a second lane alongside the
  old Temporal `submitTurn` workflow. Legacy turn admission rejects conversations
  attached to this seam. Do not start that workflow for a trusted conversation.
- This initial lane is bounded to 1,024 accepted requests per conversation,
  16 tool calls per request, a 170-second native turn deadline, 4 MiB checkpoints
  and 64 KiB final replies.
  It does not implement the separate unlimited-conversation/rollover request.

Authorization
decisions are point-in-time. Publish a new context version with `invalidate` when
a policy change must fence already-admitted work. The generation lock serializes
those changes; it does not make independent external policy lookups one atomic
transaction or retract traffic already authorized for a continuation.

## Backend integration

Import `TrustedContextStore` and `RegisteredTool` from
`src/service/trusted-context.ts`, and `runTrustedRequest` from
`src/service/trusted-runner.ts`. First run `MemberStore.migrate()`. Create a
member and open a conversation through the existing store. The backend must
supply its own authenticated owner ID; these internal APIs are not authenticators.

Construct one `TrustedApplication`:

```ts
const application = {
  id: "my-app-tools-v1", // change when handlers or policy contract change
  tools: [readContext, recordEffect], // RegisteredTool objects, fixed trusted code
  async authorize(input) {
    // Check the CURRENT application policy, not a captured startup permission.
    // input: ownerId, conversationId, scope, version, phase, requestId,
    // toolName, and bounded validated arguments for dispatch/release.
    return policy.permits(input); // only literal true permits
  },
};
const trusted = new TrustedContextStore(pool, application);
await trusted.open(key, {scope: "opaque-scope-A", version: "revision-1", text: snapshot});
await trusted.submit(key, requestId, prompt);
await runTrustedRequest(trusted, key, nativeProfile, abortSignal);
const result = await trusted.result(key, requestId);
```

`nativeProfile` is `{engine: "pi" | "claude" | "codex", profile: ...}` using the
existing native profile options, including the proxy profiles from PR #29.
Claude and Codex owner and member
identities must match the database conversation.
The runner does not forward speculative text to observers: it buffers output,
rechecks authorization and generation at commit, then returns only a request ID.
`result()` checks current output authorization again before returning a reply.

Read `GET /v1/capabilities` before selecting an engine. Use `trustedContext.engines`
only after confirming `trustedContext.version === 1`; other versions are opaque.
TypeScript consumers can narrow the opaque future-version union with the exported
schema before reading v1 fields:

```ts
import { trustedContextCapabilityV1Schema } from "@birbcrew/client/contract";
const capabilities = await client.capabilities();
const parsed = trustedContextCapabilityV1Schema.safeParse(capabilities.trustedContext);
const supportsCodex = parsed.success && parsed.data.engines.includes("codex");
```
 `trustedContext.engines`
lists the supported engines. Its `codex` object describes the
`trusted-codex-host-v2` checkpoint format, required native storage, legacy
checkpoint refusal, and unknown tool-result delivery. The same declaration
controls backend admission. Cursor and OpenCode cannot open a trusted session.
An absent engine list does not establish support. Profiles and credentials
still require operator configuration.

Codex accepts the configured model routes supported by the Switchboard host adapter,
including 6.2–5.6 names and provider aliases. It preserves the model string in requests,
checkpoints and usage; provider availability depends on the operator's route. The
identifiable `gpt-5.4` family is retired in both member and trusted profiles. An invalid
or retired model refuses before credentials or queued-work claims. There is no model fallback.

Each trusted native launch consumes a pinned model catalog through a sealed, non-executable
memory descriptor. Crew preserves model metadata while disabling native code mode, patching
and experimental tools. Fixed startup restrictions leave only registered application tools.
The same policy applies to restored sessions and binds the v2 checkpoint. Capability discovery
reports `configured-host-route`, the retired family, and `registered-application-only`;
it does not enumerate models or query providers. Native pin changes require requalification.
Old trusted v1 checkpoints require recovery and rotation.

Codex uses the existing `CodexProfile`: scoped proxy transport, approved API
credentials, or the approved subscription resolver. Proxy transport and a
subscription cannot be combined. These credentials remain in the operator
profile, native environment, and route resolver.

The runner meters each request in the [usage ledger](usage-metering.md#the-trusted-context-lane):
one row of token counts and the model, written after the native turn returns and before
the reply commits, priced from the table named by `BIRBCREW_USAGE_PRICES_PATH` in the
backend's process unless a table is passed as `runTrustedRequest`'s fifth argument. The
row holds no context, prompt, reply or tool data. The owner reads it through `/v1/usage`
as `lane: "trusted"`, and its tokens count toward the member's daily budget, which does
not refuse trusted requests. A malformed table makes `runTrustedRequest` throw before it
claims a request; to fail at startup instead, read the table once and pass it:

```ts
import { operatorPrices } from "./src/service/usage-prices.ts";
const prices = operatorPrices(); // throws, naming the setting, on a malformed table
await runTrustedRequest(trusted, key, nativeProfile, abortSignal, prices);
```

Each registered tool supplies:

- `name`, `description`, `inputSchema`, `kind: "read" | "effect"`;
- `maxArgumentBytes` (1..16,384), `maxResultBytes` (1..65,536),
  `deadlineMs` (1..30,000);
- `execute({args, operationId, signal, authority})`, returning bounded JSON.

Use the service-generated `operationId` for application idempotency, not an ID
chosen by a model. Effects must honor `signal` and use an application-side receipt
or idempotency transaction. The fixture tests register `read_context` and
`record_effect` (native fixtures use compatible fixture tool names). This is not
a general exactly-once guarantee for arbitrary external services.

Tool schemas/handlers are snapshotted at registration. Changing the deployment ID
or manifest against an existing session fails closed; migrate/reconcile such a
session deliberately rather than hot-mutating its capabilities.

For Codex, `deadlineMs` bounds each individual tool invocation. Sequential sibling
calls keep independent budgets. Once the batch is complete, final release checks
start a separate budget equal to the shortest registered deadline in that batch.
That budget also covers the local handoff under the generation lock. The native
write has an additional ten-second ceiling. Every application authorization
lookup also retains its five-second ceiling and fails closed on timeout; a
longer tool budget does not extend that policy limit. Waiting for the following model
response uses the turn deadline. Outbound native protocol writes retain the batch
guard until the next segment settles; a late protocol fault can end the turn
conservatively. Normal undeclared model tools are refused by the native router.
Cancellation on a live control connection closes stdin and reaps the native
reader before releasing the lock. Connection loss can release that lock first;
the worker stops the reader when it observes the loss. A committed invalidation
does not attest that an earlier reader has stopped. Delivery remains unknown
for an already-entered handoff.


## Invalidation and one serialization order

1. `invalidate(key, expectedGeneration, nextSnapshot, cancelCallback)` commits the
   next generation and a **draining** barrier before calling `cancelCallback`.
   Cancellation callback failure does not undo that fence. Native lease polling
   also observes the fence, so notification is not the security boundary.
2. Dispatch, result release, acknowledgement, checkpoint commit and output reads
   check durable current generation. Queued old-generation requests become held.
   Concurrent accepted submissions during draining are also held, retaining their
   original durable positions and request IDs.
3. `finishRotation(key)` returns `busy` while an old SDK/effect lease survives.
   After leases drain it explicitly classifies the old running request cancelled
   and unresolved effect admissions uncertain. It then activates the new native
   generation. It never starts an independent replacement conversation.
4. Inspect held work and call `releaseHeld(key, requestId, "run" | "cancel")`.
   Running rechecks application authorization. A held earlier request blocks all
   later work even if a later request has been released. No accepted item is
   silently dropped, reordered or run concurrently with an earlier turn.

Native/effect leases use dedicated PostgreSQL connections, not slots in the
control/query pool needed to invalidate them. Bound worker concurrency and budget
PostgreSQL connections accordingly (up to two lease connections per active tool
turn, in addition to the ordinary query pool).

A noncooperative application callback cannot be forcibly killed by JavaScript.
The caller's deadline still fails promptly, while its dedicated lease remains
held until that callback settles. Rotation stays busy. If the worker/database
connection dies, the barrier can proceed only by **classifying uncertainty**;
that is not proof a remote effect was rolled back. Reconcile receipts with the
application before deciding what subsequent work is safe.

## Crashes, receipts and acknowledgements

Effect admission, observed outcome, result release and native acknowledgement are
separate durable fields. `released` records successful authorization to make a
completed result available to the native continuation. It is an authorization
record, not proof of a completed pipe write or provider receipt. Later cancellation
or rotation can prevent the write after that authorization; retain the historical
`released: true` record and treat native delivery as unknown. A duplicate native call with different arguments
conflicts. A completed duplicate can return its stored receipt after fresh
authorization, without invoking the handler again. An orphaned admission returns
explicit uncertainty, never an automatic retry of the effect.

After a worker disappears, call `recover(key)`. A live lease makes it busy. With
no live lease it classifies the interrupted request as uncertain, returns receipt
operation IDs/outcomes/result-release/acknowledgement status, and holds later queued work behind
a generation barrier. Finish that barrier and explicitly release or cancel held
requests. Recovery never calls an effect handler. If its acknowledgement is lost,
`recover(key, requestId)` reconstructs the persisted uncertain outcome and receipt
status without advancing the generation again. The same explicit request lookup
works after context rotation has marked that interrupted request `cancelled`:
request cancellation does not imply its effect was rolled back. Receipt outcomes
remain `completed` when known, or `uncertain` when admitted without a recorded
outcome. Readback never re-executes a tool or revives a cancelled request.

Recovery requires current `output` permission and a fresh `receipt` authorization
for **each original operation**. The policy input contains the historical `scope`
and `version`, `requestId`, `toolName` and `operationId`. Implement this phase
explicitly; permission to the replacement scope alone is not permission to an old
operation. A denial fails the entire readback. Only operation ID, tool name,
outcome, `released` and `acknowledged` are returned: no historical context,
arguments, result body or reply. These authority identifiers are erased by
`erase()`. Migration 15 can backfill still-current operations, but pre-upgrade
rotated records have no provable historical scope and fail closed with `denied`.
Applications must reconcile those legacy records through their existing domain
receipts rather than guess authority from the current context.

`acknowledged` means the native SDK/adapter confirmed the correctly paired tool
result. It is **not** proof of remote provider durability, user delivery or an
external effect's exactly-once execution. Claude parallel pending application
calls are deliberately unsupported and fail explicitly.

The pinned Switchboard Codex adapter reports delivery as `unknown`, including
after successful tool round trips. Codex receipts therefore retain
`acknowledged: false` even when their effect is completed and their result is
released. Codex continuations report unknown effect and delivery knowledge.
The trusted store's receipt remains the record of the application's observed
effect. Reconcile it by `operationId` rather than rerunning the handler.

## Recover a refused or missing Codex checkpoint

Codex checkpoints bind the trusted context and catalog to fixed native policy,
owner, member, model, native session, and a segment-end history fingerprint.
Before returning a trusted checkpoint, Crew stops the turn writer and verifies
its settled history through the public adapter’s expected-history resume check.
That verification does not run the model. Cold continuation requires the matching checkpoint and the same private
`stateDir`. Legacy pre-adapter checkpoints, altered policy or identity, missing
native history, and changed history fail explicitly. No replacement session
opens automatically. The lower-level native helper treats `checkpoint: null`
as an explicit fresh-session request; backend continuation uses the store.

Recovery requires current output authorization and historical receipt
authorization for every retained operation. A denial rolls back the recovery
transition. Restore the appropriate authority before retrying.

1. If a request is still running after failure or cancellation, stop its worker
   and call `recover(key)`. Surviving native or effect leases return `busy`.
   Recovery classifies the interrupted request as uncertain, holds later work,
   clears the checkpoint, and enters a new draining generation.
2. Reconcile its receipts. `recover(key, requestId)` repeats authorized readback
   without advancing the generation again.
3. Call `finishRotation(key)` after leases drain. Explicitly release or cancel
   held requests with `releaseHeld`, preserving durable order. The next request
   opens a fresh native session.

If `begin` reports "Trusted Codex checkpoint is missing for an established
generation", it has left the next request queued. This also detects simultaneous
checkpoint and private-volume loss. Use the idle-session path directly:
`invalidate(key, expectedGeneration, nextSnapshot)` with a changed
scope or version, then `finishRotation` and `releaseHeld`. This idle-session
path also applies to other unusable state when the session is active and no
request is running. If a request is running, use `recover` as described above.
Do not call `invalidate` on a generation already draining after recovery.
`recover(key)` may return older
uncertain/cancelled request receipts (and require their authorization); that
historical readback does not advance the generation. Do not delete receipt or request
fences, substitute an old checkpoint over newer native history, or requeue an
uncertain effect automatically.

## Retention and deletion contract

Credentials belong in the proxy resolver/profile, never snapshot text, prompts,
arguments or tool results. The application is responsible for excluding them;
this service cannot reliably identify every possible secret in arbitrary text.
Codex rechecks current generation and release permission for every result after
all tools in a native batch settle, before sending the batch to the model. A
later tool cannot revoke an earlier result and still have that result sent.

No credential callback/value is serialized by the trusted-context integration.

The trusted lane stores snapshots, pending prompts, current checkpoints and
receipted tool results in PostgreSQL. Completed/cancelled prompts are cleared;
completed replies and effect receipts remain until explicit erasure. Native
Claude/Codex transcripts remain in private volumes; Pi history is in its bounded
checkpoint. Old generation locations are retained as opaque identifiers for
operator cleanup. Context versions and scope IDs should be opaque, not content.

To erase an active session, invalidate first. If recovery has already entered
draining, continue from that state without another invalidation. Stop the
worker/native processes and use
`nativeStateForDeletion(key)` while draining to obtain the exact member and native
thread IDs. `erase(key)` requires the drain lease and clears database snapshot,
checkpoint, prompt, reply, tool-result and legacy note contents. It leaves a
non-reusable deleted session and minimal request/receipt digests as replay
fences. It leaves the requests' usage ledger rows, which hold counts and a model
name. A late callback cannot resurrect erased results. Separately remove the
listed native directories from the configured private volume after confirming
process termination. Erasure of backups, WAL, logs and provider-held data follows
the deployment's retention policy; a SQL update is not physical media erasure.

If wrapping `runTrustedRequest` in Temporal, pass **only the authenticated key**
into the activity and return only the request ID. Load context/profile and invoke
tools inside the activity. Do not put snapshots, checkpoints, credentials or
results into workflow arguments, activity outputs, exceptions or logs. Existing
Temporal history cannot be selectively erased by this API; configure namespace
retention and an approved history-deletion process separately. This PR does not
rewrite the legacy workflow or prove a full Temporal-server replacement.

## Validate without personal credentials or paid inference

Requires Linux with Landlock ABI 4+, Node **24.22.3**, a C compiler and a disposable
PostgreSQL 17 database. CI uses Ubuntu 24.04 and exercises the actual locked SDKs
against scripted local providers, not paid models.

```sh
npm ci
npm run build
# Point this ONLY at a disposable database. Tests migrate and write fixture data.
export BIRBCREW_TEST_DATABASE_URL=postgresql://birbcrew:fixture-only@127.0.0.1:55432/trusted_context_test
npm run test:trusted
node --test tests/service/store.test.ts
npm run test:proxy
```

Example disposable database (in a separate terminal):

```sh
docker run --rm --name birbcrew-trusted-pg \
  -e POSTGRES_USER=birbcrew -e POSTGRES_PASSWORD=fixture-only \
  -e POSTGRES_DB=trusted_context_test \
  -p 127.0.0.1:55432:5432 postgres:17
```

`trusted-context.test.ts` covers real PostgreSQL races, actual SIGKILL around a
committed fixture effect, lease disconnects, late settlement after erasure,
rotation/order preservation and registry immutability. Native tests cover the
Pi, Claude, and Codex tool catalogs, result correlation, cold restore and fresh-scope
rotation. Codex tests also force undeclared and native calls, inspect their
explicit refusals, bound unfinished reply streaming, and exercise checkpoint
loss, a separate backend process, revoked authorization, cancellation, and
lost acknowledgement. Runner tests compose the native SDK with the durable store. A kernel
without Landlock fails closed for all three engines; do not bypass that isolation or
report those tests as passing locally.

This is offline fixture qualification. Live application policy/provider
acceptance, deployment authentication, backup erasure and a complete Temporal
worker/container replacement remain separate acceptance work.
