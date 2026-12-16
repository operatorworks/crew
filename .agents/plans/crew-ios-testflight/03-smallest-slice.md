# 03 — Smallest slice: ordered steps

Steps `S*` are repository work on Linux, in one branch (`feat/ios-testflight`). Steps `X*` run on the build Mac (M4). Matt steps `M*` are in [04](04-matt-only-steps.md). Nothing in `S*` needs Xcode or an Apple account, so it can all be done before Matt has finished account setup.

Branch name: `feat/ios-testflight`.

## Repository changes

### S1 — App icon

Add `tools/apple/make_app_icon.py` to generate a deterministic 1024×1024 8-bit RGB PNG (no alpha channel) with a simple Crew placeholder mark.

Create and commit the asset catalog:

- `apps/apple/iOS/Assets.xcassets/Contents.json`
- `apps/apple/iOS/Assets.xcassets/AppIcon.appiconset/Contents.json`
- `apps/apple/iOS/Assets.xcassets/AppIcon.appiconset/icon-1024.png`

The `iOS` source directory is already listed for target `CrewIOS`, so XcodeGen picks up the catalog as a resource.

Acceptance: `file apps/apple/iOS/Assets.xcassets/AppIcon.appiconset/icon-1024.png` prints `PNG image data, 1024 x 1024, 8-bit/color RGB, non-interlaced`. "RGBA" would mean an alpha channel, which Apple rejects.

### S2 — Privacy manifest

Add `apps/apple/iOS/PrivacyInfo.xcprivacy` declaring:

- `NSPrivacyTracking: false`
- `NSPrivacyTrackingDomains: []`
- `NSPrivacyCollectedDataTypes: []`
- `NSPrivacyAccessedAPITypes`:
  - `NSPrivacyAccessedAPICategoryUserDefaults` with reason `CA92.1` (server address and notification preferences)
  - `NSPrivacyAccessedAPICategoryFileTimestamp` with reason `C617.1` (`CommandJournal.swift` uses `fstat` to inspect app-container journal file metadata)

Audit resolved third-party Swift package checkouts and Xcode Organizer's Privacy Report on the build Mac (M4) before upload.

Acceptance: Python `plistlib.load` parses `apps/apple/iOS/PrivacyInfo.xcprivacy` cleanly and contains both `NSPrivacyAccessedAPITypes` entries.

### S3 — `apps/apple/project.yml`

Leave `CODE_SIGNING_ALLOWED: "NO"` in project base settings and leave the Mac and UI test targets unchanged so simulator CI behavior is untouched.

1. Under `settings.configs`, add `CREW_APNS_ENTITLEMENT` alongside `CREW_APNS_ENVIRONMENT` (`development` in Debug, `production` in Release).
2. In target `CrewIOS`:
   - Exclude `PrivacyInfo.xcprivacy` from the `iOS` directory source and add `path: iOS/PrivacyInfo.xcprivacy` with `buildPhase: resources` so XcodeGen always places it in Copy Bundle Resources exactly once.
   - Update `info.properties` with `CFBundleShortVersionString: $(MARKETING_VERSION)`, `CFBundleVersion: $(CURRENT_PROJECT_VERSION)`, `ITSAppUsesNonExemptEncryption: false`, `UISupportedInterfaceOrientations` (portrait + both landscapes), and `UISupportedInterfaceOrientations~ipad` (all four orientations).
   - Point `entitlements.properties.aps-environment` to `$(CREW_APNS_ENTITLEMENT)` (which stays `production` in Release by default).
   - Add to `settings.base`: `MARKETING_VERSION: "0.1.0"`, `CURRENT_PROJECT_VERSION: "1"`, `ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon`, `CODE_SIGN_STYLE: Automatic`, and `DEVELOPMENT_TEAM: $(CREW_APPLE_TEAM_ID)`.

Why the second APNs setting: an automatically signed archive uses a development profile whose `aps-environment` is `development`, while `CrewAPNSEnvironment` in `Info.plist` must remain `production` and the exported App Store distribution IPA must carry `aps-environment: production`. Keeping `CREW_APNS_ENTITLEMENT: production` in Release preserves the production entitlement by default while allowing `scripts/testflight-ios` to archive cleanly and verify `aps-environment: production` on the exported IPA.

