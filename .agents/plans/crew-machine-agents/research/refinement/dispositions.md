# Constructive refinement dispositions

All three first refinements completed on packet 725ee25f99d75363e5132a71c3623fe289ca17250b7bd56fb66ce8a1b731542c. Grok's first attempt timed out waiting for its background service (exit 124, no response); one retry with 900-second allowance completed. No provider substitutions. All before/after checks reported unchanged source. Raw execution logs remain outside git; redacted full reports and response hashes are retained here.

| Finding group | Disposition and evidence | Plan location |
| --- | --- | --- |
| Job kind, JSON state/history/receipt conversion, immutable command triggers, active episode and principal FKs | Initial conversion proposal superseded at focused closure below: relational tags and API projections preserve all stored coding/receipt evidence. No trigger bypass or JSON rewrites. Device fields stay device-only; caller gets a strict new branch. | 01 persistence/refined invariants |
| Machine binding cardinality, submitter ownership and audit identity | Accepted; deferred constraints enforce one machine binding, owner-qualified FKs and immutable origin; authorize before replay. | 01, 02 |
| Once-only outer CLI and per-recipe effect | Accepted; durable per-action journal, claimed permit CAS, native-call digest binding and result delivery receipts precede effects. | 03 refined protocol |
| Start expiry, pre-start cancel, timeout and authoritative success | Accepted; issued-unclaimed refusal differs from claimed uncertainty. Known-unstarted needs no fake exit. Only actual required recipe evidence can succeed. | 03 |
| Blanket uncertainty for every issued permit | Refined rather than adopted literally: the proposed central issued-to-claimed CAS proves a never-claimed permit cannot open a gate. A claimed permit is always uncertain until reconciled; no replacement permits for that attempt. | 03 |
| Callback uniqueness, signed subscription routing, memberless source and size | Accepted; one unique owner/job terminal source, exact selected signed endpoint, compact manifest reference and bounded envelope. Existing fan-out owns delivery insertion. | 04 |
| Artifact arrays in callback or enlarged body budget | Rejected; compact manifest reference keeps current 800/1024-byte pipeline, avoids needless DB size changes. A maximum-width sample is 486 bytes. | 04 |
| Header double v1 prefix and source cursor skip | Accepted; compose with existing signature function return. Final closure records per-source errors and advances the singleton cursor without silent loss or global stall. | 04 |
| Restore callback dedup identity | Accepted; source inspection verifies recovery.ts changes recovery_control.instance_id on restore. Carry that timeline with event ID. | 04 |
| Worker registration, maintenance drain, slots and shared regressions | Accepted; separate machine worker/activity integration, maintenance counts/guards, no coding slot use, exact focused existing commands. | 01, 05 |
| Approval publication-only SQL boundary | Accepted; machine action/card evidence is distinct and does not populate publication-only scope/grants or root physical-start tables. | 01 |
| CLI seam still requires member identity / Linux launcher | Accepted; extract a local machine-session checkpoint identity, preserve member-launch and pinned native tool policy; never create a fake member or unwrapped CLI. | 03 |
| Local fixture versus intended @spark acceptance | Accepted; local @local-proof has no deployment target; operator acceptance verifies private intended installation binding. | 05 |
| Shared bot VM and per-installation receipts | Accepted; explicit fleet matrix for GPU, bot VM, logical Mac and M1/M4 classes. | 05 |
| Unit cleanup, safe shared-box tests, registry revisions, outage semantics | Accepted; InvocationID/cgroup evidence, run-unique units and cleanup, heartbeat does not bump revision, lease expiry stops/releases no new work. | 02, 03 |
| Linger as unanswered product decision | Use a concrete prerequisite: headless @spark needs linger, checked by doctor. Denial blocks deployment readiness with an operator remedy; agent never uses sudo. | 02, 03, 05 |
| Apple generation and compile sequencing | Generate with the schema change and check on Linux. Require actual Xcode 26.2 Mac build before a future push of changed Apple code, per AGENTS.md. Reject moving that compile gate to phase 3; Mac-agent lifecycle/signing/native tests remain phase 3. | 01, 05 |
| Long recipes versus bounded tool-call deadlines (lead source check) | Accepted; start_recipe/get_recipe expose a durable action ID instead of blocking a registered tool for the entire suite. | 03 |

These are material corrections within the same ownership design. A single focused follow-up goes to all three seats on the revised snapshot. Status remains Blocked until findings are closed or an exact remaining unblock action is recorded.

## Focused follow-up closure

All three seats completed the one bounded focused follow-up on the packet and numbered-file snapshot recorded in `followup-snapshot.json`. Source before/after verification remained unchanged. No further panel round was run.

All three identified whole-receipt identity/immutability as the remaining shared issue. Opus recommended leaving all coding state/events/receipts intact and deriving tags from relational columns; Sol recommended a strict stable device-evidence projection; Grok required unchanged device receipt JSON and embedded copies. The lead adopted the common immutable-evidence requirement using Opus's smaller no-rewrite approach, keeping explicit strict storage schemas and tagged API projections. This is a local representation correction within the selected job ownership architecture, not another task lifecycle or transport design. No trigger exceptions remain.

Lead source checks: `job-publication.ts:38–61` hashes embedded receipts; SQL 093 checks the whole command receipt; 055 protects linked consent; 067 rejects event mutation; 084/116/117/119 preserve receipt equality/lineage; 095/149 add read-fence/source-finalization effects. The revised 01 forbids all JSON rewriting and trigger bypass, enumerates those boundaries, and requires byte/hash/trigger-inventory preservation tests. It follows the reviewers' specific recommendation and closes their receipt/state findings. Reject Grok's alternative of temporarily disabling event immutability: unchanged storage plus API projection avoids that exception entirely.

Accept Opus's singleton-cursor correction: quarantine/report malformed sources per job in the same fan-out transaction, then advance; existing webhooks.ts has one cursor for all owners. Accept its callback-state mapping for cancelled/restore and disabled-with-no-delivery cases. These small local corrections are in 04; do not claim the post-review wording received another independent review.

No remaining blocking product or architecture issue. Actual CLI bypass, start/cleanup, migration, deployment and Mac checks remain implementation release gates, not completed experiments. The final administrative/local corrections after the reviewed snapshot are recorded here and in the overview; the entire bounded review history remains available.
