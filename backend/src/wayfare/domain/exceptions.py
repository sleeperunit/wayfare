"""Explicit domain exceptions mapped to redacted API error payloads."""

from __future__ import annotations


class WayfareDomainError(Exception):
    """Base domain exception carrying a stable public error code and HTTP status."""

    error_code: str = "DOMAIN_ERROR"
    http_status: int = 400

    def __init__(self, message: str, *, error_code: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        if error_code is not None:
            self.error_code = error_code


class InvalidSignatureError(WayfareDomainError):
    """Raised when an anonymous device request fails cryptographic or skew validation."""

    error_code = "INVALID_SIGNATURE"
    http_status = 401


class RateLimitExceededError(WayfareDomainError):
    """Raised when a device or IP prefix exceeds the request burst budget."""

    error_code = "RATE_LIMIT_EXCEEDED"
    http_status = 429


class InvalidTraceError(WayfareDomainError):
    """Raised when a submitted GPS trace or GPX payload cannot form a valid trip."""

    error_code = "INVALID_TRACE"
    http_status = 422


class QuestionNotFoundError(WayfareDomainError):
    """Raised when a queried fare question does not exist."""

    error_code = "QUESTION_NOT_FOUND"
    http_status = 404


class SurveyExpiredError(WayfareDomainError):
    """Raised when a survey dispatch has expired or was already completed."""

    error_code = "SURVEY_EXPIRED"
    http_status = 409


class SurveyNotFoundError(WayfareDomainError):
    """Raised when a survey dispatch cannot be found."""

    error_code = "SURVEY_NOT_FOUND"
    http_status = 404


class PackNotFoundError(WayfareDomainError):
    """Raised when a requested City Pack identifier does not exist."""

    error_code = "PACK_NOT_FOUND"
    http_status = 404


class PackValidationError(WayfareDomainError):
    """Raised when a City Pack file fails schema or cross-reference validation."""

    error_code = "PACK_VALIDATION_ERROR"
    http_status = 422


class CorridorNotFoundError(WayfareDomainError):
    """Raised when a traced route update cannot resolve origin/destination stops."""

    error_code = "CORRIDOR_NOT_FOUND"
    http_status = 404


class SelfReplyNotAllowedError(WayfareDomainError):
    """Raised when an asker attempts to answer their own live fare question."""

    error_code = "SELF_REPLY_FORBIDDEN"
    http_status = 403
