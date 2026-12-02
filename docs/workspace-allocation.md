# Workspace allocation authority

The workspace allocator assigns a persistent project quota to one job's
workspace, home, and cache. Its private Unix API accepts a job UUID and an empty
JSON object. Clients cannot select a path, UID, quota, executable, or project ID.
It does not run repository commands or access provider credentials.

`job-workspace-allocation.ts` owns physical allocation records outside the job
mounts. These records describe storage, rather than logical tool effects.
`job-operations.ts` remains the sole SQL operation journal. The runtime manager
and workflow still need to connect these components before job execution is
enabled.

## Storage and admission

The pool is a dedicated ext4 filesystem on a fully preallocated, root-owned
loop backing file. The allocator verifies its UUID, device, inode, project
quota support, loop association, and complete physical extent coverage.
Sparse, delayed, or shared backing extents are refused. The authority directory
lives outside that filesystem. Service data also uses a different filesystem.

Formatting uses `nodiscard`, and the owned loop device's discard limit is zero.
Startup checks that setting as well as full extent coverage. This prevents
formatting or a trim operation from punching holes in the reserved backing
file. See the [mke2fs manual](https://www.man7.org/linux/man-pages/man8/mke2fs.8.html)
and [Linux block queue documentation](https://www.kernel.org/doc/html/v5.7/block/queue-sysfs.html).

Allocation reserves each job's entire byte and inode limits, including its
unused capacity. It uses the pool's original capacity rather than adding live
free space to quota usage sampled at another time. Admission includes a
metadata allowance, a pool reserve, and a separate free-space guard for service
data. Limits come from protected configuration. The implementation refuses byte
limits above 5 GiB per job. The hosted fixture uses smaller limits.

Native code applies project inheritance and assigns the container's mapped
unprivileged UID to the writable directories. It checks the filesystem and
ownership again before returning an existing allocation. The API has no quota
reset, arbitrary directory, format, mount, or deletion operation.

## Exclusive authority and restart

The native `serve` entry point locks the pool directory in the kernel before
starting Node. The allocator verifies that inherited descriptor and lock in
its own process. A competing process cannot start another authority for that
filesystem. HTTP requests also serialize inside the process.

The project counter is persisted before an allocation intent. An interrupted
intent resumes with the same project ID. Completed setup is verified before a
ready receipt is persisted. A skipped counter value is retained. An active pool
whose registry disappeared, an unknown physical job directory, or conflicting
ownership causes a recovery hold. Only abandoned atomic-write temporaries are
discarded under the exclusive lock.

## Service boundary

`deploy/vm/crew-workspace-allocator.service` starts the narrow privileged
service. The socket belongs to root and the execution account's group.
Containers receive neither the socket nor the backing file. The service has
no TCP listener. Its responses contain bounded error codes instead of OS
messages or configuration contents.

Installation requires a prepared pool, root-owned configuration, the pinned
Node binary, and a root-owned native helper. `scripts/build-native` builds the
helper without granting privileges. Deployment and restore procedures remain
part of the unfinished VM work package.

## Qualification

Ordinary service users can run the refusal checks after building native code:

```sh
	node --test tests/service/job-workspace-allocation.test.ts
```

The guarded hosted quota proof installs the real service unit on its owned
disposable VM. It exercises interruption before and after physical setup,
competing authorities, repeated allocation, reserved capacity, actual rootless
writes, quota exhaustion, private socket permissions, and recovery holds.
The result is qualified only when those checks and owned-resource cleanup pass.
It does not qualify a production host or complete runtime operation integration.
