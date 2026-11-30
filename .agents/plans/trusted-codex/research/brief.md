# Grounding brief: trusted Codex

Request: crew-r-gzqm, owner Crew; canonical https://github.com/mattsp1290/hub/blob/main/projects/crew/requests/crew-r-gzqm-support-codex-in-the-trusted-application-context-and.md
Execution issue: crew-3v97. Repository: operatorworks/crew. Branch codex/trusted-codex at 72bcd1fdf81500998a09ea1d45b60cf404c061dd, based on origin/main.
User authorizes planning, implementation, commit/push, both review-gauntlet phases, correctness approval, merge main and push after completion.
No applicable AGENTS.md or CLAUDE.md found in checkout/ancestors. bn is the canonical hub tracker; keep hub content out of source commits. Existing untracked .agents/plans/typescript-pi-ag-ui content is unrelated and must be preserved/excluded. Inventory SHA256:
0ee255a3ae08c089f77a952a4136cbee68e050c6696b63881ec23cc211759b17 .agents/plans/typescript-pi-ag-ui/04-gateway-and-proof.md
f16566cdb88ffbd95b8028e66ef23c7672bff1087f0298552db9a34c33202e24 .agents/plans/typescript-pi-ag-ui/01-adapter.md
8dde83fcd2cd3ec8ad15945bc35b716a36e973565f9a915c1e7368705eacf19f .agents/plans/typescript-pi-ag-ui/05-execution-handoff.md
538780c9480b9b30fd61fa45a72af24c60e32fb8392fb721d5e381f907369ede .agents/plans/typescript-pi-ag-ui/00-overview.md
f73350a89228d75741411f0d1907d12eb410ba88f372175f7f4bacf46fa915dd .agents/plans/typescript-pi-ag-ui/02-store-and-workflow.md
b561feafe3fd468efb939e26863ee0797cb21741c1e1d7bd233e06f9b05a3e05 .agents/plans/typescript-pi-ag-ui/03-sdk-runtimes.md

## Application context
User confirmed on this turn: has_active_users=false; backward_compatibility_required=false; feature_flags=not-appropriate. No compatibility scaffolding or rollout flag. Existing Claude/Pi and ordinary member semantics still require regression. Old trusted Codex checkpoints may fail explicitly with documented recovery.
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-appropriate",
    "confirmed_at": "2026-11-30T19:50:55Z",
    "confirmation_digest": "1ce6b209ca894343427f75eeea35726acb63ddcf8b824fc68bdefc7a4589f16d"
  }
}

## Observed boundaries
TrustedContextStore owns authenticated application catalog, durable context/generation binding, per-call validation/current authorization, effect receipts, result release, acknowledgement, recovery, output publication, and usage lane. Native driver must delegate to that ownership and never stream uncommitted output to observers.
Switchboard public codexHostAdapter provides dynamic tools in namespace application, built-in allowlist, subagents off, session references, segment-end fingerprints, tool delivery events, run/continue. Reuse supported vendored pin; no upstream change is known necessary. No new Codex JSON-RPC implementation.
Codex member driver already owns isolated launcher, private directories, scoped proxy/API/subscription routes, bounded transcript, session/fingerprint restoration, usage baseline. It currently only accepts fixture holds; builtIns view_image/request_user_input remain enabled there. A trusted path must explicitly pass [] for builtIns even with no tools.
Missing checkpoint on an existing thread must fail (directory creation without recursive already prevents accidental replacement). Legacy pre-adapter trusted state may be refused; document invalidate/recover/finishRotation/releaseHeld and fresh native generation, not deleting replay fences.
EngineTraits presently classifies Codex trustedContext true although both runners reject it; text engines cursor/opencode false. GET /v1/capabilities trustedContext lacks supported engines. Client capabilitiesSchema is loose and currently has no typed trustedContext field.

## Validation environment
Node 24.22.3 installed at /home/punk1290/.nvm/versions/node/v24.22.3/bin (add to PATH in this shell). npm ci and npm run build passed. Linux aarch64 6.17 supports confinement. Isolated PostgreSQL 17 container crew-trusted-codex-pg at loopback 55432, database trusted_context_test, synthetic fixture credentials only.
Commands: npm run build; npm run test:trusted; npm test; npm run test:proxy; node --test tests/service/store.test.ts; npm run test:usage:capture; npm run test:client; npm run check:openapi; git diff --check. For DB tests set BIRBCREW_TEST_DATABASE_URL to the isolated fixture database, never deployed DB.
Existing trusted-context.test.ts covers store races, lease losses, cancellation, replayed receipts, authorization, stale generation and recovery lost ack; native-members and runner tests currently skip/refuse Codex. Need bounded real 0.169.0 app-server provider fixture tests for catalog-only, empty catalog, resume/rotation/cancellation, and store-integrated receipts.
Omitted context: entire application store tests and Codex transport tail; no live provider acceptance. No personal credentials or paid inference required by request.

