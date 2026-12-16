"""Outlier-resistant fare analytics using MAD filtering and recency weighting."""

from __future__ import annotations

from collections import Counter
from collections.abc import Sequence
from datetime import UTC, datetime

import numpy as np

from wayfare.domain.models import FareObservation, FareSummary, TripCondition

MAD_Z_THRESHOLD = 3.5
MAD_SCALE_CONSTANT = 0.6745
ZERO_MAD_HIGH_MULTIPLIER = 2.5
ZERO_MAD_LOW_MULTIPLIER = 0.35


def analyze_fare_observations(
    observations: Sequence[FareObservation],
    *,
    currency_code: str = "NGN",
    reference_time: datetime | None = None,
    half_life_hours: float = 336.0,
) -> FareSummary:
    """Filter extreme fare outliers and compute weighted summary analytics.

    Uses Modified Z-score via Median Absolute Deviation (MAD) with a zero-MAD
    ratio guard so unanimous clusters still reject single extreme troll values.

    Args:
        observations: Raw crowdsourced fare observations.
        currency_code: ISO-4217 currency code for the summary.
        reference_time: Anchor timestamp for exponential recency decay.
        half_life_hours: Half-life in hours (336h baseline, 2h for live Q&A).

    Returns:
        FareSummary containing quantiles, mode medians, surge conditions, and tips.
    """
    if not observations:
        return _empty_fare_summary(currency_code)
    anchor_time = reference_time or datetime.now(UTC)
    inliers, rejected_count = _filter_outliers_mad(observations)
    weighted_pairs = _compute_weights(inliers, anchor_time, half_life_hours)
    return _build_summary(
        currency_code=currency_code,
        inliers=inliers,
        weighted_pairs=weighted_pairs,
        rejected_count=rejected_count,
    )


def _empty_fare_summary(currency_code: str) -> FareSummary:
    return FareSummary(
        currency_code=currency_code,
        sample_count=0,
        rejected_outlier_count=0,
        min_fare=0,
        p25_fare=0,
        median_fare=0,
        p75_fare=0,
        max_fare=0,
        confidence_score=0.0,
        dominant_conditions=(),
        mode_medians={},
        landmark_tips=(),
    )


def _filter_outliers_mad(
    observations: Sequence[FareObservation],
) -> tuple[list[FareObservation], int]:
    if len(observations) < 3:
        return list(observations), 0
    fares = np.array([observation.fare_amount for observation in observations], dtype=float)
    raw_median = float(np.median(fares))
    deviations = np.abs(fares - raw_median)
    mad_value = float(np.median(deviations))
    kept: list[FareObservation] = []
    rejected_count = 0
    for observation in observations:
        if _is_inlier(observation.fare_amount, raw_median, mad_value):
            kept.append(observation)
        else:
            rejected_count += 1
    return (kept if kept else list(observations)), rejected_count


def _is_inlier(fare_amount: int, median_fare: float, mad_value: float) -> bool:
    if mad_value > 0.0:
        modified_z = MAD_SCALE_CONSTANT * abs(fare_amount - median_fare) / mad_value
        return modified_z <= MAD_Z_THRESHOLD
    if median_fare <= 0.0:
        return True
    upper_bound = median_fare * ZERO_MAD_HIGH_MULTIPLIER
    lower_bound = median_fare * ZERO_MAD_LOW_MULTIPLIER
    return lower_bound <= fare_amount <= upper_bound


def _compute_weights(
    observations: Sequence[FareObservation],
    anchor_time: datetime,
    half_life_hours: float,
) -> list[tuple[FareObservation, float]]:
    safe_half_life = max(0.5, half_life_hours)
    weighted: list[tuple[FareObservation, float]] = []
    for observation in observations:
        age_seconds = max(0.0, (anchor_time - observation.observed_at).total_seconds())
        age_hours = age_seconds / 3600.0
        recency_weight = 0.5 ** (age_hours / safe_half_life)
        trust_weight = min(2.0, max(0.25, observation.device_trust_score))
        weighted.append((observation, recency_weight * trust_weight))
    return weighted


def _build_summary(
    *,
    currency_code: str,
    inliers: Sequence[FareObservation],
    weighted_pairs: Sequence[tuple[FareObservation, float]],
    rejected_count: int,
) -> FareSummary:
    sorted_pairs = sorted(weighted_pairs, key=lambda pair: pair[0].fare_amount)
    fares_only = [pair[0].fare_amount for pair in sorted_pairs]
    total_weight = sum(pair[1] for pair in sorted_pairs)
    confidence = min(1.0, round(0.25 + 0.15 * len(inliers), 3))
    return FareSummary(
        currency_code=currency_code,
        sample_count=len(inliers),
        rejected_outlier_count=rejected_count,
        min_fare=fares_only[0],
        p25_fare=_weighted_quantile(sorted_pairs, 0.25),
        median_fare=_weighted_quantile(sorted_pairs, 0.50),
        p75_fare=_weighted_quantile(sorted_pairs, 0.75),
        max_fare=fares_only[-1],
        confidence_score=round(confidence * min(1.0, total_weight / max(1, len(inliers))), 3),
        dominant_conditions=_top_conditions(inliers),
        mode_medians=_mode_medians(inliers),
        landmark_tips=_unique_tips(inliers),
    )


def _weighted_quantile(
    sorted_pairs: Sequence[tuple[FareObservation, float]],
    quantile: float,
) -> int:
    total_weight = sum(pair[1] for pair in sorted_pairs)
    if total_weight <= 0.0:
        middle = len(sorted_pairs) // 2
        return sorted_pairs[middle][0].fare_amount
    threshold = total_weight * quantile
    cumulative = 0.0
    for observation, weight in sorted_pairs:
        cumulative += weight
        if cumulative >= threshold:
            return observation.fare_amount
    return sorted_pairs[-1][0].fare_amount


def _top_conditions(observations: Sequence[FareObservation]) -> tuple[TripCondition, ...]:
    counts = Counter(
        observation.condition
        for observation in observations
        if observation.condition != TripCondition.NORMAL
    )
    if not counts:
        return (TripCondition.NORMAL,)
    return tuple(condition for condition, _ in counts.most_common(3))


def _mode_medians(observations: Sequence[FareObservation]) -> dict[str, int]:
    grouped: dict[str, list[int]] = {}
    for observation in observations:
        grouped.setdefault(observation.vehicle_mode.value, []).append(observation.fare_amount)
    return {
        mode_slug: int(round(float(np.median(np.array(amounts, dtype=float)))))
        for mode_slug, amounts in sorted(grouped.items())
    }


def _unique_tips(observations: Sequence[FareObservation]) -> tuple[str, ...]:
    seen_tips: dict[str, None] = {}
    for observation in observations:
        if not observation.landmark_tip:
            continue
        cleaned = " ".join(observation.landmark_tip.split())[:140]
        if cleaned:
            seen_tips[cleaned] = None
        if len(seen_tips) >= 4:
            break
    return tuple(seen_tips.keys())
