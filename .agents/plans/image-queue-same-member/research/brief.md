# Request and evidence

Plan same-member queueing on clean main da87ccc8 and inspect batch a4d81ad3 without changing it. The phone rejects a second generation while the first runs. No active users, compatibility or flags. No implementation, GPU, deployment, PR, branch integration, Grok CLI or opencode.

Trace src/service/member-images.ts:126, src/service/sql/153-member-images.sql:107, src/service/image-dispatcher.ts:43, CrewImagesView.swift and the batch branch equivalents. Check atomic admission, bounded four-slot requests, dispatch recovery, iOS submission and both pending migration 154s. Use fake sources for future tests.
