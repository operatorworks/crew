I re-checked the five numbered plan files; their hashes match the ones you gave. Five of the six earlier blockers are closed. One material issue is still open in launch isolation, and there is one small wording conflict.

**Closed:**
- **Packaging:** the new process runs next to the container worker and gets its own unit on VM installs, and the strict static profile loader can no longer stop it (02 L31).
- **Revision and account semantics:** saves check the expected revision under a lock, operation IDs work once and leave a tombstone, and replacing a key keeps a member only when the provider confirms the same account (01 L7, L13; 02 L25).
- **Runnable readiness:** a short-lived readiness lease is published only after the poller starts and passes its checks. The same check applies to list, spawn, admission and execution, and any paid test call needs explicit consent (02 L15, L19, L29).
- **Secure restore:** restored keys are cleared under the recovery write fence and must be re-entered. Both archive layouts are tested (01 L9, L17).
- **Coexistence:** each model source can fail on its own without hiding the others, and the Spark run requires a text reply and an image from the same installation (03 L9; 04 L9).
- **Provider coverage:** the five API-key branches in `loadLiveProfiles` (`src/service/live-profiles.ts:108-158`) match the 02 table, and no other API-key provider exists. The ChatGPT subscription branch is correctly left out of scope.

**Still open:**
1. **Launch isolation has no stated mechanism for the separate OS identity (02 L27).** The plan requires SDK children to run as a different OS user. But `supervisor-host.ts:201` starts `supervisor-runner.ts` with a plain `fork`, which keeps the supervisor's own user (`crew-worker`, or the container user). An unprivileged process cannot start a child as another user. The plan needs to name how this happens on both deployment paths: a dedicated privileged launcher (like the existing root `crew-workspace-allocator`), a systemd-managed unit, or container user mapping. It also needs a process-tree test showing the child's user really differs. Without that, the "cannot read the master key or the controller socket" guarantee has nothing enforcing it.

**Minor:**
2. **Account wording conflict:** 02 L13 keeps a member on rotation for the same *declared* account, while L25 requires the *provider-verified* account. L25 should win; align L13 to match.

Not a gap: `test:provider-settings` is labelled as proposed, so it doesn't exist yet by design.
