I'll start with the worker instructions and the implementation-plan skill, then review the numbered plan files against the checkout.

The worker file is missing, so I’ll continue with the plan files, brief, and checkout. I’ll verify the given hashes and skip other reviewers’ reports.

Hashes match. Next I’ll trace the live profile loader, device API, worker, and Apple paths the plan names.

`~/.agents/pstack/skills/poteto-mode/worker.md` is absent. Plan hashes match the snapshot. Review is of the numbered files and `research/brief.md` against checkout `da87ccc`.

## Coverage

| Requirement | Plan | Check |
|---|---|---|
| Enter key, enable models | 00, 03, 02 | Picker create after worker readiness |
| Where key lives / device / transit / server / logs / receipts / backups / git | 01, 03, 04 | Sentinel scan; restore re-entry |
| OpenAI, Anthropic, Go, Cursor, OpenCode | 02 table | Five live replies |
| Other live-loader providers | 02 keeps `chatgpt-subscription` operator-only | Loader still has that branch |
| No Spark models in Crew/Switchboard | 00 discovery-only | No Switchboard change |
| Keep external + image members | 02, 03, 04 | Coexistence tests |
| Subscription follow-up boundary | 00, 03 | Same paired HTTPS path later |
| No users / compat / flags | 00 context | Direct replace |
| Isolated Spark live tests, no printed secrets | 04 | Five replies + leak scan |

Design is coherent: phone never journals the key; server encrypts it; worker proves readiness. Three contract gaps would make an implementer ship the wrong runtime.

## Blocking

**1. Profile IDs are not owner-scoped.**
`02-runtime.md` asks for a “model-specific stable profile ID”. `birbcrew_ts.profiles` is `PRIMARY KEY (name, engine)` with no owner (`src/service/sql/001-members.sql`). `registerProfiles` binds a name to `account_digest` and refuses a second account (`src/service/deployment.ts`). `activityQueue(engine, profile)` is global (`src/service/queues.ts`). Profile names are capped at 128 bytes (`packages/client/src/contract.ts`).
Failure: two owners enabling the same model share one queue and one key, or the second registration throws. The handoff’s second-owner test then fails or leaks.
Remedy: hash owner+slot+model into a ≤128-byte managed name; put that name in the Temporal queue; keep operator profile names reserved.

**2. Lost-ack lookup has no route.**
`01-settings.md` lists GET `/v1/provider-settings` and PUT/DELETE `/v1/provider-settings/{provider}`, then says look up the operation ID. `03-apple.md` requires GET-only reconciliation.
Failure: Apple retries PUT with the key, or CommandJournal is reused (`apps/apple/CrewKit/Sources/CrewCore/CommandJournal.swift` stores `exactBody`).
Remedy: add authenticated GET `/v1/provider-settings/operations/{operationId}` returning the stored metadata-only outcome.

**3. DELETE bodies are dropped today.**
`src/service/device-api.ts` reads a body only for POST/PUT. Push DELETE has no body.
Failure: DELETE cannot carry expected revision/operation ID; a late disconnect revokes a newer key. Query params are denied.
Remedy: read DELETE bodies on this route, or put revision in a dedicated header; require revision match.

**4. Current worker cannot host this design unchanged.**
`src/service/providers.ts` loads keys at import. `cli.ts` and `supervisor-runner.ts` re-import that module. `loadLiveProfiles` embeds plaintext keys on the profile map (`src/service/live-profiles.ts`). `runMemberWorker` throws with no engines (`src/service/worker.ts`). Gateway `requestTimeout` is 10s (`src/service/device-api.ts`).
Failure: zero-key startup dies; rotation needs process restart; PUT that waits on the provider times out; runner keeps the old key.
Remedy: managed controller stays up with zero keys; resolve the key per turn after owner/lease checks; PUT stores and returns `checking`; pin the same revision in worker and runner.

## Important

**5. Device and ingress details.** Keys stay in memory only (`03-apple.md`); pairing stays in `KeychainCredentialVault` (`WhenUnlockedThisDeviceOnly`). Say that explicitly. `LiveRESTTransport` already refuses redirects and requires HTTPS except loopback fixtures. Name `deploy/vm/release_layout.py` `render_caddyfile` for body-log/buffering. Cap the settings body before `readBody`’s 1 MiB buffer. Add new IDs to `NativeTransport`’s operation allowlist.

**6. Crypto and roles.** No AEAD helper exists in `src/service`. Name AES-256-GCM, 12-byte nonce, AAD as specified. Gateway encrypts; worker decrypts; wrapping key stays out of `application.pgdump` (`deploy/vm/capture-files.py`).

**7. Gates.** `npm run test:api` is integration receipts, not device routes. Add `tests/service/device-auth.test.ts`-style gateway tests. Keep coding Go on `OPENCODE_GO_API_KEY_FILE` (`src/service/go-models.ts`, `job-profiles.ts`). Missing live credentials must fail completion, not count as done.

**8. Picker.** `phoneProfilesSql` currently exposes every unprotected profile (`src/service/native-agents.ts`). Filter managed rows by owner and lease on list, spawn, turn admission, and `cli.ts spawn`. Keep `CrewAgentForm`’s Go, registered-text, and image lists independent (`apps/apple/CrewKit/Sources/CrewViews/CrewForms.swift`).
