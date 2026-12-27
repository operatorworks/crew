I recommend adding **owner-scoped provider settings and a supervised hosted-member worker inside Crew**, with encrypted server storage and a separate Apple secret-submission path. Keep image discovery under its existing daemon and dispatcher authority.

This is a checkout-only proposal against `da87ccc8c66d78db89512c2ed10e370e12bfa6a1`. I made no edits, contacted no live services, and read no secrets or other seat reports. The tracked checkout is clean; an untracked `.agents/plans/provider-api-keys/` directory was present and left untouched.

1. **Authority and the paths that exist today**

   - [accounts.ts](/home/punk1290/op-sessions/crew-zimage/provider-api-keys/wt/src/service/accounts.ts:35) accepts a strict engine configuration, not arbitrary provider descriptors. [live-profiles.ts](/home/punk1290/op-sessions/crew-zimage/provider-api-keys/wt/src/service/live-profiles.ts:108) constructs Pi Go, Claude, API/subscription Codex, Cursor and OpenCode profiles. [providers.ts](/home/punk1290/op-sessions/crew-zimage/provider-api-keys/wt/src/service/providers.ts:8) captures them at module load.
   - The hosted path is `cli.ts → registerProfiles → runMemberWorker → supervisor-host → supervisor-runner`. The runner independently imports the configuration module. Updating gateway memory or environment cannot propagate a credential change through that process tree.
   - Apple reaches the device mode of `gateway.ts`, implemented by `device-api.ts`. `DeviceAuth` supplies owner and device identity and enforces recovery/device authorization. Hosted conversation requests use `MemberClient` and `IntegrationApi`; coding jobs use their separate controller and worker path.
   - The checked-in VM units run `crew-coding.service`, whose Go catalog uses `GoCredentialFile`, `ModelCatalog` and `codingGoProfiles`. They do not define a hosted-member worker unit. A registered profile or successful key save therefore cannot establish runnable hosted service.
   - `createProxyProfile` already provides request-time credential resolution and local SDK relay credentials for Pi, Claude and Codex. Cursor and OpenCode use different native credential paths.
   - Image discovery is `spark/worker/image-backend describe → image-daemon → pinned-client-certificate HTTPS proxy → image-dispatcher → image_sources/image_models → /v1/image-models`. The dispatcher polls every 15 seconds; Crew requires observations within 90 seconds. Qualification, model components, resource checks and cooldowns belong to the backend. This establishes the checked-in design, not the deployed catalog’s current contents.

2. **Ownership and security boundary**

   Crew owns provider configuration, owner authorization, encrypted credentials, operation receipts, worker deployment, readiness and Apple presentation. Switchboard owns adapter behavior; provider services own account validity, billing and inference authorization.

   Allow a paired, non-revoked device to manage **its owner’s** provider settings. Do not infer installation administration from pairing. Installation-wide endpoints, executable paths, environment-variable names and shared credentials remain operator-controlled.

   Add explicit owner binding for managed profiles. Enforce it in listing, member creation, conversation admission and execution, including indirect callers. Existing profile rows and queues are global; filtering the settings screen alone would leave an authorization gap.

   Provider keys grant hosted inference access. They must not grant new shell, filesystem, tool or delegation capabilities. Keep phone-facing managed profiles within the existing phone profile restrictions.

