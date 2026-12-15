# 5. Shippable phases and execution handoff

No implementation has occurred. Prerequisites are confirmed: no active users, no backward compatibility and no feature flags. Private mesh is available. All repository testing runs on the current Linux box. Deployment endpoints, identities, roots and credentials are supplied through private configuration; do not ask for them during planning. Mac pieces require later real-Mac evidence.

## Work order and phase gates

| Phase | Ordered work packages and change surfaces | Required live proof to ship |
| --- | --- | --- |
| 1: one @spark round trip | 1 contracts/job-kind/principal storage; 2 registry/scoped caller/local policy; 3 Linux runner/start journal/user service; 4 minimal ask/status/history/artifacts/cancel and signed callback. Implement one Codex profile and one approved test recipe. | From this Linux box, `crew ask @spark` resolves one enrolled machine, starts one real restricted coding CLI session in its approved directory, runs the approved test recipe, returns exit/output/artifacts through Crew and emits a verifiable signed terminal POST. |
| 2: reliable bot operation | Finish package 3 failure/recovery, workspace/session reuse, credential rotation; package 4 output and callback hardening; generic CLI defaults and documentation. | Op uses only shell/HTTP with a scoped caller: duplicate submit/poll causes one start; interrupted connectivity recovers; explicit cancel stops owned work; unrelated sessions survive; callback failure retries without re-execution. |
| 3: Macs and remaining CLI profiles | Portable launcher/storage seam, launchd install, platform credential/permission checks, qualified Claude and agy profiles; consume shared/Apple contracts regenerated with their earlier schema change. | Actual @lunus signed-loader result with exit/artifacts, plus listed lifecycle/permission/cancel gates on intended M1/M4 Macs. Each CLI profile has independent native protocol and bypass tests. |
| 4: optional MCP and Matt's UI | Thin MCP wrapper and Apple machine/job presentation using existing shared APIs; no bot-specific orchestration logic. | Same job is submitted, observed and cancelled through a second caller; UI shows approvals, truthful machine availability, artifacts and uncertainty. |

Phases are feature slices, not feature flags. Register only qualified executable profiles as capabilities. Phase 1 rejects every unimplemented/risky recipe rather than allowing it before approvals are complete. Phase 2 enables risky recipes only after exact owner approval binding works. The simple caller interface ships in phase 1, not after the fleet.

The @spark alias must identify the intended enrolled installation. During local automated tests use an isolated proof registry/daemon with alias @local-proof on this Linux box; that proves the protocol and does not certify the deployed GPU machine. Phase-1 live acceptance also requires the intended @spark installation's actual agent round trip, driven from this Linux box, with the selected recipe installed there. That is the product journey, not permission to move repository CI suites to another machine or SSH-launch test infrastructure. Record whether the tested agent and caller are on the same physical machine. A fixture-only run is not the phase-1 live receipt.

## Exact verification entrypoints

These are future implementation gates, not results of this planning request. Use pinned Node 24.22.3 and existing local disposable PostgreSQL/Temporal fixture helpers. Never print credential-bearing configuration. Do not provision `deploy/vm` onto this shared host.

Existing fast/local qualification commands:

```sh
npm ci --ignore-scripts && npm run check
npm run test:api
npm run test:client
npm run test:audit
npm run test:webhooks
npm run test:observers
npm run test:recovery
npm run test:trusted
npm run test:codex
npm run test:capabilities
```

Build the native launcher with `scripts/build-native` for CLI integration qualification. Run `npm run test:proxy` if the credential/relay/launcher boundary changes. Run `npm run test:rollover` if shared workflow rollover changes. Existing scripts have prerequisites described in `docs/verification.md`; a skip or unavailable environment is not a pass. Before any future push the AGENTS fast gate is mandatory; this request authorizes no push.

Proposed additions to `package.json`, with proposed files under existing `tests/service/` and `tests/proof/`:

```sh
npm run test:machines
npm run test:machines:service
npm run test:machines:agent
node tests/proof/machine-roundtrip.mts --target @spark
node tests/proof/machine-recovery.mts --target @spark
```

`test:machines` covers contracts, scoped auth, policy, callback vectors and client behavior. `test:machines:service` uses actual disposable PostgreSQL/Temporal/gateway and exercises replay, machine job observations, versioned approvals, restore holds and outbox delivery. `test:machines:agent` exercises real Linux user units and real CLI/tool permission boundaries, including detached descendants; controlled provider fixtures establish mechanics, not account entitlement. The two live proof scripts drive the installed target only via Crew, using private test configuration and explicit operator-selected recipes; they produce sanitized evidence with source/package hashes, command/job/attempt identities, lifecycle, actual exit, artifacts/digests, callback verification and cleanup outcome. They must never secretly SSH out to run repository gates.

Phase 1 procedure after implementation: install verified agent package; run proposed `crew-agent doctor`; enroll with a private invitation file; install the exact user unit; confirm `crew agents --json` reports @spark and qualified profile/recipe; submit using stable IDs; detach/reconnect observation; fetch result; verify HMAC POST; repeat a known long recipe and cancel it; demonstrate a forbidden recipe launches nothing. Store the live evidence with deployed package revision. Do not count the model's prose summary as test success.

Phase 2 fault matrix: lose the submit reply; duplicate poll/event/completion; crash before/after permit persistence and gate release; stale incarnation; revoke/rotate while running; lost mesh; daemon/service restart; timeout; cancel/start and cancel/complete races; missing/damaged journal; artifact disk/byte exhaustion; callback outage/retry; backup/restore with old agent still alive. Each case proves either one known effect or an explicit reserved uncertain outcome. No automatic duplicate starts.

