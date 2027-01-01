"""FastAPI app factory: transport for the MLX backend.

One uvicorn process (default port 8788, configurable), single-user local
app: no queue, no auth. CORS for the Vite dev origin. The ModelManager is
created once and shared via `app.state`.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .. import __version__
from ..asr import AsrService
from ..core.jobs import JobManager
from ..core.live_preview import LivePreviews
from ..core.memory_budget import GB, MemoryBudget
from ..core.residency import MemoryKeeper, UseGroup
from ..core.settings import Settings
from ..geometry import GeometryService
from ..inpainting import InpaintingService
from ..models.bootstrapper import SupportAssetBootstrapper, initial_support_state
from ..models.features import EnabledFeatures
from ..models.installer import ModelInstaller
from ..models.manager import ModelManager
from ..pipeline.metal_budget import set_default_limit
from ..segmentation import SegmentationService
from ..vlm import VlmService
from .errors import register_error_handlers
from .routes import (
    asr,
    geometry,
    health,
    inpaint,
    jobs,
    live_preview,
    models,
    segment,
    vlm,
)


def _configure_app_logging() -> None:
    """Route the app's `mlxdraw.*` loggers to the console at uvicorn's level.

    uvicorn's `--log-level` only configures its own loggers; the app's
    loggers follow it so `--log-level debug` also shows their debug output.
    Idempotent: the handler is attached once per process.
    """
    app_logger = logging.getLogger("mlxdraw")
    app_logger.setLevel(logging.getLogger("uvicorn.error").getEffectiveLevel())
    if not app_logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("%(levelname)-9s %(name)s: %(message)s"))
        app_logger.addHandler(handler)
        app_logger.propagate = False


@asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    """The memory keeper watches for as long as the server runs."""
    app.state.keeper.start()
    try:
        yield
    finally:
        app.state.keeper.stop()


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    _configure_app_logging()
    app = FastAPI(
        title="MLX Draw Backend",
        version=__version__,
        description="Purpose-built Python/MLX generation backend for the MLX Draw canvas.",
        lifespan=_lifespan,
    )
    app.state.settings = settings
    app.state.version = __version__
    budget = None
    if settings.memory_budget_gb is not None:
        budget = MemoryBudget(settings.memory_budget_gb)
        set_default_limit(int(settings.memory_budget_gb * GB))
    keeper = MemoryKeeper(budget=budget)
    generation = UseGroup()
    app.state.keeper = keeper
    app.state.models = ModelManager(settings, keeper=keeper, group=generation)
    app.state.installer = ModelInstaller(app.state.models)
    app.state.jobs = JobManager(app.state.models, keeper=keeper, group=generation)
    app.state.live_previews = LivePreviews(app.state.jobs)
    app.state.vlm = VlmService()
    app.state.asr = AsrService()
    app.state.segmentation = SegmentationService()
    app.state.geometry = GeometryService()
    app.state.inpainting = InpaintingService()
    for service in (
        app.state.vlm,
        app.state.asr,
        app.state.segmentation,
        app.state.geometry,
        app.state.inpainting,
    ):
        keeper.add(service.holding)
    app.state.support_assets = initial_support_state()
    app.state.bootstrapper = SupportAssetBootstrapper(
        app.state.support_assets, EnabledFeatures(settings.features_path)
    )
    if settings.bootstrap_assets:
        app.state.bootstrapper.start()

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_origin_regex=settings.cors_origin_regex,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    app.include_router(health.router)
    app.include_router(models.router)
    app.include_router(jobs.router)
    app.include_router(live_preview.router)
    app.include_router(segment.router)
    app.include_router(inpaint.router)
    app.include_router(geometry.router)
    app.include_router(vlm.router)
    app.include_router(asr.router)
    register_error_handlers(app)
    return app
