I couldn't confirm one thing (gap 1 below): the repo doesn't show how the existing phone server runs the hosted member worker.

# Plan: phone-set provider keys for hosted members

**Base:** `da87ccc8`. I read the code and made no edits. I didn't read the other seats' proposals.

## 1. What the code does today

**Where keys come from.** `src/service/providers.ts:8` calls `loadLiveProfiles(process.env)`. It takes the engine list from `BIRBCREW_LIVE_PROFILES` (the strict schema at `accounts.ts:35`). It reads each key from an environment variable: `OPENCODE_GO_API_KEY`, `BIRBCREW_CLAUDE_API_KEY`, `BIRBCREW_CODEX_API_KEY`, `BIRBCREW_CURSOR_API_KEY`, and the names listed under `opencode.env`. A missing key stops the worker at startup (`live-profiles.ts:108`).

**How the worker processes share keys.** There are three layers:
- The main worker (`cli.ts worker`) imports the providers module once. It registers profiles (`deployment.ts registerProfiles`) and starts one Temporal queue per (profile, engine) (`worker.ts runMemberWorker`).
- It forks a supervisor host, which forks a fresh runner (`supervisor-runner.ts:53`) for every turn.
- Each runner re-imports the providers module using the environment it inherited.
- The main worker also uses keys itself: `activities.ts recoverPending` calls `recoverClaudeProposal` with Claude options.

So keys currently sit in the environment of every worker process. Text runners scrub the environment before the SDK loads (`text-turn.ts:9`).

**Gateway.** `device-api.ts` runs as its own process and never loads provider keys. With `Prefer: include-registered-profiles`, `/v1/models` lists `birbcrew_ts.profiles` through `phoneProfilesSql`. That list stays even when no worker is running or keys are missing, so the phone can offer members that can't run. `NativeAgents.create` admits only registered profiles. Hosted turns go through `IntegrationApi`.

**Image discovery is separate.** The image dispatcher (`image-source.ts` reading `CREW_IMAGE_SOURCES`) owns `image_sources` and `image_models` (migration 153). Image members use `availableImageModel`, never `birbcrew_ts.profiles`. Nothing in this plan touches the daemon, the dispatcher or those tables.

**Apple client.**
- `CommandJournal` saves each command's `exactBody` to `Application Support/Crew/Commands/commands.json`. That file is included in device and iCloud backups.
- Hosted message drafts are also written to disk.
- The Keychain vault stores only the device enrollment, as this-device-only and non-synced.
- `NativeREST.perform(mutation:)` maps errors to bounded failure values. `LiveRESTTransport` uses an ephemeral session with no cache and no redirects.

**Server backups.** Server backups copy all three databases and the native state directory (`BIRBCREW_STATE_DIR`). Temporal history is also persisted and backed up.

**Audit log.** `/v1/audit` is readable by clients, and its event types are a closed list.

**Who has authority.** Device owners are plain strings with no admin role. Provider keys and profiles apply to the whole installation, not to one owner.

## 2. Design

The phone is a write-only conduit. It sends a key once over HTTPS. The gateway immediately encrypts it to a public key whose private half only the member worker holds, then discards the plaintext. The database stores ciphertext only. Worker processes decrypt when they load profiles. Keys never pass through environment variables, Temporal payloads, the command journal, logs, receipts or audit records.

**Operator stays in charge of what can run.** `BIRBCREW_LIVE_PROFILES` still declares the engines, accounts, models, working directories and executables. The phone only supplies keys for slots that declaration creates. No compatibility layer and no flag: the environment-variable keys are removed and the sealed store becomes the only source of keys.

### The pieces

**A. Slots** (new `src/service/provider-keys.ts`):

| Engine entry | Slot |
| --- | --- |
| `pi` | `opencode-go` |
| `claude` | `anthropic-api` |
| `codex` with `openai-api` | `openai-api` |
| `cursor` | `cursor` |
| `opencode` | `opencode.<ENV>`, one per declared env name |

