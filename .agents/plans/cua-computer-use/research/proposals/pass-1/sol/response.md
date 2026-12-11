Use Cua Driver as a new physical backend in Crew’s existing durable job lane. Keep the server on Linux; run a thin computer-host connector beside Cua on Linux or macOS desktops. Pi remains the only initially supported agent engine. The Apple app controls and observes everything through Crew’s existing authenticated REST, command journal, and AG-UI observation path.

This proposal uses only the supplied evidence. No repository inspection, upstream qualification, tests, or implementation occurred. New files, symbols, schemas, and commands below are proposed.

1. **Architecture and scope**

   The execution path is:

   ```text
   Apple app
     → Crew command admission / PostgreSQL
     → Temporal / JobController / Pi
     → JobToolRelay / JobOperations
     → JobEffects computer backend
     → authenticated computer-host connector
     → installed Cua Driver
     → desktop application
   ```

   Observation returns through the same backend, with bounded images fetched separately from the job event stream.

   The connector executes a narrow, validated protocol. It contains no model loop, prompts, independent planning, or additional computer-agent runtime. Crew retains responsibility for deciding what to do.

   Initial coverage is deliberately explicit:

   | Surface | Proposed initial support |
   |---|---|
   | Crew server and durable workers | Existing Linux deployment |
   | Agent engine | Durable Pi jobs |
   | Computer hosts | Qualified macOS and Linux desktop configurations |
   | Apple clients | Mac, iPhone, and iPad |
   | Older Claude/Codex/Pi/Cursor/OpenCode member lanes | No new computer-tool plumbing |
   | Windows, VM provisioning, Cua Spaces, streaming platform | Excluded |

   Root `package.json` remains Linux-only. Its native launchers, `/proc` dependencies, and confinement model are not ported by this work.

   Use the MIT Cua Driver package. Do not introduce Cua Spaces, `cua-spacesd`, or its streaming implementations.

2. **Qualify the supported driver route before committing downstream interfaces**

   Pin the candidate `@trycua/cua-driver@0.73.7` and its matching native optional packages. Preserve the supplied integrity and source revision in a dependency record.

   The first implementation unit must probe the actual package, binary, and manifest on the proposed hosts. HEAD’s experimental manifest does not establish what this release supports.

   The proposed macOS route is an installed `CuaDriver.app` holding Accessibility and Screen Recording permissions, with the connector using `CuaDriver.connect(socketPath)`. The connector does not attempt to inherit Crew’s TCC grants, spawn an unrelated daemon under the gateway, or bypass permission prompts.

   **Blocking evidence gap:** the packet does not prove that the release’s installed app exposes a usable, appropriately restricted socket or that this connection permits reliable draining of the connector’s admitted calls. The probe must establish both. If that route fails, reassess an app-owned embedded daemon before implementing the downstream backend.

   On Linux, qualify one concrete X11 desktop configuration first. Record distribution, desktop/session, architecture, driver permissions, and supported actions. Sway can become a second qualified baseline through the same gate. GNOME and KDE Wayland remain unsupported until independently qualified.

   The probe must establish:

   - Actual observation and action methods, schemas, and delivery modes.
   - Capture/snapshot identities, accessibility output, image formats, and size limits.
   - Lossless handling of window IDs.
   - Permission, locked-session, sleep, disconnect, and daemon-restart behavior.
   - Shutdown/drain semantics and what evidence establishes that no admitted input remains.
   - Whether another connector can access the same desktop endpoint.

   Record qualification separately for each advertised OS/architecture combination. Native package availability alone is insufficient.

3. **Keep ownership explicit**

   | State or evidence | Owner |
   |---|---|
   | Job lifecycle, commands, generations, desired control mode | Existing Crew SQL domain and `JobController` |
   | Operation identity, start authorization, uncertainty, completion | `JobOperations` |
   | Host enrollment, assignment, control revision | New SQL-backed `ComputerHosts` |
   | Physical delivery admission and retained delivery receipts | Connector’s local durable journal |
   | Actual desktop state | Desktop application; observed through Cua |
   | Observation metadata and bounded media | Crew SQL storage |
   | Exact pending owner command bytes and drafts | Existing Apple `CommandJournal` |
   | Displayed job and computer state | Existing Apple observation reducer |

   The connector journal records physical facts; it does not become a second job scheduler or decide recovery policy.

   A computer host represents one desktop control endpoint. Initially, permit one job assignment per endpoint and one assigned endpoint per job. Do not silently switch hosts when one becomes unavailable.

   `src/service/hosts.ts` remains DNS matching code.

