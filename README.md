# Wayfare

Wayfare is an offline-first transport discovery and fare-mapping platform for Nigeria's informal transit networks. It helps commuters find routes, compare fares, and share local transport updates across danfo buses, minibuses, keke, shared taxis, and interstate transport.

Built around community-contributed data and offline routing, Wayfare makes navigating Nigeria's fragmented transport networks easier, even when mobile connectivity is unreliable.

## Features

- **No Account Required**: Participate without registering or sharing personal information. Device-based ECDSA P-256 request signing, automatic identity recovery, and idempotent requests provide secure participation without conventional user accounts.

- **Place search**: Search for schools, markets, estates, streets and other landmarks alongside the transit stops in City Packs. Selecting a state prioritizes local matches without hiding the rest of Nigeria. Save a state under **Settings → Offline places by state** to search its directory offline. Check the mapped area before selecting a result. Missing a public landmark? Drop a pin on **Street Map** and choose **Suggest a place** to send it for review.

- **Offline-First Route Discovery**: City Packs cover selected transport hubs in all 36 states and the FCT. Directory pins do not establish a transit service or a fare. A `+` after the price means some legs are unpriced. OSRM road previews are driving estimates, not verified transit or pedestrian directions.

- **Interactive Route Mapping**: Both Diagram and Street Map use road previews when online. If a pin is off-road, the mapped driving section is shown separately from dashed access gaps. These gaps are not walking directions. Without a road shape, Wayfare shows the pins rather than drawing an invented driving route. A new community trace records geometry only; vehicle modes and fares come from separate reports.

- **Road previews**: `POST /api/v1/routes/trace-preview` keeps a 25 m snap limit. For two-point display previews only, `include_road_section: true` also permits a separate `road_section` with gaps up to 250 m or 10% of the straight-line distance per end, whichever is smaller. In that case `snapped_to_roads` is false and `coordinates` still contains the requested pins. This never applies to stored geometry or intermediate stops.

- **Route Results**: The offline router and `GET /api/v1/routes/search` distinguish direct rides, connections and estimates. Read `legs` in order, including walking transfers. `transfer_count` counts changes between rides. Check `is_inferred` on each leg and `has_unpriced_legs` before treating the sum of known fares as the full trip price.

- **Community-Powered Fare Updates**: Record fares alongside transport modes, traffic conditions, boarding information, and optional GPS tracks. Select both locations to ask commuters about a fare. Choose travel areas, pause incoming fare questions, or turn notifications on and off in Settings.

- **Saved Reports**: Temporary failures are retried automatically while online and when connectivity returns. In Settings, retry pending reports or review rejected ones before discarding the saved copy.

- **Privacy-Conscious Journey Recording**: Use the floating fare control to record optional journey details, including privacy-trimmed GPS tracks and GPX imports, without requiring continuous location sharing.

- **Open Transit Data**: Every City Pack exposes cached JSON data, ODbL-licensed GeoJSON exports, and GTFS-Frequency archives for interoperability and further development.

## Repository Layout

```text
.
├── backend/                # Python 3.13+ FastAPI + Granian ASGI API & PostGIS persistence
│   ├── alembic/            # Async SQLAlchemy / GeoAlchemy2 schema migrations
│   ├── src/wayfare/
│   │   ├── domain/         # Pure domain logic (routing, map-matching, MAD fares, H3 targeting)
│   │   ├── infrastructure/ # PostGIS repositories, OSRM road router, RFC 8291/8292 Web Push
│   │   └── transport/      # FastAPI routers, Pydantic v2 contracts, ECDSA auth & rate limiting
│   └── tests/              # Unit, property-based (Hypothesis), and Testcontainers PostGIS suites
├── docker/                 # Container Dockerfiles for Docker Compose builds (backend & frontend)
├── frontend/               # React 19 + TypeScript 6 + Vite 7 + MapLibre GL + Workbox PWA
│   ├── src/                # UI components, offline router worker, IndexedDB outbox, DeviceBridge
│   ├── tests/              # Vitest unit suites
│   └── e2e/                # Playwright end-to-end & multi-viewport responsive suites
└── packs/                  # Declarative JSON City Packs, JSON Schema, and sample GPX traces
```

## Prerequisites

