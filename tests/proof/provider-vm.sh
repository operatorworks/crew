set -eu
cd /tmp
mkdir -p image/usr/local/bin image/app/src/service image/{etc,proc,dev,run,tmp,state,root,sys}
for bin in /usr/bin/unshare /usr/bin/setpriv /bin/sh /bin/cat /usr/bin/id /usr/bin/grep /bin/sleep; do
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
input=$(/bin/cat)
case "$1" in
  */provider-validator.ts) echo validated ;;
  */provider-runner.ts)
    case "$input" in
      *recover-run*)
        if (echo invalid > /state/write-test) 2>/dev/null; then exit 20; fi
        if /usr/bin/grep -q '00000000[[:space:]]' /proc/net/route; then exit 21; fi
        echo '{"kind":"complete","text":"fixture"}'
        exit 0 ;;
    esac
    echo received > /state/seen
    case "$input" in
      *fail-run*) exit 10 ;;
      *hold-run*|*restart-run*) /bin/sleep 120 ;;
      *) echo '{"kind":"complete","text":"fixture"}' ;;
    esac ;;
esac
RUN
chmod 755 image/usr/local/bin/node
truncate -s 32M runner.raw
mke2fs -q -t ext4 -F -d image runner.raw
install -d -m 0700 /var/lib/crew-provider-proof-state
systemd-run --unit=crew-provider-validation-launcher --property=Type=exec /usr/bin/python3 /tmp/provider-launcher.py --socket /tmp/provider.sock --installation aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa --controller-uid 0 --controller-gid 0 --state-dir /var/lib/crew-provider-proof-state --runner-host-uid 2012 --turn-socket /tmp/turn.sock --resolver-socket /tmp/resolver.sock --supervisor-uid 2011 --supervisor-gid 2011 --vm-root-image /tmp/runner.raw
for i in $(seq 1 50); do test ! -S /tmp/provider.sock || break; sleep .1; done
python3 - <<'PY' || { journalctl --no-pager -u 'crew-provider-*' -n 28; exit 1; }
import socket
s=socket.socket(socket.AF_UNIX);s.settimeout(25);s.connect('/tmp/provider.sock')
f=s.makefile('rb');s.sendall(b'validate\n');assert f.readline()==b'ready\n'
s.sendall(b'{}\n'); assert f.readline()==b'validated\n'
PY
python3 /tmp/provider-vm-turns.py || { journalctl --no-pager -u "crew-provider-*" -n 65; ls -la /var/lib/crew-provider-proof-state; exit 1; }
systemctl stop crew-provider-validation-launcher.service
echo 'VM restricted validation exchange passed'
