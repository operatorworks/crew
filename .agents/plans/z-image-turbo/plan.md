# Five local Spark models across Switchboard, Crew and iOS

A paired iPhone submits a prompt to Crew, can disconnect during inference, and can reopen the completed image. Crew owns authorization, durable requests and results. Switchboard routes typed requests to the selected local runner on the Spark. Ship directly from main in each repository. There are no active users, compatibility shims or feature flags.

## Existing boundaries

* Switchboard at b13f1fb defines registration/open/close and typed Outcome in src/core/contracts.ts, capability availability in src/core/capabilities.ts and agent discovery, turns and image input in src/core/host-adapter.ts and src/core/image-input.ts. Concrete providers live under adapters/{pi,pi-host,claude,claude-host,codex,cursor} and src/adapters/{codex,opencode}. Model IDs for text runtimes pass through src/core/model-input.ts. The root src/index.ts and package.json subpath exports define the consumer surface. Voice already has a separate domain under src/voice. A host turn accepting pictures does not return generated pictures.
* Crew at 260312a0 installs the retained Switchboard archive at 55e04a1 via package.json, package-lock.json and vendor/switchboard/switchboard.json. For example src/service/cursor-turn.ts uses a provider-specific text runtime. src/service/native-agents.ts and packages/client/src/models.ts concern native agents and model selection. Keep image generation independent of conversation turns and coding-job admission.
* src/service/gateway.ts is the HTTP entry point. src/service/job-api.ts, packages/client/src/jobs.ts and packages/client/src/contract.ts show the API and client pattern. src/service/job-broker-artifacts.ts handles coding artifacts. The SwiftUI CrewArtifactView currently switches over diff, test, log, summary and recovery records. A generated PNG needs a binary read with independent size, ownership and retention rules.
* apps/apple/iOS/CrewIOSApp.swift starts the iOS client. apps/apple/Shared/CrewApplication.swift and CrewKit/Sources/CrewViews/CrewRootView.swift under apps/apple supply the shared UI. CrewKit/Sources/CrewCore/{NativeREST,LiveRESTTransport,KeychainCredentialVault}.swift connect the paired client. scripts/generate-openapi.mjs emits packages/client/openapi.json and scripts/generate-apple-client updates CrewAPI. Extend those sources before regenerating clients.

## Implementation sequence and gates

### 1. Establish the registry and shared runtime supervisor

Switchboard owns the versioned registry and exports its sanitized capability descriptors for Crew discovery. Resolve each directory relative to OP_MODEL_ROOT supplied by the deployment. Compy alone restores verified runtime copies. Preserve the supplied internal layout. Archive completion alone does not make a model ready.

| ID | Relative directory | Runner and workload | License notes |
|---|---|---|---|
| qwen4-code | 01-qwen4-35b-a3b-uncensored-heretic-v3-gguf | llama.cpp chat, OS-Software Qwen4-35B-A3B Heretic v3, both UD-Q4_K_XL GGUF shards, 36.24 GB | Apache-2.0 |
| qwen-image-21 | 02-qwen-image-2.1-heretic | ComfyUI generation/edit, Qwen 2.1 DiT and VAE with pottokao vision-capable encoder, 32.44 GB | Qwen Research noncommercial image weights, Apache-2.0 encoder |
| z-image-turbo | 03-z-image-turbo-heretic-v2 | ComfyUI generation, Turbo BF16, FooFoo Heretic V2 encoder and ae VAE, 20.69 GB | Apache-2.0 |
| flux1-dev | 04-flux.1dev-abliteratedv2 | Offline Diffusers FluxPipeline generation, complete aoxo FP16 snapshot, 35.76 GB | FLUX.1 dev Non-Commercial |
| klein-4b | 05-flux2-klein-4b-heretic | ComfyUI generation/edit, FLUX.2 Klein 4B, DreamFast Heretic encoder and flux2 VAE, about 16.13 GB | Apache-2.0 |

Pin roles, relative filenames, source repositories/revisions, sizes and SHA-256 for every component including configs and tokenizers. Import the reviewed recommended.csv and recommended-05.csv rows and reconcile against Compy's verified inventories. Fill missing non-LFS digests from the verified archive manifest before enabling that entry. Reject path escapes, partial or mismatched sets independently. Record license notices without introducing a license gate.

