# Crew Apple package

The XcodeGen project defines native Mac, iPhone and iPad applications around the shared CrewKit package. The Apple native clients workflow checks app compilation and UI journeys on Xcode 26.2. Consult its result for the specific commit before claiming Apple qualification. The service exposes device enrollment, model readiness, job commands, history, artifacts, and observation. GitHub publication, PR watching, and production verification remain incomplete.

`CrewAPI/Generated` comes from the committed OpenAPI contract. Do not edit those files. `CrewCore` provides endpoint validation, exact canonical command bytes, a private atomic agent/job command journal, shared-contract validation, a scoped authenticated REST adapter, enrollment recovery, and a fixture-backed observation reducer. The Apple Keychain and live URLSession implementations are present but await Apple verification. The Apple observation adapter uses the pinned official AG-UI client. It never sends a command by reopening the journal or consuming an observation.

The coding-tool contract includes `checkout_repository(fetchOperationId)`, `freeze_candidate(newPaths)`, `qualify_candidate(candidateId, check)`, `commit_candidate(candidateId, reportIds, message)`, and `push_commit(commitId)`. A candidate check runs against frozen source with separate writable outputs. Its report binds the candidate tree and records passed, failed, cancelled, or invalid-candidate status. An explicit Not run check retains its reason without a process-exit claim. Commits retain the selected reports and use the exact candidate tree. A push selects an acknowledged qualified commit and the server's job branch. Workflow or action changes require an owner approval covering that saved commit, branch, and observed remote base; the original request remains unstarted and approval permits one fresh request. The broker rechecks configuration and the remote base before sending the push. Later freezes track the latest acknowledged commit plus explicitly selected new paths. The app shows candidate-bound reports as test artifacts. Combined container validation and its adversarial cases remain separate gates from the portable Swift decoder tests.

Publication tools use one saved observation: `read_publication_state({})`, `create_draft_pr({observationId,title,body})`, and `reply_to_pr({observationId,body})`. The service selects the repository, account, branch, base and registered PR. A read can report unpublished state after an acknowledged fetch; a draft or reply requires the exact qualified commit to be acknowledged as pushed. The read must finish delivery and acknowledgment before a write can use it. Newer failed reads and later mutations invalidate an older observation. Before sending a write, the broker checks remote state again. These tools cannot mark a draft ready or merge it. The app validates observation IDs and UTF-8 text limits and shows draft and reply text literally. Portable decoder tests do not qualify SwiftUI, Apple networking or Keychain behavior.

The journal binds entries to a server and device. Agent creation, job creation, and job commands share the same saved-intent rules. Drafts require explicit Send; an unknown outcome retains its original identity/body. `NativeCommands.reconcile()` checks unknown and unsettled job commands through read-only receipt lookup. There is no agent-creation status endpoint, so reconciliation leaves uncertain agent creation untouched. An absent receipt must leave the outcome unknown. `beginExplicitDispatch` is for a deliberate Send/Retry action, including persisting the unknown state before transport. Confirmed agent creation and terminal job receipts can be removed with `forgetSettled`. When a new intent would exceed the journal count or byte limit, it drops those settled records atomically with saving that intent. Drafts, unknown outcomes, admitted commands and uncertain effects are retained. Canonical job history remains on the server. Keep one shared actor per server/device across app windows. A file lock rejects another writer. Store its directory in private application support storage. Never put a bearer or invitation in an entry.

Job receipt digests follow the service. Commands hash the canonical action, while job creation hashes `{kind:"create",memberId,...createJobBody}`. Agent entries keep a local fingerprint of the exact creation body. The agent response does not expose the server's owner-scoped creation digest. Production hashing uses Apple's CryptoKit. Journal tests on Linux inject recorded TypeScript digests and validate their exact canonical input bytes; they do not exercise CryptoKit. Unicode normalization, whitespace trimming and replacing unknown commands with new identities would change intent and are forbidden.

`CredentialSession.preparePairing` saves the generated bearer and exact redemption request to the vault before network use. `NativeREST.redeemPreparedPairing` sends the saved request without Authorization. A lost reply leaves it pending; an explicit retry reuses it. Successful redemption activates the same bearer. Production persistence uses `KeychainCredentialVault` with nonsynchronizing `WhenUnlockedThisDeviceOnly` items. It has no file or defaults fallback. Authentication failure and confirmed self-revocation invalidate the session. Local sign-out never sends a job control.

`NativeREST` wraps the generated client with endpoint binding, operation allowlisting, request and response limits, required-null checks, exact-body retries, and bounded errors. Generated client errors may contain input or headers, so they never leave this adapter. Requests for unimplemented server routes fail visibly. `createInvitation` has a separate unknown-outcome error because a lost invitation secret cannot be recovered.

