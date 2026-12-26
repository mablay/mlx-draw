"""Stand-ins shared by the job tests."""

from types import SimpleNamespace
from typing import Any, cast

from mlxdraw_backend.pipeline.bundle import TEXT_ENCODERS_GB, UNET_GB, Part, SdxlBundle


def stub_part(name: str, gb: float, reads: list[str] | None = None) -> Part[Any]:
    """A part without weights; `reads` records every reading after the first."""

    def reload() -> Any:
        if reads is not None:
            reads.append(name)
        return (SimpleNamespace(parameters=dict),)

    return Part(name, gb, (SimpleNamespace(parameters=dict),), reload)


def stub_bundle(**over: Any) -> SdxlBundle:
    """A checkpoint without weights, its VAE cast to half precision."""
    nothing = cast(Any, None)
    fields: dict[str, Any] = {
        "unet_part": stub_part("the UNet", UNET_GB),
        "text_part": stub_part("the text encoders", TEXT_ENCODERS_GB),
        "tokenizer_1": nothing,
        "tokenizer_2": nothing,
        "autoencoder": nothing,
        "vae_cast": True,
        "vae_fp32_params": {},
        "load_vae_fp32": dict,
    }
    return SdxlBundle(**{**fields, **over})
