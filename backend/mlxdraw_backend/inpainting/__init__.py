"""Object-removal fill: Big-LaMa (MLX, fp32) fills a hole from its surroundings."""

from .service import InpaintingService, InpaintingUnavailableError

__all__ = ["InpaintingService", "InpaintingUnavailableError"]