4. **Proposed contracts and interfaces**

   Add shared contracts under the existing `packages/client/src` owner:

   - **Proposed `computer.ts`:** branded `ComputerHostId`, `ComputerSessionId`, `ComputerObservationId`, `ComputerCaptureId`, and `ComputerControlRevision`; host readiness, assignment, control state, bounded action requests, observations, and public presentation.
   - **Proposed `computer-host.ts`:** connector handshake, capabilities, authority binding, dispatch/status/acknowledgment, and drain evidence.
   - **Existing `jobs.ts`:** optional computer selection at job creation; computer control and owner-input actions; computer state in job observations.

   Derive TypeScript types from strict Zod schemas. Parse network, database JSON, driver output, and persisted connector records at their boundaries. Do not use unvalidated casts.

   Important proposed discriminated unions include:

   ```text
   ComputerReadiness:
     ready | permission_required | offline | locked |
     unsupported_session | incompatible_driver | recovery_required

   ComputerControl:
     unassigned | acquiring | agent | revoking |
     owner | releasing | recovery_required

   ComputerAttempt:
     prepared | admitted | completed | uncertain | retired
   ```

   Public states carry useful details: missing permission, last contact time, current assignment, confirmed controller, pending transition, and supported capabilities. A heartbeat timeout changes readiness; it does not prove termination.

   Every physical request binds:

   ```text
   installationId, computerHostId, connectorIncarnation,
   jobId, generation, assignmentEpoch, controlRevision,
   operationId, attemptId, inputDigest, startAuthorization
   ```

   Owner input additionally binds the controlling device. Epochs, generations, and revisions are monotonic within their scopes.

   Proposed narrow agent tools are:

   - `observe_computer`
   - `click_computer`
   - `type_computer`
   - `press_computer_key`
   - `scroll_computer`

   Ship only the subset qualified by the release probe. Each tool has its own schema and declared capabilities; there is no arbitrary driver-method tool or ambient MCP connection.

   A click uses a validated window or desktop target and explicit delivery mode. Element targets retain their snapshot binding. Coordinate targets retain capture identity and dimensions. Serialize window IDs as decimal strings.

   The proposed internal `ComputerBackend` exposes `dispatch`, `status`, `acknowledge`, `coverage`, and `drain`. These are Crew interfaces, not claims about upstream method names.

5. **Durable execution, control transfer, and recovery**

   Extend `physicalBackend` with `"computer"` and integrate the backend into the existing operation machinery.

   `JobToolRelay` continues to obtain the committed SQL start decision before dispatch. Computer operations use `sql_nonce_v1`; they must not fall through to `legacy_runtime`.

   The connector serializes input admission per endpoint:

   1. Validate authority, incarnation, assignment, generation, control revision, target, and input digest.
   2. Persist the accepted attempt before calling Cua.
   3. Admit at most one physical execution for that attempt.
   4. Retain its result until Crew commits and acknowledges it.
   5. Answer repeated requests for that identity from its journal.

   A crash between admission and durable completion produces an uncertain attempt. It does not authorize repeating the input. This gives durable duplicate suppression, not an exactly-once guarantee about an external application’s business behavior.

   Screenshot capture and input delivery have distinct evidence. A successful click means the driver reports delivery; it does not prove that a purchase, save, or submission succeeded. Agents obtain a subsequent observation to assess the application state.

   **Control transfer is a drain barrier.** For Pause, Take Over, Return to agent, Stop, generation replacement, and maintenance:

   - Crew first records the desired transition.
   - The connector durably rejects new work under the previous authority.
   - It drains previously admitted calls.
   - It returns evidence binding the endpoint, incarnation, previous authority, and admitted attempts.
   - Crew confirms the transition only after validating that evidence.

   Take Over pauses the agent at its durable boundary. The app enables owner input only after confirming owner control. Return to agent requires a corresponding transition back; ordinary Resume cannot silently revoke owner control.

   “Exclusive control” means exclusive Crew automation and Crew owner-input authority. It cannot exclude someone using the physical keyboard or mouse. Unexpected desktop changes invalidate observation-dependent targets rather than triggering a guessed retry.

   If the connector disappears during transfer, show the transfer as unresolved. Do not grant a competing controller based on session expiry, heartbeat loss, or elapsed time. Device conflicts return the current controller and revision.

   Stop remains pending until computer coverage and the existing runtime/broker/allocator coverage prove settlement. Never manufacture `containerExitEvidence` for a desktop action.

   After an unknown input outcome:

   - Reconcile the original attempt by status.
   - Allow fresh observation when the backend can safely provide it.
   - Block further mutating input until the original delivery is settled or explicitly retired with sufficient no-writer evidence.
   - If an owner authorizes a potentially duplicative action, create a new operation with fresh observation binding and explicit consent. Keep the original outcome unknown.

