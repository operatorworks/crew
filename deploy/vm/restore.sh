#!/usr/bin/env bash
# Operator restore entrypoint wrapping restore-target.py and recovery-cli.ts.
# Usage:
#   restore.sh prepare --request /etc/crew/restore-request.json
#   restore.sh bind-history --request /etc/crew/restore-request.json --operator /etc/crew/restore-operator.mjs
#   restore.sh inventory-github /etc/crew/restore-operator.mjs /etc/crew/remote-inventory-plan.json
#   restore.sh review-github /etc/crew/restore-operator.mjs /etc/crew/remote-review.json
#   restore.sh resume /etc/crew/restore-operator.mjs /var/lib/crew/restore/<op>/raw
set -Eeuo pipefail
ACTION="${1:-}"
shift || true
DEPLOYMENT="${CREW_DEPLOYMENT_FILE:-/var/lib/crew/deployment.json}"
if [[ ! -f "$DEPLOYMENT" || -L "$DEPLOYMENT" ]]; then
  echo '{"status":"failed","message":"Crew deployment manifest is missing"}' >&2
  exit 1
fi
read -r RELEASE RUNTIME < <(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["release"], d["runtime"])' "$DEPLOYMENT")
case "$ACTION" in
  prepare)
    exec /usr/bin/python3 "$RELEASE/deploy/vm/restore-target.py" "$@"
    ;;
  bind-history)
    exec /usr/bin/python3 "$RELEASE/deploy/vm/restore-target.py" --bind-history "$@"
    ;;
  inventory-github|review-github|resume|status|accept-restore)
    exec "$RUNTIME/node" "$RELEASE/src/service/recovery-cli.ts" "$ACTION" "$@"
    ;;
  *)
    echo '{"status":"failed","message":"Usage: restore.sh {prepare|bind-history|accept-restore|inventory-github|review-github|resume|status} ..."}' >&2
    exit 2
    ;;
esac
