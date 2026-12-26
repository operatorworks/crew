# Image models belong to crew members: argued plan (Opus, round 1)

**Status: argument, not an approved plan. Astra's rebuttal is outstanding. Do not implement from this file.**

Baseline `fc97eefb`. Reasons for the contested choices are in `critique-opus-r1.md`. Contested items are marked **[contested]** and collected in section 11.

## 1. Outcome

Matt adds a crew member, picks an image model that his model machine reported, opens that member, and makes pictures. The global Images and Code conversation screens are gone. A model added on the model machine appears on the phone with no crew or app release.

Out of scope: the hosted GLM coding catalog, creating repositories, merging Switchboard PR #91, deleting crew members, and local chat models as members.

## 2. Shape

```text
iPhone -> device gateway -> PostgreSQL <- dispatcher -> TLS -> model daemon -> backend process
                                          (catalog poll,       (journal,       (weights, GPU,
                                           one job at a time)   one at a time)  workflows)
```

The dispatcher keeps dialing the model machine, as it does today. **[contested]**

| Part | Location | Knows about models or hardware? |
| --- | --- | --- |
| Device API, catalog, operations | `src/service/` | No |
| Dispatcher and daemon client | `src/service/` | No |
| Generic daemon and fake backend | `model-daemon/` (new) | No |
| Spark backend | `spark/` until its own repository exists | Yes, only here |

`model-daemon/` and `spark/` do not import each other. They meet only at the backend command in section 4.

## 3. Daemon protocol, version 1

This is the current worker protocol with the model rules removed and a catalog added. Schema and golden fixtures go in `contracts/model-daemon.v1/`. The daemon and the crew client are both tested against them.

- `GET /catalog`
- `PUT /operations/{uuid}`, `GET /operations/{uuid}`, `GET .../result`, `POST .../cancel`, `POST .../ack`: existing semantics. The same ID with a different digest is a conflict. An ID is never executed twice.

```json
{"protocol": 1, "complete": true, "models": [{
  "id": "backend-a/example", "revision": "opaque", "label": "Example",
  "state": "ready", "reason": null,
  "image": {
    "operations": ["generate", "edit"],
    "sizes": [{"width": 512, "height": 512}],
    "steps": {"default": 8, "max": 8},
    "seed": true, "maxInputs": 4, "promptBytes": 8192}}]}
```

**Rules**

- The first size is the default. `steps` is null and `seed` is false when a backend has no such setting.
- `state` is `ready`, `preparing` or `unavailable`. `reason` is one of `verifying`, `verification_failed`, `backend_error`, `disabled`.
- `ready` means verified and configured. It does not depend on the GPU being free. A busy machine makes work wait. **[contested]**
- `complete: false` means at least one backend could not list its models. Crew then updates what it received and withdraws nothing.
- Descriptors without `image` are ignored, so other kinds can be added later.

**Limits enforced by crew:** 256 KiB reply, 64 models, unique IDs, ID 1 to 200 bytes, label 1 to 100 bytes with no control characters, 1 to 16 sizes with sides from 64 to 2048 and at most 4 megapixels, steps at most 100, inputs at most 10, prompt at most 8192 bytes. One violation rejects the whole reply. It is treated as a failed poll.

**Daemon changes**

- Open the socket first, then verify weights in the background. Models show `preparing` meanwhile.
- A failed verification affects one model.
- Answer the catalog from memory, on a server that a slow upload cannot block. The current server is single-threaded.
- Return a bounded failure code with a failed operation: `rejected`, `backend_failed`, `timed_out`.

## 4. Backend interface

A backend is an executable listed in the daemon's configuration file:

- `backend describe` prints its models as JSON and exits.
- `backend run <directory>` reads `request.json` and `input/N.png`, writes `result.png`, and exits.

Exit 0 is success. Exit 75 means busy and nothing started, so the operation stays accepted and is retried until its deadline. Exit 65 means the request was rejected. Anything else is a failure.

The daemon owns the journal, deadlines, cancellation by killing the process group, result size limits and crash recovery. A run interrupted by a daemon restart is `indeterminate`. Backend authors need no recovery logic.

These move from `supervisor.py` into the Spark backend: registry, manifests, weight hashing, workflows, sandboxing, the GPU lock, memory headroom, out-of-memory detection, step limits and Qwen's "Image N" prompt rule. The Spark backend takes the GPU lock itself and exits 75 if it cannot. Disk space checks stay in the daemon.