A Codex subscription gets no slot (its UI comes after merge to main). Slot names are fixed identifiers, never user text.

**B. Encryption.**
- X25519 with a fresh ephemeral key per submission, HKDF-SHA256, then AES-256-GCM, all from `node:crypto` with no new dependency.
- The associated data binds the recipient key id, slot, version and installation, so ciphertext can't be replayed into another slot.
- `seal()` is the only function the gateway imports. `open()` is used by the worker only.
- Plaintext is capped at 4 KiB and must be printable ASCII, rejecting control characters (which also blocks header injection). Buffers are zeroed where possible; JavaScript strings can't be (see gaps).

**C. Worker identity.**
- New operator command: `node src/service/provider-key-cli.ts init-identity PATH`. It writes a 0600 file and refuses to overwrite one.
- The worker gets the file through a new `BIRBCREW_PROVIDER_KEY_IDENTITY` setting.
- The file must sit outside `BIRBCREW_STATE_DIR` and outside backup capture, the same rule the image daemon applies to its identity file.
- At startup the worker publishes only its public key and key id to the database. A second, different identity is refused.

**D. Migration `154-provider-keys.sql`** (added to the list in `store.ts migrate`):
- `provider_key_recipient`: a single row with key id and public key.
- `provider_key_slots`: slot, engine, declared flag. The worker fills this from its declaration.
- `provider_keys`: slot, version, ciphertext, recipient key id, `set_by_owner`, `set_by_device`, `set_at`, plus `status` (`pending` | `active` | `active_unverified` | `rejected` | `unreadable`) and `checked_at`.
- `provider_key_receipts`: owner, request id, slot, version, and a server-only submission digest of the request id, slot and key. The digest is used only for replay-conflict checks, is never returned, and is deleted after 24 hours.
- `provider_key_administrators(owner_id)`.
- `profile_runtime`: engine, name, `lease_until`, the key versions in use.
- A `provider_key_generation` counter, plus a NOTIFY when it changes.

**E. Authority.** Only owners listed in `provider_key_administrators` may set or clear keys. They are granted by `provider-key-cli.ts grant OWNER`, which needs the private `BIRBCREW_DATABASE_URL`. Any other device gets 403 `forbidden`. Every device of the owner can read slot status.

**F. Gateway routes** (`device-api.ts` and the contract file `packages/client/src/models.ts`, as `providerKeyRoutes`):
- `GET /v1/provider-keys` returns, per slot: status, version, `setAt`, the name of the device that set it, and which profiles need it.
- `PUT /v1/provider-keys/{slot}` takes `{requestId, key}` and returns 202 with the same shape.
- `DELETE /v1/provider-keys/{slot}?requestId=` clears a key.

Rules for the PUT:
- The key travels only in the body, never in the path or headers, so Caddy and access logs can't see it.
- It runs inside `auth.within` and requires the recovery control row to be `active` and maintenance to be `open`.
- The same request id with the same digest returns the original receipt. With a different digest it returns 409.
- No recipient yet → 503 `provider_keys_unavailable`.
- A schema failure returns 400 `invalid_input`. Zod issues are never echoed.
- It adds audit types `provider_key.set` and `provider_key.cleared` to `audit.ts auditEvents`. The audit payload carries only slot, version and device id.
- `phoneProfilesSql` stays the identity filter. A new runnable check joins `profile_runtime` with an unexpired lease and requires all needed slots to be active.
- `registeredProfiles` gains `state: ready | needs_key | offline`.
- Member creation in `NativeAgents.create` and the hosted-turn route return 409 `provider_key_required` or `hosted_worker_unavailable` when the profile can't run.
- The image branches are left as they are.

**G. Worker loading** (`live-profiles.ts`, `providers.ts`):
- `loadLiveProfiles(env, transport, subscription, keys)` takes a key reader in place of the `credential(env…)` lookups. `providers.ts` builds that reader from the database and the identity file.
- An engine with a missing, rejected or unreadable key is left out instead of stopping the worker. The worker may start with no runnable engines while it waits for keys.
- Runners re-import per turn (unchanged), so a rotated key takes effect on the next turn with no restart. The key read happens in the runner, outside workflow code.

