Improve this revised selected design while preserving the user outcome and constraints. This is one focused follow-up after material corrections. Do not implement, use tools, delegate, invoke skills, or edit files. All evidence is embedded. Identify gaps instead of inventing facts. Do not defend an earlier proposal.

Return a compact requirement coverage map, then remaining findings with priority blocking/improvement, exact plan location, supporting source/gap, implementing-agent failure mode and smallest coherent correction. If no material findings remain, say No material findings.

Focus: owner_input origin/settlement; executor versus connection fencing; SQL-controlled drain/activation/ack and Pause; desktop identity/coverage; intact typed results and existing uncertainty holds; trusted-parent hydration/budgets/mandatory real-provider image qualification; executor-lifetime tombstones; shared previews/control priority; native pending input/freshness. Check other requirements for material gaps.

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


# PLAN FILE 00-overview.md

# Cua computer use and native Apple experience

Status: Blocked

Planning only. No application implementation, runtime qualification, provisioning, commit, push or publication occurred. The concrete work packages are reviewable drafts. Missing independent panel coverage prevents Ready status.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-appropriate",
    "confirmed_at": "2026-12-10T18:52:38.479743Z",
    "confirmation_digest": "2992426af4b3ab48f9e12e99baf1306b1815318f8e219f6e49dc666a4f270d49"
  }
}
```

The user confirmed no active users, no backward compatibility and no feature flags. Remove the unused Deskhand draft directly. Do not add a compatibility backend or rollout switch. Existing unrelated service state and durability rules still matter.

## Outcome and scope

Give the durable Crew agents used by the Apple app real computer observation/input through Cua Driver on enrolled Linux and Mac computers. The owner chats, watches work, takes control and returns it without leaving the native job experience. Mac, iPhone and iPad use Crew's authenticated API and exact-intent journal. The delivered agent engine is Pi in the existing durable job lane. Other historical engine adapters do not acquire computer capability in this milestone.

Change type: new cross-platform execution backend with shared protocol, database, model-input, native UX and packaging changes. The control-plane/server remains Linux; macOS support refers to actual computer hosts and the native app. This scope interpretation avoids a separate full server-portability project and is explicit for review.

Success is observable:

| Requirement | Work | Passing observation |
| --- | --- | --- |
| Use Cua for computer interaction | WP1, WP3 | Exact pinned Driver changes independent fixture state through Crew journal |
| Linux and Mac hosts | WP1, WP2, WP6 | Same positive/fault journey on real qualified Linux and Mac desktops |
| Native conversation with desktop | WP4, WP5 | Mac/iPad split view and iPhone viewer preserve draft, scroll, host and action context |
| Human control | WP3, WP5 | Pause closes admission without granting owner control; Take Over and Return require confirmed host drain |
| Recovery quality | WP3, WP4, WP6 | Lost reply/restart/reconnect causes one effect or visible uncertainty, never silent repetition |
| Native quality | WP5, WP6 | VoiceOver, keyboard, Dynamic Type and measured response targets pass native journeys |
| No users/compatibility/flags | WP1, WP6 | Deskhand removed; no dual path, migration shim or feature flag |

## Grounded findings and provisional design

Baseline commit `9d6aea13f42ec101a850b5037344e893c977b6c0`; worktree initially clean. No applicable AGENTS.md found. See [brief](research/brief.md), [source inventory](research/source-inventory.json), [upstream pin evidence](research/upstream-evidence.json), and [supplemental checks](research/supplemental-evidence.md).

Crew already has job commands, SQL start claims, physical operation receipts, generation fences and native reconnection semantics. The Linux root package and native launchers cannot be made portable by adding darwin. Pi's current saved tool results and native result projection are text-only. The installed model catalog distinguishes text-only glm-5.3 and image-capable glm-5.3-flash. These facts drive an explicit computer backend and bounded image-reference hydration.

Provisional approach: a standalone Crew computer-host connector beside installed Cua Driver. Crew retains its model, workflow and command owners. A narrow authenticated host connection extends the existing effect journal; the Apple app adds desktop presentation and confirmed control transitions. Use Driver 0.73.7 and its available matching native packages, subject to early runtime qualification. Avoid deprecated cua-computer/cua-agent APIs. Cua Spaces, VM provisioning and a new agent loop are outside this design. [Primary pinned Driver source](https://github.com/trycua/cua/blob/fb3fb6b9a05ac64c9a3775e226814aab2718a0c9/libs/cua-driver/README.md).

```mermaid
flowchart LR
    A[Mac / iPhone / iPad] -->|Saved intent + receipts| G[Crew gateway on Linux]
    G --> D[(PostgreSQL)]
    D --> T[Temporal + Pi job controller]
    T --> J[Existing operation journal]
    H[Computer host connector] -->|Host opens authenticated connection| G
    J -->|Dispatch on that existing connection| H
    H --> C[Cua Driver]
    C --> O[Linux or macOS desktop]
    H -->|Metadata + bounded image bytes| G
    G -->|AG-UI state + authenticated frames| A
