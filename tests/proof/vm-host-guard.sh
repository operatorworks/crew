#!/usr/bin/env bash
# Guard test for the vm-deployment host-safety checks in vm-accounts-host.sh,
# vm-workspace-filesystem.py and vm-rootless-host.sh.
#
# Each fixture runs with RUNNER_TEMP unset, so a run that passes the guard stops
# at the next check (missing RUNNER_TEMP) before touching any host state. A
# refusal prints the guard's "requires an owned ephemeral Ubuntu 24.04 CI host"
# message. Run as root (for example in a disposable container); the non-root
# case re-runs each fixture as an unprivileged user when one is available.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1

if [[ $(id -u) != 0 ]]; then
  echo 'vm-host-guard test must run as root to exercise the accepted cases' >&2; exit 1
fi

fixtures=(
  "bash tests/proof/vm-accounts-host.sh"
  "/usr/bin/python3 tests/proof/vm-workspace-filesystem.py"
  "bash tests/proof/vm-rootless-host.sh"
)
failures=0
cases=0

# run_case <expect: accept|refuse> <description> [VAR=value ...]
run_case() {
  local expect=$1 description=$2; shift 2
  local fixture out status verdict
  for fixture in "${fixtures[@]}"; do
    cases=$((cases + 1))
    # Mirror the workflow: sudo env -i with only the forwarded variables.
    out=$(env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin "$@" $fixture 2>&1); status=$?
    if [[ $status != 0 ]] && grep -q 'requires an owned ephemeral Ubuntu 24.04 CI host' <<<"$out"; then
      verdict=refuse
    elif [[ $status != 0 ]]; then
      verdict=accept
    else
      verdict=unexpected-success
    fi
    if [[ $verdict != "$expect" ]]; then
      failures=$((failures + 1))
      printf 'FAIL  %-6s %-60s %s -> %s (exit %s)\n%s\n' "$expect" "$description" "$fixture" "$verdict" "$status" "$out"
    else
      printf 'ok    %-6s %-60s %s\n' "$expect" "$description" "$fixture"
    fi
  done
}

base=(CREW_EPHEMERAL_VM_INSTALL=1 GITHUB_ACTIONS=true)

# Accepted: GitHub-hosted Ubuntu 24.04 (previous behavior, unchanged).
run_case accept 'github-hosted ubuntu24' "${base[@]}" RUNNER_ENVIRONMENT=github-hosted ImageOS=ubuntu24
run_case accept 'github-hosted ubuntu24 with CREW_EPHEMERAL_RUNNER=1' "${base[@]}" RUNNER_ENVIRONMENT=github-hosted CREW_EPHEMERAL_RUNNER=1 ImageOS=ubuntu24
# Accepted: self-hosted runner marked ephemeral by its image.
run_case accept 'self-hosted ephemeral ubuntu24' "${base[@]}" RUNNER_ENVIRONMENT=self-hosted CREW_EPHEMERAL_RUNNER=1 ImageOS=ubuntu24

# Refused: everything else.
run_case refuse 'self-hosted without CREW_EPHEMERAL_RUNNER' "${base[@]}" RUNNER_ENVIRONMENT=self-hosted ImageOS=ubuntu24
run_case refuse 'self-hosted with CREW_EPHEMERAL_RUNNER=0' "${base[@]}" RUNNER_ENVIRONMENT=self-hosted CREW_EPHEMERAL_RUNNER=0 ImageOS=ubuntu24
run_case refuse 'self-hosted with CREW_EPHEMERAL_RUNNER=true' "${base[@]}" RUNNER_ENVIRONMENT=self-hosted CREW_EPHEMERAL_RUNNER=true ImageOS=ubuntu24
run_case refuse 'self-hosted ephemeral but ImageOS=ubuntu22' "${base[@]}" RUNNER_ENVIRONMENT=self-hosted CREW_EPHEMERAL_RUNNER=1 ImageOS=ubuntu22
run_case refuse 'self-hosted ephemeral without ImageOS' "${base[@]}" RUNNER_ENVIRONMENT=self-hosted CREW_EPHEMERAL_RUNNER=1
run_case refuse 'github-hosted ubuntu22' "${base[@]}" RUNNER_ENVIRONMENT=github-hosted ImageOS=ubuntu22
run_case refuse 'github-hosted without ImageOS' "${base[@]}" RUNNER_ENVIRONMENT=github-hosted
run_case refuse 'unknown RUNNER_ENVIRONMENT' "${base[@]}" RUNNER_ENVIRONMENT=other CREW_EPHEMERAL_RUNNER=1 ImageOS=ubuntu24
run_case refuse 'no RUNNER_ENVIRONMENT, CREW_EPHEMERAL_RUNNER=1' "${base[@]}" CREW_EPHEMERAL_RUNNER=1 ImageOS=ubuntu24
run_case refuse 'developer machine (no CI variables)' CREW_EPHEMERAL_RUNNER=1
run_case refuse 'developer machine claiming github-hosted' RUNNER_ENVIRONMENT=github-hosted ImageOS=ubuntu24
run_case refuse 'not GitHub Actions' CREW_EPHEMERAL_VM_INSTALL=1 RUNNER_ENVIRONMENT=self-hosted CREW_EPHEMERAL_RUNNER=1 ImageOS=ubuntu24
run_case refuse 'CREW_EPHEMERAL_VM_INSTALL unset' GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted ImageOS=ubuntu24

# Refused: not root, even with an otherwise accepted environment.
nobody_user=$(getent passwd 65534 | cut -d: -f1 || true)
if [[ -n $nobody_user ]] && command -v runuser >/dev/null; then
  for fixture in "${fixtures[@]}"; do
    cases=$((cases + 1))
    # Feed the fixture on stdin: an unprivileged user may not be able to read the
    # checkout.
    read -r interpreter fixture_path <<<"$fixture"
    if [[ $interpreter == bash ]]; then stdin_args=(-s); else stdin_args=(-); fi
    out=$(runuser -u "$nobody_user" -- env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin "${base[@]}" \
      RUNNER_ENVIRONMENT=self-hosted CREW_EPHEMERAL_RUNNER=1 ImageOS=ubuntu24 \
      "$interpreter" "${stdin_args[@]}" < "$fixture_path" 2>&1); status=$?
    if [[ $status != 0 ]] && grep -q 'requires an owned ephemeral Ubuntu 24.04 CI host' <<<"$out"; then
      printf 'ok    %-6s %-60s %s\n' refuse 'non-root with self-hosted ephemeral ubuntu24' "$fixture"
    else
      failures=$((failures + 1))
      printf 'FAIL  %-6s %-60s %s (exit %s)\n%s\n' refuse 'non-root with self-hosted ephemeral ubuntu24' "$fixture" "$status" "$out"
    fi
  done
else
  echo 'skip  non-root case: no unprivileged user or runuser available'
fi

# The refusal message names the values it saw.
out=$(env -i PATH=/usr/bin:/bin "${base[@]}" RUNNER_ENVIRONMENT=self-hosted ImageOS=ubuntu24 bash tests/proof/vm-accounts-host.sh 2>&1)
if grep -q 'got RUNNER_ENVIRONMENT=self-hosted, CREW_EPHEMERAL_RUNNER=unset, ImageOS=ubuntu24' <<<"$out"; then
  echo 'ok    refusal message reports the observed values'
else
  failures=$((failures + 1)); echo "FAIL  refusal message: $out"
fi

echo "$cases guard cases, $failures failures"
[[ $failures == 0 ]]
