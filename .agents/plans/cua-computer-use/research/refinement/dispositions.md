# Constructive refinement dispositions

Initial reviewed packet: `5cf12190658314f381526f39882c8da6c54e85ff6bd57d95a19f3e92e9bc67b4`. All technical plan files and curated source evidence were embedded. The overview's panel-provider paragraph was replaced with a neutral coverage statement to avoid anchoring. Proposal identities and prior reviews were excluded.

## Sol / Codex CLI initial review

Read response in full. Its coverage map covers every explicit requirement and preserves the architecture. All five findings accepted after checking source or the specific contradictory plan text.

| ID | Priority | Evidence / failure | Disposition |
| --- | --- | --- | --- |
| S1 | Blocking | job-tool-relay.ts proposal requires episode/nativeCallId; job-operations.ts:55–83 identity and reserve schema; job-native-results.ts:13–15 consumes native identities | WP3 now requires owner_input origin, separate uniqueness, conditional SQL fields, shared dispatch and command/history settlement without Pi slot insertion. WP3 tests owner idempotency and no Pi result. |
| S2 | Blocking | Original WP2/3 conflated connection and durable executor identity | WP2 now defines enrolled hostId, durable executorId and transport connectionEpoch; reconcile-only replacement requires durable host fence acknowledgment/inventory before dispatch. WP3 tests an old socket surviving replacement. |
| S3 | Blocking | pi-coding-context.ts:18–24 charges serialized bytes; 1,000,000 context gives <600,000 admission; two 512 KiB images exceed that without any history | WP4 now chooses deterministic smaller renditions/count against final serialized budget, uses rollover only for removable history, and fails irreducible images once. Added max-image/long-history/no-rollover-loop fixtures. |
| S4 | Blocking | WP4 required actual provider acceptance, while WP6 called live-provider qualification optional | WP4/6 now require real-provider image-only fact evidence for each advertised profile/descriptor/endpoint/payload revision; missing evidence is a readiness reason and no model fallback. |
| S5 | Improvement | Original WP5 named the host without explicitly separating viewing device | WP5 now carries viewing-device/controlled-computer labels through selection/header/takeover/input. Never infer This Mac from names/network. Fixtures cover same/different Mac, Linux and mobile. |

## Caller checks during refinement

L1 accepted in WP5: two decoded 1600-square RGBA frames need about 20.5 MB before encoded bytes/overhead, so the prior 16 MiB native cache target was inconsistent. Use 32 MiB and measure it. This is arithmetic, not a measured benchmark.

L2 accepted in WP4: pi-coding-session.ts installs a static global catalog and pi-coding.ts validates its system entries. Carry one selected per-job catalog digest through the existing child boundary and use the same subset in both places. Unbound jobs offer no computer tools; text-only model action admission cannot accept guessed pixels.

L3 accepted in WP5: authorize capture freshness on the host monotonic clock and exact identity; client wall time is display metadata.

Material interface/admission corrections require a focused follow-up against the revised complete snapshot. Opus remains unavailable due authentication and cannot be silently replaced. No final all-seat closure is claimed.

## Grok / Cursor CLI initial review

Read the complete coverage map and all 17 findings. Both scope assumptions were accepted by the reviewer.

