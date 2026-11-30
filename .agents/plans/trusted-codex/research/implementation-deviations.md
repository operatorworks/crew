# Implementation evidence and model qualification

The reviewed plan required strict native catalog qualification before advertising support. The default documented Crew profile uses gpt-5.4, and its empty/nonempty catalogs, arbitrary application names, restore, and forced built-in refusals pass against actual Codex 0.169.0.

An additional model-specific test found the premise "native feature settings suppress every built-in for every model" false:

- gpt-6.1-sol exposed functions.exec/wait, clock.sleep, and collaboration tools despite the adapter's empty built-in list and ordinary feature pins. The actual bundled model metadata declares tool_mode=code_mode_only.
- Recognized strict native settings agents.enabled=false, features.sleep_tool=false, features.code_mode_host=false and features.code_mode={enabled=false} remove collaboration/clock, but code-mode-only functions.exec/wait remain.
- gpt-5.5 exposed native apply_patch despite the restricted catalog. It is not qualified either.
- Native strict startup validation rejects invented tool_mode, model_tool_mode and tool_registry config overrides. Do not add unsupported settings, alter model metadata, silently change the requested model, or filter model requests after native execution.

The working implementation therefore enforces an explicit shared qualified-model schema containing gpt-5.4 only. Public capability metadata lists models and modelPolicy=qualified-models-only. Both the native application entrypoint and runTrustedRequest refuse any other model before native/credential dispatch and before claiming queued work. This preserves the request's isolation requirement and the current documented profile, without changing ordinary member behavior. Adding a model requires qualifying it with the locked runtime; model aliases and unknown future models fail closed.

A user clarification is pending: whether qualified gpt-5.4 support is sufficient, or newer-model support is required before merge. Do not mark the hub request fulfilled or merge while that required product choice is unanswered. Implementation, tests, draft publication and technical review can continue independently. If newer models are required, expand the native runtime/adapter work rather than weaken catalog assertions.

The original plan and its three-seat review packet remain an immutable planning snapshot. This file records new implementation evidence; it does not claim the original reviewers saw these later experiments. The review gauntlet must include the final qualification policy and accurate scope.

Qualification also disables native API-key model discovery and refuses an ambient models_cache.json on the trusted lane. This prevents persisted model metadata from changing tool policy on restoration. The final build and all 54 trusted tests passed after this addition, including poisoned-cache refusal. Ordinary member behavior is unchanged.
