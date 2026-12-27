The selected design fits the goal, but needs four corrections before implementation. The requested worker file was absent. I followed the implementation-plan review guidance; all five numbered files match the supplied hashes. No edits, other reports, live services, or secrets were accessed.

Requirement-to-check coverage:

| Requirement | Plan coverage and acceptance |
|---|---|
| Enter keys and enable models | 01–03; secure entry → readiness → member creation → reply |
| Secure device storage and transmission | 03; transient memory, journal bypass, HTTPS, refused redirects, lifecycle sentinel checks |
| Secure server storage; exclude logs, receipts, client backups and git | 01 and 04; authenticated encryption, separate installation key, leak scans and restore tests |
| All existing hosted providers | 02; five API-key branches match `accounts.ts` and `loadLiveProfiles`; operator subscription configuration remains |
| Preserve external providers and image members | 02–04; independent picker sources, creation/use and outage coexistence checks |
| Subscription UI deferred | 00 and 03; follow-up after merge, reusing secure settings transport |
| No users, compatibility requirement or flags | 00 application context; direct implementation |
| Small live Spark calls; protect phone installation | 04; isolated services, bounded calls, metadata-only evidence |
| No hardware hardcoding, upstream merge or new backend repository | 00; explicit exclusions |

1. **Blocking — specify the credential-resolution and process contract.**
   [02-runtime.md:15](.agents/plans/provider-api-keys/02-runtime.md:15) requires pinned revisions and secret confinement but leaves their cross-process interface undefined. [supervisor-host.ts:201](src/service/supervisor-host.ts:201) forks with inherited environment; [supervisor-runner.ts:48](src/service/supervisor-runner.ts:48) opens a database connection and imports the entire profile module before selecting one member. Merely adding a dynamic loader could resolve every owner’s credentials inside an SDK runner or require installation-key access there. Specify the controller, trusted resolver and runner responsibilities, their authenticated interface, and the exact owner/profile/revision launch descriptor. Define environment allowlisting at each process boundary and when decrypted material becomes available. Acceptance must demonstrate one runner receives only its selected credential, cannot resolve another slot, and rejects a revision invalidated between admission and launch.

2. **Blocking — complete mutation and reconciliation semantics.**
   [01-settings.md:3](.agents/plans/provider-api-keys/01-settings.md:3) declares list, PUT and DELETE routes, while line 7 and Apple require operation-ID lookup without defining its endpoint or response. DELETE’s revision and operation-ID transport are also unspecified; [device-api.ts:74](src/service/device-api.ts:74) currently reads bodies only for POST/PUT. A slot-row lock cannot serialize two first-time writes when no row exists. Failure modes include unreconcilable saves, stale disconnects and conflicting initial writes. Define the lookup contract, receipt retention and unknown-operation outcome, DELETE concurrency fields, and slot initialization/locking strategy. Check lost acknowledgements, duplicate operations, simultaneous initial saves and DELETE racing replacement through real HTTP requests.

3. **Blocking — make paid-probe consent executable.**
   [02-runtime.md:19](.agents/plans/provider-api-keys/02-runtime.md:19) requires explicit consent when readiness needs inference, but [03-apple.md:3](.agents/plans/provider-api-keys/03-apple.md:3) provides only save/replace/disconnect, and the settings contract has no consent or probe operation. An implementer must either spend automatically or leave those providers permanently checking. Declare each template’s validation method and bounded cost policy. Add a consent action bound to the current revision with durable duplicate suppression. Verify save alone cannot trigger paid inference, repeated consent cannot duplicate a probe, and restart cannot replay an uncertain paid request.

4. **Blocking — define account identity across replacement.**
   [02-runtime.md:13](.agents/plans/provider-api-keys/02-runtime.md:13) distinguishes account changes from same-account rotation without explaining how the app declares, or the server establishes, that distinction. Existing [accounts.ts:13](src/service/accounts.ts:13) uses operator labels; [deployment.ts:135](src/service/deployment.ts:135) binds registration to their digest. Blind replacement could resume existing conversations under another billing account. Specify identity provenance and replacement behavior. Where identity cannot be established, require an explicit new binding. Test that account changes cannot inherit old member/session state.

5. **Improvement — anchor recovery work to actual hooks.**
   The restore policy is sound, but name the changes in [recovery.ts:54](src/service/recovery.ts:54) and [reference-capture.ts:198](src/service/reference-capture.ts:198). Define when slots and leases are cleared relative to reopening admissions, and check that configuration capture excludes the installation key. This makes the proposed restore gate implementable and prevents restored credentials becoming usable before re-entry.
