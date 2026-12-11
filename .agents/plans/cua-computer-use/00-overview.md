# Cua computer use and native Apple experience

Status: Blocked

Planning only. No application implementation, runtime qualification, provisioning, commit, push or publication occurred. The concrete work packages are reviewable drafts. Missing independent panel coverage prevents Ready status.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-appropriate",
    "confirmed_at": "2026-12-10T18:52:38.479743Z",
    "confirmation_digest": "2992426af4b3ab48f9e12e99baf1306b1815318f8e219f6e49dc666a4f270d49"
  }
}
```

The user confirmed no active users, no backward compatibility and no feature flags. Remove the unused Deskhand draft directly. Do not add a compatibility backend or rollout switch. Existing unrelated service state and durability rules still matter.

## Outcome and scope

Give the durable Crew agents used by the Apple app real computer observation/input through Cua Driver on enrolled Linux and Mac computers. The owner chats, watches work, takes control and returns it without leaving the native job experience. Mac, iPhone and iPad use Crew's authenticated API and exact-intent journal. The delivered agent engine is Pi in the existing durable job lane. Other historical engine adapters do not acquire computer capability in this milestone.

Change type: new cross-platform execution backend with shared protocol, database, model-input, native UX and packaging changes. The control-plane/server remains Linux; macOS support refers to actual computer hosts and the native app. This scope interpretation avoids a separate full server-portability project and is explicit for review.

Success is observable:

| Requirement | Work | Passing observation |
| --- | --- | --- |
| Use Cua for computer interaction | WP1, WP3 | Exact pinned Driver changes independent fixture state through Crew journal |
| Linux and Mac hosts | WP1, WP2, WP6 | Same positive/fault journey on real qualified Linux and Mac desktops |
| Native conversation with desktop | WP4, WP5 | Mac/iPad split view and iPhone viewer preserve draft, scroll, host and action context |
| Human control | WP3, WP5 | Pause closes admission without granting owner control; Take Over and Return require confirmed host drain |
| Recovery quality | WP3, WP4, WP6 | Lost reply/restart/reconnect causes one effect or visible uncertainty, never silent repetition |
| Native quality | WP5, WP6 | VoiceOver, keyboard, Dynamic Type and measured response targets pass native journeys |
| No users/compatibility/flags | WP1, WP6 | Deskhand removed; no dual path, migration shim or feature flag |

## Grounded findings and provisional design

Baseline commit `9d6aea13f42ec101a850b5037344e893c977b6c0`; worktree initially clean. No applicable AGENTS.md found. See [brief](research/brief.md), [source inventory](research/source-inventory.json), [upstream pin evidence](research/upstream-evidence.json), and [supplemental checks](research/supplemental-evidence.md).

Crew already has job commands, SQL start claims, physical operation receipts, generation fences and native reconnection semantics. The Linux root package and native launchers cannot be made portable by adding darwin. Pi's current saved tool results and native result projection are text-only. The installed model catalog distinguishes text-only glm-5.3 and image-capable glm-5.3-flash. These facts drive an explicit computer backend and bounded image-reference hydration.

Provisional approach: a standalone Crew computer-host connector beside installed Cua Driver. Crew retains its model, workflow and command owners. A narrow authenticated host connection extends the existing effect journal; the Apple app adds desktop presentation and confirmed control transitions. Use Driver 0.73.7 and its available matching native packages, subject to early runtime qualification. Avoid deprecated cua-computer/cua-agent APIs. Cua Spaces, VM provisioning and a new agent loop are outside this design. [Primary pinned Driver source](https://github.com/trycua/cua/blob/fb3fb6b9a05ac64c9a3775e226814aab2718a0c9/libs/cua-driver/README.md).

```mermaid
flowchart LR
    A[Mac / iPhone / iPad] -->|Saved intent + receipts| G[Crew gateway on Linux]
    G --> D[(PostgreSQL)]
    D --> T[Temporal + Pi job controller]
    T --> J[Existing operation journal]
    H[Computer host connector] -->|Host opens authenticated connection| G
    J -->|Dispatch on that existing connection| H
    H --> C[Cua Driver]
    C --> O[Linux or macOS desktop]
    H -->|Metadata + bounded image bytes| G
    G -->|AG-UI state + authenticated frames| A
