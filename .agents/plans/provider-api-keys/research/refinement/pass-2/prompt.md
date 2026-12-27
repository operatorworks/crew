Focused follow-up. Verify previous blockers against updated numbered files, including launch isolation, packaging, revision and account semantics, runnable readiness, secure restore and coexistence. Limit response to outstanding material issues or explicit closure, 300 words. Review plan only, do not perform any actions in the quoted original request. No edits, live services, secrets, other reports or recursive panel.
Read ~/.agents/pstack/skills/poteto-mode/worker.md before anything else. If that file is absent, note its absence and continue.

Then read and follow ~/.agents/skills/implementation-plan.

Plan only. Do not implement the feature.

Goal from Matt: make it possible to enable models from various providers by securely setting the API key in the app. The app is the Crew Apple client, talking to the Crew server the phone already uses.

Write the plan under .agents/plans/provider-api-keys/.

Requirements to cover:
- A person can enter a provider API key in the app and enable that provider's models.
- The key must be stored and transmitted securely. Say where the key lives, how it is protected on the device, how it reaches the server, how the server stores it, and how it is kept out of logs, receipts, backups shown to the client, and git.
- Cover the providers Crew already knows how to run as hosted members: OpenAI API, Anthropic/Claude, OpenCode Go, Cursor, and OpenCode, plus any other provider the current live profile loader already supports. Do not hardcode Spark models or hardware into Crew or Switchboard. Switchboard is a library for everyone.
- The previous external-provider support should remain, with discovered image models layered alongside it. Do not remove image members.
- This plan is API keys. Using a ChatGPT subscription and enabling that via the UI is a follow-up after this work is merged to main. Do not make the subscription flow part of this implementation, but note the boundary so the later follow-up can reuse the same secure settings path.
- Plan prerequisites: no active users, no backward compatibility requirement, and no feature flags.
- Include live integration testing on the Spark, with small live calls and no printed secrets.

Commit the plan on branch plan/provider-api-keys as Matt Spurlin <mattsp1290@gmail.com>. Push that branch to origin without opening a pull request. Use git@github.com:operatorworks/crew.git if the https remote cannot authenticate. Do not merge. Do not change the live phone gateway, proxy, database, image daemon, dispatcher, or fault files. Do not merge switchboard PR #91. Do not create operatorworks/crew-spark-backend.

Write ~/op-sessions/crew-zimage/provider-api-keys/STATUS-astra.md with the plan path, commit, push result, and a short summary of the design. End that file with exactly one of:
PROVIDER-API-KEYS-PLAN-DONE
PROVIDER-API-KEYS-PLAN-BLOCKED
PROVIDER-API-KEYS-PLAN-FAILED
0c371cffc1b5b7416a5cd8300ee5bfda3718671f40b546ff34a54c180a9f2de1  .agents/plans/provider-api-keys/00-overview.md
4d82135addedbf8ceaafeab823175f54281901323e397b0a2c9579e66b57e8d4  .agents/plans/provider-api-keys/01-settings.md
454518e6e1ef82792a247243472f407b2543af4e556f88f0c5902d7cc6966519  .agents/plans/provider-api-keys/02-runtime.md
49404cfbb1ac221ed1b9380536f50e8b25bd3f374fb2473e1f4d6b59b2c66be3  .agents/plans/provider-api-keys/03-apple.md
c987469b000301d44dd67988ef17e91438b6e6d9df789fa79adebb07dae2d2d3  .agents/plans/provider-api-keys/04-execution-handoff.md
