"""Job lifecycle: single-flight submission, event streaming, cancellation.

One in-flight job per process (single-user local app): a second submit while a
job runs is a typed 409 (`job_active`). Each job runs on a worker thread and
pushes events onto its queue — JSON progress/control events and binary
preview/final frames — so the WS stream handler may connect after submission
and still observe the whole event sequence. Cancellation is a flag checked
between pieces of work: after each part of the setup, at every step boundary
(an MLX step is one atomic UNet forward eval) and around the final decode
(@doc docs/backend/job-lifecycle.md#cancellation).

Frame protocol on the stream: binary frames carry one image each, prefixed by
a kind byte (0x00 preview JPEG, 0x01 final PNG); text frames are JSON events
(`progress`, `done` metadata followed by the final frame, `error`,
`cancelled`, `blocked`). A preview hidden by SFW screening arrives as kind
0x02 (a blurred JPEG).

The runner is a JobManager attribute, swap-able in tests with a stub that
emits synthetic events without touching the GPU.
"""

from __future__ import annotations

import io
import queue
import threading
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import mlx.core as mx
import numpy as np
from PIL import Image

from ..imaging.pixels import (
    pixels01_to_jpeg,
    pixels01_to_png,
    png_to_mask01,
    png_to_pixels01,
)
from ..models.assets import TAESD_DECODER_SPEC, AssetError, ensure_asset
from ..pipeline.bundle import text_conditioning
from ..pipeline.controlnet import (
    CONTROL_TYPE_TILE,
    ControlSpec,
    download_controlnet_weights,
    load_controlnet,
)
from ..pipeline.fp16_vae import cast_vae_fp16, restore_fp32
from ..pipeline.inpaint import (
    encode_composite,
    feathered_frame,
    ramp_paste_weight,
    ramp_start_steps,
)
from ..pipeline.lcm import CancelledGeneration
from ..pipeline.lora import LoraMergeError, merge_lora_unet
from ..pipeline.render import (
    Img2ImgRequest,
    RenderHooks,
    Txt2ImgRequest,
    model_input,
    render_img2img,
    render_txt2img,
)
from ..pipeline.replace import EmptySelectionError, replace_request
from ..pipeline.taesd import TaesdPreviewer
from ..safety import (
    BLOCK_THRESHOLD,
    BLUR_THRESHOLD,
    DetectorUnavailableError,
    NsfwBlockedError,
    NsfwScorer,
    StepScreener,
    blur_heavily,
    load_detector,
)
from ..size_contract import InvalidDimensions, validate_dims
from .job_memory import JobMemory, log_report
from .latent_cache import CompositeLatentCache
from .memory_budget import WaitCancelled
from .prompt_cache import PromptCache
from .residency import ACTIVE_IDLE_SECONDS, Holding, MemoryKeeper, UseGroup

if TYPE_CHECKING:
    from ..api.schemas import GenerationParams


class JobError(Exception):
    """Typed job-surface error: `{error: {code, message, details}}`."""

    def __init__(
        self, code: str, message: str, details: dict[str, Any] | None = None
    ):
        self.code = code
        self.message = message
        self.details = details or {}
        super().__init__(message)

    def payload(self) -> dict[str, Any]:
        out: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details:
            out["details"] = self.details
        return out


def error_payload(exc: BaseException) -> dict[str, Any]:
    """Map a runner-thread exception to the typed error event payload."""
    if isinstance(exc, JobError):
        return exc.payload()
    if isinstance(exc, InvalidDimensions):
        return {
            "code": "invalid_dimensions",
            "message": f"invalid generation dimensions: {exc.reason}",
            "details": {"width": exc.width, "height": exc.height},
        }
    if isinstance(exc, AssetError):
        text = str(exc)
        offline = (
            "not cached and offline" in text
            or "not downloaded" in text
            or "not installed" in text
            or "unknown model id" in text
        )
        return {
            "code": "model_not_found" if offline else "asset_not_ready",
            "message": text,
        }
    if isinstance(exc, NsfwBlockedError):
        return {
            "code": "nsfw_blocked",
            "message": str(exc),
            "stage": exc.stage,
        }
    if isinstance(exc, LoraMergeError):
        return {"code": "lora_merge", "message": str(exc)}
    return {"code": "internal", "message": f"{type(exc).__name__}: {exc}"}