The production `LiveRESTTransport` uses a private ephemeral URLSession per request and the pinned official transport. It disables cookies, credential storage and caching, refuses redirects, and sets finite timeouts. Body completion, errors, cancellation or disposal cancel the session. The pinned library streams on Apple, where the outer cap applies before full allocation. It buffers on Linux, so the live factory is unavailable there. Linux tests inject a fixture transport. Actual Apple redirect, network cancellation and Keychain behavior remain release gates.

The observation reducer accepts complete official AG-UI `STATE_SNAPSHOT` frames containing a Crew job snapshot. Snapshot replacement preserves separately paged history. A disconnected stream only marks the screen stale. Recovery can explicitly mark provisional output abandoned. Text/tool delta bootstrap framing still depends on the service work packages. Unsupported frames fail instead of silently advancing the cursor. History has a 1,000-event/eight-MiB window; select a different window with `beginHistory(after:)` and request smaller pages when a page exceeds the memory limit. No job execution/control is inferred from stream EOF.

## Verification

The **Updates** inbox remains available when notification permission is denied. Open an update to fetch current job state; use **Mark read** to advance this device's unread position. **Devices and connection → Notifications** enables push or turns it off in Crew. These actions do not change job intent. Closing or backgrounding the app leaves jobs running.

Push delivery needs the server's optional [APNs worker](../../docs/notifications.md) and a signed native build with a matching Apple profile. Debug entitlements and the app's public environment declaration use `development`; Release uses `production`. Build setting `CREW_APNS_ENVIRONMENT` supplies the app's declared environment (and the `CrewMac` entitlement), while `CREW_APNS_ENTITLEMENT` supplies the `CrewIOS` entitlement; they match in every configuration by default, and only the automatic-signed TestFlight archive step overrides the iOS entitlement before distribution export re-signs the app with the `production` App Store profile. Tokens are requested again at launch and are never cached on disk. Physical-device delivery remains a release gate.

The Mac UI verifier signs its fixture app ad hoc without an Apple profile. It temporarily omits the restricted APNs entitlement, retains App Sandbox and networking, records both entitlement digests, and restores the normal generated file on success or failure. These UI checks qualify the fixture app. Signed push delivery requires separate profile-managed builds.

On a Mac with the selected Swift 6.2 toolchain:

```sh
scripts/test-apple-core
```

This uses the package's exact committed dependency lock. Do not run root `npm ci` on a Mac. The root package targets Linux. For app and UI verification, run `scripts/verify-apple macos` or `scripts/verify-apple ios --destination <simulator-uuid>` with Xcode 26.2 and XcodeGen 2.44.1. The CI workflow creates its own iPhone and iPad simulators at iOS 26.2. Physical-device notification evidence remains a separate outstanding gate.

On Linux, the same command builds/tests the portable core in the pinned Swift 6.2.3 toolchain container. Add `--offline` after caching its image and Swift package dependencies. The published AGUIClient and AgentViews dependencies are conditional Apple products; Linux tests exercise generated request/response handling, injected transport bounds, and AGUICore. AgentPresentation builds as a pinned dependency. The tests do not exercise Apple networking, Keychain, or SwiftUI.

On Linux, with a disposable PostgreSQL URL in `BIRBCREW_TEST_DATABASE_URL` and the pinned Temporal CLI installed, replay the wire data from the 301-turn job proof:

```sh
BIRBCREW_JOB_HISTORY_EVIDENCE_DIR=/tmp/crew-job-history npm run test:jobs:history
BIRBCREW_JOB_HISTORY_WIRE=/tmp/crew-job-history/wire.json scripts/test-apple-core
```

The proof runs real confined SDK workers, Temporal continuations, a workflow-worker restart, two official observers, cursor expiry and complete history paging. It uses a local fixture provider and controlled runtime metadata with actual workspace content traversal. Production runtime isolation has separate gates. The Swift test consumes the same recorded observer frames and history pages, keeping its history window bounded. Without `BIRBCREW_JOB_HISTORY_WIRE`, that recorded-wire test is skipped. CI runs the proof and Swift replay together and saves their evidence.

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

The app keeps one shared workspace and journal across windows, with per-window selection. Reopening, foregrounding and observation reconnects only read state. The composer persists exact text; saved uncertain requests retain their original identity and offer explicit retry. Requested Stop is displayed separately from confirmed termination. Recovery decisions require fresh snapshot versions, and duplicate-work choices require termination evidence and explicit consent.

