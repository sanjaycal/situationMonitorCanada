#!/bin/sh
# Build (if needed) and run Situation Monitor Canada on http://127.0.0.1:8787
# Usage: ./run.sh            (PORT=9000 ./run.sh also works)
set -eu
cd "$(dirname "$0")"

role="${SMC_SERVICE_ROLE:-${SMC_ROLE:-reader}}"
case "$role" in
    writer|writer-service|writer_service)
        exec node backend/scripts/writer_server.mjs "$@"
        ;;
esac

if [ ! -f frontend/dist/index.html ]; then
    echo ">> building frontend"
    (cd frontend && npm install && npm run build)
fi

echo ">> building backend"
(cd backend && blood build -o situation-monitor)

echo ">> compressing static assets"
(cd backend && node scripts/compress_assets.mjs)

cd backend
if [ -n "${SMC_WRITER_URL:-}" ]; then
    node scripts/reader_start_trigger.mjs --watch-file data/transit/tmp/writer-refresh.request &
fi

# Legacy local-disk mode starts the fetch/refresh worker supervisors. GCS/SMC_DB_DIR
# modes skip them (writer publishes live snapshots; reader reads from the DB).
db_mode=0
if [ -n "${SMC_DB_DIR:-}" ] || [ -n "${SMC_GCS_BASE_URL:-}" ]; then
    db_mode=1
fi
case "${SMC_GCS_ENABLED:-}" in
    ""|0|false|off|no) ;;
    *) db_mode=1 ;;
esac

if [ "$db_mode" = "0" ] && [ "${SMC_ROLE:-}" = "" ]; then
    mkdir -p data/transit/tmp
    # Clean stale worker/supervisor/fetcher processes from a previous run.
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
    start_supervisor() {
        smc_role="$1"
        pid_role="$2"
        log="$3"
        SMC_SUP_ROLE="$smc_role" SMC_SUP_LOG="$log" sh -c '
            while kill -0 "$SMC_SERVER_PID" 2>/dev/null; do
                SMC_ROLE="$SMC_SUP_ROLE" nice -n 10 ./situation-monitor >> "$SMC_SUP_LOG" 2>&1 &
                w=$!
                (
                    while kill -0 "$SMC_SERVER_PID" 2>/dev/null && kill -0 "$w" 2>/dev/null; do
                        sleep 0.2
                    done
                    if ! kill -0 "$SMC_SERVER_PID" 2>/dev/null; then
                        kill "$w" 2>/dev/null || true
                        sleep 0.3
                        kill -9 "$w" 2>/dev/null || true
                    fi
                ) &
                watcher=$!
                wait "$w" 2>/dev/null || true
                kill "$watcher" 2>/dev/null || true
                wait "$watcher" 2>/dev/null || true
                if kill -0 "$SMC_SERVER_PID" 2>/dev/null; then
                    sleep 1
                fi
            done
        ' &
        echo $! > "data/transit/tmp/supervisor-${pid_role}.pid"
    }
    start_supervisor worker transit "data/transit/tmp/worker-transit.log"
    start_supervisor refresh refresh "data/transit/tmp/worker-refresh.log"
    unset SMC_SERVER_PID
fi
exec ./situation-monitor "$@"
