I'll ground the proposal in the checkout: confirm the base, then trace engine config, provider loading, gateway/worker/proxy paths, Apple command entry points, and image discovery before selecting a design.

The checkout matches the requested base. Next I’ll map process boundaries, secret handling, and Apple command flow so the design sits on the real authority and discovery paths.

Checkout is `da87ccc8c66d78db89512c2ed10e370e12bfa6a1` on `plan/provider-api-keys`. The proposal below is grounded in that tree.

## Approach

Put provider secrets in a **worker-owned private directory**, not in PostgreSQL, not in the Apple command journal, and not in the image discovery path. The paired Apple client sends keys over the existing HTTPS device API. The device gateway authenticates the device, then relays the write to the member worker. The worker stores the keys, rebuilds live profiles, and registers hosted members. Image discovery stays with the image dispatcher. Existing Go catalog models, registered hosted profiles, and discovered image members stay on the same picker.

This matches the current process split:

- Device gateway (`src/service/gateway.ts` devices mode → `createDeviceGateway`) authenticates phones and lists models. It does not load provider keys today.
- Member worker (`cli.ts worker src/service/providers.ts`) is the only process that currently reads `BIRBCREW_LIVE_PROFILES` and engine API keys. `providers.ts` loads once at import. The parent worker keeps that map for Temporal queues and Claude recovery (`activities.ts` uses `profiles.get(...).claude`, including `apiKey`). Each turn runner re-imports the same module in a fresh process.
- Image dispatcher (`image-dispatcher.ts` + `image-source.ts`) polls daemon catalogs into `image_models`. The phone reads `GET /v1/image-models`. That path does not use hosted-member keys.
- Coding-job Go readiness (`model-catalog.ts`, `OPENCODE_GO_API_KEY_FILE`) is a separate catalog from hosted `registeredProfiles`.

## Ownership

| Concern | Owner | Why |
| --- | --- | --- |
| Device authentication | Device gateway / `DeviceAuth` | Existing phone authority. Any request without a valid `crewd.` bearer is `401` before body handling. |
| Secret bytes | Member worker | Keys are installation credentials, same scope as today’s worker environment. Gateway holds them only for the relay hop. |
| Non-secret live account config | Worker file beside the keys | `accounts.ts` `liveProfiles` is strict: engine, account label, model, and for Cursor/OpenCode cwd/executable/env names. Keys alone cannot register profiles. |
| Hosted profile registration | Member worker `registerProfiles` | `GET /v1/models` with `Prefer: include-registered-profiles` reads `birbcrew_ts.profiles`. Registration already persists across worker restarts. |
| Hosted turn execution | Worker + Temporal + gateway hosted routes | `device-api.ts` hosted PUT/GET already requires a running member client. |
| Image discovery | Image dispatcher | Unchanged poll/write of `image_sources` / `image_models`. |
| Go coding catalog | Coding worker / `model_readiness` | Preserve as today’s external text provider list. Do not fold it into hosted key setup. |
| Phone command journal | Apple `CommandJournal` | Jobs and agent creates only. Keys never enter `exactBody`. |
| Backups / git | Operator capture + repo ignore rules | Secret directory stays out of public configuration export and out of git. |

Authority for writes: an authenticated device on this installation. Keys are not per-owner today; the worker environment is process-wide. Reads return presence only (`configured: true/false`, engine, account label, model, runnable), never key material or a suffix.

Subscription Codex (`chatgpt-subscription`) stays operator-file based. Its Apple UI waits until after merge to main.

## Exact change points

Leave these untouched: `src/service/gateway.ts`, `src/service/proxy-*.ts`, `image-daemon/proxy.mjs`, `src/service/store.ts` migration list, `src/service/sql/**`, `image-daemon/**`, `src/service/image-dispatcher.ts`, `src/service/image-source.ts`, `tests/proof/**/*fault*`. No new backend repository. No Switchboard pin change. No Spark model or hardware literals in Crew or Switchboard.

**New**

- `src/service/provider-keys.ts` — directory layout, atomic `0600` writes, receipt files keyed by `requestId`, status projection with no secrets.
- `src/service/provider-key-socket.ts` — worker Unix socket server and gateway client. Socket lives in a `0700` directory. Gateway never opens the key files.

**Worker load path**

- `src/service/accounts.ts` — keep `liveProfiles` strict. Add the key-directory setting. Stop treating missing keys as a process-killing startup error when the directory is the configured source; missing keys mean that engine is not runnable.
- `src/service/live-profiles.ts` — `loadLiveProfiles` reads keys from the worker directory. `credential()` still refuses empty values. Errors still name the field, never the value.
- `src/service/providers.ts` — still the worker module, but load from the directory rather than ambient engine env. Keep top-level export; add an explicit reload function the worker parent can call.
- `src/service/cli.ts` — worker branch starts the key socket, loads profiles from the directory, and on a successful key/config write drains and re-execs so the parent map and Temporal queues match. Today queues are started from the startup map (`worker.ts`); a runner re-import is not enough for Claude recovery or a newly enabled engine.
- `src/service/worker.ts` — allow a worker with zero engines to stay up and wait, instead of `No member engines configured`. After reload/re-exec, start only engines that have both non-secret config and a key.