Debug previews require an explicit `--crew-fixture <scenario>` launch argument. They use isolated synthetic data and return unavailable mutation responses to exercise unknown-outcome handling. Live connection failures never enable previews. The five UI journeys cover recovery choices, exact scope review and duplication consent, stopped controls, exact draft restoration and lost Stop replies. These fixtures do not qualify server execution, APNs, or physical devices.

A separate recovery operation requires the complete request artifact matching the current card's operation, artifact ID and digest. The app opens the command or file change in a separate review sheet. Duplication consent stays disabled until the owner finishes that review; closing an incomplete review leaves it disabled. The resulting owner command echoes that exact scope; a different artifact or digest fails validation. The original unknown outcome remains unknown.

## TestFlight

Internal iOS/iPadOS TestFlight builds use automatic signing on a Mac with Xcode (26.2 or later) and XcodeGen 2.44.1. Simulator CI and `scripts/verify-apple` remain unsigned (`CODE_SIGNING_ALLOWED: "NO"` in project base settings) and unchanged.

Inspect local signing state on the Mac (read-only) before archiving:

```sh
scripts/check-apple-signing
```

Build, verify, and upload with `scripts/testflight-ios`:

```sh
scripts/testflight-ios compile
CREW_APPLE_TEAM_ID=<10-char-team-id> scripts/testflight-ios ipa
CREW_APPLE_TEAM_ID=<10-char-team-id> scripts/testflight-ios upload
```

Modes:

- `compile`: unsigned Release build for `generic/platform=iOS`. Requires Xcode and XcodeGen 2.44.1, but no Apple account or team ID.
- `ipa`: signed Release archive and local App Store `.ipa` export from a clean git commit. Verifies bundle ID, version/build, `CrewAPNSEnvironment=production`, `ITSAppUsesNonExemptEncryption=false`, `AppIcon`, iPad orientations, `Assets.car`, `PrivacyInfo.xcprivacy`, `dSYMs`, strict deep code signature, and exported distribution entitlements (`aps-environment=production`, `get-task-allow` disabled, and team/app-ID match). Needs `CREW_APPLE_TEAM_ID`; does not require an App Store Connect app record yet.
- `upload`: signed Release archive (built from an immutable `git archive` snapshot of `HEAD`), local App Store `.ipa` export and entitlement verification (the same checks as `ipa`), and then App Store Connect upload from that same archive via `xcodebuild -exportArchive` (`destination: upload`, which works with Xcode's signed-in Apple Account as well as an optional API key; note that `-exportArchive` re-signs during the upload export from the same archive). Requires `CREW_APPLE_TEAM_ID` and an existing App Store Connect app record for `com.birbcrew.CrewIOS`.

Environment variables:

- `CREW_APPLE_TEAM_ID`: 10-character Apple Developer team ID (required for `ipa` and `upload`). Never committed; injected into the script's private working copy of `apps/apple/ExportOptions-TestFlight.plist` under `.proof/apple/testflight/` at run time.
- `CREW_BUILD_NUMBER`: optional positive numeric build number. Defaults to UTC `YYYYMMDDHHMM`.
- `CREW_ASC_KEY_FILE`, `CREW_ASC_KEY_ID`, `CREW_ASC_ISSUER_ID`: optional App Store Connect API key credentials (set all three or none). Without them, `xcodebuild` uses the Apple Account signed in to Xcode.

Build Mac rules and prerequisites:

- Run `ipa` and `upload` from a clean commit in a logged-in desktop Terminal session on the Mac with Xcode (plain SSH sessions often have a locked login keychain). Each signed run writes to its own private directory under `.proof/apple/testflight/` and redacts sensitive identifiers from `xcodebuild` output.
- Account-only setup (active paid Developer Program team, accepted agreements, at least one registered iOS device for automatic development provisioning, explicit `com.birbcrew.CrewIOS` App ID with Push Notifications enabled, App Store Connect app record, internal tester group, and TestFlight install on iOS/iPadOS 26.0+ devices) is documented in [the TestFlight plan](../../.agents/plans/crew-ios-testflight/04-matt-only-steps.md).
- After resolving Swift packages on the Mac, audit third-party package checkouts and Xcode Organizer's Privacy Report alongside `apps/apple/iOS/PrivacyInfo.xcprivacy`.

Deferred and not qualified by TestFlight builds:

- APNs provider configuration, notification worker deployment, and physical-device push delivery (the `aps-environment` production entitlement is retained, and the Updates inbox works over authenticated REST without push).
- CI-driven TestFlight signing/upload, fastlane, macOS distribution, and external beta or App Store review.
- Real-device URLSession streaming and Keychain handoff qualification (`crew-h-vl4m`); a TestFlight install alone does not satisfy those release gates.
