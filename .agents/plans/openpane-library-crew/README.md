# Crew work packages: OpenPane library adoption

Planning only. No implementation, CI repairs, releases, PRs or merges occurred. Complete adoption/demo remains blocked on the main plan's handoffs.

Canonical plan: [OpenPane library consumed by Crew](https://github.com/operatorworks/openpane/tree/plan/openpane-library-crew/.agents/plans/openpane-library-crew). Read its numbered files and research decision/refinement records before implementation.

Fixed architecture: Option A phase 0 then Option D. Crew owns a first-party browser and macOS Tauri app using `@openpane/core`, `@openpane/react`, `@openpane/shell` and `@openpane/shell-server`. First prove the compiled app; then serve versioned, content-addressed executable bundles through Crew gateway. Real agent experience apply selects a live revision for connected clients; Tauri opens native per-chat windows. A2UI stays conversation-scoped. No fake recording or off-camera activation.

| Package | Crew-side deliverable | Dependencies |
| --- | --- | --- |
| C1 | Move Crew adapter ownership, vendor qualified OpenPane tarballs/native sources and pin | Revised OpenPane #148 and immutable library release |
| C2a/b | Postgres UI selection/receipts/feed, A2UI publications/actions/reconnect | C1 and frozen library ports |
| C3 | First-party compiled browser workbench, real Crew conversations and drafts | C1/C2 |
| C4a/b | Trusted-lane canonical message projection and bounded `openpane-ui` dispatcher/staging | C2/C3, exact per-turn scope/discovery |
| C5 | Crew packaged Mac Tauri app and shared native window/editor machinery | C3/C4, qualified native source artifact |
| C6 | Verified executable loader, gateway bundle serving, adoption and hash rollback | Working compiled phase-0 browser/Mac app |
| Q1 | Fixture/integration, small real Spark turns, actual Mac multi-window evidence and demo checklist | All above; separate CI repair and Mac access |

Acceptance: visible real user request “turn yourself into AOL Instant Messenger” changes Crew's whole app live; buddy list and 2–3 working native chat windows can be moved/tiled. The same Crew conversation owns canonical messages and execution. Drafts/approvals/A2UI survive. Browser stays honestly inline. Qualified package pins, green relevant integration checks, live Spark evidence and separate packaged Mac evidence are required.

The five baseline stale tests/fixtures are an external readiness dependency. Their repair waits on Matt's separate go-ahead and is not included in these packages. Do not waive integration or add the recovery barrier rejected by the audit. No active users, backward compatibility or feature flags. Keep existing Crew invitation pairing unchanged; libraries add no pairing/device-management/attestation and keep provider credentials protected. No IaC required; any introduced IaC needs Terraform and Pulumi Go parity.

Keep OpenPane name/repo and its local SSH launcher; retire its RN stub only after migration. Native SwiftUI A2UI/CrewKit, iOS WKWebView and Flutter are later phases. Execute in a separate session with review-gauntlet (opus, sol, grok); implementation PRs come afterwards and Matt merges. This plan branch opens no PR.
