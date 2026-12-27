I reviewed the five numbered plan files and `research/brief.md` (all hashes match), then traced the checkout. The design is sound overall: it keeps keys out of the Apple keychain, bypasses `CommandJournal`, encrypts on the server with authenticated data tied to owner and revision, and keeps image members. But it leaves out the seam that matters most, and part of it targets code that doesn't exist. I made no edits.

## Requirement → check map

| Requirement | Plan location | Check status |
|---|---|---|
| Enter a key, enable models | 01, 02, 03 | Live journey in 04; no named unit test script |
| On-device protection and transport | 03 | Grounded: `Endpoint.swift:15` allows only https or a loopback fixture; `LiveRESTTransport.swift:22,60` uses an ephemeral session and refuses redirects |
| Server storage and leak boundary | 01, 04 | Sentinel scan in 04; delivery path to the process that runs the model is unspecified (P1) |
| Five providers | 02 table | Matches `live-profiles.ts:111-159`; the only other loader branch is chatgpt-subscription, correctly deferred |
| Image coexistence | 02, 03, 04 | `test:images` and `test:spark-live` are covered |
| Subscription boundary, no flags or compatibility | 00, 03 | Covered |

## Prioritized corrections

**P1. Key delivery into the per-turn runner is unspecified.**
- **Where:** `supervisor-runner.ts:48,53,57`.
- **What happens today:** each turn's runner inherits `BIRBCREW_DATABASE_URL`, re-imports `providers.ts` (which reads keys from `process.env`) and registers profiles. Cursor and Pi run their SDKs inside that same process.
- **Failure:** if the runner decrypts, the installation key ends up in an SDK process, which 01 forbids. If the key travels in activity input or in `Launch`, it lands in Temporal history.
- **Remedy:**
  - Decrypt in the member-worker activity host.
  - Send plaintext only over the supervisor's IPC channel (`supervisor.ts` request → supervisor-host → `AdmittedTurn`), never in `Launch` or activity arguments.
  - Have the runner build the managed profile from that IPC message, not from env.
  - Add a sentinel test over Temporal history and `Launch`.
  - Change "raw database credentials outside the child environment" to mean the native subprocesses only. `claude.ts:78` and `codex.ts:304` already build their own environments; the runner itself needs the database.

**P2. The deployment target is wrong.**
- **Where:** 02 says "dedicated unit in deploy/vm", but `deploy/vm` has no hosted member worker. The real one is the container running `cli.ts worker src/service/providers.ts` (`docs/persistent-deployment.md:60`).
- **Failure:** a worker with zero configured engines won't start: `accounts.ts:37` and `worker.ts:141` both throw.
- **Remedy:** confirm with Matt which installation the phone uses. Then either run the managed controller as its own process with its own config module, or make the static loader optional (no compatibility is required).

**P3. "Restricted DB roles" has nothing to build on.**
- **Where:** there are no `GRANT` or `CREATE ROLE` statements in `src/service/sql`. Every gateway, worker and CLI process runs `store.migrate()` with the same URL (`cli.ts:29`).
- **Remedy:** drop roles and make the installation key the boundary, or scope a migration-owner role as its own work package.

**P4. The list of places to enforce profile visibility is incomplete.**
- **Where:** `birbcrew_ts.profiles` is global, keyed on (name, engine), with no owner column.
- **Remedy:** name every consumer explicitly:
  - `native-agents.ts:17,53`
  - `device-api.ts:84,133`
  - `gateway.ts:446`
  - `cli.ts:63`
  - `store.ts:107,281`
  - `codex-calls.ts:65`
  - `children.ts:113`
  - `integration-api.ts:234`

  Add an owner-binding table, and reserve a name pattern like `images.ts:36` (`image-[a-f0-9]{64}`).

**P5. Rotation can silently switch provider accounts.**
- **Where:** `deployment.ts:136-150` binds `account_digest` and native volumes to `accountId`. A key typed on the phone can't prove which provider account it belongs to.
- **Failure:** "rotation for the same declared account" rests on the user's word, so Claude or Codex native sessions can resume under a different provider account.
- **Remedy:** set `accountId` to the opaque slot ID. Replacing a key creates a new slot and profile unless the user explicitly picks "rotate same account".

**P6. Restore handling is redundant.**
- **Where:** `settleRestoredState` (`recovery.ts:62`ff) already revokes every device after a restore.
- **Remedy:** destroy slots there, and leave the secret table out of capture entirely. Keeping ciphertext in the archive only to discard it on restore adds key-rotation work for no benefit.

**P7. The body cap is hardcoded.**
- **Where:** `readBody` uses a fixed 1 MiB limit (`device-api.ts:22-28`).
- **Remedy:** add a per-route limit parameter. The ingress "disable body capture" change belongs in repo config only; the live proxy stays untouched.

**P8. The acceptance gates contradict each other and lack named tests.**
- **Contradiction:** 04 says a provider with missing entitlements stays "unverified", but completion requires "five live hosted replies".
- **Remedy, in three parts:**
  - **Contradiction:** pick one rule.
  - **Live prerequisites:** list them: Cursor policy qualification (`deployment.ts:84`, `scripts/qualify-cursor-service.py`), an OpenCode ACP executable installed on Spark, and the test accounts.
  - **Unit tests:** add a named script (for example `test:provider-settings`) plus a CI workflow entry for the crypto, revision, cross-owner and visibility tests, per AGENTS.md.

**P9 (minor). Operation-ID replay doesn't compare payloads.** Replaying an operation ID returns the original outcome even if a different key was sent. That's the right trade-off since 01 rules out key fingerprints, but the plan should say so explicitly. Also, `allowLoopbackFixture` should be refused for real key submission.

## Verdict

Not ready to implement. P1 and P2 change which processes hold plaintext and where the controller runs, so settle them first. P3 to P5 are scoping corrections, and P6 to P9 can be fixed inline.
