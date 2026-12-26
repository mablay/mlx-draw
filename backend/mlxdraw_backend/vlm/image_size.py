"""The caption model's input size (@doc docs/backend/vlm.md#input-size)."""

from __future__ import annotations

import math

from PIL import Image

# The vision encoder's position grid: 48 x 48 patches of 16 px.
NATURAL_SIDE = 48 * 16


def fit_input(image: Image.Image) -> Image.Image:
    """The image scaled down to the model's natural input area, aspect kept.

    A smaller image is returned as it is.
    """
    scale = NATURAL_SIDE / math.sqrt(image.width * image.height)
    if scale >= 1.0:
        return image
    size = (
        max(1, round(image.width * scale)),
        max(1, round(image.height * scale)),
    )
    return image.resize(size, Image.Resampling.LANCZOS)
