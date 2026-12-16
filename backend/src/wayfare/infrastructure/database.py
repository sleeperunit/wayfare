"""Async SQLAlchemy engine management and live PostGIS readiness verification."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from sqlalchemy import text
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)


def build_async_engine(database_url: str, *, echo: bool = False) -> AsyncEngine:
    """Create a configured async SQLAlchemy engine for PostgreSQL + asyncpg.

    Args:
        database_url: SQLAlchemy PostgreSQL connection URI.
        echo: Whether to echo SQL statements to logs.

    Returns:
        Configured AsyncEngine with pre-ping and bounded pool sizes.
    """
    return create_async_engine(
        database_url,
        echo=echo,
        pool_pre_ping=True,
        pool_size=10,
        max_overflow=15,
        pool_timeout=10.0,
        connect_args={"command_timeout": 15.0},
    )


def build_session_factory(engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    """Create an async session factory safe for post-commit attribute access."""
    return async_sessionmaker(bind=engine, expire_on_commit=False, class_=AsyncSession)


@asynccontextmanager
async def open_session(
    session_factory: async_sessionmaker[AsyncSession],
) -> AsyncIterator[AsyncSession]:
    """Yield an AsyncSession and close it cleanly on exit."""
    async with session_factory() as db_session:
        yield db_session


async def check_postgis_readiness(session: AsyncSession) -> str:
    """Verify live PostgreSQL and PostGIS availability.

    Args:
        session: Active async database session.

    Returns:
        Reported PostGIS version string from the database engine.
    """
    query_result = await session.execute(text("SELECT PostGIS_Version()"))
    version_text = query_result.scalar_one()
    return str(version_text)