@dataclass(frozen=True)
class TileControl:
    """Refine guided by its own source through the union ControlNet's tile
    slot (@doc docs/backend/refine-controlnet.md)."""

    strength: float
    end_at: float  # share of the steps: step i runs with it while i / steps < end_at


@dataclass(frozen=True)
class GenerationParams:
    """Validated, mode-resolved generation request (core-layer shape)."""

    mode: str
    model: str
    prompt: str
    negative: str
    seed: int
    schedule_kind: str
    steps: int
    timestep_offset: int
    slope: float
    lora_asset: str | None
    lora_strength: float | None
    width: int | None
    height: int | None
    feather: int | None
    start_sigma: float | None
    preview_steps: tuple[int, ...]  # 1-based; final step is never previewed
    auto_color: bool = False  # redraw only
    sfw: bool = False  # screen source, previews and final (@doc docs/backend/sfw-screening.md)
    # redraw only: the change mask PNG at the extract's size (1 = may
    # change), padding already applied. Absent: a full-rect mask feathered
    # by `feather` (@doc docs/backend/generation.md#masked-redraw-conditioning).
    mask_png: bytes | None = None
    variant: str = "refine"  # redraw only: refine | replace (@doc docs/backend/replace.md)
    # replace only: the strip PNG at the extract's size, kept picture that
    # joins the redraw late (@doc docs/backend/replace.md#the-strip).
    strip_png: bytes | None = None
    controlnet: TileControl | None = None  # refine only

    @property
    def uses_controlnet(self) -> bool:
        """Replace always runs with the ControlNet, Refine only on request."""
        return self.mode == "redraw" and (
            self.variant == "replace" or self.controlnet is not None
        )


class Job:
    """One submitted generation: event queue, cancel flag, terminal state."""

    def __init__(self, job_id: str):
        self.id = job_id
        self.events: queue.Queue[tuple[str, Any]] = queue.Queue()
        self.cancel_event = threading.Event()
        self.memory: JobMemory | None = None
        self.state = "running"  # running | done | error | cancelled | blocked

    def stop_if_cancelled(self) -> None:
        """End the job here when its cancel was requested. Called only between
        pieces of work, so no model is left half loaded or half merged."""
        if self.cancel_event.is_set():
            raise CancelledGeneration("cancelled between two pieces of work")

    def emit_text(self, payload: dict[str, Any]) -> None:
        self.events.put(("text", payload))

    def emit_frame(self, frame: bytes) -> None:
        self.events.put(("bytes", frame))


Runner = Callable[["Job", "GenerationParams", "bytes | None", "JobManager"], None]


def _ensure_fp16_vae(bundle: Any, overflows: bool) -> None:
    """Cast the VAE to fp16 once per bundle (the pristine fp32 tree is kept on
    the bundle for the overflow fallback — a second cast from the already-fp16
    tree would overwrite it lossily). A VAE known to overflow goes back to
    fp32 at once."""
    if not bundle.vae_cast:
        cast_vae_fp16(bundle)
        if overflows:
            restore_fp32(bundle)


# Server-side redraw start sigma when an exponential-schedule request does
# not carry one: the UI's default retain (70% of the source signal survives
# the initial noising, 1/sqrt(1 + sigma^2) = 0.70). Other schedule kinds
# have no start point and run a full denoise.
REDRAW_DEFAULT_START_SIGMA = ((1 / 0.70) ** 2 - 1) ** 0.5

# Server-side redraw feather when the request does not carry one: the UI's
# default paddingPercent (10%) of the extract's min side.
REDRAW_FEATHER_FRACTION = 0.10


def _load_cached_controlnet() -> Any:
    """The union ControlNet from its cached, pin-verified support asset."""
    return load_controlnet(download_controlnet_weights(allow_network=False))