6. **Host connectivity and storage**

   Add a portable **proposed `packages/computer-host`** package with its own manifest, lockfile, and executable. It depends on the pinned driver and the portable shared contract, without importing Linux service/runtime code.

   **Evidence gap:** the packet does not establish the client package’s standalone packaging or dependency portability. Resolve that in the first unit; root Linux installation must not become a prerequisite for installing the connector on macOS.

   The connector makes an authenticated outbound connection to Crew. Do not expose the Cua socket or driver protocol directly to Apple clients or the network. Add host enrollment and credential revocation under existing Crew authentication boundaries; the precise reusable enrollment symbols are not supplied and require inspection.

   Bind enrollment to an owner and installation. A connector incarnation changes on process restart; retained attempts survive it. Re-enrollment cannot erase unknown work or silently adopt another endpoint’s receipts.

   Proposed media storage uses PostgreSQL metadata and bounded binary rows initially, avoiding another storage service. Starting limits should be explicit constants—for example, a 1 MiB encoded preview limit and 32 MiB retained computer-media budget per job—then validated against host observations.

   Media is served through authenticated, job-scoped endpoints. AG-UI carries observation IDs, metadata, freshness, and media references, never screenshot base64. Historical previews are bounded. Media referenced by active checkpoints or recovery artifacts cannot be evicted; capacity exhaustion pauses observation admission with an actionable state.

   Retention must also cover completed-job and revoked-host cleanup. Operational logs contain identities, timings, readiness transitions, and uncertainty reasons, not screenshots, typed text, or credentials.

7. **Pi observation and model support**

   Extend the existing Pi session rather than adding a separate computer-agent loop.

   The current saved tool results are text-only and bounded to 32 KiB. Keep operation results small: summaries, delivery evidence, and observation references belong there. Images do not.

   Add a **proposed persisted computer-observation reference** to Pi checkpoint/reference handling. At request construction, `pi-coding-session.ts` resolves that reference into validated provider messages. Accessibility text is bounded; an image-capable provider receives a bounded image only when needed and supported.

   Preserve the existing 2 MiB checkpoint limit and context admission checks. Check the actual converted provider payload again; image support must not bypass `pi-coding-context.ts`.

   Accessibility text can support an initial observation only when the qualified driver supplies sufficient structure for the requested task. Visually dependent tasks require a verified image-capable model. If the desktop lacks adequate accessible structure and the selected model cannot consume images, return an actionable unsupported-model state.

   Changes to `model-catalog.ts`, `go-models.ts`, and `job-profiles.ts` must represent verified observation capability and admission. The packet does not identify an already qualified vision model or the installed Pi SDK’s image-message shape. Both are implementation gates.

8. **Apple experience**

   Extend the existing conversation screen with one computer presentation:

   - A persistent host header names the desktop, OS, current app, controller, and readiness.
   - Label a host “This Mac” only when enrollment establishes that identity. Otherwise show its actual name and remote status.
   - On Mac and wide iPad layouts, show conversation and desktop side by side.
   - On iPhone, present the desktop as a stacked or presented surface while preserving the composer draft, conversation position, and selected recovery review.
   - Separate “Preview captured …” from action status. Reconnecting or refreshing a preview never implies that an action succeeded.
   - Show the current action in plain language, with pending, delivered, and unknown outcomes.
   - Keep Pause, Stop, Take Over, and Return to agent visible with pending and confirmed states.

   Owner input during Take Over uses the same durable command path and computer backend. Enable it only for the confirmed controlling device. Bind a tap to the displayed capture; stale captures require refresh instead of silently clicking a changed desktop.

   Show permission, offline, locked, unsupported-session, and driver-mismatch states with a concrete next action. Permission guidance identifies the app that needs the grant and waits for a successful readiness probe.

   Accessibility acceptance includes keyboard navigation, VoiceOver descriptions and action announcements, Dynamic Type, Reduce Motion, and at least 44-point touch controls. Avoid announcing every preview refresh. Offer a readable app/window summary alongside the image.

   Existing exact-byte retry behavior stays intact. Opening windows, foregrounding, reconnecting, and loading history remain read-only. An uncertain owner input retains its identity; UI reconstruction cannot resend it.