**Device API and contract**

- `packages/client/src/models.ts` (or a small adjacent contract module) — `GET /v1/provider-accounts`, `PUT /v1/provider-accounts/{engine}`, `DELETE /v1/provider-accounts/{engine}`. PUT body: `requestId`, account label, model fields required by that engine, and `apiKey`. Response: receipt without `apiKey`. `Cache-Control: no-store`.
- `src/service/device-api.ts` — authenticate, then relay to the worker socket. Do not write SQL. Do not log bodies. Unknown engine or extra keys → `400 invalid_input`. Worker socket down → `503`.
- `packages/client/openapi.json`, generated Apple client, `scripts/generate-openapi.mjs` / `scripts/generate-apple-client` outputs.
- `src/service/native-agents.ts` / picker queries stay as they are: hosted profiles from `phoneProfilesSql`, image models from `listImageModels`, Go models from `readModelCatalog`.

**Apple**

- `apps/apple/CrewKit/Sources/CrewViews/CrewConnectionViews.swift` — Settings section “Provider accounts” with `SecureField`s. Subscription controls omitted.
- `apps/apple/CrewKit/Sources/CrewCore/LiveRESTTransport.swift` — already ephemeral, no cookie/credential/cache store; keep that for the key PUT.
- `apps/apple/CrewKit/Sources/CrewCore/NativeREST.swift`, `NativeTransport.swift`, `CrewWorkspace.swift` — new operations; mutation unknown-outcome handling without journaling the body.
- `apps/apple/CrewKit/Sources/CrewCore/CommandJournal.swift` — no new target. Existing rule stands: never put a bearer or invitation in an entry; keys join that list.
- `apps/apple/CrewKit/Sources/CrewViews/CrewForms.swift` — keep showing ready Go models, registered hosted profiles, and image models together.

**Docs / ignore**

- `docs/member-profiles.md`, `docs/native-clients.md` — phone key setup, worker directory, restart, presence-only status.
- `.gitignore` — ignore a local key directory if one can appear in a checkout.

`BIRBCREW_LIVE_PROFILES` remains the non-secret engine document for operator/proof workers. The phone path writes the same shape into the worker directory so `readLiveProfiles` stays the single schema.

## Storage, transport, logs, receipts, backups, git

**Storage.** One `0700` directory owned by the worker account, outside native conversation state and outside `/etc/crew/public`. Files: non-secret `live-profiles.json`, one `0600` key file per engine, receipt files with `requestId`, engine, digest of the non-secret fields, timestamps. No key in PostgreSQL, Temporal, profile rows, or image tables. Profile rows keep only `account_digest` of the label, as today.

**Transport.** Phone → existing HTTPS device origin, device bearer, TLS as today. Gateway → Unix socket, not TCP. Response never includes the key. Apple uses `SecureField`, clears it after a confirmed receipt, and does not write the key to Keychain, UserDefaults, SceneStorage, or the journal. Device bearer stays in the existing Keychain vault.

**Logs.** Gateway already returns `{error: code}` only. Worker/CLI must not print request bodies. `diagnostics.ts` `redact()` already strips `api_key` shapes; key-write failures should use fixed codes so redaction is not the only control. Image dispatcher continues to log only `Image source temporarily unavailable`.

**Receipts.** PUT is idempotent on `requestId` + engine + non-secret digest. Same id and same digest returns the stored receipt. Same id and different digest → `409`. Receipt contains no secret. Lost Apple reply: `GET` status; if the engine is configured, treat as success; if not, the user re-enters the key. Do not auto-retry a body the phone no longer has.

**Backups.** Reference capture exports allowlisted public configuration only; private credential files are rejected from `publicFiles`. Keep the key directory off `stateRoots` and off public export. Application DB dumps then contain no provider keys. Restoring an old DB backup must not invent keys; the operator re-supplies the directory or the phone sets keys again. Existing DB backups still contain webhook secrets; that path is unchanged.

**Git.** Keys never enter the tree. `.env` is already ignored. Tests use synthetic values in temp directories.

## Sequencing

1. Key directory, atomic writes, receipts, status projection; unit tests with synthetic keys.
2. `loadLiveProfiles` reads that directory; worker can start with zero runnable engines.
3. Worker socket + re-exec/reload so parent map, supervisor runners, and `registerProfiles` agree.
4. Contract + `device-api.ts` relay; OpenAPI and Apple client generation.
5. Apple Settings UI and picker preservation; no journal integration.
6. Docs.
7. Local fast gate: `npm ci --ignore-scripts && npm run check`. Then `npm run test:api` and hosted/image service tests that cover the picker.
8. Heavy proof on Spark with an **isolated** gateway, worker, dispatcher, and database. Do not use the live phone gateway, proxy, DB, daemon, or dispatcher.
9. On a Mac with Xcode 26.2+: `scripts/verify-apple macos` (and iOS simulator if UI journeys change).
10. After merge to main: subscription UI as a follow-on. Live phone rollout only with explicit approval.

