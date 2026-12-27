# syntax=docker/dockerfile:1.7
#
# Situation Monitor Canada — multi-stage image.
#
#   frontend      Node build of the Svelte/Vite app + precompressed .br/.gz siblings
#   backend-build Ubuntu 24.04 + Blood compiler (prebuilt release) -> ./situation-monitor
#   runtime       Ubuntu 24.04 + Node (for worker scripts) + binary + dist; no data baked in
#
# Prepared data (elections, base map, city hydrography, caches, API keys) is NOT in
# the image or the repo: mount a prepared backend/data directory at /app/backend/data.
#
#   docker run -p 8787:8787 -v "$PWD/backend/data:/app/backend/data" \
#     ghcr.io/sanjaycal/situationmonitorcanada:latest

ARG BLOOD_VERSION=0.0.25
ARG NODE_IMAGE=node:24-bookworm-slim
# Optional build-time data pull (archive whose contents are relative to
# backend/data, e.g. derived/). Not set -> image is built without data.
ARG SMC_DATA_URL=""
ARG SMC_DATA_SHA256=""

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

# -------------------------------------------------------------------------- data
# Pull the prepared data archive at build time when SMC_DATA_URL is provided
# (https://, http:// or gs://bucket/key). Otherwise this stage is empty and the
# runtime image starts without data (mount backend/data or set SMC_DATA_URL).
FROM ubuntu:24.04 AS data
ARG SMC_DATA_URL
ARG SMC_DATA_SHA256
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tar gzip \
    && rm -rf /var/lib/apt/lists/*
COPY --from=frontend /usr/local/bin/node /usr/local/bin/node
COPY backend/scripts/docker_data_bootstrap.mjs /usr/local/lib/smc/docker_data_bootstrap.mjs
WORKDIR /app/backend
RUN set -eu; \
    mkdir -p data; \
    if [ -n "${SMC_DATA_URL:-}" ]; then \
        SMC_DATA_DIR=/app/backend/data SMC_DATA_URL="$SMC_DATA_URL" \
            SMC_DATA_SHA256="${SMC_DATA_SHA256:-}" \
            node /usr/local/lib/smc/docker_data_bootstrap.mjs; \
    else \
        echo "SMC_DATA_URL not set - building image without prepared data"; \
    fi

# ----------------------------------------------------------------------- runtime
FROM ubuntu:24.04 AS runtime
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates libstdc++6 tzdata tar gzip \
    && rm -rf /var/lib/apt/lists/*

# Node.js runtime for the background worker helper scripts (fetchers, prefetcher,
# static-GTFS extractor, cache compression). Copied from the official Node image.
COPY --from=frontend /usr/local/bin/node /usr/local/bin/node
RUN node --version

WORKDIR /app
COPY --from=backend-build /src/backend/situation-monitor /app/backend/situation-monitor
COPY backend/scripts/transit_prefetch.mjs \
     backend/scripts/transit_fetch.mjs \
     backend/scripts/transit_static.mjs \
     backend/scripts/compress_files.mjs \
     backend/scripts/compress_assets.mjs \
     backend/scripts/docker_data_bootstrap.mjs \
     /app/backend/scripts/
COPY --from=frontend /src/frontend/dist /app/frontend/dist
COPY --from=data /app/backend/data /app/backend/data
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh /app/backend/situation-monitor \
    && mkdir -p /app/backend/data /app/backend/scripts

WORKDIR /app/backend
ENV PORT=8787 \
    BIND=0.0.0.0 \
    FRONTEND_DIST=/app/frontend/dist \
    NODE_ENV=production
VOLUME ["/app/backend/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
