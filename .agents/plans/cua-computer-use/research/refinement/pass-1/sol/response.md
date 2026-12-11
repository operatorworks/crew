The selected architecture fits both scope assumptions: the server remains Linux, computer hosts support qualified Linux/macOS sessions, and native durable Pi jobs receive computer tools. The packet supports keeping the existing journal/controller and narrow Driver adapter. The corrections below do not require another architecture.

“Covered” means the draft specifies future work and acceptance, not that verification has passed.

| Explicit requirement | Plan location | Acceptance criterion and coverage |
|---|---|---|
| Planning only; no implementation, publication, provisioning or tracker writes | Overview; WP7 | Deliver only planning artifacts under `.agents/plans/cua-computer-use`. **Covered.** |
| No active users, backward compatibility or feature flags | Overview; WP1; WP6 | Direct replacement without compatibility backend, rollout flag or destructive removal of unrelated durable state. **Covered.** |
| Use current Cua Driver | WP1; WP3; WP6 | Exact pinned Driver changes independently measured fixture state through Crew’s journal. **Covered.** |
| Qualify the available release before depending on its APIs | WP1 | Record package/native binary/daemon/manifest identity, actual methods, permissions, refusals and shutdown behavior on both host baselines. **Covered.** |
| Linux server with Linux and Mac computer hosts | Overview; WP1; WP6 | Linux server operates both real host baselines; Mac installation excludes the Linux root package and confinement modules. **Covered.** |
| Native durable Pi engine coverage; explicit historical-engine exclusions | Overview; WP4; WP6 | Native Pi jobs expose computer tools; other lanes advertise no computer capability. **Covered.** |
| Truthful OS/session/architecture support matrix | WP1; WP6 | Real binary/session evidence establishes advertised support; unsupported and untested combinations are identified accurately. **Covered.** |
| Supported macOS permission attribution and graphical Linux lifecycle | WP1; WP6 | Installed CuaDriver.app owns Mac permissions; connector uses its qualified socket route. Linux runs in the graphical user session. **Covered.** |
| Avoid Spaces/VM infrastructure, deprecated APIs, another agent runtime, arbitrary MCP/shell tools and undeclared dependencies | Overview; WP1–WP4; WP7 | Dependency and dispatch inspection finds only the selected Driver subset and existing Crew execution lane. **Covered.** |
| Retire Deskhand while preserving unrelated boundary checks | WP1 | Remove draft code/vendor/tests/tooling; renamed checker still rejects existing broker/runtime boundary violations. **Covered.** |
| Existing domain owners remain authoritative | WP2–WP4 | SQL owns intent/control/receipts; host owns physical serialization; Apple journal owns client intent; Pi consumes settled agent results. **Partial:** owner-input settlement interface needs correction, finding 1. |
| Shared validated contracts, branded identities and generated clients | WP2; WP3 | Zod-derived variants validate boundaries, large IDs round-trip losslessly, generated OpenAPI/Swift outputs match. **Covered**, subject to identity clarification in finding 2. |
| Secure host enrollment, credentials, revocation and owner isolation | WP2; WP3 | Pairing retries reconcile; cross-owner requests fail; credentials stay out of journals/logs/media; revocation closes admission. **Covered.** |
| Authenticated outbound connection, bounded transfer and recovery | WP2; WP3 | Oversized/mismatched frames fail; reconnect reconciles retained attempts; replacement cannot leave two admitting connections. **Partial:** replacement acknowledgment and identity lifetimes are unspecified, finding 2. |
| Crew start claims, immutable receipts and no mutation replay | WP3; WP6 | Dropped replies, duplicates and restarts produce one fixture mutation or visible uncertainty; changed bytes conflict. **Covered**, with findings 1–2 affecting execution. |
| Exclusive desktop input and confirmed Take Over/Return | WP2; WP3; WP5 | Competing jobs/devices cannot admit input concurrently; ownership changes only after a host drain barrier. **Covered.** |
| Pause, Stop, disconnect and physical-human-input semantics | WP3; WP5; WP6 | Requested and confirmed states remain distinct; app lifecycle never sends Stop; detectable human intervention closes admission without promising physical exclusion. **Covered.** |
| Recovery across lock/sleep/reboot, journal loss, maintenance, restore and revocation | WP3; WP6 | No successor authority starts while old input can still execute; unknown effects and necessary receipts survive recovery/removal. **Covered.** |
| Accessibility-only observation and image-required behavior | WP4; WP5 | Text-only models receive no images or guessed coordinates; inaccessible targets report image-required/unsupported. **Covered.** |
| Working image observation through the actual Pi/provider boundary | WP4; WP6 | Exact referenced bytes reach the selected provider in supported content blocks, paired with the correct tool call. **Partial:** admission bounds and provider qualification conflict, findings 3–4. |
| Bounded media/checkpoints/history; no screenshot base64 in AG-UI | WP2; WP4; WP5 | Quotas and payload limits hold; referenced evidence is retained; full capacity is visible; history remains bounded and paged. **Covered**, except model-request budgeting in finding 3. |
| Immutable action evidence separate from live preview | WP4; WP5 | Later previews never replace earlier evidence or imply business success; delivery/refusal/unknown states remain distinct. **Covered.** |
| One native conversation with host/app/action context and clear local versus remote target | WP5 | Conversation and desktop share state and identify the actual target. **Partial:** explicit local/remote presentation is missing, finding 5. |
| Mac split view, adaptive iPad and presented/stacked iPhone desktop | WP5 | Draft, scroll, selection and subscriptions survive resize, rotation, reconnect and presentation changes. **Covered.** |
| Read-only reconnect, foreground and reopening | WP4–WP6 | These operations fetch state without resubmitting commands or creating duplicate journal actors. **Covered.** |
| Safe native owner input | WP3; WP5 | Geometry, epoch, capture identity and freshness are checked; stale input is rejected; Unicode and explicit Send semantics survive. **Covered**, subject to finding 1. |
| VoiceOver, keyboard, Dynamic Type, Reduce Motion and 44pt touch controls | WP5 | Native journeys pass the specified assistive-technology and layout matrix without announcing every preview refresh. **Covered.** |
| Actionable permission/offline/locked/unsupported/unknown states | WP2; WP5; WP6 | Each fixture exposes the correct explanation, allowed action and disabled-input behavior. **Covered.** |
| Measured responsiveness and bounded native frame work | WP5; WP6 | Record raw timings and environment against stated targets; enforce frame-task/cache bounds. **Covered as future qualification.** |
| Privacy-conscious observability | WP3; WP4; WP6 | Correlate command, operation, host attempt and outcome without logging credentials, screenshots, typed text or accessibility trees. **Covered.** |
| Independent fixture verification and honest platform evidence | WP1; WP3–WP6 | Real desktop effects are checked independently; controlled, live-provider, portable-core and Apple UI evidence remain distinguishable. **Covered**, except finding 4. |
| Generated-client checks, disposable SQL tests and required Apple tooling | WP2–WP6 | Existing and new suites run in their required environments; no planned test is reported as passed. **Covered.** |
| Direct delivery, installation lifecycle and safe rollback | WP6 | Setup refuses unsupported configurations; rollback closes admission and retains uncertainty without unsupported schema downgrade. **Covered.** |
| Verifiable sequencing and isolated shared resources | WP7 | Contract fixtures precede consumers; one owner manages migrations/generated outputs; mutable desktops are isolated or serialized. **Covered.** |

