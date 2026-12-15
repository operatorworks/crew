# Predeclared selection criteria

Hard constraints: plan only; extend crew ownership, never duplicate broker/control DB; preserve broker confinement; user-mode lifecycle; generic shell/HTTP caller; no deployment identifiers/secrets; phase 1 single logical @spark roundtrip; no flags or compatibility; Linux test site and explicit real-Mac gates.

Score 1–5 each: (1) reuse with clear authoritative state ownership; (2) smallest coherent executable phase 1; (3) enforceable privilege/approval boundaries across Linux/Mac; (4) restart/cancel/idempotence correctness; (5) generic interface and later UI reuse; (6) live proof with explicit platform limits. Simplicity breaks ties. Selection pending independent proposals.

## Selection

All three subscription CLI seats completed on the same packet and source snapshot; no usage-limit replacements. Repository verification: unchanged=true, no changed paths/fields. Full redacted proposals and original response hashes are in `proposals/`.

| Approach | Ownership/reuse | Small phase 1 | Enforcement | Recovery | Caller/UI | Proof | Total |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Sol: machine kind in Crew jobs; Temporal reconciliation | 5 | 3 | 5 | 5 | 5 | 4 | 27 |
| Opus: sibling machine tasks; SQL leases; tmux/scope runner | 3 | 5 | 3 | 4 | 3 | 4 | 22 |
| Grok: sibling machine tasks; gateway pull; direct child runner | 3 | 5 | 2 | 2 | 3 | 3 | 18 |

Select Sol. Existing `047-coding-job-store.sql` contains reusable command/event/card/artifact/wakeup ownership; extending that aggregate costs schema work but avoids a second task lifecycle. Sol explicitly covers native CLI bypass denial, job-kind dispatch, principled start uncertainty and shared observations. Opus provides stronger concrete lifecycle/spooling ideas but its new tasks/events/approval tables duplicate job authority; Grok similarly duplicates it and relies too heavily on lease replacement/PID observation. Both are rejected as the final ownership model, not because their transport differs.

Convergence: all proposals favor outbound pull and central PostgreSQL. They do not represent three distinct transport mechanisms. Their ownership and execution strategies differ materially: existing job+Temporal, separate task+SQL lease/tmux scope, separate task+gateway poll/direct child. No additional divergence pass was needed to compare those executable approaches.

Adopt Opus's per-machine local policy ceiling, bounded spool, alias-only paths and user-manager preflight. Adopt Grok's warning that existing device credentials are owner-wide, webhook kind/cardinality migration checks and a portable package separate from the Linux root package. Retain Sol's job ownership and action-mediated CLI model. Do not adopt unrestricted CLI shell, process-group death as complete cleanup, fixture-only phase-1 acceptance, broad private-webhook bypass or automatic re-leasing of uncertain starts.

Implementation choices: direct LaunchAgent plist install first; no app-bundle dependency. HTTP/CLI first; MCP is a thin optional consumer. Single machine/workspace concurrency first. Existing privileged broker keeps its current requirements. Phase-1 proof enrolls the logical @spark target and demonstrates real CLI plus real recipe, not just fixture echo; all repository tests run on the current Linux box.

No blocking product choice. Later real hardware/CLI/permission qualifications are concrete release gates, not claims of current readiness. If the action-mediated CLI cannot be qualified, stop that profile's implementation release and report the failure; do not silently substitute a shell or a fixture.

## Refinement result

Three constructive refinements and one focused follow-up completed. Grok's initial refinement background-service timeout was preserved and its single retry completed; no replacements or API billing route. Final local corrections preserve immutable stored evidence through relational tags/API projections and isolate callback-source failures without blocking the singleton cursor. See refinement/dispositions.md for accepted findings and source checks. The central job/outbound-agent ownership remains unchanged. No unresolved blocking decision; deployment/CLI/Mac proofs remain explicit execution gates.
