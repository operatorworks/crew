# Implementation proposal: harness-first Create agent picker with the latest model per family

I worked from the brief and this checkout only (`da87ccc`, clean apart from the untracked plan directory). I did not open `decision.md`, `proposal-packet.md` or `proposals/`.

## What the code does today

- **The picker is one flat list** (`apps/apple/CrewKit/Sources/CrewViews/CrewForms.swift:23-35`). It combines three sources:
  - ready qualified Go models, shown by `modelId`;
  - registered profiles, shown as `engine · profileName`;
  - image models, shown by label, with the reason when not ready.
- **Registered profiles carry no model information.** On the wire they are only `{engine, profile}` (`packages/client/src/models.ts:9-12`). The `birbcrew_ts.profiles` table has no model column either. The model lives in operator config, inside `MemberProfile[engine].model` (`src/service/profiles.ts`).
- **Claude allows one model per worker.** `claudeAccount` takes a single `model` (`src/service/accounts.ts:18-21`), and `loadLiveProfiles` registers one `anthropic-${model}.v1` plus three variants. The variants have tools set, so `phoneProfilesSql` (`src/service/native-agents.ts:17`) already keeps them out of the picker. So Fable, Opus, Sonnet and Haiku can't all exist yet. Cursor and OpenCode use the fixed names `cursor.v1` and `opencode.v1`, so the model can't be read from the name.
- **Registrations persist after a model is replaced.** Superseded rows such as an older `anthropic-claude-opus-*.v1` keep showing in the picker indefinitely.
- **`CrewRootView.swift:87` reads `workspace.registeredProfiles`** to decide whether a member opens `HostedMemberView`. If the server dropped superseded profiles from the list, existing members on older models would lose their conversation view. The full list has to stay on the wire, and the picker does its own filtering.
- **Commit `2b68a326` is not in HEAD.** The key-entry work stays separate.
- **Swift accepts up to 3 qualified models; TypeScript caps at 2.** This predates the change, and I would leave it alone.
- **Pi stays as it is.** `ModelCatalog` and its two-model cap, and `readModelCatalog`'s 15-minute expiry, are unchanged. Pi lists its qualified Go models, and Apple's existing dedupe stays.

## Design

The server works out each profile's model and family, and which one is latest. The Apple client only groups and renders. That keeps the version-ordering logic in TypeScript, which can be tested on Linux, rather than in SwiftUI, which needs Xcode.

Wire shape (no compatibility requirement, so the fields are required, not optional):
```
registeredProfiles[]: { engine, profile, model: string|null, family: string|null, latest: boolean }
```
- **`family`** comes only from a Claude model ID. It accepts `claude-<family>-<major>[-<minor>][-<yyyymmdd>]` and the older `claude-<major>[-<minor>]-<family>[-<date>]`. The family is matched as a general word (`[a-z]+`), not a fixed list, so a new family appears without a code change.
- **Every other engine gets `family = null`.** Each of its models stands on its own and always counts as latest.
- **`latest`** is true for the highest `(major, minor, date)` within each `(engine, family)`. A model that doesn't parse is always latest.
- **Admission doesn't change.** `NativeAgents.create` still accepts any row matching `phoneProfilesSql`, so a request replay, or a member created on a profile that is now superseded, keeps working. Superseded profiles are only hidden from the picker.

## Files

**Server and contract**
1. **`src/service/sql/154-profile-models.sql`** (new): `ALTER TABLE birbcrew_ts.profiles ADD COLUMN model text`, nullable, length check ≤ 256. Older rows stay NULL until a worker registers them again.
2. **`src/service/deployment.ts` (`registerProfiles`)**: after the identity `match` check, run `UPDATE … SET model=$3` with the engine config's model. For Pi, use `pi.model.id`. The model is deliberately left out of the immutable identity key, because `cursor.v1` and `opencode.v1` may change model under the same name. This follows the existing `child_target_active` update pattern.
3. **`src/service/accounts.ts`**: change the Claude account to `models: z.array(model).min(1).max(8)` with no duplicates, replacing `model`.
4. **`src/service/live-profiles.ts`**: register one `anthropic-${model}.v1` profile per configured model, each with its variants.
5. **`src/service/model-families.ts`** (new, no I/O): `modelFamily(engine, model)` and `markLatest(rows)`.
6. **`src/service/device-api.ts:133`**: select `engine, name AS profile, model` from `phoneProfilesSql`, pass the rows through `markLatest`, and return them.
7. **`src/service/native-agents.ts:17`**: add `model` to `phoneProfilesSql`'s column list.
8. **`packages/client/src/models.ts`**: extend the `registeredProfile` schema. Then regenerate:
   - `packages/client/openapi.json` with `npm run openapi`;
   - `apps/apple/CrewKit/Sources/CrewAPI/Generated/*` with `scripts/generate-apple-client` (runs in Docker on Linux).

