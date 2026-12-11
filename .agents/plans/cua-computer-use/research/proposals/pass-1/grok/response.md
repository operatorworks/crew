The durable Pi lane is the only engine that gains computer use. A Linux Crew server journals each desktop action once, and a separate computer-host process on a Linux desktop or a Mac executes that action through pinned Cua Driver `0.73.7`. The Apple app stays a REST and AG-UI client: one conversation, a bounded desktop preview, and confirmed exclusive control. Screenshot bytes stay out of tool results, checkpoints, and AG-UI.

This is the plan content for `.agents/plans/cua-computer-use`. It does not authorize implementation, deployment, or provisioning.

## Central idea

Computer use is a new physical effects backend, `computer`, beside `runtime`, `broker`, and `allocator`. Pi proposes a narrow, Zod-parsed tool call. `JobToolRelay` commits the start in PostgreSQL, then dispatches that attempt once. The computer host is the only process that loads `@trycua/cua-driver@0.73.7`. On macOS it only `connect`s to an already installed Cua Driver daemon. On a qualified Linux session it uses in-process `create()` from inside that graphical session. The server package stays Linux-only and never loads the driver.

The model sees accessibility text. The person sees a separate, bounded preview image. Cua success is stored as input delivery, which is not proof that the app did what the agent intended. A timeout or lost reply after input stays uncertain and is not dispatched again.

Initial engine coverage is the durable Pi job lane (`src/service/pi-coding*.ts` through `JobToolRelay`). Claude, Codex, Cursor, and OpenCode keep their current member-lane tools and gain no computer-tool plumbing. Cua Spaces, the Cua sandbox SDK, `cua-spacesd`, streaming, MCP (`cua-driver mcp`), Windows, a second agent runtime, and the Deskhand test backend are out of this design. Deskhand is deleted rather than adapted.

What runs where:

| Place | Role |
| --- | --- |
| Linux Crew server | PostgreSQL receipts, Temporal ordering, Pi session, relay, lease, media metadata. No GUI and no Cua. |
| Linux computer host | User-session Node process. Qualified sessions are X11 and Sway only. `create()` in that session. |
| Mac computer host | Node process using `connect(socketPath)` to installed CuaDriver.app, which holds Accessibility and Screen Recording. |
| CrewMac / CrewIOS | Existing command journal, observation, and SwiftUI. Controller on every Apple device. Computer host only when the bound host is this Mac. |

`src/service/hosts.ts` stays DNS matching. `job-model-worker.ts` stays the Linux server identity path (`/etc/machine-id`, `/proc`). The computer host does not use those files.

Upstream pin, from the packet, not from a local probe: npm `@trycua/cua-driver@0.73.7`, integrity `sha512-Cds3HWguDxumvdHn2ac1KN7vY1ADCGZ8ao6WwqLu3boMiwphNI3HN92lj5lgnhNNC5G5ZQK1hWu+s9FsRm+9Rg==`, tag `cua-driver-rs-v0.73.7` at `fb3fb6b9a05ac64c9a3775e226814aab2718a0c9`. HEAD `acd3a21c` has manifest contract `0.9.0`. Method lists used below are provisional until a host probe of `0.73.7` confirms them.

## Ownership of data and state

PostgreSQL, through the existing job-command and `JobOperations` owner, is the source of truth for admission, generation, attempt identity, delivery receipts, uncertainty, and the exclusive-control lease. Temporal only orders Pi work. It is not allowed to retry a desktop input by starting a second attempt.

Existing owners keep their state:

- Pi checkpoints stay in the Pi coding state owner. Tool results remain one text block, capped by the existing 32 KiB `operationResult` limit (`ask_owner` keeps its own cap).
- The Apple command journal still owns exact command bytes, draft text, and uncertain command identity. Reconnect, foreground, and open only read.
- `JobEffects` remains the dispatch facade. Computer use is a new arm on that facade, not a parallel orchestrator.
- OS permissions stay with macOS TCC on CuaDriver.app, or with the Linux session. The server stores the latest probe receipt and does not grant permissions.

Proposed state, labeled as proposed:

- One control lease per job, in PostgreSQL. Holder is `agent` or a branded `DeviceId`. Phases are `pending`, `confirmed`, and `released`.
- One computer-host registry row per enrolled host: platform, session kind, bound Apple `DeviceId` or none, latest readiness.
- Attempt admit log on the host, written before the driver call. It is evidence for “never admitted” versus “possibly delivered.” It is not a second job journal.
- Preview frames in a bounded media store addressed by digest. The Apple app fetches bytes only while the preview is visible.

