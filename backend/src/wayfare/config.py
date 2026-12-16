"""Strongly typed application settings loaded from environment variables."""

from __future__ import annotations

from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_REPO_ROOT = Path(__file__).resolve().parents[3]
_DEFAULT_PACKS_DIR = _REPO_ROOT / "packs"


class AppSettings(BaseSettings):
    """Application runtime configuration validated eagerly at startup."""

    model_config = SettingsConfigDict(
        env_file=(_REPO_ROOT / ".env", ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    environment: str = Field(default="development")
    database_url: SecretStr = Field(min_length=1)
    vapid_public_key: str = Field(min_length=16)
    vapid_private_key: SecretStr = Field(min_length=16)
    vapid_subject: str = Field(default="mailto:ops@wayfare.local", min_length=5)
    default_timezone: str = Field(default="Africa/Lagos")
    log_level: str = Field(default="INFO")
    cors_allowed_origins: str = Field(default="http://localhost:5173")
    rate_limit_requests_per_minute: int = Field(default=60, ge=5, le=2000)
    survey_scheduler_enabled: bool = Field(default=True)
    survey_scheduler_interval_seconds: int = Field(default=1200, ge=30, le=86400)
    packs_directory: Path = Field(default=_DEFAULT_PACKS_DIR)
    road_routing_enabled: bool = Field(default=True)
    osrm_base_url: str = Field(default="https://router.project-osrm.org")
    valhalla_base_url: str | None = Field(default=None)

    @field_validator("database_url")
    @classmethod
    def _validate_database_url(cls, candidate_secret: SecretStr) -> SecretStr:
        raw_url = candidate_secret.get_secret_value().strip()
        if raw_url.startswith("postgres://"):
            return SecretStr("postgresql+asyncpg://" + raw_url.removeprefix("postgres://"))
        if raw_url.startswith("postgresql://"):
            return SecretStr("postgresql+asyncpg://" + raw_url.removeprefix("postgresql://"))
        if not raw_url.startswith("postgresql+asyncpg://"):
            raise ValueError("DATABASE_URL must be a PostgreSQL connection URI")
        return candidate_secret

    @field_validator("default_timezone")
    @classmethod
    def _validate_timezone(cls, timezone_name: str) -> str:
        try:
            ZoneInfo(timezone_name)
        except ZoneInfoNotFoundError as zone_error:
            raise ValueError(f"Invalid IANA timezone: {timezone_name}") from zone_error
        return timezone_name

    @property
    def cors_origin_list(self) -> list[str]:
        """Return parsed non-empty CORS allowed origin URLs."""
        return [origin.strip() for origin in self.cors_allowed_origins.split(",") if origin.strip()]


def load_settings() -> AppSettings:
    """Load and validate application settings from environment or .env.

    Returns:
        Validated application settings instance.

    Raises:
        pydantic.ValidationError: If required environment variables are missing or invalid.
    """
    # pydantic-settings loads required fields from env/.env at runtime (Pyright lacks plugin).
    return AppSettings()  # pyright: ignore[reportCallIssue]
