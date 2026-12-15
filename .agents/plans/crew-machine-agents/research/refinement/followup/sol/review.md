# Redacted full focused follow-up

Read the brief and all six numbered plans; checked current source at `260312a0877e60288a7fbb6781dcdb1a3dbf2cd9`. No files changed or excluded reports read.

Coverage confirmed across the revised job/schema, authorization, machine evidence, CAS/replay, outcome, adapter, long-recipe, worker/drain, callback/read, local/live, fleet and Apple boundaries. The existing-job plus outbound-agent architecture remains viable.

**One remaining blocking finding: receipt conversion leaves immutable evidence undefined.**

- **Location:** `01-contracts-and-authority.md:36`.
- **Evidence:** `src/service/job-publication.ts:38–61` embeds receipts and validates their canonical digest. Migration 077 seals repository-binding records; migration 117 validates workflow grants against the entire command-receipt digest. Migration 116 also derives publication-consent digests from that receipt. A read-only check confirmed that adding a discriminator changes the receipt digest while preserving `payloadDigest`.
- **Failure mode:** Rewriting command receipts alone leaves embedded receipts and retained digest references inconsistent. The two named command-table trigger exceptions do not address those dependent records. Coding publication or recovery evidence can become unreadable or fail validation after conversion.
- **Smallest correction:** Specify a stable, strict device-evidence receipt projection for embedded proof parsing, equality and hashing, while public/stored API receipts gain the discriminator. Explicitly apply that projection to the listed TS/SQL readers and verify retained evidence digests in the already-required seeded migration test.

No other material findings. Actual wrapper/bypass qualification, crash/cleanup proofs, intended-installation acceptance, fleet receipts, Linux Swift generation and the earlier real-Mac consumer build remain **implementation acceptance gates already specified**, separate from later Mac-agent lifecycle/signing/native checks.
