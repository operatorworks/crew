# Selection criteria
Require phase-specific evidence, preservation of request identity and cancellation, bounded GPU occupancy, and coverage of both runtime paths. Prefer existing protocol and minimal new state.

## Alternatives considered

| Independent proposal | Phase evidence | Request identity and cancellation | GPU time and scope |
| --- | --- | --- | --- |
| Sol: typed pre-submission failure, exit 76, journal retry eligibility | Positive classification inside each runtime; marks submission before sending | Durable per-operation retry state and original deadline | Releases the lease and can schedule other eligible work, but changes generic journal and executable contracts |
| Opus: delay started until a device-ready marker, requeue with exit 75 | Uses the marker plus a broad log match; absent marker alone cannot establish cause | Reuses accepted body and deadline | Releases the lease; a device-wide cooldown affects all waiting jobs, and the oldest job may repeatedly claim first |

Use the Sol proposal’s positive phase classification and fresh attempts as the base. Move the short recovery loop into the Spark adapter to keep both generic contracts intact. Adopt Opus’s separation of transient device health from model qualification and its test for reserved exit-code leakage. A permanent probe or larger RAM threshold would neither classify the failing call nor prove that the inference process has a usable context. The adapter choice trades durable backoff for fewer moving parts: a daemon crash remains indeterminate under today's recovery contract.

## Panel coverage

Independent Opus and Sol CLI proposals completed against the clean source revision plus the shared brief. The user excluded Grok and opencode. The implementation-plan skill requires three proposals and refinements for its formal Ready designation and permits substitution only for exhausted quota. This draft therefore carries a formal coverage blocker. To clear that designation, the workflow owner can explicitly adopt a two-seat review policy. This does not prevent delivery of the requested plan.
