# Design brief

Clean checkout da87ccc8c66d78db89512c2ed10e370e12bfa6a1. On the image member, one prompt yields four choices. Request another four or iterate from one. Recent images need short individual prompt-grounded summaries from a discovered abliterated Haiku-class model. No active users, compatibility, flags, global Images screen, external changes or live phone stack operations. Plan isolated Spark and Mac proof. CUDA OOM remediation belongs to plan/cuda-image-oom.

packages/client/src/images.ts:38 defines single-operation contracts. src/service/member-images.ts:126 reserves gallery space. src/service/image-dispatcher.ts:43 leases a single operation. src/service/sql/153-member-images.sql enforces one unfinished member operation and one claimed source. apps/apple/CrewKit/Sources/CrewViews/CrewImagesView.swift:232 submits from the member. tests/service/member-images.test.ts and npm run test:images cover this path.

Local inventory contains split Qwen4-35B-A3B-Uncensored-Heretic GGUF weights and Qwen Image 2.1, Z-Image Turbo, FLUX.1-dev and FLUX.2 Klein image assets in the abliterated collection. No abliterated Haiku-class model identified. Files establish neither a running endpoint nor qualification as a summarizer.
