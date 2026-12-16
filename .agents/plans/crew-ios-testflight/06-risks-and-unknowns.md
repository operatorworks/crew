# 06 — Risks and unknowns

Ordered by how likely each is to cost time today. "Check" is the cheapest way to find out.

| # | Risk or unknown | Check | If it happens |
| --- | --- | --- | --- |
| R1 | Matt is not enrolled in the Apple Developer Program, or the membership lapsed. | Matt step M1. | Enrollment can take up to two days. Slice A waits; repository prep and X2 still proceed. |
| R2 | The app does not compile in Release for devices, or with the build Mac's Xcode version. CI has only ever built Debug for the simulator with Xcode 26.2 and Swift 6.2. A newer compiler can add strict-concurrency errors; Release can expose `#if DEBUG` assumptions. | X2 (`scripts/testflight-ios compile`). Needs no Apple account, so run it first. | Fix the errors in a normal PR. If the cause is the newer toolchain and the fix is large, install Xcode 26.2 side-by-side and select it with `DEVELOPER_DIR` for the session. |
| R3 | `com.birbcrew.CrewIOS` is already registered to another team. Bundle IDs are global. | M4, or X3 fails with "identifier is not available". | Pick a new ID under a prefix Matt owns and update `PRODUCT_BUNDLE_IDENTIFIER` for `CrewIOS`, the expected bundle ID checks in `scripts/testflight-ios`, and the App Store Connect record instructions in the same change. Pairing and all job features work with any bundle ID. Push registration does not: the server hard-codes the topic `com.birbcrew.CrewIOS` in `src/service/device-auth.ts`, the SQL checks in `src/service/sql/143-device-push-registrations.sql` and `144-job-notifications.sql`, and the schema in `packages/client/src/devices.ts` (which feeds the OpenAPI contract and the generated Swift client). Since push is out of this slice, ship the renamed app first and change those in a follow-up before enabling push. |
| R4 | The archive fails with "provisioning profile doesn't match the entitlements file's value for the aps-environment entitlement". | X3. | `scripts/testflight-ios` archives with `CREW_APNS_ENTITLEMENT=development` to avoid this. If it still fails, confirm the App ID has Push enabled (M4) and rerun so Xcode regenerates the profile. |
| R5 | The exported app carries `aps-environment: development` instead of `production`, or leaves `get-task-allow` enabled. | X3 checks both in the IPA and fails loudly. | Do not upload until understood; confirm the App Store distribution profile has Push enabled and inspect `ipa-entitlements.plist`. |
| R6 | Signing fails over SSH (`errSecInternalComponent`, or zero identities). | X1 prints an SSH warning. | Run X3 and X4 in Terminal on the build Mac (M4)'s desktop session, or use the API key (M3 option B) with Matt present for the keychain prompt. Never script a keychain password. |
| R7 | `xcodebuild` cannot see the Xcode account, or the account's role cannot create certificates. | X3 error mentions "No Accounts" or "No signing certificate". | Recheck M3. With an API key, the key needs the Admin role. |
| R8 | App Store Connect rejects the upload on validation: icon, orientations, version format, or an unexpected key. | X4 output names the error code. The script's archive checks catch missing icon, version and manifest before upload. | Fix `project.yml` or the catalog, merge, rerun. Each retry gets a new timestamp build number. |
| R9 | The build sits in "Missing Compliance". | TestFlight tab after X4. | Means `ITSAppUsesNonExemptEncryption` did not reach the Info.plist. Answer the question once in App Store Connect to unblock, then fix the plist. |
| R10 | Apple emails ITMS-91053 (missing required-reason API declaration), possibly for an API used inside a dependency. | Audit resolved SPM checkouts and Xcode Organizer Privacy Report on the build Mac (M4); check email after X4. | Add the named category to `PrivacyInfo.xcprivacy`. App and CrewKit sources declare `UserDefaults` (`CA92.1`) and `FileTimestamp` (`C617.1`); pinned third-party packages should be audited on the build Mac after package resolution. |
| R11 | XcodeGen 2.44.1 handles the asset catalog or new plist keys differently than assumed (for example, not expanding `$(MARKETING_VERSION)`). | CI on the PR, then the archive checks in X3. | `PrivacyInfo.xcprivacy` is already explicitly wired with `buildPhase: resources`. Fix any remaining `project.yml` generation mismatch and rerun. |
| R12 | `testFlightInternalTestingOnly` is not supported by the installed `xcodebuild`. | `xcodebuild -help \| grep testFlightInternalTestingOnly` on the build Mac (M4); X3 output. | Remove that key from `apps/apple/ExportOptions-TestFlight.plist`. |
| R13 | Matt's iPhone or iPad runs an OS older than 26.0. | M7 step 1. | Update the device. Lowering the deployment target is not planned: CrewKit declares iOS 26 and the UI was only qualified there. |
| R14 | No HTTPS Crew server is reachable from the phone. | The `curl` check in [05](05-first-connection.md). | Slice A still completes. Dogfooding waits on Slice B. |
| R15 | Real-device behavior differs from the simulator: Keychain, URLSession streaming, background and foreground transitions. These are the open handoff `crew-h-vl4m`. | Slice B acceptance. | File findings as issues. This is what dogfooding is for. |
| R16 | The placeholder icon is plain. | Look at it. | Replace the PNG later; any 1024×1024 opaque PNG works. |
| R17 | The first upload under a new app record takes longer to process, and internal testers get no email until Matt opens TestFlight. | TestFlight tab shows "Processing". | Wait up to an hour before treating it as a failure. |

## Facts not verified on Linux

Implementation on Linux has no Xcode, no Apple account access and no SSH to any Mac. These require verification on the build Mac (M4) and/or GitHub's `macos-26` CI runner:

- That `xcodebuild -exportArchive` with `destination: upload` and automatic signing completes against this account.
- That the build Mac's Xcode version accepts all keys in `ExportOptions-TestFlight.plist` as written.
- That the archived `Info.plist` expands `$(MARKETING_VERSION)` and `$(CURRENT_PROJECT_VERSION)` and includes `AppIcon` and `PrivacyInfo.xcprivacy` (verified automatically by `scripts/testflight-ios`).
- That the exported IPA carries `aps-environment: production` and has `get-task-allow` disabled (verified automatically by `scripts/testflight-ios ipa`).
- The real signing state of the build Mac (M4).

## Follow-ups outside the smallest slice

- A `workflow_dispatch` job that runs `scripts/testflight-ios upload` on `macos-26` with the API key in GitHub secrets.
- Push delivery: APNs key, notification worker, production destination.
- A designed app icon.
- The Mac app through TestFlight or notarized distribution.
- Completing handoff `crew-h-vl4m` on real hardware.
