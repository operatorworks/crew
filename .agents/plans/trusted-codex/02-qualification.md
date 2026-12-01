# W2 — Qualification and request coverage

Current model-policy specification: [05-model-policy.md](05-model-policy.md) supersedes interim5.4-only examples and the old checkpoint/capability shape.

Prerequisite: W1 implementation. Tests use Node 24.22.3, actual locked Codex 0.169.0 app-server, the real Landlock member launcher, scripted local provider and disposable PostgreSQL 17. No personal account or paid inference is required. Existing CI .github/workflows/trusted-context.yml already runs the trusted test glob, build, member store and proxy regressions.

Extend tests/service/trusted-native-members.test.ts and trusted-runner.test.ts to execute Codex, removing refusal-only expectations. Keep Pi/Claude cases. Add proposed tests/service/trusted-codex.test.ts for native restrictions/checkpoints and proposed trusted-codex-runner.test.ts for durable failure cases if the existing file becomes unwieldy. Both match test:trusted. Extend tests/fixtures/engines/codex/provider.mts only with bounded synthetic scenarios and observability needed by these tests.

Inspect provider top-level tools, nested namespace tools, and input additional_tools; some model profiles place declarations in developer catalog text. Assert the complete effective catalog is exactly the registered application namespace or truly empty. Exercise the modern model and sealed-descriptor matrix in05, with6.2-sol as the active default; preserve alternate ordinary-member declaration coverage on6.1 where meaningful.

| Request | Required observable evidence |
| --- | --- |
| 1 | Fresh and cold-restored empty catalogs have zero tools; nonempty arbitrary registered names are the only model-invocable tools. Successful read/effect tool round trips. An undeclared application call and attempted built-in never reach the handler. Also force the real native item forms from research/native-tool-policy-audit.md (including CUSTOM functions.exec, function wait/clock and patch), and native shell/plan/input/image calls through the synthetic provider and require an explicit unsupported/refused native tool result, with no successful canary output or native action. Use read-observable shell/plan/input/image attempts, not a write canary defeated only by read-only sandbox; inspect the corresponding function or custom output for the exact call id and require native-router unsupported/refusal, not sandbox or exec failure. Stop if any builtin executes rather than filtering its result in Crew. Zero application dispatch alone is insufficient. Cover empty/nonempty and restored catalogs. |
| 2 | Invalid schema/oversized args, result limit, streaming reply limit before item completion, deadline and call budget fail through existing validation. Denied dispatch has zero effects. Revoked release preserves a completed effect but releases no result. Persist adapter opaque identity unchanged. |
| 3 | Output revocation prevents reply commit/result disclosure. Use invalidate with a changed scope/version while the tool handler is blocked; rotation during native/tool work prevents stale release/commit. Fresh generation sees new context and no old transcript. |
| 4 | Cold process continuation with matching checkpoint preserves catalog/context and native ID; the child uses the same operator stateDir and loads checkpoint from PostgreSQL through its own fresh pool. Missing checkpoint on existing storage, combined checkpoint and private-volume loss after a completed request in the same generation, missing native history, changed binding/context/catalog/model, null fingerprint, legacy/cross-lane state and tampered history fail explicitly. |
| 5 | Duplicate submit returns one queue position/row. A completed persisted identity returns its stored result after fresh authorization with handler count one; changed args conflict; orphaned admission reports uncertainty. Cancellation and lost acknowledgement retain completed/released/unacknowledged distinctions, and recover performs zero handler executions. |
| 6 | A real trusted request uses the shared scoped proxy transport; existing profile/API/subscription routing and exclusion remain covered; unsupported credentials/profile combinations refuse. Synthetic bearer sentinel absent from instructions/checkpoint/tool payload/reply. First/restored requests retain exact model attribution and per-request usage: priced with a known operator table entry, otherwise unpriced/null estimate without fallback. |
| 7 | Actual native app-server plus PostgreSQL exercised; Claude/Pi trusted and ordinary Codex member/proxy/usage tests remain green. |
| 8 | Typed client and server report the same trusted engine list and Codex checkpoint/delivery limitations. Cursor/OpenCode refuse before trusted session/request insert. Generated OpenAPI agrees. |

