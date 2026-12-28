Implement a separate **agent creation catalog**, backed by runnable profiles, then change Create agent to **Harness → Model family** with one current model per family.

The checkout is at `da87ccc8`. Tracked files are clean; the plan directory is untracked. I read only the brief and implementation files, made no edits, and accessed no live services or other proposals.

The current limitation spans the stack: `/v1/models` supplies engine/profile pairs plus at most two qualified Go models. Apple suppresses duplicate pairs even when the qualified row is unavailable. Neither source contains enough information to identify every family or select its latest version.

1. **Define the catalog and selection policy.**

   Add `src/service/agent-model-catalog.ts` and `src/service/model-families.ts`. Catalog entries carry engine, provider, exact model ID, family, label, profile ID, availability, and catalog timestamp.

   Define “latest” per **harness/provider/family** using parsed numeric versions and provider release metadata where reliable; use deterministic ties. Recognize Fable, Opus, Sonnet, and Haiku only when actual catalog entries support them. Unknown external models remain selectable under their supplied labels. Never infer availability from a family name or turn a model-list response into execution qualification.

2. **Discover models and register executable profiles together.**

   Change `src/service/accounts.ts`, `src/service/live-profiles.ts`, `src/service/profiles.ts`, `src/service/deployment.ts`, and `src/service/cli.ts`. Add `src/service/provider-model-catalog.ts` for bounded, injectable provider discovery.

   Expand configured accounts into immutable model-specific profiles before worker queues start. Use the configured Anthropic account’s model-list API for Claude families. Other harnesses need explicit adapters for their supported catalogs; preserve configured external profiles wherever discovery is unsupported. Bundled Codex metadata supplies supported routes, not proof of account entitlement.

   Add `src/service/sql/154-agent-model-catalog.sql` to persist sanitized model metadata and published profile bindings, with existing recovery barriers. Credentials, account identifiers, endpoints, and provider response bodies stay outside the public catalog.

   Change `src/service/supervisor-runner.ts` to reconstruct the selected profile from its persisted binding and trusted account configuration. It must execute the exact advertised model rather than rediscover “latest” during a turn.

3. **Expose choices and enforce the same policy at creation.**

   Change `packages/client/src/models.ts`, `src/service/device-api.ts`, and `src/service/native-agents.ts`.

   Extend `/v1/models` with the creation catalog and retire the `Prefer: include-registered-profiles` branch in one coordinated client/server change. Keep the existing qualified Go models separately typed: their two-row limit, descriptor checks, and 15-minute readiness expiry serve coding jobs and should remain intact.

   Creation validates the exact engine/profile binding and current availability. Qualified Go unavailability must override a duplicate registered profile. Preserve request receipts and replay behavior; an acknowledged creation remains replayable after availability changes.

4. **Build the Apple picker around explicit choices.**

   Add `apps/apple/CrewKit/Sources/CrewCore/AgentModelChoice.swift`. Change:

   - `CrewCore/CrewWorkspace.swift`: consume catalog choices and submit an explicit engine/profile selection.
   - `CrewCore/NativeREST.swift`: validate bounded catalog entries and composite identities.
   - `CrewCore/NativeTransport.swift`: remove the legacy preference header.
   - `CrewViews/CrewForms.swift`: show Harness first, then the latest available model for each family; clear invalid selections when choices change.

   Those paths are beneath `apps/apple/CrewKit/Sources/`. Preserve external provider choices and the existing discovered image-model flow, including image readiness and instruction restrictions. Use typed choice identities instead of overloaded profile strings.

   Regenerate `packages/client/openapi.json`, `apps/apple/CrewKit/Sources/CrewAPI/Generated/*`, and `tools/apple/generated-files.json` using the repository generators.

5. **Verify before integration.**

   Add `tests/service/agent-model-catalog.test.ts`, `tests/service/model-families.test.ts`, and `tests/client/models-contract.test.mts`. Extend `tests/service/member-images.test.ts` and `tests/service/model-catalog.test.ts`. Cover numeric version ordering, absent families, unknown providers, discovery failure, exact execution bindings, stale Go duplicate suppression, rejected selections, and receipt replay.

   Add `apps/apple/CrewKit/Tests/CrewCoreTests/AgentModelChoiceTests.swift`; extend `NativeRESTTests.swift`, `CommandJournalTests.swift`, and `apps/apple/Tests/UI/CrewJourneys.swift` for harness changes, selection invalidation, external providers, and image creation.

   Run `npm ci --ignore-scripts && npm run check`, targeted service tests against disposable PostgreSQL, and applicable workflow qualification commands. Run Apple verification on a clean commit using Xcode 26.2+: `scripts/verify-apple macos`. Heavy qualification belongs on Spark. None ran during this read-only review.

The principal tradeoff is **startup catalog snapshots**: newly released models require refresh and worker restart, but every advertised choice has a matching execution queue and stable model binding. Prefer that initial boundary over background discovery and dynamic queue replacement.

Keep key entry at `2b68a326` separate. This proposal requires no enrollment, compatibility layer, feature flags, other repositories, or Switchboard PR 91 changes.