## Failure handling

- Unauthenticated → `401`, no socket call.
- Malformed JSON, unknown engine, empty key, unknown fields → `400`, no write.
- Worker socket missing → `503`; Apple keeps the typed secret until the user cancels; nothing journaled.
- Disk full / rename failure → previous files remain; `503`; status unchanged.
- Key stored but profile registration fails (account label digest mismatch on an existing profile name) → keep the key, report not runnable, surface the existing “use a new profile name / stable account label” rule.
- Provider rejects the key on first turn → member turn fails closed; status can stay `configured` until a later explicit probe. A catalog listing is not inference proof (`docs/native-clients.md`).
- Image source down → image models go offline/unavailable as today; hosted members unaffected.
- Worker re-exec during a turn → drain in-flight supervisor work first; if drain is uncertain, refuse the reload and keep the previous process.
- DELETE key → remove file, re-exec, engine disappears from runnable hosted profiles. Existing members keep their spawn identity; new turns fail until the key returns. Image members unchanged.

## Tests

**Local, synthetic keys**

- Directory mode `0700`, file mode `0600`, atomic replace, receipt replay/conflict.
- Status/receipt/OpenAPI/Apple fixtures contain no key field.
- `loadLiveProfiles` builds Pi/Claude/Codex-API/Cursor/OpenCode from files; missing key omits that engine; unknown JSON keys still refused.
- Device API: auth required; PUT does not echo the key; gateway logs and error bodies scanned for the synthetic secret.
- Worker re-exec registers the new profile; `GET /v1/models` + `include-registered-profiles` lists it; `GET /v1/image-models` still lists dispatcher rows; Go `models` array still present.
- Apple: journal entries after a key save contain no key bytes; `NativeTransport` allowlists the new operation IDs; SecureField is `privacySensitive`.
- `npm run check` including `check:openapi`.

**Tiny secret-safe live Spark tests** (isolated processes, private evidence dir, no live phone mutation)

- Start isolated device gateway, member worker, image dispatcher, Temporal, disposable DB.
- Confirm empty hosted list and that discovered image models still appear when a fixture or already-qualified image source is attached. Do not hardcode a Spark model id in Crew.
- PUT one synthetic-invalid key; confirm refusal and absence from logs/receipts.
- PUT one real key from an operator file on Spark (path only in the harness env, never argv). Confirm presence-only status.
- Create one hosted member, one short turn, confirm a non-empty reply, then delete the key and confirm new hosted creates are unavailable.
- Repeat image discovery listing before and after the hosted turn.
- Redact evidence: request ids, engine names, HTTP statuses, profile names. No key, no bearer, no provider body.
- Skip (do not fail open) if the live key file or isolated Spark services are absent.

Apple Keychain/URLSession/UI remain Mac gates.

## Tradeoffs

File storage keeps secrets out of DB backups and out of the frozen schema, at the cost of a worker socket and a reload/re-exec. Re-exec is coarser than hot-starting Temporal queues, but the parent worker currently treats profiles as process-lifetime state.

Relaying through the gateway keeps one phone origin and existing device auth, but the gateway briefly sees plaintext keys in memory. The Unix socket avoids writing those bytes to gateway disk.

Installation-scoped keys match today’s worker. They are the wrong model for mutually untrusted owners on one server.

Allowing the worker to start with zero engines changes current “stop if `BIRBCREW_LIVE_PROFILES` or a key is missing” behavior. That is acceptable here: no active users and no compatibility requirement. Proof workers can still supply a full directory up front.

## Alternative

Store keys in PostgreSQL the way webhook secrets are stored, add device routes, and have the worker poll the table. That gives transactional receipts in the existing DB, but puts provider keys into application dumps, requires a migration (schema is currently frozen at 153), and makes the gateway a secret reader. Worse fit for backup confinement and for the “do not change DB files” constraint.

A second alternative is Apple-only Keychain storage with the phone online for every turn. That breaks the existing rule that work continues on the server when the app closes.

## Gaps

- The repo documents the device gateway and member worker, but not the actual process list of the existing phone server. Implementation must confirm that server can run the member worker and mount the key directory; this proposal does not inspect the live host.
- Multi-owner write policy is unspecified. Installation-scoped keys need an explicit owner allowlist if more than one owner can pair.
- Cursor and OpenCode need local executables and cwd values. Those are operator facts, not phone-discovered models.
- Coding-job Go catalog still uses `OPENCODE_GO_API_KEY_FILE`. Decide whether the phone Go key also refreshes that catalog; this proposal leaves that catalog on its current credential path so hosted-member work does not retarget coding jobs.
- `gateway.ts` devices mode does not pass extra config into `createDeviceGateway`. The relay socket path can be read from the environment inside `device-api.ts` so `gateway.ts` stays unchanged; that env binding still needs an operator install step.
- Live phone deploy, TestFlight, and physical-device proof are outside this planning pass.
- Spark live tests were planned only; they were not run, and no live services or secrets were accessed.
