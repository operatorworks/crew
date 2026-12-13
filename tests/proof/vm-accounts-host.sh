#!/usr/bin/env bash
set -Eeuo pipefail
# Host-safety guard. Accept only an owned, ephemeral Ubuntu 24.04 CI host:
#   - a GitHub-hosted runner (RUNNER_ENVIRONMENT=github-hosted, ImageOS=ubuntu24), or
#   - a self-hosted runner whose image marks it disposable
#     (RUNNER_ENVIRONMENT=self-hosted, CREW_EPHEMERAL_RUNNER=1, ImageOS=ubuntu24).
# Anything else, including a developer machine, is refused.
crew_runner_environment=${RUNNER_ENVIRONMENT:-}
if [[ $crew_runner_environment == github-hosted ]]; then
  crew_owned_ephemeral_host=1
elif [[ $crew_runner_environment == self-hosted && ${CREW_EPHEMERAL_RUNNER:-} == 1 ]]; then
  crew_owned_ephemeral_host=1
else
  crew_owned_ephemeral_host=0
fi
[[ ${CREW_EPHEMERAL_VM_INSTALL:-} == 1 && ${GITHUB_ACTIONS:-} == true &&
   $crew_owned_ephemeral_host == 1 && ${ImageOS:-} == ubuntu24 && $(id -u) == 0 ]] || {
  echo "Account activation fixture requires an owned ephemeral Ubuntu 24.04 CI host: a GitHub-hosted runner, or a self-hosted runner with CREW_EPHEMERAL_RUNNER=1 (got RUNNER_ENVIRONMENT=${RUNNER_ENVIRONMENT:-unset}, CREW_EPHEMERAL_RUNNER=${CREW_EPHEMERAL_RUNNER:-unset}, ImageOS=${ImageOS:-unset})" >&2; exit 1;
}
[[ -n ${RUNNER_TEMP:-} && -d $RUNNER_TEMP/crew-install-fixture && ! -L $RUNNER_TEMP ]]
[[ ! -e /etc/crew && ! -e /var/lib/crew && ! -e /usr/lib/sysusers.d/crew.conf && ! -e /usr/lib/tmpfiles.d/crew.conf ]]
crew_fixture=$RUNNER_TEMP/crew-install-fixture
install -d -m 0755 /var/lib/crew
install -m 0644 "$crew_fixture/usr/lib/sysusers.d/crew.conf" /usr/lib/sysusers.d/crew.conf
install -m 0644 "$crew_fixture/usr/lib/tmpfiles.d/crew.conf" /usr/lib/tmpfiles.d/crew.conf
install -m 0644 "$crew_fixture/var/lib/crew/deployment.json" /var/lib/crew/deployment.json
/usr/bin/python3 deploy/vm/accounts.py --root / --apply
install -m 0644 "$crew_fixture/etc/crew/public/service-inventory.json" /etc/crew/public/service-inventory.json
/usr/bin/python3 - <<'PY'
import hashlib,json,os
from pathlib import Path
records={}
for uid,name in [(2002,'worker/go.json'),(2003,'gateway.env'),(2004,'temporal-postgres.json'),(2005,'apns.p8'),(2006,'spaces.json'),(2008,'github.json')]:
 path=Path('/etc/crew')/name
 path.write_bytes(os.urandom(32));path.chmod(0o600);os.chown(path,uid,uid)
 info=path.stat()
 records[str(path)]={'sha256':hashlib.sha256(path.read_bytes()).hexdigest(),'mode':info.st_mode,'uid':info.st_uid,'gid':info.st_gid,'mtime':info.st_mtime_ns}
Path('/var/lib/crew/account-fixture-records.json').write_text(json.dumps(records))
PY
/usr/bin/python3 deploy/vm/accounts.py --root / --apply
/usr/bin/python3 - <<'PY'
import hashlib,json
from pathlib import Path
records=json.loads(Path('/var/lib/crew/account-fixture-records.json').read_text())
for name,expected in records.items():
 path=Path(name);info=path.stat()
 actual={'sha256':hashlib.sha256(path.read_bytes()).hexdigest(),'mode':info.st_mode,'uid':info.st_uid,'gid':info.st_gid,'mtime':info.st_mtime_ns}
 assert actual==expected
print('Created real reserved accounts twice; private credential bytes, modes, ownership and timestamps preserved')
PY
