# Decision record

## Criteria declared before proposals

Hard constraints: Linux and macOS computer hosts; excellent native Mac/iPhone/iPad interaction; no users, no compatibility adapters, no feature flags; Cua is the computer driver; preserve durable unknown-outcome semantics; no implementation or infrastructure changes during planning.

Score 1–5 per criterion with source evidence: (1) explicit server/host ownership and smallest coherent change; (2) durable action journal, fencing, recovery and takeover correctness; (3) native interaction quality and measurable accessibility/responsiveness; (4) realistic pinned upstream contract and Linux/macOS qualification; (5) executable sequencing and independent behavioral verification. Equal weights; break ties by fewer state owners and moving parts.

## Available proposals and provisional selection

Both usable proposals were read end to end. Opus is absent because the Claude subscription CLI is signed out. That is not quota exhaustion; native fallback is not permitted. Formal three-seat selection remains incomplete and the plan stays Blocked. No proposal is represented as an Opus substitute.

| Criterion | Sol / Codex CLI | Grok / Cursor CLI |
| --- | --- | --- |
| Small coherent ownership | 5: thin standalone connector, existing journal/controller | 4: same backend, but per-job lease omits full desktop exclusivity |
| Durable control and recovery | 5: host admission journal and explicit drain barrier | 3: receipt/lease emphasis does not fully define host drain before owner authority |
| Native interaction quality | 5: in-app owner input on all clients; image-capable observation | 2: phone takeover asks person to use remote physical keyboard; model stays text-only |
| Pinned platform realism | 4: probe first; exact supported Mac daemon route | 3: Sway advertised before Crew proof and method assumptions remain |
| Executable proof/order | 4: real fixture oracle, limited platform gates | 3: deletes a checker that also protects unrelated boundaries |
| Total | 23/25 | 15/25 |

Scores assess these proposals against the request, not provider reputation. Both preserve user constraints and avoid compatibility/flags, but Grok's narrower human-control and model-observation choices underserve the requested native experience. Provisional base: Sol's computer effect backend with thin outbound host connector. Final selection must reopen when Opus is usable.

The proposals converge on a computer backend, Linux control plane, durable Pi lane and supported CuaDriver.app identity. They differ materially in model observation (bounded image hydration versus text-only), owner interaction (in-app remote input versus physical keyboard handoff), host transport and qualification breadth. Therefore this is shared architectural convergence with two viable scope/execution designs, not three distinct designs. No artificial divergence pass is needed for these materially different proposals; three usable seats are still mandatory for Ready.

Adopt Sol's host drain barrier, complete physical coverage and explicit statement that exclusive control covers Crew-issued input. Adopt Grok's empty computer coverage for unbound jobs, precise readiness states and separation of preview time from action delivery. Retain root Linux package and do not touch server launchers. Add caller-grounded fixes for SQL media quotas, native result projection, frame geometry, API generation and explicit device origin.

Reject Grok's deletion of scripts/check-deskhand-boundary-imports.mjs: source lines 20 onward enforce broker/runtime/physical-start boundaries. Rename/preserve those rules. Reject text-only as the whole milestone: locked model catalog has an image-capable glm-5.3-flash descriptor and the requested UX warrants accessible and image observation modes. Reject remote Take Over that requires access to the remote keyboard: native owner input is part of the selected UX. Reject both proposals' inherited tests/service/pi-coding-context.test.ts command: the file does not exist; use job-context-budget.test.ts and new computer-model tests.

## Evidence, tradeoffs and qualification

Actual probes: git source/status inventory, CLI doctor/auth/model availability, exact upstream release/tag and npm integrity/native package metadata, pinned manifest schema, installed SDK descriptor inspection. No Cua execution, live provider request, Apple build, timing benchmark or desktop test ran. node is not on current PATH. Runtime/UX tests in numbered files are future gates.

Main cost: a small durable host executor plus outbound transport. It is necessary for receipts and confirmed control transfer across the desktop boundary; no second scheduler/model is introduced. Simpler ambient MCP callbacks bypass the service start journal unless fully mediated. A Spaces/VM-based design adds infrastructure/licensing/streaming dependencies without solving existing job ownership.

Host/server interpretation and initial Pi coverage are explicit scope assumptions. Real Mac socket/drain behavior is the first implementation gate. A failure requires a revised supported integration, not TCC workarounds. There are no upstream requests, proposed repositories or external writes.

Fresh constructive review of this provisional snapshot is useful draft work; it does not replace the missing proposal or make selection final. All seats receive the same reviewed snapshot and evidence.


## Final drafting state

Sol/Codex CLI and Grok/Cursor CLI completed independent proposals, initial constructive refinement and one focused follow-up. Both accepted the control-plane/host split and initial native durable Pi scope. Opus/Claude CLI remained signed out in every phase; it is not a usage-exhausted replacement case. The requested Sol identifier was gpt-6.1-sol, but its CLI returned no independent model identity; Grok reported Grok 4.7 256K High. Provenance is in per-seat metadata.

Evidence-backed corrections and partial rejections are in [refinement/dispositions.md](refinement/dispositions.md). Latest independently reviewed snapshot is the focused packet `1be868987cd3a7eef4aa7042d678ee01ab9b29d380086390fc27677d0ddd61b6`. Final local clarifications follow that snapshot and are expressly unreviewed, with P3 closure still blocking. No additional automatic loop ran.

The final candidate is a strong reviewable draft, not a final three-seat selected/approved plan. No source implementation or app test ran. Only local planning artifacts changed. Runtime package/desktop/provider/Apple gates remain proposed.
