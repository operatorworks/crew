# Sol adversarial review R1

Reviewed against HEAD `fc97eefb01c87349c8beee36f39612c8bb6714dc`. The requested worker instruction file is absent. This review changes no source, deployment or proposal. Deployment observations in the proposal are reported evidence, not independently verified here.

## Verified claims

- `CrewRootView.swift` exposes the global Images destination. `CrewImagesView.swift:89` gates submission on readiness; lines 139–147 also parse the closed model enum. Optional steps then seed appear at lines 66–67. Source supports the proposed explanation for an empty profile table, not the actual contents of a running database or screenshot field values.
- `spark-images.ts:92–98` joins the imported registry to fresh profiles; lines 114–115 reject missing profiles. The dispatcher publishes a hardcoded chat descriptor (`spark-dispatcher.ts:12–15`); starting it does not populate image probes.
- `native-agents.ts:15,22,36,39` rejects non-Pi creation, filters listings and constructs Pi subagent data. `store.ts:257` additionally parses the shared spawn schema and indexes engine traits. Changing the route alone cannot create a usable image member.
- Model coupling exists beyond the registry: `packages/client/src/spark.ts` closes image IDs, caps discovery at four and hardcodes the chat profile; `models.ts` closes provider/model combinations. SQL 152 encodes the chat model in the image-content invariant. Dispatcher, chat routes, Apple Code and Images destinations are part of the removal surface.

## Blocking objections and required resolutions

C1. “Extend the member” is not a schema design. Existing engine/profile constraints, immutable-member trigger, engine trait indexing and profile provisioning prohibit a naive image variant. Resolve with a distinct daemon execution kind and immutable binding, keeping chat provisioning on its existing branch; define SQL constraints and every entry-point guard.

C2. Discovery identity is not authority. Who enrolls a daemon, what owners can see it, and can an old credential reclaim it? Bind operator-provisioned daemon credentials to server-side grants, rotate with revocation, never accept tenant identity from snapshots. Do not expose machine addresses or raw errors to phones.

C3. A heartbeat is not a successful backend probe. Full snapshots need monotonic sequence numbers, session epochs, probe freshness and atomic withdrawal. Replayed heartbeats must not renew dead models. Gateway restart and DB restore must invalidate sessions, not restore yesterday's readiness.

C4. “Fenced leases” cannot undo a render. A lost submit response or daemon journal creates a duplicate-execution risk. Persist an execution ID and request digest before backend submission; recover that same ID. Unknown execution is indeterminate, never an automatic new render. Stale workers cannot commit results even if still executing.

C5. Capabilities are mutable between selection, admission and delivery. Pin immutable revisions and effective settings; define stale-selection responses, withdrawal after admission and backend rejection. Never silently substitute another machine, model or size. Bound descriptor complexity and reject unrenderable actions.

C6. Shared Spark storage is also chat storage. SQL 152 includes turns, foreign keys, erasure triggers and a model-specific success invariant. Renaming only image tables strands chat code. Adopt an explicit destructive cutover for this unused feature, remove global Spark chat surfaces, retain ordinary Pi chat, and preserve recovery/maintenance barriers and erasure for new tables.

C7. Quotas and retention are contracts. Current storage reserves bytes, pins input ordering, limits owner-wide pending work and expires receipts. Define receipt retention separately from content retention, prevent quota multiplication by creating members, and serialize uploads, cleanup, admission and deletion. A success with expired bytes needs an honest UI.

C8. Member-scoped APIs alone do not isolate inputs. Carry owner and member in composite keys and foreign keys for inputs, pins, operations and content. Check authenticated owner on every route; daemon result/input endpoints additionally need the current job fence.

C9. Apple generation alone is insufficient. Transport wrappers, command journal, workspace state, roster routing, image loading and error decoding all encode today's global requests. Pending state must be persisted before upload/submit and keyed by installation, owner, member and request. Seed precision and dynamic size defaults need portable types and persistent labels.

C10. “Custom backend” must be a deliverable interface. Define SDK methods, durable execution semantics, bounded media exchange and conformance fixtures. Keep workflows and runtime probes outside Crew. A fake adapter proves protocol behavior, not that a real phone receives pixels from a real backend.

C11. Acceptance requires an isolated deployed build, backend and Mac; source tests cannot certify phone delivery. Plan execution can be ready while phone acceptance remains pending. Record that distinction, include expiry/reconnect, lost acknowledgments and member isolation, and do not touch the current phone gateway to obtain evidence.

The proposal's direction is sound. Its five stages are insufficient as implementation instructions without these decisions. The accompanying PLAN resolves C1–C11; no compatibility bridge, feature flag, repository creation or Switchboard merge is required.