## Implementation coordination and release

Sequence shared contracts/types before service/controller logic. Complete auth/policy before exposing task admission. Complete local start journal and cleanup evidence before live CLI dispatch. CLI/MCP/UI clients may be developed after the contract settles, but integrate through one service path. Keep source edits cohesive; update affected OpenAPI and Apple generated consumers in the same change. Before a future phase-1 push that changes shared/generated Apple contracts, regenerate with `scripts/generate-apple-client --check` and run `scripts/verify-apple macos` on a real Mac with Xcode 26.2; CI cannot be the first Apple build. Without that receipt phase 1 may be implemented/proven locally but is not pushable/shippable. This generated-consumer build gate is separate from phase-3 Mac-agent lifecycle/signing/CLI qualification.

Drain admissions and snapshot persistent state before schema/release changes. Preserve old journals and artifacts through rollout. Stop-go gates: scoped route authorization, CLI bypass denial, start identity/replay, truthful cancellation and callback target/signature checks must pass. Failures block that phase, with a named evidence gap; they do not justify weaker permissions. Rollback drains assignments and preserves uncertain attempts; never rerun old commands or downgrade an incompatible schema. No backward compatibility period or flags are required.

## Definition of done and open choices

All seven requested outcomes map to packages 1–4 and the phase table: lifecycle (3), addressing (2), transport/auth (2), task/session/callback (1,3,4), generic caller (4), safety/audit (1,2), shippable live proof (5). Completion requires the actual single-machine @spark result, reliable bot use, subsequent Mac/CLI gates, no SSH dispatch, one authoritative Crew job history and no secrets/deployment identifiers in committed evidence. Optional MCP/UI work is deferred until the generic contract works.

Non-blocking choices for Matt: which existing test recipe/workspace to install first; callback header/subscription settings; whether Macs must operate outside a logged-in session. Defaults: one read/test recipe, `Crew-Signature`, login-scoped Macs. An unattended-before-login requirement changes the launchd deployment boundary and requires a new explicit decision. No external repository change, new infrastructure platform or bot-session research result blocks phase 1.

First implementation action: work package 1 contract and persistence changes, with the migration/owner-isolation tests before any daemon launch. Implementation requires a separate instruction; this request ends with a plan commit and status handoff.

## Fleet receipt matrix and added regression gates

| Intended installation (logical label only) | Platform/artifact | Phase and required receipt | Current status |
| --- | --- | --- | --- |
| @spark | Linux ARM64 | Phase 1 real agent, restricted Codex, required recipe, session/results/cancel/callback, linger and logout survival | Not run |
| @bot-vm | Linux, detected ARM64 or x64 | Phase 2 installed agent roundtrip with its own registry identity and lifecycle/cancel proof; coexists with Op | Not run |
| @lunus | macOS, detected architecture | Phase 3 launchd, signed-loader recipe, signing/credential gates | Real Mac pending |
| @mac-m1 | macOS ARM64 | Phase 3 independent launchd/session/result/cancel proof | Real Mac pending |
| @mac-m4 | macOS ARM64 | Phase 3 independent launchd/session/result/cancel proof | Real Mac pending |

If logical labels refer to the same physical installation, record that explicitly; never count one receipt twice without identifying it. Qualify CLI profiles individually per installation: Codex first, Claude/agy only after the listed native bypass/protocol tests. These labels do not establish underlying host identities.

Use the existing local fixture setup from `.github/workflows/rootless-runtime.yml` for PostgreSQL/Temporal prerequisites, without copying its credential-bearing examples into evidence. Package 1 also runs these existing focused suites locally:

```sh
node --test tests/service/job-boundaries.test.ts tests/service/job-commands.test.ts tests/service/job-reconciliation.test.ts tests/service/job-observation.test.ts tests/service/job-api.test.ts tests/service/job-stop-proofs.test.ts tests/service/installation-maintenance.test.ts tests/service/content-erasure.test.ts
node --test tests/service/job-workflow.test.ts tests/service/coding-service.test.ts
scripts/test-native-foundations
npm run test:jobs:history
npm run test:jobs:followup
npm run test:backup:restore
```

Include populated coding history/receipts and immutable repository/workflow owner evidence through a relational-only upgrade in package-1 tests; assert their JSON, canonical hashes and immutability triggers are unchanged. Include per-action crash points, dropped start-claim reply, late claim, maximum-artifact compact callback and exact subscription isolation before phase 1 ships. No package calls root provisioning on this shared host.

Planning handoff writes `../STATUS-plan.md` with summary, plan commit SHA and at most three non-blocking questions for Matt. No implementation or push is authorized by this plan.


Keep local repository suites and deployment acceptance as separate entrypoints. Local `test:machines*` commands have no deployment-target option and use @local-proof only. The proposed `tests/proof/machine-roundtrip.mts` and `machine-recovery.mts` are operator-run deployment acceptance clients: they run on this Linux box, read a private intended-installation binding, and refuse a different machine UUID/incarnation even if its alias says @spark. The receipt explicitly confirms that binding. They invoke only Crew HTTP and never start remote test infrastructure via SSH.

Generate changed Swift/OpenAPI consumers in the contract change with `scripts/generate-apple-client`, then `scripts/generate-apple-client --check` on Linux using the repository-supported Swift toolchain. Adapt hand-written Apple switches as required in that same change. Real-Mac `scripts/verify-apple macos` remains a pre-push gate for changed Apple code; phase-3 machine lifecycle/signing/native CLI receipts do not replace that earlier compile gate.