- **Python** 3.13 or 3.14 with [`uv`](https://docs.astral.sh/uv/)
- **Node.js** 22+ and `npm`
- **PostgreSQL 16+ with PostGIS 3.5+** (local Docker Compose uses `postgis/postgis:17-3.5-alpine`)

## Quickstart (Local Development)

No paid external API keys are required.

### 1. Configure Environment & VAPID Keys

```bash
cp .env.example .env
cd backend
uv sync
uv run python -m wayfare.cli generate-vapid
```

Copy the printed `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` values into `.env` at the repository root.

### 2. Start PostGIS & Run Migrations

```bash
# Start PostgreSQL 17 + PostGIS 3.5
docker compose up -d postgis

# Or without Docker Compose:
# docker run -d --name wayfare-postgis \
#   -e POSTGRES_USER=wayfare -e POSTGRES_PASSWORD=wayfare -e POSTGRES_DB=wayfare \
#   -p 5432:5432 postgis/postgis:17-3.5-alpine

cd backend
uv run alembic upgrade head
uv run granian --interface asgi --host 127.0.0.1 --port 8000 --factory wayfare.main:create_app
```

City Packs in `packs/*.json` are seeded automatically on startup. Check readiness at `http://127.0.0.1:8000/health/ready`.

The nationwide directory is a separate import, not bundled in Git or seeded at startup. See [Place directory operations](PLACE_DIRECTORY.md) for source preparation, safe refreshes, offline downloads and landmark review. Without an import, search still has bundled stops and the online Photon fallback.

### 3. Start the Frontend PWA

```bash
cd frontend
npm ci
npm run dev
```

Open `http://127.0.0.1:5173`. Vite proxies `/api` and `/health` requests to `http://127.0.0.1:8000`.

## Full-Stack Container Run

To build and run PostGIS, the Granian API, and the Nginx-hosted production PWA (`http://127.0.0.1:8080`):

```bash
cp .env.example .env
# Populate VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY in .env
docker compose up -d --build
```

## Configuration

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | Yes | — | PostgreSQL URI (`postgres://`, `postgresql://`, or `postgresql+asyncpg://`; `sslmode=` auto-normalized) |
| `VAPID_PUBLIC_KEY` | Yes | — | Base64url RFC 8292 VAPID public key for Web Push |
| `VAPID_PRIVATE_KEY` | Yes | — | Base64url or PEM RFC 8292 VAPID private key |
| `VAPID_SUBJECT` | No | `mailto:ops@wayfare.local` | Contact URI (`mailto:` or `https://`) included in VAPID JWTs |
| `ENVIRONMENT` | No | `development` | `development`, `staging`, or `production` (disables `/docs` in `production`) |
| `CORS_ALLOWED_ORIGINS` | No | `http://localhost:5173` | Comma-separated allowed browser origins |
| `DEFAULT_TIMEZONE` | No | `Africa/Lagos` | IANA timezone fallback for quiet-hours enforcement |
| `LOG_LEVEL` | No | `INFO` | Structured JSON log verbosity (`DEBUG`, `INFO`, `WARNING`, `ERROR`) |
| `PACKS_DIRECTORY` | No | `../packs` | Path to declarative City Pack JSON files (auto-resolved from repo root if unset) |
| `RATE_LIMIT_REQUESTS_PER_MINUTE` | No | `60` | Per-device / IP token-bucket request limit |
| `SURVEY_SCHEDULER_ENABLED` | No | `true` | Enables background staleness micro-survey worker |
| `SURVEY_SCHEDULER_INTERVAL_SECONDS` | No | `1200` | Interval between background survey cycles |
| `ROAD_ROUTING_ENABLED` | No | `true` | Enables server-side OSRM previews and street snapping for traced routes |
| `OSRM_BASE_URL` | No | `https://router.project-osrm.org` | OSRM HTTP routing base URL (point to self-hosted OSRM in high-volume prod) |
| `VITE_OSRM_BASE_URL` | No | `https://router.project-osrm.org` | Browser fallback for static deployments when the preview API returns 404. Road preview sends ordered coordinates to the configured routing service. Dashed lines on Street Map are approximate, not directions. |
| `VITE_PHOTON_URL` | No | `https://photon.komoot.io/api/` | Photon-compatible search endpoint. The [demo server](https://github.com/komoot/photon#demo-server) is for very occasional searches only. Use a managed or self-hosted instance for production. The browser sends typed search text and the selected state's center, not a GPS bias. |
| `VITE_API_BASE_URL` | No | `""` | Frontend build-time API origin when hosting PWA and API on separate domains |
| `VITE_GITHUB_REPO_URL` | No | `https://github.com/sleeperunit/wayfare` | Frontend build-time GitHub repository URL for the topbar link and star button |

## Verification & Testing

```bash
# Backend formatting, lint, strict static types, and unit + PostGIS integration tests
cd backend
uv run ruff format --check src tests alembic
uv run ruff check src tests alembic
uv run mypy --strict src tests
uv run pytest -v --tb=short

# Frontend TypeScript check, Vitest unit tests, production PWA build, and Playwright E2E
cd ../frontend
npm run typecheck
npm run test -- --run
npm run build
npx playwright test
```

## Contributing & Adding City Packs

1. Use an existing pack in `packs/` (such as `packs/ng-rivers-ph.json`) as a template.
2. Define canonical stops (`landmarks`) and road-aligned `seed_corridors`, then validate against `packs/schema/city_pack.schema.json`.
3. Follow the code quality, accessibility, and commit conventions in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

- **Source Code**: MIT License ([LICENSE](LICENSE))
- **Transit Datasets, City Packs, GeoJSON & GTFS Exports**: Open Data Commons Open Database License v1.0 — ODbL-1.0 ([DATA_LICENSE](DATA_LICENSE))
- **Imported places**: Source-specific [credits and licences](frontend/public/place-sources.html). Preserve the per-record attribution and accompanying terms when redistributing directory data.
