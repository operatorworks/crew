Read the numbered plan files under .agents/plans/provider-api-keys and research/brief.md only within that plan. Trace relevant checkout code. Review the selected design, map requirements to checks, give concise prioritized corrections with source paths, failure modes and remedies. Aim for 650 words. No edits, other reviewers' reports, live services, secrets or recursive panels. Scope as requested:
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
4d517d3cd5c52fb57bdaf9b793cf2954701d7585f43b0d30c28c775c9bbdddd5  .agents/plans/provider-api-keys/01-settings.md
638bdaf5f9960669313a6954827af7eb2aff503af83389c7304f62b049850161  .agents/plans/provider-api-keys/02-runtime.md
e6650852e90e2a587521cc0a045851df836a0737641df5e7ee05bb11184a029c  .agents/plans/provider-api-keys/03-apple.md
034d63ec83008bb9bb294f96e9ec7541bc7fe5b5a8437d8ca4da7851a64285b1  .agents/plans/provider-api-keys/04-execution-handoff.md
