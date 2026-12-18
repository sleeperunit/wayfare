"""Normalization shared by directory imports and queries."""

import pytest

from wayfare.domain.places import normalize_place


@pytest.mark.parametrize(
    ("original", "expected"),
    [
        ("  Ọ̀ṣọ́dì—Ìkẹjà / Gate_12  ", "osodi ikeja gate 12"),
        ("Akwa-Ibom\tF.C.T.", "akwa ibom f c t"),
        ("O\u0323\u0301zu\u0323 Market", "ozu market"),
        ("Aba  2 / 4th Avenue", "aba 2 4th avenue"),
        ("%_\x00*", ""),
        ("", ""),
    ],
)
def test_should_fold_and_collapse_separators_when_normalizing_places(
    original: str, expected: str
) -> None:
    assert normalize_place(original) == expected
    assert normalize_place(expected) == expected
