The plan still has material safety holes. The coverage map is below, then only the remaining gaps.

## Requirement coverage

| Requirement | Plan location | Coverage |
| --- | --- | --- |
| Cua pin, socket route, Mac attribution, X11-first matrix, Deskhand removal without deleting the boundary checker | 01, 06 | Covered |
| Pi-only computer lane, Linux server vs desktop hosts, no flags or compatibility backend | 00, 04, 06 | Covered |
| `owner_input` origin without fabricated episode or native-call IDs; Pi slot left untouched | 03, 04 | Partial — admission and receipt settlement below |
| Executor identity vs connection fence | 02, 03 | Gap |
| SQL drain, activation, ack, and Pause | 02, 03, 05 | Gap |
| Desktop identity and no-writer coverage | 01, 02, 03 | Gap |
| Intact typed results; uncertainty does not become success or a new mutation | 03, 04 | Partial — evidence class and recovery path below |
| Trusted-parent hydration, both budget stages, mandatory real-provider image gate | 04, 06 | Partial — catalog gate and rendition identity below |
| Executor-lifetime tombstones | 03 | Partial — lifetime is specified; dispatch use is not |
| Shared preview and control priority | 02, 04 | Partial |
| Native pending input and freshness | 05 | Partial — freshness rule exists; pending receipt does not |
| Canonical digests, lossless window IDs, `sql_nonce_v1`, AG-UI without image bytes | 02, 03 | Covered |

Panel Blocked status is the known administrative gate, not a new technical finding.

## Findings

### 1. Blocking — connection fence rejects the settlement path it depends on

**Location:** 02, “Fail closed on … wrong executorId or connectionEpoch”; same section, “Old sockets may deliver status for existing attempts, but cannot admit work.” 03, drain receipt bound to `connectionEpoch`.

**Source / gap:** Attempt identity is immutable and `executorId` survives reconnect. `connectionEpoch` is a transport fence. Those two rules conflict on the same socket: a fail-closed epoch check drops status for attempts the old socket already admitted. A drain or result receipt that still carries the pre-reconnect `connectionEpoch` has no defined validator once the server has installed a newer one.

**Failure mode:** The agent treats every old-epoch frame as illegal. The process that holds the Driver outcome cannot settle it. Reconnect during Take Over or Pause discards a valid drain, starts a second transition, or leaves the admitted click executable while SQL moves on.

**Correction:** Keep admission and settlement as separate checks. The server assigns `connectionEpoch`; the host echoes it. Only new admission requires the current epoch. Result, status, and drain frames for attempts already in the host inventory are valid on the socket that admitted them when executor, attempt, and input digest match. A newer connection may resend the same drain or activation identity. It must not mint a new control transition or a new attempt.

### 2. Blocking — host-proposed epochs and an incomplete control union

**Location:** 02, `ControlState` variant list. 03, “drain receipt binding old epoch, proposed epoch…” through the Pause and Stop paragraphs. 05 and 06, pausing, Stopping, and Stopped behavior. Command set in 03: `takeComputerControl`, `returnComputerControl`, `computerInput`.

**Source / gap:** 03 also says PostgreSQL is the sole controller. The host-built drain receipt still carries a proposed epoch. The closed union has `yielding` and `paused`, and it has `stopped`, but it has no post-drain pre-ack state and no `stopping` state. Pause is described in prose and has no command. “Resume” is mentioned and is not an intent. The Take Over receipt’s proposed epoch is the only drain shape, so a Pause drain is indistinguishable from a controller change. `Owner client commands compare current revision and epoch` does not name the control variant or device.

**Failure mode:** The host chooses the next epoch. Pause reuses activation and opens owner admission. The UI shows Stopped or owner control while Driver input is still admitted. Epoch-only checks accept `computerInput` during `paused` or `yielding`. A lost ack retries as a second transition.

**Correction:** Add `pauseComputer` and `resumeComputer`. Keep Stop on the existing owner-stop command. SQL allocates the transition id and any next epoch before the host acts. The drain receipt echoes that id, the current epoch, `executorId`, `connectionEpoch`, and the admitted-attempt inventory. Pause and Stop use a same-controller drain. Add `activationPending(epoch, transitionId, target)` and `stopping(epoch, transitionId)`. The host ack of activation means the epoch is installed and local admission is still closed. SQL confirms `owner`, `agent`, `paused`, or `stopped` only after that matching ack. `resumeComputer` reopens admission for `previousController` on the same epoch. `computerInput` reserve succeeds only for confirmed `owner(epoch, deviceId)` with the same revision, epoch, and device. Installing an epoch does not itself send or accept desktop input.

### 3. Blocking — computer uncertainty can still admit a successor

**Location:** 03, “Uncertain counts as no-writer only with host evidence…” 04, “until existing explicit recovery settles it.”

**Source / gap:** `job-coding-results.ts:62–66` turns a non-completed operation into checkpoint text and, when `linkedOperationId` is set, records that the owner authorized a separate operation. `effectsCoverageHasNoWriters` treats allocator `uncertain` plus any `settlement` as no-writer. The plan tells the agent to use that existing recovery and also tells it not to fabricate a tool result or admit a successor while old input can still execute. Computer uncertain state does not store which of those proofs exists.

**Failure mode:** The agent calls the linked-operation settlement for a computer attempt, writes a normal tool result, and starts another click. Or it treats any settlement object as no-writer and releases the desktop while the first input can still land.

**Correction:** Store a closed evidence variant on the computer operation: `delivery_unknown`, `not_invoked`, or `no_further_delivery`, each with the host proof digest. Only `not_invoked` and `no_further_delivery` satisfy no-writer coverage. Recovery updates that same attempt in place. Computer attempts do not use the `owner_linked` checkpoint path. A later action waits until the stored class is one of those two proofs.

