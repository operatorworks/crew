#!/usr/bin/env bash
# Operator restore entrypoint wrapping restore-target.py and recovery-cli.ts.
# Usage:
#   restore.sh prepare --request /etc/crew/restore-request.json
#   restore.sh bind-history --request /etc/crew/restore-request.json --operator /etc/crew/restore-operator.mjs
#   restore.sh inventory-github /etc/crew/restore-operator.mjs /etc/crew/remote-inventory-plan.json [/etc/crew/remote-review.json]
#   restore.sh inventory-github-status /etc/crew/restore-operator.mjs [/etc/crew/remote-inventory-current.json]
#   restore.sh review-github /etc/crew/restore-operator.mjs /etc/crew/remote-review.json
#   restore.sh resume /etc/crew/restore-operator.mjs /var/lib/crew/restore/<op>/raw
set -Eeuo pipefail
ACTION="${1:-}"
shift || true
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$ACTION" in
  prepare)
    # restore-target.py always reads the canonical /var/lib/crew/deployment.json;
    # resolve its release path from the same canonical manifest.
    DEPLOYMENT="/var/lib/crew/deployment.json"
    EXEC_MODE="prepare"
    ;;
  bind-history)
    DEPLOYMENT="/var/lib/crew/deployment.json"
    EXEC_MODE="bind-history"
    ;;
  inventory-github|inventory-github-status|review-github|resume|status|accept-restore)
    DEPLOYMENT="${CREW_DEPLOYMENT_FILE:-/var/lib/crew/deployment.json}"
    EXEC_MODE="recovery-cli"
    ;;
  *)
    echo '{"status":"failed","message":"Usage: restore.sh {prepare|bind-history|accept-restore|inventory-github|inventory-github-status|review-github|resume|status} ..."}' >&2
    exit 2
    ;;
esac
read -r RELEASE RUNTIME < <(/usr/bin/python3 -I "$SCRIPT_DIR/release_layout.py" --print-paths "$DEPLOYMENT")
case "$EXEC_MODE" in
  prepare)
    exec /usr/bin/python3 -I "$RELEASE/deploy/vm/restore-target.py" "$@"
    ;;
  bind-history)
    exec /usr/bin/python3 -I "$RELEASE/deploy/vm/restore-target.py" --bind-history "$@"
    ;;
  recovery-cli)
    exec "$RUNTIME/node" "$RELEASE/src/service/recovery-cli.ts" "$ACTION" "$@"
    ;;
  *)
    echo '{"status":"failed","message":"Internal restore.sh dispatch error"}' >&2
    exit 2
    ;;
esac
