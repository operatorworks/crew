# Z-Image Turbo on the Spark

A paired iPhone submits a prompt to Crew, can disconnect during inference, and can reopen the completed image. Crew owns authorization, durable requests and results. Switchboard translates one model-specific request into a fixed ComfyUI graph on the Spark. Ship directly from main in each repository. There are no active users, compatibility shims or feature flags.

## Existing boundaries

* Switchboard at b13f1fb defines registration/open/close and typed Outcome in src/core/contracts.ts, capability availability in src/core/capabilities.ts and agent discovery, turns and image input in src/core/host-adapter.ts and src/core/image-input.ts. Concrete providers live under adapters/{pi,pi-host,claude,claude-host,codex,cursor} and src/adapters/{codex,opencode}. Model IDs for text runtimes pass through src/core/model-input.ts. The root src/index.ts and package.json subpath exports define the consumer surface. Voice already has a separate domain under src/voice. A host turn accepting pictures does not return generated pictures.
* Crew at 260312a0 installs the retained Switchboard archive at 55e04a1 via package.json, package-lock.json and vendor/switchboard/switchboard.json. For example src/service/cursor-turn.ts uses a provider-specific text runtime. src/service/native-agents.ts and packages/client/src/models.ts concern native agents and model selection. Keep image generation independent of conversation turns and coding-job admission.
* src/service/gateway.ts is the HTTP entry point. src/service/job-api.ts, packages/client/src/jobs.ts and packages/client/src/contract.ts show the API and client pattern. src/service/job-broker-artifacts.ts handles coding artifacts. The SwiftUI CrewArtifactView currently switches over diff, test, log, summary and recovery records. A generated PNG needs a binary read with independent size, ownership and retention rules.
* apps/apple/iOS/CrewIOSApp.swift starts the iOS client. apps/apple/Shared/CrewApplication.swift and CrewKit/Sources/CrewViews/CrewRootView.swift under apps/apple supply the shared UI. CrewKit/Sources/CrewCore/{NativeREST,LiveRESTTransport,KeychainCredentialVault}.swift connect the paired client. scripts/generate-openapi.mjs emits packages/client/openapi.json and scripts/generate-apple-client updates CrewAPI. Extend those sources before regenerating clients.

## Implementation sequence and gates

### 1. Qualify the runtime and model set

Use a pinned native ComfyUI revision with its matching Z-Image Turbo template, in a dedicated unprivileged ARM64 CUDA environment on the Spark. The three safetensors match its independent diffusion, encoder and VAE loaders. A Diffusers pipeline would need different configuration, tokenizer assets and a verified mapping for the replacement encoder. Record the Comfy revision, template digest, CUDA/Torch build and package lock after a GB10 CUDA allocation and BF16 operation succeed. Leave the existing vLLM installation intact. No system package installation.

Resolve ZIMAGE_MODEL_ROOT at service startup. Point it at a durable, read-only mount of the verified set. If staging disappears, obtain the verified storage mount before startup. Never use staging as a service output, dependency cache or permanent deployment location. Generate private extra_model_paths.yaml mapping text_encoders, diffusion_models and vae to the three parent directories below that root. Fail readiness on a missing file or SHA-256 mismatch. The local research manifest records Apache-2.0 for these files. Retain the source notices and revision manifest with the deployment.

| Loader | Filename | Bytes | Expected SHA-256 |
|---|---|---:|---|
| CLIPLoader, lumina2 | qwen3_4b_heretic_zimage_v2.safetensors | 8044982048 | 7c112599011a0e4290d451745833bb7103c757466dec3daf431a490ed2dfbe80 |
| UNETLoader | z_image_turbo_bf16.safetensors | 12309866400 | 2407613050b809ffdff18a4ac99af83ea6b95443ecebdf80e064a79c825574a6 |
| VAELoader | ae.safetensors | 335304388 | afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38 |

