"""Single-image geometry: MoGe-3 depth, classified into mesh cells."""

from .classify import CUT, INVALID, KEEP, TRANSPARENT, classify_cells
from .service import (
    GeometryPrediction,
    GeometryService,
    GeometryUnavailableError,
    build_prediction,
)

__all__ = [
    "CUT",
    "INVALID",
    "KEEP",
    "TRANSPARENT",
    "GeometryPrediction",
    "GeometryService",
    "GeometryUnavailableError",
    "build_prediction",
    "classify_cells",
]
