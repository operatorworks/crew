# 4. Generic callers, observations, artifacts and done callbacks

Prerequisites: shared job contract, scoped caller auth and machine execution. Proposed CLI and HTTP routes reuse the client, gateway and job ledger; they do not implement another execution path.

## Shell and HTTP caller contract

| Operation | Proposed caller behavior | HTTP mapping |
| --- | --- | --- |
| Discover/resolve | `crew agents --json`; canonical @ alias | `GET /v1/machines`; `GET /v1/machines/resolve?alias=...` |
| Submit | `crew ask @spark "run the O3b test suite" --json` | `POST /v1/machines/{machineId}/jobs` with stable job/command IDs and resolved revision |
| Status | `crew task get <job-id> --json` | Existing `GET /v1/jobs/{jobId}` with machine variant |
| Follow | `crew task events <job-id> --follow --after <cursor>` | Existing history/events routes, with machine events and reconnect cursors |
| Artifacts | `crew task artifacts <job-id> --json`; explicit download | Existing artifact metadata route; proposed authenticated byte-download subroute |
| Cancel | `crew task cancel <job-id> --command-id <uuid> --json` | Existing commands endpoint, action `stop`, followed by receipt/status |

`crew` reads the service URL and credential reference from private configuration. Credentials never appear in argv or normal output. Resolve local configured defaults for workspace/profile/recipe/session so the simple ask command works. Ambiguous defaults return a structured error before submission; the bot never needs a local remote-directory path.

Return JSON on stdout and diagnostics on stderr. Async submit returns 0 only after durable admission and emits jobId/commandId/payloadDigest, status and permitted observation references. `--wait` returns 0 for succeeded, 1 for a known non-success outcome, 2 for invalid input/auth, 3 for unavailable/network or unknown admission, and 4 for recovery-required/uncertain. A transport failure is not task failure. Persist generated request IDs before sending; print the recovery reference even if the response is lost. Retry commands only with those same IDs/payload. Reading and disconnecting never cancel work; cancel is an explicit admitted command.

Use existing SSE/history cursor behavior and bound machine output batches. Poll snapshots/history is sufficient for a bot with HTTP tools; SSE is optional for that bot. Expired cursors instruct a snapshot/history refresh. Untrusted CLI stdout/stderr cannot forge status, approvals or IDs. Proposed limits: 16 KiB event chunks, 4 MiB retained progress per attempt with explicit truncation, 16 artifacts at 32 MiB total per job. Profile policy may lower limits. Admission refuses insufficient storage capacity before launch.

Artifacts use immutable IDs, safe logical names, media type, byte length and SHA-256. Copy only allowlisted outputs via pinned directory descriptors; reject traversal, unsafe links, changing files, special files and oversized output. Upload through a bounded temporary spool, verify digest/length, then atomically publish metadata/bytes. A partial upload is unreadable. Downloads authenticate owner/caller scope, stream with backpressure and verify metadata. Implement a service-owned private artifact store anchored to existing state-directory configuration; extend `job_artifacts` metadata and backup/erasure inventory. No absolute machine paths or provider/session secrets are returned. Missing artifacts are explicit; a retry fetches retained bytes without rerunning the task.

MCP is optional after the shell/HTTP interface ships. Proposed `crew mcp` stdio tools are `list_agents`, `submit_task`, `get_task`, `cancel_task`; tools delegate to the same client and principal scope, and expose the same IDs, cursors and errors. Use the already declared MCP SDK if its installed API fits; do not hand-build a parallel JSON-RPC framework. No Op-specific prompt/memory/Slack schema is included. The bot research session is a prospective consumer, not an implementation prerequisite.

## Done callback: extend the current outbox

`src/service/webhooks.ts:151` already signs timestamp-dot-body with HMAC-SHA256, but uses separate timestamp and `v1=` headers. Add proposed `job.finished` to its audit-driven fan-out and extend its member-required envelope for machine jobs without inventing a member ID. Update all kind/cardinality checks in audit schemas, webhook SQL and public capabilities. Reuse leases, retry scheduling, bounded response reads, restore inhibition and delivery audit.

A task may reference an owner-registered, scoped callback subscription, never an arbitrary per-prompt URL. In the same transaction that commits known terminal state, append a unique audit event and enqueue the existing outbox source. Body: version, service timeline, immutable event ID, job ID, machine ID, outcome, occurredAt, artifactCount and a single artifact-manifest ID/digest; no prompt, raw output, credentials or native session data. Store exact UTF-8 body bytes once. Require a signed Crew-format subscription authorized for the immutable submitting principal/job binding. The audit source includes the subscription ID; fan-out filters that exact ID, not every matching endpoint owned by the owner. Enforce one terminal audit source per owner/job with a unique partial index and final job-event sequence, then deduplicate deliveries by subscription/event. Duplicate/conflicting completes cannot create another source. Terminal callback delivery is independent of task success. Keep audit and pre-envelope body below 800 bytes and the stored body within 1,024 bytes; the full 16-artifact manifest is fetched through the authenticated API, not copied into audit/callback. Oversize source construction fails observably before committing completion instead of silently dropping fan-out.