Encoder revision 3acd7e93e3d928a32f77fd8434a477c0de6bd69f. Diffusion and VAE revision 6fc90a3b1b653e935a0d175e260736de25b84df5. Planning inspection found all three sizes, system and default Python without Torch or Diffusers, Torch in a separate vLLM environment, and no identified running Comfy service. The inference gate remains outstanding.

Launch Comfy inside a private network namespace shared only with the image adapter worker, listening on loopback with no published port. Disable custom nodes and metadata embedding, use a private output directory and a read-only model mount. Keep all inference on the Spark. If Crew runs elsewhere, deploy the adapter worker on the Spark behind a tailnet-only TLS endpoint with a scoped service credential and restrictive ACL. Deny unauthenticated requests even on the tailnet. Only the authenticated Crew API is available to phones. Inject deployment values via private environment or mounted credential files.

Use one worker slot and one sample per request. GB10 shares system memory. Before enabling admission, measure idle MemAvailable, swap pressure, resident services and peak memory during cold and warm runs. Reserve the observed peak plus operator-set headroom. Coordinate an exclusive inference lease with other GPU workloads or use a reserved time window if they cannot share the lease. Defer when capacity is unavailable. Release loaded models after idle, verify memory recovery, bound wall time, and disable new admissions on repeated OOM. Never stop unrelated services to fit a generation.

### 2. Add a Switchboard image adapter

Add src/core/image-generation.ts and a dedicated package export for a Comfy adapter. Use AdapterRegistration and Outcome. Configure endpoint and credentials at open. Pin the model alias z-image-turbo-heretic-v2 to the verified manifest. Accept prompt (1–2048 trimmed characters), width and height (initially square 512 or 1024), optional unsigned 32-bit seed, and steps (1–8, default 8). Default to 512 square. Resolve a missing seed once at admission. Reject arbitrary URLs, file names, graphs and extra fields.

Export the native template in API format. Check /object_info for every required loader and sampler node, use the pinned template's sampling shift, scheduler, guidance and latent type, replace only validated inputs, decode via VAEDecode and save one PNG. Submit POST /prompt, persist prompt_id, poll /history/{prompt_id} with a deadline, detect execution errors, select only the expected SaveImage node and fetch its /view output through the configured origin. Reject redirects, unexpected subfolders, multiple results and oversized responses. Decode, strip ancillary metadata and re-encode a bounded PNG before returning bytes plus actual model revision set, dimensions, steps, seed, duration and digest. Clean private intermediate output after handoff or expiry.

Gate with a fixture server covering successful submission/read, malformed graphs/results, busy, timeout, lost acknowledgement, decoder and transport errors. Report unavailable separately from invalid input. Expose submission and polling separately so reconnecting a worker can reattach. Ship a package tarball and smoke-test the image subpath in a clean consumer.

### 3. Deliver an authenticated Crew resource

Update the vendored merged archive, checksums, pin, dependency and lockfile together. Add image routes alongside job-api in gateway.ts and matching schemas and methods in packages/client. Proposed POST /image-generations accepts the request above plus a client operation UUID, returns 202 with id and queued state. GET /image-generations lists the caller's recent requests. GET /image-generations/{id} returns queued, running, succeeded, failed or expired, metadata and an authenticated content route on success. GET /image-generations/{id}/content streams image/png with length, private/no-store and no redirects. Use existing paired-device auth on every route and persist the submitting principal. Reject cross-owner access.

Add a migration under src/service/sql for owner, operation UUID, normalized request, seed, attempt state, lease, provider ID, timestamps, expiry and result. Uniqueness on owner plus UUID makes identical retries return the original request and conflicting bodies return 409. Bound the waiting queue (four total, one outstanding per owner), return 429 with Retry-After when full. Worker claims one row atomically. Reattach using provider ID on restart. Mark an ambiguous submit failed for explicit user retry if reconciliation cannot establish the provider ID. Never replay it silently. For v1 keep the sanitized PNG (max 8 MiB) in a private PostgreSQL bytea result, commit bytes and success together, exclude bytes from status, audit and list queries. Expire bytes and prompts after 24 hours, keep a short-lived expiry tombstone and enforce deletion on owner removal. Emit timings and error codes without prompts, paths or credentials.

