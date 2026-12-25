"""Entity-mask segmentation: prompt-set entity masks from SAM 2.1 (MLX)."""

from .geometry import (
    CROP_PADDING,
    binary_coverage,
    crop_mask,
    mask_crop_box,
)
from .service import (
    SegmentationService,
    SegmentationUnavailableError,
    SegmentPrediction,
    SegmentResult,
)

__all__ = [
    "CROP_PADDING",
    "SegmentPrediction",
    "SegmentResult",
    "SegmentationService",
    "SegmentationUnavailableError",
    "binary_coverage",
    "crop_mask",
    "mask_crop_box",
]
