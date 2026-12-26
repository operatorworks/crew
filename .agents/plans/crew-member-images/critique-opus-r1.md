# Debate note: Opus, round 1

This answers `proposal-astra-r1.md`, `critique-sol-r1.md` and `PLAN.md`. My own proposal was written first and is in `proposal-opus-r1.md`.
Code claims were checked against `fc97eefb` by reading. I did not run the services or inspect the deployed gateway or phone.

`PLAN.md` calls itself ready for implementation. I disagree. Three of its decisions would break the feature (B1 to B3), and Astra has not answered it.

## Agreement

All three of us, independently:

- An image model is a complete choice for a crew member. No global Images screen and no model picker per request.
- The missing `spark_profiles` row explains the grey button. Starting the dispatcher would not fix it. No production code writes that table, so **no supported path exists today that makes Generate available**.
- The server takes the model from the member. The phone never sends it with a request.
- Model IDs are opaque text. A vanished model leaves its member and history readable.
- Check for a repeated request before checking readiness.
- An unknown outcome is reported as unknown and never silently rendered again.
- Leave Switchboard PR #91 unmerged, and accept only a real phone run as done.

Sol and I also both remove the Spark code conversation. Astra retires its hardcoded profile but does not say what happens to the screen.

## Blocking problems in PLAN.md

### B1. The owner can make 64 pictures, ever

The plan combines three rules: 64 operation receipts per owner, receipts that last for the member's lifetime, and receipts that count against that cap. It names "explicit owner erasure/reset as capacity recovery". The 65th request is refused for good unless the owner's data is erased.

Today the same cap is survivable because the sweeper deletes receipts 48 hours after creation (24 hours to expire, then 24 more; `spark-dispatcher.ts`, `sweepSpark`). Sol kept the number and removed the expiry.

Permanent receipts are unnecessary. The phone's saved request lives for at most an hour, so a two-day replay window is ample.

### B2. It deletes the only real backend

Step 6 removes "static workflow/runtime assets", and the daemon section says there is "no bundled runtime/model workflow". The plan also creates no repository. After that step the working image backend exists nowhere, yet the phone gate requires a "real custom backend".

Matt said the Spark backend moves to a private repository **later**. Sol may intend the assets to be parked elsewhere, but the plan does not say so. Until the repository exists they have to stay in crew, isolated so that moving them is trivial.

### B3. Probes go stale while a picture is being made

A model is selectable only with a successful probe less than 60 seconds old, and the probe is for "each model/action". The machine runs one job at a time and holds an exclusive GPU lock while it does (`supervisor.py`, `execute`).

- If the probe exercises the model, it cannot run during a job. The model turns unavailable partway through any render longer than a minute.
- If the probe does not exercise the model, it is a status flag, and calling it execution proof is misleading.

The plan lists `busy` as a separate reason, but still requires the fresh probe, and never says what a probe does. Astra's "fresh successful probe" has the same gap. Readiness should mean: the daemon answered recently, and it says its files are verified and its backend is configured. A busy GPU makes a request wait. It does not make a model unavailable.

## The main disagreement: who connects to whom

Astra has the daemon connect out to the gateway. Sol accepts that and then spends much of the plan making it safe: a credentials table, grants, sessions, epochs, installation incarnations, sequence numbers, heartbeats, claim fences and renewals.

I think the direction is wrong for this change.

1. **The other direction already exists and has recovery tests.** Crew's dispatcher dials the model machine with mutual TLS and a pinned certificate. The operation UUID, digest conflict, lost acceptance and lost acknowledgment paths are implemented, with fixture tests and a live recovery harness. Discovery is one more GET.
2. **Most of Sol's C2 and C3 stop being problems.** Crew chooses whom to ask, so there is no enrollment, no old session to fence, no snapshot to replay and no heartbeat to misread. A failed poll is the offline signal.
3. **Outbound adds attack surface.** Device mode listens on loopback only (`main` in `gateway.ts`) behind whatever serves the phone. Outbound needs a second kind of credential and new write routes reachable from model machines.

The best case for Astra: a model machine behind NAT cannot accept connections, and crew is meant for everyone. That is a real limit. It is not a limit on the existing deployment design, which already routes the dispatcher to the worker. I would keep the catalog and operation messages independent of direction, so an outbound transport can be added when someone needs it.

**What would change my mind:** evidence that the gateway cannot reach the model machine, or that Matt wants machines that enroll themselves.

Sol is right that being authenticated does not say *which owners* may use a machine. My design keeps today's rule: every owner on the installation may. If that is wrong, it is a small list in the source configuration.

## Where Astra is right and Sol is wrong

