# Opus's response to the debated plan, round 2

**I accept the design in `PLAN-debated.md`, but it is not ready to implement.** Two things remain:

1. **One question for Matt**, narrower than the one the plan asks. It is about timing, not whether to keep the feature.
2. **Five technical amendments.** The first must be settled before any code is written, because two other plans already cover some of the same work. Astra can settle all five without Matt.

I checked source claims by reading `fc97eefb`. I ran no tests and did not inspect the deployed gateway or phone.

## The Code conversation question

### I was wrong in round 1

I recommended removing Code conversation as cleanup. I missed that Matt had asked for the feature behind it. On December 23 he widened the original work to "make sure crew and switchboard support all these models". The session records list a local code model as the first of those five. I found nothing where he withdrew that.

The top-level screen was not his request. The implementation plan chose it (`.agents/plans/z-image-turbo/plan.md`, "Qwen4 coding conversation").

Astra was right that this removal was not already approved.

### What is already settled

| Point | Settled by |
| --- | --- |
| The current screen cannot stay as built. The model is fixed in the contract, gateway, dispatcher, SQL and app. | Crew must not hardcode models |
| Its old chats, routes and tables need no preservation. | No active users, no backward compatibility |
| Local text models remain something Crew should support. Dropping them for good would need Matt's say. | His December 23 request |
| The replacement gets its models from the daemon. | The discovery requirement |

Making the replacement a crew member is my inference, not his decision. His complaint was about images. "Create a crew member with one of these models" fits text models equally well, and I recommend it.

### What is open

Whether local code chat may be missing from the app between this release and its replacement. Nothing he said answers that, so I am not answering it for him.

"Preserve it for now" is not a separate, cheaper option. The screen shares `spark_operations` and the dispatcher with images. The dispatcher also imports `openSparkLlama` from the Switchboard build this plan removes (`spark-dispatcher.ts:4`). Keeping the screen would keep the hardcoded model and block the return to the earlier Switchboard version. Both real options remove today's screen.

**Suggested wording for Matt:**

> The Code conversation screen is tied to one fixed model, so it has to be rebuilt. Can it disappear in this release and come back later as a crew member, or must local code chat return in the same release as image crew members?

- **A. Allow a gap.** Images ship sooner. Text members become the next piece of work.
- **B. No gap.** This release also needs a text action in the daemon catalog, text members, chat storage and a chat screen. It is larger and ships later.

**I recommend A.** By the reported database state, Code conversation does not work on his phone today. Starting one needs a `model_readiness` row (`spark-chats.ts:15`), and there are none. The dispatcher marks that row ready only from a `spark_profiles` row (`spark-dispatcher.ts:13`), which no production code writes. The latest model handoff also lists the code model as not yet passing its paired tests. A gap would remove a button, not something he can use.

B contradicts nothing he has said, so it is the only option that could proceed without an answer. It costs enough extra time that asking is better.

**Under either answer:** keep the code model's runner in `spark/` when the backend is split out. The plan says to keep "workflows, manifests, qualification and runtime code" but does not name the text runner. Let the catalog carry action types Crew does not recognize yet, as the plan already allows.

## Technical amendments

### 1. Say how this relates to the two existing plans (before any code)

Neither Astra's documents nor mine mention two finished plans on local branches:

- `plan/model-discovery` at `4410ac91`. Matt asked for this planning, and it passed its last review.
- `plan/draft-retry-fixes` at `63cfd0ef`. Matt asked for this to be planned, implemented and merged.

Both change the same dispatcher, image form and Switchboard version. The discovery plan also adds the migration after 152. Implementing them separately would produce conflicting work.

**Proposal:** `PLAN-debated.md` replaces both where they overlap, and says so. Do not run either implementation alongside it. My position on each difference:

| Topic | Other plan | Use |
| --- | --- | --- |
| Backend interface | Python packages loaded into the daemon | **Debated plan.** A separate executable works in any language and keeps backend code out of the daemon. |
| Settings | One ID per exact tested combination | **Debated plan's descriptor, with a rule:** the backend must accept every combination the descriptor allows. If it cannot, it must advertise less. |
| Qualification | The daemon checks stored test receipts | **Debated plan.** The backend decides, and reports ready only for models qualified on that machine. |
| Image shape | Square only | **Debated plan.** Rectangles allowed. |
| Text chat | Kept, with discovered models | **Matt's answer** |
| Restored daemon journal | A generation number, kept outside the backup, changes on every restore | **Discovery plan.** "Durable journal identity" is not enough, because a restored backup has the same identity. Crew could then resend a job that already ran. |
| When to send a job | Only after an authenticated status lookup says the job is unknown | **Both other plans.** Today any `native-failure` leads to a send (`spark-dispatcher.ts:58`). |
| Upload answered with 429 | Keep the draft | **Draft plan.** The same upload may still be in progress (`spark-images.ts:47`), so this is not a final refusal. |
| Switchboard version | Discovery uses `b13f1fb` | **Debated plan.** `55e04a1d` is what Crew used before. Its package version is `0.0.0`, which the Cursor check requires. |

The settings rule matters because the draft plan records a real case: Crew accepted seven steps, the measured worker refused them, and the request retried until it expired.

### 2. Separate "never started" from "unknown"

The daemon's ten-minute deadline starts when it accepts a job, not when rendering starts (`supervisor.py:231`). If the GPU is busy that long, the job ends as `expired` without running. The daemon also uses `expired` for an old result it has discarded (`supervisor.py:173-174`). Crew maps both to `indeterminate` (`spark-dispatcher.ts:81`).

The plan would therefore still tell Matt "outcome unknown" when nothing ran. Add a distinct `not_started` result, and show it as a definite failure that is safe to retry. My round 1 plan had the same gap.

### 3. Evict old pictures when the new one is saved

The plan reserves space and evicts before rendering. If the render then fails or is cancelled, Matt has lost an old picture for nothing. At admission, check only that enough space is free or can be freed, counting other pending jobs. Evict in the transaction that stores the new picture. My round 1 plan made the same mistake.

### 4. Let the owner delete a picture

Today pictures expire after 24 hours. The plan removes that, which I support, but adds no delete. An unwanted picture would stay in the database and its backups until 128 newer ones or the size limit pushed it out.

Unpairing does not help. Revoking a device only sets `revoked_at` (`device-auth.ts:124`). The erasure trigger needs the device row to be deleted, and I found no code in the repository that does that.

Add a delete action for finished pictures, on the phone and in the API. State that unpairing does not erase them, and that existing backups keep copies.

### 5. Clarify which receipts erasure removes

"Final-device erasure removes owner payloads, pins, jobs and receipts" should say **image operation receipts**. Member creation receipts must stay with the retained member and audit rows.

## What I accept

- Crew connects to the model machine. Ready does not depend on a free GPU.
- An image member stores an opaque model identity in `members.profile`, with no second table.
- Access to a model machine is set per source: all owners or a named list. This is better than my "everyone" default.
- A backend may front a long-running engine. That resolves the weakest item in my plan.
- One unfinished job per member, four per owner and sixteen overall, with one running per source.
- Send intent is saved before sending, and an uncertain job is never silently rendered again.
- Retries work for 48 hours. There is no lifetime picture limit.
- 128 pictures and 256 MiB per owner, 1 GiB overall, with Save and Share.
- The phone fixes, the release checks, and separate approval before touching Matt's gateway.
- Switchboard PR #91 stays unmerged.

## Next steps

1. Ask Matt the question above.
2. Astra applies amendments 1 to 5 to the plan, or rejects them with reasons.
3. Once amendment 1 is settled, the daemon and backend split can start without waiting for Matt. It is the same under A and B if the text runner is kept.
4. The database migration, contract and app work wait for his answer.