**Apple**

9. **`apps/apple/CrewKit/Sources/CrewCore/AgentModelChoices.swift`** (new, pure logic):
   - `enum Harness { pi, claude, codex, cursor, opencode, image }`.
   - A `Choice` holding the existing selection tag (`profileId`, `engine:profile`, or image `profile`), a label, a ready flag, and its source.
   - `AgentModelChoices.make(models:registered:images:)` groups the options by harness, keeping only `latest` registered rows and all image models.
   - Claude families are ordered Fable, Opus, Sonnet, Haiku, then any other family alphabetically.
   - Labels: the `model` when present, otherwise the profile name.
10. **`CrewCore/CrewWorkspace.swift:265-268`**: keep the full `registeredProfiles` list (the root view needs it) and the existing dedupe. Add a computed `agentChoices`. Leave `createAgent` alone; its tag-based routing still works.
11. **`CrewCore/NativeREST.swift:154-156`**: validate `model` and `family` with `ContractValidation.text`.
12. **`CrewViews/CrewForms.swift:13-59`**:
    - Two pickers: Harness, listing only harnesses that have at least one choice, then Model, filtered to that harness.
    - `.task` selects the first harness with a ready choice. Changing the harness resets `profile` to that harness's first ready choice.
    - The `supportsInstructions` and Create-button `disabled` logic stay keyed on `profile`.
    - The "No coding model is ready" and "No image source available" messages are kept.
13. **Docs**: `docs/member-profiles.md` (`claude.models` and the resulting profile names) and `docs/native-clients.md` (harness then model, latest per family, superseded profiles hidden but still usable).

## Tradeoffs

- **Config-driven, not discovered.** "Latest" is chosen among the models the operator configured and registered. Nothing queries Anthropic's models endpoint, so the change needs no new network call, credential path or live dependency, and it fits "when available". The cost: a new Claude release only appears after the operator adds it to config. Discovery could be a follow-up.
- **Removed models can linger.** A profile dropped from config still shows if it's the only one in its family. Liveness needs a design across several workers, and I would defer it, noting it as a known gap.
- **The model is recorded, not part of identity**, so it's correct for engines whose name hides the model. The catch is that an older row shows the profile name until a worker re-registers it.
- **The hosted Pi profile and the qualified Go model can share a model ID.** Label the hosted one "· conversation" in the Pi harness so the two stay distinct.

## Ordering (one PR, each step on its own commit)

1. `model-families.ts` with its unit tests.
2. Migration 154, the `registerProfiles` model write, and `phoneProfilesSql` plus `device-api` returning `model`, `family`, `latest`.
3. `accounts.ts` and `live-profiles.ts` for multiple Claude models, plus the docs.
4. The contract schema, `npm run openapi`, and regenerating the Swift client.
5. `AgentModelChoices`, then wiring it into `CrewWorkspace`, `NativeREST` and `CrewForms`.

## Verification

- **Fast gate**: `npm ci --ignore-scripts && npm run check`. It includes `check:openapi`, which catches a stale `openapi.json`.
- **New unit tests**:
  - `model-families` parsing, covering `claude-opus-5-5`, `claude-fable-5-2`, `claude-sonnet-4-20250514`, `claude-opus-4-1-20250805`, `claude-3-5-sonnet-20241022`, unparseable IDs, and engines other than Claude;
  - `markLatest`, including ties.
- **`npm run test:images`** (`tests/service/member-images.test.ts:179`): extend it to assert `model`, `family` and `latest` on `registeredProfiles`, that a superseded Claude row is still returned with `latest:false`, and that creation on that row still returns 201.
- **Profile tests**: add registration tests in the `tests/service/` area that already covers profiles. Check that the model is written and updated for `cursor.v1`, and that the identity check still rejects an account change. Add a `loadLiveProfiles` test that `claude.models` produces N profiles plus their variants.
- **Swift core on Linux**: `scripts/generate-apple-client`, then `scripts/test-apple-core`, with new `AgentModelChoices` tests for:
  - grouping by harness and family order;
  - superseded rows hidden;
  - image models kept whether ready or not;
  - Apple's dedupe of registered profiles that duplicate qualified models.
  Extend `NativeRESTTests` with decoding the new fields.
- **SwiftUI form on a Mac**: `scripts/verify-apple macos` with Xcode 26.2 or later. If no Mac is available, say plainly that this gate was skipped.
- **Not touched**: live services, the Spark, other repositories, Switchboard PR 91, subscription enrollment and secrets.