For every POST attempt:

```text
t = decimal integer Unix seconds
mac = HMAC-SHA256(secret, ASCII(t) || "." || exact UTF-8 body bytes)
configured-header: t=<unix>,v1=<lowercase hexadecimal mac>
```

Use the existing signature function's digest calculation; replace the split presentation for signed Crew-format deliveries and regenerate documentation/tests. No compatibility shim or feature flag. The per-endpoint signature header defaults to `Crew-Signature`; validate a bounded HTTP token, compare names case-insensitively, and reject Authorization, Host, Cookie, Content-Length, Content-Type, Connection, Transfer-Encoding and existing delivery/header collisions. `t.body` means timestamp bytes, a literal dot, then unmodified body bytes. It is not concatenation without the dot or a reserialized JSON object.

Keep HTTPS verification, no redirects, existing 10-attempt bounded exponential retry/disable policy, durable attempt status and fresh timestamp per retry. Event ID and body bytes stay stable. Use the service recovery instance UUID as timeline; `recovery.ts` changes `recovery_control.instance_id` on restore. Preserve that original timeline on retained delivery bodies. A restored stream cannot collide with another timeline. The receiver checks a configurable freshness window (default five minutes), constant-time MAC comparison and deduplication by service timeline plus event ID; return 2xx after durable receipt. Document key rotation and resubscription. Persist a delivery failure status visible through the task/callback read interface; failed delivery does not rerun or change the completed task.

`webhook-target.ts` currently refuses private destinations unless broad insecure mode is enabled. Add narrow operator grants for callback subscription + HTTPS origin/port + permitted resolved destination ranges, from a protected private config file. Validate on registration and every attempt, pin the checked resolved address, retain never-connect exclusions, reject mixed/rebound answers and redirects. Do not turn on the broad insecure-target switch. Keep these addresses, endpoints and secret references outside source.

## Verification

Proposed `machine-client.test.ts`, `machine-artifacts.test.ts`, `machine-callbacks.test.ts`: lost admission reply reconciliation; route-wide scope denial; SSE reconnect/poll equivalence; safe/truncated/changed artifacts; HMAC known vectors, byte changes, Unicode and timestamp replay; custom-header validation; retry after receiver failure with one terminal event; callback private-target pinning and rebinding rejection. Existing commands: `npm run test:webhooks`, `npm run test:audit`, `npm run test:client`, `npm run test:observers`, `npm run check:openapi`.

Done: a shell-only external bot can submit, retrieve output/artifacts and cancel without SSH; a receiver verifies the exact required signed POST. MCP and UI merely consume these results.

## Poll-only result discovery

Add proposed `GET /v1/jobs/{jobId}/artifacts?limit&after` for bounded manifest listing (default 20, maximum 100, opaque cursor), and `GET /v1/jobs/{jobId}/artifacts/{artifactId}/content` for verified bytes. The snapshot includes the immutable final manifest ID/digest. Add `GET /v1/jobs/{jobId}/callback` returning subscription ID, immutable event reference, delivery state `not_requested | pending | sending | delivered | failed | disabled | cancelled`, attempts, next retry and sanitized last outcome. It never returns endpoint URL or secret. Scope both to the job's originating caller or authorized owner. Cancel has an explicit JSON response/receipt even after terminal state and never rewrites the outcome.

Acceptance includes two caller subscriptions receiving only their own selected jobs, sixteen artifacts producing one compact verifiable callback, no-call/failed recipes producing known non-success, and unknown execution remaining visibly recovery_required rather than emitting terminal success.


Build the combined header as `t=` plus decimal timestamp plus comma plus the existing `webhookSignature` return (which already includes `v1=`). Do not double-prefix `v1=`. The terminal transaction inserts the unique audit source only; existing fan-out writes deliveries later. A malformed machine-terminal source records a durable per-source callback error in the same fan-out transaction before advancing the shared cursor. Report failed/malformed_source through the job callback read route and raise an operator alert. It must neither silently disappear nor stall every owner's deliveries. The pre-commit source construction check remains the primary guard. Map existing cancelled deliveries (including recovery_restore) to cancelled with a sanitized reason. A disabled subscription with no delivery row reports disabled from the immutable subscription binding and current endpoint state.
