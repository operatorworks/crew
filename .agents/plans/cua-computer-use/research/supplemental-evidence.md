# Supplemental evidence verified after proposal launch

No user constraint or selection criterion changed. These observations make the draft more precise and must be supplied to constructive refinement and recovered Opus.

- The exact release fb3fb6b9a05ac64c9a3775e226814aab2718a0c9 has manifest contract_version 0.9.0, experimental=true and TypeScript package version 0.73.7. Source/registry availability is established; runtime compatibility remains WP1 qualification.
- Installed Pi SDK provider catalog node_modules/@earendil-works/pi-ai/dist/providers/data/opencode-go.json: glm-5.3 input=[text]; glm-5.3-flash input=[text,image], image limits maxWidth/maxHeight=2000, maxBytes=4718592, jpegQuality=80. Treat node_modules as corroboration; WP1 must reproduce from committed lock in a fresh install. No provider request or runtime test ran.
- src/service/job-native-results.ts:10 sets nativeResultBytes=4096 and projects text-only tool results; saveNativeResult/readNativeResult compare durable identities and digests. src/service/job-coding-results.ts:63–91 settles saved results into checkpoints. Both need explicit computer result integration, beyond changing pi-coding-state.ts.
- scripts/check-deskhand-boundary-imports.mjs enforces MANY non-Deskhand runtime/broker boundaries. Rename it and remove only Deskhand rules. Do not delete the whole checker.
- tests/service/pi-coding-context.test.ts does not exist. tests/service/job-context-budget.test.ts and tests/service/pi-coding.test.ts exist. Correct test references in final documents.
- node is not currently on this shell PATH. No npm, SwiftUI, Cua driver, Linux desktop or macOS runtime test ran during planning. Python/shell/source probes only.

```json
{
  "catalog_sha256": "2e8f20182913cec36586a84ea6392f998e4f5897e1a824a36b3ea8a943d21639",
  "models": [
    {
      "id": "glm-5.3",
      "input": [
        "text"
      ],
      "api": "openai-completions",
      "contextWindow": 1000000,
      "inputLimits": null
    },
    {
      "id": "glm-5.3-flash",
      "input": [
        "text",
        "image"
      ],
      "api": "openai-completions",
      "contextWindow": 1000000,
      "inputLimits": {
        "images": {
          "resize": {
            "maxWidth": 2000,
            "maxHeight": 2000,
            "maxBytes": 4718592,
            "jpegQuality": 80
          }
        }
      }
    }
  ]
}
```