Verification progress comes from repeated `describe` calls: the backend verifies in its own cache and reports `preparing` until finished. The daemon calls `describe` every 30 seconds with a timeout and keeps the last good answer, marked `unavailable/backend_error`, if it fails.

The fake backend in `model-daemon/` lists models with invented names and draws a plain PNG. It is used by tests and by the empty-machine walkthrough.

## 5. Database: migration `153-member-images.sql`

Migration 152 is not edited. There are no users, so old Spark data is discarded.

**Drop** the `erase_spark_owner` trigger and function, then `spark_pins`, `spark_turns`, `spark_chats`, `spark_operations`, `spark_inputs`, `spark_profiles`. Delete `spark-local` rows from `model_readiness`.

**`image_sources`**: `source_id` (operator-chosen name), `label`, `last_attempt_at`, `last_success_at`, `last_error`.

**`image_models`**: `profile_id` primary key, `source_id`, `model_id`, `revision`, `label`, `descriptor`, `state` (adds `removed`), `reason`, `seen_at`. Rows are never deleted.

**`image_inputs`**: as `spark_inputs`, owner scoped.

**`image_operations`**: primary key `(owner_id, id)`, plus:

- `member_id`, with a foreign key to `members(owner_id, member_id)`
- `source_id`, `model_id`, `revision`, `request`, `request_hash`, `width`, `height`, `steps` (nullable), `seed`
- `worker_id`, `lease`, `lease_until`, `dispatched_at`, `cancel_requested`, `ack_pending`
- `state`: `queued`, `running`, `succeeded`, `failed`, `cancelled`, `indeterminate`
- `failure`: `rejected`, `backend_failed`, `timed_out`, `never_sent`
- `content`, `digest`, `created_at`, `finished_at`, `deadline`

Content may be null on a succeeded row, which means it was evicted. Partial unique indexes:

- one unfinished operation per `(owner_id, member_id)`
- one dispatched, unfinished operation per `source_id`, which also protects against two dispatchers on one source

**`image_pins`**: as `spark_pins`.

**Members**

- Widen `members_engine_check` to allow `image`. Leave `profiles_engine_check` alone.
- Add a trigger on `conversations` that refuses members with engine `image`.

**Barriers**

- Recovery barrier on all five tables.
- Maintenance insert barrier on inputs, operations and pins only. On catalog tables it would make every poll fail during a hold.

**Erasure and restore**

- Recreate the final-device erasure trigger for operations, pins and inputs. Member rows stay, as today.
- Restore sets unfinished operations to `indeterminate`, clears `ack_pending`, and sets `seen_at` to `-infinity`. Labels survive and readiness does not. This replaces the Spark lines in `recovery.ts:68-70`.

## 6. Members

- `members.profile` is `img-` followed by the SHA-256 of the canonical source ID and model ID. **[contested]**
- Leave `engineSchema` unchanged. Add `memberEngineSchema` (those five plus `image`) and use it in `createMemberSchema`, `memberSchema` and the `member.spawned` audit payload.
- `spawnWithin` must not index `engineTraits` with `image`. An image member has no instructions, packs or capabilities. Check this in the service. Do not add a refinement to `createMemberSchema`, because `domain.ts` extends it.
- `NativeAgents.create` accepts `image` when the profile is currently ready. The receipt check comes first, as it does now. The non-device spawn path refuses `image`.
- `NativeAgents.list` returns `pi` and `image`. Image members carry `image: {label, availability}` and no subagents. The integration API listing does the same.
- Refuse image members with a clear code when creating a routine, a handoff or a memory. The database trigger is the backstop.

## 7. Device API

| Route | Purpose |
| --- | --- |
| `GET /v1/image-models` | Models for the create form, and whether any source is configured |
| `POST /v1/members` | Existing route, engine `image` |
| `GET /v1/members/{memberId}/images` | Model, availability and the latest 50 operations in one reply |
| `POST /v1/members/{memberId}/images` | Submit |
| `GET /v1/members/{memberId}/images/{id}` | Status |
| `GET /v1/members/{memberId}/images/{id}/content` | PNG |
| `POST /v1/members/{memberId}/images/{id}/cancel` | Cancel |
| `POST /v1/image-inputs` | Existing upload |

Remove `/v1/image-generations*` and `/v1/code-conversations*`. Put the schemas in `packages/client/src/images.ts` and delete `spark.ts`. `qualifiedModelSchema` returns to Pi only.