Use one supervisor and an exclusive lease across all three runner types. Choose native Comfy templates for split image weights, Diffusers for the intact FLUX.1 snapshot to avoid conversion, and a pinned CUDA llama-server for sharded GGUF. Preserve both FLUX text encoders, tokenizers, transformer shards, scheduler and VAE. Disable remote downloads. Before switching models terminate only the owned child, verify headroom recovery, then launch the next child. Reconcile owned children after restart. Include KV cache and context limits in admission estimates on the 128 GB unified pool. Test concurrent chat/image contention and insufficient headroom.

#### Qualify the ComfyUI environment

Use a pinned native ComfyUI revision with its matching Z-Image Turbo template, in a dedicated unprivileged ARM64 CUDA environment on the Spark. The three safetensors match its independent diffusion, encoder and VAE loaders. A Diffusers pipeline would need different configuration, tokenizer assets and a verified mapping for the replacement encoder. Record the Comfy revision, template digest, CUDA/Torch build and package lock after a GB10 CUDA allocation and BF16 operation succeed. Leave the existing vLLM installation intact. No system package installation.

Resolve OP_MODEL_ROOT at service startup. Point it at the parent of the five verified runtime copies. If staging disappears, wait for Compy to verify the runtime copy. Never use staging as a service output, dependency cache or permanent deployment location. Generate private extra_model_paths.yaml mapping text_encoders, diffusion_models and vae to the three parent directories below that root. Fail readiness on a missing file or SHA-256 mismatch. The local research manifest records Apache-2.0 for these files. Retain the source notices and revision manifest with the deployment.

| Loader | Filename | Bytes | Expected SHA-256 |
|---|---|---:|---|
| CLIPLoader, lumina2 | qwen3_4b_heretic_zimage_v2.safetensors | 8044982048 | 7c112599011a0e4290d451745833bb7103c757466dec3daf431a490ed2dfbe80 |
| UNETLoader | z_image_turbo_bf16.safetensors | 12309866400 | 2407613050b809ffdff18a4ac99af83ea6b95443ecebdf80e064a79c825574a6 |
| VAELoader | ae.safetensors | 335304388 | afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38 |

Encoder revision 3acd7e93e3d928a32f77fd8434a477c0de6bd69f. Diffusion and VAE revision 6fc90a3b1b653e935a0d175e260736de25b84df5. Planning inspection found all three sizes, system and default Python without Torch or Diffusers, Torch in a separate vLLM environment, and no identified running Comfy service. The inference gate remains outstanding.

Launch Comfy inside a private network namespace shared only with the image adapter worker, listening on loopback with no published port. Disable custom nodes and metadata embedding, use a private output directory and a read-only model mount. Keep all inference on the Spark. If Crew runs elsewhere, deploy the adapter worker on the Spark behind a tailnet-only TLS endpoint with a scoped service credential and restrictive ACL. Deny unauthenticated requests even on the tailnet. Only the authenticated Crew API is available to phones. Inject deployment values via private environment or mounted credential files.

Use one worker slot and one sample per request. GB10 shares system memory. Before enabling admission, measure idle MemAvailable, swap pressure, resident services and peak memory during cold and warm runs. Reserve the observed peak plus operator-set headroom. Coordinate an exclusive inference lease with other GPU workloads or use a reserved time window if they cannot share the lease. Defer when capacity is unavailable. Release loaded models after idle, verify memory recovery, bound wall time, and disable new admissions on repeated OOM. Never stop unrelated services to fit a generation.

### 2. Add a Switchboard image adapter

Add src/core/image-generation.ts and a dedicated package export for a Comfy adapter. Use AdapterRegistration and Outcome. Configure endpoint and credentials at open. Resolve the model ID through the shared registry below. Accept prompt (1–2048 trimmed characters), width and height (initially square 512 or 1024), optional unsigned 32-bit seed, and steps (1–8, default 8). Default to 512 square. Resolve a missing seed once at admission. Reject arbitrary URLs, file names, graphs and extra fields.