| ID | Disposition and source check |
| --- | --- |
| G1 | Accepted. WP2 says host opens the gateway connection and dispatch uses that socket; overview arrow now distinguishes connection initiation from dispatch. No server host listener or Driver import. |
| G2 | Accepted with an explicit SQL-driven drain/activation/install-ack/confirm protocol in WP3. Remove the unspecified owner lease entirely: authority persists until explicit transfer/Return/Stop; no timeout/observer EOF grants another origin. Release terminal bindings only after no-writer coverage. |
| G3 | Accepted, building on S1. Both origins require sql_nonce_v1. WP1 checker now forbids Driver imports under service and server confinement imports in the host package; negative specimens prove it. |
| G4 | Accepted. WP2 exclusivity uses the probed physical desktop-session/input-domain identity, not enrollment ID. WP3 coverage adds the computer conjunct for a binding OR unfinished attempt; truly empty unbound jobs remain settled. |
| G5 | Accepted and sharpened with current source. pi-launch.ts:201–226 receives the child context and owns streamSimple plus onPayload checks. WP4 resolves an authorized reference registry and hydrates in this parent only; child/checkpoints retain references. Rollover cannot abandon unresolved operations. |
| G6 | Partly accepted. WP4 defines intact structured delivered/refused results and prevents native text projection from truncating identities. Reject delivering uncertainty as an ordinary model tool result: current relay/journal uncertainty is a recovery hold, and job-coding-results.ts refuses unsettled results. Keep state uncertain and suspend Pi/mutations until explicit recovery; allow read-only owner previews. This is smaller and avoids inventing a second uncertainty flag or letting the model retry. |
| G7 | Accepted with stronger GC rule. A terminal server receipt alone does not protect against delayed old frames after deleting a local tombstone. WP3 retains compact tombstones for executor lifetime; payloads may be freed after acknowledgment, executor rotation requires complete drain/revocation. Unknown/unacknowledged attempts never expire. |
| G8 | Accepted for Crew/Driver identity distinction. Reject UUID epochs: control/connection epochs are monotonic branded safe integers. Crew host/action/capture/executor IDs are UUIDs; driver tokens have pin-defined opaque schemas and windows are lossless decimal strings. Display primary remains valid. |
| G9 | Accepted. One server preview per physical desktop shared by observers; client one-displayed/one-incoming limits separate. <=64 KiB chunks allow control/ack priority between preview chunks. |
| G10 | Accepted, duplicate S4. Screenshot readiness requires catalog + exact serialization fixture + mandatory production-provider visual-fact qualification. Accessibility-only qualification is separate. |
| G11 | Accepted as UX correction. Live badge and input use the stricter <=2s predicate with readiness/session/geometry/token validity. Host monotonic clock authorizes input. |
| G12 | Accepted, duplicate S5. Viewing device and controlled computer remain separate in header/confirmation/VoiceOver fixtures. |
| G13 | Accepted. Explicit pausing/paused state and active-action tests appear in overview, WP3, WP5 and WP6. Pause closes model and owner input without granting owner authority; Take Over remains explicit. |
| G14 | Accepted. WP5 has one journaled pending input and a separate exact draft; no queued flush, automatic retry or reconnect send. |
| G15 | Accepted. Header/VoiceOver describe Crew input authority and do not promise a physical keyboard lock. |
| G16 | Rejected nonexistent-reference claims: package.json:63 defines npm run openapi; apps/apple/CrewKit/Tests/CrewCoreTests/JobPresentationTests.swift exists. Retain them. Accept workflow-discovery concern: WP6 explicitly invokes new computer suites because npm test lists individual files. |
| G17 | Accepted for canonical action/metadata digest vectors and SDK logging suppression. Extract pure JSON canonical serialization into the portable contract package so host cannot import service code. Reject canonicalDigest on raw image bytes: hash exact bytes with SHA-256, canonicalize metadata separately. |

## Focused follow-up scope

The revised snapshot changes material interfaces. Send the same full plan and current source evidence to all seats once. Ask specifically about owner-origin settlement, connection versus executor fencing, SQL-driven control activation, computer coverage/session identity, typed result projection/uncertainty holds, parent-side image hydration/budget/real-provider gate, tombstones, shared previews and native Pause/input behavior. Do not defend earlier proposals. Missing Opus remains an administrative blocker regardless of the available reviewers' technical conclusions.

## Focused follow-up results and final local corrections

Focused reviewed packet: `1be868987cd3a7eef4aa7042d678ee01ab9b29d380086390fc27677d0ddd61b6`. Sol and Grok completed through their CLIs. Opus failed authentication again. No native replacement or provider substitution was used. These findings were read in full. The following local corrections occurred AFTER that reviewed snapshot, so they are not claimed as independently reviewed bytes. No third automatic loop was run.

