"""Pydantic request/response schemas for the backend's HTTP API."""

from __future__ import annotations

import itertools
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..core.jobs import GenerationParams, TileControl
from ..pipeline.schedules import sdxl_sigmas, sigma_at


class HealthResponse(BaseModel):
    status: str = "ok"
    version: str
    device: str
    loaded_models: list[str]
    active_job: str | None = None


class ModelInfo(BaseModel):
    id: str
    filename: str
    path: str
    source: str = Field(description="models_root | hf_cache")
    size_bytes: int
    architecture: str = Field(description="sdxl | sdxl-refiner | sd1.5 | unknown")
    sha256: str | None = None


class SizeContract(BaseModel):
    """The dimension contract the frontend must satisfy (@doc docs/backend/size-contract.md)."""

    alignment: int
    min_area_mp: float
    max_area_mp: float


class SupportAssetState(BaseModel):
    """Per-asset status: `ready` from the offline cache presence check,
    `downloading`/`failed` from the startup bootstrapper thread, `missing`
    when absent and not in flight."""

    status: Literal["ready", "downloading", "failed", "missing"]
    size_bytes: int | None = Field(default=None, description="cached size when present")
    error: str | None = None


class SupportAssetStatus(BaseModel):
    """Support-asset status for every auto-resolved non-checkpoint asset."""

    dmd2_lora: SupportAssetState
    taesd_decoder: SupportAssetState
    nsfw_detector: SupportAssetState
    vlm: SupportAssetState
    asr: SupportAssetState
    clip_tokenizers: SupportAssetState
    segmentation: SupportAssetState
    matting: SupportAssetState
    geometry: SupportAssetState
    lama: SupportAssetState
    controlnet: SupportAssetState


class FeatureState(BaseModel):
    """One opt-in feature: its asset's status plus the download size."""

    asset: str = Field(description="support-asset key the feature needs")
    status: Literal["ready", "downloading", "failed", "missing"]
    download_bytes: int = Field(description="size of the whole download")
    downloaded_bytes: int = Field(
        default=0, description="progress while the status is `downloading`"
    )
    error: str | None = None


class EnableFeaturesRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    features: list[Literal["captions", "voice", "replace", "turn3d"]] = Field(
        min_length=1
    )


class FeaturesResponse(BaseModel):
    features: dict[str, FeatureState]


class DiskUsage(BaseModel):
    """Offline-safe disk usage of the models the backend manages."""

    checkpoints_bytes: int
    support_bytes: int
    total_bytes: int


class ModelInstallState(BaseModel):
    """The image model being installed, or the last install that failed."""

    id: str
    title: str
    status: Literal["downloading", "failed"]
    download_bytes: int | None = Field(description="None until the size is known")
    downloaded_bytes: int
    error: str | None = None


class ModelsResponse(BaseModel):
    models: list[ModelInfo]
    installed_catalog_ids: list[str]
    install: ModelInstallState | None = None
    support_assets: SupportAssetStatus
    features: dict[str, FeatureState]
    disk_usage: DiskUsage
    models_root: str
    checkpoint_lru_cap: int
    size_contract: SizeContract


class DeleteModelResponse(BaseModel):
    id: str
    freed_bytes: int


class CatalogEntryOut(BaseModel):
    id: str
    title: str
    repo_id: str
    filename: str | None = Field(
        description="single-file ldm safetensors inside the repo; None for folder-layout repos"
    )
    layout: str = Field(description="single_file | folder")
    size_bytes: int | None = None
    sha256: str | None = Field(
        default=None,
        description="download pin: bundled-verified, or captured at verification time",
    )
    downloads: int | None = Field(
        default=None,
        description="Hub download count for last month at listing time; "
        "None for bundled entries",
    )
    flagged: list[str] = Field(
        default_factory=list,
        description="matched distillation keywords; advisory only, entry stays selectable",
    )
    bundled: bool = False
    notes: str = ""


class CatalogResponse(BaseModel):
    entries: list[CatalogEntryOut]
    source: str = Field(description="live | cache | snapshot")
    next_cursor: str | None = Field(
        default=None,
        description="opaque Hub token for the next page; None = no further "
        "page (search/cursor responses are always live)",
    )
    note: str = (
        "bundled snapshot plus live-discovered candidates; verification "
        "(GET /models/catalog/{id}) and install (POST /models/catalog/{id}/install) "
        "are separate steps"
    )


