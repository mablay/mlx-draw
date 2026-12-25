"""Generation size contract (@doc docs/backend/size-contract.md) — backend-side
validator.

The frontend computes all generation dimensions and produces compatible
extract/mask sizes before submitting; the backend validates and rejects
violations with a typed 422 (`invalid_dimensions`) — never a silent rescale.

Contract: any aspect ratio, pixel area 0.20–5.0 MP, pixel W and H divisible
by 64. With /64-aligned dims the backend's center-crop is a no-op, so the
final image maps 1:1 onto the pending sprite's content surface at exactly
the dims the frontend declared — no scale-back, no paste-seam offset.
The frontend keeps its ~1 MP extract/size target per requirements
(@doc docs/requirements.md#generation-behavior) — the window is the
contract, not the UI target.

Lockstep: the frontend's TS mirror (`web/src/backend/sizes.ts`) mirrors this
validator and is pinned to the same fixture dimensions (see
tests/test_size_contract.py::FIXTURE_DIMS).
"""

from __future__ import annotations

ALIGNMENT = 64
MIN_AREA_MP = 0.20
MAX_AREA_MP = 5.0
_MP = 1024 * 1024

FIXTURE_DIMS: tuple[tuple[int, int], ...] = (
    (1024, 1024),  # 1.0 MP square (UI target)
    (832, 1216),  # ~0.96 MP portrait
    (1216, 832),  # ~0.96 MP landscape
    (512, 512),  # 0.25 MP — lowest /64-aligned square above the floor
    (576, 384),  # 0.211 MP — near-minimum area
    (3200, 1472),  # 4.49 MP — near-maximum area, any ratio allowed
    (1088, 960),  # ~1.0 MP, non-square aspect
)


class InvalidDimensions(ValueError):
    """Typed size-contract violation (`invalid_dimensions`)."""

    def __init__(self, reason: str, width: int, height: int):
        self.reason = reason
        self.width = width
        self.height = height
        super().__init__(reason)


def validate_dims(width: int, height: int) -> None:
    """Reject any dims outside the contract: /64-aligned, 0.20–5.0 MP."""
    if not isinstance(width, int) or not isinstance(height, int):
        raise InvalidDimensions("width and height must be integers", width, height)  # type: ignore[arg-type]
    if width % ALIGNMENT != 0 or height % ALIGNMENT != 0:
        raise InvalidDimensions(
            f"pixel width and height must be divisible by {ALIGNMENT}", width, height
        )
    area_mp = width * height / _MP
    if area_mp < MIN_AREA_MP:
        raise InvalidDimensions(
            f"pixel area {area_mp:.4f} MP is below the {MIN_AREA_MP} MP floor",
            width,
            height,
        )
    if area_mp > MAX_AREA_MP:
        raise InvalidDimensions(
            f"pixel area {area_mp:.4f} MP is above the {MAX_AREA_MP} MP ceiling",
            width,
            height,
        )


def is_valid_dims(width: int, height: int) -> bool:
    try:
        validate_dims(width, height)
    except InvalidDimensions:
        return False
    return True