def _replace_request(
    params: GenerationParams, extract_png: bytes, manager: JobManager
) -> Img2ImgRequest:
    """Resolve a Replace submission: the uploaded change mask (required and
    size-checked at submission) is read as is, the recipe is fixed
    (@doc docs/backend/replace.md#the-recipe)."""
    assert params.mask_png is not None  # validated
    pixels = png_to_pixels01(extract_png)
    try:
        return replace_request(
            pixels=pixels,
            mask01=png_to_mask01(params.mask_png),
            strip01=None if params.strip_png is None else png_to_mask01(params.strip_png),
            controlnet=manager.require_controlnet(),
            seed=params.seed,
            prompt=params.prompt,
            negative=params.negative,
            schedule_kind=params.schedule_kind,
            steps=params.steps,
            timestep_offset=params.timestep_offset,
            slope=params.slope,
            preview_steps=frozenset(params.preview_steps),
        )
    except EmptySelectionError as exc:
        raise JobError("invalid_params", str(exc)) from None


def _masked_request(params: GenerationParams, extract_png: bytes) -> Img2ImgRequest:
    """Resolve a redraw submission into the render-layer request.

    The extract pixels are decoded at their submitted dims — never rescaled.
    The sampler mask is the uploaded change mask when the request carries one
    (its dims must equal the extract's); otherwise a full-coverage solid mask
    with linear ramps feathering all four image edges (the feather comes from
    the request or the server default). The mask sets both the step from
    which each block is redrawn and how strongly the result is pasted.

    A requested ControlNet comes without its weights (`net` is None): the
    caller adds them right before sampling, so that the encode runs without
    them in memory.
    """
    pixels = png_to_pixels01(extract_png)
    height, width = pixels.shape[:2]
    try:
        validate_dims(width, height)
    except InvalidDimensions as exc:
        raise JobError(
            "invalid_dimensions",
            f"invalid extract dimensions: {exc.reason}",
            {"width": exc.width, "height": exc.height},
        ) from None

    if params.mask_png is not None:
        mask = png_to_mask01(params.mask_png)
        if mask.shape != (height, width):
            raise JobError(
                "invalid_params",
                f"mask.png is {mask.shape[1]}x{mask.shape[0]}, the extract is "
                f"{width}x{height}",
            )
    else:
        feather = params.feather
        if feather is None:
            # Server default for a submission without one (or a direct
            # JobManager caller): the UI's default paddingPercent of the
            # extract's min side.
            feather = max(1, round(REDRAW_FEATHER_FRACTION * min(width, height)))
        mask = feathered_frame(width, height, feather)
    mask = np.asarray(mask, dtype=np.float32)

    start_sigma = params.start_sigma
    if start_sigma is None and params.schedule_kind == "exponential":
        start_sigma = REDRAW_DEFAULT_START_SIGMA
    control = None
    if params.controlnet is not None:
        shown = model_input(pixels, params.auto_color).astype(np.float32)
        control = ControlSpec(
            net=None,
            conditions=[mx.array(shown[None])],
            control_types=[CONTROL_TYPE_TILE],
            scale=params.controlnet.strength,
            end=params.controlnet.end_at,
        )
    return Img2ImgRequest(
        pixels=pixels,
        mask=mask,
        paste_alpha=ramp_paste_weight(mask),
        start_steps=ramp_start_steps(mask, params.steps),
        seed=params.seed,
        prompt=params.prompt,
        schedule_kind=params.schedule_kind,
        steps=params.steps,
        negative=params.negative,
        timestep_offset=params.timestep_offset,
        slope=params.slope,
        start_sigma=start_sigma,
        preview_steps=frozenset(params.preview_steps),
        auto_color=params.auto_color,
        control=control,
    )


def _step_screen(
    detector: NsfwScorer,
) -> Callable[[int, np.ndarray], tuple[np.ndarray, bool]]:
    """Per-job step screen: blur a flagged preview, stop on the streak rule."""
    rule = StepScreener()

    def screen(step: int, image: np.ndarray) -> tuple[np.ndarray, bool]:
        score = detector.score(image)
        if rule.observe(score):
            raise NsfwBlockedError("step", score)
        if score >= BLUR_THRESHOLD:
            return blur_heavily(image), True
        return image, False

    return screen