## Verbatim requested outcome and acceptance
# Support Codex in the trusted application context and registered-tools lane

## Problem

Crew's trusted application lane lets a backend supply an authenticated caller
identity, a versioned context snapshot, and a bounded tool catalog, with current
authorization checked before tool dispatch and reply publication. This is useful for
applications that expose domain-specific tools while keeping native shell,
filesystem, and other built-in agent capabilities unavailable.

At Crew commit `72bcd1fdf81500998a09ea1d45b60cf404c061dd`, Claude and Pi can use
this lane, but `runTrustedRequest` and `runTrustedNativeTurn` explicitly refuse
Codex. Commit `ad0af9107116b4e5995b12e582eec40a20770e3a` removed the former
trusted Codex implementation when the member driver moved to Switchboard's
Codex host adapter. The current member driver does not expose an equivalent
interface for an application's registered tool catalog.

As a result, an application using the trusted lane cannot offer Codex alongside
Claude and Pi without maintaining a separate execution implementation.

## Requested outcome

Provide a supported Codex implementation of the trusted application lane using
the current Switchboard host adapter, or an equally maintained public backend
seam with the same authorization, isolation, and durable execution guarantees.
Keep this a backend integration; it should not grant observer requests or model
output authority to register executable tools or select trusted context.

Reusing the current adapter is preferable to restoring a second Codex protocol
implementation. The exact API and internal organization can follow the project's
design. There is no requirement to accept old native checkpoint formats: an
explicit refusal with a documented recovery path is acceptable.

## Acceptance criteria

1. A backend can run a Codex request with an explicit versioned context snapshot
   and its registered application tool catalog, including an empty catalog.
   Only the registered application catalog is model-invocable. Native built-in
   tools and other agent capabilities remain disabled, including with an empty
   catalog. An undeclared tool call fails closed before application dispatch.
2. Registered calls use the existing trusted application validation and current
   authorization checks. Input/output limits, deadlines, call identity, and the
   distinction between dispatch, effect completion, and delivery remain intact.
   The implementation does not promise exactly-once external side effects.
3. Replies remain private until the trusted store's authorization and generation
   checks permit commit. A context rotation starts a fresh native session and
   prevents stale requests from publishing output or releasing tools.
4. Restart and continuation with a matching checkpoint preserve the registered
   catalog and context binding. Missing, mismatched, or unsupported checkpoints
   fail explicitly rather than silently creating a replacement session.
5. Cancellation and partial failure retain the trusted lane's existing durable
   recovery behavior. Duplicate submission of the same request remains idempotent.
   Repeated calls with the same persisted call identity reuse a completed result
   after authorization or report uncertainty without re-executing the handler.
   Cancellation does not falsely attest that native processes or external
   effects have stopped.
6. The implementation uses supported operator-configured Codex profile and
   credential paths without putting credentials in prompts, checkpoints, tool
   payloads, or observer output. Usage reporting retains the trusted lane's
   existing accounting behavior.
7. Regression coverage exercises empty and nonempty catalogs, a successful tool
   round trip, undeclared calls, denied/revoked authorization, context rotation,
   restart/continuation, cancellation, and lost-acknowledgement recovery.
   Include a bounded real Codex app-server integration against a synthetic
   provider, not only mocked adapter calls, and retain Claude/Pi regression tests.
8. Public documentation and capability reporting describe supported trusted
   engines and checkpoint limitations accurately. Consumers can detect an
   unsupported engine before durable request admission.

## Public references

