"""`GET /health`: liveness + device/model state (Setup-Check consumer)."""

from __future__ import annotations

import mlx.core as mx
from fastapi import APIRouter, Request

from ..schemas import HealthResponse

router = APIRouter(tags=["health"])


@router.get("/health", response_model=HealthResponse)
def health(request: Request) -> HealthResponse:
    manager = request.app.state.models
    jobs = request.app.state.jobs
    return HealthResponse(
        version=request.app.state.version,
        device=str(mx.default_device()),
        loaded_models=manager.loaded_models,
        active_job=jobs.active_job_id,
    )
