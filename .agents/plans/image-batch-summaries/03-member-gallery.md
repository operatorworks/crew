# Show choices inside the image member

Extend CrewImagesView and its existing submit/recover flow. Persist a request UUID before submission, recover the batch after reconnect and reconcile all four ordered slots by ID. Render four progressive tiles with thumbnail, short summary and accessible slot/status. Preserve dimensions and actionable errors as secondary information. Show a failed slot alongside completed siblings. Fetch bounded thumbnails lazily, scoped by owner/member, with a server-side resized representation or a bounded decode/cache path. Do not fetch the entire gallery at full resolution.

“Another four” starts a new group from the selected batch. “Iterate” on an available tile opens an edit prompt showing that tile and submits four descendants. Disable iteration with an explanation when the catalog lacks a compatible edit action or content has expired. Prevent double submission while admission is pending. Recent groups show newest first with stable slot order, summaries and thumbnails after relaunch. Verify VoiceOver, large text, narrow phone layout and member switching during polling. Keep navigation on the member throughout.

Update CrewCore/NativeREST.swift, NativeTransport.swift, NativeWire.swift, CrewWorkspace.swift under apps/apple/CrewKit/Sources for grouped decoding and durable request recovery. CrewWorkspace.ImageDraft must distinguish exact retry of a pending gesture from an intentional new batch.

Persist intent, parent batch and selected child in the per-member ImageDraft. After the draft is removed on acceptance, restore progress from authenticated member history.
