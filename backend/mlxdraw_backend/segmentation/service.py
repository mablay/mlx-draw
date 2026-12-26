"""SAM 2.1 entity-mask service: lazy load, serialized calls.

The checkpoint resolves through the shared HF cache like every other support
asset (sha-pinned single file, @doc docs/backend/model-management.md); the
`mlx-sam` runtime imports lazily on first use and its weights
(about 200 MB) stay in memory until the memory keeper releases them
(core/residency.py).

Predict calls serialize behind one lock (single-flight): concurrent requests
wait, they never interleave on the one model. The image encoder runs once
per distinct image; the encoded features are kept in a small LRU keyed by
the content sha256, so repeated predictions on the same image skip the
expensive encode (~0.25 s) and cost only the mask decode.

Single-image prompting, not the video tracker: the decoder runs directly on
the encoded features. A single point is ambiguous (part, sub-object, whole),
so it asks for SAM's three ambiguity candidates. More points are answered by
deterministic replay with a mask prior: point 1 is decoded with the three
candidates, the candidate the client names (`first_candidate`, an index into
the answered order) is fed back as the decoder's `mask_input` for points 1-2,
that single-mask result for points 1-3, and so on. Later points therefore
refine the chosen mask instead of re-deciding its scale
(@doc docs/backend/segmentation.md#mask-selection). Intermediate steps stay
at the decoder's low resolution; only the final candidates are upsampled.

A single point answers with all three candidates, ordered small -> large by
the positive-logit area at the decoder's low resolution (the same order the
replay indexes into), plus the index of the chosen one: the requested
candidate, else the largest. The most confident candidate in a cluttered
scene is usually a part of the object, so the default selects the whole and
the client may cycle down to smaller ones.

There is no session state: every call applies the FULL prompt set in one
go. Removing a point or flipping its polarity is just a different prompt
set, so prompts never leak between requests.

Points are in the uploaded image's own pixel coordinates with SAM's labels
(1 = include, 0 = exclude); the mask comes back at the same resolution as a
soft {0, 1} numpy frame plus the crop box and coverage ratio the route turns
into the typed response.
"""

from __future__ import annotations

import logging
from collections import OrderedDict
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

import numpy as np
from PIL import Image

from ..core.residency import Holding
from ..models.assets import (
    MATTING_SPEC,
    SAM_REPO,
    SAM_SHA256,
    SAM_SPEC,
    AssetError,
    AssetSpec,
    ensure_asset,
)
from ..pipeline.inpaint import soften_mask
from .geometry import (
    binary_coverage,
    crop_mask,
    mask_crop_box,
)

logger = logging.getLogger("mlxdraw.segmentation")

# Soft matte ramp radius: the binary mask edge becomes a ~2 px ramp whose 0.5
# level is the binary edge (@doc docs/backend/segmentation.md).
FEATHER_RADIUS = 2
# Cached per-image encodings (each ~tens of MB): keep the last four images so
# refining one composite while flip-flopping between composites stays on the
# fast path.
STATE_CACHE_CAP = 4
# Feed the previous step's mask back to the decoder as a prior while replaying
# a multi-point prompt set.
USE_PRIOR = True
# SAM 2.1's square input resolution; prompts are scaled into this space.
SAM_IMAGE_SIZE = 1024


class Matter(Protocol):
    """Matting model: the image and a binary selection -> alpha at the image raster."""

    def alpha(self, image: Image.Image, binary: np.ndarray) -> np.ndarray: ...


class InvalidCandidateError(ValueError):
    """`first_candidate` does not index one of the first point's candidates."""


class SegmentationUnavailableError(RuntimeError):
    """The SAM runtime or checkpoint failed to load or run."""


@dataclass(frozen=True)
class SegmentResult:
    """One prompt set's mask at the uploaded image's full resolution."""

    width: int
    height: int
    coverage: float
    score: float  # the decoder's predicted IoU for this candidate
    box: tuple[int, int, int, int]  # mask_crop_box rectangle (x, y, w, h)
    # Soft matte (H, W) in [0, 1]: the binary mask edge feathered in place.
    mask01: np.ndarray

    def cropped_mask(self) -> np.ndarray:
        """The soft mask reduced to the crop rectangle."""
        return crop_mask(self.mask01, self.box)


@dataclass(frozen=True)
class SegmentPrediction:
    """All candidates of one prompt set, small -> large, and the default."""

    candidates: tuple[SegmentResult, ...]
    chosen: int


def pick_default(coverages: Sequence[float]) -> int:
    """Index of the largest-coverage candidate: the whole object."""
    return max(range(len(coverages)), key=lambda i: coverages[i])