Acceptance on Linux: PyYAML parses `apps/apple/project.yml` cleanly. Acceptance on CI: "Apple native clients" passes on macOS, iPhone and iPad.

### S4 — Read-only signing check

Add `scripts/check-apple-signing` (mode 755). Read-only report of Xcode, Swift, XcodeGen, user keychain count/redacted paths, code-signing identity counts by type (suppressing certificate holder names, team IDs, and hashes), provisioning profile counts (both Xcode 16+ `UserData/Provisioning Profiles` and legacy `MobileDevice/Provisioning Profiles`, using `~/` without leaking `$HOME`), and best-effort Xcode team count. Warns if run over SSH.

Acceptance: `bash -n scripts/check-apple-signing` passes on Linux; real output is captured in X1 on the build Mac (M4).

### S5 — Export options

Add `apps/apple/ExportOptions-TestFlight.plist` with:

- `method: app-store-connect`
- `destination: upload`
- `signingStyle: automatic`
- `manageAppVersionAndBuildNumber: false`
- `uploadSymbols: true`
- `testFlightInternalTestingOnly: true`

No `teamID` is committed in the template; `scripts/testflight-ios` injects `teamID` from `CREW_APPLE_TEAM_ID` into its runtime working copy under `.proof/`. Confirm `testFlightInternalTestingOnly` is listed in `xcodebuild -help` on the build Mac (M4).

Acceptance: Python `plistlib.load` parses `apps/apple/ExportOptions-TestFlight.plist` cleanly and confirms no `teamID` is committed.

### S6 — `scripts/testflight-ios`

Add `scripts/testflight-ios` (mode 755) supporting three modes:

- `compile`: unsigned Release build for `generic/platform=iOS` (needs no Apple account).
- `ipa`: signed Release archive plus local App Store `.ipa` export and verification (needs `CREW_APPLE_TEAM_ID`; no App Store Connect app record required yet).
- `upload`: signed Release archive and upload to App Store Connect for TestFlight (needs `CREW_APPLE_TEAM_ID` and app record).

Key invariants:

- Sets `umask 077` so `.proof/apple/testflight/` stays private, and allocates a fresh private directory per signed run (`mktemp -d`) after all preflight checks pass so rejected retries or `compile` runs never clobber previous signed archives/IPAs.
- Refuses non-macOS hosts cleanly (`exit 1`), enforces exact XcodeGen 2.44.1 and minimum Xcode 26.2, and runs `scripts/generate-apple-client --check-inputs` plus `tools/apple/check-package-pins.swift` before and after build/archive.
- Refuses signed builds (`ipa`, `upload`) from a dirty git working tree (`git status --porcelain --untracked-files=all`) and re-verifies clean tree + unchanged `HEAD` before export/upload and before exit.
- Supports optional App Store Connect API key auth (`CREW_ASC_KEY_FILE`, `CREW_ASC_KEY_ID`, `CREW_ASC_ISSUER_ID`, all three or none, validated only for signed modes, with `CREW_ASC_KEY_FILE` checked readable and resolved to an absolute path), using bash 3.2-safe array expansion `${auth[@]+"${auth[@]}"}`.
- Redacts `CREW_APPLE_TEAM_ID`, `CREW_ASC_*`, and `$HOME` from `xcodebuild` stdout/stderr while preserving exit codes.
- Archives with automatic signing (`CODE_SIGNING_ALLOWED=YES`, `CODE_SIGN_STYLE=Automatic`, `DEVELOPMENT_TEAM="$CREW_APPLE_TEAM_ID"`), verifies `CFBundleIdentifier`, `CFBundleVersion`, `CFBundleShortVersionString`, `CrewAPNSEnvironment == production`, `ITSAppUsesNonExemptEncryption == false`, `AppIcon`, all four iPad orientations, `Assets.car`, `PrivacyInfo.xcprivacy` (`plutil -lint`), `dSYMs/CrewIOS.app.dSYM`, strict deep `codesign --verify`, and archived `application-identifier`.
- Always exports and verifies a local App Store `.ipa` (`codesign --verify --deep --strict`, `aps-environment == production`, `get-task-allow` not enabled, `application-identifier == "$CREW_APPLE_TEAM_ID.com.birbcrew.CrewIOS"`, bundle ID and build number) in **both** `ipa` and `upload` modes before `upload` sends the verified archive to App Store Connect.

