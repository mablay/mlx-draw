"""`WS /live-preview`: previews of a prompt that is still being typed.

Each client message is the `params` JSON of a generate submission
(`POST /jobs`); the newest replaces whatever came before it. The server
answers with the job stream's preview frames (kind byte 0x00, or 0x02 when SFW
screening blurred it), or with an `error` text event. Closing the socket ends
the preview (@doc docs/backend/live-preview.md).
"""

from __future__ import annotations

import asyncio
import json
import logging

from fastapi import APIRouter, WebSocket
from pydantic import ValidationError

from ...core.jobs import error_payload
from ...core.live_preview import LivePreviews
from ...size_contract import InvalidDimensions, validate_dims
from ..schemas import JobParams

router = APIRouter(tags=["live preview"])
logger = logging.getLogger("mlxdraw.preview")


def _invalid(message: str) -> str:
    return json.dumps({"type": "error", "code": "invalid_params", "message": message})


def _parse(text: str) -> JobParams | str:
    """The request, or the error event to answer with."""
    try:
        params = JobParams.model_validate_json(text)
    except ValidationError as exc:
        return _invalid(f"invalid preview params: {exc.errors()[0]['msg']}")
    if params.mode != "generate":
        return _invalid("only generate has a live preview")
    assert params.width is not None and params.height is not None  # validated
    try:
        validate_dims(params.width, params.height)
    except InvalidDimensions as exc:
        return json.dumps({"type": "error", **error_payload(exc)})
    return params


@router.websocket("/live-preview")
async def live_preview(ws: WebSocket) -> None:
    previews: LivePreviews = ws.app.state.live_previews
    await ws.accept()
    loop = asyncio.get_running_loop()
    answers: asyncio.Queue[bytes | str] = asyncio.Queue()
    # Set while a message waits; the render thread reads it as "outdated".
    arrived = asyncio.Event()
    newest: JobParams | None = None
    closed = False

    def answer(message: bytes | str) -> None:
        # Never waits: the render thread must not depend on a slow client.
        if not closed:
            loop.call_soon_threadsafe(answers.put_nowait, message)

    async def receive() -> None:
        nonlocal newest
        while True:
            message = await ws.receive()
            if message["type"] == "websocket.disconnect":
                return
            parsed = _parse(message.get("text") or "")
            if isinstance(parsed, str):
                answers.put_nowait(parsed)
                continue
            newest = parsed
            arrived.set()

    async def render() -> None:
        while True:
            await arrived.wait()
            arrived.clear()
            assert newest is not None  # set before the event
            try:
                await asyncio.to_thread(
                    previews.render,
                    newest.to_params(),
                    lambda: closed or arrived.is_set(),
                    answer,
                )
            except Exception as exc:  # noqa: BLE001 — every failure is an answer
                logger.warning("live preview failed: %s", exc)
                answers.put_nowait(json.dumps({"type": "error", **error_payload(exc)}))

    async def send() -> None:
        while True:
            message = await answers.get()
            if isinstance(message, bytes):
                await ws.send_bytes(message)
            else:
                await ws.send_text(message)

    tasks = [asyncio.create_task(work()) for work in (receive, render, send)]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            if (exc := task.exception()) is not None:
                logger.info("live preview connection ended: %s", exc)
    finally:
        closed = True
        for task in tasks:
            task.cancel()
