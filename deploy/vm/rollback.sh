#!/usr/bin/env bash
set -Eeuo pipefail
exec /usr/bin/python3 "$(dirname "${BASH_SOURCE[0]}")/rollback.py" "$@"
