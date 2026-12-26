"""Run the backend: `python -m mlxdraw_backend [--host [ADDRESS]]`.

Without flags only this computer can reach it. `--host` opens it to the
network, the same flag Vite uses for the frontend
(@doc docs/backend/overview.md#who-may-connect).
"""

from __future__ import annotations

import argparse
from dataclasses import replace

import uvicorn

from .api.app import create_app
from .core.settings import Settings

ALL_INTERFACES = "0.0.0.0"


def parse_settings(argv: list[str] | None = None) -> tuple[Settings, str]:
    """The process settings with the command line applied, and the log level."""
    settings = Settings.from_env()
    parser = argparse.ArgumentParser(prog="pnpm serve", description="MLX Draw backend")
    parser.add_argument(
        "--host",
        nargs="?",
        const=ALL_INTERFACES,
        default=settings.host,
        metavar="ADDRESS",
        help="accept connections from other devices on the network; with an "
        "address, listen on that one only",
    )
    parser.add_argument("--port", type=int, default=settings.port)
    parser.add_argument(
        "--log-level",
        default="info",
        choices=["critical", "error", "warning", "info", "debug", "trace"],
    )
    args = parser.parse_args(argv)
    return replace(settings, host=args.host, port=args.port), args.log_level


def main() -> None:
    settings, log_level = parse_settings()
    uvicorn.run(
        lambda: create_app(settings),
        factory=True,
        host=settings.host,
        port=settings.port,
        log_level=log_level,
    )


if __name__ == "__main__":
    main()
