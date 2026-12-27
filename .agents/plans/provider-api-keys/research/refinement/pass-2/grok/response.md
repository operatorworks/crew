I'll start by reading the required skill files, then verify the updated plan files against the previous blockers.

`worker.md` is absent. Hashes match. Next I’ll ground the named blocker areas in the plan and source, without running a panel.

`~/.agents/pstack/skills/poteto-mode/worker.md` is absent. The five numbered hashes match.

**Plan blocked.**

**Launch isolation.** Managed launches now have a controller channel, one-use launch ID, and a runner descriptor. `activities.ts` `recoverPending` still loads `profile.claude` in the Temporal worker and starts Claude with `ANTHROPIC_API_KEY`. The plan only asks to audit that path. Specify how recovery obtains the managed credential through the controller. “SDK children under a separate OS identity” also needs a mechanism the current packaging can run: the image is UID 10001 with `--cap-drop ALL` and `no-new-privileges`, VM units set `NoNewPrivileges` and empty capability bounds, and `native/member-launch.c` keeps the caller UID. Name the controller user, socket denial, and Landlock or equivalent confinement those identities can apply.

**Revision and account semantics.** PUT carries template IDs and secrets. `02-runtime.md` keeps a binding for the same declared account, then keeps it only after provider-verified identity, and otherwise mints a new binding and requires a new member. Current `loadLiveProfiles` account IDs are operator labels. Put the account field on the wire, or state the default for all five API-key branches, and state what existing members do after a non-matching replace.

**Closed:** packaging names the container worker and a VM unit, with a zero-key controller. Runnable readiness gates picker, spawn, and execution on owner plus lease. Restore clears slots in `settleRestoredState` and omits capture rows. Coexistence keeps Go, external text, and image lists independent.