- [Trusted application context and registered tools](https://github.com/operatorworks/crew/blob/72bcd1fdf81500998a09ea1d45b60cf404c061dd/docs/trusted-application-context.md).
- [Trusted request runner](https://github.com/operatorworks/crew/blob/72bcd1fdf81500998a09ea1d45b60cf404c061dd/src/service/trusted-runner.ts).
- [Trusted native boundary](https://github.com/operatorworks/crew/blob/72bcd1fdf81500998a09ea1d45b60cf404c061dd/src/service/trusted-native.ts).
- [Current Codex member driver](https://github.com/operatorworks/crew/blob/72bcd1fdf81500998a09ea1d45b60cf404c061dd/src/service/codex.ts).




## Source excerpts at baseline 72bcd1f

### src/service/trusted-native.ts
```
13: export async function runTrustedNativeTurn(input: TrustedNativeInput, profile: TrustedNativeProfile) {
14:   if (profile.engine === "codex" || input.engine === "codex") throw new Error("Codex trusted lane was removed");
15:   input = {...input,signal:AbortSignal.any([input.signal,AbortSignal.timeout(170_000)])};
16:   input.signal.throwIfAborted();
```

### src/service/trusted-runner.ts
```
16: export async function runTrustedRequest(store: TrustedContextStore, key: TrustedKey, profile: TrustedNativeProfile, signal: AbortSignal,
17:   prices: PriceTable | null = operatorPrices()) {
18:   if (profile.engine === "codex") throw new Error("Codex trusted lane was removed");
19:   const table = checkedPrices(prices);
20:   const start = await store.begin(key);
21:   if (!start) return null;
22:   const engine = start.engine;
23:   if (!engineTraits[engine].trustedContext) throw new Error("Text engines have no trusted native execution");
24:   if (profile.engine !== engine || (profile.engine !== "pi" &&
25:       (profile.profile.ownerId !== key.ownerId || profile.profile.memberId !== start.memberId))) {
26:     throw new Error("Trusted native profile ownership does not match the conversation");
27:   }
```

### src/service/codex.ts
```
260:       instructions: "You are a BirbCrew coworker." + (input.projectContext ? "\n" + input.projectContext : ""),
261:       ...(input.hold && { tools: [{
262:         name: input.hold.tool,
263:         description: input.hold.tool === "record_work_item" ? "Ask the owner to record a work item." : "Ask the owner to choose the next step.",
264:         inputSchema: toolSchema(input.hold.tool),
265:       }] }),
266:       builtInTools: ["view_image", "request_user_input"],
267:       subagents: "off",
268:       route,
269:       ...(prior && { resume: { session: prior.session, ...(prior.fingerprint && { expectedHistory: prior.fingerprint }) } }),
```

### src/service/codex.ts
```
378: /** Features the previous driver forced off. The host adapter does not emit these, and 0.169.0 defaults the first four on.
379:  * `web_search` is separate: 0.169.0 defaults an unset mode to Cached. */
380: export const codexPinnedConfigArgs = [
381:   "-c", "features.plugins=false", "-c", "features.apps=false", "-c", "features.goals=false",
382:   "-c", "features.image_generation=false", "-c", "features.code_mode=false",
383:   "-c", "analytics.enabled=false", "-c", "feedback.enabled=false",
384:   "-c", "web_search=\"disabled\"",
385: ] as const;
```

### src/service/trusted-context.ts
```
149:   async begin(input: TrustedKey): Promise<TrustedStart | null> {
150:     const key = keySchema.parse(input);
151:     return this.transaction(async db => {
152:       const s = await this.session(db,key,true);
153:       if (!engineTraits[s.engine].trustedContext) throw new TrustedContextError("denied");
154:       if (s.phase !== "active") throw new TrustedContextError("busy");
155:       const {rows:[r]} = await db.query<{request_id:string;phase:string;prompt:string;generation:number}>(`SELECT * FROM birbcrew_ts.trusted_requests
156:         WHERE conversation_id=$1 AND phase IN ('queued','held','running') ORDER BY position LIMIT 1 FOR UPDATE`,[key.conversationId]);
157:       if (!r) return null;
158:       if (r.phase !== "queued") throw new TrustedContextError("busy");
159:       if (r.generation !== s.generation) throw new TrustedContextError("stale");
160:       await this.allowed(this.authority(s,"dispatch",r.request_id));
161:       const token = randomUUID();
162:       await db.query("UPDATE birbcrew_ts.trusted_requests SET phase='running',token=$3 WHERE conversation_id=$1 AND request_id=$2",[key.conversationId,r.request_id,token]);
163:       return { claim:{...key,requestId:r.request_id,generation:s.generation,token},engine:s.engine,memberId:s.member_id,threadId:s.native_thread_id,
164:         text:r.prompt,context:s.context_text!,checkpoint:s.checkpoint,
165:         binding:digest({ownerId:key.ownerId,conversationId:key.conversationId,scope:s.scope,version:s.context_version,generation:s.generation,application:s.application_digest}) };
166:     });
```

### src/service/trusted-context.ts
```
331:   async commit(claim: TrustedClaim, reply: string, checkpoint: unknown) {
332:     text(65_536).parse(reply); z.json().parse(checkpoint);
333:     if (Buffer.byteLength(canonical(checkpoint)) > 4*1024*1024) throw new TrustedContextError("limit");
334:     await this.transaction(async db => {
335:       const s = await this.current(db,claim,true); await this.allowed(this.authority(s,"output",claim.requestId));
336:       await db.query("UPDATE birbcrew_ts.trusted_sessions SET checkpoint=$2 WHERE conversation_id=$1",[claim.conversationId,JSON.stringify(checkpoint)]);
337:       await db.query("UPDATE birbcrew_ts.trusted_requests SET phase='completed',reply=$3,prompt=NULL WHERE conversation_id=$1 AND request_id=$2",[claim.conversationId,claim.requestId,reply]);
338:     });
```

Full immutable planning packets, source excerpts, proposal/refinement reports, model metadata and executable disposable probes are in the local archive named in evidence-index.md. Source snippets here describe the planning baseline, before implementation.
