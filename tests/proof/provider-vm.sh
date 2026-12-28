set -eu
cd /tmp
mkdir -p image/usr/local/bin image/app/src/service image/{etc,proc,dev,run,tmp,state,root,sys}
for bin in /usr/bin/unshare /usr/bin/setpriv /bin/sh /bin/cat /usr/bin/id /usr/bin/grep; do
  cp --parents -L "$bin" image
  for lib in $(ldd "$bin" | awk '/=> \// {print $3} /^\s*\// {print $1}'); do cp --parents -L "$lib" image; done
done
cp --parents -L /lib/ld-linux-aarch64.so.1 image
cp /etc/os-release image/etc
cat > image/usr/local/bin/node <<'RUN'
#!/bin/sh
set -eu
test "$(/usr/bin/id -u)" = 2012
/usr/bin/grep -q '^CapEff:[[:space:]]*0000000000000000' /proc/self/status
test ! -e /tmp/provider-launcher.py
echo ready
/bin/cat >/dev/null
echo validated
RUN
chmod 755 image/usr/local/bin/node
truncate -s 32M runner.raw
mke2fs -q -t ext4 -F -d image runner.raw
systemd-run --unit=crew-provider-validation-launcher --property=Type=exec /usr/bin/python3 /tmp/provider-launcher.py --socket /tmp/provider.sock --installation aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa --controller-uid 0 --controller-gid 0 --vm-root-image /tmp/runner.raw
for i in $(seq 1 50); do test ! -S /tmp/provider.sock || break; sleep .1; done
python3 - <<'PY' || { journalctl --no-pager -u 'crew-provider-*' -n 28; exit 1; }
import socket
s=socket.socket(socket.AF_UNIX);s.settimeout(25);s.connect('/tmp/provider.sock')
f=s.makefile('rb');s.sendall(b'validate\n');assert f.readline()==b'ready\n'
s.sendall(b'{}\n'); assert f.readline()==b'validated\n'
PY
systemctl stop crew-provider-validation-launcher.service
echo 'VM restricted validation exchange passed'