Acceptance on Linux: `bash -n scripts/testflight-ios` passes, and running it exits 1 with `"TestFlight builds require macOS with Xcode; nothing ran."`.

### S7 — Documentation (no workflow edits)

- `apps/apple/README.md`: add a "TestFlight" section after "Verification" covering the three modes, environment variables, clean-tree / desktop-Terminal rule on the Mac with Xcode, deferred items (push delivery, signing CI, fastlane, live URLSession/Keychain qualification `crew-h-vl4m`), and link to the plan.
- `apps/apple/README.md` and `docs/notifications.md`: document the distinction between `CREW_APNS_ENVIRONMENT` (app's declared environment) and `CREW_APNS_ENTITLEMENT` (entitlement, matching in every configuration by default and overridden only during the automatic-signed archive before distribution export re-signs it as `production`).
- Do **not** modify `.github/workflows/apple-native.yml` or any other workflow file.

### S8 — Local verification and review

Run the local checks on Linux (sourcing your local non-tracing test environment if configured):

```sh
npm ci --ignore-scripts && npm run check
bash -n scripts/testflight-ios scripts/check-apple-signing
git diff --check
git check-ignore .proof/apple/testflight
```

Validate plists with Python `plistlib`, validate `apps/apple/project.yml` with PyYAML, and verify `icon-1024.png` dimensions and color type (1024×1024, 8-bit RGB, no alpha). Run review and resolve critical/high findings.

## Build Mac (M4): build and upload

Run these in the Terminal app on the build Mac (M4) itself, in a logged-in desktop session, from a clean checkout of the branch/commit. Signing over plain SSH tends to fail with `errSecInternalComponent` because the login keychain is locked.

### X1 — Report signing state (read-only)

```sh
mkdir -p .proof/apple
scripts/check-apple-signing | tee .proof/apple/signing-state.txt
```

Acceptance: output shows the Xcode version, XcodeGen 2.44.1, and no SSH warning. Any identity or profile count is acceptable.

If XcodeGen 2.44.1 is missing, install the pinned release under `.proof/` using the exact version and SHA-256 recorded in `.github/workflows/apple-native.yml` and put its `bin` on `PATH` for the session.

### X2 — Unsigned Release device build (no Apple account needed)

```sh
scripts/testflight-ios compile 2>&1 | tee .proof/apple/testflight-compile.log
```

Acceptance: last line is `Unsigned Release device build passed at <sha>`.

### X3 — Signed local IPA (needs M1–M3 and a registered iOS device from M4)

```sh
export CREW_APPLE_TEAM_ID=<team-id>
scripts/testflight-ios ipa 2>&1 | tee .proof/apple/testflight-ipa.log
```

Acceptance: last line is `Signed App Store .ipa passed checks: build <number> at <sha>`. The first run may show a keychain prompt asking whether `codesign` may use the key; choose Always Allow.

### X4 — Upload (needs M5)

```sh
scripts/testflight-ios upload 2>&1 | tee .proof/apple/testflight-upload.log
```

Acceptance: last line is `Uploaded build <number> of <sha> to App Store Connect`, and App Store Connect → the app → TestFlight lists that build number without a "Missing Compliance" warning.

### X5 — Install (Matt steps M6–M7)

Acceptance: the TestFlight app on the iPhone and the iPad shows Crew 0.1.0 with the uploaded build number; Install succeeds; the Home Screen shows the placeholder icon; launching shows "Connect to Crew" with the "HTTPS server address" field.

Slice A is done at X5. Slice B continues in [05](05-first-connection.md).

## Later uploads

`git pull`, then `scripts/testflight-ios upload`. The timestamp build number needs no edit. Raise `MARKETING_VERSION` in `project.yml` only when the version line changes.
