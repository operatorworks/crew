# Native client implementation status

This branch implements the independent service and portable native-package foundations of the native Apple client plan. Mac, iPhone and iPad simulator builds and four initial UI journeys passed at `d08fbfa7b3bb1bc8f47760dd29987b75a763a65a` in the [Apple verification run](https://github.com/operatorworks/crew/actions/runs/46862305534). Autonomous coding jobs remain incomplete.

## Completed foundations

- Shared Zod contracts, semantic identities, exact UTF-8 message limits, command/recovery unions, portable client methods, and OpenAPI definitions for the planned native surface.
- Separate device-authenticated gateway mode: one-use ten-minute enrollment, 24-hour exact redemption recovery, per-device opaque bearer digests, bounded pairing rates/caps, inactivity expiry, device management and revocation. Authentication and admission share a transaction/row lock. The observation authorization primitive checks every two seconds with a one-second total database deadline.
- Owner-scoped agent metadata and exact creation receipts, instruction/memory snapshots for coding jobs, durable ordered job commands/events, episodes, wakeups and unclaimed global slot rows. This is core persistence, with no workflow or effect dispatch.
- Two pinned Pi Go model descriptors, authenticated bounded catalog refresh, operator allowance and stale/unavailable readiness, private credential-file loading and a host-fixed session-header option in the existing model relay. Tests exercise the actual confined Pi SDK against synthetic model streams for each model. Live availability/entitlement is unverified.
- Committed generated Swift REST types/client with exact upstream pins, generation manifest and drift checks. Portable CrewCore validates snapshots/recovery, preserves exact canonical command bytes, journals drafts/unknown outcomes atomically, and keeps paged history separate from replaceable live projections. Forty-three portable Swift tests pass against shared synthetic TypeScript/AG-UI fixtures and injected transports. This WP11 subset now includes generated authenticated REST handling, persisted enrollment recovery, bounded errors, and agent/job command coordination. Dedicated Apple Keychain storage and live-network behavior checks remain outstanding. Shared SwiftUI scenes, a pinned official AG-UI observation adapter, per-job presentation and four initial UI journeys are present. Full text/tool delta handling, remaining parity journeys and physical-device qualification remain incomplete. See [Apple package](../apps/apple/README.md).
- Pi channel frame limits now count complete and fragmented UTF-8 byte sequences before parsing. Installation recovery refuses native authentication while held and revokes restored devices/invitations atomically before activation.

The production-facing device gateway currently serves only these routes:

| Method | Path |
| --- | --- |
| POST | `/v1/devices/pair` (unauthenticated invitation redemption) |
| POST | `/v1/devices/pairings` |
| GET | `/v1/devices` |
| POST | `/v1/devices/{deviceId}/revoke` |
| GET | `/v1/models` |

Other native routes in OpenAPI are contracts for subsequent packages, **not available endpoints**. Public device mode rejects static tokens and never dispatches legacy member/routine APIs. No coding admission, execution, push registration or job stream is exposed yet. The old static-token gateway remains loopback-only for existing fixtures/admin use. The portable client requires HTTPS for native operations and device bearers; local fixtures must explicitly set `allowInsecureLoopback: true` and use a loopback address. Pairing redemption omits Authorization and sends only the bearer digest. Invitation creation is intentionally not replayable: a lost reply cannot recover the random secret; do not retry automatically, and an explicit new invitation uses another slot until expiry.

## Runtime gate and remaining work

The implementation host has only rootful Docker; `rootlesskit`, `newuidmap`, `newgidmap`, the rootless daemon/socket are absent, and `unshare -Ur true` fails with `Operation not permitted`. WP4 explicitly requires this gate to stop dependent implementation. `scripts/probe-coding-runtime` reproduces the prerequisite failure; it never installs host packages or falls back to rootful execution. Rootful Docker is used for disposable PostgreSQL tests and the pinned local Swift build/generation environment, never for coding-job execution.

The fixture-only rootless CI workflow provisions a dedicated execution account on a fresh GitHub-hosted Ubuntu 24.04 VM using checksum-pinned Docker tools. It refuses local execution and records actual daemon/controller/limit-file evidence. Its actual [prerequisite run](https://github.com/operatorworks/crew/actions/runs/46855825707) passed at `d5630d0f612abcf1e74609de81ec1aa90ea41eb5`. Its [adverse run](https://github.com/operatorworks/crew/actions/runs/46856538408) also passed at `d7ad32ce9f2a14a7895884131875ab5e11dcd487`: actual memory OOM, kernel CPU throttling, PID refusal, Landlock ABI 8, separate writable workspaces and confirmed termination of a TERM-ignoring orphan. Public-only dependency networking, workspace quotas, broker integration and the production host remain unqualified. The new egress experiment adds per-job internal networks, a public-only proxy, numeric DNS pins, IPv4/IPv6 gateway rules, live before/after canaries, rebind/redirect checks and a checksum-verified public download. Its [hosted run](https://github.com/operatorworks/crew/actions/runs/46865636192) passed at `c10c3510fa6185fa7abb19653d2ab61ef7bf46a1`, including actual IPv4/IPv6 rule counters, before/after canaries, zero forbidden receiver hits and a checksum-matched public download. Workspace quotas, the broker and production host still need qualification before coding dispatch can be adopted.

The pinned Pi 1.5.2 offline probe also established that `finishTurn` executes after an entire tool batch; `terminate:true` does not skip later tools in that batch. Sequential `beforeToolCall` gates can stop a later tool after the preceding result is checkpointed. A blocked call becomes an error result, so pending proposals/cards still require an explicit durable coding-checkpoint design. Neither probe establishes production controls.

WP4, WP5, WP6b–WP15 remain incomplete: isolated tools/broker and operation journal; coding workflows/controls/episodes and AG-UI observation; GitHub publication/watch; live Go proof; complete shared Swift client and Mac/iPhone/iPad UI; APNs; Terraform/VM installation; encrypted backup and second-VM recovery. No cloud account, DNS, signing/APNs or source-repository publication was configured. Existing general recovery tests do not establish the future coding-workspace/remote-effect recovery requirements.

## Local use and verification

Use Node 24.22.3 (`scripts/setup --mode fixture` installs the repository-pinned binary). No real provider credential is needed for default verification:

```sh
export PATH="$PWD/.proof/bin:$PATH"
npm run build:client
npm run openapi
npm run check:openapi
npm run typecheck
npm test
npm run test:client
scripts/test-native-foundations
node --test tests/service/pi-channel.test.ts
node tests/proof/pi-coding-batch.mjs
node tests/proof/pi-coding-boundary.mjs
node tests/fixtures/jobs-record.mts --check
scripts/generate-apple-client --check
scripts/test-apple-core
```

`scripts/test-native-foundations` starts its own pinned disposable PostgreSQL container on an ephemeral loopback port, creates isolated databases, runs tests and removes only that container. Extra test-file arguments replace the default selection. The larger migration/API/recovery regression selection is:

```sh
scripts/test-native-foundations tests/service/integration-api.test.ts tests/service/recovery.test.ts tests/service/store.test.ts tests/service/member-instructions.test.ts tests/service/instruction-packs.test.ts tests/service/capabilities.test.ts tests/service/providers.test.ts
```

Operator-only enrollment prints a sensitive invitation to the terminal:

```sh
node src/service/device-cli.ts invite OWNER
```

Set `BIRBCREW_DATABASE_URL` through private operator configuration. Launch `node src/service/gateway.ts CONFIG.json` with nonsecret configuration `{"mode":"devices","port":8080}` to use the public **device-only** mode bound to loopback. A production HTTPS edge must allow only the implemented routes above; the full VM deployment is pending. Native clients must generate/save their bearer before pairing and send only its SHA-256 digest. Bearers are canonical `crewd.<lowercase-uuid>.<base64url-32-byte-secret>` strings. Never log or put credentials in configuration files committed to Git.

`node src/service/model-catalog-cli.ts` performs one catalog refresh using `CREW_GO_ACCOUNT`, comma-separated `CREW_GO_MODELS` and `OPENCODE_GO_API_KEY_FILE`. The credential must be an owner-only regular file (no symlink, at most 4096 bytes). Gateway processes do not load that credential. There is no automatic periodic worker refresh yet; readiness becomes unavailable after fifteen minutes. Catalog success does not prove inference entitlement or qualify coding execution.

Authentication/authority changes require human review before merge, as required by the repository README.

## Review status

The requested review gauntlet remains incomplete. Its planner selected Opus, Sol and Grok for correctness, then Opus and Sol for maintainability. Opus/Sol transport reports produced demonstrated fixes, committed separately. Grok subscription authentication and small diagnostic requests worked, but substantive packet reviews repeatedly timed out, including a retry with the unchanged packet. There was no explicit usage exhaustion authorizing a substitute. The skill's repeated-failure rule stops that pass. Zero review iterations have completed; there is no correctness approval or maintainability pass. The later portable Swift subset also awaits a complete review panel.

Hosted Mac/Xcode and disposable rootless Linux workflows now provide candidate verification environments. Their actual results, full runtime qualification and a substantive Grok review are still required. Release remains gated on the full implementation and the plan's live runtime/provider/GitHub, native-device, APNs, VM and restore evidence.