class VerificationResponse(BaseModel):
    id: str
    repo_id: str
    layout: str
    architecture: str
    embedded_lora_keys: int
    embedded_embedding_keys: int
    content_hash: str | None = Field(
        description="verified content hash (sha256), captured as the download pin"
    )
    size_bytes: int | None = None
    flagged: list[str] = Field(default_factory=list)


class InstallResponse(BaseModel):
    id: str
    installed: bool = Field(
        description="True when the model was already there; False when its "
        "download runs in the background, see `install` in GET /models"
    )


# --- job submission ---------------------------------------------------------


class _Strict(BaseModel):
    """Reject unknown fields so frontend typos surface as typed 422s."""

    model_config = ConfigDict(extra="forbid")


def default_preview_steps(steps: int) -> list[int]:
    """Power-of-two preview cadence below the final step: [1, 2, 4, ...].

    The final step is the actual image, delivered as the `done` frame — never
    previewed.
    """
    return [2**k for k in range(steps.bit_length()) if 2**k < steps]


class ScheduleParams(_Strict):
    """Full sampler/schedule parameters on the wire — no preset table here.

    Reference values: normal@4 and exponential@8 with the
    tuned end_timestep=20; slope 1.0 is plain log-even spacing.
    """

    kind: Literal["normal", "exponential"]
    steps: int = Field(ge=1, le=20)
    timestep_offset: int = Field(
        default=0,
        ge=0,
        le=999,
        description="end_timestep floor; exponential only (ignored by normal)",
    )
    slope: float = Field(
        default=1.0,
        gt=0,
        le=10,
        description="log-sigma bend towards the offset; exponential only",
    )


class LoraParams(_Strict):
    asset_id: Literal["dmd2"]
    strength: float = Field(ge=0, le=1.5)


class ControlNetParams(_Strict):
    """The ControlNet of a Refine redraw; `tile` keeps the source's layout."""

    type: Literal["tile"]
    strength: float = Field(gt=0, le=1.5)
    # Share of the steps, from the first one on: step i (from 0) runs with
    # the ControlNet while i / steps < end_at.
    end_at: float = Field(gt=0, le=1)


class PreviewParams(_Strict):
    """1-based step indices to preview at; strictly increasing, each < steps."""

    at: list[int]