**H. Keeping the worker's queues current** (`worker.ts` and `cli.ts`):
- The main worker listens for the generation change (with a 30-second poll as backstop) and refreshes the `profile_runtime` lease every 30 seconds, expiring after 90.
- On a change it reloads profiles through a new optional `reload()` export on the trusted module, falling back to a cache-busting import.
- It then compares the set of runnable (profile, engine) pairs:
  - **Same set (a rotation):** swap the in-memory profile map behind a holder. `memberActivities` and `recoverPending` read `holder.current()` rather than a fixed map.
  - **Set changed:** run `registerProfiles` for the new map. Start Temporal workers, including text-cleanup queues, for added pairs. Shut down workers for removed pairs and wait for them to stop. Removed profiles lose their lease first, so the gateway stops admitting turns before the queue goes away.
- Each new key version is checked once:

| Slot | Check |
| --- | --- |
| `opencode-go` | the existing `GET /models` preflight in `configureGo().prepare` |
| `anthropic-api` | `GET api.anthropic.com/v1/models` |
| `openai-api` | `GET api.openai.com/v1/models` |
| `cursor`, `opencode.*` | none; status becomes `active_unverified` |

  Each check uses `redirect: "error"` and a 10-second timeout, records only the status-code class, and discards the response body unread. A 401 or 403 marks the slot `rejected`. Network failures stay `pending` and are retried with backoff.

**I. Apple client.**
- **Generated code:** run `scripts/generate-openapi.mjs`, then `scripts/generate-apple-client`, to add the three operations to `CrewAPI/Generated`.
- **REST and validation:** add `NativeREST.providerKeys()`, `setProviderKey(slot:requestID:key:)` (with `mutation: true`) and `clearProviderKey`. Add validation for slot ids and statuses in `ContractValidation`.
- **New view `CrewProviderKeysView`:** opened from a "Provider keys" section in `CrewSettingsView` in `CrewConnectionViews.swift`, shown only to administrators (a 403 hides it).
  - Key entry uses a `SecureField` with `.privacySensitive()`, autocorrection off and no content type.
  - The key lives only in `@State`, never `@SceneStorage`, `UserDefaults`, the Keychain, drafts or the journal.
  - It is cleared on success, on leaving the view, and when the scene goes inactive or to the background.
- **Lost acknowledgement:** on `.unknownOutcome` the view keeps the same `requestID` and in-memory key, offers "Retry", then re-reads `GET /v1/provider-keys`. If the app is killed, the user re-enters the key and the new version supersedes the old one.
- **Picker:** `CrewWorkspace.refresh` keeps `needs_key` and `offline` profiles visible but disabled, with an "Add key" link.
- **Not touched:** `CommandJournal`, `JournalTarget`, `LiveRESTTransport` and `NativeTransport`, apart from an assertion that this operation id never passes an `exactRequestBody`.

### Data handling summary

| Surface | Handling |
| --- | --- |
| Storage | Ciphertext only, in the database. The private key sits in a separate 0600 file the worker owns. |
| Transport | Phone → Caddy over TLS → gateway on loopback → encrypted at once. The key is never in a URL or header. |
| Logs | The new code never logs request bodies or provider responses. Test hooks catch any key bytes in stdout or stderr. |
| Receipts | The receipt returned to the phone has slot, version, status and time only. |
| Server backups | They hold ciphertext without the identity file, so a restore leaves slots `unreadable` until the user re-enters keys. Recovery docs say this. |
| Device backups | No key bytes are ever written to app files or the Keychain. |
| Git | Fixtures use only synthetic markers. Live evidence is written outside the repo. A gitignore entry covers the evidence and identity filenames. |

## 3. Change points

