# Local Go coding proof

`npm run test:live:go` skips before opening a profile or contacting the network
unless `CREW_GO_LIVE=1`. An enabled run uses one explicitly selected qualified
Go model through the production credential source, relay, Pi SDK and confined
model process. It changes a small local file, runs an unchanged test, and reads
the Git diff. It makes no GitHub request or remote write.

Use repository-pinned Node 24.22.3 and build the native launchers with
`npm run build`. The Linux host needs accessible KVM and the
[owned Ubuntu full image and production tool image](../tests/proof/ubuntu-systemd/README.md).
The image provenance, asset hashes and tool source hashes must match the
checkout. Rootless Docker and the quota workspace run inside a fresh owned VM;
do not provision the host's accounts or services for this test.

Supply absolute paths to the full image directory, tool-image records directory
and QEMU executable. For example, after explicitly authorizing the live call:

```sh
export PATH="$PWD/.proof/bin:$PATH"
CREW_GO_LIVE=1 CREW_GO_MODEL=glm-5.3-flash \
  CREW_GO_VM_IMAGE=/absolute/path/to/ubuntu-full-image \
  CREW_GO_TOOL_IMAGES=/absolute/path/to/tool-image-records \
  CREW_GONDOLIN_QEMU_PATH=/absolute/path/to/qemu-system-aarch64 \
  npm run test:live:go
```

Only after runtime preflight passes does the harness read `~/.profile` as data.
It accepts exactly one literal `OPENCODE_GO_API_KEY` assignment, with optional
`export` and ordinary quotes. It rejects duplicates, substitutions, commands,
unsupported escaping and empty values. The profile must be a regular file
owned by the current user, without group or world write permission. The key
stays in the host relay and is never sent to the VM or its containers.

The whole run has a ten-minute deadline, at most eight model-request attempts
and nine catalog-request attempts, and at most 2,048 requested output tokens per
response. Failed attempts and SDK continuations spend the same budget. The
production descriptor currently requests 1,200 output tokens. A missing model,
provider failure, exhausted budget, failed test or skipped run is not a pass.
The output contains only revision identifiers, the selected model, counts,
validation flags and a sanitized outcome. Raw provider errors and child output
are discarded. The command disables ambient tracing and telemetry.

Run the credential-free checks without any live opt-in:

```sh
node --test tests/service/live-go-policy.test.ts tests/service/live-go-skip.test.ts
node tests/proof/live-go-coding-fixture.mts \
  /absolute/path/to/ubuntu-full-image /absolute/path/to/tool-image-records \
  /absolute/path/to/qemu-system-aarch64 pass
```

The fixture injects synthetic HTTP responses into the same production relay
and SDK, while keeping the real VM, tool image, workspace quota, container
limits and test execution. Replace `pass` with `request_limit`, `deadline`,
`private_failure`, `model_failure` or `model_removed` for the refusal checks.
The deadline case advances an injected clock after the first model request.
The skip test uses an unreadable temporary profile and network traps.
Synthetic success does not qualify an actual Go account. An enabled live run
must separately report `outcome: passed` with a confirmed coding result.

The explicitly authorized [2026-12-08 live run](evidence/live-go-coding-2026-12-08.json)
passed with `glm-5.3-flash`: five model requests, six catalog reads, 306 reported
output tokens, and a confirmed edit/test/diff result. It used the real provider
and the owned VM runtime. This qualifies that bounded local journey only.
