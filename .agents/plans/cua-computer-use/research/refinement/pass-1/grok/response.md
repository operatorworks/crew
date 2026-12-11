The selected design can meet both scope assumptions. The Linux gateway stays the Linux control plane, Linux and Mac graphical hosts dial in with Cua Driver, and only durable Pi jobs gain computer tools. No replacement architecture is needed. The corrections below keep that shape and close execution gaps that would drop, duplicate, or mis-attribute input.

## Scope assumptions

**Linux server, Linux and Mac computer hosts.** This holds. Root packaging, `/proc`, and Landlock stay on the Linux server. `packages/computer-host` is the only process that loads Cua Driver, on a logged-in Linux or Mac desktop. iPhone and iPad stay clients. The first Linux baseline is X11; Sway, GNOME, KDE, and untested CPU architectures stay unqualified until the same proof passes. That matches the driver evidence and does not hide a server port to macOS.

**Native durable Pi agents.** This holds. Computer actions enter through the existing Pi job journal. Claude, Codex, Cursor, and OpenCode stay out of the capability list until they use that same dispatch path. Ambient Cua MCP is the wrong integration: it would bypass receipts.

## Coverage map

| Requirement | Plan location | Acceptance | Coverage |
| --- | --- | --- | --- |
| Agents use current Cua Driver, not deprecated `cua-computer` / `cua-agent` or Spaces | Overview; WP1; WP7 deferred list | Pinned 0.73.7 / `fb3fb6b9` changes an independent fixture; a transport success alone fails; missing contract stops WP2 | Covered |
| Linux and Mac hosts | Overview; WP1; WP6 | Same positive and fault journey on real X11 and on a Mac using `CuaDriver.app` | Covered |
| Server remains Linux; hosts and Apple clients are the Mac/Linux split | Overview; WP1; WP6 | Root `os` stays linux; host package allows linux and darwin; no `/proc` or Landlock port | Covered |
| Durable Pi only; other engines excluded | Overview; WP4; WP6; WP7 | Advertised computer capability lists only the native durable lane | Covered |
| No users, no compatibility backend, no feature flags | Overview; WP1; WP6 rollback | Deskhand code, vendor, corpus, and workflow removed; checker renamed and non-Deskhand rules kept | Covered |
| One native conversation with desktop preview | Overview; WP5 | Mac split view, iPad adaptive split, iPhone presented desktop | Covered |
| Preserve draft and scroll across reconnect and presentation | WP5; `JobScreenModel.restore` | Same `JobScreenModel`; rotation does not create a second journal actor | Covered |
| Show current host, app, and action | WP5 header and action cards | "Typing in Notes", then delivered or unknown | Covered |
| Distinguish this device from the computer receiving input, including a Mac app and Mac host on one machine | WP5 step 1; WP6 same-machine note | — | **Missing acceptance.** Sharing copy and separate enrollment are specified; no criterion that local device and remote desktop stay distinct |
| Live preview freshness is separate from action outcome | WP5 | "Live" is age plus readiness; cards say delivered or unknown | **Partial.** Thresholds disagree (3s badge vs 2s input) |
| Reconnect, foreground, and open do not resubmit | Overview; WP5; WP6 | Read-only status check; uncertain click has no Repeat | Covered in prose |
| Pause, Stop, Take Over, Return | WP3; WP5 | Take Over enables input only after a confirmed owner receipt; Return and Stop are explicit | **Partial.** Pause is specified in prose and absent from the overview acceptance row and from the WP5/WP6 scenario lists |
| Confirmed exclusive control and cross-device conflict | WP3; WP5 | Drain before owner epoch; other device must transfer through the same barrier | **Partial.** Lease expiry has no state; exclusivity is not keyed to a single desktop-session identity |
| Pending versus confirmed versus unknown | WP3; WP5 | Yielding copy, distinct Stopping, unknown without success | **Partial.** Existing results are `{text, isError}` and a failed Pi dispatch kills the worker |
| VoiceOver, keyboard, Dynamic Type, Reduce Motion, 44pt, permission/offline/locked/unsupported | WP5 | Those states are in the journey list; targets are measured, not claimed | Covered |
| Bounded media and timeline; no screenshot base64 in AG-UI or checkpoints | WP2; WP4 | 64 KiB JSON, 2 MiB binary, references in checkpoints, paged history | **Partial.** Preview retention is per viewer in WP2 and per host in WP4 |
| Accessibility observation versus image capability | WP4 | Text-only models get element actions; image models get renditions; owners see preview in both | **Partial.** Live provider qualification is both required and optional |
| Window and display ids stay lossless strings; click carries target, capture identity, and delivery mode | WP1; WP2; WP3 | Large window ids in `tests/service/computer-hosts.test.ts` | **Partial.** Branded ids are not split into Crew UUIDs and opaque driver tokens |
| Delivery is not business success; timeout is unknown; no automatic replay; session expiry is not a fence | WP1; WP3; WP6 | One fixture mutation after a dropped reply | **Partial.** Model-visible uncertain results and tombstone lifetime are unspecified |
| Journal stays authoritative; narrow adapter; no second agent runtime | Overview; WP3 | `JobToolRelay` / `JobOperations` claim before send | **Partial.** WP3 also tells the worker to construct a computer client; the overview arrow dials out |
| Integrate `job-native-results.ts` and `job-coding-results.ts`, not only `pi-coding-state.ts` | WP4 | Image bytes absent in text mode; exact bytes in image mode | Covered as a file list; truncation behavior is not constrained |
| Reproduce the Pi catalog from the lock | WP1; WP4 | Clean-install catalog check | Covered |
| Rename the boundary checker; delete only Deskhand rules | WP1 | Existing broker/runtime checks still fail closed | **Partial.** The new driver import direction is not added |
| Correct test filenames | WP4 | `pi-coding.test.ts`, `job-context-budget.test.ts` | **Partial.** WP5 also extends `JobPresentationTests.swift`, which is not in the known inventory |
| Independent fixture proof; do not claim unrun tests | WP1; WP6; overview | Real desktop gates; skipped lanes stay not-run | Covered |
| Zod discriminated unions at the external boundary | WP2 readiness and control variants | Cross-owner and bounded-frame tests | Covered |
| Generated OpenAPI and Swift clients only | WP2 | `generate-openapi.mjs`, `generate-apple-client --check` | **Partial.** `npm run openapi` is not a known command |
| Host credential handling, revocation, and no secrets in logs | WP2; WP4; WP6 | Keychain or private host store; telemetry field list | Covered, with adapter debug logs unspecified |
| Installation drain, restore, and maintenance do not start mutations | WP3 | Maintenance and restore tests | **Partial.** Computer coverage is not defined for jobs with no computer binding |
| Early probe before downstream methods; stop if 0.73.7 lacks the contract | WP1; gate I1 | Probe evidence, then same-owner pin correction | Covered |

