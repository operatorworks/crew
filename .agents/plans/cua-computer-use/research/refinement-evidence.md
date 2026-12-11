# Shared source evidence

Request: "$implementation-plan we want crew agents to use https://github.com/trycua/cua for computer use and support both linux and mac hosts. we have no users. no backwards compat and no feature flags. make sure the ux for the apple native app comminucating with these crew agents using cua is top notch"

Confirmed application context: has_active_users=false; backward_compatibility_required=false; feature_flags=not-appropriate. Plan only. No implementation, deployment, publication, or provisioning authorized.

## Repository and instructions

Repository /home/punk1290/git/crew at 9d6aea13f42ec101a850b5037344e893c977b6c0. Initially clean including untracked files. No AGENTS.md found in repository or ancestor directories. No contributor file discovered. Existing .agents/plans/native-apple-clients is historical context, not this plan. Beans Python integration exists in src/birbcrew/beans.py; no local tracker instructions found, no tracker writes authorized. Keep changes within new .agents/plans/cua-computer-use. User constraints override old README compatibility prose. Existing references below are facts, new types/modules proposed by seats must be labeled. Prefer Zod-derived discriminated unions and branded identities at external boundaries, no unvalidated casts. Keep domain state with its existing owner, minimize layers, prove behavior with independent fixture state.

## Repository map and actual paths

The TypeScript durable job lane uses PostgreSQL for commands, generations and operation receipts; Temporal orders work. The native Apple app uses that lane. Older member lanes offer Claude/Codex/Pi/Cursor/OpenCode; do not silently promise equal computer-tool plumbing for all engines. Durable native jobs use Pi. Describe initial engine coverage and any exclusions explicitly. packages/client/src owns shared Zod contracts; scripts/generate-openapi.mjs emits packages/client/openapi.json. scripts/generate-apple-client owns CrewAPI/Generated. apps/apple/CrewKit/Sources/CrewCore owns receipts, transport, observation; CrewViews owns SwiftUI.

Linux-only server confinement uses native C launchers, /proc and Landlock. Merely adding darwin to package.json cannot make the server Mac-compatible. Distinguish Linux/macOS computer hosts from server OS, and explain what executes where. Native app already runs on Mac/iPhone/iPad. No production desktop backend exists: Deskhand parser and vendored draft contract are used only by tests, confirmed by import search and boundary checker. Retire their code/vendor/tooling/workflow instead of retaining a compatibility backend. src/service/hosts.ts is DNS matching, NOT a computer-host registry.

Relevant paths: src/service/job-activities.ts JobController; src/service/job-operations.ts JobOperations; src/service/job-tool-relay.ts JobToolRelay; src/service/job-effects.ts JobEffects; src/service/job-effects-contract.ts; src/service/job-operation-observation-contract.ts; src/service/job-effect-contract.ts; src/service/job-operation-effects.ts; src/service/job-runtime-*.ts; src/service/coding-backends.ts; src/service/installation-maintenance-drain.ts; src/service/job-recovery-cleanups.ts; src/service/pi-coding-state.ts; src/service/pi-coding-context.ts; src/service/pi-coding-session.ts; src/service/pi-coding.ts; src/service/job-profiles.ts; src/service/model-catalog.ts; src/service/go-models.ts.


Curated refinement evidence retains decision-relevant contracts; duplicate full tool catalogs and unrelated build excerpts from the proposal packet are omitted deliberately.

## Verification inventory

Known existing commands: npm run build:client; npm run typecheck; npm test; npm run check:openapi; npm run test:client; npm run test:api; npm run test:jobs:history; scripts/generate-apple-client --check; scripts/test-apple-core; scripts/verify-apple macos; scripts/verify-apple ios --destination <simulator-uuid>. Root tooling Node 24.22.3; root package os linux. Apple UI verifier needs macOS, Xcode 26.2, Swift 6.2, XcodeGen 2.44.1. Linux Swift tests qualify portable core only. SQL tests require disposable BIRBCREW_TEST_DATABASE_URL. Do not claim planned tests passed.

