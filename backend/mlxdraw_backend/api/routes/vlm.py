"""VLM routes: `POST /describe` + `POST /caption` (Qwen3.5-on-MLX).

Both accept the app's JSON shape — a base64 or data-URL image plus the
request payload — and answer synchronously (single-user local app, no
queue). The model loads lazily on first call; load or
generation failures surface as typed 503 (`vlm_unavailable`), malformed
images as typed 422 (`invalid_params`). A describe whose client goes away
stops at the next token (@doc docs/backend/vlm.md#cancelling-a-description).
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import io
import threading

from fastapi import APIRouter, Request, Response
from fastapi.concurrency import run_in_threadpool
from PIL import Image

from ...vlm import VlmCancelledError, VlmService
from ..errors import BackendError
from ..schemas import CaptionRequest, CaptionResponse, DescribeRequest, DescribeResponse

router = APIRouter(tags=["vlm"])

DISCONNECT_POLL_SECONDS = 0.1


async def _set_on_disconnect(request: Request, gone: threading.Event) -> None:
    while not await request.is_disconnected():
        await asyncio.sleep(DISCONNECT_POLL_SECONDS)
    gone.set()


@router.post("/describe", response_model=DescribeResponse)
async def describe(
    req: DescribeRequest, request: Request
) -> DescribeResponse | Response:
    vlm: VlmService = request.app.state.vlm
    gone = threading.Event()

    def answer_question() -> str:
        return vlm.describe(decode_image(req.image), req.question, gone.is_set)

    watcher = asyncio.create_task(_set_on_disconnect(request, gone))
    try:
        answer = await run_in_threadpool(answer_question)
    except VlmCancelledError:
        return Response(status_code=499)  # client closed request; nobody reads it
    finally:
        watcher.cancel()
    # Identity is additive/optional: stub services without the properties
    # answer with nulls, the real service reports its pinned repo/revision.
    return DescribeResponse(
        answer=answer,
        model=getattr(vlm, "repo_id", None),
        revision=getattr(vlm, "revision", None),
    )


@router.post("/caption", response_model=CaptionResponse)
def caption(req: CaptionRequest, request: Request) -> CaptionResponse:
    vlm: VlmService = request.app.state.vlm
    text = vlm.caption(decode_image(req.image), req.length)
    return CaptionResponse(caption=text)


def decode_image(data: str) -> Image.Image:
    """Data-URL or raw base64 -> RGB PIL image (the app sends canvas PNGs)."""
    payload = data.split(",", 1)[1] if data.startswith("data:") else data
    try:
        raw = base64.b64decode(payload, validate=False)
    except (binascii.Error, ValueError) as exc:
        raise BackendError(
            "invalid_params", f"image is not valid base64: {exc}"
        ) from None
    try:
        return Image.open(io.BytesIO(raw)).convert("RGB")
    except Exception as exc:  # noqa: BLE001 — any decode failure is a bad upload
        raise BackendError(
            "invalid_params", f"image is not a decodable raster: {exc}"
        ) from None
