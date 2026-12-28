"""Job routes: `POST /jobs` submit + `WS /jobs/{id}/stream`.

`POST /jobs` accepts multipart (the `params` JSON string; the extract PNG
blob for the redraw mode, plus an optional change-mask PNG at the extract's
dims) and answers `{job_id}` — typed 409 (`job_active`)
while a job runs, 422 (`invalid_params` / `invalid_dimensions`) for contract
violations, 404 for a not-installed checkpoint id. Redraw submissions carry
`extract.png` (dims are validated against the size contract at the header
level, before any pixel decode).

`WS /jobs/{id}/stream` drains the job's event queue: JSON text events
(`progress`, `done` metadata, `error`, `cancelled`, `blocked`) and binary image frames
(kind byte 0x00 preview JPEG / 0x01 final PNG). A client message
`{"cancel": true}` sets the cancel flag; the sampler acknowledges at the step
boundary with a `cancelled` event.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import queue
from typing import Annotated, Any

from fastapi import APIRouter, File, Form, Request, UploadFile, WebSocket
from pydantic import ValidationError

from ...core.jobs import Job
from ...imaging.pixels import png_dims
from ...size_contract import InvalidDimensions, validate_dims
from ..errors import BackendError
from ..schemas import JobParams, JobSubmitResponse

router = APIRouter(tags=["jobs"])

_TEXT_TERMINALS = frozenset({"error", "cancelled", "blocked"})


@router.post("/jobs", response_model=JobSubmitResponse)
def submit_job(
    request: Request,
    params: str = Form(...),
    extract_png: Annotated[UploadFile | None, File()] = None,
    mask_png: Annotated[UploadFile | None, File()] = None,
    strip_png: Annotated[UploadFile | None, File()] = None,
) -> JobSubmitResponse:
    jobs = request.app.state.jobs
    try:
        parsed = JobParams.model_validate_json(params)
    except ValidationError as exc:
        raise BackendError(
            "invalid_params",
            "invalid job params",
            {"errors": _validation_errors(exc)},
        ) from None

    extract_bytes = _read_blob(extract_png, "extract.png")
    mask_bytes = _read_blob(mask_png, "mask.png")
    strip_bytes = _read_blob(strip_png, "strip.png")
    _validate_blobs(parsed, extract_bytes)
    _validate_mask(parsed, extract_bytes, mask_bytes)
    _validate_strip(parsed, extract_bytes, strip_bytes)
    if parsed.mode == "generate":
        assert parsed.width is not None and parsed.height is not None  # validated
        validate_dims(parsed.width, parsed.height)  # InvalidDimensions -> 422
    job = jobs.submit(
        dataclasses.replace(
            parsed.to_params(), mask_png=mask_bytes, strip_png=strip_bytes
        ),
        extract_bytes,
    )
    return JobSubmitResponse(job_id=job.id)


def _read_blob(file: UploadFile | None, name: str) -> bytes | None:
    if file is None:
        return None
    data = file.file.read()
    if not data:
        raise BackendError("invalid_params", f"{name} upload is empty")
    return data


def _validate_blobs(parsed: JobParams, extract_bytes: bytes | None) -> None:
    """Blob presence + dimension contract for the submitted mode.

    PNG dims are read from the header (no pixel decode); extract dims run
    through the size contract so a violation surfaces as a typed 422
    (`invalid_dimensions`) at submission, never as silently rescaled pixels.
    """
    if parsed.mode == "generate":
        if extract_bytes is not None:
            raise BackendError(
                "invalid_params",
                "extract.png is only accepted for redraw submissions",
            )
        return
    if extract_bytes is None:
        raise BackendError(
            "invalid_params", f"extract.png is required for {parsed.mode} mode"
        )
    try:
        width, height = png_dims(extract_bytes)
    except Exception as exc:  # noqa: BLE001 — any decode failure is a bad upload
        raise BackendError(
            "invalid_params", f"extract.png is not a decodable PNG: {exc}"
        ) from None
    try:
        validate_dims(width, height)
    except InvalidDimensions as exc:
        raise BackendError(
            "invalid_dimensions",
            f"invalid extract.png dimensions: {exc.reason}",
            {"width": exc.width, "height": exc.height},
        ) from None


def _validate_mask(
    parsed: JobParams, extract_bytes: bytes | None, mask_bytes: bytes | None
) -> None:
    """The redraw change mask: redraw only, required for the replace variant
    (it is the area drawn anew), without `feather` (the mask already carries
    its padding), at exactly the extract's dims."""
    if mask_bytes is None:
        if parsed.variant == "replace":
            raise BackendError(
                "invalid_params", "mask.png is required for the replace variant"
            )
        return
    if parsed.mode != "redraw":
        raise BackendError(
            "invalid_params", "mask.png is only accepted for redraw submissions"
        )
    if parsed.feather is not None:
        raise BackendError(
            "invalid_params",
            "feather is not accepted with mask.png (the mask carries its padding)",
        )
    assert extract_bytes is not None  # required for redraw, validated above
    _validate_same_dims("mask.png", mask_bytes, extract_bytes)


