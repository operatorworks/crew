# Native client implementation status

This branch implements the independent service foundations of the native Apple client plan. It does **not** yet deliver native applications or autonomous coding jobs.

## Completed foundations

- Shared Zod contracts, semantic identities, exact UTF-8 message limits, command/recovery unions, portable client methods, and OpenAPI definitions for the planned native surface.
- Separate device-authenticated gateway mode: one-use ten-minute enrollment, 24-hour exact redemption recovery, per-device opaque bearer digests, bounded pairing rates/caps, inactivity expiry, device management and revocation. Authentication and admission share a transaction/row lock. The observation authorization primitive checks every two seconds with a one-second total database deadline.
- Owner-scoped agent metadata and exact creation receipts, instruction/memory snapshots for coding jobs, durable ordered job commands/events, episodes, wakeups and unclaimed global slot rows. This is core persistence, with no workflow or effect dispatch.
- Two pinned Pi Go model descriptors, authenticated bounded catalog refresh, operator allowance and stale/unavailable readiness, private credential-file loading and a host-fixed session-header option in the existing model relay. Tests exercise the actual confined Pi SDK against synthetic model streams for each model. Live availability/entitlement is unverified.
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

The implementation host has only rootful Docker; `rootlesskit`, `newuidmap`, `newgidmap`, the rootless daemon/socket are absent, and `unshare -Ur true` fails with `Operation not permitted`. WP4 explicitly requires this gate to stop dependent implementation. `scripts/probe-coding-runtime` reproduces the prerequisite failure; it never installs host packages or falls back to rootful execution. Rootful Docker is used only for disposable PostgreSQL test infrastructure.

Configure a dedicated rootless execution account on a suitable host, then prove actual cgroup resource limits, filesystem isolation, egress/DNS/IPv6 bypass denial and descendant termination before implementing coding dispatch. A successful prerequisite probe alone is insufficient.

The pinned Pi 1.5.2 offline probe also established that `finishTurn` executes after an entire tool batch; `terminate:true` does not skip later tools in that batch. Sequential `beforeToolCall` gates can stop a later tool after the preceding result is checkpointed. A blocked call becomes an error result, so pending proposals/cards still require an explicit durable coding-checkpoint design. Neither probe establishes production controls.

WP4, WP5, WP6b–WP15 remain incomplete: isolated tools/broker and operation journal; coding workflows/controls/episodes and AG-UI observation; GitHub publication/watch; live Go proof; generated Swift client and Mac/iPhone/iPad UI; APNs; Terraform/VM installation; encrypted backup and second-VM recovery. No cloud account, DNS, signing/APNs or source-repository publication was configured. Existing general recovery tests do not establish the future coding-workspace/remote-effect recovery requirements.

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
