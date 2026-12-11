# Execute the plan in verifiable units

This handoff is a draft until the overview is Ready. Planning has not implemented, tested or deployed computer use.

| Order | Package | Changes and interface | Prerequisites | Verification |
| --- | --- | --- | --- | --- |
| 1 | [WP1](01-qualify-cua-and-retire-deskhand.md) | Exact Cua pin/probe; standalone host package; remove Deskhand; preserve/rename generic boundary checker | Complete missing planning seats | Clean root lock install/catalog reproduction; real Linux/Mac fixture probe; existing typecheck |
| 2 | [WP2](02-computer-contracts-and-host-connection.md) | Computer schemas; enrollment; transport; SQL; generated TS/Swift API | Pinned WP1 adapter contract | Cross-owner/pairing/transport tests; generation freshness |
| 3 | [WP3](03-durable-actions-and-control.md) | Journal backend; host executor; epochs; owner commands; drain/recovery | WP2 | SQL races; duplicate/fault proof; maintenance/restore |
| 4 | [WP4](04-model-observation-and-history.md) | Pi reference hydration; model modes; image/history storage | WP2–3 | Actual provider payload fixture; history wire replay |
| 5 | [WP5](05-native-computer-experience.md) | Native computer selector/preview/control; geometry; accessibility | WP2 fixtures, WP3 mutations, WP4 model flow | Swift core; Mac/iPhone/iPad UI journeys |
| 6 | [WP6](06-platform-proof-and-delivery.md) | Real desktop proof; install lifecycle; CI/docs; release qualification | WP1–5 | Linux and Mac positive/fault matrix and native recording |

Keep shared-contract changes and their generated clients together. Host adapter and Apple presentation may proceed independently after WP2 fixtures are committed. Only one worker owns schema migration numbers and generated outputs. Never share one mutable desktop across parallel tests; use isolated logged-in sessions or serialize tests for that host. Do not parallelize agent/owner mutation lanes within one desktop.

## Resolve planning blockers first

Read [panel environment](research/panel-environment.md) and the overview's exact coverage state. The Claude CLI must authenticate through the user's existing subscription (`claude auth login`). This is not a request to use an API key. Rerun doctor with the real installed Cursor version on PATH, then obtain the missing Opus proposal in a new output directory. Read it fully and reopen provisional selection. If evidence or constraints materially change, refresh the shared packet and regenerate all three proposals.

The two available seats completed initial and focused refinement; final local clarifications are recorded in research/refinement/dispositions.md. Finish independent refinement from all three seats against the final candidate snapshot after authentication, including those clarifications. Do not launch unbounded additional automatic review cycles. Resume missing coverage and final closure against the final candidate packet once the required subscription login works. Disposition every material finding with repository evidence. A changed design requires one focused follow-up from all three. Verify the application-context digest and local links. Mark Ready only after missing coverage and material findings close. Do not start implementing this draft through plan-pr-loop while it says Blocked. The saved `research/final-candidate-packet.md` is a review input, not a completed review.

Exact login/preflight recovery from this checkout:

```sh
claude auth login
PATH=/home/punk1290/.local/share/cursor-agent/versions/2026.12.04-3564be9:$PATH python3 /home/punk1290/git/dotfiles/.agents/skills/implementation-plan/scripts/panel.py doctor
PATH=/home/punk1290/.local/share/cursor-agent/versions/2026.12.04-3564be9:$PATH python3 /home/punk1290/git/dotfiles/.agents/skills/implementation-plan/scripts/panel.py run --seat opus --prompt .agents/plans/cua-computer-use/research/proposal-packet.md --out .agents/plans/cua-computer-use/research/proposals/recovered-opus-1
```

Read that proposal, reopen selection and refresh the final candidate if needed. Finish required independent review using a new output directory and record its exact packet hash. The existing failure artifacts remain untouched.

## Definition of done

A native owner selects a named Linux or Mac computer and a capable durable agent, sees the agent work in one conversation with fresh desktop observations, takes exclusive control, types/clicks/scrolls, returns control, and receives confirmed action status. Reconnect, crash, lock, sleep, permission loss and app backgrounding never repeat a mutation or claim success without evidence. Server receipts and host attempts explain uncertain effects. Native layouts and assistive technology remain usable at all tested sizes. Both real host baselines pass, generated clients are current, and current documentation describes the qualified matrix.

Deferred: Windows hosts, full server portability to Mac, Cua-managed VM/image/Spaces infrastructure, audio/video streaming, automatic app/credential teleport, arbitrary shell/MCP tools on hosts, all historical engine integrations and unsupported Wayland/architecture claims. These are not feature-flagged paths.

No commit, push, PR creation, tracker filing, provisioning or app publication occurs as part of this planning request.