def _validate_strip(
    parsed: JobParams, extract_bytes: bytes | None, strip_bytes: bytes | None
) -> None:
    """The strip beside the hole: replace variant only, at the extract's dims."""
    if strip_bytes is None:
        return
    if parsed.mode != "redraw" or parsed.variant != "replace":
        raise BackendError(
            "invalid_params", "strip.png is only accepted for the replace variant"
        )
    assert extract_bytes is not None  # required for redraw, validated above
    _validate_same_dims("strip.png", strip_bytes, extract_bytes)


def _validate_same_dims(name: str, blob: bytes, extract_bytes: bytes) -> None:
    """`blob` decodes as a PNG at exactly the extract's dims."""
    try:
        dims = png_dims(blob)
    except Exception as exc:  # noqa: BLE001 — any decode failure is a bad upload
        raise BackendError(
            "invalid_params", f"{name} is not a decodable PNG: {exc}"
        ) from None
    extract_dims = png_dims(extract_bytes)
    if dims != extract_dims:
        raise BackendError(
            "invalid_params",
            f"{name} is {dims[0]}x{dims[1]}, extract.png is "
            f"{extract_dims[0]}x{extract_dims[1]}",
        )


@router.websocket("/jobs/{job_id}/stream")
async def job_stream(ws: WebSocket, job_id: str) -> None:
    jobs = ws.app.state.jobs
    job: Job | None = jobs.get(job_id)
    await ws.accept()
    if job is None:
        await ws.send_text(
            json.dumps(
                {
                    "type": "error",
                    "code": "job_not_found",
                    "message": f"unknown job id {job_id!r}",
                }
            )
        )
        await ws.close()
        return

    async def pump_in() -> None:
        """Client -> server control messages (cancel)."""
        while True:
            message = await ws.receive()
            if message["type"] == "websocket.disconnect":
                return
            raw = message.get("text")
            if raw is None:
                continue
            try:
                payload = json.loads(raw)
            except ValueError:
                continue
            if isinstance(payload, dict) and payload.get("cancel") is True:
                jobs.cancel(job_id)

    async def pump_out() -> None:
        """Server -> client event drain; ends at the terminal event."""
        expect_final_frame = False
        while True:
            try:
                kind, payload = await asyncio.to_thread(job.events.get, True, 0.25)
            except queue.Empty:
                # Terminal and fully drained (e.g. a second stream attaching
                # after the first consumed everything): end cleanly.
                if job.state != "running" and job.events.empty():
                    return
                continue
            if kind == "bytes":
                await ws.send_bytes(payload)
                if expect_final_frame:
                    return
                continue
            await ws.send_text(json.dumps(payload))
            event_type = payload.get("type")
            if event_type == "done":
                expect_final_frame = True  # the metadata is followed by the frame
            elif event_type in _TEXT_TERMINALS:
                return

    tasks = {asyncio.create_task(pump_out()), asyncio.create_task(pump_in())}
    _done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    for task in pending:
        task.cancel()
    await ws.close()


def _validation_errors(exc: ValidationError) -> list[dict[str, Any]]:
    return [
        {"loc": ".".join(str(part) for part in error["loc"]), "msg": error["msg"]}
        for error in exc.errors()
    ]
