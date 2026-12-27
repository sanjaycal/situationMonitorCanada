#!/bin/sh
# Pack the prepared static data needed to serve the app into a tar.gz archive
# suitable for SMC_DATA_URL / Google Cloud Storage / Cloud Run startup bootstrap.
#
#   backend/scripts/pack_data.sh [output.tar.gz]
#
# Includes backend/data/derived (elections, bases, city hydrography, rivers,
# roads, labels) with its .br/.gz siblings AND the extracted static GTFS caches
# (transit/<city>/static: stops/routes/trips/shapes — not raw downloads), so a
# fresh container does not have to download all agency GTFS zips on cold start.
# Runtime caches, live/ready artifacts and secrets (transit/keys.json,
# transit/tmp) are NOT included — workers rebuild/populate them. The archive
# contains data owned by Elections Canada / NRCan / StatCan / provincial
# agencies / transit agencies; host it where your deployment can fetch it and
# keep SMC_DATA_SHA256 in sync.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
BACKEND=$(cd "$HERE/.." && pwd)
OUT=${1:-"$PWD/smc-data.tar.gz"}
mkdir -p "$(dirname "$OUT")"
if [ ! -d "$BACKEND/data/derived" ]; then
  echo "pack_data: missing $BACKEND/data/derived (prepare data first)" >&2
  exit 1
fi
set -- derived
for d in "$BACKEND"/data/transit/*/static; do
  [ -d "$d" ] || continue
  city=$(basename "$(dirname "$d")")
  set -- "$@" "transit/${city}/static"
done
echo ">> packing prepared data ($*) into $OUT"
tar -czf "$OUT" -C "$BACKEND/data" "$@"
ls -lh "$OUT"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$OUT"
else
  node -e "const c=require('crypto'),f=require('fs');const h=c.createHash('sha256');h.update(f.readFileSync(process.argv[1]));console.log(h.digest('hex')+'  '+process.argv[1])" "$OUT"
fi
echo ">> set SMC_DATA_URL to a URL serving this archive and SMC_DATA_SHA256 to the hash above"
