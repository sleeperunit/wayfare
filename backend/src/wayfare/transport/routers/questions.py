"""Ask Tfare live question broadcast, community replies, and analyzed status endpoints."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import QuestionNotFoundError
from wayfare.domain.models import FareSummary
from wayfare.infrastructure.orm_models import FareQuestionRecord
from wayfare.infrastructure.repositories.community_question_repository import (
    get_latest_question_for_asker,
    list_recent_open_questions,
    record_direct_question_reply,
)
from wayfare.infrastructure.repositories.question_repository import (
    QuestionCreateCommand,
    compute_live_question_summary,
    create_fare_question_with_dispatches,
    get_question_with_responses,
)
from wayfare.infrastructure.repositories.transit_repository import compute_corridor_fare_summary
from wayfare.transport.schemas import (
    AskQuestionRequest,
    AskQuestionResponse,
    FareSummaryDTO,
    QuestionStatusResponse,
    SurveyAnswerRequest,
)
from wayfare.transport.security import (
    AuthenticatedDevice,
    get_db_session,
    require_idempotency_key,
    verify_anonymous_device,
)

router = APIRouter(prefix="/api/v1/questions", tags=["questions"])


@router.get("")
async def list_open_fare_questions(
    exclude_device_id: UUID | None = None,
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> list[QuestionStatusResponse]:
    """List recent open fare questions so commuters can share current prices."""
    questions = await list_recent_open_questions(session, exclude_device_id=exclude_device_id)
    return [_question_to_status_dto(question) for question in questions]


@router.post("", status_code=status.HTTP_201_CREATED)
async def ask_fare_question(
    payload: AskQuestionRequest,
    response: Response,
    auth_device: AuthenticatedDevice = Depends(verify_anonymous_device),  # noqa: B008
    idempotency_key: str = Depends(require_idempotency_key),  # noqa: B008
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> AskQuestionResponse:
    """Return cached route fares immediately and broadcast live geo-targeted surveys."""
    async with session.begin():
        cached_summary = await compute_corridor_fare_summary(
            session,
            origin_label=payload.origin_label,
            destination_label=payload.destination_label,
            origin_coords=(payload.origin_longitude, payload.origin_latitude),
            destination_coords=(payload.destination_longitude, payload.destination_latitude),
        )
        question, dispatched_count, is_duplicate = await create_fare_question_with_dispatches(
            session,
            QuestionCreateCommand(
                idempotency_key=idempotency_key,
                asker_device_id=auth_device.device_id,
                pack_id=payload.pack_id,
                origin_label=payload.origin_label,
                destination_label=payload.destination_label,
                origin_coords=(payload.origin_latitude, payload.origin_longitude),
                destination_coords=(payload.destination_latitude, payload.destination_longitude),
                target_zone_slugs=payload.target_zone_slugs,
            ),
        )
    if is_duplicate:
        response.status_code = status.HTTP_200_OK
    return AskQuestionResponse(
        question_id=question.question_id,
        asker_device_id=question.asker_device_id,
        status=question.status,
        dispatched_count=dispatched_count,
        expires_at=question.expires_at,
        cached_summary=_summary_to_dto(cached_summary),
        analysis=_parse_analysis_dto(question.analysis_json),
    )


@router.get("/mine")
async def get_my_latest_question(
    auth_device: AuthenticatedDevice = Depends(verify_anonymous_device),  # noqa: B008
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> QuestionStatusResponse | None:
    """Return the authenticated commuter's latest active or recently answered question."""
    latest = await get_latest_question_for_asker(session, auth_device.device_id)
    if latest is None:
        return None
    return _question_to_status_dto(latest)


@router.post("/{question_id}/reply", status_code=status.HTTP_201_CREATED)
async def reply_to_fare_question(
    question_id: UUID,
    payload: SurveyAnswerRequest,
    auth_device: AuthenticatedDevice = Depends(verify_anonymous_device),  # noqa: B008
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> QuestionStatusResponse:
    """Submit a direct community fare reply to an open Ask Tfare question."""
    async with session.begin():
        updated = await record_direct_question_reply(
            session,
            question_id=question_id,
            device_id=auth_device.device_id,
            fare_amount=payload.fare_amount or 0,
            vehicle_mode=payload.vehicle_mode,
            condition=payload.condition,
            landmark_tip=payload.landmark_tip,
        )
    if updated is None:
        raise QuestionNotFoundError("Fare question not found")
    return _question_to_status_dto(updated)


@router.get("/{question_id}")
async def get_question_status(
    question_id: UUID,
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> QuestionStatusResponse:
    """Retrieve live progress and analyzed tfare summary for a broadcast question."""
    question = await get_question_with_responses(session, question_id)
    if question is None:
        raise QuestionNotFoundError("Fare question not found")
    return _question_to_status_dto(question)


def _question_to_status_dto(question: FareQuestionRecord) -> QuestionStatusResponse:
    received_count = sum(
        1
        for dispatch in question.dispatches
        if dispatch.response is not None and not dispatch.response.is_skipped
    )
    analysis_dto = _parse_analysis_dto(question.analysis_json)
    if analysis_dto is None:
        live_summary = compute_live_question_summary(question)
        if live_summary is not None:
            analysis_dto = _summary_to_dto(live_summary)
    return QuestionStatusResponse(
        question_id=question.question_id,
        asker_device_id=question.asker_device_id,
        pack_id=question.pack_id,
        origin_label=question.origin_label,
        destination_label=question.destination_label,
        status=question.status,
        dispatched_count=len(question.dispatches),
        received_response_count=received_count,
        expires_at=question.expires_at,
        asker_notified_at=question.asker_notified_at,
        analysis=analysis_dto,
    )


def _parse_analysis_dto(analysis_json: dict[str, object] | None) -> FareSummaryDTO | None:
    if analysis_json is None or "sample_count" not in analysis_json:
        return None
    return FareSummaryDTO.model_validate(analysis_json)


def _summary_to_dto(summary: FareSummary) -> FareSummaryDTO:
    return FareSummaryDTO(
        currency_code=summary.currency_code,
        sample_count=summary.sample_count,
        rejected_outlier_count=summary.rejected_outlier_count,
        min_fare=summary.min_fare,
        p25_fare=summary.p25_fare,
        median_fare=summary.median_fare,
        p75_fare=summary.p75_fare,
        max_fare=summary.max_fare,
        confidence_score=summary.confidence_score,
        dominant_conditions=[condition.value for condition in summary.dominant_conditions],
        mode_medians=summary.mode_medians,
        landmark_tips=list(summary.landmark_tips),
    )
