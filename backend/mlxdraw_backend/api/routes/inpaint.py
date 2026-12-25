"""Object-removal fill route: `POST /inpaint` (Big-LaMa).

Multipart, following the `POST /segment` convention: the `image` blob (PNG
or WebP; any alpha is dropped) and the `mask` blob at the same size. An
alpha-bearing mask reads its alpha, anything else its luminance; every
pixel above 0 is part of the hole. The answer is the filled picture as a
PNG at the uploaded size. Pixels outside the hole are returned exactly as
uploaded, so the client blends the answer through its own fade
(@doc docs/backend/inpainting.md#the-route).

Synchronous: a fill is local compute of well under a second, not a
generation job, and never touches the one-generation-at-a-time rule.
Concurrent requests serialize behind the service's lock.

Typed errors: 422 `invalid_params` for an empty or undecodable blob, sizes
that differ, an empty hole or a picture over the size cap; 503
`inpainting_unavailable` while the model is not downloaded or when it
fails to load or run.
"""

from __future__ import annotations

import io
from typing import Annotated

import numpy as np
from fastapi import APIRouter, File, Request, UploadFile
from fastapi.responses import Response
from PIL import Image

from ...imaging.pixels import png_dims, png_to_mask01
from ...inpainting import InpaintingUnavailableError
from ..errors import BackendError

router = APIRouter(tags=["inpainting"])

# Largest picture a fill accepts. The service runs at about one megapixel and
# scales larger pictures down, so this only bounds the upload and the decode.
MAX_INPUT_PIXELS = 16 * 1024 * 1024


@router.post(
    "/inpaint",
    response_class=Response,
    responses={200: {"content": {"image/png": {}}}},
)
def inpaint(
    request: Request,
    image: Annotated[UploadFile, File()],
    mask: Annotated[UploadFile, File()],
) -> Response:
    image_bytes = _read_blob(image, "image")
    mask_bytes = _read_blob(mask, "mask")
    width, height = _dims(image_bytes, "image")
    mask_dims = _dims(mask_bytes, "mask")
    if mask_dims != (width, height):
        raise BackendError(
            "invalid_params",
            f"mask is {mask_dims[0]}x{mask_dims[1]} but the image is {width}x{height}",
        )
    if width * height > MAX_INPUT_PIXELS:
        raise BackendError(
            "invalid_params",
            f"image is {width}x{height}; at most {MAX_INPUT_PIXELS} pixels are accepted",
        )
    rgb = _decode_rgb(image_bytes)
    hole = _decode_hole(mask_bytes)
    if not hole.any():
        raise BackendError("invalid_params", "the mask has no hole to fill")

    try:
        filled = request.app.state.inpainting.fill(rgb, hole)
    except InpaintingUnavailableError as exc:
        raise BackendError("inpainting_unavailable", str(exc)) from None

    buf = io.BytesIO()
    Image.fromarray(filled, mode="RGB").save(buf, format="PNG")
    return Response(content=buf.getvalue(), media_type="image/png")


def _read_blob(file: UploadFile, name: str) -> bytes:
    data = file.file.read()
    if not data:
        raise BackendError("invalid_params", f"{name} upload is empty")
    return data


def _dims(data: bytes, name: str) -> tuple[int, int]:
    """(width, height) from the header only; undecodable -> typed 422."""
    try:
        return png_dims(data)
    except Exception as exc:  # noqa: BLE001 — any header failure is a bad upload
        raise BackendError(
            "invalid_params", f"{name} upload is not a decodable raster: {exc}"
        ) from None


def _decode_rgb(data: bytes) -> np.ndarray:
    try:
        with Image.open(io.BytesIO(data)) as img:
            return np.asarray(img.convert("RGB"), dtype=np.uint8)
    except Exception as exc:  # noqa: BLE001 — any decode failure is a bad upload
        raise BackendError(
            "invalid_params", f"image upload is not a decodable raster: {exc}"
        ) from None


def _decode_hole(data: bytes) -> np.ndarray:
    try:
        return png_to_mask01(data) > 0.0
    except Exception as exc:  # noqa: BLE001 — any decode failure is a bad upload
        raise BackendError(
            "invalid_params", f"mask upload is not a decodable raster: {exc}"
        ) from None