A job with no computer binding has an empty computer attempt set. Empty means settled for cleanup. That is job data, not a feature flag. Non-computer Pi jobs keep file, candidate, and publication tools.

## Types, boundaries, and flow

Shared wire contracts live in `packages/client`, as Zod schemas that emit discriminated unions and branded ids. The server, the computer host, and generated Swift all parse those schemas. No unvalidated casts.

Proposed schemas in proposed file `packages/client/src/computer.ts`:

- Branded `ComputerHostId`, `SnapshotId`, `CaptureId`, `ElementToken`.
- `WindowId` and `DisplayId` as lossless decimal strings (`/^[0-9]+$/`), because window ids may be bigints.
- `computerBinding`: `unbound` or `host` plus `ComputerHostId`. Required on create. Absence is not an optional flag.
- `computerReadiness`: `ready`, `permission_required` (macOS `accessibility` and/or `screen_recording`), `daemon_missing`, `session_locked`, `session_asleep`, `logged_out`, `unsupported_session`, `offline`, `draining`.
- `computerSession`: `x11`, `sway`, or `macos_aqua`. Any other observed session is `unsupported_session` with the observed name stored as data.
- `computerTarget`: `window` (`pid`, `windowId`) or `desktop` (`displayId`).
- A click aim is either an element token bound to a `SnapshotId`, or coordinates bound to a `CaptureId`, and it always carries `target` and `deliveryMode`.
- `computerDelivery`: `delivered` (driver receipt digest only), `refused` (named reason, call not admitted), or `uncertain` (`lost_reply`, `timeout_after_input`, `drain_unproven`).

Provisional tool kinds, renamed to the probed `0.73.7` manifest before the catalog digest is frozen: `observe_accessibility`, `observe_capture`, and `click`. Further input methods are added only when that manifest lists them. `deliveryMode` becomes a Zod enum taken from the probe, not from HEAD’s manifest.

`physicalBackend` in `src/service/job-operation-contract.ts` gains `"computer"`. `effectsTarget` and `effectsObservation` in `src/service/job-operation-observation-contract.ts` gain a `computer` discriminant. Computer completion is its own variant. It does not reuse `containerExitEvidence`.

Catalog entries in `src/service/job-tool-catalog.ts` use the existing descriptor shape: `backend: "computer"`, capability `computer_observe` or `computer_input`, reconciliation `computer_delivery`, reservation `at_most_once_input` for click and `supersede_observation` for observe, recovery `refuse_repeat` for click and `new_snapshot` for observe. `operationFirstStartProtocol` puts computer input on `sql_nonce_v1`.

Assumption: `sql_nonce_v1` means the committed SQL start is the only dispatch. The relay comment supports that for the paths that use it. If the implementation read shows otherwise, computer input gets a dedicated nonce protocol with the same lost-reply rule, and it does not use `legacy_runtime`.

`packages/client/src/jobs.ts` gains three action kinds on `jobActionSchema`: `take_over`, `return_to_agent`, and `authorize_new_computer_attempt`. The last requires `acknowledgePossibleDelivery: true`, a fresh snapshot id, and the operation id it supersedes. New commands use new command ids. The same attempt is never dispatched twice.

Module boundaries:

- `packages/computer-host` is a separate package whose `os` is `linux` and `darwin`. It depends on the pinned driver and the shared contract. It does not import `src/service`, native C launchers, or Landlock.
- Proposed `ComputerEffects` in `src/service/job-computer-effects.ts` implements `dispatch`, `status`, and `acknowledge` for `JobToolRelay`. `status` reads the stored observation and does not call the driver.
- Proposed `ComputerControlLease` in `src/service/job-computer-lease.ts` is applied by the existing command transaction.
- Proposed `AdmitLog` and `connectSupportedDriver` live in the host package.
- SwiftUI in `CrewViews` renders snapshot fields already reduced in `CrewCore`. It does not talk to Cua. Generated `CrewAPI` is regenerated and not hand-edited.

Control flow:

