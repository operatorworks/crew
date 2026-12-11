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

## Verified refinement facts

The actual trusted provider boundary is pi-launch.ts serve() below, not the confined child. Existing operation origins native and owner_linked both currently require episodeId. New owner_input must change the SQL/type origin rather than fabricate native IDs. npm run openapi exists at package.json:63 and JobPresentationTests.swift exists. The current canonical JSON serializer uses sorted object keys, no whitespace, preserving strings; SHA-256 over those UTF-8 bytes is the action/metadata digest. Image digests hash exact binary bytes. Shared protocol code cannot import Linux service modules.

Selection rationale: thin standalone desktop connector, existing SQL/Temporal/Pi job owners, narrow Driver adapter, durable owner input and confirmed control transitions. All revised plan files are below. The plan is still Blocked on missing panel coverage; do not report that known administrative fact as a new technical finding.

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

### src/service/job-operations.ts
```text
55: const identity = z.strictObject({
56:   ownerId, jobId: uuid, episodeId: uuid, kind: operationKind,
57:   operationId: uuid, attemptId: uuid, input: z.json(), inputDigest: digest,
58:   backend: operationBackend, capability: operationCapability, prepared: operationPreparation.nullable(), preparedDigest: digest.nullable(),
59:   delivered: z.boolean(),
60: });
61: const nativeOperation = identity.extend({ generation, state,
62:   origin: z.strictObject({ kind: z.literal("native"), nativeCallId: z.string().min(1).max(256) }) });
63: const linkedOrigin = z.strictObject({ kind: z.literal("owner_linked"), commandId: uuid, predecessorOperationId: uuid,
64:   scopeArtifactId: uuid, scopeDigest: digest, cleanupDigest: digest });
65: const linkedOperation = identity.extend({ origin: linkedOrigin });
66: const assignedOperation = z.union([nativeOperation,linkedOperation.extend({ generation, state: z.union([dispatched, uncertain, completed]) })]);
67: const operation = z.union([assignedOperation,
68:   linkedOperation.extend({ generation: z.null(), state: z.discriminatedUnion("kind", [
69:     z.strictObject({ kind: z.literal("authorized") }),
70:     z.strictObject({ kind: z.literal("cancelled_unstarted"), reason: z.literal("owner_stop"), commandId:uuid, cancelledAt:z.iso.datetime() }),
71:   ]) }),
72: ]).refine(value => {
73:   const { descriptor } = jobOperationDescriptor(value.kind);
74:   return value.backend === descriptor.backend && value.capability === descriptor.capability;
75: }).refine(value => value.prepared === null ? value.preparedDigest === null : value.prepared.backend === value.backend &&
76:   value.prepared.kind === value.kind && canonicalDigest(value.prepared) === value.preparedDigest)
77:   .refine(value => value.state.kind !== "completed" || !("target" in value.state) ||
78:     (value.state.target.ownerId === value.ownerId && value.state.target.jobId === value.jobId && value.state.target.operationId === value.operationId &&
79:       value.state.target.attemptId === value.attemptId && value.state.target.generation === value.generation && value.state.target.backend === value.backend &&
80:       value.state.target.inputDigest === value.inputDigest && value.state.target.preparedDigest === value.preparedDigest));
81: export type JobOperation = z.infer<typeof operation>;
82: const reserveInput = scope.extend({ episodeId: uuid, nativeCallId: z.string().min(1).max(256), kind: operationKind, input: z.json(),
83:   firstStart: physicalStartProtocol.optional() });
84: function preparedReserve(value: z.infer<typeof reserveInput>) {
85:   if ((value.kind === "checkout_repository" || value.kind === "freeze_candidate" || value.kind === "qualify_candidate") && value.firstStart !== undefined && value.firstStart !== "sql_nonce_v1") throw new OperationRefused("operation_conflict");
86:   return { ...value, firstStart: physicalStartProtocol.parse(value.firstStart ?? operationFirstStartProtocol(value.kind)) };
```

### src/service/job-physical-start-contract.ts
```text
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
```

### src/service/job-effects-contract.ts
```text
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
```

### src/service/job-coding-results.ts
```text
62:   const prior = slot?.kind === "settled" ? slot.result : checkpoint.messages.find(message => message.role === "toolResult" && message.toolCallId === nativeCallId);
63:   const text = saved.state.kind === "completed" ? saved.state.result.text : saved.state.kind === "cancelled" ? cancellationText[saved.state.reason] :
64:     linkedOperationId ? `The owner retained the unknown command outcome and authorized separate operation ${linkedOperationId}. The earlier effect may already have happened. No result is available for this original attempt.` :
65:       saved.backend === "runtime" ? "The owner retained the unknown command outcome and stopped this job. No command result is available." :
66:         "The owner retained the unknown operation outcome and stopped this job. No operation result is available.";
67:   let projected = saved.state.kind === "completed" ? await readNativeResult(db, saved) : null;
68:   if (saved.state.kind === "completed" && !saved.delivered && !projected) {
88:     if (!prior || canonicalDigest(prior) !== canonicalDigest(result)) throw new OperationRefused("operation_conflict");
89:     return checkpoint;
90:   }
91:   const next = settleCodingTool(checkpoint, result);
92:   await db.query(`UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
93:     [value.ownerId, value.jobId, saved.episodeId, codingJson.stringify(next)]);
94:   await journal.delivered(db, value);
95:   return next;
96: }
```

### src/service/pi-coding-state.ts
```text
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
```

### src/service/pi-coding-session.ts
```text
23:     const sessionManager = SessionManager.inMemory(cwd, { id: state.sessionId });
24:     for (const message of state.messages) sessionManager.appendMessage(message);
25:     const accepted = new Set<string>();
26:     const customTools: ToolDefinition[] = codingSessionTools.map(tool => ({ ...tool, label: tool.name,
27:       async execute(id, args) {
28:         parseCodingProposal({ name: tool.name, arguments: args });
29:         if (accepted.has(id) || accepted.size >= 24) throw new Error("Coding proposal limit");
30:         accepted.add(id);
31:         return { content: [{ type: "text", text: codingAcknowledgement }], details: { proposed: true } };
32:       },
33:     }));
```

### src/service/pi-launch.ts
```text
201:     async function serve(id: number, context: Context, options: z.infer<typeof forwardedOptions>) {
202:       if (active || ++requests > host.modelRequests) throw new Error("Pi worker exceeded its model requests");
203:       const controller = new AbortController();
204:       active = { id, controller };
205:       let settled = false;
206:       const sent = new Map<number, number>();
207:       try {
208:         if (command.kind === "coding" || command.kind === "coding_summary") {
209:           requireCodingInput(context, profile.model);
210:           await host.onCodingInput?.(codingInputBudget(context,profile.model).budget);
211:         }
212:         const extension = await (hooks ??= providerHooks(profile));
213:         const events = profile.modelRuntime.streamSimple(profile.model, context, {
214:           ...options, maxRetries: 0, identity: identity(), ...extension.options, signal: AbortSignal.any([working(), controller.signal]),
215:           ...(command.kind === "coding" || command.kind === "coding_summary" ? { maxTokens: Math.min(codingResponseTokens, profile.model.maxTokens),
216:             async onPayload(payload: unknown) {
217:               const projected = await extension.options.onPayload?.(payload) ?? payload;
218:               try {
219:                 requireCodingInput(projected, profile.model, "payload");
220:                 await host.onCodingInput?.(codingInputBudget(projected,profile.model,"payload").budget);
221:               }
222:               catch (error) { fail(error); throw error; }
223:               return projected;
224:             },
225:           } : {}),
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