## Findings

### 1. Blocking — dispatch rides a host-opened socket

**Location:** Overview diagram; WP2 "Connect hosts through the Crew gateway"; WP3 dispatch.

**Evidence:** The diagram draws the journal connecting outbound to the host. WP2 says the host opens one TLS WebSocket to `GET /v1/computer-hosts/connect` so the desktop does not listen. `CuaDriver.connect(socketPath)` is a local socket on that desktop. The Linux root package cannot load the Mac driver.

**Failure mode:** The implementer adds a server dial-out or a host listener. Hosts behind NAT never attach, or the server imports `@trycua/cua-driver` and calls `create()` on Linux.

**Correction:** The host process dials the gateway and connects locally to the supported `CuaDriver.app` or Linux session daemon. Server dispatch writes only on that live connection. With no connection, the claimed attempt waits for reconciliation. WP2's channel carries no second attempt store.

### 2. Blocking — PostgreSQL remains the only control authority

**Location:** WP2 `ControlState`; WP3 drain, Stop, and recovery; WP6 revocation.

**Evidence:** The plan assigns control authority to PostgreSQL, then has the host persist the new epoch after drain. `JobToolRelay` can already have a claimed start before any network send. Heartbeats are explicitly insufficient to prove drain. Overview recovery requires one effect or visible uncertainty.

**Failure mode:** The host activates an owner epoch while the server still shows yielding, so both origins send input. A claimed agent action is transmitted after Take Over. A missed heartbeat marks Stopped or advances the generation while a click can still land. Disconnect uses an undefined lease and resumes the agent, or leaves a state the UI cannot name. A completed job never releases the desktop, or Stop releases it before drain, and a second job binds the same session.