Another owner's member or picture is 404. Availability is `{state, reason, lastSeenAt}` with states `ready`, `preparing`, `offline`, `unavailable` and `removed`.

**Submit, in order**

1. Load the member for this owner and require engine `image`.
2. Take the owner's admission lock.
3. If the ID exists, return it when the digest matches, otherwise 409. The digest covers the member ID. Readiness is not checked.
4. Lock the model row. If it is not ready, 503 `model_unavailable`.
5. Validate operation, size, steps, seed, prompt bytes and inputs against the current descriptor, otherwise 400 `invalid_settings`. A changed revision alone is not an error. **[contested]**
6. Make room (below) and insert with resolved settings. The server picks a missing seed.

**Limits [contested]**

- One unfinished operation per member, four per owner, sixteen in total.
- Finished pictures: 128 per owner and 256 MiB per owner. At the limit, the owner's oldest finished picture loses its content. New work is not refused for this reason.
- 1 GiB in total across owners. At this limit, reply 429 `storage_full`.
- Operation rows go when their content is gone and they are more than 48 hours old. Retries work for at least 48 hours.
- There is no time-based expiry of finished pictures.

**Cancel**

- Not dispatched: `cancelled` immediately.
- Dispatched: set `cancel_requested` and let the dispatcher call the daemon. A picture that finished first is kept.

## 8. Dispatcher

Replace `spark-dispatcher.ts` with `image-dispatcher.ts` and `model-daemon-client.ts`. Configuration names one source: ID, label, origin, CA, certificate, key. Run one process per source. Environment names lose the `OP_SPARK_` prefix.

**Catalog loop**, separate from the job loop so that a slow transfer cannot delay it:

- Poll every 15 seconds with a 5 second timeout, under an advisory lock for the source.
- A valid complete reply replaces the source's rows in one transaction and marks missing models `removed`.
- A failed poll records only `last_attempt_at` and `last_error`.
- A model is ready when its state is `ready` and `seen_at` is within 90 seconds by the database clock. Admission and display use the same SQL expression.

**Job loop**

1. Claim the oldest queued operation if the source has nothing dispatched. Keep the state `queued`.
2. Ask the daemon for the operation's status. If the daemon cannot be reached, release the claim. Nothing was sent.
3. Commit `dispatched_at`, conditional on the lease, the deadline and no cancel request. **Only then send the PUT.**
4. Set `running` when the daemon reports running.
5. Store the sanitized result, commit, then acknowledge.

**Deadlines**

- Not dispatched after 30 minutes: `failed/never_sent`. This is truthful, because step 3 never happened.
- Dispatched: 12 minutes, slightly longer than the daemon's ten. After that, `indeterminate`.

Dispatch, cancel and the sweeper all lock the operation row and test its state, so only one of them can finish it.

## 9. iPhone app

**Navigation**

- Remove Images and Code conversation. Delete `CrewCodeView`.
- Opening an image member shows its screen, in both compact and split layouts. Pi members keep filtering jobs.
- On the Mac, an image member shows its model and a note that pictures are made on iPhone.

**Create form**

- One picker with a Coding section and an Images section. Instructions appear only for coding.
- Load the two lists independently. One failing does not hide the other.
- No source configured: "Connect a model machine to make images."
- Configured but nothing ready: say which machine, and when it was last seen.

**Image screen**

- Prompt, size, and Advanced with permanently labelled Steps and Seed.
- Numbered source slots with reorder and remove, only if the model can edit.
- When Generate is disabled, a sentence says why.
- Waiting, making, done, failed, cancelled and unknown are distinct. Cancel is offered while unfinished.
- Tap a picture to view it, then Save to Photos or Share. An evicted picture says it was removed to free space.

**Plumbing that is easy to miss**

- `NativeTransport.success` lists every operation ID. A missing entry fails as invalid input.
- `NativeTransport` must keep the error code from the body. `perform` turns every 503 on a write into an unknown outcome. Codes that crew sends for a definite refusal must not be. A 503 without a known code stays unknown.
- `ContractValidation.member`, `agentCreation` and `createdAgent` require Pi. `CommandJournal.prepareAgent` takes a `QualifiedModel`. `CrewWorkspace.createAgent` looks only in `models`.
- `imageContent` checks for 512 or 1024 square.
- Saved drafts: one per member. Delete on success **and** on a definite refusal. Keep the prompt in the form either way.
- Update `PreviewConnection` and the `native.json` fixture so UI tests can reach the new screens.
- Add the photo library usage text to `project.yml`.
- Generate Swift with `scripts/generate-apple-client`. Never edit it by hand.