1. The Apple app submits an existing job command. The journal is unchanged: observation never sends a command.
2. Pi emits a catalogued tool call. `parseCodingProposal` parses it with the tool schema.
3. `JobToolRelay.advance` commits the start, then calls `effects.dispatch` once.
4. The host claims that attempt id with compare-and-set. A second claim fails.
5. If the lease is not a confirmed `agent` holder, or any lease change is still pending or uncertain, the host returns a completed refusal and does not call the driver. Agent dispatch fails closed.
6. If readiness is anything other than `ready`, the host returns that readiness as a completed refusal. There is no background-to-foreground retry.
7. For a click, the host fsyncs the admit record, then calls the one allowlisted method with the bound snapshot or capture.
8. A refusal before admit completes as `isError` and may be followed by a new observe. A timeout after admit, a dropped reply, or session expiry after admit becomes `uncertain`.
9. The relay’s existing catch path stands: transport failure calls `markUncertain` with `lost_reply` or `handle_unproven`, and `stale_generation` / `runtime_conflict` still throw. Computer permission and lock results are normal observations, not those exceptions.
10. The Pi checkpoint stores a JSON text summary: ids, digests, truncated accessibility text, and delivery kind. Byte length stays within 32 KiB. Image bytes are not a checkpoint message.
11. The observation stream carries readiness, lease phase, focused app, last action phase, and preview digest plus `observedAt`. The app GETs media by digest only while the pane or sheet is visible.
12. Take Over and Return are ordinary commands. The control shows pending until the receipt is `applied`. A lost reply leaves the change unconfirmed and keeps agent input fail-closed.
13. Stop still distinguishes requested Stop from confirmed termination. The host then runs the driver async shutdown drain. Drained calls become delivered or uncertain. They are not started again.
14. Reconnect reloads observation and the latest preview digest. It does not call `advance`.

Preview `observedAt` and action receipts are separate fields. A newer frame does not mark an action delivered. Delivered copy is “Input delivered.”

Model observation is the accessibility snapshot text. `codingToolResult` in `pi-coding-state.ts` allows a single text block, so that is the initial model eye. `observe_capture` feeds the owner preview. Model image input is out of this plan because it would change the checkpoint schema and the context budget in `pi-coding-context.ts`. If the owner can see a control the snapshot cannot name, the existing `ask_owner` card is the handoff.

Local versus remote is a comparison of the observing `DeviceId` with the host’s bound device id. Equal on CrewMac means the label “This Mac.” Unequal, or any iPhone or iPad, means “Remote” plus the host label. iOS has no driver triple in the `0.73.7` packages, so an iPhone never becomes the computer host. Take Over on a remote device stops the agent and says to use that computer’s keyboard and pointer, or Return. This plan does not add a remote pointer from the phone.

Layout:

- macOS: side-by-side transcript and preview.
- iPad regular width: adaptive split. Compact width uses the iPhone presentation.
- iPhone: the transcript stays put. Desktop is a presented sheet. Dismissing it keeps `JobScreenModel` draft text and the transcript scroll anchor.

Readiness, offline, locked, asleep, logged out, missing daemon, missing TCC, and unsupported session each have their own control and sentence. Unsupported sessions name what was observed, including GNOME and KDE. The support matrix is exactly: macOS Aqua via CuaDriver.app, Linux X11, and Linux Sway. Both Linux baselines are required before the work is called done. Upstream’s fixture docs do not qualify Crew.

Preview refresh is discrete, about one frame each two seconds while visible, at most eight retained frames, each at most 1.5 MiB. Those numbers are proposed caps. Reduce Motion swaps frames with no animation. Controls use semantic fonts, VoiceOver labels, keyboard focus, and a 44pt minimum. Pause, Stop, Take Over, and Return do not get global hotkeys.

Lease conflict: the holding device is named when enrollment has a label. Otherwise the copy is “Another device has control.” A second Take Over receives a rejected receipt, `control_held`. Stop stays available from any enrolled device of that owner so a remote device can still halt the agent.

Assumption: Stop is already a multi-device owner command because receipts carry `DeviceId`. The packet shows `DeviceId` on `commandReceiptSchema` and does not show the authorization rule. If Stop is single-device, this plan still allows Stop from any enrolled device of the job owner, because an agent driving a desktop must be stoppable from the phone.

## Existing change points and proposed files

Existing files to change:

