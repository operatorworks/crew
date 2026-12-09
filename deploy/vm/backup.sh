#!/usr/bin/env bash
# Operator backup entrypoint wrapping the verified reference capture coordinator.
set -Eeuo pipefail
MODE="${1:-scheduled}"
OPERATOR="${2:-/etc/crew/backup-operator.mjs}"
DEPLOYMENT="${CREW_DEPLOYMENT_FILE:-/var/lib/crew/deployment.json}"
if [[ ! -f "$DEPLOYMENT" || -L "$DEPLOYMENT" ]]; then
  echo '{"status":"failed","message":"Crew deployment manifest is missing"}' >&2
  exit 1
fi
read -r RELEASE RUNTIME < <(/usr/bin/python3 - "$DEPLOYMENT" <<'PY'
import json, re, sys
from pathlib import Path
d = json.loads(Path(sys.argv[1]).read_text())
rel, rt = str(d["release"]), str(d["runtime"])
if not re.fullmatch(r"/opt/crew/releases/[a-f0-9]{40}", rel) or not re.fullmatch(r"/opt/crew/runtime/[a-f0-9]{40}/bin", rt):
    raise SystemExit("Invalid Crew release or runtime path in deployment manifest")
if Path(rel).is_symlink() or not Path(rel).is_dir() or Path(rt).is_symlink() or not Path(rt).is_dir():
    raise SystemExit("Crew release or runtime directory is missing")
print(rel, rt)
PY
)
exec "$RUNTIME/node" "$RELEASE/src/service/reference-capture-cli.ts" "$MODE" "$OPERATOR"