1. **Blocking — Make owner input a first-class operation origin.**

   **Plan location:** WP3, “Transfer control through a host drain barrier”; WP4 result integration.

   **Source evidence:** `job-tool-relay.ts:22–25,61–68` requires `episodeId`, `nativeCallId` and a coding-tool request. `job-native-results.ts:13–15` also requires an episode and coding-tool message. WP3 correctly prohibits fabricated native call identities, but leaves a separate origin variant as “if needed.”

   **Implementing-agent failure mode:** The implementer must either invent Pi identities for owner commands, create the prohibited parallel ledger, or accidentally settle owner input into a Pi tool slot.

   **Proposed correction:** Require a discriminated operation origin: agent calls carry episode/native-call identity; owner input carries device/command identity. Define the uniqueness key for each origin, route both through the existing reserve/start lifecycle, and specify their distinct settlement destinations. Owner actions produce command receipts/history; agent actions additionally settle the matching Pi slot.

   **Acceptance:** Repeated owner-command submission produces one operation and one fixture effect. Owner settlement never creates a Pi tool result; agent result delivery still resolves its original slot.

2. **Blocking — Define reconnect fencing separately from executor identity.**

   **Plan location:** WP2, connection replacement; WP3, attempt identity and journal-loss recovery.

   **Evidence gap:** WP2 names a connection incarnation and requires both sides to fence the old connection before dispatch. WP3 binds attempts to a host incarnation and assigns a new incarnation after journal loss. The draft does not define these identities’ lifetimes or the acknowledgment that makes replacement safe.

   **Implementing-agent failure mode:** Reconnecting could change an immutable attempt identity, cause retained work to appear absent, or mark a host ready while an older connection can still admit commands.

   **Proposed correction:** Explicitly distinguish durable executor/journal identity from per-connection fencing identity. A replacement connection initially permits reconciliation only. The single host writer installs the new connection fence, rejects old-connection admissions and returns inventory before server dispatch resumes. Any previously admitted call remains tracked until settled or proven unable to deliver later. Ordinary reconnect preserves action identity; journal loss creates a new executor identity and preserves prior uncertainty.

   **Acceptance:** Replace a connection while an old socket remains usable and an action is active. Old-socket commands are rejected, retained attempts reconcile under their original identities, and no new input overlaps the admitted action.