## 10. Order of work

Each unit is reviewed and passes its checks before the next. Unit 2 is one commit series, since the contract, schema and dispatcher cannot land separately.

1. **Daemon split.** Generic daemon, fake backend, Spark backend behind the command interface, protocol fixtures.
   *Check:* daemon tests with the fake backend, including one failing model, a failing `describe`, busy, cancel, and restart during a run.
2. **Crew service.** Contract, migration, members, routes, dispatcher, recovery.
   *Check:* `npm run check`, `test:api`, `test:recovery`, `test:audit`, `test:routines`, `test:handoffs`, `test:memories`, and the new image tests against real PostgreSQL.
3. **Apple app.**
   *Check:* `scripts/test-apple-core`, `scripts/verify-apple macos`, and a UI journey that creates an image member and generates.
4. **Remove leftovers.** Return the Switchboard pin to the previous archive (`55e04a1d`, version `0.0.0`). Remove Spark scripts from `package.json`, rework `spark/live` for member routes, update docs.
   *Check:* the Cursor policy tests, plus the search below.
5. **Real backend, isolated gateway.** Section 12, steps 1 to 7, with a separate pairing.
6. **Matt's gateway and phone.** **Only with his explicit approval.** Back up the database. Install the new gateway, which migrates at start. Install persistent services for the daemon and dispatcher. Install the new TestFlight build. Rollback is the backup plus the old build, since the migration drops tables.

Search that must return nothing outside migrations 152 and 153:

```sh
git grep -niE 'z-image|qwen|flux|klein|spark|nvidia|cuda|gb10' -- src packages apps model-daemon tests
```

**Required tests**

- Discovery: unfamiliar IDs, two sources with the same label, removal, incomplete catalog, invalid catalog, offline and return, polling during a maintenance hold.
- Creation: lost reply replayed while the model is offline, same request ID with a different model.
- Submission: replay while offline, same ID under another member, model withdrawn between display and submit, two devices submitting at once.
- Dispatch: lost acceptance, lost acknowledgment, never sent, two dispatchers on one source, cancel against finish, deadline against finish.
- Storage: the 129th picture succeeds and evicts the first. Eviction and a concurrent download do not fail each other.
- Isolation: another owner gets 404 on every route. Conversations, routines, handoffs, memories and jobs refuse image members.
- Phone: a refused request does not block the next. A lost reply is retried with the same ID. A late reply after switching members changes nothing.

## 11. Contested, for Astra's rebuttal

| # | My position | What would change it |
| --- | --- | --- |
| 1 | Crew dials the daemon | The gateway cannot reach the model machine, or machines must enroll themselves |
| 2 | Ready means recently reported and verified, not probed by running | A cheap probe that works while the GPU is busy and catches something real |
| 3 | Opaque `profile`, no bindings table | A query or constraint the profile identity cannot serve |
| 4 | Validate settings, ignore a changed revision | A case where the settings stay valid but the owner must confirm again |
| 5 | Evict the oldest picture, no 24-hour expiry | Matt prefers expiry, or database backups grow too large |
| 6 | One unfinished job per member, not per owner | Evidence that one owner's queue starves another |
| 7 | Backends are separate processes | A backend that must keep its model loaded between jobs |
| 8 | Remove Code conversation now | Matt uses it, or wants it kept until chat members exist |
| 9 | Every owner on the installation may use every source | Installations with owners who do not trust each other |

Number 7 is the weakest. One process per picture reloads the weights each time, as it does today. A backend may keep its own long-running server and have `run` talk to it, but the interface does not help with that.

## 12. Done, for the phone

On the physical iPhone, with a TestFlight build of the merged commit and the real backend:

1. There is no top-level Images or Code conversation entry.
2. With no model machine, the create form explains what is missing.
3. With the daemon running and **no database edits**, a discovered image model is offered. Create a named member with it.
4. Open the member, generate, see the picture, save it to Photos.
5. Force quit and reopen. The member and picture are still there. A second image member has separate history, and a coding member behaves as before.
6. Stop the daemon. Within two minutes Generate is disabled with a reason. Start it, and the same member generates again.
7. Add another model on the model machine. It appears in the create form with **no crew release and no app release**.
8. Repeat steps 1 and 3 to 5 on Matt's own gateway, after he approves unit 6.

Simulator, fixture and fake-backend runs do not count. If the phone, Mac or model machine is unavailable, the work is implemented but not accepted, and is reported that way.
