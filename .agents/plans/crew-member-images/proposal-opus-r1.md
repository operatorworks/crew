# Image models belong to crew members: independent proposal (Opus, round 1)

Written from the crew source at `fc97eefb`, before reading any other file in this directory.
The deployed gateway and phone were not inspected. Statements about them come from the task brief and are marked as reported.

## 1. Product shape

Creating a crew member starts with choosing what it runs on. If the owner picks an image model, the result is a crew member that makes images. Opening that member shows the image controls and its own pictures.

- The top-level Images button goes away. So does the top-level Code conversation button, which is the same mistake with one fixed text model behind it.
- The create form has one model picker, grouped by what the models do. The kind of member follows from the model. There is no separate "engine" question.
- The image screen shows only controls that the member's model supports: sizes it offers, steps if it has steps, source images if it can edit.
- No model name, model count, or hardware name is compiled into the app or gateway.

## 2. Why Generate is unavailable

### What the source shows

1. The button requires `profile?.ready == true` (`apps/apple/CrewKit/Sources/CrewViews/CrewImagesView.swift:89`).
2. The gateway sets `ready` only when an unexpired `spark_profiles` row exists for the model (`src/service/spark-images.ts:92-97`). `sizes` comes from the same row, so no row also means an empty Size control.
3. **No production code writes `spark_profiles`.** The only inserts are in tests and `spark/live/recovery.mjs:94`. `spark/README.md` leaves the entry to an operator, by hand. Restore deletes the rows (`src/service/recovery.ts:70`).
4. The model picker is populated anyway, because the list is a constant in the vendored Switchboard package, filtered in `spark-images.ts`. The phone therefore offers models that no machine has ever reported.

So the missing rows explain the grey button, and the stopped dispatcher does not. **Starting the dispatcher would not have enabled Generate**, because it never creates a profile. A working deployment needs the hand-written row, the dispatcher, the proxy and the worker, and the screen reports none of that.

The missing `model_readiness` rows matter for something else. They gate coding agents and the code conversation. With none, Create agent on that gateway has nothing to select either. The new form must work when image models are the only models.

### The rows labelled 5 and 6

These are probably not options. Steps and Seed are `TextField`s whose only label is placeholder text, and a placeholder disappears once a value is typed. A 5 typed into Steps and a 6 typed into Seed would look exactly like this. This is an inference from the view code. Either way, both fields need permanent labels.

### Defects behind the button

These would appear as soon as Generate worked:

- **A refused request blocks the next one for up to an hour.** `CrewWorkspace.submitImage` saves a draft before sending and deletes it only on success. After any refusal the file stays, and a new request has a new ID, so it throws `conflict` until the draft is an hour old. Reopening the screen resends the same draft once.
- **About sixteen images a day, then nothing.** Admission refuses when an owner has 16 retained results (`q.owned>=16`), and results are retained for 24 hours.
- **Pictures disappear after 24 hours**, and the app has no Save or Share.
- **No cancel for images.** One pending request per owner, a ten-minute deadline and no cancel route mean one stuck request blocks everything.
- **"Running" is not true.** The dispatcher marks an operation `running` when it claims it, before the worker has been contacted.

## 3. How a crew member owns an image model

Use the existing `members` table. A separate identity table would split naming, audit and listing across two notions of a crew member.

- Add member engine `image`. `members.profile` holds an opaque catalog identity, `img-<sha256(source id, model id)>`, following the existing `go-<sha256>` convention.
- Do **not** add `image` to `engineSchema`. `traitsOf` treats everything that is not a text engine as native, so an image member would silently gain handoffs, memories, instructions and metered usage (`src/service/domain.ts:35-38`). Keep that enum for engines that run turns. Add `memberEngineSchema`, the same five plus `image`, only where a member row is read or written.
- Leave the `profiles` engine constraint alone. An image member has no turn profile.
- Reject conversations for image members in the database, with a trigger on `conversations`. `openWithin` inserts from `members` without looking at the engine, and both routines and handoffs end there. Also refuse at routine creation and handoff, where the error is useful. Coding jobs already require `engine='pi'`.
- Device creation accepts `pi` or `image`. The existing receipt and replay logic then covers lost replies unchanged.

The member binding is immutable today, and that stays. If the model disappears, the member and its pictures remain, with a plain explanation.

### Requests

`POST /v1/members/{memberId}/image-generations` with ID, operation, prompt and settings. **The body has no model.** The server resolves it from the member and copies source, model, revision and resolved settings into the operation. The request digest includes the member ID, so the same operation ID under another member is a conflict, not a replay. Replays are checked before readiness, so a lost reply can be recovered while the model is offline.

