# Evidence index

- [Request](request.md) preserves the user's planning scope and confirmed context.
- [Brief](brief.md) contains the ground truth sent to the proposal panel, with line-numbered source. The starting Git index and worktree were clean. The source revision is `9d6aea13f42ec101a850b5037344e893c977b6c0`.
- [Platform evidence](platform.md) records upstream pins, probe methods and observed results.
- [Decision](decision.md) compares the independent proposals and records the selection.
- [Refinement dispositions](refinement/dispositions.md) records each material response and resulting plan correction.

The requested review-panel doctor ran first using `env -u CLAUDE_CODE_OAUTH_TOKEN` and returned `complete: true` and `auth: subscription, status: ready` for each of Opus, Sol and Grok. The implementation-plan helper ran each panel with the same unset environment variable and `--sol-model gpt-6.2-sol`.

Each attempt contains the seat responses, metadata and combined manifest. The gzip packet preserves the original submitted bytes, including excerpt whitespace. Verify its recorded SHA-256 with `gzip -dc prompt.md.gz | sha256sum`. The human-readable brief and reports have trailing whitespace normalized. Raw transport logs can contain transient session identifiers and stay in a private artifact directory outside Git.

Private raw transport archive: `/home/box/.codex/artifacts/crew-pulumi-parity-2LWH0K`.

- [Proposal manifest](proposals/pass-1/manifest.json) records three completed seats.
- [First refinement manifest](refinement/pass-1/manifest.json) records completed Opus and Sol plus Grok timeout (exit 124 after 600 seconds).
- [Grok refinement retry manifest](refinement/grok-retry/manifest.json) records a successful end-turn from Grok after 1,035 seconds. It used the identical refinement packet and a 1,200-second timeout. No fallback seats were used.
