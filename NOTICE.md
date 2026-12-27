# Data ownership and third-party licences

**The GNU Affero General Public License v3.0 (AGPL-3.0) in [LICENSE](LICENSE) applies to
the source code in this repository only. It does not apply to any third-party data.**

No data is redistributed in this repository: prepared datasets, live caches and API keys
live under `backend/data/` and the built frontend under `frontend/dist/`, all of which
are git-ignored. The data displayed by a running deployment **belongs to its respective
owners** and is used under each owner's own licence/terms; nothing in this project's
licence grants any rights to that data beyond those terms.

Main data owners and terms (non-exhaustive — see [README.md](README.md#data-sources-and-credits)
and the in-app `/credits` page for the full, current list and links):

- **Elections Canada** — election results, poll-by-poll data and electoral-district /
  polling-division boundaries: Open Government Licence – Canada.
- **Natural Resources Canada** — Atlas of Canada National Scale Data 1:1,000,000
  (Landmass, Waterbodies, Islands, BoundaryLines, Rivers): Open Government Licence – Canada.
- **Statistics Canada** — National Road Network (NRN): Open Government Licence – Canada.
- **Environment and Climate Change Canada** — MSC GeoMet weather alerts and SWOB
  real-time surface observations: Open Government Licence – Canada.
- **Provincial temperature networks** — MELCCFP Réseau de surveillance du climat du
  Québec (RSCQ) via Données Québec; Manitoba Agriculture AgriMaps: as published by their owners.
- **Provincial hydrography** for accurate city water overlays — Ontario Hydro Network
  (OGL–Ontario), BC Freshwater Atlas / TRIM (OGL–BC), Alberta Base Waterbody / Stream
  (OGL–Alberta), Québec GRHQ (CC-BY 4.0). (While a transition is in progress the city
  overlay may still use OpenStreetMap water polygons — © OpenStreetMap contributors,
  Open Database License ODbL 1.0 — as noted in `/credits`.)
- **Transit agencies** — GTFS schedules and GTFS-Realtime feeds from TTC / City of
  Toronto, BC Transit, Calgary Transit / City of Calgary, Edmonton Transit Service /
  City of Edmonton, Grand River Transit / Region of Waterloo, TransLink, OC Transpo,
  STM: under the respective agency/municipal open-data terms, as listed in `/credits`.
- **Fonts / libraries** — Share Tech Mono (SIL OFL), Mapbox earcut (ISC), Svelte/Vite
  and other dependencies under their own licences.

If you reuse or deploy this project, keep the attributions and comply with each data
owner's terms for data you fetch. The project does not claim ownership of any of it.
