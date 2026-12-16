"""Centralized exception handlers emitting redacted JSON error envelopes."""

from __future__ import annotations

from datetime import UTC, datetime

import structlog
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from wayfare.domain.exceptions import RateLimitExceededError, WayfareDomainError
from wayfare.transport.schemas import ErrorDetailDTO, ErrorEnvelopeDTO

LOGGER = structlog.get_logger(__name__)


def register_exception_handlers(app: FastAPI) -> None:
    """Attach domain, validation, and fallback exception handlers to the FastAPI app."""
    app.add_exception_handler(WayfareDomainError, _handle_domain_error)  # type: ignore[arg-type]
    app.add_exception_handler(
        RequestValidationError,
        _handle_validation_error,  # type: ignore[arg-type]
    )
    app.add_exception_handler(Exception, _handle_unexpected_error)


def _error_response(
    status_code: int,
    error_code: str,
    message: str,
    *,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    envelope = ErrorEnvelopeDTO(
        error=ErrorDetailDTO(
            code=error_code,
            message=message,
            timestamp=datetime.now(UTC).isoformat(),
        )
    )
    return JSONResponse(status_code=status_code, content=envelope.model_dump(), headers=headers)


async def _handle_domain_error(request: Request, domain_error: WayfareDomainError) -> JSONResponse:
    LOGGER.warning(
        "domain_error",
        path=request.url.path,
        error_code=domain_error.error_code,
        detail=domain_error.message,
    )
    headers = {"Retry-After": "15"} if isinstance(domain_error, RateLimitExceededError) else None
    return _error_response(
        domain_error.http_status,
        domain_error.error_code,
        domain_error.message,
        headers=headers,
    )


async def _handle_validation_error(
    request: Request,
    validation_error: RequestValidationError,
) -> JSONResponse:
    LOGGER.warning(
        "request_validation_failed",
        path=request.url.path,
        error_count=len(validation_error.errors()),
    )
    return _error_response(
        422,
        "VALIDATION_ERROR",
        "Request payload failed schema validation",
    )


async def _handle_unexpected_error(request: Request, unhandled_error: Exception) -> JSONResponse:
    LOGGER.exception(
        "unhandled_request_error",
        path=request.url.path,
        exception_type=type(unhandled_error).__name__,
    )
    return _error_response(
        500,
        "INTERNAL_ERROR",
        "An unexpected server error occurred",
    )