def _run_generation(
    job: Job,
    params: GenerationParams,
    extract_png: bytes | None,  # the extract blob arrives with redraw
    manager: JobManager,
) -> None:
    """Default runner: load/prepare the bundle, render, stream events."""
    # Under SFW the detector must be ready and the redraw source clean before
    # any checkpoint work: the job fails closed, never unscreened.
    detector = manager.require_detector() if params.sfw else None
    if detector is not None and extract_png is not None:
        source_score = detector.score(png_to_pixels01(extract_png))
        if source_score >= BLOCK_THRESHOLD:
            raise NsfwBlockedError("source", source_score)
    memory = job.memory or manager.job_memory(params, extract_png)
    if params.uses_controlnet:
        manager.keep_controlnet()
    bundle = manager.prepare_bundle(params, memory, job.stop_if_cancelled)
    job.stop_if_cancelled()

    def encode_prompt() -> Any:
        memory.before_prompt(bundle)
        memory.read(bundle.text_part)
        return text_conditioning(bundle, params.prompt)

    conditioning = manager.prompts.get_or_encode(
        params.model, params.prompt, encode_prompt
    )
    job.stop_if_cancelled()
    previewer = (
        TaesdPreviewer(ensure_asset(TAESD_DECODER_SPEC))
        if params.preview_steps or detector is not None
        else None
    )

    def emit_preview(image: Any, hidden: bool) -> None:
        kind = b"\x02" if hidden else b"\x00"
        job.emit_frame(kind + pixels01_to_jpeg(image))

    def before_decode() -> None:
        job.stop_if_cancelled()
        memory.before_decode(bundle)

    hooks = RenderHooks(
        on_progress=lambda step, total: job.emit_text(
            {"type": "progress", "step": step, "total_steps": total}
        ),
        on_preview=emit_preview,
        cancel=job.cancel_event.is_set,
        before_decode=before_decode,
    )
    if detector is not None:
        hooks.screen = _step_screen(detector)
        # Every step below the final one; the final image is checked whole.
        hooks.screen_steps = frozenset(range(1, params.steps))
    if params.mode == "generate":
        memory.before_sampling(bundle)
        result = render_txt2img(
            bundle,
            Txt2ImgRequest(
                width=params.width or 0,
                height=params.height or 0,
                seed=params.seed,
                prompt=params.prompt,
                negative=params.negative,
                schedule_kind=params.schedule_kind,
                steps=params.steps,
                timestep_offset=params.timestep_offset,
                slope=params.slope,
                preview_steps=frozenset(params.preview_steps),
                conditioning=conditioning,
            ),
            previewer=previewer,
            hooks=hooks,
        )
        done: dict[str, Any] = {
            "type": "done",
            "token_counts": result.token_counts,
            "step_seconds": [round(t, 3) for t in result.step_seconds],
        }
    else:
        assert extract_png is not None  # validated at submission
        request = (
            None
            if params.variant == "replace"
            else _masked_request(params, extract_png)
        )
        # The composite encode is deterministic in the decoded extract pixels
        # and the auto-color switch, so a resubmit with both unchanged (and the
        # same checkpoint) reuses the cached latent bitwise; any byte change
        # misses by construction.
        def encode() -> Any:
            memory.before_encode(bundle)
            pixels = png_to_pixels01(extract_png)
            return encode_composite(bundle, model_input(pixels, params.auto_color))

        latent, encode_hit = manager.latents.get_or_encode(
            params.model, extract_png, params.auto_color, encode=encode
        )
        job.stop_if_cancelled()
        memory.before_sampling(bundle)
        # The ControlNet is loaded only now: the encode did not need it.
        if request is None:
            request = _replace_request(params, extract_png, manager)
        elif request.control is not None:
            request.control.net = manager.require_controlnet()
        request.latent = latent
        request.conditioning = conditioning
        result = render_img2img(
            bundle,
            request,
            previewer=previewer,
            hooks=hooks,
        )
        done = {
            "type": "done",
            "token_counts": result.token_counts,
            "step_seconds": [round(t, 3) for t in result.step_seconds],
            "encode_cache": "hit" if encode_hit else "miss",
            # Latent-space blend report: unmasked region must be bitwise.
            "preservation": {
                "preserved_max_abs_diff": result.preservation[
                    "preserved_max_abs_diff"
                ],
                "masked_mean_abs_diff": result.preservation["masked_mean_abs_diff"],
            },
        }
    if not bundle.vae_fp16_ok:
        manager.overflowing_vaes.add(params.model)
    if detector is not None:
        final_score = detector.score(result.image)
        if final_score >= BLOCK_THRESHOLD:
            raise NsfwBlockedError("final", final_score)
    job.stop_if_cancelled()
    done["memory"] = memory.report()
    log_report(job.id, done["memory"])
    job.emit_text(done)
    job.emit_frame(b"\x01" + pixels01_to_png(result.image))
    job.state = "done"


