# Production Deployment Guide

Wayfare consists of three runtime components:

1. **PostgreSQL 17 + PostGIS 3.5** — spatial storage for stop zones, road-snapped transit corridors, anonymous ECDSA device keys, fare submissions, and the transactional Web Push outbox.
2. **Wayfare API (`backend/`)** — Python 3.14 FastAPI application served by Granian (`--interface asgi`), running background outbox delivery and staleness micro-survey workers inside its lifespan.
3. **Wayfare PWA (`frontend/`)** — static React + Workbox bundle (`dist/`) requiring **HTTPS** in production so browsers enable Service Workers, WebCrypto, Geolocation, DeviceMotion, and Web Push (`PushManager`).

---

## 1. Pre-Deployment Checklist

1. **Generate production VAPID keys** (run once and store in your secret manager):
   ```bash
   cd backend
   uv run python -m wayfare.cli generate-vapid
   ```
2. **Configure production environment variables**:
   - `ENVIRONMENT=production` (disables `/docs`, `/redoc`, and `/openapi.json`)
   - `DATABASE_URL=postgresql+asyncpg://<user>:<strong-password>@<db-host>:5432/wayfare` (standard `postgres://` and `postgresql://` URIs from managed cloud providers are also normalized automatically)
   - `VAPID_PUBLIC_KEY=<generated-public-key>`
   - `VAPID_PRIVATE_KEY=<generated-private-key>`
   - `VAPID_SUBJECT=mailto:ops@yourdomain.com`
   - `CORS_ALLOWED_ORIGINS=https://wayfare.yourdomain.com`
   - `OSRM_BASE_URL=https://router.project-osrm.org` (or your self-hosted `osrm-backend` instance for high traffic)

---

## 2. Option A: Single-Server VPS with Docker Compose + Automatic HTTPS (Recommended)

This topology hosts the PWA and API under a single HTTPS origin (`https://wayfare.yourdomain.com`), eliminating cross-origin preflight overhead.

### Step 1: Provision Server & Clone Repository

On an Ubuntu 24.04 / Debian 12 VPS (2 vCPU, 2-4 GB RAM) with Docker Engine and Docker Compose plugin installed:

```bash
git clone <your-repo-url> /opt/wayfare
cd /opt/wayfare
cp .env.example .env
```

Edit `/opt/wayfare/.env`:

```dotenv
ENVIRONMENT=production
POSTGRES_USER=wayfare
POSTGRES_PASSWORD=<strong-random-db-password>
POSTGRES_DB=wayfare
VAPID_PUBLIC_KEY=<your-vapid-public-key>
VAPID_PRIVATE_KEY=<your-vapid-private-key>
VAPID_SUBJECT=mailto:ops@yourdomain.com
CORS_ALLOWED_ORIGINS=https://wayfare.yourdomain.com
LOG_LEVEL=INFO
RATE_LIMIT_REQUESTS_PER_MINUTE=90
```

In `docker-compose.yml`, bind host ports to loopback so only your TLS reverse proxy is internet-exposed:

- Change `"5432:5432"` to `"127.0.0.1:5432:5432"` (or remove `ports:` on `postgis`)
- Change `"8000:8000"` to `"127.0.0.1:8000:8000"`
- Change `"8080:8080"` to `"127.0.0.1:8080:8080"`

### Step 2: Launch the Stack

```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8080/health/ready
```

The `frontend` Nginx container (`frontend/nginx.conf`) serves static assets with immutable caching on `/assets/`, `no-cache` on `/sw.js` and `/manifest.webmanifest`, and proxies `/api/` and `/health/` to `backend:8000`.

### Step 3: Terminate HTTPS with Caddy

Install Caddy on the host (`apt install caddy`) and set `/etc/caddy/Caddyfile`:

```caddyfile
wayfare.yourdomain.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8080
}
```

Reload Caddy:

```bash
sudo systemctl reload caddy
```

Caddy provisions and renews Let's Encrypt TLS certificates automatically.

---

## 3. Option B: Split Cloud Deployment (Static CDN + Managed Container + Managed PostGIS)

Use this topology when deploying the frontend to **Cloudflare Pages / Vercel / Netlify** and the backend to **Fly.io / Railway / Render / Cloud Run** with **Neon / Supabase / RDS PostGIS**.

### Step 1: Database (Managed PostgreSQL + PostGIS)

Enable PostGIS on your managed database:

```sql
CREATE EXTENSION IF NOT EXISTS postgis;
```

### Step 2: Backend Container (`backend/Dockerfile`)

1. Point your platform build to the repository root with Dockerfile path `backend/Dockerfile` (so both `backend/` and `packs/` are in the build context).
2. Set environment variables:
   - `ENVIRONMENT=production`
   - `DATABASE_URL` (from your managed PostGIS provider)
   - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
   - `CORS_ALLOWED_ORIGINS=https://wayfare.yourdomain.com`
   - `PACKS_DIRECTORY=/app/packs`
3. Set your platform release/pre-deploy command:
   ```bash
   uv run --no-dev alembic upgrade head
   ```
4. Configure health checks:
   - Liveness probe: `GET /health/live`
   - Readiness probe: `GET /health/ready`
5. Keep **1 active worker replica** if `SURVEY_SCHEDULER_ENABLED=true` so only one scheduler loop runs, or set `SURVEY_SCHEDULER_ENABLED=true` on a single primary instance and `SURVEY_SCHEDULER_ENABLED=false` on horizontal API replicas.

### Step 3: Frontend PWA (`frontend/`)

Configure your static hosting provider:

- **Base / Root directory**: `frontend` (keep full repo checked out so `../packs` resolves at build time)
- **Build command**: `npm ci && npm run build`
- **Publish directory**: `frontend/dist`
- **Environment variable**:
  ```text
  VITE_API_BASE_URL=https://api.yourdomain.com
  ```
- **Headers & SPA Rewrite**:
  - Rewrite all non-file routes (`/*`) to `/index.html` (`200`).
  - Serve `/sw.js` and `/manifest.webmanifest` with `Cache-Control: no-cache, must-revalidate`.

---

## 4. Operations, Upgrades & Backups

### Zero-Downtime Upgrades

```bash
cd /opt/wayfare
git pull origin main
docker compose up -d --build backend frontend
```

Alembic migrations are additive-first and run before Granian binds traffic; installed PWAs automatically pick up the new Workbox precache manifest on next navigation.

### PostGIS Backups

Schedule daily logical backups with `pg_dump`:

```bash
docker compose exec -T postgis pg_dump -U wayfare -Fc wayfare > "wayfare-$(date +%F).dump"
```

Restore into a clean PostGIS database with:

```bash
pg_restore -U wayfare -d wayfare --clean --if-exists wayfare-YYYY-MM-DD.dump
```
