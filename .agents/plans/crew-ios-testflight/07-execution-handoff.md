# 07 — Execution handoff

Read [00](00-overview.md), [03](03-smallest-slice.md), and [08](08-plan-reconciliation.md) first. The design is decided; do not reopen signing style, upload path, bundle ID, push scope or build numbering. If a step fails in a way [06](06-risks-and-unknowns.md) does not cover, stop and report with the output.

## Ground rules

- Work in `operatorworks/crew` on branch `feat/ios-testflight` from `origin/main` (`260312a0`). No new repository, no new app target, no fastlane.
- Do not modify `.github/workflows/*` files.
- Never commit a team ID, API key, key ID, issuer ID, invitation, server address, hostname or home path. They live in the shell environment on the build Mac (M4) only.
- Do not sign in to any Apple service, create anything in an Apple account, or change settings on a Mac from an automated agent. Those are Matt's steps in [04](04-matt-only-steps.md).
- Do not build anything for iOS on Linux. It cannot.
- Do not weaken `scripts/verify-apple` or the Xcode 26.2 pin in CI.

## Order of work

### Phase 1 — Linux implementation checkout, no dependencies on Matt

1. Commit combined plan under `.agents/plans/crew-ios-testflight/`.
2. S1 icon generator, PNG and asset catalog.
3. S2 privacy manifest (`UserDefaults` `CA92.1` + `FileTimestamp` `C617.1`).
4. S3 `apps/apple/project.yml` edits.
5. S4 `scripts/check-apple-signing`.
6. S5 `apps/apple/ExportOptions-TestFlight.plist`.
7. S6 `scripts/testflight-ios`.
8. S7 documentation (`apps/apple/README.md`, `docs/notifications.md`; no workflow edits).
9. S8 local gate (`npm ci --ignore-scripts && npm run check`), syntax checks, plist/YAML/PNG checks, and review pass.

### Phase 2 — Build Mac (M4), needs Xcode but no Apple account

10. X1 `scripts/check-apple-signing`.
11. X2 `scripts/testflight-ios compile`.

### Phase 3 — Build Mac (M4), needs Matt's account steps

12. After M1–M3 and confirming at least one registered iOS device (M4): X3 `scripts/testflight-ios ipa`.
13. After M5: check out the intended clean commit, X4 `scripts/testflight-ios upload`.
14. After M6–M7: X5 install and launch.

X3 and X4 must run in a desktop Terminal session on the build Mac (M4) with Matt available for any keychain prompt.

### Phase 4 — Slice B

15. Check live HTTPS Crew server reachability per [05](05-first-connection.md), pair iPhone (then iPad), verify live reads and Keychain persistence across relaunch.

## Linux versus Build Mac (M4)

| Work | Linux | Build Mac (M4) |
| --- | --- | --- |
| Icon PNG, asset catalog JSON, privacy manifest | Yes | |
| `project.yml`, export options, both scripts, docs, combined plan | Yes | |
| `npm run check`, `bash -n`, plist/YAML validation, review | Yes | |
| Simulator build and UI journeys | GitHub `macos-26` runner through a PR | Or local Xcode 26.2 via `scripts/verify-apple` |
| Signing state report | | X1 |
| Release device compile | | X2 |
| Signed archive, IPA, upload | | X3, X4 |
| TestFlight install | | Matt's iPhone and iPad |

## Proof to capture

Keep these under `.proof/apple/` on the build Mac (M4) (ignored by git) and summarize them in a PR or tracker note. Redact the team ID, account names, invitations, and private server addresses before pasting anywhere.

1. `signing-state.txt` from X1.
2. Last lines of `testflight-compile.log` from X2, plus `testflight/build-info.txt` (Xcode version, Swift version, source SHA).
3. Last line of `testflight-ipa.log` from X3 and redacted entitlement checks (`aps-environment == production`, `get-task-allow` absent/false, bundle ID/version/build).
4. Last line of `testflight-upload.log` from X4 with the build number and source SHA.
5. Green "Apple native clients" run URL once pushed to a PR.
6. Screenshot of the App Store Connect TestFlight tab showing the processed build.
7. Screenshot from the iPhone and the iPad: TestFlight showing the build, and the app's "Connect to Crew" screen.
8. For Slice B: confirmation/redacted screenshot of the connected workspace and relaunch persistence per device.

## Completion statement

Report the highest observed milestone (**archived**, **uploaded**, **available internally**, **installed**, or **paired and refreshed after relaunch**) per device. Report exactly what was and was not exercised. A TestFlight install does not qualify push delivery, live networking or Keychain behavior; say so.

## If blocked

| Blocked on | Do |
| --- | --- |
| Matt's account steps | Finish Phases 1 and 2, report which Matt step is pending and what it holds up. |
| Compile errors in X2 | Fix on `feat/ios-testflight`; rerun checks and X2. |
| Bundle ID taken (R3) | Stop. Ask Matt for the replacement prefix; it is a naming decision. |
| Upload validation error | Fix per R8, commit, rerun X4 with a new build number. |
