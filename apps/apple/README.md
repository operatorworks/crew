# Crew Apple package

CrewKit is a tested client foundation, not a runnable Mac/iPhone/iPad application. The service currently exposes device enrollment/management and model readiness only. The job API and observation framing still need their dependent service work packages.

`CrewAPI/Generated` comes from the committed OpenAPI contract. Do not edit those files. `CrewCore` currently provides endpoint validation, exact canonical command bytes, a private atomic job-command journal, shared-contract validation, and a fixture-backed observation reducer. It has no credential store, authenticated REST adapter, or live job connection yet. It never sends a command by reopening the journal or consuming an observation.

The journal binds entries to a server and device. Drafts require explicit Send; an unknown outcome retains its original identity/body. `reconciliationCandidates()` returns unknown and unsettled commands for future **read-only** receipt lookup. An absent receipt must leave the outcome unknown. `beginExplicitDispatch` is for a deliberate Send/Retry action, including persisting the unknown state before transport. Terminal receipts can be removed with `forgetSettled`; drafts/unknown outcomes cannot be removed that way. Keep one shared actor per server/device across app windows. A file lock rejects another writer. Store its directory in private application support storage. Never put a bearer or invitation in an entry.

Receipt digests follow the service: commands hash the canonical **action**, while creation hashes `{kind:"create",memberId,...createJobBody}`. Production hashing uses Apple's CryptoKit. Linux tests inject recorded TypeScript digests and validate their exact canonical input bytes; they do not exercise CryptoKit. Unicode normalization, whitespace trimming and replacing unknown commands with new identities would change intent and are forbidden.

The observation reducer accepts complete official AG-UI `STATE_SNAPSHOT` frames containing a Crew job snapshot. Snapshot replacement preserves separately paged history. A disconnected stream only marks the screen stale. Recovery can explicitly mark provisional output abandoned. Text/tool delta bootstrap framing must be defined by the service before a live adapter is added. Unsupported frames fail instead of silently advancing the cursor. History has a 1,000-event/eight-MiB window; select a different window with `beginHistory(after:)` and request smaller pages when a page exceeds the memory limit. No job execution/control is inferred from stream EOF.

## Verification

On a Mac with the selected Swift 6.2 toolchain:

```sh
scripts/test-apple-core
```

This uses the package's exact committed dependency lock. Do not run root `npm ci` on a Mac. The root package targets Linux. Xcode 26.2, SwiftUI scenes, iPhone/iPad simulator destinations and physical-device notification evidence remain separate outstanding gates.

On Linux, the same command builds/tests the portable core in the pinned Swift 6.2.3 toolchain container. Add `--offline` after caching its image and Swift package dependencies. The published AGUIClient and AgentViews dependencies are conditional Apple products; Linux tests exercise AGUICore and AgentPresentation, not Apple networking or SwiftUI.

Generate/check on Linux with Node and Docker or a native Swift 6.2 environment:

```sh
npm run openapi
scripts/generate-apple-client
scripts/generate-apple-client --check
node tests/fixtures/jobs-record.mts --check
```

The generator uses the pinned upstream source commit and dependency lock, verifies cache source cleanliness and the generated-file manifest, and writes only owned outputs. `--generator-dir` selects an existing pinned cache; `--offline` requires cached tools. The Linux image pin currently selects the verified ARM64 toolchain image. An x86 Linux host needs a verified matching toolchain or working image emulation.

The official operation filter includes the native surface and follows its schema references. Three semantics-preserving normalizations adapt OpenAPI 3.1 nullable primitives, empty arrays, and singleton tuples to generator 1.13.1. The raw and normalized digests are both recorded. Cross-schema tests prove the same nullable/recovery restrictions against the shared fixtures.

Fixtures in `tests/fixtures/jobs/` and the mirrored package resources are synthetic. Run `node tests/fixtures/jobs-record.mts` to regenerate both copies from the TypeScript schemas and official AG-UI encoder. These fixtures prove neither server job execution nor a live job stream.