Gate with two paired principals, duplicate and conflicting UUIDs, overload, worker restart, ambiguous submission, interrupted download, expiry and binary hash equality. Regenerate OpenAPI and TS/Swift surfaces. Run npm ci --ignore-scripts && npm run check and the API, trusted and affected provider qualification scripts locally before any future push.

### 4. Prove real inference

During implementation, commit a small Switchboard proof CLI at scripts/qualify-z-image-live.mjs invoking the shipped adapter with the fixed model, explicit real endpoint, no synthetic fallback and a five-minute deadline. Run on the Spark after step 2. Save a receipt limited to model and runtime revisions, parameters, provider ID, wall time, peak memory and output digest. The commands below specify the CLI's acceptance interface. Use an operator-selected private evidence directory outside both repositories.

```sh
set -eu
umask 077
mkdir -p "${ZIMAGE_EVIDENCE_DIR:?}"
node scripts/qualify-z-image-live.mjs --prompt 'A red ceramic cup on a white table' \
  --width 512 --height 512 --seed 42 --steps 8 --output "$ZIMAGE_EVIDENCE_DIR/cup.png" \
  --receipt "$ZIMAGE_EVIDENCE_DIR/receipt.json"
python - "$ZIMAGE_EVIDENCE_DIR/cup.png" <<'PY'
import sys
from PIL import Image
with Image.open(sys.argv[1]) as im:
    assert im.format == "PNG" and im.size == (512, 512)
    im.verify()
with Image.open(sys.argv[1]) as im:
    im.load()
    assert any(lo < hi for lo, hi in im.convert("RGB").getextrema())
PY
sha256sum "$ZIMAGE_EVIDENCE_DIR/cup.png" > "$ZIMAGE_EVIDENCE_DIR/cup.sha256"
```

Visually inspect for the requested cup, compare hash to receipt, record pass/fail. Repeat once via the authenticated Crew create/status/content routes, check downloaded digest against that request's metadata and confirm queue and memory recover. Avoid a pixel-identical reproducibility requirement across CUDA builds. Keep both receipts private.

### 5. Ship the iOS path through TestFlight

Add Images navigation in CrewRootView, a prompt and size form with optional seed/steps, recent requests and a detail view. Generate a UUID before submission and retain it across network retries. Resume polling by ID after foregrounding, stop at a terminal state and show busy, expired or failed explicitly. Fetch completed bytes with the paired REST transport, enforce response size/dimensions before rendering, and keep the bearer out of URLs and image caches. Extend NativeRESTTests and apps/apple/Tests/UI/CrewJourneys.swift for submit, disconnect, relaunch, preview and denied reads.

Base feature work on main. PR #115 at 7223befe supplies release tooling independently. Integrate after that PR lands, or combine both reviewed heads on a temporary release integration branch if device qualification must precede merge. Record the exact combined commit. On the designated build Mac use Xcode 26.2 and XcodeGen 2.44.1. Run scripts/verify-apple macos, simulator journey and scripts/testflight-ios compile. From a clean checkout run scripts/check-apple-signing in an unlocked GUI session, configure CREW_APPLE_TEAM_ID, distribution signing/provisioning, unique CREW_BUILD_NUMBER and a matching App Store Connect app record. Use an authorized Xcode account or the script's three private ASC key variables. Run scripts/testflight-ios ipa and inspect archive identity/version. At release approval run scripts/testflight-ios upload, wait for processing, assign internal testers, then pair a physical iPhone over the approved route and complete one 512-square request. Record build number, commit, successful preview and redacted receipt. No model files or provider credentials enter the app bundle.