- `package.json`: root `os` stays `["linux"]`. Root dependencies do not gain `@trycua/cua-driver`. The `typecheck` script drops `scripts/check-deskhand-boundary-imports.mjs` when that tree is gone.
- `scripts/build-native`: no change. Server launchers stay Linux C.
- `scripts/check-deskhand-boundary-imports.mjs`: delete with the Deskhand tree.
- `src/service/deskhand/**`: delete. Evidenced tests to delete with it: `tests/service/deskhand-results/corpus.test.ts`, `metadata.test.ts`, `effects.test.ts`, `tooling.test.ts`, `tests/service/deskhand-results.types.ts`, `tests/service/deskhand-results/support.ts`. Any further Deskhand references found by search go in the same deletion. Evidence gap: the packet does not list every Deskhand file.
- `src/service/job-tool-catalog.ts`: computer tools, descriptors, `operationFirstStartProtocol`.
- `src/service/job-operation-contract.ts`: computer completion. No fake container exit.
- `src/service/job-tool-relay.ts`: computer arm, lease fail-closed, existing `markUncertain` path.
- `src/service/job-operation-observation-contract.ts`: union arms.
- `src/service/job-effects-contract.ts`: `effectsCoverage`, settled, no-writers, and `cleanupObservations` include computer attempts.
- `src/service/job-effects.ts`, `src/service/job-effect-contract.ts`, `src/service/job-operation-effects.ts`: dispatch, status, acknowledge, and completion mapping.
- `src/service/job-activities.ts`: `JobController` activities call the same `advance` for computer attempts. A Temporal retry must hit `status`, not a second driver call.
- `src/service/job-recovery-cleanups.ts` and `src/service/installation-maintenance-drain.ts`: started computer attempts become uncertain, and the host is asked to drain.
- `src/service/pi-coding.ts`, `pi-coding-session.ts`, `pi-coding-state.ts`: text results, host-bound tool list, refusal text when the owner holds control.
- `src/service/pi-coding-context.ts`: no formula change. Snapshot text is already charged as UTF-8 bytes.
- `src/service/job-profiles.ts` and `packages/client/src/jobs.ts`: `computerBinding` on create.
- `src/service/coding-backends.ts`: Pi is the only backend that receives computer tool definitions.
- `packages/client/openapi.json`: regenerated by `scripts/generate-openapi.mjs`.
- `apps/apple/CrewKit/Sources/CrewAPI/Generated`: regenerated by `scripts/generate-apple-client` only.
- `apps/apple/CrewKit/Sources/CrewCore/JobScreenModel.swift`: presentation state from the snapshot. Draft behavior stays.
- `apps/apple/CrewKit/Sources/CrewViews/CrewJobView.swift`: split, sheet, control bar, preview freshness.
- The `JobObservationReducer` type used by `JobScreenModel`: extend it. Its file path is an evidence gap; it lives under `CrewCore`.
- Apple fixtures and `tests/fixtures/jobs-record.mts`, plus the mirrored package resources the Apple README names.
- `apps/apple/README.md`: document this UX. User constraints override older compatibility prose.
- Service tests listed in the inventory, extended with independent fixture jobs.

Leave unchanged: `src/service/hosts.ts`, `src/service/job-model-worker.ts`, `src/service/go-models.ts` unless a profile type is actually defined there (evidence gap), native `*.c` launchers, and member-lane engines other than Pi. No Beans tracker writes.

Proposed files and symbols:

- `.agents/plans/cua-computer-use/` for this plan only.
- `packages/client/src/computer.ts`: schemas above.
- `packages/computer-host/package.json`: exact driver `0.73.7` and the four native triples `darwin-x64`, `darwin-arm64`, `linux-x64-gnu`, `linux-arm64-gnu`. Exact optional package names are an evidence gap; the probe records the names `0.73.7` actually publishes.
- `packages/computer-host/src/probe.ts`: `probeDriver`.
- `packages/computer-host/src/session.ts`: `connectSupportedDriver`. macOS `connect` only. Linux `create()` only inside X11 or Sway.
- `packages/computer-host/src/dispatch.ts`: `dispatchComputerAttempt`.
- `packages/computer-host/src/admit-log.ts`: `AdmitLog`.
- `packages/computer-host/src/preview.ts`: `capturePreviewFrame`.
- `src/service/job-computer-contract.ts`: server parse of the shared schema.
- `src/service/job-computer-effects.ts`: `ComputerEffects`.
- `src/service/job-computer-lease.ts`: `ComputerControlLease`.
- `src/service/job-computer-media.ts`: digest-addressed frames.
- SQL in the existing `birbcrew_ts` schema, proposed tables `computer_host`, `computer_control_lease`, and `computer_media`, plus replacement rows in `job_operation_catalog`. Migration mechanism filename is an evidence gap. The catalog query in `jobToolCatalogMatches` is the compatibility gate.
- `ComputerPreviewPane`, `ComputerControlBar`, `ComputerReadinessView` under `CrewViews`.
- `ComputerPresentation` under `CrewCore`.
- `tests/service/computer-relay.test.ts` and `tests/service/computer-lease.test.ts`.
- The HTTP route module that already serves job commands and artifacts. Path not in the packet. Add host enrollment, host long-poll claim, and media GET beside those handlers, reusing gateway auth. New router file only if that module cannot accept the routes.
- `.github/workflows/computer-host.yml`: typecheck and fixture tests of `packages/computer-host` on Linux and macOS. The Apple workflow already runs when `packages/client` changes.

