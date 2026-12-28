## Recommendation

Build a server-owned catalog for Create agent, with **Harness → Model** selection in Apple. Define “latest” as the newest available, explicitly supported model within each harness, provider and family.

The checkout at `da87ccc8` has two independent limitations. The built-in Claude worker configures one model, and registered profiles expose only engine and profile names. A picker-only change cannot supply missing models. The qualified Go catalog has a separate coding-job responsibility that should remain intact.

## Implementation order

| Step | Exact files | Change |
|---|---|---|
| 1. Model registration | `src/service/accounts.ts`, `live-profiles.ts`, `profiles.ts`, `deployment.ts`, `docs/member-profiles.md` | Support multiple concrete Claude model IDs per account. Register immutable, model-specific profiles. Add validated public model metadata for all harnesses, including external providers. Preserve existing execution and account bindings. |
| 2. Catalog and discovery | New `src/service/agent-model-catalog.ts`, `sql/154-agent-model-catalog.sql`, plus `store.ts`, `worker.ts` | Persist model metadata and fresh worker availability separately from permanent profile registrations. For Anthropic API accounts, intersect configured models with bounded, paginated provider discovery. Rank by release metadata with deterministic ties. Recognize Fable, Opus, Sonnet and Haiku independently whenever available. |
| 3. API and admission | `src/service/device-api.ts`, `native-agents.ts`, `packages/client/src/models.ts`, `index.ts` | Return required creation choices from `/v1/models` alongside qualified models and registered hosted profiles. Remove the `Prefer` opt-in. Share eligibility logic between listing and creation. Keep the existing `{engine, profile}` creation payload and receipt replay behavior. |
| 4. Apple contract | `apps/apple/CrewKit/Sources/CrewCore/{NativeREST,NativeTransport,CrewWorkspace}.swift`, new `AgentModelChoice.swift` | Decode and validate choices using a typed identity containing source, engine and profile. Align qualified-model validation with the two-row contract. Regenerate OpenAPI and Swift bindings. |
| 5. Apple interface | `apps/apple/CrewKit/Sources/CrewViews/CrewForms.swift`, `CrewCore/PreviewConnection.swift` | Replace the flat picker with dependent Harness and Model pickers. Reset invalid selections on harness changes or refresh. Include Image as a harness using existing discovered models, labels, readiness and reasons. Preserve instruction eligibility and journal submission paths. |

## Boundaries and tradeoffs

- **Keep Go qualification separate.** Leave `model-catalog.ts`, `go-models.ts`, `job-profiles.ts` and coding-job eligibility unchanged. Qualified identities take precedence over matching registered profiles, including unavailable and expired entries.
- **Preserve external routes.** Group by provider as well as harness and family. Retain distinct external bindings and unknown families. Never infer model identity from profile names or expose account identifiers, endpoints or credentials.
- **Preserve existing agents.** `CrewRootView.swift` uses registered profiles to route hosted conversations. Keep that complete registry separate from the latest-only creation projection. Never silently upgrade a saved agent.
- **Discovery has an operational cost.** Worker-side refresh and freshness tracking add persistence and lifecycle work, but prevent advertising historical registrations as runnable models. Newly released models require supported worker profiles before selection. Provider listing alone cannot establish execution support.
- Keep image discovery and owner authorization in `member-images.ts`. No key-entry, subscription enrollment, Switchboard, compatibility layer or feature-flag work.

## Verification

1. Extend `tests/service/{providers,model-catalog,member-images,job-api}.test.ts` and add `agent-model-catalog.test.ts`. Cover all four Claude families, version ordering, missing families, stale discovery, retired registrations, external providers, tool exclusions, unavailable Go duplicates, forged selections and exact receipt replay.
2. Extend `tests/client/native-transport.test.mts`, Apple `NativeRESTTests.swift`, `CommandJournalTests.swift` and `apps/apple/Tests/UI/CrewJourneys.swift`. Verify harness switching, refresh invalidation, image-only availability, instructions and exact submitted bindings.
3. Regenerate with `npm run openapi` and `scripts/generate-apple-client`. Run `npm ci --ignore-scripts && npm run check`, `npm run test:codex`, `npm run test:proxy`, `npm run test:images` and the affected disposable PostgreSQL tests through `scripts/test-native-foundations`. Run `scripts/verify-apple macos` and the iOS simulator equivalent on Xcode 26.2+.

**Scope of inspection:** Read-only, local, independent. No files changed, tests executed, live services contacted or other proposals consulted. Actual provider availability remains unverified.
