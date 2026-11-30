# Current scope supersedes the interim qualification below

The user explicitly rejected5.4-only support: remove5.4 and prefer the same configured Codex models as ~/git/switchboard (target6.2–5.6). No further model-scope approval is pending. Existing307940e implementation and its interrupted correctness approval round are superseded for this constraint; no merge or fulfillment may use them as completion evidence. The earlier safety corrections remain valid.

The current public Switchboard host adapter accepts an operator-configured model string, rather than an engine-owned model enum. Its old SDK wrapper6.1-sol restriction is not the adopted host seam. New native probes use documented startup model_catalog_json, retaining bundled metadata except tool_mode=direct, apply_patch_tool_type=null and experimental_supported_tools=[] in the private trusted catalog. Actual5.6,6.1,6.2 and other native catalog model profiles complete registered calls, restore and refuse forced native exec. This is planning evidence, not a completed production loader or exhaustive qualification. Pinned native source confirms those model metadata fields drive forced native tool registration; ordinary feature settings do not override them.

Selection is reopened with all three subscription CLI proposals, followed by constructive refinement. Artifacts are under the local evidence archive model-scope-replan directory. Proposed work covers bounded offline catalog loading, immutable native policy bytes/checkpoint binding and tamper refusal, configured-model capability semantics, explicit5.4 retirement and updated defaults/fixtures. Final gauntlet phases restart on the revised implementation.

# Historical interim evidence (superseded model scope)

# Implementation evidence and model qualification

The reviewed plan required strict native catalog qualification before advertising support. The default documented Crew profile uses gpt-5.4, and its empty/nonempty catalogs, arbitrary application names, restore, and forced built-in refusals pass against actual Codex 0.169.0.

An additional model-specific test found the premise "native feature settings suppress every built-in for every model" false:

- gpt-6.1-sol exposed functions.exec/wait, clock.sleep, and collaboration tools despite the adapter's empty built-in list and ordinary feature pins. The actual bundled model metadata declares tool_mode=code_mode_only.
- Recognized strict native settings agents.enabled=false, features.sleep_tool=false, features.code_mode_host=false and features.code_mode={enabled=false} remove collaboration/clock, but code-mode-only functions.exec/wait remain.
- gpt-5.5 exposed native apply_patch despite the restricted catalog. It is not qualified either.
- Native strict startup validation rejects invented tool_mode, model_tool_mode and tool_registry config overrides. Do not add unsupported settings, alter model metadata, silently change the requested model, or filter model requests after native execution.

The working implementation therefore enforces an explicit shared qualified-model schema containing gpt-5.4 only. Public capability metadata lists models and modelPolicy=qualified-models-only. Both the native application entrypoint and runTrustedRequest refuse any other model before native/credential dispatch and before claiming queued work. This preserves the request's isolation requirement and the current documented profile, without changing ordinary member behavior. Adding a model requires qualifying it with the locked runtime; model aliases and unknown future models fail closed.

Historical clarification (now answered as described above): whether qualified gpt-5.4 support is sufficient, or newer-model support is required before merge. The user required the broader model scope. Implementation, tests, draft publication and technical review can continue independently. If newer models are required, expand the native runtime/adapter work rather than weaken catalog assertions.

The original plan and its three-seat review packet remain an immutable planning snapshot. This file records new implementation evidence; it does not claim the original reviewers saw these later experiments. The review gauntlet must include the final qualification policy and accurate scope.

Qualification also disables native API-key model discovery and refuses an ambient models_cache.json on the trusted lane. This prevents persisted model metadata from changing tool policy on restoration. The final build and all 54 trusted tests passed after this addition, including poisoned-cache refusal. Ordinary member behavior is unchanged.


## Verified review corrections

The first correctness review produced executable reproductions for null inner checkpoint state, model mutation during asynchronous profile setup, property-order-only capability digests, wrong-member claim admission, batch release revocation, and rollout growth during fingerprint capture. The implementation rejects null Codex state, snapshots the qualified profile, canonicalizes new Codex capability digests, validates worker identity inside the claim transaction, and rechecks release authority for the completed batch. Existing Pi/Claude checkpoint hashing stays unchanged.

The history-growth fault probe appends a benign native record during the adapter's prefix fingerprint read in a disposable copy of the locked dependency. Before correction, a returned checkpoint failed immediately on restore. Trusted Codex now stops the original writer and uses the public adapter's stable expected-history resume check before returning the checkpoint. This opens a verification adapter without a model turn; it makes no additional model requests. A mismatch refuses before Crew commits output/checkpoint. No private dependency imports or second protocol implementation are introduced.

A subscription-resolver round trip and restore passed against the scoped local native route, with no model cache and no credential in retained payloads. This route supplies credentials through the host adapter's custom provider; it does not import a native ChatGPT login home. The final seven-setting model probe still reports empty catalogs for gpt-5.4 and native tools for gpt-5.5/gpt-6.1-sol.

Public capability parsing now follows existing versioned-discovery conventions for unknown versions and additive Codex metadata, while refusing false version-1 delivery guarantees. Stale member/usage statements and idle recovery guidance are corrected. The original source-text memory assertion failed CI after the lane refactor; its behavior is now checked through the actual native member instructions rather than a source spelling match.
