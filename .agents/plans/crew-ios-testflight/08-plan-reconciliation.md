# 08 — Plan reconciliation (Fable + Astra + overrides)

This combined plan uses Fable's concrete file layout and script structure (`00`–`07`) and reconciles every difference using Astra's constraints and explicit project decisions.

## Prerequisites (decided)

- Active users: `false`
- Backward compatibility required: `false`
- Feature flags: `not-appropriate`

## Where Astra's constraints override or strengthen Fable

1. **Signing configuration & runtime `teamID` injection**:
   - Automatic signing (`CODE_SIGN_STYLE: Automatic`), with team ID supplied strictly from the `CREW_APPLE_TEAM_ID` environment variable and never committed.
   - `apps/apple/project.yml` sets `CODE_SIGN_STYLE: Automatic` and `DEVELOPMENT_TEAM: $(CREW_APPLE_TEAM_ID)` on `CrewIOS` while keeping `CODE_SIGNING_ALLOWED: "NO"` in project base settings so simulator CI (`scripts/verify-apple`) stays unsigned and unchanged.
   - `apps/apple/ExportOptions-TestFlight.plist` commits no `teamID`; `scripts/testflight-ios` copies it into `.proof/apple/testflight/ExportOptions.plist` and injects `teamID` from `CREW_APPLE_TEAM_ID` at run time.
2. **Production APNs entitlement kept; push delivery deferred**:
   - `CrewIOS.entitlements` retains `aps-environment: $(CREW_APNS_ENTITLEMENT)` with `CREW_APNS_ENTITLEMENT: production` in Release by default.
   - `scripts/testflight-ios` archives with `CREW_APNS_ENTITLEMENT=development` for the automatic development profile, and in `ipa` mode verifies the exported App Store `.ipa` carries `aps-environment == production`, has `get-task-allow` disabled, and matches `$CREW_APPLE_TEAM_ID.com.birbcrew.CrewIOS`.
   - APNs provider keys, worker deployment, and physical push delivery remain out of scope for this slice.
3. **Privacy manifest (`PrivacyInfo.xcprivacy`)**:
   - Astra identified `fstat()` usage in `apps/apple/CrewKit/Sources/CrewCore/CommandJournal.swift` (lines 313 and 339).
   - `apps/apple/iOS/PrivacyInfo.xcprivacy` declares both `NSPrivacyAccessedAPICategoryUserDefaults` (`CA92.1`) and `NSPrivacyAccessedAPICategoryFileTimestamp` (`C617.1`).
   - `apps/apple/project.yml` excludes `PrivacyInfo.xcprivacy` from the general `iOS` source folder and lists `iOS/PrivacyInfo.xcprivacy` explicitly with `buildPhase: resources` so XcodeGen cannot omit or misclassify it.
   - Third-party SPM dependencies and Xcode Organizer's Privacy Report still require inspection on the build Mac (M4) after package resolution.
4. **Extra archive and IPA hygiene**:
   - `scripts/testflight-ios` sets `umask 077` so `.proof/apple/testflight/` outputs remain private.
   - Runs `python3 scripts/generate-apple-client --check-inputs` before XcodeGen and re-runs `tools/apple/check-package-pins.swift` after archive.
   - Verifies `dSYMs` directory presence, `CFBundleIdentifier == com.birbcrew.CrewIOS`, `plutil -lint` on `PrivacyInfo.xcprivacy`, and `codesign --verify --deep --strict` on both archived and exported `.app` bundles.

## Explicit overrides applied on top of both plans

1. **No workflow edits**: Fable's S7 proposed editing `.github/workflows/apple-native.yml` `paths` filters. That change is skipped; all `.github/workflows/*` files remain untouched.
2. **Build Mac is M4, not M1**: All signed archive, export, and TestFlight upload steps run on the build Mac (M4) in a logged-in desktop Terminal session.
3. **Scope boundaries**: No fastlane, no CI signing/upload workflow, no push delivery, no new repository or app target, and no committed secrets, team IDs, API keys, hostnames, usernames, or private home paths.
