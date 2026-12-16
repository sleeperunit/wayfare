"""Unit tests for cloud PostgreSQL URL normalization in AppSettings."""

from __future__ import annotations

from pydantic import SecretStr

from wayfare.config import AppSettings


def _build_settings(database_url: str) -> AppSettings:
    return AppSettings(
        database_url=SecretStr(database_url),
        vapid_public_key="B" * 32,
        vapid_private_key=SecretStr("P" * 32),
    )


def test_normalizes_postgres_scheme_and_sslmode_for_asyncpg() -> None:
    """Managed Postgres URIs using postgres:// and sslmode=require normalize cleanly."""
    settings = _build_settings(
        "postgres://user:pass@db.example.com:5432/wayfare?sslmode=require&channel_binding=require"
    )
    assert (
        settings.database_url.get_secret_value()
        == "postgresql+asyncpg://user:pass@db.example.com:5432/wayfare?ssl=require"
    )


def test_preserves_existing_asyncpg_ssl_param() -> None:
    """Existing asyncpg ssl= parameters are kept untouched when sslmode is also absent."""
    settings = _build_settings(
        "postgresql+asyncpg://user:pass@db.example.com:5432/wayfare?ssl=verify-full"
    )
    assert (
        settings.database_url.get_secret_value()
        == "postgresql+asyncpg://user:pass@db.example.com:5432/wayfare?ssl=verify-full"
    )
