# 2. Registry, transport and authorization

Prerequisite: work package 1 supplies typed principals, machine jobs and installation guards. All `machine-*` modules and routes below are proposed, under existing `src/service/` and `packages/client/src/` parents.

## Registry and addressing

Add `machine-registry.ts` with owner-scoped unique canonical alias, immutable machine UUID, installation UUID, incarnation, registry revision, platform/architecture, local policy digest, advertised qualified profiles/workspaces/recipes, last-seen time and revocation/drain state. Logical aliases such as `@spark` and `@lunus` are labels, never DNS or SSH destinations. Strip exactly one leading @; reject malformed aliases, ambiguity and unknown targets. Resolution returns machine ID and revision, then submit atomically checks the revision. Bump registry revision only for alias, identity, policy or capability advertisement changes, never ordinary heartbeat/last-seen updates. Renaming never redirects accepted jobs. Reject stale resolutions and require explicit alias resolution again. Do not recycle a revoked alias until all old attempts are reconciled.

The operator enrolls through proposed `device-cli.ts` machine invitation commands. Reuse the digest storage, one-time ticket, expiry, bounded redemption, revocation and rate-limiting patterns in `DeviceAuth`; do not reuse its owner-wide bearer on machines. Enrollment binds the machine identity and approved alias. A replacement install creates a new incarnation and fences old permits without asserting that old physical work stopped.

Agent heartbeats every 10 seconds advertise readiness and available capacity. Mark unavailable after 45 seconds. Unavailability never becomes successful cancellation. Default concurrency is one active task per machine and one writer per workspace/session, enforced centrally and locally. Submit to an offline machine returns an explicit unavailable response by default; an explicit queue option retains a deadline-bounded job. Queue expiry before any claim is known unstarted; a running timeout requires stop evidence.

## Transport and credentials

Caller -> Crew gateway -> outbound-polling machine agent is the control path. Machines make HTTPS requests over the assumed private WireGuard/Tailscale network. They expose no inbound task listener. Configure the private ingress outside git, keeping the existing gateway behind the selected private HTTPS terminator. Verify certificates; refuse redirects and insecure non-fixture transport. Mesh ACLs allow caller and agent access only to the intended service. The mesh restricts reachability; app credentials establish authority. No SSH dispatch, shared remote shell credential, database password or Temporal client certificate is given to a machine.

Introduce proposed `machine-auth.ts` and caller auth using existing SHA-256 credential digests and constant-time comparisons. Credentials are random, per installation/principal, revocable, and read from protected local files or OS credential storage. Never accept owner/machine identity from prompt or body in place of authenticated identity.

| Principal | Allowed authority |
| --- | --- |
| Owner device/operator | Enroll/revoke machines, manage caller scope/policy, decide approvals, inspect owner jobs |
| Caller (external bot) | Discover permitted aliases; submit to explicit machine/workspace/profile/recipe sets; read/cancel its own jobs; optional owner-granted shared-job reads |
| Machine | Poll assigned attempts; claim start permits; upload bounded events/artifacts/evidence for its own current incarnation; read its cancel intent |

Scope every route, including common job snapshots/history/SSE/artifacts/command receipts and downloads; do not check only machine submission. A bot cannot enroll, approve, revoke, issue recovery authorization or choose arbitrary callback URLs. A machine cannot submit owner tasks, view another machine's work or approve itself. Cross-owner IDs return not-found. Recheck revocation and installation phase transactionally at claim, action release and completion. Rotation drains or quarantines outstanding work before new credentials become ready. Local leases expire closed; network loss prevents new action release.

## Local policy and approvals

The machine's private, owner-managed policy is an additional ceiling the server cannot widen. It maps workspace IDs to canonical roots; profiles to verified executable/version plus fixed arguments and permission mode; recipes to executable/argv templates, trusted script/source digest, allowed parameter grammar, timeout, resource limits and artifact paths. It contains no embedded secret values. Compare central grant AND local policy before every action. Reject symlink/root escape, unknown fields, shell metacharacter interpretation, PATH lookups and arbitrary caller argv/environment overrides. A repository-editable script is executable authority: pin its content or require a new approval when it changes.

Phase 1 offers a single read/test recipe through a restricted Codex application-tool session. Reuse `runCodexApplicationTurn` and the Switchboard host protocol in `src/service/codex.ts`, including disabled native builtins and model-catalog policy, by extracting a narrow qualified launcher/storage seam. The existing `codex-executable.ts` and member launcher are Linux-specific; do not simply pretend they work on Macs. A recipe executor performs actual host commands via argument arrays. The model may request only registered recipe tools. No general shell tool, native exec, arbitrary file write, ambient MCP/plugins or unchecked repository CLI configuration may bypass the gate.

Risky recipes (writes, signing access, installation, network publication) create existing-style versioned job approval cards. Owner approval binds attempt, exact executable/arguments, source/workspace identity, policy/input digests, expiry and single-use decision ID. An approved action executes once after a fresh release check; a change invalidates it. Bots and machine principals cannot approve. Stop/expiry/revocation closes unopened cards/gates. Denial is audited and executes nothing. Standing grants may only cover a bounded exact selector and remain explicitly revocable; do not grant arbitrary CLI execution.

This is trusted-operator execution, not hostile same-account isolation. User services do not protect credentials or policy from a compromised process with the same OS identity. The privileged Linux broker remains the separate strong-isolation boundary. CLI profiles remain unavailable until native bypass, plugin/config loading, permission, cancellation and version-drift tests pass. Claude and agy need observed protocol qualification; never silently fall back to another engine or an unrestricted launch.

## Verification

Proposed `tests/service/machine-auth.test.ts`, `machine-registry.test.ts`, `machine-policy.test.ts`: alias collision/rename/stale revision; ticket replay/expiry; old incarnation; least privilege across every common route; modified recipe and approval digest; prompt injection requesting native shell; denied action creates no child. Check real CLI protocol permission behavior before calling a profile ready. Existing suites: `npm run test:trusted`, `npm run test:codex`, `npm run test:capabilities`, `npm run test:api`, `npm run test:client`. Run `npm run test:proxy` if extracting the launcher changes the credential/relay boundary.

Done: one permitted caller can resolve its enrolled logical machine; every unauthorized route/action fails closed. No deployed endpoint or identity belongs in source or plan evidence.

Risky recipe approval is bound to a durable action record, not only the CLI attempt. Publication/signing recipes are rejected in phase 1. Phase 2 may make them available only after exact owner decision, expiry and release checks pass. Headless Linux service requires linger for deployment readiness; the installer checks it and reports the operator prerequisite if local policy denies the user's request. This is a release prerequisite, not an unanswered product choice. Login-scoped Linux operation is labeled accordingly and does not pass headless @spark readiness.
