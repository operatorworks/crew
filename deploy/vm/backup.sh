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
read -r RELEASE RUNTIME < <(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["release"], d["runtime"])' "$DEPLOYMENT")
exec "$RUNTIME/node" "$RELEASE/src/service/reference-capture-cli.ts" "$MODE" "$OPERATOR"
