"""Pending micro-survey retrieval and structured 5-second response endpoints."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, status
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import SurveyNotFoundError
from wayfare.infrastructure.orm_models import SurveyDispatchRecord
from wayfare.infrastructure.repositories.survey_repository import (
    get_dispatch_for_device,
    list_pending_surveys_for_device,
    submit_survey_response,
)
from wayfare.transport.schemas import (
    PendingSurveyDTO,
    SurveyAnswerRequest,
    SurveyAnswerResponse,
)
from wayfare.transport.security import (
    AuthenticatedDevice,
    get_db_session,
    verify_anonymous_device,
)

router = APIRouter(prefix="/api/v1/surveys", tags=["surveys"])


@router.get("/pending")
async def get_pending_surveys(
    auth_device: AuthenticatedDevice = Depends(verify_anonymous_device),  # noqa: B008
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> list[PendingSurveyDTO]:
    """List unexpired survey dispatches awaiting completion on this anonymous device."""
    dispatches = await list_pending_surveys_for_device(session, auth_device.device_id)
    return [_dispatch_to_pending_dto(dispatch) for dispatch in dispatches]


@router.get("/{dispatch_id}")
async def get_single_survey(
    dispatch_id: UUID,
    auth_device: AuthenticatedDevice = Depends(verify_anonymous_device),  # noqa: B008
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> PendingSurveyDTO:
    """Fetch a single micro-survey prompt targeted to this device."""
    dispatch = await get_dispatch_for_device(session, dispatch_id, auth_device.device_id)
    if dispatch is None:
        raise SurveyNotFoundError("Survey dispatch not found")
    return _dispatch_to_pending_dto(dispatch)


@router.post("/{dispatch_id}/respond", status_code=status.HTTP_201_CREATED)
async def answer_survey(
    dispatch_id: UUID,
    payload: SurveyAnswerRequest,
    auth_device: AuthenticatedDevice = Depends(verify_anonymous_device),  # noqa: B008
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> SurveyAnswerResponse:
    """Submit a 5-second micro-survey fare answer or skip this prompt."""
    async with session.begin():
        response_record, finalized_question = await submit_survey_response(
            session,
            dispatch_id=dispatch_id,
            device_id=auth_device.device_id,
            fare_amount=payload.fare_amount,
            vehicle_mode=payload.vehicle_mode,
            condition=payload.condition,
            landmark_tip=payload.landmark_tip,
            is_skipped=payload.is_skipped,
        )
    return SurveyAnswerResponse(
        response_id=response_record.response_id,
        dispatch_id=response_record.dispatch_id,
        question_status=finalized_question.status if finalized_question else None,
        is_skipped=response_record.is_skipped,
    )


def _dispatch_to_pending_dto(dispatch: SurveyDispatchRecord) -> PendingSurveyDTO:
    prompt_payload = dispatch.prompt_payload_json
    return PendingSurveyDTO(
        dispatch_id=dispatch.dispatch_id,
        survey_kind=dispatch.survey_kind,
        origin_label=str(prompt_payload.get("origin_label", "Origin")),
        destination_label=str(prompt_payload.get("destination_label", "Destination")),
        currency_code=str(prompt_payload.get("currency_code", "NGN")),
        expires_at=dispatch.expires_at,
    )
