# Selection criteria

Choose by bounded atomic admission, preservation of source exclusivity and recovery, phone retry clarity, and smallest integration surface.

Opus proposed reusable per-member slots with partial uniqueness. Sol proposed counting requests and adding a shared queue ordinal. Both identified idempotency before capacity and separate waiting/execution deadlines. Choose Sol's existing-table approach with execution counts: request counting could quadruple the installation's pending renders, and slots duplicate the existing locked owner bound. Stored order with a stable tie-breaker meets the sequential phone case. A new queue ordinal would buy strict lock-acquisition ordering for overlapping calls, which this request does not require. Integrate after batch to avoid a redundant migration.
