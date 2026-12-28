#!/bin/sh
# Build a systemd RootImage from the same locally verified OCI image.
set -eu
umask 077
image=${1:?Supply an immutable local Crew image digest}
destination=${2:?Supply a new absolute image path}
case "$destination" in /*) ;; *) exit 2;; esac
digest=${image##*@}
case "$digest" in sha256:*) ;; *) exit 2;; esac
hex=${digest#sha256:}
case "$hex" in *[!0-9a-f]*|'') exit 2;; esac
test "${#hex}" = 64
test ! -e "$destination"
work=$(mktemp -d "$(dirname "$destination")/.crew-provider-root.XXXXXXXX")
container=''
cleanup() {
    if test -n "$container"; then docker rm "$container" >/dev/null; fi
    rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
container=$(docker create --pull=never --entrypoint /usr/bin/true "$image")
docker export --output="$work/root.tar" "$container"
mkdir "$work/tree"
tar -xf "$work/root.tar" --no-same-owner -C "$work/tree"
for file in usr/bin/unshare usr/bin/setpriv usr/local/bin/node app/.proof/bin/member-launch; do
    test -x "$work/tree/$file"
done
test -f "$work/tree/app/src/service/provider-runner.ts"
test -f "$work/tree/app/src/service/provider-validator.ts"
mkdir -p "$work/tree/state"
size=$(du -s -B1 "$work/tree" | cut -f1)
truncate -s "$((size + size / 4 + 128 * 1024 * 1024))" "$work/root.raw"
mke2fs -q -t ext4 -F -d "$work/tree" "$work/root.raw"
chmod 0400 "$work/root.raw"
ln "$work/root.raw" "$destination"