def _order_by_area(low_res: np.ndarray) -> list[int]:
    """Candidate indices ordered small -> large by positive low-res logit area."""
    areas = [int((low_res[k] > 0.0).sum()) for k in range(low_res.shape[0])]
    return sorted(range(len(areas)), key=lambda k: areas[k])


def _replay(
    decode: Callable[
        [np.ndarray, np.ndarray, np.ndarray | None, bool], tuple[np.ndarray, np.ndarray]
    ],
    coords: np.ndarray,
    labels: np.ndarray,
    first_candidate: int | None,
) -> tuple[np.ndarray, np.ndarray]:
    """Decode the prompt set point by point, feeding each result forward.

    `decode(coords, labels, mask_input, multimask)` returns low-res logits
    `(K, h, w)` and IoUs `(K,)`. A one-point set returns every candidate.
    """
    low_res, ious = decode(coords[:1], labels[:1], None, True)
    order = _order_by_area(low_res)
    if first_candidate is not None and not 0 <= first_candidate < len(order):
        raise InvalidCandidateError(
            f"first_candidate {first_candidate} is out of range for {len(order)} candidates"
        )
    if len(coords) == 1:
        return low_res, ious
    pick = order[first_candidate] if first_candidate is not None else order[-1]
    prev = low_res[pick]
    for k in range(2, len(coords) + 1):
        prior = prev[None, None] if USE_PRIOR else None
        low_res, ious = decode(coords[:k], labels[:k], prior, False)
        prev = low_res[0]
    return low_res, ious


