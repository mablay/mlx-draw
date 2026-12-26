"""The `--host` flag of `pnpm serve`."""

from mlxdraw_backend.__main__ import parse_settings


def test_the_host_flag():
    assert parse_settings([])[0].host == "127.0.0.1"
    assert parse_settings(["--host"])[0].host == "0.0.0.0"
    assert parse_settings(["--host", "192.168.1.20"])[0].host == "192.168.1.20"
    assert parse_settings(["--port", "9000"])[0].port == 9000
