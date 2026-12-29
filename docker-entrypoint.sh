#!/bin/sh
# Container entrypoint (one image, two Cloud Run roles selected by env):
#
#   SMC_SERVICE_ROLE=writer (or SMC_ROLE=writer-service) -> writer Node server
#   default / reader                                     -> Blood reader server
#
# The reader never downloads/extracts the data archive: it serves the frontend
# shell immediately and reads tiles/artifacts from the GCS object DB (or a
# mounted legacy local data dir when not in DB mode). In legacy local mode the
# original transit/refresh worker supervisors still run; in GCS/SMC_DB_DIR mode
# live snapshots are published by the writer service.
set -eu
cd /app/backend

role="${SMC_SERVICE_ROLE:-${SMC_ROLE:-reader}}"
case "$role" in
    writer|writer-service|writer_service)
        exec node /app/backend/scripts/writer_server.mjs "$@"
        ;;
esac

# Fire-and-forget "update this" signal to the writer; disabled when unset and
# never delays listening (helper retries/backs off in the background).
if [ -n "${SMC_WRITER_URL:-}" ]; then
    node /app/backend/scripts/reader_start_trigger.mjs --watch-file data/transit/tmp/writer-refresh.request &
fi

# Legacy local-disk mode keeps the original worker supervisors. GCS/SMC_DB_DIR
# modes read live snapshots from the DB and never fetch upstream feeds here.
db_mode=0
if [ -n "${SMC_DB_DIR:-}" ] || [ -n "${SMC_GCS_BASE_URL:-}" ]; then
    db_mode=1
fi
case "${SMC_GCS_ENABLED:-}" in
    ""|0|false|off|no) ;;
    *) db_mode=1 ;;
esac

if [ "$db_mode" = "0" ] && [ "${SMC_ROLE:-}" = "" ]; then
    mkdir -p data/transit/tmp data/ready/refresh
    # Clean stale pid files left in a mounted data volume from a previous run.
    for f in supervisor-transit.pid supervisor-refresh.pid worker-transit.pid worker-refresh.pid prefetch.pid; do
        if [ -f "data/transit/tmp/$f" ]; then
            p=$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "data/transit/tmp/$f" | head -1)
            [ -z "$p" ] && p=$(cat "data/transit/tmp/$f" 2>/dev/null || true)
            case "$p" in ''|*[!0-9]*) ;; *) kill -9 "$p" 2>/dev/null || true ;; esac
            rm -f "data/transit/tmp/$f"
        fi
    done
    SMC_SERVER_PID=$$
    export SMC_SERVER_PID
    (
        while kill -0 "$SMC_SERVER_PID" 2>/dev/null; do
            SMC_ROLE=worker ./situation-monitor >> data/transit/tmp/worker-transit.log 2>&1 || true
            sleep 1
        done
    ) &
    echo $! > data/transit/tmp/supervisor-transit.pid
    (
        while kill -0 "$SMC_SERVER_PID" 2>/dev/null; do
            SMC_ROLE=refresh ./situation-monitor >> data/transit/tmp/worker-refresh.log 2>&1 || true
            sleep 1
        done
    ) &
    echo $! > data/transit/tmp/supervisor-refresh.pid
    unset SMC_SERVER_PID
fi

exec ./situation-monitor "$@"