class SegmentationService:
    """Cut-out entry point over SAM 2.1 small."""

    def __init__(
        self,
        repo_id: str = SAM_REPO,
        sha256: str = SAM_SHA256,
    ):
        self._repo_id = repo_id
        self._sha256 = sha256
        self._model: Any = None
        self._matting: Matter | None = None
        self._matting_failed = False
        self._states: OrderedDict[str, dict] = OrderedDict()
        self.holding = Holding(
            "the magic mask models",
            weights_gb=0.47,
            work_gb=2.6,
            loaded=lambda: self.loaded,
            drop=self._drop,
        )

    def _drop(self) -> None:
        """Both models and the encoded images; a failed matting load stays remembered."""
        self._model = None
        self._matting = None
        self._states.clear()

    @property
    def loaded(self) -> bool:
        return self._model is not None

    def predict(
        self,
        image: Image.Image,
        content_sha256: str,
        points: Sequence[tuple[float, float, int]],
        first_candidate: int | None = None,
        matte: bool = False,
    ) -> SegmentPrediction:
        """One prompt set -> candidate masks (coverage, crop box) and the default.

        `content_sha256` keys the per-image state cache (the route hashes the
        uploaded content PNG); `points` is the full prompt set — pixel
        coordinates in the image's own raster space with SAM's labels
        (1 = include, 0 = exclude). Every call applies the whole set; there
        is no incremental session state. `first_candidate` indexes the first
        point's candidates (in answered order) and seeds the mask prior.
        `matte` answers the chosen candidate with real alpha from the matting
        model; the other candidates stay binary with a short ramp, and every
        candidate does when the matting model is unavailable.
        """
        width, height = image.size
        coords = np.array(
            [
                [float(x) * SAM_IMAGE_SIZE / width, float(y) * SAM_IMAGE_SIZE / height]
                for x, y, _label in points
            ],
            dtype=np.float32,
        )
        labels = np.array([int(label) for _x, _y, label in points], dtype=np.int32)
        with self.holding.use():
            model = self._ensure_loaded()
            encoded = self._encoded_for(model, content_sha256, image)
            try:
                import mlx.core as mx

                def decode(
                    c: np.ndarray,
                    lab: np.ndarray,
                    prior: np.ndarray | None,
                    multimask: bool,
                ) -> tuple[np.ndarray, np.ndarray]:
                    out = model.predict_from_encoded(
                        encoded,
                        mx.array(c[None]),
                        mx.array(lab[None]),
                        mask_input=None if prior is None else mx.array(prior),
                        multimask_output=multimask,
                    )
                    return (
                        np.array(out["low_res_masks"][0], dtype=np.float32),
                        np.array(out["ious"][0], dtype=np.float32),
                    )

                low_res, ious = _replay(decode, coords, labels, first_candidate)
            except InvalidCandidateError:
                raise
            except Exception as exc:
                raise SegmentationUnavailableError(
                    f"segmentation run failed: {exc}"
                ) from exc
            results = [
                _build_result(low_res[k], float(ious[k]), width, height)
                for k in range(low_res.shape[0])
            ]
            order = _order_by_area(low_res)
            candidates = [results[k] for k in order]
            if len(points) == 1 and first_candidate is not None:
                chosen = first_candidate
            else:
                chosen = pick_default([c.coverage for c in candidates])
            if matte:
                soft = self._matte(
                    image, low_res[order[chosen]], float(ious[order[chosen]])
                )
                if soft is not None:
                    candidates[chosen] = soft
        return SegmentPrediction(candidates=tuple(candidates), chosen=chosen)

    def _matte(
        self, image: Image.Image, low_res: np.ndarray, score: float
    ) -> SegmentResult | None:
        """The candidate with real alpha, or None when matting cannot run.

        Results are never refused: a missing model or a failing run leaves
        the caller with the binary mask.
        """
        matter = self._ensure_matting()
        if matter is None:
            return None
        width, height = image.size
        binary = (_upsample_logits(low_res, width, height) > 0.0).astype(np.float32)
        try:
            alpha = np.clip(
                np.asarray(matter.alpha(image, binary), dtype=np.float32), 0.0, 1.0
            )
        except Exception:
            logger.warning(
                "soft matte failed; answering the binary mask", exc_info=True
            )
            return None
        solid = (alpha > 0.5).astype(np.float32)
        if not solid.any():
            return None
        return SegmentResult(
            width=width,
            height=height,
            coverage=binary_coverage(solid),
            score=score,
            box=mask_crop_box(solid),
            mask01=alpha,
        )

    def _ensure_matting(self) -> Matter | None:
        """The resident matting model, loaded on first use; None when unavailable."""
        if self._matting is not None:
            return self._matting
        if self._matting_failed:
            return None
        try:
            from .matting import TrimapMatter, ViTMatte

            path = ensure_asset(MATTING_SPEC, allow_network=False)
            self._matting = TrimapMatter(ViTMatte.from_file(path))
        except Exception as exc:  # noqa: BLE001 — absent asset or failed load: binary mask
            logger.info("soft matte unavailable: %s", exc)
            # An absent asset may arrive later (bootstrap download); a broken
            # one will not heal, so only the latter is remembered.
            self._matting_failed = not isinstance(exc, AssetError)
        return self._matting

    def _ensure_loaded(self) -> Any:
        if self._model is not None:
            return self._model
        try:
            from mlx_sam.weights import load_image_segmenter
        except ImportError as exc:
            raise SegmentationUnavailableError(
                "the segmentation runtime is not installed: the `segmentation` "
                "extra (mlx-sam) is a Python-3.14-only package; run the backend "
                "with --python 3.14 --extra segmentation"
            ) from exc
        self.holding.before_load()
        try:
            path = ensure_asset(
                AssetSpec(SAM_SPEC.repo_id, SAM_SPEC.filename, self._sha256)
            )
            model = load_image_segmenter(path, model_id=self._repo_id)
            model.set_image_size(SAM_IMAGE_SIZE)
            self._model = model
        except SegmentationUnavailableError:
            raise
        except Exception as exc:
            raise SegmentationUnavailableError(
                f"SAM 2.1 load failed for {self._repo_id}: {exc}"
            ) from exc
        return self._model

    def _encoded_for(self, model: Any, sha: str, image: Image.Image) -> dict:
        """Encoded image features, LRU-capped and keyed by content sha256.

        A cache hit skips the image encode entirely; the features are
        evaluated eagerly so the cached arrays hold no pending graph.
        """
        encoded = self._states.get(sha)
        if encoded is not None:
            self._states.move_to_end(sha)
            return encoded
        try:
            import mlx.core as mx
            from mlx_sam.preprocess import preprocess_image

            encoded = model.encode_image(
                mx.array(preprocess_image(image, image_size=SAM_IMAGE_SIZE))
            )
            mx.eval(
                encoded["vision_features"],
                *encoded["vision_pos_enc"],
                *encoded["high_res_features"],
            )
        except Exception as exc:
            raise SegmentationUnavailableError(
                f"segmentation image encode failed: {exc}"
            ) from exc
        self._states[sha] = encoded
        while len(self._states) > STATE_CACHE_CAP:
            self._states.popitem(last=False)
        return encoded


def _build_result(
    low_res: np.ndarray, score: float, width: int, height: int
) -> SegmentResult:
    """Upsample, binarize, measure, and feather one candidate."""
    binary = (_upsample_logits(low_res, width, height) > 0.0).astype(np.float32)
    return SegmentResult(
        width=width,
        height=height,
        coverage=binary_coverage(binary),
        score=score,
        box=mask_crop_box(binary),
        mask01=soften_mask(binary, FEATHER_RADIUS),
    )


def _upsample_logits(low_res: np.ndarray, width: int, height: int) -> np.ndarray:
    """Bilinear resize of the decoder's low-res logits to the image raster."""
    resized = Image.fromarray(low_res.astype(np.float32)).resize(
        (width, height), Image.Resampling.BILINEAR
    )
    return np.asarray(resized, dtype=np.float32)
