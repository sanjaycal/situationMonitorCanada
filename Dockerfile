# syntax=docker/dockerfile:1.7
#
# Situation Monitor Canada — multi-stage image.
#
#   frontend      Node build of the Svelte/Vite app + precompressed .br/.gz siblings
#   backend-build Ubuntu 24.04 + Blood compiler (prebuilt release) -> ./situation-monitor
#   runtime       Ubuntu 24.04 + Node (for worker scripts) + binary + dist; no data baked in
#
# Prepared data is NOT baked into the image or the repo. The same image runs
# both Cloud Run services (Addendum 31):
#   * reader (default, SMC_SERVICE_ROLE=reader): Blood server + frontend dist;
#     answers immediately, never downloads the data archive, and reads tiles /
#     API artifacts / live snapshots from the GCS DB (smc-db/ prefix) or a
#     local SMC_DB_DIR / mounted legacy backend/data for local dev.
#   * writer (SMC_SERVICE_ROLE=writer): Node writer_server.mjs; triggered by the
#     reader's startup signal (POST /internal/update with X-SMC-Writer-Secret),
#     builds all tiles + RNF streams via build_tiles.mjs and uploads them with
#     derived artifacts, live snapshots and the catalog (last) to the GCS DB.
#
# Local legacy run (mounted data dir, original worker supervisors):
#   docker run -p 8787:8787 -v "$PWD/backend/data:/app/backend/data" \
#     ghcr.io/sanjaycal/situationmonitorcanada:latest
# Writer role (cloud): SMC_SERVICE_ROLE=writer, SMC_WRITER_SECRET,
#   SMC_GCS_BUCKET, SMC_SOURCE_URL (default smc-data.tar.gz), live API keys.

ARG BLOOD_VERSION=0.0.25
ARG NODE_IMAGE=node:24-bookworm-slim

# --------------------------------------------------------------------- frontend
FROM ${NODE_IMAGE} AS frontend
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/index.html frontend/vite.config.js ./
COPY frontend/src ./src
RUN npm run build
# Precompress dist into .br/.gz siblings (backend/data is not present here, so
# compress_assets only walks frontend/dist).
COPY backend/scripts/compress_assets.mjs /src/backend/scripts/compress_assets.mjs
RUN node /src/backend/scripts/compress_assets.mjs

# ----------------------------------------------------------------- backend-build
FROM ubuntu:24.04 AS backend-build
ARG BLOOD_VERSION
ARG TARGETARCH
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl git clang libc6-dev binutils \
    && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
        amd64) blood_arch="linux-x86_64" ;; \
        arm64) blood_arch="linux-arm64" ;; \
        *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/blood.tar.gz \
        "https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/blood-${BLOOD_VERSION}-${blood_arch}.tar.gz"; \
    mkdir -p /opt/blood; \
    tar -xzf /tmp/blood.tar.gz -C /opt/blood; \
    rm /tmp/blood.tar.gz; \
    chmod +x /opt/blood/blood /opt/blood/blood-dev; \
    ln -s /opt/blood/blood /usr/local/bin/blood; \
    ln -s /opt/blood/blood-dev /usr/local/bin/blood-dev; \
    blood --version
WORKDIR /src/backend
COPY backend/package.blood backend/package.lock ./
COPY backend/*.blood ./
RUN blood pkg fetch && blood build -o situation-monitor

# ----------------------------------------------------------------------- runtime
FROM ubuntu:24.04 AS runtime
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates libstdc++6 tzdata tar gzip \
    && rm -rf /var/lib/apt/lists/*

# Node.js runtime for the writer service + transit/compression helpers (and the
# Blood live workers spawned by the writer). Copied from the official Node image.
COPY --from=frontend /usr/local/bin/node /usr/local/bin/node
RUN node --version

WORKDIR /app
COPY --from=backend-build /src/backend/situation-monitor /app/backend/situation-monitor
# All runtime helpers: build_tiles.mjs + tile/ helpers, writer_server/pipeline,
# reader_start_trigger, transit workers/prefetcher/static extractor, compression.
# Legacy docker_data_bootstrap.mjs remains in the tree but is not invoked.
COPY backend/scripts/ /app/backend/scripts/
COPY --from=frontend /src/frontend/dist /app/frontend/dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh /app/backend/situation-monitor \
    && mkdir -p /app/backend/data /app/backend/scripts

WORKDIR /app/backend
ENV PORT=8787 \
    BIND=0.0.0.0 \
    FRONTEND_DIST=/app/frontend/dist \
    NODE_ENV=production
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "const p=process.env.PORT||8787;const r=String(process.env.SMC_SERVICE_ROLE||'reader');const u=r.includes('writer')?'/healthz':'/api/status';fetch('http://127.0.0.1:'+p+u).then(x=>process.exit(x.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