| Area | Files |
| --- | --- |
| Server, new | `src/service/provider-keys.ts`, `src/service/provider-key-cli.ts`, `src/service/sql/154-provider-keys.sql` |
| Server, edited | `store.ts` (migration list), `live-profiles.ts`, `providers.ts`, `accounts.ts` (export slot derivation; `credential()` no longer used), `worker.ts`, `cli.ts`, `activities.ts` (profile holder), `device-api.ts`, `native-agents.ts`, `audit.ts`, `erasure-inventory.ts` (the new owner-keyed rows need an erasure decision; check the existing information-schema tests) |
| Contract | `packages/client/src/models.ts`, `packages/client/openapi.json` (generated), `scripts/generate-openapi.mjs` (if it needs a status for the new operations) |
| Apple | `NativeREST.swift`, `ContractValidation.swift`, `CrewWorkspace.swift`, `CrewConnectionViews.swift`, a new `CrewProviderKeysView.swift`, `PreviewConnection.swift` (a scenario), `tools/apple/generated-files.json`, and the generated Swift files |
| Harnesses | `tests/proof/live-profiles.ts` and `scripts/qualify-cursor-service.py` stop passing keys through the environment and seed the store with `provider-key-cli.ts set SLOT --key-file`, which reads stdin or a file, never a command-line argument |
| Docs | `docs/member-profiles.md`, `docs/persistent-deployment.md`, `docs/native-clients.md`, `deploy/vm/reference-restore.md` |
| Untouched | Switchboard, `image-daemon/*`, `image-dispatcher.ts`, `image-source.ts`, the proxy files (`proxy-relay.ts`, `proxy-profiles.ts`, `proxy-credential.ts`), `spark/*` runtime and worker, and fault files |

## 4. Sequence (one PR each, merged by Matt; nothing implemented or published by panelists)

1. **Store, encryption, CLI, migration, worker loading.** This is the authority and propagation core. Ground it first by confirming the member worker's OS user, unit and restart policy on the phone server.
2. **Gateway routes, contract and OpenAPI, runnable leases, admission checks, audit types.**
3. **Apple client:** generated code, view, workspace and tests. Run on a Mac with Xcode 26.2 or later.
4. **Docs, restore notes and the Spark live harness**, then the live run.

Before each push: `npm ci --ignore-scripts && npm run check`, plus `npm run test:codex test:proxy test:trusted test:api test:images test:recovery` as each PR touches those areas. Open draft PRs to get CI.

## 5. Failure handling

| Failure | Result |
| --- | --- |
| No recipient registered | 503 `provider_keys_unavailable`; the UI says the server's hosted worker isn't set up. |
| Identity file missing or unreadable at worker start | Worker exits with a message naming the setting only. |
| Recipient key id doesn't match the ciphertext (after restore or identity change) | Slot `unreadable` until re-entered. |
| Decryption or tag failure | `unreadable`, plus one warning containing the slot and nothing else. |
| Provider rejects the key | `rejected`; the profile stays out of the runnable set. |
| Provider unreachable | Stays `pending` and is retried. |
| Worker offline | Lease expires → `offline`; creation and turns get 409. |
| Phone timeout | `unknownOutcome` → retry with the same request id, then reconcile by reading status. |
| Same request id with different content | 409. |
| A change arrives mid-turn | The turn already running keeps the key version it loaded; the next turn uses the new one. A cleared key makes later turns fail admission, not run without a key. |
| Database held for recovery or maintenance | The existing 503 or 409 codes. |

## 6. Tests

**Unit (Node):**
- Encryption: round trip, tamper, wrong slot or version, wrong recipient.
- Every slot derivation from `BIRBCREW_LIVE_PROFILES`.
- `loadLiveProfiles` with the injected key reader: missing, rejected and active keys; Cursor and OpenCode env-name slots.
- A plan check that `providers.test.ts` still covers what its existing environment-variable error tests covered.

