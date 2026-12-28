**Planning review — revisions needed before implementation.**

1. **Worker routing is incomplete.** `worker.ts:130–140` creates a Temporal worker per engine/profile at startup. Registering discovered bindings and updating runner lookup leaves new queues unserved. Specify dynamic worker lifecycle or stable routing, including refresh, retirement, restart and retained conversations. Prove a newly discovered release executes without restarting the stack.

2. **Codex has an additional discovery blocker.** `codex.ts:311–375` uses a fixed host route. Vendored Switchboard `55e04a1` exposes model listing only for direct sessions. Document authorized discovery separately for subscription and API routes. Preserve configured selections and mark unsupported discovery explicitly, as proposed for OpenCode.

3. **Latest-family and fallback rules conflict.** Deduplicating identical bindings still permits an older configured Claude release alongside its discovered replacement. Define precedence across configured and discovered rows, suppress superseded choices for new creation, and retain historical bindings. Require observed model identity verification in both Claude workers. Currently `system:init` feeds usage reporting without enforcing equality.

4. **Source isolation needs startup handling.** `live-profiles.ts` throws on missing configured credentials, potentially preventing unrelated engines from starting. Specify independent initialization and test one missing key alongside healthy external and image sources.

5. **Phone failure handling needs contract changes.** `NativeTransport.swift` collapses creation 409s into conflict. `CrewWorkspace` returns `.saved`, and `CrewForms` dismisses. Distinguish definitive model unavailability from uncertain dispatch, preserve the draft and refresh. Retain instruction restrictions for Cursor and OpenCode. Image labels also need a safe source discriminator because `member-images.ts` returns opaque profiles and potentially identical labels.

6. **Acceptance commands miss coverage.** Explicitly run `scripts/test-native-foundations tests/service/model-catalog.test.ts`. Isolate Spark’s Temporal namespace and native state. `spark/live/paired.mjs` replays image generation only, so add member-creation replay. Extend `PreviewConnection.swift` beyond its single Pi fixture to exercise harness-first selection, changing inventories and exact creation bodies on both Apple targets. Verify from a clean commit.

Read-only review completed. No services contacted, tests executed or files changed.
