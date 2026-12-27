#!/bin/sh
# Container entrypoint: starts the artifact server plus the transit/refresh
# worker supervisors (same process model as run.sh, without the build/compress
# steps — the binary and compressed frontend assets are baked into the image).
set -eu
cd /app/backend

# Pull prepared data into backend/data when SMC_DATA_URL is set at runtime
# (skipped when data is already baked into the image or mounted, or when
# SMC_DATA_URL is unset). Build-time pulls happen in the Dockerfile data stage.
node /app/backend/scripts/docker_data_bootstrap.mjs

if [ "${SMC_ROLE:-}" = "" ]; then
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
