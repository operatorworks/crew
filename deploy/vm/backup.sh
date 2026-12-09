#!/usr/bin/env bash
# Operator backup entrypoint wrapping the verified reference capture coordinator.
set -Eeuo pipefail
MODE="${1:-scheduled}"
OPERATOR="${2:-/etc/crew/backup-operator.mjs}"
shift $(( $# >= 2 ? 2 : $# ))
DEPLOYMENT="${CREW_DEPLOYMENT_FILE:-/var/lib/crew/deployment.json}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
read -r RELEASE RUNTIME < <(/usr/bin/python3 -I "$SCRIPT_DIR/release_layout.py" --print-paths "$DEPLOYMENT")
exec "$RUNTIME/node" "$RELEASE/src/service/reference-capture-cli.ts" "$MODE" "$OPERATOR" "$@"
