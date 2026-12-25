"""Typed API errors: human-readable `{error: {code, message, details}}`.

The backend answers with its own typed, self-explanatory errors — never
framework-internal or node-shaped error payloads.
"""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from ..asr import AsrUnavailableError
from ..core.jobs import JobError
from ..geometry import GeometryUnavailableError
from ..inpainting import InpaintingUnavailableError
from ..models.assets import AssetError
from ..models.inflight import CheckpointFormatError
from ..models.installer import InstallActiveError
from ..models.loader import ModelValidationError
from ..models.manager import UnknownCatalogEntryError, UnsupportedArchitectureError
from ..models.verify import CatalogUnreachableError
from ..pipeline.lora import LoraMergeError
from ..segmentation import SegmentationUnavailableError
from ..size_contract import InvalidDimensions
from ..vlm import VlmUnavailableError

STATUS_BY_CODE = {
    "model_not_found": 404,
    "model_readonly": 409,
    "job_not_found": 404,
    "job_active": 409,
    "install_active": 409,
    "catalog_unreachable": 502,
    "asset_not_ready": 409,
    "vlm_unavailable": 503,
    "asr_unavailable": 503,
    "segmentation_unavailable": 503,
    "geometry_unavailable": 503,
    "inpainting_unavailable": 503,
    "unsupported_architecture": 422,
    "invalid_dimensions": 422,
    "invalid_params": 422,
    "lora_merge": 422,
    "checkpoint_format": 422,
    "model_validation": 500,
    "not_implemented": 501,
    "internal": 500,
}


class BackendError(Exception):
    """Typed backend error mapped to a status code + stable code string."""

    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None):
        self.code = code
        self.message = message
        self.details = details or {}
        self.status = STATUS_BY_CODE.get(code, 500)
        super().__init__(message)

    def payload(self) -> dict[str, Any]:
        out: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details:
            out["details"] = self.details
        return out


def error_response(
    code: str, message: str, details: dict[str, Any] | None = None
) -> JSONResponse:
    err = BackendError(code, message, details)
    return JSONResponse(status_code=err.status, content={"error": err.payload()})


def register_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(RequestValidationError)
    async def _request_validation(_: Request, exc: RequestValidationError) -> JSONResponse:
        return error_response(
            "invalid_params",
            "invalid request payload",
            {
                "errors": [
                    {"loc": ".".join(str(part) for part in e["loc"]), "msg": e["msg"]}
                    for e in exc.errors()
                ]
            },
        )

    @app.exception_handler(BackendError)
    async def _backend_error(_: Request, exc: BackendError) -> JSONResponse:
        return JSONResponse(status_code=exc.status, content={"error": exc.payload()})

    @app.exception_handler(InvalidDimensions)
    async def _invalid_dimensions(_: Request, exc: InvalidDimensions) -> JSONResponse:
        return error_response(
            "invalid_dimensions",
            f"invalid generation dimensions: {exc.reason}",
            {"width": exc.width, "height": exc.height},
        )

    @app.exception_handler(UnsupportedArchitectureError)
    async def _unsupported_architecture(
        _: Request, exc: UnsupportedArchitectureError
    ) -> JSONResponse:
        return error_response("unsupported_architecture", str(exc))

    @app.exception_handler(UnknownCatalogEntryError)
    async def _unknown_catalog_entry(
        _: Request, exc: UnknownCatalogEntryError
    ) -> JSONResponse:
        return error_response("model_not_found", f"unknown model id {exc.args[0]!r}")

    @app.exception_handler(InstallActiveError)
    async def _install_active(_: Request, exc: InstallActiveError) -> JSONResponse:
        return error_response("install_active", str(exc))

    @app.exception_handler(CatalogUnreachableError)
    async def _catalog_unreachable(_: Request, exc: CatalogUnreachableError) -> JSONResponse:
        return error_response("catalog_unreachable", str(exc))

    @app.exception_handler(AssetError)
    async def _asset_error(_: Request, exc: AssetError) -> JSONResponse:
        text = str(exc)
        offline = (
            "not cached and offline" in text
            or "not downloaded" in text
            or "not installed" in text
            or "unknown model id" in text
        )
        return JSONResponse(
            status_code=404 if offline else 500,
            content={
                "error": {
                    "code": "model_not_found" if offline else "asset_not_ready",
                    "message": text,
                }
            },
        )

    @app.exception_handler(VlmUnavailableError)
    async def _vlm_unavailable(_: Request, exc: VlmUnavailableError) -> JSONResponse:
        return error_response("vlm_unavailable", str(exc))

    @app.exception_handler(AsrUnavailableError)
    async def _asr_unavailable(_: Request, exc: AsrUnavailableError) -> JSONResponse:
        return error_response("asr_unavailable", str(exc))

    @app.exception_handler(SegmentationUnavailableError)
    async def _segmentation_unavailable(
        _: Request, exc: SegmentationUnavailableError
    ) -> JSONResponse:
        return error_response("segmentation_unavailable", str(exc))

    @app.exception_handler(GeometryUnavailableError)
    async def _geometry_unavailable(
        _: Request, exc: GeometryUnavailableError
    ) -> JSONResponse:
        return error_response("geometry_unavailable", str(exc))

    @app.exception_handler(InpaintingUnavailableError)
    async def _inpainting_unavailable(
        _: Request, exc: InpaintingUnavailableError
    ) -> JSONResponse:
        return error_response("inpainting_unavailable", str(exc))

    @app.exception_handler(JobError)
    async def _job_error(_: Request, exc: JobError) -> JSONResponse:
        return error_response(exc.code, exc.message, exc.details)

    @app.exception_handler(LoraMergeError)
    async def _lora_merge(_: Request, exc: LoraMergeError) -> JSONResponse:
        return error_response("lora_merge", str(exc))

    @app.exception_handler(CheckpointFormatError)
    async def _checkpoint_format(
        _: Request, exc: CheckpointFormatError
    ) -> JSONResponse:
        return error_response("checkpoint_format", str(exc))

    @app.exception_handler(ModelValidationError)
    async def _model_validation(_: Request, exc: ModelValidationError) -> JSONResponse:
        return error_response("model_validation", str(exc))
