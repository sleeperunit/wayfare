# Wayfare

Wayfare is an open-source, offline-first public transit and transport fare ("Tfare") mapper Progressive Web App (PWA) built for informal bus, minibus, tricycle (*keke*), shared cab, and interstate commuter networks.

Riders participate without creating an account. An ECDSA P-256 device identity generated in WebCrypto signs fare reports, route edits, and live community fare questions while preserving commuter privacy.

## Features

- **Zero-Account Participation**: Cryptographic ECDSA P-256 request signing (`X-Device-Id`, `X-Timestamp`, `X-Signature`, `Idempotency-Key`) with automatic identity recovery and zero personal identifiers.
- **Offline-First Nationwide Routing**: Bundled City Packs covering all 36 Nigerian states and FCT Abuja run inside a dedicated Web Worker (`routing.worker.ts`) for instant 1-leg Direct A-to-B routing without mobile data, paired with live OpenStreetMap place lookup and OSRM street snapping when online.
- **Dual Map Modes & Interactive Route Editing**: Switch between an offline schematic **Diagram** and an online MapLibre GL **Street Map**. Commuters can trace updated street alignments, drag or re-pin destinations, snap polylines to roads, and broadcast route-update pings to nearby riders.
- **Motion-Aware Floating Fare Orb**: AssistiveTouch-style floating action button that mutes when idle, pulses on detected ride motion, and records optional privacy-trimmed GPS tracks or `.gpx` uploads alongside fare, vehicle mode, traffic/weather conditions, boarding hints, and optional driver callouts.
- **Geo-Targeted "Ask People" Micro-Surveys**: Commuters can ask riders near a corridor (matched via H3 resolution-8 spatial cells and subscribed travel zones) for current fares. Replies are filtered with Median Absolute Deviation (MAD) outlier rejection and synced back onto the transit graph.
- **Open Transit Data Exports**: Every City Pack exposes live ETag-cached JSON bundles, ODbL-1.0 GeoJSON (`export.geojson`), and GTFS-Frequency archives (`export.gtfs.zip`).

## Repository Layout

```text
.
├── backend/                # Python 3.14 FastAPI + Granian ASGI API & PostGIS persistence
│   ├── alembic/            # Async SQLAlchemy / GeoAlchemy2 schema migrations
│   ├── src/wayfare/
│   │   ├── domain/         # Pure domain logic (routing, map-matching, MAD fares, H3 targeting)
│   │   ├── infrastructure/ # PostGIS repositories, OSRM road router, RFC 8291/8292 Web Push
│   │   └── transport/      # FastAPI routers, Pydantic v2 contracts, ECDSA auth & rate limiting
│   └── tests/              # Unit, property-based (Hypothesis), and Testcontainers PostGIS suites
├── frontend/               # React 19 + TypeScript 6 + Vite 7 + MapLibre GL + Workbox PWA
│   ├── src/                # UI components, offline router worker, IndexedDB outbox, DeviceBridge
│   ├── tests/              # Vitest unit suites
│   └── e2e/                # Playwright end-to-end & multi-viewport responsive suites
├── packs/                  # Declarative JSON City Packs, JSON Schema, and sample GPX traces
└── docs/                   # Production deployment guide and Phase 2 native bridge specification
```

## Prerequisites

- **Python** 3.13 or 3.14 with [`uv`](https://docs.astral.sh/uv/)
- **Node.js** 22+ and `npm`
- **PostgreSQL 17 + PostGIS 3.5** (via Docker or local installation)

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

For HTTPS reverse-proxy setup, managed cloud deployments, backups, and rollout procedures, see [docs/deployment.md](docs/deployment.md).

## Configuration

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | Yes | — | PostgreSQL URI (`postgres://`, `postgresql://`, or `postgresql+asyncpg://`) |
| `VAPID_PUBLIC_KEY` | Yes | — | Base64url RFC 8292 VAPID public key for Web Push |
| `VAPID_PRIVATE_KEY` | Yes | — | Base64url or PEM RFC 8292 VAPID private key |
| `VAPID_SUBJECT` | No | `mailto:ops@wayfare.local` | Contact URI (`mailto:` or `https://`) included in VAPID JWTs |
| `ENVIRONMENT` | No | `development` | `development`, `staging`, or `production` (disables `/docs` in `production`) |
| `CORS_ALLOWED_ORIGINS` | No | `http://localhost:5173` | Comma-separated allowed browser origins |
| `DEFAULT_TIMEZONE` | No | `Africa/Lagos` | IANA timezone fallback for quiet-hours enforcement |
| `RATE_LIMIT_REQUESTS_PER_MINUTE` | No | `60` | Per-device / IP token-bucket request limit |
| `SURVEY_SCHEDULER_ENABLED` | No | `true` | Enables background staleness micro-survey worker |
| `SURVEY_SCHEDULER_INTERVAL_SECONDS` | No | `1200` | Interval between background survey cycles |
| `ROAD_ROUTING_ENABLED` | No | `true` | Enables server-side OSRM street snapping for traced routes |
| `OSRM_BASE_URL` | No | `https://router.project-osrm.org` | OSRM HTTP routing base URL (point to self-hosted OSRM in high-volume prod) |
| `VITE_API_BASE_URL` | No | `""` | Frontend build-time API origin when hosting PWA and API on separate domains |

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