3. **Storage, transport, receipts, logs, backups and git**

   Add a Crew credential repository backed by encrypted database records. Use established authenticated encryption with a random nonce and authenticated owner/provider/slot/revision identity. Deliver the installation encryption key through protected service credentials to the gateway and managed worker. Keep it outside PostgreSQL, release directories, native state and backup capture roots.

   Store public configuration separately: owner, provider kind, opaque account identity, approved model, enabled state and revision. Never use a key, key suffix or key hash as a public identity. Rotation preserves account identity; switching accounts creates a new identity.

   Proposed device endpoints are:

   - `GET /v1/provider-settings`
   - `PUT /v1/provider-settings/{slot}`, carrying an operation ID and expected revision
   - `DELETE /v1/provider-settings/{slot}`, with the same concurrency controls
   - `GET /v1/provider-operations/{operationId}`

   Fix destinations and provider headers in trusted templates. Accept bounded credential strings and approved model selections, with no client-supplied executable, URL or credential-header configuration. Apply device authorization before submission and retain the existing revocation and recovery-lock semantics through commit.

   Use the paired HTTPS origin, ephemeral sessions, refused redirects, bounded bodies and `no-store` responses. Credential input never appears in URLs. Review the TLS terminator’s request logging and buffering before deployment; application redaction cannot protect a request body recorded upstream.

   Commit the encrypted replacement, revision and operation receipt in one transaction. Receipts contain operation identity, owner/device binding, revision and bounded status codes. A private keyed conflict tag can distinguish a changed retry payload; it must never become a public receipt digest. Do not retain plaintext request bodies.

   Logs and telemetry use an allowlist of operation IDs, provider kinds, revisions, timings and error codes. Exclude keys, headers, helper output, provider error bodies and serialized validation input. Test SDK traces and native checkpoints too. Successful model output remains an external trust boundary.

   Existing database backups would contain encrypted credential blobs. They must not contain the installation encryption key. Restore must disable managed credential use until the owner re-enters keys, invalidate old worker acknowledgements, and prevent an old “ready” receipt from activating restored credentials. Apple should say plainly: **provider keys require re-entry after restore**. Show capture, upload verification and restore-test status separately.

   Keep keys and local evidence outside git. Commit only schemas, templates and synthetic fixtures. Add secret scanning to staged changes and generated evidence; `.gitignore` alone is insufficient.

4. **Runtime propagation and runnable readiness**

   Introduce a managed-provider module alongside existing trusted external profiles. Preserve Pi, Claude, Codex, Cursor and OpenCode support and custom external text profiles; image discovery must never replace that map.

   For managed Pi, Claude and API Codex, use `createProxyProfile` with owner-bound credential resolution on each forwarded HTTP request. This keeps upstream keys out of their SDK configuration and makes rotation visible without changing a gateway environment.

   Cursor and OpenCode require their existing credential mechanisms. Load only the selected slot’s credentials at launch, into the native SDK or explicitly allowed child environment. Never inherit every stored provider key. These lanes need separate retention and rotation qualification.

   Add a supervised hosted-worker service and controller in Crew. The controller reconciles non-secret configuration revisions, registers approved profiles, starts their pollers and records an acknowledgement with a lease. When profile membership changes, drain and replace its owned worker process tree using a pinned configuration revision. The worker and runner must load that same revision; neither may independently select “latest.”

   Credential-only relay rotations use fresh resolution. Cursor/OpenCode rotation requires an execution boundary and confirmed old-process closure. Disabling a slot rejects new work immediately, closes its relays and drains or stops its owned native processes. A submitted request cannot be recalled from a provider.

   Expose distinct states: `saved`, `checking`, `worker_unavailable`, `ready`, `invalid_credentials`, `provider_unavailable` and `disabled`. Readiness requires approved model policy, appropriate provider validation and a fresh worker acknowledgement. Registration alone is insufficient.

   Preserve the coding Go catalog’s separate ownership. Route its credential source through the same repository where applicable, but retain distinct readiness for coding and hosted use. Do not let two writers overwrite one catalog snapshot.

5. **Exact change points and sequence**

   Implement in these reviewable units:

   - **Contract and persistence:** add `packages/client/src/providers.ts`, export schemas/routes through `contract.ts`, extend `scripts/generate-openapi.mjs`, regenerate clients, and add the next SQL migration for encrypted slots, revisions, operations, ownership and worker leases.
   - **Authorization and admission:** add routes in `device-api.ts`; apply managed-profile ownership checks in `native-agents.ts`, `model-catalog.ts`, `MemberStore`, `IntegrationApi` and the execution admission boundary.
   - **Credential and runtime integration:** add credential-repository and managed-provider modules; factor reusable constructors from `accounts.ts` and `live-profiles.ts`; integrate revision handling with `cli.ts`, `deployment.ts`, `worker.ts`, `supervisor-host.ts` and `supervisor-runner.ts`. Reuse `proxy-profiles.ts`; adapt `coding-worker.ts` and `GoCredentialSource` explicitly.
   - **Deployment and recovery:** add the hosted-worker unit, accounts/directories and service inventory entries. Update installation, capture and restore contracts to exclude encryption material and reset readiness after restore. Add a sanitized backup-status API.
   - **Apple:** add provider settings in `CrewConnectionViews.swift`, state/actions in `CrewWorkspace.swift`, typed methods in `NativeREST.swift`, and operation/error handling in `NativeTransport.swift`. Retain `LiveRESTTransport.swift`’s ephemeral-session and redirect policy.

   **Do not put provider submissions into `CommandJournal.swift`.** It deliberately persists exact bodies in `commands.json`. Use a separate operation tracker containing only endpoint/device binding, operation ID and public metadata. Hold the key only in transient input/request memory, clear it on submission or dismissal, and use GET-only reconciliation after uncertain delivery. Re-entering a key must be an explicit action.

   Keep existing member creation and hosted-turn journeys. Present external text profiles and discovered image profiles together, with separate readiness and failure explanations.

   No compatibility layer or feature flags are needed. Merge the complete API-key capability to main before beginning subscription UI. Preserve existing subscription profile behavior, but keep subscription enrollment UI out of this change.