9. **Exact existing change points and proposed additions**

   | Existing location | Planned change |
   |---|---|
   | `packages/client/src/jobs.ts` and shared contract exports | Computer selection, commands, observation state, and recovery bindings |
   | `scripts/generate-openapi.mjs`, `packages/client/openapi.json` | Emit the extended shared contract |
   | `job-operation-contract.ts` | Add computer backend and appropriate completion evidence |
   | `job-tool-catalog.ts` | Narrow tools, descriptors, capabilities, computer start protocol |
   | `job-operations.ts`, `job-tool-relay.ts` | Computer attempts, committed dispatch, reconciliation |
   | `job-effects.ts`, `job-effect-contract.ts`, `job-operation-effects.ts`, `job-operation-observation-contract.ts` | Dispatch, observation, acknowledgment, and completion mapping |
   | `job-effects-contract.ts` | Assigned-computer identity, recognized coverage, active/no-writer/settled predicates, cleanup observations |
   | `job-activities.ts` `JobController` | Assignment admission, control transitions, pause/stop integration |
   | `installation-maintenance-drain.ts`, `job-recovery-cleanups.ts` | Computer drain and unresolved delivery handling |
   | `pi-coding-state.ts`, `pi-coding-context.ts`, `pi-coding-session.ts`, `pi-coding.ts` | Observation references and validated multimodal rendering |
   | `job-profiles.ts`, `model-catalog.ts`, `go-models.ts` | Qualified computer/model capabilities |
   | `coding-backends.ts` | Explicit engine coverage at the existing selection boundary |
   | `CrewCore/JobScreenModel.swift` and observation/transport/journal owners | Media loading, durable control/input commands, computer presentation state |
   | `CrewViews/CrewJobView.swift` | Adaptive conversation/desktop layout |
   | `apps/apple/README.md`, `.github/workflows/apple-native.yml` | Support matrix, qualification guidance, additional UI journeys |

   Proposed service files are `computer-host-contract.ts`, `computer-hosts.ts` containing `ComputerHosts`, `computer-host-connection.ts`, `job-computer.ts` containing `ComputerBackend`, and `job-computer-contract.ts`. Proposed Apple files are `CrewCore/ComputerPresentation.swift` and `CrewViews/ComputerPanel.swift`.

   Add SQL tables and operation catalog entries through the repository’s migration mechanism. Its path and symbols are an evidence gap.

   Keep publication-source unions limited to their existing runtime/broker purposes; adding a backend must not accidentally make computer observations publication-source evidence.

   Retire `src/service/deskhand`, its test-only parser fixtures, vendored draft contract, dedicated tooling, and dedicated workflow. Their exact inventory is incomplete in the packet.

   Do not simply delete `scripts/check-deskhand-boundary-imports.mjs`: it demonstrably checks other broker/runtime boundaries. Rename it to a general service-boundary checker, remove Deskhand-specific rules, preserve unrelated checks, and update `typecheck` and all callers.

10. **Dependency-ordered implementation units**

   Each unit ends with a reviewable integration gate.

   1. **Driver and host qualification.** Build the isolated probe, establish the supported macOS route and Linux baseline, record exact dependencies, validate portable packaging, and identify model image support. Downstream interface work waits for these facts.

   2. **Contracts and durable state.** Add shared schemas, SQL host/assignment/control state, operation descriptors, computer completion/coverage evidence, and connector protocol. Verify malformed input, identity substitution, and state-transition refusal.

   3. **Connector delivery journal.** Implement authenticated connection, authority enforcement, serial dispatch, retained receipts, status, acknowledgment, and drain. Verify restart and lost-reply behavior against independent persisted state.

   4. **Crew backend and lifecycle integration.** Wire `ComputerBackend` into `JobEffects`, `JobOperations`, `JobController`, maintenance, and recovery. Verify that unknown computer work prevents false Stop or takeover confirmation.

   5. **Pi computer tools and observation rendering.** Add narrow tools, qualified-model admission, bounded text/media references, and actual provider-payload checks. Verify tool execution passes through the journal.

   6. **Native presentation and owner control.** Regenerate CrewAPI, extend CrewCore, implement adaptive desktop presentation and durable controls, and add independent fixtures/UI journeys.

   7. **Retirement and full qualification.** Remove Deskhand-only assets, preserve unrelated boundary enforcement, publish the precise support matrix in repository documentation, and run Linux, host, and Apple gates.

   These are planned future implementation units. This response creates no files. A persisted plan would belong only under `.agents/plans/cua-computer-use`.

