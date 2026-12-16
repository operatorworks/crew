# Crew iOS on TestFlight: overview

Status: Combined implementation plan, based on Fable's concrete slice and reconciled with Astra's constraints and explicit project overrides (see [08 — Plan reconciliation](08-plan-reconciliation.md)).
Base: `origin/main` at `260312a0`. Implementation branch: `feat/ios-testflight`.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-appropriate",
    "confirmed_at": "2026-12-16"
  }
}
```

## Required result

Matt installs the existing Crew iOS app (`CrewIOS`, bundle ID `com.birbcrew.CrewIOS`) on his iPhone and iPad from TestFlight and starts dogfooding it. This plan finishes existing work inside `operatorworks/crew`. It adds no new product, repository or app target.

## The short version

The app is real and compiles: CI builds and runs UI journeys for it on iPhone and iPad simulators. Nothing about distributing it exists yet. The gap splits into three parts.

1. **Repository changes (Linux implementation checkout, branch `feat/ios-testflight`).** App icon, version and build number wiring, export-compliance key, iPad orientation keys, a privacy manifest, an export options template, a read-only signing check script, one script that compiles/exports/uploads, and documentation.
2. **Apple account setup (Matt only).** Developer Program membership, an Apple ID signed in to Xcode on the build Mac (M4) (or an App Store Connect API key), an app record, and an internal tester group.
3. **Ordered commands on the build Mac (M4).** `scripts/check-apple-signing`, then `scripts/testflight-ios compile`, `ipa`, and `upload`.

Dogfooding needs one more thing that TestFlight does not give: **a Crew server the phone can reach over HTTPS with a publicly trusted certificate.** The app refuses any other address. Without a server the app installs, launches, and stops at "Connect to Crew". That is Slice B, planned in [05](05-first-connection.md).

## Decisions made here

| Question | Decision | Reason |
| --- | --- | --- |
| Signing style | Automatic, with `-allowProvisioningUpdates` | One developer, one app. Xcode registers the App ID, enables Push, and creates the certificate and profiles. No manual profile files to track. |
| Where signing config lives | `project.yml` sets `CODE_SIGN_STYLE: Automatic` and `DEVELOPMENT_TEAM: $(CREW_APPLE_TEAM_ID)` on `CrewIOS` while keeping `CODE_SIGNING_ALLOWED: "NO"` project-wide; `scripts/testflight-ios` passes `CODE_SIGNING_ALLOWED=YES`, `CODE_SIGN_STYLE=Automatic`, and `DEVELOPMENT_TEAM="$CREW_APPLE_TEAM_ID"` and injects `teamID` into its temporary export options plist at run time | Simulator CI and `scripts/verify-apple` remain unsigned and unchanged, and no account value is committed. |
| Upload path | `xcodebuild -exportArchive` with `destination: upload` | No fastlane, no Transporter, no extra tools. |
| Authentication | Xcode account by default; App Store Connect API key optional through three environment variables | The Xcode account needs no secret on disk. The API key is the path for any later headless or CI run. |
| Push (APNs) | Keep the production push entitlement; push delivery is deferred | Automatic signing enables Push on the App ID. Stripping the entitlement would require a second entitlements variant. The app's Updates inbox works without push. Delivery needs an APNs key and the server's notification worker, which is separate work. |
| Bundle ID | Keep `com.birbcrew.CrewIOS` | The server hard-codes this value as the only iOS push topic (`src/service/device-auth.ts`, two SQL checks, `packages/client/src/devices.ts`). Change only if Apple reports it taken; see risk R3. |
| Build number | UTC timestamp `YYYYMMDDHHMM`, set by the script (overridable via `CREW_BUILD_NUMBER`) | Always increases, needs no commit per upload. |
| Marketing version | `0.1.0` in `project.yml` | First dogfood line. |
| Xcode version for the archive | Any Xcode 26.2 or later on the build Mac (M4); the script records the exact version | `scripts/verify-apple` stays pinned to 26.2 as the qualification gate. |
| Workflow files and CI upload | Do not modify `.github/workflows/*`; CI TestFlight upload is out of scope | Existing simulator workflow stays unchanged; CI upload requires signing secrets and is a follow-up in [06](06-risks-and-unknowns.md). |
| Mac app distribution | Out | The goal is iPhone and iPad. |

## Documents

- [01 — What exists today](01-current-state.md)
- [02 — What is missing for TestFlight](02-testflight-gaps.md)
- [03 — Smallest slice: ordered steps](03-smallest-slice.md)
- [04 — What only Matt can do](04-matt-only-steps.md)
- [05 — First connection to a Crew server (Slice B)](05-first-connection.md)
- [06 — Risks and unknowns](06-risks-and-unknowns.md)
- [07 — Execution handoff](07-execution-handoff.md)
- [08 — Plan reconciliation (Fable + Astra + overrides)](08-plan-reconciliation.md)

## Definition of done

Slice A (TestFlight install):

- The prep PR is merged with "Apple native clients" CI green on it.
- App Store Connect shows a processed build of version 0.1.0 under TestFlight for the app.
- The TestFlight app on Matt's iPhone and iPad installs it, and it launches to the "Connect to Crew" screen with the Crew icon on the Home Screen.

Slice B (dogfooding):

- The app on the phone pairs with a Crew server, refreshes live state, and persists the enrollment across relaunch.

Not claimed by either slice: push delivery on a physical device, App Store review, external testers, and the open Mac handoff checks (`crew-h-vl4m`) for URLSession and Keychain behavior.