Export the native template in API format. Check /object_info for every required loader and sampler node, use the pinned template's sampling shift, scheduler, guidance and latent type, replace only validated inputs, decode via VAEDecode and save one PNG. Submit POST /prompt, persist prompt_id, poll /history/{prompt_id} with a deadline, detect execution errors, select only the expected SaveImage node and fetch its /view output through the configured origin. Reject redirects, unexpected subfolders, multiple results and oversized responses. Decode, strip ancillary metadata and re-encode a bounded PNG before returning bytes plus actual model revision set, dimensions, steps, seed, duration and digest. Clean private intermediate output after handoff or expiry.

Gate with a fixture server covering successful submission/read, malformed graphs/results, busy, timeout, lost acknowledgement, decoder and transport errors. Report unavailable separately from invalid input. Expose submission and polling separately so reconnecting a worker can reattach. Ship a package tarball and smoke-test the image subpath in a clean consumer.

Extend the image contract with model ID and generate/edit operation. Apply each model's pinned dimensions, sampling bounds and defaults (the values above are Turbo's profile). Generation takes zero images. Edit takes an instruction and ordered image bytes, source first, then optional references. Count the source in the limit of ten for Qwen and four for Klein. Map Qwen's <image1>, <image2> indices to the supplied order and reject absent indices. Bind private sanitized uploads into vetted graph slots. Use TextEncodeQwenImage21 with the vision tower and enhancement disabled, and Klein's native reference conditioning. Clean temporary inputs after terminal state or timeout. Wrap offline FluxPipeline in the same submit/status/result contract. Fixture gates cover all slots, maximum and excess counts, order, unsupported edits and missing components.

For qwen4-code, load shard one with its sibling verified and qualify GGUF architecture, tokenizer and template on the pinned build. Register the model via Switchboard model-input and host discovery/turn contracts. Translate text turns to the private OpenAI-compatible chat completions endpoint. Map timeout, busy, cancellation and unavailable outcomes. Wire Crew model-catalog, provider identity and text-engine dispatch to that adapter using existing text-turn bounds, paired conversation authorization and transcript persistence. Inject scoped credentials at the service boundary. Test model selection, two-turn context, cancellation and unavailable runtime with fixtures. No cloud fallback.

### 3. Deliver an authenticated Crew resource

Update the vendored merged archive, checksums, pin, dependency and lockfile together. Add image routes alongside job-api in gateway.ts and matching schemas and methods in packages/client. Proposed POST /image-generations accepts the request above plus a client operation UUID, returns 202 with id and queued state. GET /image-generations lists the caller's recent requests. GET /image-generations/{id} returns queued, running, succeeded, failed or expired, metadata and an authenticated content route on success. GET /image-generations/{id}/content streams image/png with length, private/no-store and no redirects. Use existing paired-device auth on every route and persist the submitting principal. Reject cross-owner access.

Add a migration under src/service/sql for owner, operation UUID, normalized request, seed, attempt state, lease, provider ID, timestamps, expiry and result. Uniqueness on owner plus UUID makes identical retries return the original request and conflicting bodies return 409. Bound the waiting queue (four total, one outstanding per owner), return 429 with Retry-After when full. Worker claims one row atomically. Reattach using provider ID on restart. Mark an ambiguous submit failed for explicit user retry if reconciliation cannot establish the provider ID. Never replay it silently. For v1 keep the sanitized PNG (max 8 MiB) in a private PostgreSQL bytea result, commit bytes and success together, exclude bytes from status, audit and list queries. Expire bytes and prompts after 24 hours, keep a short-lived expiry tombstone and enforce deletion on owner removal. Emit timings and error codes without prompts, paths or credentials.

Gate with two paired principals, duplicate and conflicting UUIDs, overload, worker restart, ambiguous submission, interrupted download, expiry and binary hash equality. Regenerate OpenAPI and TS/Swift surfaces. Run npm ci --ignore-scripts && npm run check and the API, trusted and affected provider qualification scripts locally before any future push.

Add authenticated POST /image-inputs for PNG/JPEG uploads. Stream-limit each to 8 MiB, bound decoding at four megapixels and strip metadata. Return owner-scoped opaque IDs. Extend create with model, operation and ordered input IDs, authorize each under the submitting owner and pin atomically until terminal state. Include ordering in idempotency comparison. Cap combined inputs at 32 MiB. Expire unattached uploads after one hour and attached images with results. Test forged IDs, order, limits and expiry. Return model capabilities and readiness via authenticated discovery.

