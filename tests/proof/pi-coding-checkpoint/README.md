# Pi checkpoint boundary proof

Run from the repository root after fixture setup, using Node 24.22.3:

```sh
	node node_modules/typescript/bin/tsc --noEmit --strict --module nodenext --moduleResolution nodenext --target es2023 --allowImportingTsExtensions --skipLibCheck tests/proof/pi-coding-checkpoint/contract.mts tests/proof/pi-coding-checkpoint/probe.mts
	node tests/proof/pi-coding-checkpoint/run.mjs
```

The runner checks the installed Pi package versions, records their hashes, and
creates a private temporary artifact directory. Its JSON output includes the
directory, source hashes, and results. No provider credential is loaded. Model
responses come from the installed SDK's offline provider.

Each of three scenarios uses six fresh processes: propose a two-call batch,
settle its first host result, reload at a safe boundary, settle its remainder,
repeat that settlement, and continue the model. The scenarios cover Pause,
an owner question, and verbatim owner steering. The continuation receives the
original native call IDs and actual fixture host results. SDK acknowledgement
results are excluded from the authoritative checkpoint and restored history.

SDK tools acknowledge proposals without performing effects. The host settles
each proposal outside the SDK. An unresolved batch cannot continue the model.
A repeated settlement preserves an existing result. Owner steering can
supersede an undispatched proposal but cannot replace a settled result. The
fixture rejects duplicate IDs, missing results, acknowledgement injection, and
misclassified results.

This proves a segment shape against Pi 1.5.2. It does not implement the SQL
operation journal, repository tools, crash reconciliation for real effects, or
the coding runtime. Those remain separate acceptance gates. Its two-call
schema and 4 MiB fixture checkpoint limit are not production limits.