**Correction:** The host records drain evidence and enforces the last server-committed epoch. It admits no input while a drain or epoch acknowledgement is outstanding. Yielding immediately closes new model reserves and unsent claims; those unsent claims become fenced with proof the driver was not called. Only attempts the host journal marks as driver-invoked are drained. Stop and Take Over stay pending until that evidence arrives. Disconnect keeps the current owner epoch, closes new owner input, and waits for the same device, an explicit transfer, or Return. A terminal job releases the desktop binding only after coverage says nothing can still deliver. Uncertain attempts have no timeout that creates a new epoch.

### 3. Blocking — one admission path, and the server never loads the driver

**Location:** WP3 `JobToolRelay`, `coding-worker.ts`, `job-activities.ts`; WP1 import check.

**Evidence:** The relay's proposal path calls `reserve` and `claimStart` with `operationFirstStartProtocol`. The `owner_linked` branch calls `claimLinkedStart` and does not pass that protocol. Computer tools are required to use `sql_nonce_v1`. `codingAcknowledgement` means a proposal with no effect. The driver package is in-process native code. The checker rename keeps current rules and adds no driver rule.

**Failure mode:** Owner `computerInput` skips the nonce receipt, or the HTTP command handler sends straight to the host. A Temporal retry or worker tool callback calls the driver again. A computer tool is completed with `CREW_PROPOSAL_ACK_WITHOUT_EFFECT` while a click is in flight. The root service depends on `@trycua/cua-driver`.

**Correction:** Model tools and owner `computerInput` both reserve one operation, then `claimStart` with `sql_nonce_v1`, then `JobEffects.dispatch`. Owner origin is `(deviceId, commandId)` on that operation. The worker receives the computer backend only as the effects dependency. The renamed boundary checker rejects `@trycua/cua-driver` under `src/service` and rejects server confinement imports from `packages/computer-host`. Protocol types in `packages/client` are the shared surface.

### 4. Blocking — coverage conjunction and desktop identity

**Location:** WP3 coverage and binding; `effectsCoverageActive`, `effectsCoverageHasNoWriters`, `effectsCoverageSettled`.

**Evidence:** Those predicates require runtime, broker, and allocator together. They treat an uncertain allocator attempt as drained only when it carries settlement. Existing jobs have no computer rows. The plan says a successor generation cannot rely on a heartbeat, and that one desktop is exclusive because the driver does not isolate focus.

**Failure mode:** Every current job stays unsettled because computer coverage is missing, or a bound computer is omitted and a new generation runs while input can still deliver. Exclusivity is enforced on `hostId`, so two enrollments of one graphical session both look legal.

**Correction:** Jobs with no computer binding or unfinished computer attempt keep today's three-backend predicates. A bound or unfinished computer adds a fourth conjunct: an attempt that might still deliver is a writer; an uncertain attempt counts as drained only with host evidence that the driver was not invoked or cannot deliver further. The unique active binding is the probed desktop-session identity. A second pairing for that session returns the existing host or a typed conflict. WP1 records the session key the lock uses.

### 5. Blocking — hydrate images on the trusted side of the Pi channel

**Location:** WP4 hydration; `pi-channel.ts`; `pi-coding-state.ts`; `pi-coding-context.ts`.

**Evidence:** `codingToolResult` is one text block. `HostFrame` dispatch results are `{text, isError}`. The worker is confined and must not fetch frames. Checkpoints are capped at 2 MiB and must store references. Catalog corroboration gives `glm-5.3` text only and `glm-5.3-flash` images up to 2000 pixels and 4,718,592 bytes. The plan also says to update the worker boundary.

**Failure mode:** The worker hydrates from PostgreSQL, the checkpoint schema strips image blocks, or image bytes are stored in the durable checkpoint. The context budget runs on the reference payload and the provider request exceeds the limit. Text-only `glm-5.3` is sent a screenshot.

**Correction:** Durable checkpoints and dispatch results keep artifact references. Trusted controller code builds an ephemeral provider body, checks rendered and final request bytes, and sends that body on the existing channel. The worker does not read media. The rendition is a new immutable object within the smaller of the plan caps and the selected model's limits. Text-only mode has no image part. Episode rollover preserves unresolved computer operation ids and does not open a second propose slot for an unproven action.

### 6. Blocking — computer results need a typed outcome the current text projector cannot represent

**Location:** WP3 uncertain results; WP4 `job-native-results.ts` and `job-coding-results.ts`; `pi-channel.ts`.

