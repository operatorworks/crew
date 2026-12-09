#!/usr/bin/env bash
# Non-destructive Crew reference VM host verification.
set -Eeuo pipefail
exec /usr/bin/python3 -I "$(dirname "${BASH_SOURCE[0]}")/check_host.py" "$@"
