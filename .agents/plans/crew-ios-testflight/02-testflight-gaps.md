# 02 — What is missing for TestFlight

Each gap lists the decision and who closes it. Step numbers refer to [03](03-smallest-slice.md); Matt steps refer to [04](04-matt-only-steps.md).

## Signing

| Item | State today | Plan |
| --- | --- | --- |
| Team (`DEVELOPMENT_TEAM`) | Absent from the repository | `project.yml` sets `DEVELOPMENT_TEAM: $(CREW_APPLE_TEAM_ID)` on `CrewIOS` and `scripts/testflight-ios` passes `DEVELOPMENT_TEAM="$CREW_APPLE_TEAM_ID"` on the `xcodebuild` command line and injects `teamID` into its runtime export options copy. Never committed. Matt supplies it (M1). |
| Certificate | Not yet verified on the build Mac (M4) | Automatic signing creates an Apple Development certificate on first archive and uses an Apple-managed distribution certificate at export. Nothing to create by hand. |
| Provisioning profiles | Not yet verified on the build Mac (M4) | Xcode-managed. `-allowProvisioningUpdates` lets `xcodebuild` create and fetch them. |
| App ID with Push | Not registered | Automatic signing registers `com.birbcrew.CrewIOS` and enables Push because the entitlements file contains `aps-environment`. Matt can also register it by hand (M4). |
| Signing style | `CODE_SIGNING_ALLOWED: "NO"` project-wide | Stays `CODE_SIGNING_ALLOWED: "NO"` project-wide so simulator CI is unchanged. `CrewIOS` sets `CODE_SIGN_STYLE: Automatic`, and `scripts/testflight-ios` overrides with `CODE_SIGNING_ALLOWED=YES CODE_SIGN_STYLE=Automatic`. |
| Export options | None | New template file `apps/apple/ExportOptions-TestFlight.plist` (step S5), with `teamID` injected at run time from `CREW_APPLE_TEAM_ID`. |

Manual signing is rejected for this slice: it needs a certificate request, two profiles and a renewal habit, for no gain with one developer.

## App Store Connect

| Item | Plan |
| --- | --- |
| Bundle ID registration | Automatic on first signed archive, or Matt step M4. It must exist before the app record can be created. |
| App record | Matt step M5. The store name must be unique across the App Store, so plain "Crew" will almost certainly be refused. The Home Screen name stays "Crew" (`CFBundleDisplayName`). |
| Internal testers | Matt step M6. Internal testers are App Store Connect users on the team. Their builds skip Beta App Review. |
| Agreements | Matt step M2. Uploads fail while an agreement is pending. |

## Archive, export and upload

New script `scripts/testflight-ios` (step S6) runs, in order:

1. `python3 scripts/generate-apple-client --check-inputs`.
2. `xcodegen generate --spec project.yml`.
3. Package lock copy and pin check, the same way `scripts/verify-apple` does it.
4. `xcodebuild archive` for `generic/platform=iOS`, Release, signed (and post-archive pin check).
5. Checks on the archive: bundle ID, version, build number, icon name, `dSYMs`, `Assets.car`, `PrivacyInfo.xcprivacy` lint, `CrewAPNSEnvironment`, and strict deep `codesign --verify`.
6. `xcodebuild -exportArchive` with a runtime export options copy that injects `teamID` (and sets `destination: export` for `ipa` mode or `destination: upload` for `upload` mode).
7. In `ipa` mode: unpacks the `.ipa` and verifies strict deep signature, `aps-environment == production`, `get-task-allow` disabled, and team/app-ID match.

Authentication for steps 4 and 6 is either the Apple ID signed in to Xcode, or an App Store Connect API key passed with `-authenticationKeyPath`, `-authenticationKeyID` and `-authenticationKeyIssuerID`.

## Version and build number

- `MARKETING_VERSION: "0.1.0"` and `CURRENT_PROJECT_VERSION: "1"` become build settings on the `CrewIOS` target.
- The Info.plist block maps `CFBundleShortVersionString: $(MARKETING_VERSION)` and `CFBundleVersion: $(CURRENT_PROJECT_VERSION)`. Without this, XcodeGen writes the literals `1.0` and `1`.
- The script passes `CURRENT_PROJECT_VERSION=<UTC YYYYMMDDHHMM>`. `CREW_BUILD_NUMBER` overrides it.
- The export options set `manageAppVersionAndBuildNumber` to false so App Store Connect does not renumber the build.

## Icon, launch screen, privacy manifest, validation keys

| Item | State | Plan |
| --- | --- | --- |
| App icon | Missing | `apps/apple/iOS/Assets.xcassets/AppIcon.appiconset` with one 1024×1024 opaque PNG, plus `ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon`. A placeholder mark is enough for dogfooding. The PNG must have no alpha channel. |
| Launch screen | Present (`UILaunchScreen: {}`) | No change. |
| Privacy manifest | Missing | `apps/apple/iOS/PrivacyInfo.xcprivacy`: no tracking, no collected data, two accessed APIs — `UserDefaults` (`CA92.1`) and `FileTimestamp` (`C617.1`, for `fstat` in `CommandJournal.swift`). Included explicitly via `buildPhase: resources`. Audit resolved SPM dependencies and Xcode Organizer Privacy Report on the build Mac (M4). |
| Export compliance | Missing | `ITSAppUsesNonExemptEncryption: false`. The app uses HTTPS and SHA-256 hashing only, both exempt. |
| iPad orientations | Missing | Declare all four for iPad and three for iPhone. |
| Usage strings | `NSLocalNetworkUsageDescription` present | No change. The app uses no camera, photos, microphone or location. |
| Push permission | Requested only when the user taps "Enable push notifications" | No change. |

## CI on a Mac

Out of the smallest slice. No `.github/workflows/*` files are modified. The existing "Apple native clients" workflow stays the regression gate for the prep PR: it must still pass with the new asset catalog, manifest and plist keys. A TestFlight upload workflow would need an API key and issuer stored as GitHub secrets and is a follow-up once the manual path has worked once.