A successful Codex round trip must explicitly assert completed/released receipts and acknowledged=false. Prove cold restoration in a separate Node backend child process with a fresh store/pool and checkpoint read from PostgreSQL; pure prelaunch refusal checks need not each spawn an additional backend. After an interrupted native/tool turn, assert begin is busy, recover and finishRotation, release the held next request, and prove it succeeds on a fresh native session with no effect replay. Current admitted() uses finally to release leases but does not settle the running request, as implemented by TrustedContextStore.admitted() in src/service/trusted-context.ts. After rotation, nativeStateForDeletion must enumerate old and current Codex generation IDs; private volume removal remains operator work.

Use explicit synchronization barriers and bounded timeouts. For lost acknowledgement: on a live Codex claim complete/release the fixture effect; replay the exact persisted opaque identity/args through store.dispatch and assert handler count one; then deny output commit, restore current output and historical receipt authorization, recover, and assert completed/released/unacknowledged receipt with zero additional executions. Run orphaned admission uncertainty as a separate claim. The combined checkpoint/volume-loss case belongs in the runner/store tests and must leave the next request queued before native spawn; it is separate from the lower native helper's explicit fresh-session/null-checkpoint behavior. Assert the dedicated trusted continuation payload's effect/delivery kinds are unknown using its actual target, alongside the real native/store success proof. Do not claim native pending-call restoration after process loss.

Existing trusted-context.test.ts remains the regression owner for noncooperative effect leases, historical receipt authority, actual SIGKILL, lease disconnects, erasure, result replay and lost recovery acknowledgement. Add Codex-specific composition cases rather than duplicate every generic SQL race.

## Exact checks

Use only the isolated container crew-trusted-codex-pg, database trusted_context_test on loopback 55432. Synthetic fixture values match CI; never target a deployed database.

```sh
export PATH=/home/punk1290/.nvm/versions/node/v24.22.3/bin:$PATH
export BIRBCREW_TEST_DATABASE_URL=postgresql://birbcrew:fixture-only@127.0.0.1:55432/trusted_context_test
npm run build
npm run test:trusted
npm test
npm run test:proxy
node --test tests/service/store.test.ts
npm run test:usage:capture
npm run test:client
npm run test:memories
node --test tests/service/providers.test.ts tests/service/codex-subscription.test.ts
npm run test:telemetry
npm run test:api
npm run check:openapi
git diff --check
```

Run affected client schema and capability tests; add CI coverage/path filters for changed client contract/OpenAPI/generator files. Retain no-credential native qualification. Save exact gate results outside source or in the appropriate evidence record. Baseline build and 30 existing trusted tests passed before changes. The disposable probes established empty-catalog fresh/resumed behavior and a nonempty choose_next_step round trip followed by recall (the first reply assertion verifies catalog-result; recalled none is the later request, not evidence of a missing round trip); an undeclared-call probe also showed native refusal with zero dispatches; the table above remains proposed production qualification.

Native prerequisites must fail rather than silently skip in the trusted tests/CI. Existing npm run build builds member-launch, npm ci supplies the locked native binary, and the Linux kernel must support Landlock. Keep the CI timeout adequate for measured functional-suite completion; do not invent a performance claim. Add a valid 64-KiB context boundary case through a full real app-server request from the public trusted store. After terminal erase, Codex submit/begin must refuse stale without re-creating a native session. Document isolated setup as: docker run -d --rm --name crew-trusted-codex-pg -e POSTGRES_USER=birbcrew -e POSTGRES_PASSWORD=fixture-only -e POSTGRES_DB=trusted_context_test -p 127.0.0.1:55432:5432 postgres:17.