class JobParams(_Strict):
    """`POST /jobs` params JSON — the full generation request.

    Per-mode field rules are enforced here so violations surface as one typed
    422 (`invalid_params`); dimension checks run in the route via the size
    contract (`invalid_dimensions`).
    """

    mode: Literal["generate", "redraw"]
    model: str = Field(min_length=1, max_length=256)
    # Required, but may be empty: the model then draws without guidance.
    prompt: str
    negative: str = ""
    seed: int = Field(ge=0, le=2**32 - 1)
    schedule: ScheduleParams
    lora: LoraParams | None = None
    # generate only; redraw derives dims from the uploaded extract PNG
    width: int | None = Field(default=None, ge=1)
    height: int | None = Field(default=None, ge=1)
    # redraw only (server default ≈ the UI's 3% of the extract's min side).
    # Feather px: linear edge ramps on the sampler mask.
    feather: int | None = Field(default=None, ge=0)
    # redraw only, exponential only: the schedule's first sigma (the redraw
    # start point; values >= sigma_max are a full-denoise start). The
    # initial noising keeps ~1/sqrt(1 + sigma^2) of the source signal;
    # schedule.steps log-even steps run from it down to the floor, so it
    # must exceed the floor sigma (sigma at schedule.timestep_offset).
    start_sigma: float | None = Field(default=None, gt=0)
    # redraw only: restore the source's smooth light and colour after the
    # decode. A missing field means off.
    auto_color: bool | None = None
    # redraw only: `refine` keeps the content and improves it (Retain-based,
    # the default when missing); `replace` draws the change mask's area anew
    # with the scene around it as context (the uploaded change mask is
    # required and read as is: every pixel above 0 is redrawn, its value is
    # how strongly the new pixel covers the old one;
    # @doc docs/backend/replace.md#reading-the-change-mask).
    variant: Literal["refine", "replace"] | None = None
    # refine only: hold the layout with the source as the ControlNet's picture
    # (@doc docs/backend/refine-controlnet.md). A missing field
    # means without, and then the ControlNet need not be downloaded.
    controlnet: ControlNetParams | None = None
    preview: PreviewParams | None = None
    # SFW screening of the redraw source, the per-step previews and the final
    # image (@doc docs/backend/sfw-screening.md). A missing field means off.
    sfw: bool = False

    @model_validator(mode="after")
    def _mode_rules(self) -> JobParams:
        problems: list[str] = []
        if self.mode == "generate":
            if self.width is None or self.height is None:
                problems.append("width and height are required in generate mode")
            if self.feather is not None:
                problems.append("feather is only accepted in redraw mode")
            if self.start_sigma is not None:
                problems.append("start_sigma is only accepted in redraw mode")
            if self.auto_color is not None:
                problems.append("auto_color is only accepted in redraw mode")
            if self.variant is not None:
                problems.append("variant is only accepted in redraw mode")
            if self.controlnet is not None:
                problems.append("controlnet is only accepted in redraw mode")
        elif self.variant == "replace":
            for name in ("feather", "start_sigma", "auto_color", "controlnet"):
                if getattr(self, name) is not None:
                    problems.append(
                        f"{name} is not accepted for the replace variant (its recipe fixes it)"
                    )
        if self.mode == "redraw" and (self.width is not None or self.height is not None):
            problems.append(
                "width/height are derived from the uploaded extract PNG in "
                "redraw mode"
            )
        if self.start_sigma is not None:
            if self.schedule.kind != "exponential":
                problems.append("start_sigma requires the exponential schedule")
            else:
                floor = sigma_at(self.schedule.timestep_offset, sdxl_sigmas())
                if self.start_sigma <= floor:
                    problems.append(
                        f"start_sigma {self.start_sigma} must exceed the floor "
                        f"sigma {floor:.4f} so there is denoise work to do"
                    )
        if self.preview is not None:
            at = self.preview.at
            if any(v < 1 or v >= self.schedule.steps for v in at):
                problems.append(
                    "preview.at entries must be 1-based step indices below "
                    f"schedule.steps ({self.schedule.steps})"
                )
            if any(b <= a for a, b in itertools.pairwise(at)):
                problems.append("preview.at must be strictly increasing")
        if problems:
            raise ValueError("; ".join(problems))
        return self

    def to_params(self) -> GenerationParams:
        """Convert the validated request into the core-layer params object."""
        return GenerationParams(
            mode=self.mode,
            model=self.model,
            prompt=self.prompt,
            negative=self.negative,
            seed=self.seed,
            schedule_kind=self.schedule.kind,
            steps=self.schedule.steps,
            timestep_offset=self.schedule.timestep_offset,
            slope=self.schedule.slope,
            lora_asset=self.lora.asset_id if self.lora else None,
            lora_strength=self.lora.strength if self.lora else None,
            width=self.width,
            height=self.height,
            feather=self.feather,
            start_sigma=self.start_sigma,
            auto_color=self.auto_color is True,
            sfw=self.sfw,
            variant=self.variant or "refine",
            controlnet=TileControl(self.controlnet.strength, self.controlnet.end_at)
            if self.controlnet is not None
            else None,
            preview_steps=tuple(
                self.preview.at
                if self.preview is not None
                else default_preview_steps(self.schedule.steps)
            ),
        )


class JobSubmitResponse(BaseModel):
    job_id: str


# --- VLM describe/caption ----------------------------------------------------


class DescribeRequest(_Strict):
    """`POST /describe`: data-URL (or raw base64) image + question."""

    image: str = Field(min_length=1)
    question: str = Field(min_length=1)


class DescribeResponse(BaseModel):
    """`POST /describe`: the raw answer plus the answering model's identity.

    `model`/`revision` are additive and optional so stub/legacy services
    without an identity stay compatible; the real service always reports
    its pinned repo id and immutable revision.
    """

    answer: str
    model: str | None = Field(default=None, description="HF repo id of the answering model")
    revision: str | None = Field(
        default=None, description="immutable pinned HF revision of the answering model"
    )