class JobManager:
    """Owns the single in-flight job and its worker thread."""

    def __init__(
        self,
        models: Any,
        keeper: MemoryKeeper | None = None,
        group: UseGroup | None = None,
    ):
        self.models = models
        self.keeper = keeper or MemoryKeeper()
        self.runner: Runner = _run_generation
        self._lock = threading.Lock()
        self._job: Job | None = None
        # Composite latents keyed by submission bytes: the "tweak prompt/seed"
        # resubmit loop skips the ~1 s fp16 VAE encode (core.latent_cache).
        self.latents = CompositeLatentCache()
        self.prompts = PromptCache()
        # Checkpoints whose VAE is known to overflow in half precision.
        self.overflowing_vaes: set[str] = set()
        # SFW detector: loaded on first SFW job, swap-able in tests.
        self.detector_loader: Callable[[], NsfwScorer] = load_detector
        self._detector: NsfwScorer | None = None
        # Union ControlNet: loaded on the first job that uses it, swap-able in
        # tests.
        self.controlnet_loader: Callable[[], Any] = _load_cached_controlnet
        self._controlnet: Any = None
        # A job is one session of the group it shares with the checkpoints.
        self.group = group or UseGroup()
        self._controlnet_holding = Holding(
            "the ControlNet",
            weights_gb=2.3,
            work_gb=1.4,
            loaded=lambda: self._controlnet is not None,
            drop=self._drop_controlnet,
            group=self.group,
            idle_seconds=ACTIVE_IDLE_SECONDS,
        )
        self.keeper.add(self._controlnet_holding)

    def _drop_controlnet(self) -> None:
        self._controlnet = None

    def job_memory(self, params: GenerationParams, extract_png: bytes | None) -> JobMemory:
        """The memory record of one job, sized by its picture."""
        width, height = params.width or 0, params.height or 0
        if extract_png is not None:
            width, height = Image.open(io.BytesIO(extract_png)).size
        return JobMemory(
            self.keeper,
            self.group,
            width * height / 1024**2,
            controlnet=self._controlnet_holding if params.uses_controlnet else None,
            full_precision_vae=params.model in self.overflowing_vaes,
        )

    def keep_controlnet(self) -> None:
        """Hold on to a ControlNet that is loaded already; the job needs it."""
        if self._controlnet is not None:
            self.group.mark(self._controlnet_holding)

    def require_detector(self) -> NsfwScorer:
        """The loaded detector; a typed error when its asset is not ready."""
        if self._detector is None:
            try:
                self._detector = self.detector_loader()
            except DetectorUnavailableError as exc:
                raise JobError(
                    "sfw_unavailable",
                    "SFW mode is on but the NSFW detector is not ready "
                    f"({exc}); nothing was generated",
                ) from None
        return self._detector

    def require_controlnet(self) -> Any:
        """The loaded union ControlNet, loaded once on first use; a typed
        error while its support asset is not downloaded (a job never starts
        the multi-gigabyte download itself)."""
        if self._controlnet is None:
            self._controlnet_holding.before_load()
            try:
                self._controlnet = self.controlnet_loader()
            except AssetError as exc:
                raise JobError(
                    "asset_not_ready",
                    "This redraw needs the union ControlNet, which is not downloaded yet "
                    f"(support asset 'controlnet'): {exc}",
                ) from None
        self.group.mark(self._controlnet_holding)
        return self._controlnet

    @property
    def active_job_id(self) -> str | None:
        with self._lock:
            job = self._job
        return job.id if job is not None and job.state == "running" else None

    def get(self, job_id: str) -> Job | None:
        with self._lock:
            job = self._job
        return job if job is not None and job.id == job_id else None

    def submit(
        self,
        params: GenerationParams,
        extract_png: bytes | None = None,
    ) -> Job:
        """Accept a generation and start its worker thread.

        Synchronous checks run before the job id is handed out: checkpoint
        resolution (offline-only, never downloads) and LoRA compatibility;
        single-flight is enforced against the currently running job.
        """
        state = self._merged_lora(params.model)
        if state is not None and (params.lora_asset, params.lora_strength) != state:
            raise JobError(
                "invalid_params",
                f"checkpoint {params.model!r} already has LoRA {state[0]!r} "
                f"merged at strength {state[1]}; submit that configuration or "
                f"restart the backend",
                {"merged": {"asset_id": state[0], "strength": state[1]}},
            )
        # Offline-only resolution: raises AssetError (typed 404) for a
        # not-installed catalog id before anything is accepted.
        self.models.resolve_path(params.model)

        with self._lock:
            current = self._job
            if current is not None and current.state == "running":
                raise JobError(
                    "job_active",
                    f"job {current.id} is still running",
                    {"job_id": current.id},
                )
            job = Job(uuid.uuid4().hex)
            self._job = job

        thread = threading.Thread(
            target=self._thread_main,
            args=(job, params, extract_png),
            name=f"job-{job.id}",
            daemon=True,
        )
        thread.start()
        return job

    def cancel(self, job_id: str) -> bool:
        """Set the cancel flag on a running job; acknowledged by the stream."""
        job = self.get(job_id)
        if job is None or job.state != "running":
            return False
        job.cancel_event.set()
        return True

    def _thread_main(
        self,
        job: Job,
        params: GenerationParams,
        extract_png: bytes | None,
    ) -> None:
        try:
            job.memory = self.job_memory(params, extract_png)
            turn = self.keeper.gate.admit(job.memory.work, job.cancel_event.is_set)
            with turn, self.group.session():
                self.runner(job, params, extract_png, self)
        except (CancelledGeneration, WaitCancelled):
            job.state = "cancelled"
            job.emit_text({"type": "cancelled"})
        except NsfwBlockedError as exc:
            job.state = "blocked"
            job.emit_text({"type": "blocked", **error_payload(exc)})
        except BaseException as exc:  # noqa: BLE001 — thread boundary: everything maps to an event
            job.state = "error"
            job.emit_text({"type": "error", **error_payload(exc)})

    def _merged_lora(self, model_id: str) -> tuple[str, float] | None:
        """LoRA merged into the checkpoint's resident UNet, if any.

        The merge mutates the UNet in place and is sticky for as long as the
        bundle stays resident (an unmerge is not supported): a later job must
        request the same asset and strength. The record lives on the bundle,
        so an evicted and reloaded checkpoint starts pristine.
        """
        bundle = self.models.resident_bundle(model_id)
        return None if bundle is None else bundle.merged_lora

    def prepare_bundle(
        self,
        params: GenerationParams,
        memory: JobMemory,
        checkpoint: Callable[[], None] = lambda: None,
    ) -> Any:
        """The checkpoint ready to sample: loaded, VAE cast, LoRA merged.
        `checkpoint` is called in between, where the work may be given up."""
        models = self.models
        if models.resident_bundle(params.model) is None:
            memory.before_load(None)
            bundle = models.get_bundle(params.model)
        else:
            bundle = models.get_bundle(params.model)
            memory.before_load(bundle)
        checkpoint()
        _ensure_fp16_vae(bundle, params.model in self.overflowing_vaes)
        self._ensure_lora(params, bundle, memory)
        return bundle

    def _ensure_lora(
        self, params: GenerationParams, bundle: Any, memory: JobMemory
    ) -> None:
        """Have the UNet in memory, with the requested LoRA merged in place
        once per loaded UNet."""
        state = bundle.merged_lora
        if params.lora_asset is None or params.lora_strength is None:
            if state is not None:
                raise JobError(
                    "invalid_params",
                    f"checkpoint {params.model!r} already has LoRA {state[0]!r} "
                    f"merged at strength {state[1]}; submit that configuration "
                    f"or restart the backend",
                )
            memory.read(bundle.unet_part)
            return
        wanted = (params.lora_asset, params.lora_strength)
        if wanted == state:
            return
        path = self.models.dmd2_lora_path()
        memory.read(bundle.unet_part)
        merge_lora_unet(bundle.unet, path, strength=params.lora_strength)
        bundle.merged_lora = wanted