Listing is per member. Pending limits become one per member with a small owner total, so one member's work does not disable another. The phone's saved draft is likewise per member.

## 4. Discovery instead of a list

A daemon on the model machine owns the list. Crew asks it.

### Direction

Crew's dispatcher already dials the model machine over mutually authenticated TLS with a pinned client certificate. Keep that and add `GET /catalog`. A daemon that registers itself with Crew would need a new inbound credential and listener, with no benefit here.

### Catalog

```json
{"protocol": 1,
 "models": [{"id": "example", "revision": "opaque", "label": "Example",
   "state": "ready", "reason": null,
   "image": {"operations": ["generate"], "sizes": [{"width": 512, "height": 512}],
             "steps": {"default": 8, "max": 8}, "maxInputs": 0}}]}
```

- `state` is `ready`, `preparing` or `unavailable`. `reason` is a short bounded code.
- `steps` may be null for a backend with no such setting.
- Crew bounds the reply size, model count and every string, rejects duplicate IDs, and treats labels as untrusted text.

### Storage and freshness

An `image_models` table, keyed by profile identity, holds the source, model, descriptor, state and `seen_at`. A valid catalog replaces that source's snapshot in one transaction. Models missing from it become `removed`, not deleted, so members keep a readable label. A failed or invalid poll changes nothing and the rows age out.

Ready means reported ready **and** seen recently by the database clock. Nothing else grants readiness. The operator-written validity table is dropped: which models are fit to offer is decided on the model machine, where they were qualified.

### Custom backends

The daemon should be generic: HTTP, journal, deadlines, one-at-a-time execution, catalog. A backend is a separate executable with two commands:

- `describe` prints its models as JSON.
- `run <directory>` reads a request and input files and writes a result. A reserved exit code means "busy, nothing started", which leaves the request queued.

Memory headroom, the GPU lock, sandboxing, weights, workflows and hashes are all backend concerns. Today they are inside `spark/worker/supervisor.py`, along with per-model limits. Crew keeps the daemon, the protocol and a small fake backend used in tests. The Spark backend stays in its own directory with no imports in either direction, so the later move to a private repository is a file move.

Two startup problems must be fixed on the way. The supervisor hashes every weight file before it opens its socket, so it looks offline for as long as that takes. And one failed verification raises at top level, so one bad model takes down all of them.

### Switchboard

Crew imports `sparkModels`, `sparkImage` and `openSparkLlama` from the vendored package. Replace them with a small client in crew for its own daemon protocol, then return the vendored pin to a build without the Spark modules. Switchboard PR #91 stays unmerged and nothing here needs it.

## 5. Code conversation

It has the same problems: literal model IDs in the contract, service, dispatcher and app, and a top-level screen. It also shares the operations table and dispatcher that this change rewrites.

I would remove it here and bring local text models back later as members, using the same daemon with a `chat` descriptor. Keeping it means preserving hardcoded models in the exact files being cleaned. This drops a feature merged a day ago, so Matt should be told plainly.

The hosted GLM coding catalog is also an enum. It describes a paid remote provider and is not on a model machine. It is out of scope, and should be named as such.

## 6. The phone screen

- Sidebar rows for image members open the image screen. Today tapping an agent only filters jobs, and compact navigation has a destination only for jobs.
- Labelled controls. Steps and Seed sit under Advanced.
- A sentence beside a disabled button, always. Examples: "The model machine is offline. Last seen 4 minutes ago." "This model is still loading."
- Prompt text survives refusals and leaving the screen.
- States: waiting, making the image, done, failed, cancelled, outcome unknown.
- Save to Photos and Share.
- When storage is full, evict the oldest finished picture. Do not refuse new work.

## 7. What done means

On the physical iPhone, with a TestFlight build of the merged commit:

1. No top-level Images or Code conversation entry.
2. Create a crew member with a discovered image model. No SQL was run by hand.
3. Open it, enter a prompt, tap Generate, see the picture, save it to Photos.
4. Force quit and reopen. The member and its picture are there.
5. Stop the daemon. Within about a minute and a half Generate is disabled with a reason. Start it again and it recovers with no database edit.
6. **Add another model on the model machine. It appears in the create form with no crew release and no app release.** This is the test that separates discovery from a relocated list.

Simulator and fixture runs do not satisfy this list.

The gateway and app contracts change together and old builds will fail to decode the new member engine, so both ship in one window.

## 8. Weak points in this proposal

- Whether removing Code conversation belongs in this change.
- How long pictures should be kept. They are stored in PostgreSQL and therefore in backups.
- `members` rows cannot be deleted, so experiments with image members leave permanent entries.
- The Mac app lists members too, and the image view is iOS only.
