# Four choices on the image member

Status: Blocked

Planning only. This feature spans the member API, database, source dispatcher, summary inference and Apple gallery. A prompt or repeat admits one quartet. The user can edit a specific retained candidate into a new quartet. Recent history must let a user identify an individual result by its thumbnail and prompt-grounded summary, even when siblings share dimensions.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-applicable",
    "confirmation_digest": "ad08ec02b8556da8626f2518d08a52b73d4272f17bd156f65820b3429e624934",
    "confirmed_at": "2026-12-28T16:15:00Z"
  }
}
```

## Work order

- [Batch contract and admission](01-batch-contract.md) moves member exclusivity to a batch while retaining one journaled execution per result.
- [Candidate summaries](02-candidate-summaries.md) qualifies a model through discovery and connects each summary to candidate-specific evidence.
- [Member gallery](03-member-gallery.md) presents progressive results, reroll and selected-image iteration inside the existing member.
- [Execution handoff](04-execution-handoff.md) defines service, Spark and Mac acceptance checks.
- [Decision record](research/decision.md) records selection and review coverage. [Inventory and source brief](research/brief.md) records the starting state.

A qualifying summarizer and live proof remain open. The integration owner must demonstrate a discovered model with verified provenance, class and supported inference before the summary feature ships. Batch work can proceed independently. No changes to Switchboard, the live phone stack or the separate CUDA fix are required by this plan.

Opus and Sol completed proposals and refinement. Grok was excluded by request. The reviewed packet SHA-256 is 208722b7d0821c3a00198959575987b7596bf202c256e32964fef67f1993ba73. [Refinement dispositions](research/refinement/dispositions.md) describe subsequent local corrections. The implementation-plan skill's standard three-seat Ready designation is unavailable under this review constraint.
