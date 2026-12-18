# Nigerian place directory

City Packs describe the transit graph. The PostGIS directory supplies search candidates for routes and fares. Importing or approving a place does **not** create a boarding stop, route, vehicle or price. A point can be a building, a polygon interior or the midpoint of a named road, not necessarily an entrance.

## Using the directory

- Type at least three characters. Add a ward, city, LGA or state to distinguish namesakes. A selected state is a ranking preference, not a filter. Choose the intended result or drop a pin on Street Map.
- Online, Wayfare searches the directory and saved places. For sparse results it also queries Photon with the text and optional selected state's centre, not the device's GPS position. Set `VITE_PHOTON_URL` to a suitable production service. The public demo is not a bulk geocoder.
- In **Settings → Offline places by state**, choose **Download places** or **Refresh places**. This saves a searchable index, not map tiles or road directions. A cancelled, malformed, empty or stale download leaves the last complete index available. Refresh older downloads to pick up new records, mapped LGAs and pin warnings.
- **Check pin** is a prompt, not a correction. An Overture point more than 30 km from the median coordinates of its listed locality is flagged when that locality has at least 20 distinct coordinate pairs. A city and an LGA can legitimately have different names. Historical GRID3 schools are marked **2020 listing**. Neither flagged nor historical directory results are automatically selected from typed text.
- Google Maps is not the data source. Open datasets have gaps, duplicates, outdated entries and occasional inaccurate pins. Do not copy Google-only listings into the offline directory; see [Google Places policies](https://developers.google.com/maps/documentation/places/web-service/policies).

## Reference publication

The December 2026 development publication had the following **source record** counts after filtering. They are not counts of unique establishments. Nearby namesakes can be merged at search time, and other locations with the same name remain separate.

| Source | Records | Scope |
| --- | ---: | --- |
| Overture Maps Foundation Places `2026-12-16.0` | 77,687 | Businesses, amenities, landmarks and addresses |
| OpenStreetMap | 46,238 | HOT Nigeria snapshot dated 2026-12-01 plus a separately checked bus stop |
| GRID3, Schools in Nigeria (2020) | 107,600 | Historical school names, wards and points |
| **Total** | **231,525** | **36 states and the FCT** |

There were 117,743 records with `school` in their category and 4,472 records in Abia. [Agbama Housing Estate 1st Transformer](https://www.openstreetmap.org/node/14159000201) is `osm:node/14159000201`. An address mentioning Low Cost Housing Estate is not proof of the estate's entrance. The Umuahia pack marks that entrance unverified.

## Prepare the database and inputs

Follow the [backend setup](README.md#quickstart-local-development). Run the commands below from `backend/` with the configured database, `uv`, and GDAL `ogr2ogr` with GeoJSONSeq, ESRI Shapefile and Parquet support. The reference extraction used GDAL 3.13.1. Raw files, checkpoints and normalized extracts belong under `.directory/` at the repository root, which is excluded from Git and Docker. They are **not** installed by migrations. Keep a verified copy of each input and its licence when deploying to a different database.

```sh
mkdir -p ../.directory
uv sync --locked
uv run --locked alembic upgrade head
```

Use [geoBoundaries gbOpen NGA ADM1](https://www.geoboundaries.org/api/current/gbOpen/NGA/ADM1/) `gjDownloadURL` for `states.geojson` and [ADM2](https://www.geoboundaries.org/api/current/gbOpen/NGA/ADM2/) `simplifiedGeometryGeoJSON` for `districts.geojson`. The reference boundaries are GRID3, 2022, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). We derive state and LGA labels by containment, not nearest-neighbour guessing. A point outside the state polygons is excluded. Small boundary mismatches can leave the LGA blank. The importer validates 37 state/FCT and 774 LGA polygons.

Reference SHA-256 checksums (upstream `current` links can change):

```text
8ee6ff535c6b56ff4455dd45c851bde96b91870255a1176c55457dfb4b4fc8d7  states.geojson
9c8caf521754ec036594dec3d8e429b49703b3f371e734228f36aa39165abc31  districts.geojson
0ce0859e2ae19e3ead3e122f3e262050c8462d4f4a94763e571a9a1fd025cdf8  overture.jsonl
772e19060232755cc16175edf01c29fcdbb2efebde7130117e083690994a5ad8  education.zip
```

### Overture Places

Use the two Nigeria-intersecting Parquet shards from the [pinned STAC collection](https://stac.overturemaps.org/2026-12-16.0/places/place/collection.json) or use `wayfare.overture --release-root` with the public HTTPS mirror root ending in `/release` instead of both `--input` arguments. The range downloader uses version-specific row groups and checks the Parquet footers; never reuse the offsets for another release.

```sh
uv run --locked python -m wayfare.overture \
  --input ../.directory/part-00005-e973ebe2-316f-57d7-92d6-f2a3a03d5af4-c000.zstd.parquet \
  --input ../.directory/part-00008-1989284b-53df-59af-bc74-a6eb9acd4043-c000.zstd.parquet \
  --output ../.directory/overture.jsonl
uv run --locked python -m wayfare.directory --source overture \
  --states ../.directory/states.geojson --districts ../.directory/districts.geojson \
  --input ../.directory/overture.jsonl --minimum 77000
```

The default policy requires an NG address, a point in the geographic guard, confidence of at least 0.6, no non-open status and eligible providers. Preserve [Overture attribution](https://docs.overturemaps.org/attribution/#places), [CDLA-Permissive-2.0](https://cdla.dev/permissive-2-0/) and [CC0](https://creativecommons.org/publicdomain/zero/1.0/) notices. Foursquare is excluded by default; do not enable `--include-apache` without supplying the corresponding Apache 2.0 licence and Foursquare notice. Refreshing a changed Overture publication also refreshes derived distance warnings in the same transaction.

### OpenStreetMap

© OpenStreetMap contributors, [ODbL 1.0](https://www.openstreetmap.org/copyright). Download the JSON **catalogue responses** from HOT via HDX into `../.directory/` using the local names below. Recheck dates, licences, hashes and sizes at each refresh.

| Catalogue file | HDX package |
| --- | --- |
| `health.json` | [Health facilities](https://data.humdata.org/api/3/action/package_show?id=hotosm_nga_health_facilities) |
| `cultural.json` | [Cultural places](https://data.humdata.org/api/3/action/package_show?id=hotosm_nga_cultural_places) |
| `schools.json` | [Education facilities](https://data.humdata.org/api/3/action/package_show?id=hotosm_nga_education_facilities) |
| `poi.json` | [Points of interest](https://data.humdata.org/api/3/action/package_show?id=hotosm_nga_points_of_interest) |
| `settlements.json` | [Populated places](https://data.humdata.org/api/3/action/package_show?id=hotosm_nga_populated_places) |

```sh
uv run --locked python -m wayfare.osm --catalog ../.directory/health.json --output ../.directory/health.geojsonl --cache-dir ../.directory/ranges
uv run --locked python -m wayfare.osm --catalog ../.directory/cultural.json --output ../.directory/cultural.geojsonl --cache-dir ../.directory/ranges
uv run --locked python -m wayfare.osm --catalog ../.directory/schools.json --output ../.directory/schools.geojsonl --cache-dir ../.directory/ranges
uv run --locked python -m wayfare.osm --catalog ../.directory/poi.json --output ../.directory/poi.geojsonl --cache-dir ../.directory/ranges
uv run --locked python -m wayfare.osm --catalog ../.directory/settlements.json --output ../.directory/settlements.geojsonl --cache-dir ../.directory/ranges
```

Run the same command after a network failure to reuse verified ranges for that URL, ETag and size. A changed ETag needs fresh catalogue metadata. Never import a partial ZIP or PBF. Checkpoints may be removed after verification.

The HOT themes do not cover every bus stop. For the reference stop, convert the public [OSM node](https://api.openstreetmap.org/api/0.6/node/14159000201.json) to GeoJSONSeq, keeping its source ID, tags and point only:

```sh
uv run --locked python -c '
import json
from pathlib import Path
import httpx

response = httpx.get("https://api.openstreetmap.org/api/0.6/node/14159000201.json", timeout=10)
node = response.raise_for_status().json()["elements"][0]
feature = {
    "type": "Feature",
    "properties": {**node["tags"], "id": "node/" + str(node["id"])},
    "geometry": {"type": "Point", "coordinates": [node["lon"], node["lat"]]},
}
Path("../.directory/agbama.geojsonl").write_text(json.dumps(feature) + "\n")'
uv run --locked python -m wayfare.directory --source osm \
  --states ../.directory/states.geojson --districts ../.directory/districts.geojson \
  --input ../.directory/health.geojsonl --input ../.directory/cultural.geojsonl \
  --input ../.directory/agbama.geojsonl --input ../.directory/schools.geojsonl \
  --input ../.directory/poi.geojsonl --input ../.directory/settlements.geojsonl --minimum 46000
```

Overlapping themes share OSM IDs; the first occurrence in a publication wins. Give the specific themes priority. Generic residential polygon labels and unnamed features without a usable address are not indexed.

### GRID3 schools

Source: eHealth Africa and Proxy Logics. 2020. *Schools in Nigeria*. Geo-Referenced Infrastructure and Demographic Data for Development ([GRID3](https://grid3.gov.ng/)). [HDX catalogue](https://data.humdata.org/dataset/nigeria-education-facilities), CC BY. The reference date is December 2020, not the archive's later packaging date. Download [Nigeria_-_Schools.zip](https://data.humdata.org/dataset/ec228c18-8edc-4f3c-94c9-a6b946af7229/resource/8dcb7188-16f2-447a-b006-1895e450bf11/download/nigeria_-_schools.zip) as `../.directory/education.zip`; verify the digest before converting it. Project only the approved columns; do not export editor identities, student or teacher counts.

```sh
ogr2ogr -f GeoJSONSeq -select globalid,name,poi_type,wardname -lco COORDINATE_PRECISION=8 \
  ../.directory/grid3-schools.geojsonl /vsizip/../.directory/education.zip/Nigeria_-_Schools.shp
uv run --locked python -m wayfare.directory --source grid3 \
  --states ../.directory/states.geojson --districts ../.directory/districts.geojson \
  --input ../.directory/grid3-schools.geojsonl --minimum 105000
```

`grid3` is for this school release only. Update the schema, credit, year and UI together before using a newer release. Ward names are searchable as locality; state and LGA come from the coordinates. A school point does not confirm current operation or a safe entrance.

## Refresh and review

- Review new releases periodically. Compare counts, state coverage, licences and representative pins with the last accepted snapshot, preferably in a separate database first. The example minimums apply to the reference publication, not arbitrary regional imports.
- Default publication upserts only supplied source IDs, with no deletions. `--state abia` limits an import to that state. An existing ID cannot move between states in a scoped import. A malformed, undersized or failed batch rolls back. An unchanged replay does not advance the directory version.
- Only use `--replace` with a **complete** source snapshot for the intended scope and an explicit `--minimum` above 1. Missing IDs in that scope are retired. Replacements shrinking the count by more than 10% are refused. Never replace OSM from one theme alone or replace reviewed community places with a partial file.
- Search: `GET /api/v1/places/search?q=Agbama&state=abia`. Download: `GET /api/v1/places/offline?state=abia&limit=1000`. Follow `next_cursor` as `after` until null. On HTTP 409 discard the staged pages and restart. Keep per-record attribution and distribute the [source and licence page](frontend/public/place-sources.html) with the data.
- To suggest a missing public landmark, go online, tap **Street Map**, drop a pin and choose **Suggest a place**. GPS fixes are not automatically submitted. `POST /api/v1/places/reports` requires a signed device request and an idempotency key. Reusing the same key for different content returns HTTP 409. Pending and rejected pins do not appear in searches or downloads.
- Operators: `uv run --locked python -m wayfare.review_places --list` lists the oldest 100 pending reports without device IDs. Check the public name, alias, category, coordinates, duplicate entries and permission to publish. Reject private addresses or personal details. Use `--reject` followed by the report UUID to reject, or `--approve` followed by its UUID and `--states ../.directory/states.geojson --districts ../.directory/districts.geojson` to approve. Approval checks containment, publishes one `community:` record and advances the snapshot atomically. There is no public approval endpoint.

```sql
SELECT source, count(*) AS records, count(DISTINCT state) AS regions
FROM directory_places GROUP BY source ORDER BY source;
SELECT state, count(*) AS records, count(*) FILTER (WHERE kind ILIKE '%school%') AS school_records
FROM directory_places GROUP BY state ORDER BY state;
```