### 4. Implement and run the real Spark gates per model

Build shared contracts and durable routes with fixtures first. Then finish each model's runner and Crew path and execute its live command as soon as Compy confirms delivery. Prefer the order below, progressing another available set during delivery delays. Missing sets stay pending until exercised.

Implement this dedicated npm script in Crew outside normal test discovery. Require OP_SPARK_E2E exactly 1 before opening a socket or initializing CUDA. Exclude from default CI and check scripts. With private paired credentials, service endpoints, OP_MODEL_ROOT and a private evidence directory configured, run on the Spark during implementation through the actual authenticated Crew API, packaged Switchboard and real weights. A skipped or mocked run cannot satisfy a gate.

```sh
OP_SPARK_E2E=1 npm run test:spark-live -- --model z-image-turbo
OP_SPARK_E2E=1 npm run test:spark-live -- --model qwen4-code
OP_SPARK_E2E=1 npm run test:spark-live -- --model qwen-image-21
OP_SPARK_E2E=1 npm run test:spark-live -- --model flux1-dev
OP_SPARK_E2E=1 npm run test:spark-live -- --model klein-4b
```

Check discovery and actual loaded component identity. For chat request a Python add function at temperature zero and at most 96 output tokens. Read the persisted turn and check an AST for addition of its two arguments without executing output. For each image model generate one red cup, 512 square, batch one, seed 42, with 8 steps for Turbo/Qwen/FLUX.1 and 4 for Klein. For each editor also supply a red square on white and request blue, then supply two contrasting images and ask for the first shape in the second image's color. Use indexed Qwen instructions. Verify each result via authenticated poll and content read, PNG decode, dimensions, nonuniform pixels and matching digest. Review requested cup, preserved shape and changed color, and ordered reference composition against the fixtures. Cap each operation at ten minutes.

Save private per-case PNG or text result and JSON receipt with both commit IDs, model ID, manifest digest and verification status, loaded revisions, runtime/template version, ordered fixture hashes, parameters, correlated Crew/backend IDs, output digest, duration, peak memory, post-unload headroom and assertion/reviewer verdicts. Require every case, successful queue recovery and semantic review to pass. Return failure for timeout, mismatch or unmet assertions. Keep secrets, deployment addresses, identities and absolute paths out of committed files.

### 5. Ship the iOS path through TestFlight

Use authenticated capabilities for model selection and the existing text picker for code. Add PhotosPicker source/reference import with reorder, numbered previews and instruction entry for edit-capable models. Enforce count and byte limits, upload through paired REST and exercise a one-source and an ordered two-image edit in simulator.

Add Images navigation in CrewRootView, a prompt and size form with optional seed/steps, recent requests and a detail view. Generate a UUID before submission and retain it across network retries. Resume polling by ID after foregrounding, stop at a terminal state and show busy, expired or failed explicitly. Fetch completed bytes with the paired REST transport, enforce response size/dimensions before rendering, and keep the bearer out of URLs and image caches. Extend NativeRESTTests and apps/apple/Tests/UI/CrewJourneys.swift for submit, disconnect, relaunch, preview and denied reads.

Base feature work on main. PR #115 at 7223befe supplies release tooling independently. Integrate after that PR lands, or combine both reviewed heads on a temporary release integration branch if device qualification must precede merge. Record the exact combined commit. On the Lunus Mac use Xcode 26.2 and XcodeGen 2.44.1. Run scripts/verify-apple macos, simulator journey and scripts/testflight-ios compile. From a clean checkout run scripts/check-apple-signing in an unlocked GUI session, configure CREW_APPLE_TEAM_ID, distribution signing/provisioning, unique CREW_BUILD_NUMBER and a matching App Store Connect app record. Use an authorized Xcode account or the script's three private ASC key variables. Run scripts/testflight-ios ipa and inspect archive identity/version. At release approval run scripts/testflight-ios upload, wait for processing, assign internal testers, then pair a physical iPhone over the approved route and complete one 512-square request. Record build number, commit, successful preview and redacted receipt. No model files or provider credentials enter the app bundle.