### 4. Blocking — tombstones are retained and then not used as the fence

**Location:** 03, tombstone paragraph and the journal-loss / reenrollment paragraph.

**Source / gap:** The plan keeps a compact tombstone for the executor lifetime and says deleting it makes a delayed dispatch unsafe. It never says dispatch reads it before Driver, or that reconnect inventory includes tombstones as well as unsettled rows. Coverage is described against the current binding. Reenrollment replaces `executorId` while prior uncertainty must remain.

**Failure mode:** After ack, the host deletes the payload, misses the tombstone on reconcile, and runs the click again. After reenrollment, coverage follows the new `executorId` and drops the lost executor’s attempts, so a new generation is admitted while the old process can still deliver.

**Correction:** A tombstone stores attempt id, input digest, and terminal class. Dispatch and reconnect load every tombstone for that executor and return the recorded class with no Driver call. Unfinished attempts stay in coverage under the executor id on the attempt. A new executor rejects old attempt ids. Retiring an executor and dropping its tombstones happens only after no-writer reconciliation and after every binding and epoch that names it is revoked.

### 5. Blocking — desktop uniqueness has no identity when the OS session token changes

**Location:** 01, “normalized physical desktop-session identity.” 02, uniqueness on that identity. 03, computer coverage conjunct “whenever a binding OR unfinished computer attempt exists.”

**Source / gap:** Session replacement invalidates captures and requires reconciliation. The plan does not say which probed fields are the durable input-domain key, or how exclusivity and coverage behave when the OS token changes after lock, sleep, reboot, or re-login. `effectsCoverageActive` is a readiness-shaped predicate. The new conjunct can be implemented the same way.

**Failure mode:** A volatile display or session id becomes the unique key. Re-login creates a second enrollment for the same seat, or the old binding never matches and the desktop stays held. Offline readiness is treated as settled coverage, and a successor job sends input while the unfinished attempt is omitted.

**Correction:** WP1 records the candidate stable domain fields and the volatile session and display fields separately. Uniqueness and enrollment use the stable domain key plus owner. Volatile session and display values invalidate captures and require reconciliation on the same enrollment. Computer coverage is the attempt inventory and its delivery evidence. An offline or locked host with an unfinished attempt is held coverage. Heartbeat, readiness, and the current binding’s session token do not settle it and do not release the seat.

### 6. Blocking — owner input’s receipt collapses pending and unknown

**Location:** 03, “Owner completion updates the original command receipt.” 05, one command awaiting a receipt; Retry “only where the server receipt contract permits it”; unknown click has no Repeat.

**Source / gap:** Completion in the current ledger is the completed result (`job-operation-contract.ts` `operationResult`: text and `isError`). Uncertainty is a different operation state. The plan defines the receipt update for completion and leaves the uncertain receipt and the Retry permission unspecified. The native journal otherwise retains unsent intent until a receipt arrives.

**Failure mode:** A lost owner click stays “awaiting receipt,” and reconnect or Retry submits it again. Or the first HTTP success marks the command delivered while the operation is still `delivery_unknown`. The single pending slot and the “Outcome unknown” card disagree, and the composer Send path creates a second command.

**Correction:** The owner command receipt resolves to the operation’s typed class: delivered, refused, or uncertain. Uncertain is a finished receipt: it fills the single slot, disables Send, and authorizes no dispatch. Retry of identical command bytes returns that same operation. A refusal returns the unchanged draft and frees the slot. Only an explicit Send creates a new command id. Reconnect, foreground, and open fetch status and do not send.

### 7. Improvement — preview work can occupy the control barrier

**Location:** 02, one queued preview chunk and ack priority. 03, `executor.ts` serializes all input. 04, preview does not consume the mutation slot.

**Source / gap:** Chunk priority orders bytes on the socket. The executor lock and the drain inventory are separate. Preview capture is not defined as cancellable work outside the drain set.

**Failure mode:** The preview loop takes the single desktop lock or is recorded as an admitted attempt. Pause and Take Over wait on the next screenshot, or a preview issued after admission closes appears in the drain and blocks confirmation.

**Correction:** Drain inventory contains only start-claimed journal attempts. Preview capture is omitted from that inventory, cancelled when a transition starts, and is not started again until SQL confirms the new control state. The gateway reads and commits fence, drain, status, and action frames before it copies preview bytes. A slow viewer is dropped from the shared latest frame and cannot stall that read loop.

### 8. Improvement — image qualification is not tied to the bytes that will actually be sent

**Location:** 04, “Verify this against a clean install in WP1,” rendition tiers, and qualification identity. 01 acceptance and 07 WP1 verification omit that check.

**Source / gap:** Supplemental evidence says the planning `node_modules` catalog is corroboration only. WP4 depends on a fresh lock install that WP1 and the handoff never gate. Qualification is per profile, endpoint, and image-payload revision, while several size tiers can be sent under one loose revision. `nativeResultBytes` is 4096 in `job-native-results.ts:10`, and the intact reference is required to survive that projector.

**Failure mode:** Screenshot readiness follows the planning catalog hash. A large-image provider pass authorizes a smaller illegible rendition. The native projector head/tail-truncates capture tokens when the canonical reference exceeds 4096 bytes.

**Correction:** WP1 acceptance includes a clean install from the committed lock and a recorded reproduction of the glm-5.3 text row and the glm-5.3-flash image limits. Payload revision includes the rendition tier. The real-provider visual-fact check runs at the smallest tier that dispatch is allowed to send; larger tiers are not a substitute. Admit a computer result only when the canonical intact reference, excluding the human summary, fits in 4096 UTF-8 bytes. Above that limit, refuse the result. The summary uses only the residual bytes.
