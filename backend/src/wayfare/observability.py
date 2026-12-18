"""Structured JSON logging and correlation ID propagation via structlog."""

from __future__ import annotations

import logging
import sys
from contextvars import ContextVar

import structlog

_CORRELATION_ID_VAR: ContextVar[str | None] = ContextVar("correlation_id", default=None)
_SENSITIVE_KEYS = frozenset(
    {"authorization", "x-signature", "vapid_private_key", "database_url", "push_auth"}
)


def configure_logging(log_level: str) -> None:
    """Configure structlog JSON rendering and stdlib log level.

    Args:
        log_level: Standard Python logging level name such as INFO or DEBUG.
    """
    numeric_level = getattr(logging, log_level.upper(), logging.INFO)
    logging.basicConfig(format="%(message)s", stream=sys.stdout, level=numeric_level)
    # HTTPX logs full request URLs (including GPS traces and push endpoints) outside structlog.
    for transport in ("httpx", "httpcore"):
        logging.getLogger(transport).setLevel(max(numeric_level, logging.WARNING))
    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            _inject_correlation_id,
            _redact_sensitive_fields,
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso", utc=True),
            structlog.processors.format_exc_info,
            structlog.processors.JSONRenderer(),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(numeric_level),
        cache_logger_on_first_use=True,
    )


def set_correlation_id(correlation_id: str | None) -> None:
    """Bind the active request correlation ID for log enrichment.

    Args:
        correlation_id: Request-scoped trace token or None to clear.
    """
    _CORRELATION_ID_VAR.set(correlation_id)


def get_correlation_id() -> str | None:
    """Return the current correlation ID bound to the async context."""
    return _CORRELATION_ID_VAR.get()


def _inject_correlation_id(
    _logger: object,
    _method_name: str,
    event_dict: structlog.typing.EventDict,
) -> structlog.typing.EventDict:
    correlation_id = _CORRELATION_ID_VAR.get()
    if correlation_id is not None:
        event_dict["correlation_id"] = correlation_id
    return event_dict


def _redact_sensitive_fields(
    _logger: object,
    _method_name: str,
    event_dict: structlog.typing.EventDict,
) -> structlog.typing.EventDict:
    for field_name in list(event_dict):
        if field_name.lower() in _SENSITIVE_KEYS:
            event_dict[field_name] = "[REDACTED]"
    return event_dict
