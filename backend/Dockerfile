FROM python:3.14-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy

COPY --from=ghcr.io/astral-sh/uv:0.11.26 /uv /usr/local/bin/uv

RUN groupadd --system --gid 10001 wayfare \
    && useradd --system --uid 10001 --gid wayfare --create-home wayfare

WORKDIR /app/backend

COPY backend/pyproject.toml backend/uv.lock backend/.python-version ./
COPY backend/src ./src
COPY backend/alembic.ini ./
COPY backend/alembic ./alembic
COPY packs /app/packs

RUN uv sync --frozen --no-dev \
    && chown -R wayfare:wayfare /app

USER wayfare

EXPOSE 8000

HEALTHCHECK --interval=15s --timeout=4s --start-period=15s --retries=3 \
    CMD ["sh", "-c", "/app/backend/.venv/bin/python -c \"import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\\\"PORT\\\", \\\"8000\\\")}/health/live', timeout=3)\""]

CMD ["sh", "-c", "uv run --no-dev alembic upgrade head && exec uv run --no-dev granian --interface asgi --host 0.0.0.0 --port \"${PORT:-8000}\" --factory wayfare.main:create_app"]
