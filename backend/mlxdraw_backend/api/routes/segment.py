"""Entity-mask segmentation route: `POST /segment` (SAM 2.1, prompt set).

Multipart, following the `POST /jobs` convention: a `params` JSON string
(the prompt set — points normalized to the uploaded image with SAM's
include/exclude labels) plus the `image` PNG/WebP blob of the scope
composite raster. The answer lists every candidate mask (small -> large)
with the default's index; the top-level fields repeat the default. The answer is synchronous: the soft mask as a grayscale
PNG data-URL at the image's resolution, the mask bounding box grown by the
crop padding (the cut-out sprite's source rectangle), and the binary
coverage ratio. With `matte` the chosen candidate carries real alpha from
the matting model (binary mask when the model is unavailable). There is no acceptance gate: every prompt set returns a
mask, and the user judges the result from the live preview.

Typed errors: 422 `invalid_params` for malformed blobs/point sets, 503
`segmentation_unavailable` when the SAM runtime or checkpoint fails to load
or run. Concurrent requests serialize behind the service's single-flight
lock — segmentation is local compute, not a generation job, and never
touches the one-generation-at-a-time rule.
"""

from __future__ import annotations

import base64
import hashlib
import io
from typing import Annotated, Any

from fastapi import APIRouter, File, Form, Request, UploadFile
from PIL import Image
from pydantic import ValidationError

from ...imaging.pixels import mask01_to_png, png_dims
from ...segmentation import (
    SegmentationUnavailableError,
)
from ...segmentation.service import InvalidCandidateError
from ..errors import BackendError
from ..schemas import CropBox, SegmentCandidate, SegmentParams, SegmentResponse

router = APIRouter(tags=["segmentation"])


@router.post("/segment", response_model=SegmentResponse)
def segment(
    request: Request,
    image: Annotated[UploadFile, File()],
    params: str = Form(...),
) -> SegmentResponse:
    try:
        parsed = SegmentParams.model_validate_json(params)
    except ValidationError as exc:
        raise BackendError(
            "invalid_params",
            "invalid segment params",
            {"errors": _validation_errors(exc)},
        ) from None
    png = _read_blob(image)
    width, height = _png_dims(png)

    service = request.app.state.segmentation
    try:
        prediction = service.predict(
            _decode(png),
            hashlib.sha256(png).hexdigest(),
            [
                (point.x * width, point.y * height, point.label)
                for point in parsed.points
            ],
            parsed.first_candidate,
            matte=parsed.matte,
        )
    except InvalidCandidateError as exc:
        raise BackendError("invalid_params", str(exc)) from None
    except SegmentationUnavailableError as exc:
        raise BackendError("segmentation_unavailable", str(exc)) from None

    candidates = [
        SegmentCandidate(
            coverage=result.coverage,
            score=result.score,
            crop=CropBox(x=result.box[0], y=result.box[1], width=result.box[2], height=result.box[3]),
            mask_png="data:image/png;base64," + base64.b64encode(mask01_to_png(result.mask01)).decode(),
        )
        for result in prediction.candidates
    ]
    chosen = candidates[prediction.chosen]
    return SegmentResponse(
        width=prediction.candidates[prediction.chosen].width,
        height=prediction.candidates[prediction.chosen].height,
        coverage=chosen.coverage,
        crop=chosen.crop,
        mask_png=chosen.mask_png,
        candidates=candidates,
        chosen=prediction.chosen,
    )


def _read_blob(file: UploadFile) -> bytes:
    data = file.file.read()
    if not data:
        raise BackendError("invalid_params", "image upload is empty")
    return data


def _png_dims(png: bytes) -> tuple[int, int]:
    """(width, height) from the PNG header only; undecodable -> typed 422."""
    try:
        return png_dims(png)
    except Exception as exc:  # noqa: BLE001 — any header failure is a bad upload
        raise BackendError(
            "invalid_params", f"image upload is not a decodable raster: {exc}"
        ) from None


def _decode(png: bytes) -> Image.Image:
    try:
        return Image.open(io.BytesIO(png)).convert("RGB")
    except Exception as exc:  # noqa: BLE001 — any decode failure is a bad upload
        raise BackendError(
            "invalid_params", f"image upload is not a decodable raster: {exc}"
        ) from None


def _validation_errors(exc: ValidationError) -> list[dict[str, Any]]:
    return [
        {"loc": ".".join(str(part) for part in error["loc"]), "msg": error["msg"]}
        for error in exc.errors()
    ]