6. **Failure handling and tests**

   A lost acknowledgement triggers status reconciliation, not automatic secret resubmission. Concurrent updates use expected-revision conflicts. Provider rejection leaves a bounded visible failure; it never falls back to another account or subscription. Missing encryption material, stale worker leases and revision mismatch fail closed.

   A crash after storage commit is recovered by controller reconciliation. A crash during native execution follows the existing uncertain-execution rules; configuration recovery must not launch duplicate paid inference. Rollback preserves receipts and encrypted records and stops incompatible managed workers before restarting an older binary.

   Required tests include:

   - Owner isolation, revoked-device races, recovery holds, concurrent updates, duplicate operation IDs and lost acknowledgements.
   - Encryption tampering, wrong owner/revision binding, missing key material and malformed inputs.
   - Actual worker/supervisor/runner propagation, rotation, disable, stale leases, startup failure and restart without duplicate inference.
   - Coexistence of external text profiles and discovered images, including unavailable images and stale discovery.
   - Synthetic credential canaries across receipts, errors, telemetry, journals, native files, captures, uploads and restore.
   - Apple cancellation, redirects, backgrounding, sign-out, input clearing and metadata-only reconciliation.

   Before pushing, run `npm ci --ignore-scripts && npm run check`. Run the applicable proxy, API, recovery and provider suites; use `test:images` for coexistence regression and `test:backup:restore` for recovery changes. Heavy process/recovery qualification belongs on Spark. Apple verification requires a Mac with Xcode 26.2+ and `scripts/verify-apple macos`.

7. **Tiny live Spark proof, tradeoffs and remaining gaps**

   Plan live proof only after offline checks pass, in a disposable stack with separate ports, database, Temporal namespace, service accounts and scratch state. An operator supplies tightly budgeted test credentials through protected input. Record statuses, counters and opaque operation IDs.

   Make one short hosted turn per exposed credential lane, then one follow-up after rotation. Replay the completed request ID and confirm zero additional inference. Test rejection with a synthetic invalid key. Apply hard token, concurrency, time and spending limits.

   For images, first inspect discovered readiness. If generation is included, use a separate daemon and scratch qualification/fault state, an already qualified discovered model and its smallest supported settings. Never qualify models, clear cooldowns or modify live fault files for this proof. Stop if safe isolation is unavailable.

   **The live gateway, proxy, database, daemon, dispatcher and fault files remain untouched.** These tests prove the candidate stack; existing-phone deployment acceptance remains a later deployment step.

   The main tradeoff is additional credential and worker lifecycle machinery. It buys durable owner control, visible readiness and reliable cross-process propagation. Direct Cursor/OpenCode credential injection carries a larger secret-retention surface than the relay lanes.

   A simpler alternative is a protected file containing provider environment settings followed by a worker restart. I would reject it here: it spreads credentials through process environments, makes save-versus-ready ambiguous, and complicates safe Apple retries and backups.

   Remaining gaps are the deployed service inventory, TLS terminator behavior, real provider/model acceptance, Cursor/OpenCode secret retention, and an actual restore rehearsal. None was inspected live. No new backend repository, upstream merge of #91, implementation or publication is part of this proposal. Spark-specific model and hardware knowledge stays in its backend; Crew and Switchboard consume supported contracts and discovered capabilities.
