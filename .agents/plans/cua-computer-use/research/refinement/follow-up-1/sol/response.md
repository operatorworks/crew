| Requirement | Coverage | Assessment |
|---|---|---|
| `owner_input` origin and settlement | WP3 origin/SQL changes; WP4 settlement | Explicit identity, uniqueness and command/history settlement; no fabricated Pi IDs |
| Executor versus connection fencing | WP2 identity lifetimes; WP3 recovery | Separate durable executor and transport epochs; reconnect reconciles admitted work |
| SQL-controlled drain/activation/ack; Pause | WP3 control transitions | Transfer ordering is explicit; Pause/Resume needs the clarification below |
| Physical desktop identity and coverage | WP1 probe; WP2 exclusivity; WP3 cleanup | Qualification gate, desktop-wide exclusion and unfinished-attempt coverage specified |
| Typed results and uncertainty holds | WP4 results and hydration | Structured evidence preserved; existing uncertainty blocks further Pi execution |
| Trusted-parent hydration, budgets, image qualification | WP4; WP6 provider journey | Correct boundary, both admission stages and mandatory real-provider qualification specified |
| Executor-lifetime tombstones | WP3 cleanup | Lifetime retention, capacity refusal and explicit executor retirement covered |
| Shared previews and control priority | WP2 transport; WP4 media | Storage/chunk bounds covered; capture scheduling remains ambiguous |
| Native pending input and freshness | WP5 interaction contract | Monotonic freshness and draft preservation covered; pending completion criterion needs precision |
| Platforms, engine scope, native quality and verification | WP1, WP5–WP7 | Explicit scope and observable gates; planned checks are distinguished from completed evidence |

Three remaining findings:

1. **Blocking — Specify Pause/Resume fencing across the entire attempt inventory.**  
   **Location:** `03-durable-actions-and-control.md`, “Transfer control through a host drain barrier,” Pause paragraph and preceding Take Over protocol.  
   **Supporting gap:** Take Over explicitly fences unsent claims and installs a new epoch. Pause closes admission and drains admitted actions, but does not specify disposition of reserved, claimed or in-transit attempts, or the epoch installed on Resume.  
   **Implementing-agent failure mode:** Confirm Pause from the host’s admitted inventory, then reopen the same epoch on Resume. A previously claimed but delayed dispatch could subsequently execute.  
   **Smallest coherent correction:** Apply the SQL-controlled transition protocol to Pause/Resume explicitly: reconcile every pre-Pause attempt, retain existing uncertainty holds, persist the closed admission state, and activate a fresh agent epoch on Resume through commit/install/ack. All pre-Pause dispatches must remain rejected afterward.

2. **Improvement — Share the preview producer, not only its storage.**  
   **Location:** `02-computer-contracts-and-host-connection.md`, transport limits and viewer subscription paragraph.  
   **Supporting gap:** The plan bounds shared preview storage and each viewer’s request rate. It does not explicitly coalesce viewers into one desktop capture cadence. Control priority is specified between binary chunks, but not before starting another preview capture.  
   **Implementing-agent failure mode:** Multiple viewers each trigger captures, increasing Driver work and delaying control barriers despite bounded buffers.  
   **Smallest coherent correction:** Define one latest-only preview scheduler per desktop session, coalescing subscribers to the stated one-per-second cadence. Prioritize fence/drain/status/action work before starting the next preview capture; a stuck capture must leave control visibly pending.

3. **Improvement — Define when native pending input clears.**  
   **Location:** `05-native-computer-experience.md`, “Keep at most one journaled owner-input command awaiting a receipt”; align with WP3 owner settlement.  
   **Supporting gap:** “A receipt” does not distinguish command acceptance from terminal operation settlement.  
   **Implementing-agent failure mode:** Clear the pending slot on an initial acknowledgment and allow another Send while the first operation remains unresolved.  
   **Smallest coherent correction:** Keep the slot occupied through terminal settlement. Pending and unknown receipts retain the original intent and disable further desktop input; reconnect only reconciles it. Restore a refused draft once, and require explicit Send for a new intent.
