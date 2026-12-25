"""Single-image geometry route: `POST /geometry` (MoGe-3, 3D turn).

Multipart, following the `POST /segment` convention: a `params` JSON string
(inference knobs, all optional) plus the `image` RGBA PNG of a sprite's
raster. The answer is synchronous: a coarse grid of camera-space points, the
normalised intrinsics, and one classification flag per grid cell
(@doc docs/backend/geometry.md).

Typed errors: 422 `invalid_params` for malformed params or an undecodable or
degenerate upload, 503 `geometry_unavailable` when the MoGe runtime or
weights fail to load or run. Requests serialize behind the service's
single-flight lock; geometry is local compute, not a generation job.
"""

from __future__ import annotations

import base64
import hashlib
import io
from typing import Annotated

import numpy as np
from fastapi import APIRouter, File, Form, Request, UploadFile
from PIL import Image
from pydantic import ValidationError

from ...geometry import GeometryUnavailableError
from ..errors import BackendError
from ..schemas import GeometryParams, GeometryResponse

router = APIRouter(tags=["geometry"])

MIN_SIDE = 8


@router.post("/geometry", response_model=GeometryResponse)
def geometry(
    request: Request,
    image: Annotated[UploadFile, File()],
    params: str = Form("{}"),
) -> GeometryResponse:
    try:
        parsed = GeometryParams.model_validate_json(params)
    except ValidationError as exc:
        raise BackendError(
            "invalid_params",
            "invalid geometry params",
            {
                "errors": [
                    {"loc": ".".join(str(part) for part in e["loc"]), "msg": e["msg"]}
                    for e in exc.errors()
                ]
            },
        ) from None
    png = image.file.read()
    if not png:
        raise BackendError("invalid_params", "image upload is empty")
    decoded = _decode(png)

    try:
        prediction = request.app.state.geometry.predict(
            decoded,
            hashlib.sha256(png).hexdigest(),
            parsed.resolution_level,
            parsed.refine,
        )
    except GeometryUnavailableError as exc:
        raise BackendError("geometry_unavailable", str(exc)) from None

    return GeometryResponse(
        width=prediction.width,
        height=prediction.height,
        source_width=prediction.source_width,
        source_height=prediction.source_height,
        intrinsics=prediction.intrinsics.tolist(),
        points=_b64(prediction.points.astype("<f2")),
        cells=_b64(prediction.cells),
    )


def _b64(array: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(array).tobytes()).decode("ascii")


def _decode(png: bytes) -> Image.Image:
    try:
        decoded = Image.open(io.BytesIO(png))
        decoded.load()
    except Exception as exc:  # noqa: BLE001 — any decode failure is a bad upload
        raise BackendError(
            "invalid_params", f"image upload is not a decodable raster: {exc}"
        ) from None
    if min(decoded.size) < MIN_SIDE:
        raise BackendError(
            "invalid_params",
            f"image is too small: {decoded.width}x{decoded.height}, "
            f"each side needs at least {MIN_SIDE} px",
        )
    return decoded.convert("RGBA")

