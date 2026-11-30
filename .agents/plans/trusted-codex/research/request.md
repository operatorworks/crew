# Support Codex in the trusted application context and registered-tools lane

## Problem

Crew's trusted application lane lets a backend supply an authenticated caller
identity, a versioned context snapshot, and a bounded tool catalog, with current
authorization checked before tool dispatch and reply publication. This is useful for
applications that expose domain-specific tools while keeping native shell,
filesystem, and other built-in agent capabilities unavailable.

At Crew commit `72bcd1fdf81500998a09ea1d45b60cf404c061dd`, Claude and Pi can use
this lane, but `runTrustedRequest` and `runTrustedNativeTurn` explicitly refuse
Codex. Commit `ad0af9107116b4e5995b12e582eec40a20770e3a` removed the former
trusted Codex implementation when the member driver moved to Switchboard's
Codex host adapter. The current member driver does not expose an equivalent
interface for an application's registered tool catalog.

As a result, an application using the trusted lane cannot offer Codex alongside
Claude and Pi without maintaining a separate execution implementation.

## Requested outcome

Provide a supported Codex implementation of the trusted application lane using
the current Switchboard host adapter, or an equally maintained public backend
seam with the same authorization, isolation, and durable execution guarantees.
Keep this a backend integration; it should not grant observer requests or model
output authority to register executable tools or select trusted context.

Reusing the current adapter is preferable to restoring a second Codex protocol
implementation. The exact API and internal organization can follow the project's
design. There is no requirement to accept old native checkpoint formats: an
explicit refusal with a documented recovery path is acceptable.

## Acceptance criteria

1. A backend can run a Codex request with an explicit versioned context snapshot
   and its registered application tool catalog, including an empty catalog.
   Only the registered application catalog is model-invocable. Native built-in
   tools and other agent capabilities remain disabled, including with an empty
   catalog. An undeclared tool call fails closed before application dispatch.
2. Registered calls use the existing trusted application validation and current
   authorization checks. Input/output limits, deadlines, call identity, and the
   distinction between dispatch, effect completion, and delivery remain intact.
   The implementation does not promise exactly-once external side effects.
3. Replies remain private until the trusted store's authorization and generation
   checks permit commit. A context rotation starts a fresh native session and
   prevents stale requests from publishing output or releasing tools.
4. Restart and continuation with a matching checkpoint preserve the registered
   catalog and context binding. Missing, mismatched, or unsupported checkpoints
   fail explicitly rather than silently creating a replacement session.
5. Cancellation and partial failure retain the trusted lane's existing durable
   recovery behavior. Duplicate submission of the same request remains idempotent.
   Repeated calls with the same persisted call identity reuse a completed result
   after authorization or report uncertainty without re-executing the handler.
   Cancellation does not falsely attest that native processes or external
   effects have stopped.
6. The implementation uses supported operator-configured Codex profile and
   credential paths without putting credentials in prompts, checkpoints, tool
   payloads, or observer output. Usage reporting retains the trusted lane's
   existing accounting behavior.
7. Regression coverage exercises empty and nonempty catalogs, a successful tool
   round trip, undeclared calls, denied/revoked authorization, context rotation,
   restart/continuation, cancellation, and lost-acknowledgement recovery.
   Include a bounded real Codex app-server integration against a synthetic
   provider, not only mocked adapter calls, and retain Claude/Pi regression tests.
8. Public documentation and capability reporting describe supported trusted
   engines and checkpoint limitations accurately. Consumers can detect an
   unsupported engine before durable request admission.

## Public references

- [Trusted application context and registered tools](https://github.com/operatorworks/crew/blob/72bcd1fdf81500998a09ea1d45b60cf404c061dd/docs/trusted-application-context.md).
- [Trusted request runner](https://github.com/operatorworks/crew/blob/72bcd1fdf81500998a09ea1d45b60cf404c061dd/src/service/trusted-runner.ts).
- [Trusted native boundary](https://github.com/operatorworks/crew/blob/72bcd1fdf81500998a09ea1d45b60cf404c061dd/src/service/trusted-native.ts).
- [Current Codex member driver](https://github.com/operatorworks/crew/blob/72bcd1fdf81500998a09ea1d45b60cf404c061dd/src/service/codex.ts).

