This harness builds and runs two owned Ubuntu 24.04 systemd guests on the current
Linux/KVM host. Each guest uses its own writable disk and kernel. It exercises
the committed account, rootless Docker and workspace-filesystem preparers twice,
checks an actual container's process group, seccomp and resource limits, denies
the worker access to the Docker socket, and preserves private workspace bytes
through an unmount/reopen. Both quota pools must remain mounted concurrently on
the same loop minor in the two independent kernels. Every guest is reaped.
The storage journey also copies the closed raw pool onto a new outer filesystem
UUID and backing inode. It verifies explicit restore adoption, retained private
bytes/inodes, rejected mismatched receipts and sparse copies, and resumption of a
durable restoration intent without allowing ordinary preparation to format it.
The authority journey invokes the production import entrypoint through both
native launchers, under Root and UID 2001. It seeds a closed generation, repeats
the same task without a write, adopts its successor and refuses a stale task
without changing the newer bytes. These inputs are synthetic metadata; no SQL
authority or original execution result is inferred from this journey.

First stage a reviewed release with `tests/proof/vm-install.py --tools TOOLS
--keep INSTALLATION`. Then run as the ordinary host user:

```sh
/usr/bin/python3 tests/proof/ubuntu-systemd/build.py \
  --installation INSTALLATION --pinned-assets PINNED_GONDOLIN_ASSETS \
  --node NODE_24_22_3 --output NEW_OWNED_DIRECTORY
NODE_24_22_3 tests/proof/ubuntu-systemd/host.mts NEW_OWNED_DIRECTORY QEMU_WRAPPER
```

Use the existing allocator proof's pinned image for the host architecture. The
builder verifies its kernel, initramfs and root disk hashes. Docker packages the
trusted Ubuntu filesystem; the guest's dedicated rootless daemon runs the test
container. No host accounts, service configuration or host runtime isolation
requirements are changed. The guest needs explicit securityfs mounting because
the pinned Gondolin initramfs does not provide Ubuntu's normal boot setup.

Ubuntu's module loader needs decompressed copies of the pinned Alpine kernel's
gzip modules. The builder checks their ELF headers and indexes them inside the
image. Package ownership and modes, including user-mapping helper permissions,
are restored in the owned disk image. Host files receive no setuid permissions.
The resulting assets have a new content-derived build ID, an OCI image identity,
an installed-package inventory and source hashes. Keep the output directory and
its private logs for qualification evidence. The builder records its owned Docker
tag in `provenance.json`; it can be removed after the assets are no longer needed.

This qualifies the local two-VM foundation. It does not qualify coordinated SQL
or Temporal restore, broker generation import, independent source fencing,
DigitalOcean volume behavior or the reference workload's capacity. Job admission
remains disabled. The small offline container is a resource-control check.