class CaptionRequest(_Strict):
    """`POST /caption`: data-URL (or raw base64) image + length variant."""

    image: str = Field(min_length=1)
    length: Literal["short", "normal", "detailed"] = "short"


class CaptionResponse(BaseModel):
    caption: str


# --- ASR transcribe ----------------------------------------------------------


class TranscribeRequest(_Strict):
    """`POST /transcribe`: 16 kHz mono 16-bit PCM WAV as data-URL (or raw
    base64); language is optional (None = model auto-detect)."""

    audio: str = Field(min_length=1)
    language: str | None = Field(default=None, min_length=1, max_length=32)


class TranscribeResponse(BaseModel):
    text: str


# --- cut-out segmentation ----------------------------------------------------


class SegmentPoint(_Strict):
    """One prompt point, normalized to the uploaded image (0 = left/top
    edge, < 1 = inside the image; multiplied by W/H in the route)."""

    x: float = Field(ge=0, lt=1)
    y: float = Field(ge=0, lt=1)
    label: Literal[0, 1]


class SegmentParams(_Strict):
    """`POST /segment` params JSON: the full prompt set.

    Every point is normalized to the uploaded image's dimensions and carries
    SAM's label convention (1 = include, 0 = exclude). The service re-applies
    the whole set on every call — there is no incremental session state.
    """

    points: list[SegmentPoint] = Field(min_length=1)
    # Index into the first point's candidate list (small -> large); seeds the
    # mask prior for every later point.
    first_candidate: int | None = Field(default=None, ge=0, le=2)
    # Answer the chosen candidate with real alpha (soft matte) instead of the
    # binary mask plus a short ramp. Falls back to the binary mask when the
    # matting model is unavailable.
    matte: bool = False


class CropBox(_Strict):
    """The segmentation mask's bounding box grown by the crop padding,
    clamped to the image bounds (the cut-out sprite's source rectangle)."""

    x: int = Field(ge=0)
    y: int = Field(ge=0)
    width: int = Field(ge=1)
    height: int = Field(ge=1)


class SegmentCandidate(BaseModel):
    """One candidate mask of a prompt set (same fields as the chosen one)."""

    coverage: float = Field(ge=0, le=1)
    score: float = Field(description="the decoder's predicted IoU")
    crop: CropBox
    mask_png: str = Field(description="data-URL PNG of the soft mask (grayscale alpha)")


class SegmentResponse(BaseModel):
    """`POST /segment`: the segmentation result for one prompt set.

    The top-level fields describe the chosen candidate. The soft mask PNG
    rides at the uploaded image's full resolution; `crop`
    names the rectangle the frontend builds the cut-out sprite from, and
    `coverage` is the binary mask's share of the image (informational — the
    user judges the result from the live preview, no acceptance band).
    """

    width: int = Field(ge=1)
    height: int = Field(ge=1)
    coverage: float = Field(ge=0, le=1)
    crop: CropBox
    mask_png: str = Field(description="data-URL PNG of the soft mask (grayscale alpha)")
    candidates: list[SegmentCandidate] = Field(
        min_length=1,
        description="all candidates, small -> large by coverage (one for multi-point sets)",
    )
    chosen: int = Field(ge=0, description="index of the default candidate")


# --- single-image geometry (3D turn) ------------------------------------------


class GeometryParams(_Strict):
    """`POST /geometry` params JSON: the model's inference knobs."""

    resolution_level: int = Field(
        default=9, ge=0, le=9, description="token budget, 0 = fastest, 9 = most detailed"
    )
    refine: int = Field(default=3, ge=0, le=8, description="sparse 3D refinement steps")


class GeometryResponse(BaseModel):
    """`POST /geometry`: coarse classified geometry of the uploaded raster.

    `points` and `cells` are base64 of little-endian typed arrays in row-major
    order: float16 (height, width, 3) and uint8 (height - 1, width - 1).
    """

    width: int = Field(description="grid vertices per row")
    height: int = Field(description="grid vertex rows")
    source_width: int
    source_height: int
    intrinsics: list[list[float]] = Field(description="normalised 3x3 camera matrix")
    points: str
    cells: str = Field(description="0 keep, 1 cut, 2 transparent, 3 invalid")