**Gateway (`tests/service/provider-keys.test.ts` with the disposable Postgres used by `integration-api.test.ts`):**
- Admin versus non-admin.
- Replay and conflict.
- Key absent from response, audit, receipts table and `pg_dump` output, while ciphertext is present.
- Path or header keys refused.
- The `registeredProfiles` state matrix.
- 409 on create and turn.
- Image routes and `member-images.test.ts` unchanged.

**Worker:**
- An add/remove/rotate reconcile test with fixture providers.
- Runner re-import picks up a rotated key.
- Key absent from the environment of the main worker, supervisor and runner (read `/proc/<pid>/environ` in the confinement fixtures).
- Key absent from Temporal history, captured with the dev server in `test:trusted` style.

**Apple (`CrewCoreTests`):**
- After set and clear, the journal bytes and the hosted-drafts directory don't contain the marker.
- Errors are bounded.
- Status decoding.
- A Preview UI journey in `Tests/UI/CrewJourneys.swift`.
- Run with `scripts/verify-apple macos` and `ios --destination <owned simulator>` on Xcode 26.2 or later.

**Live Spark (tiny, secret-safe, run with `ssh spark`, opt-in through `OP_PROVIDER_KEYS_E2E=1`):**
- **Setup:** a throwaway Postgres container, a Temporal dev server, and the branch's gateway and worker on random loopback ports. The identity goes in a tmpfs directory and is removed after the run. Real keys are read from operator 0600 files given by path; they never appear in argv, environment or the repo.
- **Steps:**
  1. Grant admin and pair through the CLI.
  2. `PUT` one key per configured slot through the gateway.
  3. Wait for `active`.
  4. Create a hosted member.
  5. Run a single short turn ("Reply with OK", minimal output-token cap).
  6. Rotate to an invalid key and expect `rejected`.
  7. Clear it and expect `needs_key` and 409.
- **Image members:** run an isolated dispatcher against the `image-daemon/fake-backend` fixture so image members still appear. This avoids any Spark model or GPU assumption.
- **Secret checks before writing evidence:** scan gateway and worker stdout and stderr, `pg_dump`, the Temporal workflow export and the evidence directory for the key bytes held in memory. Any hit fails the run and writes nothing.
- **Receipt:** contains slot, status, version and timing only.
- **Never touched:** the live gateway, proxy, database, daemon, dispatcher, faults, and `OP_SPARK_PAIRED_ORIGIN`.

## 7. Tradeoffs and alternatives

- **Chosen: gateway encrypts to a worker-held key.** The gateway, the database and backups can never read keys. It costs one new operator file and a recipient row.
- **Alternative: an operator-held secret file per slot, with the gateway writing over a shared mount.** Rejected: it needs cross-user write permissions, puts plaintext on disk, and drags in backup capture rules.
- **Alternative: restart the worker when the slot set changes** (exit 75 plus `Restart=always`). Simpler than live queue reconciliation, but it depends on the phone server's service manager, which the repo doesn't show, and it interrupts every engine. It's the fallback if reconciliation proves too risky in review.
- **Alternative: per-owner keys.** Rejected for now. Profiles, Temporal queues and the worker are installation-wide, so per-owner keys would need per-owner profile names.
- **Kept on purpose:** no environment-variable fallback (no compatibility requirement). The phone sees no characters of the key, not even the last four.

## 8. Gaps to resolve before implementation

1. How the existing phone server runs the member worker (unit, OS user, restart policy, state path). There's no member-worker unit in `deploy/vm`, and both the identity file location and the restart fallback depend on it.
2. Whether `erasure-inventory` and the content-erasure tests require every owner-keyed table to be listed.
3. Whether the Codex driver with an API key reaches `api.openai.com` directly, which decides if that check is valid, and whether Cursor has any check that doesn't spend tokens.
4. Plaintext lingers in V8 strings in the gateway and runner. Zeroing is best effort only; document it.
5. The coding worker's own Go key (`crew-coding.service`, `/etc/crew/coding.json`) is out of scope and stays operator-managed.
6. Whether iOS offers to save the `SecureField` entry as a password must be checked on a physical device.
