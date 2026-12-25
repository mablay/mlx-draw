"""Size-contract tests (CPU-only) — the shared fixture dims pin the lockstep
with the frontend's TS mirror (`web/src/backend/sizes.ts`): both sides must
accept FIXTURE_DIMS and reject the same rejection cases."""

import pytest

from mlxdraw_backend.size_contract import (
    ALIGNMENT,
    FIXTURE_DIMS,
    MAX_AREA_MP,
    MIN_AREA_MP,
    InvalidDimensions,
    is_valid_dims,
    validate_dims,
)


def test_fixture_dims_all_accepted():
    for w, h in FIXTURE_DIMS:
        assert w % ALIGNMENT == 0 and h % ALIGNMENT == 0
        validate_dims(w, h)  # must not raise


def test_boundary_areas_accepted():
    validate_dims(512, 512)  # 0.25 MP, lowest /64-aligned square above the floor
    validate_dims(576, 384)  # 0.211 MP, near-minimum
    validate_dims(3200, 1472)  # 4.49 MP, near-maximum


def test_rejects_non_64_aligned():
    with pytest.raises(InvalidDimensions, match="divisible"):
        validate_dims(1000, 1000)
    with pytest.raises(InvalidDimensions, match="divisible"):
        validate_dims(1024, 1080)


def test_rejects_below_floor():
    with pytest.raises(InvalidDimensions, match="below"):
        validate_dims(448, 448)  # 0.191 MP
    with pytest.raises(InvalidDimensions, match="below"):
        validate_dims(384, 512)  # 0.1875 MP


def test_rejects_above_ceiling():
    with pytest.raises(InvalidDimensions, match="above"):
        validate_dims(3392, 1600)  # 5.175 MP
    with pytest.raises(InvalidDimensions, match="above"):
        validate_dims(4096, 2048)  # 8.0 MP


def test_any_ratio_allowed():
    # extreme aspect ratios are legal inside the area window
    validate_dims(320, 1024)  # 1:3.2, 0.3125 MP
    validate_dims(2752, 1088)  # ~2.99 MP, wide


def test_typed_error_carries_dims():
    with pytest.raises(InvalidDimensions) as exc_info:
        validate_dims(1000, 1000)
    assert exc_info.value.width == 1000
    assert exc_info.value.height == 1000


def test_contract_constants():
    assert ALIGNMENT == 64
    assert MIN_AREA_MP == 0.20
    assert MAX_AREA_MP == 5.0


def test_is_valid_dims_never_raises():
    assert is_valid_dims(1024, 1024)
    assert not is_valid_dims(1000, 1000)
    assert not is_valid_dims(4096, 4096)