11. **Verification and observable acceptance**

   Use these supplied existing commands in their appropriate environments:

   ```sh
   npm run build:client
   npm run typecheck
   npm test
   npm run check:openapi
   npm run test:client
   npm run test:api
   npm run test:jobs:history
   ```

   Run the supplied targeted tests, with a disposable `BIRBCREW_TEST_DATABASE_URL` where required:

   ```sh
   node --test tests/service/job-operations.test.ts tests/service/job-commands.test.ts tests/service/coding-service.test.ts tests/service/job-tool-relay.test.ts tests/service/job-effects.test.ts tests/service/pi-coding.test.ts tests/service/pi-coding-context.test.ts
   ```

   Proposed additional test files and their future command:

   ```sh
   node --test tests/service/computer-hosts.test.ts tests/service/job-computer.test.ts tests/service/job-computer-recovery.test.ts tests/service/pi-computer-observation.test.ts
   ```

   Proposed connector scripts, to be defined in its package:

   ```sh
   npm --prefix packages/computer-host ci
   npm --prefix packages/computer-host test
   npm --prefix packages/computer-host run probe -- --socket "$CREW_CUA_SOCKET"
   npm --prefix packages/computer-host run qualify -- --socket "$CREW_CUA_SOCKET"
   ```

   Run those host gates separately on every advertised configuration. `CREW_CUA_SOCKET` denotes the installed, supported driver endpoint.

   Apple gates are:

   ```sh
   scripts/generate-apple-client --check
   scripts/test-apple-core
   scripts/verify-apple macos
   scripts/verify-apple ios --destination <simulator-uuid>
   ```

   Apple UI qualification requires the supplied macOS/Xcode 26.2/Swift 6.2/XcodeGen 2.44.1 environment. Linux Swift tests qualify portable core behavior only. The packet names existing tests, but their current contents and exact repository inventory were not independently checked.

   Required observable cases include:

   - A Pi job observes and controls a fixture application on each qualified host.
   - A second device cannot input during another device’s confirmed takeover.
   - Take Over remains pending until prior agent input drains.
   - Lost dispatch replies and connector restarts never repeat the input automatically.
   - A fixture application’s own independent action counter detects duplicate delivery.
   - Driver success is displayed separately from independently observed application success.
   - Stop stays pending when desktop writer settlement is unproven.
   - Stale snapshot tokens and capture coordinates are refused.
   - Lock, sleep, permission loss, and unsupported sessions produce actionable states.
   - Open, reconnect, and foreground operations issue zero mutation requests.
   - iPhone presentation changes preserve exact draft text and conversation position.
   - Preview freshness, media quotas, checkpoint limits, and actual provider payload limits hold.
   - Apple fixture journeys cover pending takeover, device conflict, stale preview, unknown input, lost Stop reply, and permission recovery.

   No planned test is claimed to have passed.

12. **Migration, tradeoff, and recommendation boundary**

   There are no active users and no compatibility requirement. Replace the draft Deskhand surface, update all callers together, regenerate the Apple client, and use no feature flags or legacy backend.

   Ship matching service, connector, contracts, and Apple client versions. Refuse incompatible host protocols or driver manifests with an explicit upgrade state. Development databases may be recreated; durable uncertain receipts must not be erased as a recovery technique.

   On a failed qualification or release, stop admitting computer work, drain what can be proven drained, and retain unknown outcomes. Reverting binaries does not establish that pending desktop input is gone.

   The main tradeoff is the thin connector’s additional durable journal and control protocol. They add work, but preserve Crew’s existing guarantees across a remote desktop boundary where a lost reply can otherwise become a repeated click.

   The credible rejected alternative is giving Pi an ambient Cua MCP server. It offers faster initial integration, but would allow physical callbacks outside Crew’s committed operation-start path unless that entire MCP surface were mediated. Narrow typed Driver calls fit the existing journal with less hidden authority.

   The fact most likely to change this recommendation is whether the pinned release’s installed macOS app supports the required connection and drain guarantees. Until the early probe establishes that, this is a complete proposed architecture with a blocking qualification gate—not a ready-to-implement promise of cross-platform runtime support.
