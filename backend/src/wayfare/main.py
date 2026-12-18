"""FastAPI application factory, middleware wiring, and lifespan worker orchestration."""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from uuid import uuid4

import structlog
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware

from wayfare.config import AppSettings, load_settings
from wayfare.infrastructure.database import build_async_engine, build_session_factory
from wayfare.infrastructure.pack_loader import seed_packs_from_directory
from wayfare.infrastructure.web_push_client import AsyncWebPushClient
from wayfare.infrastructure.workers import BackgroundWorkerManager
from wayfare.observability import configure_logging, set_correlation_id
from wayfare.transport.error_handlers import register_exception_handlers
from wayfare.transport.routers import devices, health, packs, places, questions, surveys, trips
from wayfare.transport.security import TokenBucketRateLimiter

LOGGER = structlog.get_logger(__name__)


def create_app(
    settings_override: AppSettings | None = None,
    *,
    push_client_override: AsyncWebPushClient | None = None,
    start_workers: bool = True,
    seed_on_startup: bool = True,
) -> FastAPI:
    """Create and configure the Wayfare ASGI FastAPI application."""
    settings = settings_override or load_settings()
    configure_logging(settings.log_level)
    lifespan = _build_lifespan(
        settings=settings,
        push_client_override=push_client_override,
        start_workers=start_workers,
        seed_on_startup=seed_on_startup,
    )
    is_production = settings.environment.strip().lower() == "production"
    app = FastAPI(
        title="Wayfare API",
        version="0.1.0",
        description="Open-source offline-first informal transit and fare intelligence API.",
        docs_url=None if is_production else "/docs",
        redoc_url=None if is_production else "/redoc",
        openapi_url=None if is_production else "/openapi.json",
        lifespan=lifespan,
    )
    app.state.settings = settings
    app.state.rate_limiter = TokenBucketRateLimiter(settings.rate_limit_requests_per_minute)
    _attach_middlewares(app, settings)
    register_exception_handlers(app)
    _include_routers(app)
    return app


def _build_lifespan(
    *,
    settings: AppSettings,
    push_client_override: AsyncWebPushClient | None,
    start_workers: bool,
    seed_on_startup: bool,
) -> Callable[[FastAPI], AbstractAsyncContextManager[None]]:
    @asynccontextmanager
    async def lifespan(app_instance: FastAPI) -> AsyncIterator[None]:
        await _startup_runtime(
            app_instance=app_instance,
            settings=settings,
            push_client_override=push_client_override,
            start_workers=start_workers,
            seed_on_startup=seed_on_startup,
        )
        try:
            yield
        finally:
            await _shutdown_runtime(app_instance)

    return lifespan


def _attach_middlewares(app: FastAPI, settings: AppSettings) -> None:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "OPTIONS"],
        allow_headers=[
            "Content-Type",
            "X-Device-Id",
            "X-Timestamp",
            "X-Signature",
            "Idempotency-Key",
            "X-Correlation-Id",
            "If-None-Match",
        ],
    )

    @app.middleware("http")
    async def bind_correlation_id(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        correlation_id = request.headers.get("X-Correlation-Id") or str(uuid4())
        set_correlation_id(correlation_id)
        try:
            response = await call_next(request)
        finally:
            set_correlation_id(None)
        response.headers["X-Correlation-Id"] = correlation_id
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        return response


def _include_routers(app: FastAPI) -> None:
    app.include_router(health.router)
    app.include_router(devices.router)
    app.include_router(packs.router)
    app.include_router(places.router)
    app.include_router(trips.trips_router)
    app.include_router(trips.routes_router)
    app.include_router(questions.router)
    app.include_router(surveys.router)


async def _startup_runtime(
    *,
    app_instance: FastAPI,
    settings: AppSettings,
    push_client_override: AsyncWebPushClient | None,
    start_workers: bool,
    seed_on_startup: bool,
) -> None:
    engine = build_async_engine(settings.database_url.get_secret_value())
    session_factory = build_session_factory(engine)
    push_client = push_client_override or AsyncWebPushClient(
        vapid_private_key=settings.vapid_private_key.get_secret_value(),
        vapid_subject=settings.vapid_subject,
    )
    worker_manager = BackgroundWorkerManager(
        session_factory=session_factory,
        push_client=push_client,
        survey_scheduler_enabled=settings.survey_scheduler_enabled,
        survey_interval_seconds=settings.survey_scheduler_interval_seconds,
    )
    app_instance.state.engine = engine
    app_instance.state.session_factory = session_factory
    app_instance.state.push_client = push_client
    app_instance.state.worker_manager = worker_manager
    if seed_on_startup and settings.packs_directory.exists():
        async with session_factory() as session, session.begin():
            seeded_ids = await seed_packs_from_directory(session, settings.packs_directory)
        LOGGER.info("city_packs_seeded", seeded_pack_ids=seeded_ids)
    if start_workers:
        await worker_manager.start()


async def _shutdown_runtime(app_instance: FastAPI) -> None:
    worker_manager: BackgroundWorkerManager | None = getattr(
        app_instance.state, "worker_manager", None
    )
    if worker_manager is not None:
        await worker_manager.stop()
    push_client: AsyncWebPushClient | None = getattr(app_instance.state, "push_client", None)
    if push_client is not None:
        await push_client.aclose()
    engine = getattr(app_instance.state, "engine", None)
    if engine is not None:
        await engine.dispose()
