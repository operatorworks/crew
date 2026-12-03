# Broker process supervision

`native/job-broker-launch.c` provides a gated process scope for the future
credential broker. It does not authorize a Git operation. SQL authorization,
durable broker receipts, command recipes, and the private broker API still need
integration before publication tools become available.

The launcher accepts a protected cgroup root, attempt UUID, credential UID/GID,
root-owned Node and worker files, and a random gate nonce. Every program ancestor
must belong to root and deny writes by other users. The cgroup root and every
ancestor's `cgroup.procs` must also remain under root control. Placement below a
delegated user cgroup is refused.

The launcher creates one deterministic cgroup and refuses an existing attempt.
Both its supervisor and worker enter that scope. The worker gets a new PID
namespace, a private `/proc`, and one read-only cgroup mount. It closes inherited
descriptors, clears supplementary groups and capabilities, changes UID/GID,
and sets `NoNewPrivileges`. These boundaries prevent it from moving itself out
or reaching another same-user process's writable cgroup view through `/proc`.

Only then does the supervisor report a bounded ready receipt with the real
outer PIDs, nonce, and cgroup inode. The worker waits for the exact nonce before
executing Node or accepting its operation input. EOF, an incorrect nonce, or
the gate deadline ends the launch. Its environment is rebuilt before Node runs.
The broker must persist and verify the handle and committed SQL authority
before supplying that gate. This required broker step is not implemented yet.

Termination must use the full cgroup and verify both an empty `cgroup.procs` and
`populated 0`. A parent PID or process-group exit alone cannot establish that
detached descendants stopped. Scope directories and receipts must remain
available until the journal commits and acknowledges the result.

## Current-host qualification

On Linux with Node 24.22.3, KVM, native QEMU, `qemu-img`, and a C compiler with
static libc, run:

```sh
CREW_GONDOLIN_QEMU_PATH="$(scripts/prepare-local-qemu)" npm run test:runtime:broker-scope
```

The check creates an owned pinned VM with network access disabled. It changes
cgroup permissions only inside that guest, guarded by an owned-session token
and refusal to reuse an existing cgroup mount. It proves an outside same-user
process can migrate, then verifies that the protected worker cannot use that
mount or reach the outside process through `/proc`. It also checks refusal of a
writable ancestor and duplicate attempt, no worker execution before the gate,
environment clearing, capability removal, and termination of a real detached
double-forked heartbeat process. A separate same-user process survives the
termination. All owned processes, cgroups, mounts, and QEMU are removed before
the check reports success.

The report records actual KVM observation and source/binary hashes. It qualifies
the launch gate and full process scope. It does not qualify SQL first-start
authorization, Git/GitHub reconciliation, credential handling, broker resource
limits, or the combined production systemd/Docker deployment.
