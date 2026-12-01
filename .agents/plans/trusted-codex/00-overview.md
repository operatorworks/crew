# Trusted Codex application context and registered tools

Status: Design accepted after independent proposals and refinement. This plan
records decisions and qualification requirements; Git and the review artifacts
record execution results. Historical research retains its original evidence and
pins. Use05 and its native-tool audit for the selected model policy. Commit307940e
is an interim implementation whose5.4-only model scope is superseded.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-appropriate",
    "confirmed_at": "2026-11-30T19:50:55Z",
    "confirmation_digest": "1ce6b209ca894343427f75eeea35726acb63ddcf8b824fc68bdefc7a4589f16d"
  }
}
```

The user confirmed no active users, no backward compatibility requirement and no feature flags. Preserve historical records and ordinary member behavior except the explicit5.4 retirement; reject old trusted checkpoints rather than migrating them.

## Required result

Implement hub request crew-r-gzqm, tracked by crew-3v97: a Codex backend request with authenticated versioned context and zero or more registered application tools, using the maintained public Switchboard host adapter. Only that catalog is model-invocable. Preserve existing authorization, bounds, durable effect receipts/replay/uncertainty, private output, generation fencing, cancellation/recovery, credential routes and usage accounting. No observer authority or HTTP trusted submission is added.

The user explicitly rejected5.4-only support: remove5.4 support and prefer the configured Codex model set accepted by ~/git/switchboard, including6.2–5.6. The current public host adapter accepts a configured model string; its old SDK wrapper's6.1-only restriction is not this seam. Accept bounded configured names/aliases, preserve the actual model and delegate provider availability to the operator. No stale allowlist or silent model fallback. Shared validation retires identifiable5.4 names in member and trusted paths; historical usage/evidence remains readable.

## Source facts and chosen architecture

Base origin/main72bcd1f; branch codex/trusted-codex. Implementation307940e already has separate member/application entrypoints over one private discriminated executor, strict trusted checkpoint/policy binding, bounded private transcripts, store-owned receipts/authorization, transactional worker identity before claim, canonical Codex declarations, null-state refusal, batch release recheck and settled-history verification. Its old5.4-only model guard and public contract are superseded. The interim branch passed61 trusted tests and relevant local gates plus fresh API29; that does not qualify the revised policy.

Locked native0.169.0 model metadata overrides ordinary disabling flags: code_mode_only registers native functions.exec/wait, and patch metadata registers apply_patch. The selected supported control is startup model_catalog_json. Derive the bundled catalog offline from the locked executable in a clean environment, require its raw digest, preserve all metadata except direct tool mode/no native patch/no experimental native tools, and bind exact resulting bytes to trusted policy/checkpoints.

Native consumes the immutable catalog through descriptor3 after the existing launcher copies the host pipe into a sealed memory file. No catalog data artifact or durable per-thread catalog file is introduced. Filesystem/network permissions and the native protocol stay unchanged. The same catalog snapshot accompanies every application launch, including fingerprint verification. Keep all fixed trusted feature restrictions, and add explicit code_mode_only=false for unknown-model fallback. Member tools stay unchanged.

The selected lifecycle is the bounded Opus alternative, using runtime derivation from its first proposal and immutable descriptor ideas from Sol. All three revised independent proposals completed through subscription CLIs. They converged on the supported native catalog mechanism; do not claim three different fundamental mechanisms. One bounded divergence compared lifecycle/state ownership. Selection criteria and evidence are in research/decision.md. All three fresh constructive refinements completed on packet a3f88b450e0ff2f81c2afadaf5c1bc42e391547c367239961321e839c4a933c5; bounded details were clarified without changing the selected architecture. See research/refinement/model-policy-dispositions.md.

The trusted store remains the authority. Dispatch validates and admits effects; Codex buffers result release until every batch result passes the current release/generation check, then marks the batch released atomically. Delivery/effects toward the provider remain unknown, acknowledged=false. Post-turn ambient configuration checks prevent returning an unusable checkpoint. No exactly-once effect promise, private rollout parser or automatic native replay is added.

## Feasibility evidence and gates

Actual native startup-catalog probes pass eleven configured model strings, including6.2Sol/Astra,6.1Sol/Terra,5.6Sol/Terra/Luna. Registered calls restore and forced native exec is refused. A separate sealed-descriptor prototype passes5.6/6.1/6.2 with the real confined native executable. The clean raw dump is745260bytes, SHA2569e01cd50ec8c4ba6d782413d1154cb2dbe1da63e014d622631b0603bc19659d6, and creates no files. These are disposable planning experiments; full empty/registered/builtin/error/alias/retirement/C-descriptor qualification remains mandatory.

No upstream repository change or new service is necessary. If production startup/fallback/error qualification fails, stop and resolve the native boundary rather than weakening isolation. See05 for exact ownership, bounds, cleanup and proposed work;02 maps all request criteria and checks. Both final gauntlet phases restart on the revised implementation. Correctness approval and complete maintainability, all required gates, verified commits/pushes and then merge/main push are already authorized. No additional product approval is pending.

## Documents and completion

- [01 — Native executor and authority](01-native-execution.md): shared integration and durable boundaries, largely implemented at307940e.
- [02 — Qualification](02-qualification.md): original acceptance mapping plus05's current model/descriptor matrix.
- [03 — Public contract and recovery](03-public-contract.md): discovery, privacy and recovery.
- [04 — Execution handoff](04-execution-handoff.md): remaining ordered work and completion conditions.
- [05 — Model policy](05-model-policy.md): current normative model/descriptor specification.

Full independent proposal/refinement/probe artifacts are outside git under ~/.codex/artifacts/crew-trusted-codex-01a22df7. research/evidence-index.md identifies historical and current snapshots. Preserve unrelated untracked typescript-pi-ag-ui plans in the original checkout. The managed worktree is /home/punk1290/.codex/worktrees/trusted-codex/crew; original checkout and other jobs are not task scratch space.