```

The decision record compares available proposals and records unresolved selection coverage: [research/decision.md](research/decision.md). No final three-seat winner is claimed.

## Panel coverage

Independent panel coverage is incomplete. The plan remains Blocked and no final three-seat winner is claimed.

## Gates, risks and unresolved decisions

Blocking planning gate P1, owner user/local Claude login: run `claude auth login` against the existing subscription. The CLI currently reports signed out. Then obtain the missing proposal, reopen selection and finish fresh all-seat refinement. The skill allows native fallback for confirmed usage exhaustion only; authentication failure does not qualify.

Blocking planning gate P2, owner planning agent: complete the focused follow-up and final dispositions, then obtain missing-seat proposal/selection/review after P1. Do not claim Ready with incomplete coverage.

Implementation gate I1, owner WP1 implementer: verify exact Driver socket, TCC attribution and drain behavior on installed CuaDriver.app plus a Linux baseline before committing the downstream host adapter. Source and release availability have been verified; physical runtime behavior has not. If the supported route cannot provide the boundary, stop and revise the design.

Release gate I2, owner WP6 verifier: run real positive/fault journeys and native UX qualification on Linux/Mac and Mac/iPhone/iPad. A Linux-only planning environment cannot establish Apple UI or desktop delivery.

Non-blocking scope assumptions: computer hosts are graphical user sessions; server portability to macOS and all historical engine adapters are deferred. Linux X11 is the first baseline, with Wayland sessions advertised only after separate qualification. Product response limits are targets to measure, not measurements already achieved.

No external request, upstream modification, new repository or provisioning is required. The available Cua release is the dependency; a future upstream request becomes blocking only if WP1 demonstrates a missing required contract.

## Document map

- [01 Qualify Cua and retire Deskhand](01-qualify-cua-and-retire-deskhand.md): exact pin, OS/permission probe, portable host package and direct removal.
- [02 Contracts and host connection](02-computer-contracts-and-host-connection.md): state owners, schemas, enrollment, authenticated host channel and generated clients.
- [03 Durable actions and control](03-durable-actions-and-control.md): physical receipts, epochs, owner input, takeover, stop and recovery.
- [04 Model observation and history](04-model-observation-and-history.md): model modes, image hydration, media bounds and durable timeline.
- [05 Native computer experience](05-native-computer-experience.md): layouts, desktop input, accessibility and measurable UX acceptance.
- [06 Platform proof and delivery](06-platform-proof-and-delivery.md): actual desktop fault matrix, installation lifecycle, CI and rollback.
- [07 Execution handoff](07-execution-handoff.md): ordered packages, prerequisites, verification and definition of done.


# PLAN FILE 01-qualify-cua-and-retire-deskhand.md

# Qualify the desktop boundary

Work package WP1. Prerequisite: complete the planning panel and mark the overview Ready. This document specifies future implementation work.

## Resolve platform and package facts first

Use Cua Driver for computer input and observation. Keep the current server, PostgreSQL, Temporal, model workers and repository runtime on Linux. Run a small Crew computer-host process beside the desktop on Linux or macOS. The Mac may be the machine running CrewMac or another enrolled Mac. iPhone and iPad observe and control an enrolled host, and do not become computer hosts. Supporting Mac computer hosts does not require porting /proc, Landlock, Gondolin, the Git broker or the Linux root npm package.

Create a standalone package at `packages/computer-host/` (new, existing parent `packages/`). Give it its own package lock and Node 24.22.3 build, with os linux and darwin. Keep root package os linux. The host package must not import server confinement modules. Pin `@trycua/cua-driver` to 0.73.7 and all resolved native artifacts through its lock. Record release tag `cua-driver-rs-v0.73.7`, commit `fb3fb6b9a05ac64c9a3775e226814aab2718a0c9`, manifest 0.9.0 and checksums in `vendor/cua-driver/pin.json` (new, parent `vendor/`). Copy only the contract portion used, with license and provenance. Do not vendor the whole upstream implementation.

Before committing downstream interfaces, add `scripts/probe-computer-host` (new) and run it on one Linux X11 desktop and one logged-in Mac. Discover an exact window, observe it, type a unique value into a disposable local fixture, submit it, and verify the fixture's independent state endpoint. Record actual tool names/typed inputs, image format, refusal codes, session shutdown, transport identity and permissions. Probe state after a deliberately dropped reply; never repeat a mutation to learn whether it happened. Confirm the SDK `connect` route and daemon binary/native package versions agree.

Use installed `CuaDriver.app` and its supported daemon on Mac. Accessibility and Screen Recording belong to that app. The host connects to it through the supported SDK socket route. Do not spawn an unbundled daemon from a system LaunchDaemon or rely on CrewMac's sandbox grants. A future embedded driver requires its own signing and direct-parent attribution work and is excluded. On Linux run from the logged-in graphical user's session, with its display, session bus and accessibility access.

Initial qualified baseline: Linux X11 with an accessible fixture app, and macOS 13+ as permitted by the exact driver artifact, subject to the probe recording the actual minimum. CrewMac itself retains its existing app deployment target. Qualify Linux x64 and arm64 native packaging; qualify Mac arm64 and x64 driver packaging where actual target hardware exists, otherwise label that architecture unqualified. Wayland is not a single supported platform. Report Sway, GNOME, KDE and other session capabilities separately. Add Sway to the advertised matrix only after the same Crew proof passes there. Unsupported sessions remain visible with a precise reason. macOS guests require a Mac host if added later; no macOS-on-Linux claim.

Cua Driver and base SDK are MIT. This design consumes Driver only. It does not require Cua Spaces, cua-spacesd, Lume, FSL streaming clients, a Cua account or Cua relay. Do not install perception/OCR plugins as an undeclared dependency.

## Remove the unused predecessor

Delete `src/service/deskhand/`, `vendor/deskhand/`, its corpus tests under `tests/service/deskhand-results/`, `tests/service/deskhand-contract.test.ts`, `tests/service/deskhand-results.types.ts`, and Deskhand-only vendor/generation/check scripts after verifying all references. Remove the `test:deskhand` script and replace `.github/workflows/deskhand-contract.yml` with a computer contract workflow (new file under the same parent).

Rename `scripts/check-deskhand-boundary-imports.mjs` to `scripts/check-service-boundary-imports.mjs` (new name). Remove ONLY its Deskhand-specific allowlists and rules. Keep every broker/runtime/physical-start boundary it currently enforces. Update package.json typecheck and relevant proof references to the new name. Preserve historical decision records as history. Correct active docs that advertise the old draft. No Deskhand compatibility adapter, dual backend selector or feature flag.

## Prove the package boundary

Future commands: `npm ci --prefix packages/computer-host`, `npm run typecheck --prefix packages/computer-host` and `npm test --prefix packages/computer-host` (new scripts). `scripts/probe-computer-host --platform linux-x11` and `scripts/probe-computer-host --platform macos` are new commands whose implementation must reject the wrong OS/session. Existing `npm run build:client`, `npm run typecheck`, and `npm test` still pass on Linux. Extend the renamed boundary checker to reject `@trycua/cua-driver` imports under `src/service/`, reject server confinement imports from `packages/computer-host/`, and reject a root driver dependency. Add negative specimens proving each rule fails on a real forbidden import. The host adapter is the only authored production code that may import Driver. Probe and record the normalized physical desktop-session identity used for the local writer lock and server exclusivity.

Acceptance: evidence identifies exact source/package/daemon versions, OS/session/architecture, independent fixture value, denied permission behavior, and shutdown behavior. A transport response alone does not pass. If 0.73.7 fails a required contract, stop WP2 host adapter work and record a verified same-owner release correction. Do not invent methods from upstream main or silently substitute deprecated packages.

Risk: driver API is experimental. This is an implementation qualification gate against an available pin, not a request for upstream work. No upstream request or external write is required.


# PLAN FILE 02-computer-contracts-and-host-connection.md

# Define computers, authority and host transport

WP2 depends on the WP1 pinned-contract probe. Define shared types before the server, executor or native views consume them. Every type and endpoint in this document is proposed unless named as an existing repository insertion point.

## Own each fact once

PostgreSQL owns host enrollment, owner/job binding, durable intent, control authority, action receipts and confirmed job history. The host owns physical input serialization, its persisted action journal, driver session, current desktop readiness and evidence of admitted calls draining. The Apple command journal owns exact unsent or uncertain user intent and never acts as the execution ledger. Cua sessions provide driver context, not Crew isolation or generation fencing.

Add `packages/client/src/computers.ts` (new). Export its Zod schemas through the existing contract/index entry points. Define branded ComputerHostId, ComputerActionId, ExecutorId and Crew CaptureId as lowercase UUIDs. ControlEpoch and connectionEpoch are branded monotonic safe integers, not UUIDs. ComputerSessionId identifies the probed OS graphical session/input domain, not a randomly generated per-enrollment session. Define separate bounded opaque DriverSessionToken, DriverSnapshotToken, DriverCaptureToken and driver target identities using the exact pin schemas. Window IDs use lossless decimal strings; display identifiers may be symbolic such as primary and must not be forced through a UUID/decimal parser. Keep Crew capture UUID and upstream capture/snapshot tokens as distinct fields and persist their association. Only the adapter converts upstream representations. Keep upstream capability names and selected subset mapping in the pin record.

Use discriminated readiness variants: ready(capabilities, driverVersion, desktopSession), permissionRequired(missing), locked, sleeping, offline(lastSeen), unsupported(reason), driverUnavailable(reason), and recovering(reason). No optional-field bag. A host becomes ready only after a current authenticated connection, desktop probe and matching driver version. Heartbeats alone cannot prove input has drained.

Proposed ComputerBinding is `unbound` or `bound(ownerId, jobId, hostId, desktopSessionId, executorId, driverPinIdentity)`. Require the choice in new job creation and update all callers together. Unbound jobs expose no computer tools and have empty, settled computer coverage; this is job configuration, not a feature flag. ControlState variants include agent(epoch), pausing(epoch), paused(epoch, previousController), yielding(epoch, requestedBy), owner(epoch, deviceId), returning(epoch), stopped(epoch), and recoveryRequired(epoch, attemptId). All transitions compare a revision and current epoch. Host selection is part of explicit job creation or an explicit rebind while physically quiesced. A host is exclusive across its entire physical desktop, including displays and windows, because driver sessions do not isolate foreground focus or keyboard input. Enforce uniqueness on normalized desktop-session identity, not hostId alone. A second enrollment of the same physical input domain returns the existing same-owner enrollment or a typed conflict without exposing another owner. The local lock also prevents two connectors/installations from claiming the same desktop. Two jobs cannot acquire the same desktop simultaneously. Release a terminal job binding only after no-writer coverage is proven. No live-job silent host switch.

Define ComputerAction as a closed set: observe, click, typeText, pressKey and scroll. Each mutation carries exact target, capture/snapshot identity, delivery mode, epoch, origin, canonical input digest and action identity. Observe returns bounded accessibility text plus immutable capture metadata. Mutations return delivery/refusal evidence, never invented business success. Select the exact upstream supported subset during WP1. No arbitrary tool-name passthrough, shell execution, app installation or unrestricted full MCP catalog through this API.

Proposed ComputerFrame has captureId, hostId, desktopSessionId, display/window target, observedAt, dimensions, pixel-to-desktop transform, mimeType, byteLength, digest and an owner-scoped frame reference. Never put image bytes/base64 in AG-UI frames. Read the immutable bytes through an authenticated, bounded `GET /v1/computer-frames/{captureId}` (new); no bearer in URLs.

## Connect hosts through the Crew gateway

Add proposed server modules under `src/service/`: `computer-hosts.ts`, `computer-host-transport.ts`, `computer-contract.ts`, and `computer-gateway.ts`. Add numbered migrations under `src/service/sql/` using the next available sequence, not a guessed fixed number. Extend the gateway composition at `src/service/gateway.ts`.

Host enrollment is separate from Apple client-device enrollment. An owner creates a short-lived one-use host invitation using their authenticated Crew connection. A host's explicit pairing command redeems it and saves a host-scoped credential, bound to server endpoint, owner and host identity. Store the credential in macOS Keychain or a private Linux credential file/keyring; never in action receipts, logs, screenshots or Apple command journal. Revocation immediately blocks new dispatch and starts reconciliation of admitted work. Host credentials cannot read other owners, create jobs or call general owner endpoints. Derive protocol schemas from the portable client contract subpath only. `packages/client/package.json` has no OS restriction and depends on Zod; build/pack that package on Linux and verify a clean Mac consumer install without the root package. Use a local packed artifact for repository proofs; this plan does not authorize registry publication. Invitations and redemption use exact retry identities and explicit unknown-outcome recovery.

The host initiates a single authenticated TLS WebSocket to `GET /v1/computer-hosts/connect` (new upgrade route), with one bounded request lane and bounded image transfer lane. This avoids a new exposed host listener. Define three identity lifetimes. `hostId` is the enrolled computer. `executorId` is the durable journal identity, preserved across process restarts and reconnects. `connectionEpoch` is the monotonically increasing transport fence, independent of immutable attempt identity. A new socket starts reconcile-only. The single host writer durably installs the proposed connectionEpoch, closes old-socket admission and returns its complete unsettled inventory plus a fence acknowledgment. The server resumes dispatch only after validating that acknowledgment and reconciling any admitted old-connection action. Old sockets may deliver status for existing attempts, but cannot admit work. Previously admitted input remains tracked until settled or proven unable to deliver later. Ordinary reconnect never changes an attempt identity or invents a missing result. Journal loss requires a new executorId and reenrollment, with prior uncertainty retained. Use fresh request IDs and canonical digests to correlate transport replies to the durable intent. All server computer-client calls send through the gateway-owned host connection; a worker receives an effects client, never a Cua object or a host network listener. If no connection exists, keep the committed attempt for reconciliation; do not dial the desktop or send a second mutation on reconnect. The transport never retries actions itself. Reconnect sends host inventory and reconciles known attempts before accepting commands.

Bound JSON frames to 64 KiB, binary screenshots to 2 MiB, negotiated capture to 1600-pixel long edge, one active request and one shared unreferenced preview per desktop session. Fail closed on unknown message types, overflow, wrong executorId or connectionEpoch, wrong owner or mismatched digest. Screenshot chunking requires declared total length and digest, a finite timeout and cancellation. Use <=64 KiB chunks with at most one queued chunk and prioritize fence/drain/status/action acknowledgments before the next preview chunk. Each viewer keeps one displayed and one incoming frame; viewer count does not multiply server preview storage. Driver failures retain typed reasons. Offscreen clients unsubscribe; visible clients request at most one preview per second with latest-frame replacement and adaptive backoff. These are initial product limits to verify, not measured performance.

Add owner routes `GET /v1/computer-hosts`, host invitation/revocation routes and job binding/status fields. Expose model observation mode alongside host readiness. For action/metadata/transport digests use the existing canonical JSON byte contract, never raw JSON.stringify insertion order. Extract the pure canonical serializer from `src/service/canonical-json.ts` into a portable shared client module (new under `packages/client/src/`) and have the server hash the same bytes; host code must not import service code. Hash image bytes directly with SHA-256 and canonicalize only their metadata. Add shared TS/host/Swift digest vectors. Emit only state changes and durable action summaries through existing job snapshots/history. Keep preview refresh independent from job intent and the durable operation slot.

## Generate and verify both clients

Update existing `scripts/generate-openapi.mjs` and `packages/client/openapi.json` via generation. Extend native operation allowlisting in `apps/apple/CrewKit/Sources/CrewCore/NativeREST.swift` and generator selection. Run `npm run openapi`, `scripts/generate-apple-client`, `scripts/generate-apple-client --check`, `npm run check:openapi`, `npm run test:client`, and `npm run typecheck`. Never edit CrewAPI/Generated directly. Add `tests/client/computers.test.mts` and `tests/service/computer-hosts.test.ts` (new) for cross-owner refusal, pairing retries, connection replacement, bounded frames and lossless large window IDs.

No old computer API or persisted Deskhand state needs migration. Add current schemas and fresh table rows. Retain unrelated existing job data and guards. Root service remains Linux-only. Transport configuration is an installation fact, not a feature flag.


# PLAN FILE 03-durable-actions-and-control.md

# Execute each desktop action under one authority

WP3 depends on WP2 contracts and a qualified host adapter. Integrate the computer backend into the existing job effect protocol. Do not create an independent computer agent loop.

## Use the existing operation lifecycle

Extend `physicalBackend` in `src/service/job-operation-contract.ts` with the proposed computer backend. Add the corresponding dispatch, observation, completion, acknowledgment, retirement and coverage variants in `job-effects-contract.ts`, `job-operation-observation-contract.ts`, `job-effect-contract.ts`, `job-operation-effects.ts` and `job-effects.ts`. Extend `job-tool-catalog.ts`, shared coding-tool requests and the existing preparation/descriptor generation. Proposed computer tools call the computer backend, not the container runtime or Git broker. Do not fabricate container-exit evidence for desktop delivery.

`JobToolRelay` and `JobOperations` remain the server's single reserve/claimStart path. The current SQL nonce/start receipt in `job-physical-start-contract.ts` remains part of first dispatch. Extend stored backend/check constraints and tests wherever current unions enumerate runtime/broker/allocator. Use `rg` to enumerate all switches and SQL checks before changing the union. `coding-backends.ts`, `job-activities.ts` JobController and `coding-worker.ts` construct the computer client explicitly.

A computer attempt binds installation, owner, job, generation, desktop session, durable executorId, control epoch, operation/attempt IDs, original and prepared digests, exact upstream target and capture identity. Server commits intent and one start claim before any network send. Host persists the matching immutable intent and consumed start decision before invoking Driver. Computer tools use `sql_nonce_v1` exclusively; never route them through `legacy_runtime`. Keep existing runtime/broker-only publication-source unions restricted to those owners. Persist completion/result before acknowledgment. Same identity and digest reads the recorded result. Changed bytes conflict. An action that entered dispatch cannot be restarted because its reply is missing.

Create `packages/computer-host/src/journal.ts`, `executor.ts`, `cua-driver.ts`, `connection.ts` and `main.ts` (new). Use a crash-safe local journal with one writer and atomic durable transitions. `executor.ts` serializes ALL input origins, including agent and owner input. One active action per physical desktop prevents interleaved keyboard and pointer effects. Enforce one connector writer/installation binding per graphical user desktop with a local lock. Exclusive control means exclusive Crew-issued input; it cannot prevent physical input or unrelated automation already authorized on that computer. Probe/document the supported driver socket peer boundary before advertising unattended control. The driver adapter alone knows upstream SDK types. Retain a result until the server durably acknowledges it. Restart inventory includes unfinished attempts; an intent persisted before dispatch but lacking proof that Driver was never called remains uncertain.

An upstream SDK response records delivered or refused and its available verification metadata. A successful click does not prove a purchase, form submit or other business effect. A lost response after Driver admission produces uncertain. Reconcile through saved host evidence and fresh read-only observation. Observation may inform an owner but does not prove attribution. Do not automatically replay input, retype text, retry in foreground after a background refusal, or authorize a new generation while old input can still execute.

## Transfer control through a host drain barrier

Extend existing `jobActionSchema`, command receipt validation, `job-commands.ts` and controller commands with proposed `takeComputerControl`, `returnComputerControl` and `computerInput` intents. Reuse `NativeCommands` command identity and receipt lookup. Require a new `owner_input(deviceId, commandId)` operation-origin variant in `job-operations.ts` and the operation SQL schema. Existing `native(episodeId, nativeCallId)` and `owner_linked` recovery origins keep their separate meanings. Use a discriminated origin: native uniqueness is `(ownerId,jobId,episodeId,nativeCallId,kind)`; owner-input uniqueness is `(ownerId,jobId,deviceId,commandId)` with the exact command/input digest. Store no fabricated episode/native-call IDs on owner-input rows. Update conditional nullability, foreign keys, partial unique indexes, guard functions and all origin switches. Both origins reserve, claimStart and settle through the same operation ledger and per-job active-operation constraint. Extend `JobToolRelay.advance` or its existing class entry points with a parsed owner-input variant, without a second dispatch implementation. Native completion settles only the matching Pi slot. Owner completion updates the original command receipt and durable owner-action history, never `job_native_results` or a Pi tool slot. Repeated owner commands return the same operation/result; changed bytes conflict.

Take Over commits yielding in SQL and closes new model reserves and unsent agent claims under the old authority. Unsent claims are fenced with explicit host/start-inventory evidence that Driver was never invoked; an absent reply alone is not that evidence. Ask the current host to drain all already invoked actions. The host enforces the last server-committed epoch and admits no new input during this transition. It returns a drain receipt binding old epoch, proposed epoch, executorId, connectionEpoch and admitted-attempt inventory. SQL records the target owner/epoch pending activation only after validating this receipt. The server then sends an activation carrying that committed transition identity. The host durably installs that epoch and acknowledges installation. Only then does SQL confirm owner(epoch,deviceId), apply the owner command receipt and enable owner input. Lost activation/ack replies reconcile the saved transition; they do not dispatch desktop input. Return and Stop use the corresponding close/drain/confirm ordering. PostgreSQL is the sole authority; host persistence enforces its fence, not an independently chosen controller. Pause is not immediate transfer. Pending Take Over disables native input and says "Waiting for the current action to finish". Driver cancellation alone is not a proof that OS input cannot still arrive. A stuck/partitioned driver leaves recoveryRequired and no input authority.

Return to agent closes the owner's input lane and drains it before a fresh agent epoch is confirmed. Use no time-based owner-control lease. Owner authority persists until explicit Return, transfer or Stop. A disconnected viewing device cannot send new input, and observation EOF does not release or alter authority. Reopening remains read-only. Another device sees the controlling device and may explicitly request transfer through the same drain barrier. No timeout promotes the agent or a different owner. Owner client commands compare current revision and epoch. Old queued input is rejected after a transfer. If the host sees local human input during foreground automation, it closes new agent admission and reports a user-intervention state where the pinned driver can detect it; never promise prevention of physical keyboard races.

Pause enters pausing and closes both model and new desktop-input admission without transferring authority. An admitted action finishes or remains uncertain; confirmed paused requires the drain receipt. Owner input stays disabled until explicit Take Over. Resume never silently revokes an existing owner-control epoch; require explicit Return first. Stop requests termination/drain and remains Stopping until confirmed. Closing/backgrounding/signing out of an Apple app does not send Stop. Locked/sleeping/offline hosts lose readiness and new input admission. Waking does not repeat pending input. Host/session replacement invalidates captures and requires reconciliation. Unpairing or revocation cannot erase unknown effects.

## Cover cleanup and recovery end to end

Extend `job-recovery-cleanups.ts`, `job-recovery.ts`, `job-model-worker.ts` release/adoption, `installation-maintenance-drain.ts`, installation recovery and backup/restore inventories. Computer coverage must say whether an input is still capable of delivery. Extend existing runtime/broker/allocator predicates with a computer conjunct whenever a binding OR unfinished computer attempt exists. Truly unbound jobs with no unfinished computer attempts have empty settled coverage. Never omit an unfinished attempt because its binding was removed. Uncertain counts as no-writer only with host evidence proving not-invoked or no-further-delivery; heartbeat or tombstone presence alone is insufficient. No successor job/generation/control epoch is admitted using a server heartbeat timeout as a substitute for host evidence. Maintenance can read/reconcile but cannot start desktop mutations. Restored installations hold computer hosts until identities/epochs and unfinished attempts are reconciled.

Unknown and unacknowledged attempts have no clock expiry. After the server durably acknowledges a terminal attempt, the host may delete bulky payloads but retains a compact tombstone for the entire executorId lifetime. Terminal server acknowledgment alone does not make delayed old dispatch safe after tombstone deletion. To reclaim tombstones, retire the executor only after complete server no-writer reconciliation and revocation of all authority naming that executor, then create a new executorId that rejects all old identities. A full journal capacity returns a visible refusal rather than deleting protection. After host journal loss, require reenrollment and a new executorId; keep prior uncertainty, never accept old action IDs into a fresh executor. Host removal stops new work before deleting media or credentials.

Add `tests/service/computer-operations.test.ts`, `computer-control.test.ts` and `computer-recovery.test.ts` (new), backed by disposable PostgreSQL and a controlled host process. Verify duplicate dispatch after lost reply produces one independent fixture mutation, owner-input origin/uniqueness and zero Pi result insertion for owner commands, native tool-result pairing, reconnect while the old socket remains usable, epoch races, device conflicts, stale targets, crash before/after Driver call, journal loss, Pause with an active action and owner input disabled, stop while offline, host reboot, maintenance hold and result redelivery. Extend existing `tests/service/job-operations.test.ts`, `job-tool-relay.test.ts`, `job-effects.test.ts` and recovery tests.

Future command: `node --test tests/service/computer-operations.test.ts tests/service/computer-control.test.ts tests/service/computer-recovery.test.ts` with disposable `BIRBCREW_TEST_DATABASE_URL`. Acceptance: every side effect can be traced through command/native call, SQL operation, host attempt and independent fixture state; no duplicate mutation occurs on replay, and unresolved cases remain visible rather than becoming false success.


# PLAN FILE 04-model-observation-and-history.md

# Give the agent usable desktop observations

WP4 depends on WP2 and WP3. The native durable job lane uses Pi, so integrate computer tools there first and expose a truthful capability matrix. Existing Claude, Codex, Cursor SDK and OpenCode ACP member lanes keep their existing tools. They must not advertise computer capability until they use this same service-owned dispatch boundary. This plan's delivered computer agents are the agents selected in the native app's durable job flow. Extending every historical engine adapter is deferred, not implied by Cua's own MCP examples.

## Choose observation mode from actual model capabilities

The lock-installed Pi catalog currently declares glm-5.3 as text-only and glm-5.3-flash as text+image. Verify this against a clean install in WP1. Extend model readiness/capabilities in `packages/client/src/models.ts`, `src/service/model-catalog.ts` and `job-profiles.ts` to return an explicit computer observation mode. Keep the selected model/profile immutable for the job. No silent model switch and no extra vision agent.

Build the offered computer tool subset from the immutable job binding and model observation mode. `unbound` jobs offer no computer tools. Carry the selected catalog digest through `CodingInput` in `pi-channel.ts`; use the same subset in `pi-coding-session.ts`, parent `pi-coding.ts` validation and SDK system-entry checks. Do not leave the existing global `codingSessionTools` installed for every job. Changes in live control ownership close admission; they do not silently rewrite a saved model/tool identity. Text-only models receive bounded accessibility text and snapshot-bound element tokens. At dispatch, validate agent-origin actions against that immutable observation mode. Text-only models may perform semantic actions only on supported elements; a canvas or inaccessible app reports image-required/unsupported instead of inviting guessed coordinates. Image-capable models receive bounded image content and the matching text/geometry. Apple owners can see the preview in both modes. Native model selection says "Accessibility controls" or "Screenshots and accessibility" with a short capability explanation. Normal readiness and model selection are product capabilities, not rollout flags.

## Keep images out of durable text checkpoints

Existing `operationResult` and `codingToolResult` are text-only, and `job-native-results.ts` bounds the projected result to 4096 bytes. Extend settled computer results as typed delivered/refused variants with bounded text plus intact target, capture/snapshot identity, geometry, refusal metadata and image artifact references. Keep uncertainty in the existing JobOperation uncertain state, not an isError boolean or a completed success. That state suspends further Pi cycles/mutations until existing explicit recovery settles it; owners may inspect read-only previews. Do not fabricate a normal uncertain tool result or kill/relaunch the worker as a way to repeat input. A typed structured reference survives the 4096-byte native projector unchanged; shorten only human summary/accessibility content at complete entry boundaries. Never head/tail-truncate IDs, tokens, digests or refusal codes. Native settlement consumes only agent-origin results; owner-input settlement remains command/history-only. Leave container/publication text paths coherent. Update `job-coding-results.ts`, `job-native-results.ts`, `pi-coding-state.ts`, `pi-coding-session.ts`, `pi-coding.ts`, `pi-channel.ts`, the worker boundary and result validation together. Do not put a frame URL into text and assume the provider can see it.

Persist only image references in checkpoints. Add owner/job-scoped PostgreSQL media metadata and bounded `bytea` rows through a new migration under `src/service/sql/`. This is the initial artifact store for immutable image bytes, with no new storage service. Limit retained media to 32 MiB per job and previews to one current unreferenced capture per physical desktop session shared across subscribers. Admit bytes transactionally against quota. Never evict media referenced by active checkpoints or unknown action recovery; when all quota is pinned, pause capture/model admission with a visible media-capacity reason. Include this table in backup, restore and owner erasure. Preview capture is ephemeral read-only telemetry and does not consume the mutation slot; model observations remain journaled tool results. At the existing trusted `pi-launch.ts` serve boundary, before `modelRuntime.streamSimple`, resolve only artifact references authorized for the saved tool-result slots from the controller-provided reference registry. Validate MIME/dimensions/digests and build the ephemeral Pi/provider image content blocks in the trusted parent. The confined subprocess keeps references and receives no media-store credentials or fetch access; it cannot authorize new image IDs through arbitrary text. Apply requireCodingInput to the hydrated context and preserve the existing final onPayload check at pi-launch.ts:217–220. Hydrated image bytes stay outside returned checkpoints and durable SDK session validation. Prove exact SDK serialization/tool-call pairing in the first image fixture before downstream image mode work. Episode rollover preserves unresolved operation IDs and never opens a new proposal slot for unproven input. Split durable reference schema from hydrated SDK message schema. Update the channel payload limits, transcript/source validation and checkpoint comparison so hydration changes only the allowed representation, not call identities, text or historical receipts.

Plan image policy: at most the latest two model observations in a request, each <=512 KiB encoded image, <=1600-pixel long edge and <=2.56 megapixels, with a 2 MiB total hydrated payload cap. Driver capture/preview may be up to 2 MiB; produce a distinct immutable model rendition before storing its reference. Reference both capture digest and rendition digest, never silently rewrite an existing artifact. Match model-specific limits if smaller. Older images become explicit text summaries plus durable references. Select deterministic renditions against the actual remaining final request budget, including base64/JSON expansion and all text/tool framing. Try the newest capture first, reduce to one image when necessary, and downsize/recompress a new immutable rendition until it fits both admission stages. Use stable size tiers with a documented minimum legible rendition. Never drop the current observation while continuing as if the model saw it. If removable history prevents fit, use existing episode rollover once before request construction. If even the current observation plus mandatory context cannot fit at the minimum rendition, return a single `computer_observation_too_large` input failure and do not loop rollovers. Storage maximums are not guaranteed send sizes: two 512 KiB images cannot fit the 600,000-byte conservative context ceiling by themselves. Missing/corrupt/expired bytes produce an actionable model-input failure, never an unrelated current screenshot.

`pi-coding-context.ts` currently charges serialized bytes as tokens. Keep that conservative admission bound or add a documented model-specific image charge only after a real provider payload probe. Check BOTH rendered context and final actual provider request bytes. The 2 MiB checkpoint cap remains independent from image bytes. Verify the final selected provider accepts image tools on its exact endpoint; catalog declaration alone is insufficient. A fixture assertion of image bytes and tool-call pairing is necessary, and real-provider qualification is mandatory before advertising screenshot readiness for that exact profile, descriptor digest, endpoint and payload revision. Store the qualification identity with model readiness. A changed descriptor, endpoint or image-payload revision invalidates it. A missing qualification produces a truthful setup/readiness reason rather than a rollout flag or silent model switch.

## Separate preview from action evidence

A live preview is ephemeral and latest-only. A desktop observation used by a model or action has immutable capture identity and retention through its operation/recovery lifetime. Durable history stores compact action summaries and frame references, with actor, app/window, delivery mode, requested time, confirmed status and uncertainty. A preview captured later never replaces evidence for an earlier action. Thumbnail loading is lazy and bounded. Never log screenshot bytes, typed text or accessibility trees in general telemetry. Disable Driver SDK payload/debug logging in the adapter and scrub connector crash/proof summaries to IDs, phases and fixture-oracle outcomes.

Extend `packages/client/src/jobs.ts` snapshot/artifact/event unions, `job-tool-observation.ts` and existing AG-UI snapshot generation. Reconnect fetches a current snapshot plus paged history and resumes observation without effects. Existing `JobObservationReducer` replaces snapshots while preserving paged history. A history cursor must never advance because unsupported frames were ignored. Cross-owner image fetches fail. No continuous screenshot retention by default. Keep referenced captures while unresolved receipts require them; unreferenced previews expire after 60 seconds, completed action images after seven days unless a job/recovery retention rule keeps them longer. Deletion erases media as well as metadata under the existing owner erasure flow.

Add `tests/service/computer-model.test.ts`, `computer-media.test.ts`, and `tests/fixtures/computer-record.mts` (new); mirror bounded wire fixtures into Apple test resources as existing jobs-record does. Verify text-only mode sends no image, image mode sends exact artifact bytes, stale/corrupt images fail, maximum stored images are deterministically reduced to fit both budgets, irreducible input fails once without repeated rollover, output references survive worker restart, 100+ action history stays bounded, and separate observers cannot execute tools. Run existing `node --test tests/service/pi-coding.test.ts tests/service/job-context-budget.test.ts`, new suites and `npm run test:jobs:history`. Portable Swift replay must consume the same recorded wire data.


# PLAN FILE 05-native-computer-experience.md

# Make the desktop part of the native conversation

WP5 begins with WP2 contract fixtures; live mutations require WP3 and model journeys require WP4. Extend the existing Apple workspace, command journal and job view. Create no second conversation store or independent desktop agent.

## Product flow

1. In Devices and connection, list enrolled computers with names, OS, readiness and last seen time. Pairing provides a short host command/code with copy support and expiration. Explain which computer is being shared. A locked or permission-blocked Mac has a direct next step tied to CuaDriver.app, not an endless spinner.
2. New agent/job creation lets the owner choose a ready computer and an observation-capable model. Show the host and observation mode before Send. Busy hosts say which job holds them. Changing selection requires explicit confirmation before creation, not silent fallback after failure.
3. During work, keep the conversation, current action and desktop visible together. The header persistently distinguishes the viewing device from the controlled computer: "Viewing on <device> · Controlling <computer>". Carry the target into job selection, Take Over and input confirmation. Never infer locality from a host name, address or network proximity. Use "This Mac" only if a verified device/host association exists; this milestone can always use the explicit enrolled-computer label without claiming locality. Show operating system, app/window, agent versus owner control and connection freshness. The first meaningful view can show text state before the image loads.
4. Take Over displays yielding immediately and becomes interactive only after a confirmed owner-control receipt and fresh capture. The owner can click, type, press keys and scroll. Return to agent is explicit. The conversation remains usable while inspecting the desktop.
5. Permission, lock, offline, unsupported action and unknown outcome states each explain what happened and expose the relevant action. Reconnect checks status; Retry repeats the same saved intent only where the server receipt contract permits it. An uncertain click never gets a generic Repeat button.

## Layout and interaction contract

On Mac, extend `CrewJobView.swift` with a resizable split view: conversation/composer and desktop inspector. Preserve split ratio, selected display, zoom and conversation scroll across reconnect. Keep Stop and control ownership visible without scrolling. Use normal system materials, native focus, selectable text, SF Symbols and platform toolbars; no terminal output as primary progress UI.

On iPad use an adaptive two-column layout in regular width. At compact widths present a Desktop tab/sheet while retaining the same JobScreenModel, draft and transcript position. On iPhone the conversation is primary and an expanding desktop card opens a full-screen viewer. The bottom action bar contains control ownership, Take Over or Return to agent and Stop. Rotation and presentation changes do not create subscriptions or journal actors twice.

Use `ComputerScreenModel.swift`, `ComputerPresentation.swift`, `ComputerFrameLoader.swift` (new under existing CrewCore) and `CrewComputerView.swift`, `CrewComputerHostsView.swift` (new under CrewViews). Keep job orchestration in existing `JobScreenModel.swift`, `CrewWorkspace.swift` and `NativeCommands.swift`. Extend `JobActions.swift`, `CanonicalCommandJSON.swift`, `CommandJournal.swift`, `NativeWire.swift`, `NativeREST.swift` and contract validation for new intents. Keep one shared actor per endpoint/device across windows. Reuse existing Keychain and authentication failure paths. No Cua Swift SDK dependency or desktop permissions in the viewer-only mobile app.

Preview displays a captured-at age and explicit "Live", "Updating", "Offline · last image", or "Locked" state. "Live" means capture age <=2 seconds, active host readiness, matching session/geometry and a valid driver token; otherwise mark stale. This is a visual freshness threshold, not proof an action succeeded. New frames do not shift the pointer target under an admitted click. Stop background image subscriptions without changing job intent. A client offline banner and host offline state are separate.

In owner-control mode, map pointer/touch coordinates through fit/zoom/letterboxing, display scale, display origin and rotation into the exact capture coordinate space. Bind every input to captureId, geometry and epoch. Reject stale or changed captures before input. Use a visible tap cursor and explicit click versus pan mode on touch screens. Offer a text-entry field with explicit Send, a short key palette for Return/Escape/Tab and scroll controls. Disable auto-submit on field focus or keyboard dismissal. Keep at most one journaled owner-input command awaiting a receipt. Further text stays in the composer; there is no queued keystroke/tap flush. A refusal restores the exact draft and only explicit Send creates the next intent. No timer, focus loss, foreground or reconnect sends it. Preserve exact Unicode text. Do not store user input or secrets in general diagnostics.

Fresh capture requirement for input: <=2 seconds, same desktop session/target and unchanged geometry. The host measures capture age with its monotonic clock and saved capture identity; do not trust client-supplied timestamps or wall-clock synchronization for input authorization. If the driver imposes stricter token/capture validity, use that. A stale rejection asks the owner to inspect the new frame and choose again. Never remap old queued taps to a new frame. For permission/offline/unknown states, disable input while keeping transcript and host help accessible.

Action cards use plain language such as "Typing in Notes", then "Input delivered" or "Outcome unknown". Details contain target, timestamp and attempt identity for debugging. Questions and approvals appear inline at their action, with draft text retained. Pause requested, Stopping and Stopped stay distinct. New visual feedback must not fabricate confirmed server progress.

## Observable quality bar

All touch controls are >=44×44 points. VoiceOver and the control header identify who holds Crew input authority, without claiming to lock out the physical keyboard. VoiceOver announces control ownership and meaningful state changes without reading every preview refresh or token. An accessible action description and bounded element list complement the visual preview. Test Dynamic Type through accessibility sizes, VoiceOver, keyboard-only operation, high contrast, Reduce Motion, light/dark appearance, landscape and split view. Do not rely on color alone or animate cursor movement when Reduce Motion is on.

Targets for qualification, not claimed measurements: visible pending state within 100 ms of a local action; first usable job text within 1 second of a fixture connection; preview within 2 seconds on the documented local-network fixture; no accumulating frame tasks; one decoded current frame plus one incoming frame; native frame cache <=32 MiB. Record device, fixture latency, sample counts and raw timings with results. If targets fail, simplify UI/work or improve transport before declaring Done. A preview refreshed at one frame per second must not be described as video.

Add fixture scenarios for a Mac viewing itself without an unverified locality claim, a Mac viewing another Mac or Linux, mobile viewers, ready Linux/Mac, permission required, lock/wake, host offline, stale capture, text-only model, control conflict, yielding, pausing with an active action, confirmed paused with owner input disabled, unknown click, lost Take Over reply and Stop while input is active. Extend `JobScreenTests.swift`, `CommandJournalTests.swift`, `ObservationTests.swift`, `JobPresentationTests.swift`, and `apps/apple/Tests/UI/CrewJourneys.swift`; add `ComputerScreenTests.swift` and `ComputerGeometryTests.swift` (new). Geometry tests check retina, negative display origins, letterboxing, zoom and rotation using fixture state.

Run `scripts/test-apple-core`, `scripts/verify-apple macos`, and `scripts/verify-apple ios --destination <simulator-uuid>` on both an iPhone and iPad simulator. Capture screenshots and recordings for ready/pending/error states. The UI proof must type an instruction, observe the agent change the fixture, Take Over, enter a second value, Return to agent and verify a third value, with no duplicate effects after reconnect. Live host integration is WP6; fixture UI tests alone do not qualify TCC, desktop delivery or physical-device behavior.


# PLAN FILE 06-platform-proof-and-delivery.md

# Qualify the complete cross-platform journey

WP6 depends on WP1–WP5. Ship the computer path directly after passing gates. No feature flags, compatibility path or silent production fixture mode. This planning session performs none of the following implementation or deployment actions.

## Build one repeatable proof

Add `tests/proof/computer-use/` (new under existing proof directory), containing a local browser/desktop fixture with an independent state endpoint, a host process launcher, fault injection and evidence collection. Add `scripts/verify-computer-use` (new), accepting explicit target host and platform. It must refuse an incorrect platform/session and never install or provision remote machines automatically.

The proof uses real Cua input and actual Crew gateway, PostgreSQL, Temporal and durable native job execution, with a controlled model fixture first. Observe before acting, mutate a unique field, and independently read fixture state. Then drop a reply, reconnect the host and two native observers, and prove only one physical mutation occurred. Perform owner Take Over through the Apple UI, enter a value, return control and observe the next agent action. App background/foreground, multiwindow reopening and observer restart cause no effect. A separate required real-provider journey qualifies each profile/endpoint/payload revision advertised as screenshot-capable. Show the provider a fixture fact available only in the image and verify its answer through the production Pi payload path. Record exact descriptor, endpoint, image digest, payload revision and observed result without credentials. Run this on qualification/requalification, not every CI build. A controlled model success cannot satisfy this release gate.

Run the same scenario on a Linux X11 graphical session and an actual logged-in Mac with CuaDriver.app permissions. Test Pause during an admitted action, no new model/owner input while paused, explicit Take Over from paused, and Return before agent resume. Test missing Accessibility, missing Screen Recording, locked desktop, sleep/wake, driver exit, host loss, network partition, stale capture, unsupported background route, mismatched package version, host journal loss, owner revocation and server/worker restart. Do not cancel the entire installed Driver app to fake cancellation of one agent's session. Use a disposable test user and fixture data. Record whether each fault was tested on real desktop or controlled transport.

The server remains Linux. Cross-platform acceptance includes Linux server→Linux host, Linux server→Mac host, Mac app→both hosts, and iPhone/iPad client→both hosts. Local Mac app and Mac host may share a machine but remain separately enrolled/permissioned processes. Headless Linux without a display fails with "No graphical session" rather than appearing ready. Native jobs are the delivered agent lane. Other engine lanes are explicitly absent from the advertised computer-capability list.

## Package with OS-appropriate lifecycle

Provide host setup and diagnostic commands from the standalone package. macOS installation uses a per-user LaunchAgent for the connector and a separately installed supported CuaDriver.app identity. Launch at graphical login and report sleeping/locked/offline accurately. Linux uses a graphical-session user service rather than a root system daemon inheriting random DISPLAY variables. Install only the pinned artifacts with checksums, show permission/setup next steps, and expose uninstall/revoke that first closes admission and retains uncertain receipts. Do not add the Linux root package to Mac setup.

Add `.github/workflows/computer-use.yml` (new). Run contract, package, SQL, portable core and fixture UI checks in appropriate existing environments. Keep actual Mac graphical/TCC qualification as an explicit interactive host gate with recorded evidence if a hosted runner cannot provide it. Report skipped desktop lanes as not run, never green platform support. Architecture support requires the applicable actual binary tests; unsupported architectures are refused during setup. Update active README, docs/native-clients.md, docs/coding-service.md, docs/coding-runtime.md and apps/apple/README.md with actual matrix and commands. Add docs/computer-use.md (new) as the operator/user reference.

Telemetry carries owner-scoped IDs, epoch, host readiness transitions, action phase/duration, refusal reason, queued preview count, capture age and reconnect count. Do not emit image contents, full accessibility trees, typed text or credentials. A user-facing activity log distinguishes owner input from agent actions. Avoid adding a separate observability platform.

## Gates and rollback

Run existing Linux checks `npm run build:client`, `npm run typecheck`, `npm test`, `npm run test:client`, `npm run check:openapi`, `npm run test:api`, `npm run test:jobs:history`, relevant SQL/recovery suites, and new computer suites. List the new `node --test tests/service/computer-operations.test.ts tests/service/computer-control.test.ts tests/service/computer-recovery.test.ts tests/service/computer-model.test.ts tests/service/computer-media.test.ts tests/service/computer-hosts.test.ts` invocation explicitly in computer-use.yml; root npm test does not discover these automatically. Run `scripts/generate-apple-client --check` and Apple checks on their required hosts. `scripts/verify-computer-use --platform linux-x11 --host <host-id>` and `--platform macos --host <host-id>` are proposed proof commands. Store hashes, stdout summaries, fixture state and native UI recordings in a private evidence directory; never commit captured personal desktop content.

Stop/go: no general release until both host baselines complete the positive and failure journeys, Apple app UI checks pass on Mac/iPhone/iPad, and unknown-action/takeover races preserve one physical input authority. Every advertised screenshot-capable profile/endpoint/payload revision must have the required real-provider visual-fact evidence. A missing real Mac host blocks release qualification, not local implementation of the other packages. No new upstream contract or external request is required.

Rollback stops new computer jobs, revokes/drains host admission and reconciles outstanding attempts, then reverts the code/package deployment as a whole. Retain PostgreSQL receipts, host journals and needed captures. Never down-migrate away uncertainty or restart an old binary against an unsupported schema. With no users, rebuild disposable dev installs where necessary after preserving evidence. Do not create a feature flag as rollback.


# PLAN FILE 07-execution-handoff.md

# Execute the plan in verifiable units

This handoff is a draft until the overview is Ready. Planning has not implemented, tested or deployed computer use.

| Order | Package | Changes and interface | Prerequisites | Verification |
| --- | --- | --- | --- | --- |
| 1 | [WP1](01-qualify-cua-and-retire-deskhand.md) | Exact Cua pin/probe; standalone host package; remove Deskhand; preserve/rename generic boundary checker | Complete missing planning seats | Real Linux/Mac fixture probe; existing typecheck |
| 2 | [WP2](02-computer-contracts-and-host-connection.md) | Computer schemas; enrollment; transport; SQL; generated TS/Swift API | Pinned WP1 adapter contract | Cross-owner/pairing/transport tests; generation freshness |
| 3 | [WP3](03-durable-actions-and-control.md) | Journal backend; host executor; epochs; owner commands; drain/recovery | WP2 | SQL races; duplicate/fault proof; maintenance/restore |
| 4 | [WP4](04-model-observation-and-history.md) | Pi reference hydration; model modes; image/history storage | WP2–3 | Actual provider payload fixture; history wire replay |
| 5 | [WP5](05-native-computer-experience.md) | Native computer selector/preview/control; geometry; accessibility | WP2 fixtures, WP3 mutations, WP4 model flow | Swift core; Mac/iPhone/iPad UI journeys |
| 6 | [WP6](06-platform-proof-and-delivery.md) | Real desktop proof; install lifecycle; CI/docs; release qualification | WP1–5 | Linux and Mac positive/fault matrix and native recording |

Keep shared-contract changes and their generated clients together. Host adapter and Apple presentation may proceed independently after WP2 fixtures are committed. Only one worker owns schema migration numbers and generated outputs. Never share one mutable desktop across parallel tests; use isolated logged-in sessions or serialize tests for that host. Do not parallelize agent/owner mutation lanes within one desktop.

## Resolve planning blockers first

Read [panel environment](research/panel-environment.md) and the overview's exact coverage state. The Claude CLI must authenticate through the user's existing subscription (`claude auth login`). This is not a request to use an API key. Rerun doctor with the real installed Cursor version on PATH, then obtain the missing Opus proposal in a new output directory. Read it fully and reopen provisional selection. If evidence or constraints materially change, refresh the shared packet and regenerate all three proposals.

Finish independent refinement from all three seats against the same complete snapshot. Disposition every material finding with repository evidence. A changed design requires one focused follow-up from all three. Verify the application-context digest and local links. Mark Ready only after missing coverage and material findings close. Do not start implementing this draft through plan-pr-loop while it says Blocked.

## Definition of done

A native owner selects a named Linux or Mac computer and a capable durable agent, sees the agent work in one conversation with fresh desktop observations, takes exclusive control, types/clicks/scrolls, returns control, and receives confirmed action status. Reconnect, crash, lock, sleep, permission loss and app backgrounding never repeat a mutation or claim success without evidence. Server receipts and host attempts explain uncertain effects. Native layouts and assistive technology remain usable at all tested sizes. Both real host baselines pass, generated clients are current, and current documentation describes the qualified matrix.

Deferred: Windows hosts, full server portability to Mac, Cua-managed VM/image/Spaces infrastructure, audio/video streaming, automatic app/credential teleport, arbitrary shell/MCP tools on hosts, all historical engine integrations and unsupported Wayland/architecture claims. These are not feature-flagged paths.

No commit, push, PR creation, tracker filing, provisioning or app publication occurs as part of this planning request.
