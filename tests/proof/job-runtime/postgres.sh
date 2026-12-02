#!/usr/bin/env bash
set -Eeuo pipefail
fail(){ printf 'SQL/runtime fixture database: %s\n' "$1" >&2;exit 1; }
[[ ${CREW_EPHEMERAL_ROOTLESS_PROBE:-} == 1 && ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${ImageOS:-} == ubuntu24 && $(id -u) == 0 && $# == 1 ]] || fail 'explicit owned ephemeral VM required'
crew_root=/opt/crew-relay-postgres
crew_bin=/usr/lib/postgresql/16/bin
as_postgres(){ (cd /;runuser --user postgres -- env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 "$@"); }
case $1 in
  start)
    [[ ! -e $crew_root && -x $crew_bin/initdb ]] || fail 'fresh owned database directory and PostgreSQL 16 required'
    install -d -m 0755 "$crew_root"
    install -d -m 0700 -o postgres -g postgres "$crew_root/data" "$crew_root/socket" "$crew_root/log"
    printf 'fixture-only\n' > "$crew_root/password"
    chown postgres:postgres "$crew_root/password";chmod 0600 "$crew_root/password"
    as_postgres "$crew_bin/initdb" --pgdata="$crew_root/data" --username=postgres --auth-host=scram-sha-256 --auth-local=peer --pwfile="$crew_root/password" > "$crew_root/initdb.log"
    rm -- "$crew_root/password"
    as_postgres "$crew_bin/pg_ctl" --pgdata="$crew_root/data" --log="$crew_root/log/server.log" --wait --timeout=30 --options="-h 127.0.0.1 -p 54321 -k $crew_root/socket" start
    as_postgres "$crew_bin/psql" --host="$crew_root/socket" --port=54321 --username=postgres --no-psqlrc --tuples-only --command='SHOW server_version' > "$crew_root/version.txt"
    ;;
  stop)
    if [[ -e $crew_root/data/postmaster.pid ]];then as_postgres "$crew_bin/pg_ctl" --pgdata="$crew_root/data" --wait --timeout=30 --mode=fast stop;fi
    if [[ -d $crew_root ]];then
      install -d -m 0755 "${RUNNER_TEMP:?}/crew-workspace-allocator/fixture-postgres"
      cp -- "$crew_root/initdb.log" "$crew_root/version.txt" "${RUNNER_TEMP:?}/crew-workspace-allocator/fixture-postgres/"
      if [[ -f $crew_root/log/server.log ]];then cp -- "$crew_root/log/server.log" "${RUNNER_TEMP:?}/crew-workspace-allocator/fixture-postgres/";fi
    fi
    ;;
  *) fail 'unknown fixture lifecycle action';;
esac