3. **Blocking — Make image bounds compatible with context admission.**

   **Plan location:** WP4, image policy and `codingInputBudget`.

   **Source evidence:** `pi-coding-context.ts:18–24` uses serialized input bytes and a ceiling of 60% of context capacity. Both supplied models have a 1,000,000-token context. WP4 permits two 512 KiB images while retaining conservative byte-based charging. Those images alone exceed the 600,000 ceiling; base64 can increase the serialized size further.

   **Implementing-agent failure mode:** The implementation accepts a valid stored rendition, then repeatedly rejects model requests or rolls episodes without reducing the mandatory image payload. Screenshot mode can stall on an otherwise empty conversation.

   **Proposed correction:** Add deterministic rendition selection against the actual final request budget. Under conservative charging, reduce image count/size until one current observation plus required context fits, or return an explicit irreducible-capacity failure. Keep transport, storage, checkpoint and provider-request limits separate. Episode rollover only addresses removable history.

   **Acceptance:** Boundary fixtures exercise maximum stored images and long histories. Every admitted request fits both admission stages; a current image that cannot fit produces one actionable failure rather than repeated rollover.

4. **Blocking — Make real provider qualification mandatory for advertised screenshot mode.**

   **Plan location:** WP4, final provider acceptance; WP6, optional live-model journey and release gates.

   **Source evidence:** The supplemental catalog establishes declared image capability only and explicitly records no provider request. WP4 requires verification against the exact endpoint, but WP6 calls live-provider qualification optional and does not include it in stop/go criteria.

   **Implementing-agent failure mode:** Controlled fixtures pass and the app advertises “Screenshots and accessibility,” while the actual endpoint rejects, drops or misinterprets image tool-result content.

   **Proposed correction:** Require a recorded real-provider qualification for each advertised screenshot-capable profile/endpoint combination. It need not run on every CI invocation. Until qualified, readiness must explain the missing qualification rather than advertise working screenshot mode; do not silently switch models.

   **Acceptance:** The exact selected provider receives the production Pi payload and correctly reports a fixture fact available only in the image. Keep that evidence separate from serializer/stub tests.

5. **Improvement — Specify explicit local-versus-remote target presentation.**

   **Plan location:** WP5, product flow and job header.

   **Source evidence:** The UX requirements explicitly request clear local versus remote targeting. WP5 specifies computer name, OS, app/window and freshness, but no viewer-to-host relationship.

   **Implementing-agent failure mode:** A Mac owner can mistake an enrolled remote Mac for the machine displaying Crew, especially when host names are similar.

   **Proposed correction:** Add persistent copy identifying the controlled computer separately from the viewing device. Use “This Mac” only when the relationship is established; otherwise show the named enrolled computer without inferring locality from names or network proximity. Carry that target through selection, Take Over confirmation and owner-input presentation.

   **Acceptance:** Native fixtures cover a Mac viewing itself, another Mac and Linux, plus mobile viewers. The controlled target remains unambiguous before Send and before owner input.