| ID | Disposition |
| --- | --- |
| SF1 Blocking | Accepted. WP3 now reconciles all reserved/claimed/in-transit/invoked pre-Pause attempts, persists closed admission, and installs a fresh closed epoch. Resume uses another fresh agent epoch through commit/drain/install/ack/confirm. Old dispatches stay rejected. Final technical closure of this correction remains P3. |
| SF2 Improvement | Accepted. WP2 now coalesces all subscribers into one latest-only capture producer at <=1/s total, prioritizing control before capture as well as between chunks. A stuck noncancellable capture keeps transition pending. |
| SF3 Improvement | Accepted. WP3/5 distinguish initial admitted/pending receipts from terminal computer outcomes. Pending/unknown keep the one native input slot; refused restores the draft once; reconnect does not send. |
| GF1 Blocking | Accepted. WP2 separates current-epoch admission from retained known-attempt/transition settlement. Old admitting sockets may settle known work; new sockets may resend the same immutable drain/activation identity. Server allocates connection epochs. |
| GF2 Blocking | Partly accepted. WP2 now has activationPending and stopping variants. WP3 explicitly makes SQL allocate transition IDs/target epochs; host install-ack keeps admission closed and later dispatch requires final committed authority. Reject duplicate pauseComputer/resumeComputer intents: existing packages/client/src/jobs.ts:37–39 already defines pause/resume/stop. Reject same-epoch Resume because SF1 correctly identifies delayed-dispatch risk; use a fresh epoch. |
| GF3 Blocking | Accepted. WP3 defines closed delivery_unknown/not_invoked/no_further_delivery evidence on the same attempt, with only verified latter classes satisfying no-writer coverage. Computer recovery cannot use owner_linked successor/checkpoint behavior. UI/recovery/SQL allow verified adoption or retained-unknown Stop with proof, not automatic duplicate input. |
| GF4 Blocking | Accepted. WP3 requires dispatch/reconnect to consult compact tombstones and original-executor inventories. Tombstones include attempt/input/result/proof identity; known replay never invokes Driver. Executor retirement requires complete closure/revocation. |
| GF5 Blocking | Accepted as a concrete conservative initial domain model in WP2. One durable DesktopDomainId and canonical per-OS-user lock, one active graphical session per user initially. Volatile OS session/display tokens invalidate captures but do not change enrollment identity or remove unfinished executor coverage. WP1 must prove platform binding/lock before downstream implementation. |
| GF6 Blocking | Accepted. WP3/5 add a typed computer-input receipt with pending/delivered/refused/uncertain phases. Unknown retains and fills the slot; idempotent POST returns original operation/status only; native unknown has no Repeat action. |
| GF7 Improvement | Accepted. WP2 separates ephemeral preview work from start-claimed mutation inventory, coalesces/cancels it on transitions, and makes a slow viewer unable to stall the gateway control read/commit loop. Noncancellable capture contention remains visible pending, not false drain. |
| GF8 Improvement | Accepted with result honesty. WP1/handoff now explicitly gate clean locked catalog reproduction. WP4 qualification includes rendition tier and the smallest allowed tier visual-fact probe. Intact reference must fit <=4096 bytes before dependent input; an oversized projection retains known physical outcome and becomes capacity-held instead of relabeling already delivered input as refused. |

## Closure status

Architecture remains the same. The available independent reviews found real interface gaps; final local corrections make them explicit, but a completed all-seat final closure does not exist. Plan Status remains Blocked.

P1 owner user/local environment: authenticate Claude through the existing subscription. P2 owner planning agent after P1: obtain the missing independent Opus proposal, read it and reopen selection. P3 owner planning agent after P1/P2: review the final candidate packet with all required seats to close the post-follow-up protocol clarifications (especially Pause/Resume, admission versus settlement, uncertainty proof classes, stable domain and native receipts). Preserve this bounded run and all responses; do not declare the local edits independently verified. Exact unblock commands and final candidate location are in 07.

Implementation gate I1 remains the actual Mac/Linux pinned Driver socket/permission/drain/domain probe, and release gate I2 remains complete desktop/native/provider qualification. These are planned work, not experiments claimed complete.
