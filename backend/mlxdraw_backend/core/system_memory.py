"""What macOS says about memory: the pressure level and what is available.

Both are system-wide, so they cover every program on the Mac
(@doc docs/backend/memory-relief.md#macos-memory-pressure).
"""

from __future__ import annotations

import ctypes
import logging
from enum import IntEnum
from functools import cache

logger = logging.getLogger("mlxdraw.memory")


class Pressure(IntEnum):
    """macOS memory pressure (the values of its sysctl)."""

    NORMAL = 1
    WARNING = 2
    CRITICAL = 4


class _VmStatistics64(ctypes.Structure):
    """`vm_statistics64` of <mach/vm_statistics.h>; counts are pages."""

    _fields_ = [
        ("free_count", ctypes.c_uint32),
        ("active_count", ctypes.c_uint32),
        ("inactive_count", ctypes.c_uint32),
        ("wire_count", ctypes.c_uint32),
        ("zero_fill_count", ctypes.c_uint64),
        ("reactivations", ctypes.c_uint64),
        ("pageins", ctypes.c_uint64),
        ("pageouts", ctypes.c_uint64),
        ("faults", ctypes.c_uint64),
        ("cow_faults", ctypes.c_uint64),
        ("lookups", ctypes.c_uint64),
        ("hits", ctypes.c_uint64),
        ("purges", ctypes.c_uint64),
        ("purgeable_count", ctypes.c_uint32),
        ("speculative_count", ctypes.c_uint32),
        ("decompressions", ctypes.c_uint64),
        ("compressions", ctypes.c_uint64),
        ("swapins", ctypes.c_uint64),
        ("swapouts", ctypes.c_uint64),
        ("compressor_page_count", ctypes.c_uint32),
        ("throttled_count", ctypes.c_uint32),
        ("external_page_count", ctypes.c_uint32),
        ("internal_page_count", ctypes.c_uint32),
        ("total_uncompressed_pages_in_compressor", ctypes.c_uint64),
    ]


_HOST_VM_INFO64 = 4


@cache
def _system() -> tuple[ctypes.CDLL, int]:
    """The system library and this host's port (each call would add a reference)."""
    lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
    lib.mach_host_self.restype = ctypes.c_uint32
    return lib, lib.mach_host_self()


def pressure_level() -> Pressure:
    """The current level; normal when it cannot be read."""
    try:
        lib, _host = _system()
        value = ctypes.c_int(0)
        size = ctypes.c_size_t(ctypes.sizeof(value))
        failed = lib.sysctlbyname(
            b"kern.memorystatus_vm_pressure_level",
            ctypes.byref(value),
            ctypes.byref(size),
            None,
            ctypes.c_size_t(0),
        )
        return Pressure.NORMAL if failed else Pressure(value.value)
    except (OSError, AttributeError, ValueError):
        logger.debug("memory pressure cannot be read", exc_info=True)
        return Pressure.NORMAL


def available_bytes() -> int | None:
    """Memory macOS can hand out without compressing or swapping: free pages
    plus the ones it can drop (file cache, purgeable). An estimate; None when
    it cannot be read."""
    try:
        lib, host = _system()
        stats = _VmStatistics64()
        count = ctypes.c_uint32(ctypes.sizeof(stats) // 4)
        if lib.host_statistics64(
            ctypes.c_uint32(host),
            ctypes.c_int(_HOST_VM_INFO64),
            ctypes.byref(stats),
            ctypes.byref(count),
        ):
            return None
        page_size = ctypes.c_size_t.in_dll(lib, "vm_kernel_page_size").value
    except (OSError, AttributeError, ValueError):
        logger.debug("available memory cannot be read", exc_info=True)
        return None
    # Read-ahead pages count as both free and file cache.
    pages = (
        stats.free_count
        - stats.speculative_count
        + stats.external_page_count
        + stats.purgeable_count
    )
    return pages * page_size