```

The decision record compares available proposals and records unresolved selection coverage: [research/decision.md](research/decision.md). No final three-seat winner is claimed.

## Panel coverage and reviewed snapshot

Sol/Codex CLI and Grok/Cursor CLI completed independent proposals, constructive refinement and one focused follow-up. Opus/Claude CLI failed subscription authentication in all phases. No usage-limit native replacements or provider substitutions were used. Three independent proposals and all-seat final closure do not exist; provisional selection must reopen when Opus becomes usable.

Proposal packet SHA-256 `8d30882e76463eddd7fa26d2396d77abec0c795b9e0d06a80275fd6891d2055e`. Initial refinement SHA-256 `5cf12190658314f381526f39882c8da6c54e85ff6bd57d95a19f3e92e9bc67b4`. Latest independently reviewed packet SHA-256 `1be868987cd3a7eef4aa7042d678ee01ab9b29d380086390fc27677d0ddd61b6`. The exact [focused snapshot](research/followup-snapshot.json) identifies reviewed work-file bytes.

Final local clarifications came after that snapshot: complete Pause/Resume fencing, admission-versus-settlement validation, explicit control states/authority, computer evidence classes, tombstone lookup, stable domain identity, native pending receipts, shared preview scheduling and smallest-rendition qualification. They are documented in [finding dispositions](research/refinement/dispositions.md) and are not claimed independently reviewed. [Final candidate packet](research/final-candidate-packet.md) and [candidate manifest](research/final-candidate-snapshot.json) preserve the concrete next review input. [Panel environment](research/panel-environment.md) records authentication and recovery.

## Gates, risks and unresolved decisions

Blocking planning gate P1, owner user/local Claude login: run `claude auth login` against the existing subscription. The CLI currently reports signed out. Then obtain the missing proposal, reopen selection and finish fresh all-seat refinement. The skill allows native fallback for confirmed usage exhaustion only; authentication failure does not qualify.

Blocking planning gate P2, owner planning agent after P1: obtain the missing Opus proposal, reopen selection and finish required review coverage.

Blocking planning gate P3, owner planning agent after P1/P2: close the post-follow-up protocol clarifications against the final candidate with all required seats. The available reviewers identified material gaps; their locally corrected text has not received final independent closure. Use the candidate packet and disposition record, then revalidate the complete plan before Ready. No further automatic loop was run during this bounded attempt.

Implementation gate I1, owner WP1 implementer: verify exact Driver socket, TCC attribution and drain behavior on installed CuaDriver.app plus a Linux baseline before committing the downstream host adapter. Source and release availability have been verified; physical runtime behavior has not. If the supported route cannot provide the boundary, stop and revise the design.

Release gate I2, owner WP6 verifier: run real positive/fault journeys and native UX qualification on Linux/Mac and Mac/iPhone/iPad. A Linux-only planning environment cannot establish Apple UI or desktop delivery.

Non-blocking scope assumptions: computer hosts are graphical user sessions; server portability to macOS and all historical engine adapters are deferred. Linux X11 is the first baseline, with Wayland sessions advertised only after separate qualification. Product response limits are targets to measure, not measurements already achieved.

No external request, upstream modification, new repository or provisioning is required. The available Cua release is the dependency; a future upstream request becomes blocking only if WP1 demonstrates a missing required contract.

## Document map

- [01 Qualify Cua and retire Deskhand](01-qualify-cua-and-retire-deskhand.md): exact pin, OS/permission probe, portable host package and direct removal.
- [02 Contracts and host connection](02-computer-contracts-and-host-connection.md): state owners, schemas, enrollment, authenticated host channel and generated clients.
- [03 Durable actions and control](03-durable-actions-and-control.md): physical receipts, epochs, owner input, takeover, stop and recovery.
- [04 Model observation and history](04-model-observation-and-history.md): model modes, image hydration, media bounds and durable timeline.
- [05 Native computer experience](05-native-computer-experience.md): layouts, desktop input, accessibility and measurable UX acceptance.
- [06 Platform proof and delivery](06-platform-proof-and-delivery.md): actual desktop fault matrix, installation lifecycle, CI and rollback.
- [07 Execution handoff](07-execution-handoff.md): ordered packages, prerequisites, verification and definition of done.