`jobToolCatalog` remains global. Descriptor digest changes once, with the code, because there are no users and no rolling mixed versions. Pi includes computer tools in the session list only when binding is `host`. Calls on an `unbound` job stay unknown-tool behavior.

## Implementation units, in dependency order

1. **Probe, before any catalog digest.** On one Mac and one Linux X11 host, install the pinned tarball, check the published integrity, and record manifest methods, `deliveryMode`, socket discovery, and session discovery. Commit that allowlist into the plan notes. If `connect(socketPath)` or a structured accessibility observation is missing, stop. Do not invent methods from HEAD `0.9.0`. This unit is not claimed to have been run.

2. **Delete Deskhand.** Remove the evidenced tree, tests, and boundary script together. `npm run typecheck` must not refer to the checker. Server `os` stays Linux.

3. **Contracts.** Add `computer.ts`, extend `jobActionSchema` and the job observation schema, regenerate OpenAPI and the Swift client, regenerate job fixtures. Window ids stay decimal strings. Discriminated unions only.

4. **Catalog, relay, effects, cleanup.** Wire the `computer` backend through descriptors, `jobToolCatalogMatches`, relay, coverage, and cleanup. Fixture tests use an in-memory host double with its own job id and generation per test. Prove one dispatch, `status` does not call again, and a thrown transport error yields `lost_reply` and zero further calls.

5. **Lease and commands.** `take_over`, `return_to_agent`, conflict rejection, and fail-closed dispatch while a lease change is unconfirmed. Extend `tests/service/job-commands.test.ts`.

6. **Pi.** Text-only results, context byte charge, tools present only for a bound host, owner-hold as a normal tool error string. Extend `tests/service/pi-coding.test.ts` and `pi-coding-context.test.ts`. Do not change Claude or Codex backends.

7. **Computer-host package and media.** Admit log, platform session policy, shutdown drain, bounded preview, gateway claim protocol. Host unit tests use a fake driver. They do not share a live display.

8. **Apple UX.** Reducer fixtures first, then `JobScreenModel` and `CrewJobView`, then journeys. Preserve the five existing journeys named in the Apple README: recovery choices, scope review and duplication consent, stopped controls, draft restoration, and lost Stop replies.

9. **Qualification, after fixtures pass.** Real macOS Aqua probe plus one delivered click and one uncertain timeout. Real Linux X11 and real Sway, same pair. GNOME or KDE must come back `unsupported_session`. These runs are manual host gates. They are not `npm test`.

## Compatibility, migration, failure, and recovery

There are no users, no compatibility shims, and no feature flags. One release replaces `job_operation_catalog`, the OpenAPI document, and generated Swift. Workspace, candidate, and publication tools stay. A computer-unbound job has an empty computer registry and still settles.

Deployment is server schema and server process together, then computer-host binaries that match the probed package, then the App Store or local Apple build from the regenerated client. A host whose probe digest differs from the server allowlist stays `offline` and receives no attempts.

Failure behavior:

- Lost reply and timeout after admit: `markUncertain`, execution `recovery_required`, no second `dispatch`.
- Late driver report after uncertainty is stored for the owner and does not rewrite the Pi result. The owner resolves once. “Treat as delivered” and “new attempt” cannot both win. A successor attempt disables “treat as delivered.”
- Proven never-admitted evidence can resolve the attempt as a clean refusal. Missing admit evidence after a crash is possible delivery and needs `acknowledgePossibleDelivery`.
- Session expiry is not fencing. The SQL attempt id and the lease are the fence. Expiry after admit is uncertain.
- Lock, sleep, logout, and permission loss refuse later calls and do not auto-resume when the session returns.
- Quiesce requires every computer attempt completed, retired, or uncertain-with-settlement, same standard `effectsCoverageSettled` already applies to allocator attempts.
- Preview failure leaves the transcript up and marks the preview stale.
- Two devices racing Take Over: one applied receipt, one `control_held`.