- **Extend the member record.** Astra's wording is enough. Sol makes `profile` nullable, adds an engine named `daemon`, a kind column, a bindings table and deferred triggers to keep them consistent. `members.profile` can hold an opaque catalog identity, as `go-<sha256>` already does. No nulls, no second table, and the existing immutability trigger protects it.
- **Sol's version breaks its neighbours.** `profile` is a required string in the member response (`contract.ts:475,524`), and `member.spawned` audit payloads require a non-empty `profile` and a known engine (`audit.ts:40`). `PLAN.md` mentions neither.
- **Sol's version can also block erasure.** Final-device erasure is to delete bindings "before members", but nothing in the repository deletes members, and audit rows reference them. If the member stays, "exactly one binding per image member" fails at commit and aborts the erasure.
- **Do not reject requests over an unrelated catalog edit.** Astra validates against current capabilities. Sol also requires a matching descriptor revision, computed over the whole descriptor including the label. Renaming a model would reject every request being composed. Validate the settings and record the revision.

## Where Sol is right and Astra is wrong or incomplete

- **C1.** "Extend the existing record" does hide real work. `spawnWithin` indexes `engineTraits[engine]`, and `traitsOf` treats anything that is not a text engine as native.
- **C4.** A lease cannot undo a render. Astra reaches the right outcome (report it as indeterminate) but does not say what must be saved before sending. Sol does.
- **C6.** Spark image storage is also chat storage, down to a constraint naming the chat model. The tables must be dropped, not renamed.
- **C7.** Retention and receipts need explicit definitions. Sol's definitions are wrong (B1), but the objection is right.
- **C9.** Regenerating the Apple client is a small part of the Apple work.
- **C11.** Implementation finished and phone accepted are separate claims.
- Restored backups must not restore readiness.

## Where I was wrong or thin

- My proposal said missing models become `removed`. A backend that fails to list its models would then look like an operator removing them all. The catalog needs a "this list is complete" flag.
- I did not say what restore does to catalog rows.
- I did not address several dispatchers using one source.
- I did not cover the empty state when no model machine is configured. Astra did.

## What both of them miss

1. **The feature stops after about 16 pictures a day.** Admission counts retained results and refuses at 16, and results live 24 hours (`spark-images.ts`, `q.owned>=16`). Sol keeps this deliberately. Astra retains the existing quotas too. Matt would hit it on the first evening. Evict the oldest finished picture instead.
2. **Pictures vanish in 24 hours with no way to keep them.** Neither plan has Save or Share. Sol designs an "Image expired" label instead.
3. **A refused request jams the phone.** `submitImage` deletes its saved draft only on success. After a refusal, the next request has a new ID and throws `conflict` until the draft is an hour old. Reopening retries the same refused body.
4. **The phone cannot tell a refusal from a lost reply.** `NativeTransport` discards the error body and maps every 503 to `unavailable`. `NativeREST.perform` then turns that into `unknownOutcome` for writes. Sol's behaviour for `capabilities_changed` cannot be built until the error code reaches the app, and `PLAN.md` does not list that work.
5. **No cancel for images.** With one pending request per owner and a ten-minute limit, one stuck job blocks every member. Sol keeps that cap across all members.
6. **"Running" is false.** The dispatcher sets it before contacting the worker, so an offline machine shows as running and then as an unknown outcome, even though nothing was sent. Record the moment before the first send, and an unsent request can fail honestly.
7. **One bad model takes down the machine.** Startup verification raises at top level, and the socket opens only after every weight file is hashed. Discovery on top of that reports a healthy machine as offline.
8. **Crew stays pinned to the unmerged Switchboard build.** The vendored package contains the Spark registry. Sol says not to change the pin. Crew would then still ship the hardcoded model list it claims to have removed.
9. **That pin appears to have broken Cursor members.** `cursor-policy-support.ts:48` requires Switchboard version `0.0.0`. The Spark build is `0.1.0` and the previous pin was `0.0.0`. By reading, every Cursor profile that uses this check is now refused. Returning to the earlier pin fixes both. I have not run it.
10. **The rows labelled 5 and 6.** Astra rightly says the screenshot proves nothing about them. The likely explanation is still useful: Steps and Seed have only placeholder labels, which disappear when a value is typed.
11. **Nobody plans to get this onto Matt's phone.** Both stop at an isolated gateway with a separate pairing. That is right for testing, but Matt's complaint is about the gateway he is already paired to. The plan needs a rollout stage that starts only with his approval.

## Smaller points

- **Maintenance holds.** `spark_profiles` has an insert barrier. Copying the pattern to a polled catalog table makes every poll fail during a hold. Catalog tables need the recovery barrier only. Sol says "appropriate" and leaves it there.
- **Same owner, two members.** Sol's C8 treats this as an isolation boundary for uploads. A member is not a principal. The owner is the boundary. Member scoping matters for history and routing.
- **Backend interface.** Sol's adapters are in-process modules that must recover executions by ID after a crash. That puts the hardest part on every backend author. The daemon should own the journal and run the backend as a separate process that does one job. That also keeps the interface independent of language, and the only real backend is Python.
- **Sizes.** Both allow non-square output, which I share. The app currently also checks for 512 or 1024 square in `NativeREST.imageContent`, a second place to change.

## For Astra to answer

1. Why should the daemon connect out, given that the tested path runs the other way?
2. What exactly does a probe do while the GPU is busy?
3. Is there any reason for receipts to outlive the retry window?
4. Where does the Spark backend live between this change and the private repository?
5. Is a separate bindings table worth it over an opaque `profile`?
