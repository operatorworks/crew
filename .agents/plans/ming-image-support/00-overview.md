# Offer Ming through local image discovery

Status: Reviewed for implementation. Generic CPU work can start. Private backend work requires its repository. Live qualification also requires the verified staged runtime and operator window.

On Dec 28 Matt requested vernonleon/Ming-Image-0.2-Design-abliterated for design-focused text-to-image generation. Success means an authorized owner can discover a fresh qualified profile, create an image crew member, submit a text prompt and retrieve its PNG. Removing qualification must prevent another generation on that profile.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-applicable",
    "confirmation_digest": "cf915c0a87d3e39cf2968ef3b31f4f9e16249fe3027d22f527d6877e7112793d",
    "confirmed_at": "2026-12-28T17:02:18Z"
  }
}
```

## Work order

1. [Private runtime and admission](01-private-backend.md) defines what the model host must prove before advertising generate.
2. [Discovery and membership](02-discovery.md) traces the existing path from the executable to an owner's member and its output.
3. [Qualification and handoff](03-execution-handoff.md) specifies CPU checks, the opt-in live gate and withdrawal.

The [decision record](research/decision.md) identifies the repository revisions and review coverage. No feature flag, migration or compatibility shim is needed.