Relevant existing tests: tests/service/job-operations.test.ts; tests/service/job-commands.test.ts; tests/service/coding-service.test.ts; tests/service/job-tool-relay.test.ts; tests/service/job-effects.test.ts; tests/service/pi-coding.test.ts; tests/service/job-context-budget.test.ts; tests/client/*.test.mts; apps/apple/CrewKit/Tests/CrewCoreTests/CommandJournalTests.swift; ObservationTests.swift; JobScreenTests.swift; apps/apple/Tests/UI/CrewJourneys.swift. Check exact test files before final plan.

## External contracts and uncertainty

Research date 2026-12-10. Upstream https://github.com/trycua/cua HEAD acd3a21c5f9fbae8faa8d363f0f90dc5ebe07ad7. Source current APIs differ substantially from historic cua-computer/cua-agent (deprecated). Current Cua Driver is desktop automation, standalone without Spaces/VM; Cua SDK is sandbox/runtime management. Driver README, TypeScript README, contract/manifest.json and platform action ledger are primary evidence. Cua Driver and base SDK MIT. Spaces apps, cua-spacesd and streaming implementations FSL-1.1-MIT; do not introduce them without assessing hosted-service implications. Native Swift SDK for Cua sandbox is not yet released; Crew Apple UI can use its existing REST/AG-UI client.

An exact available release candidate was verified: npm @trycua/cua-driver@0.73.7, native optional packages darwin-x64, darwin-arm64, linux-x64-gnu, linux-arm64-gnu at same version. git tag cua-driver-rs-v0.73.7 resolves fb3fb6b9a05ac64c9a3775e226814aab2718a0c9. Registry integrity sha512-Cds3HWguDxumvdHn2ac1KN7vY1ADCGZ8ao6WwqLu3boMiwphNI3HN92lj5lgnhNNC5G5ZQK1hWu+s9FsRm+9Rg==. Source availability and registry metadata do NOT establish runtime qualification. Require an early host probe of exact package/binary+manifest before implementation commits downstream to methods. Do not assume main's APIs all exist in this release.

Driver TypeScript package imports CuaDriver from @trycua/cua-driver; create() loads native runtime in-process; connect(socketPath) talks to installed daemon. There is no CuaDriver.stdio() facade. MCP route is executable cua-driver mcp. Upstream Codex SDK examples use MCP because direct custom callbacks are unavailable; Claude supports narrow custom wrappers or MCP. Crew Pi can wrap narrow typed calls through its own journal, rather than allowing ambient full MCP callbacks that bypass receipts.

macOS requires supported permission attribution: CuaDriver.app with Accessibility/Screen Recording, or embedding daemon spawned directly by app holding TCC permissions. Raw daemon spawned by unrelated gateway unsupported. Direct MCP uses spawning host identity and lacks cursor overlay unless certified. Prefer one explicit installed supported route. Do not ship a Node launchd helper assuming it inherits Crew app grants. Login/lock/sleep/reboot need explicit readiness; no automatic GUI permission bypass.

Linux evidence varies by session. X11 and Sway have canonical fixture baselines; GNOME and KDE have gaps and cannot be described as universally supported Wayland. Host capability discovery must identify session/driver permissions and refusals; no silent background→foreground retry. Qualify a concrete Linux desktop baseline first, and expose exact support matrix.

Driver manifest contract at upstream HEAD 0.9.0, experimental true, MCP 2025-06-18. Observations carry snapshot/capture identities, images and structured metadata. click requires target + delivery_mode, targets window(pid,window_id) or desktop(display_id). Element tokens snapshot-bound; coordinates need capture identity. Window IDs may be bigint in bindings; wire as lossless decimal strings. SDK async shutdown drains admitted calls. A returned success is delivery evidence, not proof app's intended business effect happened. A timeout after an input action is unknown, not permission to repeat. Session expiry is not Crew fencing or proof no input can execute.

Source URLs: https://github.com/trycua/cua/blob/fb3fb6b9a05ac64c9a3775e226814aab2718a0c9/libs/cua-driver/README.md ; https://github.com/trycua/cua/blob/fb3fb6b9a05ac64c9a3775e226814aab2718a0c9/libs/cua-driver/typescript/README.md ; https://github.com/trycua/cua/blob/fb3fb6b9a05ac64c9a3775e226814aab2718a0c9/libs/cua-driver/contract/manifest.json ; https://github.com/trycua/cua/blob/acd3a21c5f9fbae8faa8d363f0f90dc5ebe07ad7/libs/cua-driver/docs/linux-desktop-validation.md ; https://github.com/trycua/cua/blob/acd3a21c5f9fbae8faa8d363f0f90dc5ebe07ad7/libs/cua/README.md .

## UX outcomes to turn into observable acceptance

One coherent native conversation with desktop preview, current host/app/action, clear local versus remote target, macOS split-view and iPad adaptive split-view, iPhone stacked/presented desktop preserving draft and scroll position. Live preview freshness and state separate from confirmed action outcomes. Read-only reconnect/foreground/open never resubmits commands. Explicit Pause, Stop, Take Over and Return to agent with confirmed exclusive control, conflict behavior across devices, pending versus confirmed states and unknown outcomes. Accessible keyboard/VoiceOver, Dynamic Type, Reduce Motion, 44pt touch controls; actionable permission/offline/locked/unsupported states. Bounded media and timeline, no screenshot base64 inside AG-UI or unbounded checkpoints. Discuss whether initial model observation can use accessibility text and when image capability is required. Avoid speculative VM management, Cua Spaces clone, audio/video platform rewrite, Windows, extra computer-agent runtime, legacy compatibility and feature flags.

# Supplemental evidence verified after proposal launch

No user constraint or selection criterion changed. These observations make the draft more precise and must be supplied to constructive refinement and recovered Opus.

- The exact release fb3fb6b9a05ac64c9a3775e226814aab2718a0c9 has manifest contract_version 0.9.0, experimental=true and TypeScript package version 0.73.7. Source/registry availability is established; runtime compatibility remains WP1 qualification.
- Installed Pi SDK provider catalog node_modules/@earendil-works/pi-ai/dist/providers/data/opencode-go.json: glm-5.3 input=[text]; glm-5.3-flash input=[text,image], image limits maxWidth/maxHeight=2000, maxBytes=4718592, jpegQuality=80. Treat node_modules as corroboration; WP1 must reproduce from committed lock in a fresh install. No provider request or runtime test ran.
- src/service/job-native-results.ts:10 sets nativeResultBytes=4096 and projects text-only tool results; saveNativeResult/readNativeResult compare durable identities and digests. src/service/job-coding-results.ts:63–91 settles saved results into checkpoints. Both need explicit computer result integration, beyond changing pi-coding-state.ts.
- scripts/check-deskhand-boundary-imports.mjs enforces MANY non-Deskhand runtime/broker boundaries. Rename it and remove only Deskhand rules. Do not delete the whole checker.
- tests/service/pi-coding-context.test.ts does not exist. tests/service/job-context-budget.test.ts and tests/service/pi-coding.test.ts exist. Correct test references in final documents.
- node is not currently on this shell PATH. No npm, SwiftUI, Cua driver, Linux desktop or macOS runtime test ran during planning. Python/shell/source probes only.

```json
{
  "catalog_sha256": "2e8f20182913cec36586a84ea6392f998e4f5897e1a824a36b3ea8a943d21639",
  "models": [
    {
      "id": "glm-5.3",
      "input": [
        "text"
      ],
      "api": "openai-completions",
      "contextWindow": 1000000,
      "inputLimits": null
    },
    {
      "id": "glm-5.3-flash",
      "input": [
        "text",
        "image"
      ],
      "api": "openai-completions",
      "contextWindow": 1000000,
      "inputLimits": {
        "images": {
          "resize": {
            "maxWidth": 2000,
            "maxHeight": 2000,
            "maxBytes": 4718592,
            "jpegQuality": 80
          }
        }
      }
    }
  ]
}
```

### package.json
```text
1: {
2:   "name": "crew",
3:   "version": "0.0.0",
4:   "private": true,
5:   "type": "module",
6:   "engines": {
7:     "node": "24.22.3"
8:   },
9:   "os": [
10:     "linux"
11:   ],
12:   "cpu": [
13:     "arm64",
14:     "x64"
15:   ],
16:   "scripts": {
17:     "build": "npm run build:client && scripts/build-native && npm run typecheck",
18:     "typecheck": "node scripts/check-deskhand-boundary-imports.mjs && tsc --noEmit",
19:     "test": "node --test tests/fixtures/engines/artifacts.test.ts tests/fixtures/engines/consumer.test.mjs tests/fixtures/engines/codex/qualification.test.ts tests/fixtures/engines/pi/confinement.test.ts tests/fixtures/engines/claude/confinement.test.ts tests/service/temporal-config.test.ts tests/service/gateway-auth.test.ts tests/service/live-go-policy.test.ts tests/service/live-go-skip.test.ts",
20:     "gateway": "node src/service/gateway.ts",
21:     "members": "node src/service/cli.ts",
22:     "test:integration": "scripts/verify-members",
23:     "test:live": "node tests/proof/live-members.ts",
24:     "test:proxy": "node --test tests/proxy-relay.test.ts tests/service/proxy-credential.test.ts tests/service/proxy-members.test.ts tests/service/proxy-scope.test.ts",
25:     "test:codex": "node --test tests/service/codex-channel.test.ts tests/service/providers.test.ts",
```

### src/service/job-operation-contract.ts
```text
1: import { z } from "zod";
2: 
3: const digest = z.string().regex(/^[a-f0-9]{64}$/);
4: export const physicalBackend = z.enum(["runtime", "broker", "allocator"]);
5: export const effectScope = z.strictObject({ jobId: z.uuid().overwrite(value => value.toLowerCase()),
6:   generation: z.int().positive().max(Number.MAX_SAFE_INTEGER) });
7: export const operationResult = z.strictObject({ text: z.string().refine(value => Buffer.byteLength(value) <= 32768, "Tool result exceeds 32 KiB"), isError: z.boolean() });
8: export const containerExitEvidence = z.strictObject({ containerId: digest, finishedAt: z.iso.datetime(), exitCode: z.int().min(0).max(255),
9:   noDescendants: z.literal(true), evidenceDigest: digest });
10: export const workerTermination = z.strictObject({ workerId: z.uuid(), terminatedAt: z.iso.datetime(), evidenceDigest: digest });
11: 
12: export const containerCompletion = z.strictObject({ kind: z.literal("completed"), result: operationResult, exit: containerExitEvidence });
```

### src/service/job-physical-start-contract.ts
```text
1: import { z } from "zod";
2: import { effectScope, physicalBackend } from "./job-operation-contract.ts";
3: 
4: const digest = z.string().regex(/^[a-f0-9]{64}$/), uuid = z.uuid().overwrite(value => value.toLowerCase());
5: export const physicalStartProtocol = z.enum(["legacy_runtime","sql_nonce_v1"]);
6: export const physicalStartTarget = effectScope.extend({ ownerId: z.string().min(1).max(256), operationId: uuid, attemptId: uuid,
7:   backend: physicalBackend, inputDigest: digest, preparedDigest: digest });
8: export const physicalStartRequest = physicalStartTarget.extend({ installationId: uuid, instanceId: uuid, nonce: digest });
9: export const physicalStartReceipt = physicalStartRequest.extend({ version: z.literal(1), catalogDigest: digest, claimedAt: z.iso.datetime() });
10: export const physicalStartDecision = z.discriminatedUnion("kind", [
11:   z.strictObject({ kind: z.literal("claimed"), receipt: physicalStartReceipt }),
12:   z.strictObject({ kind: z.literal("spent"), receipt: physicalStartReceipt }),
13: ]);
14: export const physicalStartInspection = z.discriminatedUnion("kind", [
15:   z.strictObject({ kind: z.literal("unclaimed") }),
16:   z.strictObject({ kind: z.literal("spent"), receipt: physicalStartReceipt }),
17: ]);
```

### src/service/job-tool-relay.ts
```text
22: const scope = effectScope.extend({ ownerId: z.string().min(1).max(256) });
23: const proposal = scope.extend({ episodeId: z.uuid(), nativeCallId: z.string().min(1).max(256), request: codingToolRequest });
24: const target = scope.extend({ operationId: z.uuid() });
25: const advanceInput=z.union([proposal,target.extend({kind:z.literal("owner_linked")})]);
26: 
27: /** The committed SQL start decision is the only path to dispatch. Every later
28:  * invocation asks about the same attempt, including after a lost dispatch reply.
29:  * Runtime results remain retained until a separate, post-commit acknowledgment. */
30: export class JobToolRelay {
31:   private readonly journal = new JobOperations();
32:   private readonly store: Pick<MemberStore, "transaction">;
33:   private readonly effects: Pick<JobEffects, "dispatch" | "status" | "acknowledge" | "readCandidateSource" | "readPublicationSource" | "readRetire">;
34:   private readonly history: JobHistory;
35:   private readonly runtime: Pick<JobRuntimeClient, "progress">;
36:   constructor(input: { history: JobHistory; store: Pick<MemberStore, "transaction">; effects: Pick<JobEffects, "dispatch" | "status" | "acknowledge" | "readCandidateSource" | "readPublicationSource" | "readRetire">; runtime: Pick<JobRuntimeClient, "progress"> }) {
60:       if("kind" in value)return this.journal.claimLinkedStart(db,{ownerId:value.ownerId,jobId:value.jobId,generation:value.generation,operationId:value.operationId});
61:       const saved = await this.journal.reserve(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation,
62:         episodeId: value.episodeId, nativeCallId: value.nativeCallId, kind: value.request.kind, input: value.request, firstStart: operationFirstStartProtocol(value.request.kind) }, preparation);
63:       if((saved.kind==="push_commit" || saved.kind==="reply_to_pr") &&
64:         (await new JobWatch().publicationBoundary(db,{ownerId:value.ownerId,jobId:value.jobId,generation:value.generation,operationId:saved.operationId})).kind==="waiting_read") {
65:         return {kind:"waiting_read" as const,operation:saved};
66:       }
67:       return this.journal.claimStart(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation,
68:         operationId: saved.operationId, attemptId: saved.attemptId, firstStart: operationFirstStartProtocol(value.request.kind) });
69:     });
70:     if (claim.kind === "settled" || claim.kind === "waiting_read") return claim.operation;
71:     const saved = claim.operation;
72:     const attemptTarget = { jobId: value.jobId, generation: value.generation, operationId: saved.operationId, attemptId: saved.attemptId };
73:     const journalTarget = { ...attemptTarget, ownerId: value.ownerId };
74:     let observed: z.infer<typeof effectsObservation>;
75:     try {
76:       observed = effectsObservation.parse(claim.kind === "start"
77:         ? await this.effects.dispatch(operationEffectDispatch(saved))
78:         : await this.effects.status(operationEffectTarget(saved)));
79:     } catch (error) {
80:       // A transport failure cannot distinguish a lost request from a lost reply.
81:       // Neither case grants permission to dispatch this operation again.
82:       if (error instanceof RuntimeRefused && (error.code === "stale_generation" || error.code === "runtime_conflict")) throw error;
83:       return this.store.transaction(db => this.journal.markUncertain(db, { ...journalTarget,
84:         reason: error instanceof RuntimeRefused && error.code === "attempt_not_found" ? "handle_unproven" : "lost_reply" }));
85:     }
86:     const completion = operationEffectCompletion(saved, observed);
87:     if (completion) return this.store.transaction(db => "version" in completion ? this.journal.completeEvidence(db, completion) :
```

### src/service/job-effects-contract.ts
```text
28: });
29: export function effectsCoverageRecognized(coverage: z.infer<typeof effectsCoverage>) {
30:   return !coverage.runtime.orphanedContainerIds.length && !coverage.runtime.changedContainerIds.length &&
31:     !coverage.runtime.network.unverifiedResources.length && !runtimeUnrecognizedJobEndpoints(coverage.runtime).length &&
32:     !coverage.broker.orphanedScopes.length && !coverage.broker.changedScopes.length;
33: }
34: export function effectsCoverageActive(coverage: z.infer<typeof effectsCoverage>) {
35:   const { scope } = coverage, runtime = coverage.runtime.registry.jobs.find(job => job.jobId === scope.jobId),
36:     broker = coverage.broker.registry.jobs.find(job => job.jobId === scope.jobId), allocator = coverage.allocator.registry.authority;
37:   return effectsCoverageRecognized(coverage) && runtime?.generation === scope.generation && broker?.generation === scope.generation &&
38:     runtime.phase === "active" && broker.phase === "active" && allocator?.phase === "active" &&
39:     runtime.adoptionId === broker.adoptionId && runtime.adoptionId === allocator.adoptionId;
40: }
41: export function effectsCoverageHasNoWriters(coverage: z.infer<typeof effectsCoverage>) {
42:   return effectsCoverageRecognized(coverage) && runtimeCoverageHasNoJobWriters(coverage.runtime, coverage.scope) &&
43:     brokerCoverageHasNoWriters(coverage.broker, coverage.scope) &&
44:     coverage.allocator.registry.attempts.every(attempt => attempt.phase.kind === "completed" || attempt.phase.kind === "retired" || (attempt.phase.kind === "uncertain" && attempt.phase.settlement));
45: }
46: export function effectsCoverageSettled(coverage: z.infer<typeof effectsCoverage>, quiesced: boolean) {
47:   const runtime = coverage.runtime.registry.jobs.find(job => job.jobId === coverage.scope.jobId),
48:     broker = coverage.broker.registry.jobs.find(job => job.jobId === coverage.scope.jobId), allocator = coverage.allocator.registry.authority;
49:   return runtime?.adoptionId === broker?.adoptionId && runtime?.adoptionId === allocator?.adoptionId &&
50:     effectsCoverageRecognized(coverage) && runtimeCoverageSettledFor(coverage.runtime, coverage.scope, quiesced) &&
51:     brokerCoverageSettledFor(coverage.broker, coverage.scope, quiesced) && coverage.allocator.registry.authority?.phase === "quiesced" &&
52:     coverage.allocator.registry.attempts.every(attempt => attempt.phase.kind === "completed" || attempt.phase.kind === "retired" ||
53:       (attempt.phase.kind === "uncertain" && attempt.phase.settlement));
54: }
55: export const effectsCleanup = z.strictObject({ version: z.literal(1), kind: z.enum(["terminated", "quiesced"]), coverage: effectsCoverage,
56:   observedAt: z.iso.datetime(), evidenceDigest: digest }).refine(({ evidenceDigest, ...value }) =>
57:   canonicalDigest(value) === evidenceDigest && effectsCoverageSettled(value.coverage, value.kind === "quiesced"));
```

### src/service/pi-coding-state.ts
```text
13: export const codingCheckpointBytes = 2 * 1024 * 1024;
14: export const codingMessageLimit = 256;
15: export const codingOwnerTextBytes = 65536;
16: export const codingSessionPrefix = "crew-pi-coding-";
17: export const codingAcknowledgement = "CREW_PROPOSAL_ACK_WITHOUT_EFFECT";
18: export class CodingCapacityError extends Error {
19:   constructor(message="Coding checkpoint requires rollover") {super(message);this.name="CodingCapacityError";}
20: }
21: const resultLimit = (toolName: z.infer<typeof codingSessionToolName>) => toolName === "ask_owner" ? codingOwnerTextBytes : 32768;
22: const text = z.object({ type: z.literal("text"), text: z.string(), textSignature: z.string().optional() });
23: const thinking = z.object({ type: z.literal("thinking"), thinking: z.string(), thinkingSignature: z.string().optional(), redacted: z.boolean().optional() });
24: const call = z.looseObject({ type: z.literal("toolCall"), id: z.string().min(1).max(256), name: codingSessionToolName,
25:   arguments: z.record(z.string(), z.json()), argumentsError: z.never().optional() });
26: const tokens = z.number().finite().nonnegative();
27: const usage = z.looseObject({ input: tokens, output: tokens, cacheRead: tokens, cacheWrite: tokens, totalTokens: tokens,
28:   cost: z.looseObject({ input: tokens, output: tokens, cacheRead: tokens, cacheWrite: tokens, total: tokens }) });
29: const nativeAssistant = z.looseObject({ role: z.literal("assistant"), timestamp: z.number().finite(), api: z.string(), provider: z.string(), model: z.string(),
30:   content: z.array(z.union([text, thinking, call])).max(48), usage, stopReason: z.enum(["stop", "toolUse"]), thinkingLevel: z.enum(MODEL_THINKING_LEVELS) }) satisfies z.ZodType<AssistantMessage>;
31: export const codingUserMessage = z.looseObject({ role: z.literal("user"), timestamp: z.number().finite(), content: z.union([z.string(), z.array(text)]) }) satisfies z.ZodType<UserMessage>;
32: export const codingToolResult = z.strictObject({ role: z.literal("toolResult"), timestamp: z.number().finite(), toolName: codingSessionToolName, toolCallId: z.string().min(1).max(256),
33:   isError: z.boolean(), content: z.array(text).length(1) }) satisfies z.ZodType<ToolResultMessage>;
34: const system = systemEntrySchema(codingSessionToolName, text);
35: const message = z.union([system, codingUserMessage, nativeAssistant, codingToolResult, codingReferenceMessage, codingEpisodeReference,codingWatchReference]);
36: const slot = z.discriminatedUnion("kind", [
37:   z.strictObject({ kind: z.literal("proposed"), nativeCallId: z.string(), toolName: codingSessionToolName }),
38:   z.strictObject({ kind: z.literal("settled"), nativeCallId: z.string(), toolName: codingSessionToolName, result: codingToolResult }),
39: ]);
40: const model = z.strictObject({ api: z.string(), provider: z.string(), id: z.string() });
41: const checkpointSchema = z.strictObject({
42:   version: z.literal(1), jobId: z.uuid(), episodeId: z.uuid(), sessionId: z.uuid(), model,
43:   ownerReceipts: z.array(z.strictObject({ commandId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) })).max(32),
44:   segmentIds: z.array(z.uuid()).max(128), messages: z.array(message).max(codingMessageLimit),
45:   pending: z.strictObject({ proposal: nativeAssistant, slots: z.array(slot).min(1).max(24) }).nullable(),
46: });
```

### src/service/pi-channel.ts
```text
18: export type CodingInput = { checkpoint: CodingCheckpoint; segmentId: string };
19: export type PiCommand =
20:   | { kind: "member"; mode: PiMode; instructions?: string; allowRecordWorkItem?: boolean; input: MemberInput }
21:   | { kind: "trusted"; instructions?: string; input: TrustedInput }
22:   | { kind: "coding"; instructions?: string; input: CodingInput }
23:   | { kind: "coding_summary"; instructions?: string; input: CodingSummaryInput };
24: /** Host to worker, the first frame. The profile's headers never cross. */
25: export type PiStart = PiCommand & { model: Omit<Model<Api>, "headers"> };
26: /** Host to worker, every later frame. A failed dispatch kills the worker, so no frame reports one. */
27: export type HostFrame =
28:   | { stream: number; event: AssistantMessageEvent }
29:   | { dispatch: number; result: { text: string; isError: boolean } };
30: 
31: /** The request options the worker's session may set. The host fixes retries and identity, and keeps
62:     if (failed) return;
63:     const bytes = typeof chunk === "string" ? Buffer.from(chunk,"utf8") : chunk;
64:     let start = 0;
65:     for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10,start)) {
66:       if (size + end - start > piFrameByteLimit) return fail(new Error("Oversized Pi channel frame"));
```

### src/service/job-native-results.ts
```text
10: export const nativeResultBytes = 4096;
11: const digest = z.string().regex(/^[a-f0-9]{64}$/);
12: const result = z.strictObject({ text: z.string().refine(text => Buffer.byteLength(text) <= 32768), isError: z.boolean() });
13: const projection = z.strictObject({ jobId: z.uuid(), episodeId: z.uuid(), operationId: z.uuid(), attemptId: z.uuid(),
14:   inputDigest: digest, artifactId: z.uuid(), result,
15:   message: codingToolResult.omit({ content: true, isError: true }) });
16: const reference = projection.pick({ jobId: true, episodeId: true, operationId: true, attemptId: true, inputDigest: true, artifactId: true })
17:   .extend({ kind: z.literal("tool_result_reference"), version: z.literal(1), resultDigest: digest,
18:     originalBytes: z.int().nonnegative().max(32768), truncated: z.literal(true),
19:     detail: z.literal("Full output is saved in the referenced artifact."), head: z.string(), tail: z.string() });
20: 
21: /** The complete physical result stays authoritative. Only its Native display
22:  * representation is shortened, before any delivery acknowledgment. */
23: export function projectNativeResult(input: unknown) {
24:   const value = projection.parse(input);
25:   if (value.message.toolName === "ask_owner") throw new Error("Owner answers cannot be projected");
26:   const message = { ...value.message, isError: value.result.isError, content: [{ type: "text", text: value.result.text }] };
27:   if (Buffer.byteLength(JSON.stringify(message)) <= nativeResultBytes) return codingToolResult.parse(message);
28:   const characters = Array.from(value.result.text), resultDigest = canonicalDigest(value.result); let keep = characters.length;
29:   for (;;) {
30:     const text = canonical({ kind: "tool_result_reference", version: 1, jobId: value.jobId, episodeId: value.episodeId,
31:       operationId: value.operationId, attemptId: value.attemptId, inputDigest: value.inputDigest,
32:       artifactId: value.artifactId, resultDigest, originalBytes: Buffer.byteLength(value.result.text),
33:       truncated: true, detail: "Full output is saved in the referenced artifact.",
34:       head: characters.slice(0, Math.ceil(keep / 2)).join(""), tail: keep > 1 ? characters.slice(-Math.floor(keep / 2)).join("") : "" });
35:     const candidate = { ...message, content: [{ type: "text", text }] };
36:     if (Buffer.byteLength(JSON.stringify(candidate)) <= nativeResultBytes) return codingToolResult.parse(candidate);
37:     if (keep === 0) throw new Error("Native result identity exceeds its bound");
38:     keep = Math.floor(keep / 2);
```

### src/service/pi-coding-context.ts
```text
16:  * serialized UTF-8 byte, plus explicit message/tool framing and output reserve.
17:  * The final provider payload is checked again after its actual SDK conversion. */
18: export function codingInputBudget(input: unknown, model: ModelLimits, stage: "rendered" | "payload" = "rendered") {
19:   const envelope = z.looseObject({ messages: z.array(z.unknown()), tools: z.array(z.unknown()).optional() }).parse(input);
20:   const budget = codingContextEvidence.parse({ stage, inputBytes: Buffer.byteLength(JSON.stringify(input)),
21:     framingTokens: 4096 + envelope.messages.length * 64 + (envelope.tools?.length ?? 0) * 256,
22:     responseTokens: Math.min(codingResponseTokens, model.maxTokens), contextWindow: model.contextWindow,
23:     ceilingTokens: Math.floor(model.contextWindow * 0.6), requestByteLimit: model.inputLimits?.maxRequestBytes ?? null });
24:   return { admitted: admitted(budget), budget };
25: }
26: 
27: export class CodingContextRejected extends Error {
28:   readonly budget: z.infer<typeof codingContextEvidence>;
29:   constructor(budget: unknown) {
```

### src/service/go-models.ts
```text
8: export const goModelIdSchema = z.enum(["glm-5.3", "glm-5.3-flash"]);
9: export type GoModelId = z.infer<typeof goModelIdSchema>;
10: export const goPolicyRevision = 1;
11: export function qualifiedGoDescriptor(modelId: GoModelId) {
12:   const model = OPENCODE_GO_MODELS[modelId];
13:   if (!model || model.id !== modelId || model.provider !== "opencode-go" ||
14:       model.api !== "openai-completions" || model.baseUrl !== goEndpoint) throw new Error("Go descriptor drift");
15:   return { model, digest: canonicalDigest(model) };
16: }
17: export function goProfileIdentity(account: string, modelId: GoModelId) {
18:   const { digest } = qualifiedGoDescriptor(modelId);
19:   return "go-" + canonicalDigest({ account, modelId, descriptorDigest: digest, policyRevision: goPolicyRevision });
```

### packages/client/package.json
```text
1: {
2:   "name": "@birbcrew/client", "version": "0.1.0", "type": "module",
3:   "description": "Portable Crew HTTP commands and explicit request reconciliation",
4:   "license": "MIT",
5:   "engines": { "node": ">=22" },
6:   "files": ["dist", "README.md", "LICENSE", "openapi.json"],
7:   "exports": {
8:     ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
9:     "./contract": { "types": "./dist/contract.d.ts", "default": "./dist/contract.js" },
10:     "./agui": { "types": "./dist/agui.d.ts", "default": "./dist/agui.js" },
11:     "./openapi.json": "./openapi.json"
12:   },
13:   "scripts": { "build": "rm -rf dist && tsc -p tsconfig.json", "prepack": "npm run build" },
14:   "dependencies": { "zod": "4.4.3" },
15:   "peerDependencies": { "@ag-ui/client": "1.0.4", "@ag-ui/core": "1.0.4" },
16:   "peerDependenciesMeta": { "@ag-ui/client": { "optional": true }, "@ag-ui/core": { "optional": true } }
17: }
```

### apps/apple/CrewKit/Sources/CrewCore/JobScreenModel.swift
```text
55:         }
56:     }
57: 
58:     public init(jobID: String, rest: NativeREST, journal: CommandJournal, commands: NativeCommands, observer: any JobObserver = LiveJobObserver(), authenticationFailed: @escaping @MainActor () -> Void = {}) throws {
59:         self.jobID = try ContractValidation.identifier(jobID)
60:         observation = try JobObservationReducer(jobID: jobID)
61:         self.rest = rest; self.journal = journal; self.commands = commands; self.observer = observer; self.authenticationFailed = authenticationFailed
62:     }
63:     public func restore() async {
64:         await reloadRequests()
65:         guard draftID == nil, draft.isEmpty else { return }
66:         for entry in requests where entry.phase == .draft {
67:             guard let body = try? CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: entry.exactBody), case .case1(let message) = body.action else { continue }
68:             draftID = entry.commandID; draft = message.text
69:             break
```

### apps/apple/CrewKit/Sources/CrewViews/CrewJobView.swift
```text
12:     #endif
13:     var body: some View {
14:         VStack(spacing: 0) {
15:             if let snapshot = model.observation.snapshot {
16:                 VStack(alignment: .leading, spacing: 6) {
17:                     Text(verbatim: snapshot.job.title).font(.title2.bold())
18:                     Text(JobPresentation.execution(snapshot.job)).font(.headline).accessibilityIdentifier("execution-state")
19:                     Text(JobPresentation.work(snapshot.job)).foregroundStyle(.secondary)
20:                     if let watch = snapshot.watch { watchStatus(watch) }
21:                     HStack {
22:                         Text("Observed \(snapshot.observedAt.formatted(date: .omitted, time: .standard))").font(.caption)
23:                         if let raw = snapshot.job.pullRequest, let url = URL(string: raw), url.scheme == "https", url.host == "github.com" { Link("Open pull request", destination: url) }
24:                     }
25:                     AgentStatusView(status: JobPresentation.status(model.observation))
26:                 }.frame(maxWidth: .infinity, alignment: .leading).padding()
27:                 controls(snapshot.job)
28:                 ScrollView {
29:                     VStack(alignment: .leading, spacing: 14) {
30:                         ForEach(Array(model.observation.displayedMessages.enumerated()), id: \.offset) { _, message in
31:                             VStack(alignment: message.role == .owner ? .trailing : .leading, spacing: 4) {
32:                                 Text(message.role == .owner ? "You" : message.role == .model ? "Agent" : "System").font(.caption.bold()).foregroundStyle(.secondary)
33:                                 Text(verbatim: message.text).textSelection(.enabled).padding(12)
```

### scripts/check-deskhand-boundary-imports.mjs
```text
12:   'tests/service/deskhand-results/corpus.test.ts',
13:   'tests/service/deskhand-results/metadata.test.ts',
14:   'tests/service/deskhand-results/effects.test.ts',
15: ].map((path) => canonical(join(root, path))));
16: const typeSpecimen = canonical(join(root, 'tests/service/deskhand-results.types.ts'));
17: const tests = new Set([...behaviorSuites, typeSpecimen, canonical(join(root, 'tests/service/deskhand-results/tooling.test.ts'))]);
18: const support = canonical(join(root, 'tests/service/deskhand-results/support.ts'));
19: const privateConsumers = new Set([...behaviorSuites, typeSpecimen, support]);
20: const brokerModules = new Set(['job-github.ts', 'job-broker-git.ts', 'job-publication-verification.ts'].map(path => canonical(join(root, 'src/service', path))));
21: const brokerWatchCollector = canonical(join(root, 'src/service/job-github-watch.ts'));
22: const brokerWorkerSupport = canonical(join(root, 'src/service/job-publication-verification.ts'));
23: const brokerWorkerSession = canonical(join(root, 'src/service/job-broker-worker-session.ts'));
24: const brokerWorkerSessionConsumers = new Set(['src/service/job-broker-worker.ts', 'src/service/job-push-read-worker.ts', 'src/service/job-watch-worker.ts', 'src/service/job-broker-worker-output.ts'].map(path => canonical(join(root, path))));
25: const brokerWorkerOutput = canonical(join(root, 'src/service/job-broker-worker-output.ts'));
26: const brokerWorkerOutputConsumers = new Set(['src/service/job-broker-worker.ts', 'src/service/job-push-read-worker.ts', 'src/service/job-watch-worker.ts'].map(path => canonical(join(root, path))));
27: const brokerArtifactsModule = canonical(join(root, 'src/service/job-broker-artifacts.ts'));
28: const brokerArtifactsConsumers = new Set(['src/service/job-broker.ts'].map(path => canonical(join(root, path))));
```