**Evidence:** `operationResult` is text plus `isError`, with a 32 KiB ceiling. `projectNativeResult` head/tail-truncates into `codingToolResult` at 4096 bytes. `ask_owner` is already refused by that projector. A failed Pi dispatch kills the worker. A driver success is delivery evidence. A timeout after admission is unknown and is not permission to repeat.

**Failure mode:** Element ids, digests, or refusal codes are truncated, so a later click uses a corrupted target. Uncertainty is stored as `isError: false` and shown as success, or as `isError: true` and the model clicks again. The uncertain frame is treated as a failed dispatch, the worker dies, and recovery reissues the tool.

**Correction:** Computer observation and completion are a discriminated result: delivered, refused, or uncertain, plus intact structured target, capture, and digest fields. Text summaries are derived and may be shortened. Those structured fields are copied whole and are exempt from head/tail truncation. Uncertainty is a normal dispatch result that tells the model to observe and not repeat. While a mutation on that desktop is uncertain, a new mutation with the same target and input digest is rejected. The UI copy is "Outcome unknown" and there is no Repeat. Reuse `markUncertain`; do not add a second uncertainty flag.

### 7. Blocking — tombstones outlive redelivery

**Location:** WP3 host journal rotation.

**Evidence:** The relay redispatches by asking about the same attempt after a lost reply. The plan defers lifetime to "one documented shared expiry policy" and also says journal loss requires a new incarnation that rejects old action ids.

**Failure mode:** The host expires a tombstone while the server can still redeliver, and the driver runs the click again. Or the server expires an uncertain receipt and later reports success.

**Correction:** Unacknowledged and uncertain attempts have no clock expiry. A tombstone is deleted only after the server has stored a terminal receipt for that attempt: delivered, refused, or fenced without a driver call. Journal loss still forces a new incarnation and keeps the old ids rejected.

### 8. Blocking — Crew ids and driver tokens are different types

**Location:** WP2 branded `ComputerSessionId`, `CaptureId`, window identities.

**Evidence:** Crew ids in the existing contracts are lowercase UUIDs. Driver window ids may be bigints and must travel as lossless decimal strings. Snapshot and capture tokens are driver identities. Coordinates are valid only for the capture that produced them.

**Failure mode:** `z.uuid()` parses a driver session, snapshot, or window id, and every real click fails validation. Or a driver token is cast into a Crew capture id and the media row no longer matches the click.

**Correction:** Host, action, epoch, and Crew capture ids are lowercase UUID brands. Driver session, snapshot, window, display, and process tokens are opaque strings owned by the pin schema, converted only inside `cua-driver.ts`. Each action stores the Crew capture id and the driver token it was checked against.

### 9. Blocking — one preview object per desktop

**Location:** WP2 "one retained preview per viewer"; WP4 "one current unreferenced capture per subscribed host"; 32 MiB quota.

**Evidence:** Several Apple devices can watch one host. Image bytes are forbidden in AG-UI. Quota admission is transactional, and pinned media pauses model admission.

**Failure mode:** The server stores a 2 MiB preview per viewer, the quota fills, and model observation stops. Or one viewer's subscribe evicts the frame another device is showing.

**Correction:** The server keeps one current unreferenced preview per desktop session, shared by every subscriber. Viewer limits are client decode limits: one displayed frame and one incoming frame. Preview transfer uses the image lane and cannot sit ahead of drain or action acknowledgement on the action lane.

### 10. Blocking — image mode needs one qualification rule

**Location:** WP4 provider paragraph; WP6 optional live journey; `docs/computer-use.md` matrix.

**Evidence:** The installed catalog is corroboration only. No provider call was made. WP4 says the endpoint must be shown to accept image tools and that live qualification is optional.

**Failure mode:** The matrix advertises "Screenshots and accessibility" from the catalog alone, or image mode is blocked forever because the live check is optional and required at the same time.

**Correction:** Accessibility mode qualifies on the fixture without a vision call. Image mode is advertised only after three records exist: the clean-install catalog, a fixture of the exact rendition bytes at the provider-request boundary, and one live acceptance against the selected endpoint. The fixture journey remains the release proof for desktop delivery.

### 11. Improvement — one freshness predicate

**Location:** WP5 "Live" at 3 seconds and owner input at 2 seconds.

**Evidence:** The plan defines both thresholds. Stale input must be rejected and chosen again.

**Failure mode:** The badge says Live at 2.5 seconds and the click is rejected. The owner retries on the old frame.