## User-visible acceptance and verification

Acceptance is observable behavior:

- A bound Pi job shows host label, platform, focused app, current action phase, and “This Mac” or “Remote.”
- macOS shows the preview beside the transcript. iPad regular width splits. iPhone presents the desktop and, after dismiss, shows the same draft and transcript position.
- Preview time can move while an action is still pending. Delivery does not rewrite preview time. The action sentence is “Input delivered.”
- Background and reopen leave the command-receipt count unchanged.
- Take Over shows confirmed only after an applied receipt. The other device shows the hold and a disabled Take Over. The agent click fixture records no driver call.
- Return shows confirmed before a later agent click can dispatch.
- Stop shows requested, then confirmed, after drain.
- A timeout fixture stays unknown and shows no automatic retry. A new attempt requires the consent control.
- Locked, permission, daemon, and unsupported-session fixtures each show a specific action.
- Control bar labels are VoiceOver-readable, at least 44pt, and Reduce Motion does not animate the preview.
- Fixture AG-UI events and Pi checkpoints contain no image payloads. Tool result bytes are at most 32 KiB.
- A non-Pi backend fixture has no computer tool in its session list.

Commands that exist in the packet, to run after implementation. None are claimed to have passed:

- `npm run build:client`
- `npm run check:openapi`
- `npm run test:client`
- `npm run test:api`
- `npm run test:jobs:history`
- `npm run typecheck`
- `node --test tests/service/job-operations.test.ts tests/service/job-commands.test.ts tests/service/coding-service.test.ts tests/service/job-tool-relay.test.ts tests/service/job-effects.test.ts tests/service/pi-coding.test.ts tests/service/pi-coding-context.test.ts`

The root `npm test` script in the packet runs engine confinement, Temporal config, and gateway auth only. It does not run the job-relay files. Those need the `node --test` invocation above. The exact npm script name for the broader SQL suite is an evidence gap. That suite needs a disposable `BIRBCREW_TEST_DATABASE_URL`, and the catalog-digest test has to expect the new descriptors.

Apple, on macOS with Xcode 26.2, Swift 6.2, and XcodeGen 2.44.1:

- `node tests/fixtures/jobs-record.mts --check`
- `scripts/generate-apple-client --check`
- `scripts/test-apple-core`
- `scripts/verify-apple macos`
- `scripts/verify-apple ios --destination <simulator-uuid>`

`scripts/verify-apple` exits before an Xcode build when `uname` is not Darwin. Linux Swift covers portable core only. The Apple workflow is `.github/workflows/apple-native.yml` on `macos-26`.

Proposed, so not current commands: `node --test tests/service/computer-relay.test.ts tests/service/computer-lease.test.ts`, `npm --prefix packages/computer-host run typecheck`, and `probeDriver` on a real X11, Sway, and macOS session.

## Tradeoff, rejected alternative, and the fact that would change this

The main tradeoff is that the agent works from bounded accessibility text while the person watches pixels. Visual controls with no accessible name need `ask_owner`. In return, the existing text tool-result schema, 32 KiB cap, 2 MiB checkpoint, context budget, and at-most-once relay stay intact, and the phone can show the desktop without carrying screenshot base64 on the AG-UI stream.

The rejected alternative is to expose `cua-driver mcp`, or to let CrewMac call the driver itself and narrate the result later. MCP is an ambient callback, which skips the SQL start fence the relay comment requires. The Linux gateway cannot hold macOS TCC, and a Node launchd helper must not be assumed to inherit CrewMac’s grants. A Swift in-app driver has no released native SDK in this packet and would need a second journal to keep reconnect from repeating a click. One installed CuaDriver.app, plus `connect(socketPath)`, is the Mac route.

The uncertain fact is whether `0.73.7` actually contains a structured accessibility snapshot and `connect(socketPath)` with click `target` plus `delivery_mode`. The packet says HEAD and this release differ, and that registry metadata is not runtime qualification. If the probe has screenshots and no accessibility tree, this recommendation stops: do not put images into Pi checkpoints to paper over the gap. If the probe has `create()` and no `connect`, the Mac route has to be redesigned before any catalog work, still without a launchd helper that assumes inherited TCC.
