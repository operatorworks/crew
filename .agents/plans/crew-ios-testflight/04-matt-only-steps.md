# 04 — What only Matt can do

These steps need Matt's Apple ID, his devices, or a decision about his Mac. No agent should attempt them. Each lists what stalls if it waits.

The repository work (S1–S8) and the unsigned compile check (X2) need none of these, so they proceed in parallel.

## M1 — Confirm Apple Developer Program membership and note the team ID

1. Open developer.apple.com/account and sign in.
2. Open **Membership details**. Confirm the membership is active (not expired, not a free account).
3. Copy the 10-character **Team ID**. It is used as `CREW_APPLE_TEAM_ID` on the build Mac (M4) only. Do not paste it into the repository.

If it waits: nothing signed can be built. If Matt is not enrolled yet, enrollment costs 99 USD a year and Apple can take up to two days to approve it. This is the one step that can push the goal past today, so check it first.

## M2 — Accept pending agreements

1. On developer.apple.com/account, accept any banner asking to review an updated agreement.
2. On appstoreconnect.apple.com, open **Business** (Agreements) and accept anything pending. The free apps agreement is enough.

If it waits: profile creation or upload fails with an agreement error.

## M3 — Give the build Mac (M4) a way to authenticate (choose one)

**Option A, Xcode account (recommended for today).**

1. On the build Mac (M4), open Xcode → **Settings** → **Accounts**.
2. Click **+**, choose **Apple Account**, sign in.
3. Select the account and confirm the team appears with the role Account Holder or Admin.

**Option B, App Store Connect API key (for headless or CI use later).**

1. appstoreconnect.apple.com → **Users and Access** → **Integrations** → **App Store Connect API** → **Team Keys** → **+**.
2. Name it, choose the **Admin** role (needed so `xcodebuild` can manage certificates and profiles), generate.
3. Download the `.p8` file once. Store it outside every repository with owner-only permissions. Note the **Key ID** and **Issuer ID**.
4. On the build Mac (M4), set `CREW_ASC_KEY_FILE`, `CREW_ASC_KEY_ID` and `CREW_ASC_ISSUER_ID` in the shell that runs the script. Do not write them to a committed file.

If it waits: X3 and X4 cannot run.

## M4 — Register the bundle ID and confirm at least one registered iOS device

1. **Registered iOS device (required before X3 for a newly enrolled team).** Automatic archive signing creates an iOS development provisioning profile, which Apple requires to include at least one registered iOS device. Confirm at least one iPhone or iPad appears under developer.apple.com/account → **Certificates, IDs & Profiles** → **Devices** (or connect the iPhone/iPad once to the build Mac (M4) and trust it in Xcode → **Window** → **Devices and Simulators**).
2. **Bundle ID (optional; X3 registers it automatically if available).** developer.apple.com/account → **Certificates, IDs & Profiles** → **Identifiers** → **+**, choose **App IDs** → **App**, Description `Crew iOS`, Bundle ID **Explicit** `com.birbcrew.CrewIOS`, tick **Push Notifications**, Register.

If Apple says the identifier is not available, another team owns it. Stop and decide on a replacement bundle ID prefix (see risk R3).

If it waits: a missing registered device can stall X3 on a newly enrolled team; bundle ID registration itself is automatic during X3 as long as X3 runs before M5.

## M5 — Create the app record

Requires the bundle ID to exist (M4 or a successful X3).

1. appstoreconnect.apple.com → **Apps** → **+** → **New App**.
2. Platform: **iOS**.
3. Name: something unique on the App Store. Plain "Crew" is very likely taken; try "Crew for Birbcrew" or "Crew by OperatorWorks". This name is not what appears on the Home Screen.
4. Primary language: English (U.S.).
5. Bundle ID: pick `com.birbcrew.CrewIOS` from the list.
6. SKU: `crew-ios`.
7. User access: Full Access. Create.

If it waits: X4 fails because the upload has no app to attach to.

## M6 — Create the internal tester group

1. In the app record, open the **TestFlight** tab.
2. Next to **Internal Testing**, click **+**. Name the group "Crew Dogfood". Leave **Enable automatic distribution** on.
3. Add yourself as a tester.

If it waits: the build processes but is offered to nobody.

## M7 — Install on the iPhone and iPad

1. Confirm each device runs iOS or iPadOS 26.0 or later (**Settings** → **General** → **About**).
2. Install **TestFlight** from the App Store and sign in with the same Apple ID.
3. After the build finishes processing, Crew appears in TestFlight. Tap **Install**, then **Open**.

If it waits: nothing else is blocked; the build stays available for 90 days.

## M8 — Run or authorize the build Mac (M4) commands

The signed steps (X3, X4) need a logged-in desktop session on the build Mac (M4) and may raise one keychain prompt. Either:

- Matt runs the commands in [03](03-smallest-slice.md) himself in Terminal (about 15 minutes including the upload), or
- Matt pastes the build Mac prompt into an agent session on the build Mac (M4) and stays near it for any keychain prompt.

When the prompt "codesign wants to access key … in your keychain" appears, choose **Always Allow**.

If it waits: there is no build. Everything before this point can be finished without Matt.

## M9 — For Slice B: provide a server and an invitation

See [05](05-first-connection.md). Matt decides which Crew server the phone will use and creates (or asks an operator session to create) one invitation per device.

If it waits: the app installs and launches but shows only "Connect to Crew".

## Summary: minimum Matt time for Slice A

M1 and M2 (5 minutes if already enrolled), M3 option A (2 minutes), M8 run X3 (10 minutes), M5 and M6 (5 minutes), M8 run X4 (10 minutes plus Apple processing), M7 (5 minutes per device).