**Correction:** The badge uses the same predicate as input admission: ready host, same session and geometry, and capture age within the stricter of 2 seconds and the driver's token lifetime. A staler frame is labeled with its age and input stays disabled until the owner selects the new frame.

### 12. Improvement — local device versus remote desktop

**Location:** WP5 product flow; WP6 same-machine Mac.

**Evidence:** The UX outcome requires a clear local versus remote target. The plan explains which computer is shared and shows host, OS, and window.

**Failure mode:** On a Mac that both runs Crew and hosts the desktop, owner input looks local to the app under the finger. Take Over is applied to the wrong machine.

**Correction:** Add an acceptance check that the job header names the enrolled computer as the input target and names the viewing device separately, including the same-machine case. VoiceOver uses that same distinction.

### 13. Improvement — Pause needs the same proof as Stop

**Location:** Overview success table; WP5 scenario list; WP3 Pause prose.

**Evidence:** Pause is an explicit UX outcome. WP3 says Pause stops new admission and an admitted action finishes or stays uncertain. The scenario lists cover yielding, Stop, and unknown click, and omit Pause.

**Failure mode:** Pause is implemented as Take Over, or as a flag that drops the in-flight action and lets the model continue.

**Correction:** Add Pause to the overview acceptance row and to the WP5/WP6 fixtures. The observable result is: new model and owner input is refused, the in-flight action remains pending or uncertain, and owner input stays disabled.

### 14. Improvement — client pending input is one journaled command

**Location:** WP5 "one in flight, a small visible pending input".

**Evidence:** The Apple journal owns exact unsent intent. Old queued input is rejected after a transfer. Reconnect must not resubmit.

**Failure mode:** A local keystroke queue flushes after the slot frees, after Return, or on foreground, and a second mutation is sent.

**Correction:** The client shows at most one command accepted into the journal and still awaiting a receipt. Further typing stays in the composer. Refusal restores that draft. Only an explicit Send submits it. Nothing sends on a timer, focus loss, or reconnect.

### 15. Improvement — exclusive control copy matches the driver

**Location:** WP3 physical-input limitation; WP5 control header.

**Evidence:** The plan states Crew exclusivity cannot stop a physical keyboard or other local automation, and that detectable local input closes agent admission. The UX outcome asks for confirmed exclusive control.

**Failure mode:** The UI says the computer is locked to the owner. A physical key arrives during owner control and the test calls that a failed exclusive lock.

**Correction:** VoiceOver and the header say who holds Crew input authority. When the driver reports local intervention, show that state and keep agent admission closed. Acceptance is the drain barrier and a single Crew origin, documented as the limit of Driver 0.73.7.

### 16. Improvement — verification names that already exist

**Location:** WP2 `npm run openapi`; WP5 `JobPresentationTests.swift`.

**Evidence:** Known commands include `scripts/generate-openapi.mjs` and `npm run check:openapi`. Known Apple tests are `CommandJournalTests.swift`, `ObservationTests.swift`, `JobScreenTests.swift`, and `CrewJourneys.swift`. `npm test` is an explicit file list. The supplemental note says `pi-coding-context.test.ts` does not exist; WP4 already avoids it.

**Failure mode:** The implementer calls a missing npm script, edits generated Swift, or waits on a Swift file that is not in the tree. New computer suites never run because `npm test` does not list them.

**Correction:** Generate with `scripts/generate-openapi.mjs` and gate with `npm run check:openapi` and `scripts/generate-apple-client --check`. Extend the known Swift tests, and add `ComputerScreenTests.swift` and `ComputerGeometryTests.swift` only as new files. Point the workflow at the `node --test` commands already listed for the computer suites.

### 17. Improvement — digest and log boundaries

**Location:** WP2 correlation digests; WP4 telemetry; WP6 proof artifacts.

**Evidence:** Effects and native results already use `canonicalDigest` / `canonical`. Telemetry forbids screenshot bytes, typed text, accessibility trees, and credentials. Proof runs on disposable desktop data.

**Failure mode:** Action idempotency uses `JSON.stringify` and disagrees with the journal digest, so a replay looks like changed bytes or a new action. The driver SDK debug log records keystrokes and screenshots.

**Correction:** Action, frame, and transport digests call the existing canonical digest. The adapter leaves SDK payload logging off. Process logs, crash reports, and proof summaries keep ids, phases, refusal codes, and fixture state, and omit image bytes, typed text, and accessibility trees.
