"""Schedule-math tests (CPU-only): exact reference sigma tables.

Fixtures pin the validated reference values:
- exponential@8 with the tuned end_timestep=20 floor -> exact timesteps
  [999, 880, 736, 560, 359, 179, 67, 20];
- normal@4 sigma table equals the reference values
  (t = [999, 666, 333, 0]);
- lcm-uniform@4 = diffusers LCMScheduler convention [999, 749, 499, 249].
"""

import math

import numpy as np
import pytest

from mlxdraw_backend.pipeline.schedules import (
    sched_exponential,
    sched_lcm_uniform,
    sched_normal,
    sdxl_sigmas,
    sigma_at,
    timestep_nearest,
)

SIGMA_MAX = 14.614641229333639
SIGMA_MIN = 0.029167158151720367


def timesteps(sigmas: list[float], table: np.ndarray) -> list[int]:
    """UNet-call timesteps: nearest log-sigma indices, excluding the final 0."""
    return [timestep_nearest(s, table) for s in sigmas[:-1]]


def test_sigma_table_bounds():
    table = sdxl_sigmas()
    assert table.shape == (1000,)
    assert table[0] == pytest.approx(SIGMA_MIN, rel=1e-9)
    assert table[-1] == pytest.approx(SIGMA_MAX, rel=1e-9)


def test_normal_4_exact_sigmas():
    table = sdxl_sigmas()
    sigs = sched_normal(table, 4)
    assert sigs == pytest.approx(
        [SIGMA_MAX, 2.9183071154268285, 0.9323579668348474, SIGMA_MIN, 0.0], rel=1e-9
    )
    assert timesteps(sigs, table) == [999, 666, 333, 0]
    assert sigs[-1] == 0.0  # final sigma is always 0


def test_exponential_8_offset_20_exact_timesteps():
    """The tuned high-preset schedule: log-even curve ending at t=20."""
    table = sdxl_sigmas()
    sigs = sched_exponential(table, 8, end_timestep=20)
    assert timesteps(sigs, table) == [999, 880, 736, 560, 359, 179, 67, 20]
    assert sigs[-1] == 0.0
    # strictly decreasing log curve between sigma_max and sigma(t=20)
    assert sigs[0] == pytest.approx(SIGMA_MAX, rel=1e-9)
    assert SIGMA_MIN < sigs[-2] < SIGMA_MAX


def test_exponential_8_default_ends_on_sigma_min():
    """end_timestep=0 (default) ends on the sigma_min polish pass."""
    table = sdxl_sigmas()
    sigs = sched_exponential(table, 8)
    assert timesteps(sigs, table)[:1] == [999]
    assert sigs[-2] == pytest.approx(SIGMA_MIN, rel=1e-9)


def test_exponential_slope_bends_curve():
    table = sdxl_sigmas()
    base = sched_exponential(table, 8, end_timestep=20)
    steeper = sched_exponential(table, 8, end_timestep=20, slope=2.0)
    assert steeper[2] < base[2]  # slope>1 drops faster towards the offset
    with pytest.raises(ValueError):
        sched_exponential(table, 8, slope=0.0)


def test_exponential_start_sigma_equals_slicing():
    """A start sigma at the reference schedule's i-th entry with 8 - i steps
    reproduces that schedule sliced at i (slope 1)."""
    table = sdxl_sigmas()
    ref = sched_exponential(table, 8, end_timestep=20)
    for i in range(7):
        started = sched_exponential(table, 8 - i, end_timestep=20, start_sigma=ref[i])
        assert started == pytest.approx(ref[i:], rel=1e-9)


def test_exponential_start_sigma_keeps_effort():
    """Effort is independent of the start point: 8 steps from t=179."""
    table = sdxl_sigmas()
    ref = sched_exponential(table, 8, end_timestep=20)
    sigs = sched_exponential(table, 8, end_timestep=20, start_sigma=ref[5])
    assert timesteps(sigs, table) == [179, 139, 106, 79, 57, 41, 29, 20]


def test_exponential_start_sigma_caps_and_floor():
    table = sdxl_sigmas()
    capped = sched_exponential(table, 8, end_timestep=20, start_sigma=100.0)
    assert capped == pytest.approx(sched_exponential(table, 8, end_timestep=20), rel=1e-12)
    with pytest.raises(ValueError):
        sched_exponential(table, 8, end_timestep=20, start_sigma=sigma_at(20, table))
    # a single step runs at the start sigma itself
    assert sched_exponential(table, 1, end_timestep=20, start_sigma=1.0) == [1.0, 0.0]


def test_lcm_uniform_4_exact_timesteps():
    table = sdxl_sigmas()
    sigs = sched_lcm_uniform(table, 4)
    assert timesteps(sigs, table) == [999, 749, 499, 249]
    assert sigs == pytest.approx(
        [SIGMA_MAX, 4.081729363724308, 1.612886194303876, 0.6932048996386885, 0.0],
        rel=1e-9,
    )


def test_sigma_at_interpolation_and_clamp():
    table = sdxl_sigmas()
    assert sigma_at(999, table) == pytest.approx(SIGMA_MAX, rel=1e-9)
    assert sigma_at(500.5, table) == pytest.approx(
        math.exp(0.5 * math.log(table[500]) + 0.5 * math.log(table[501])), rel=1e-9
    )
    assert sigma_at(2000, table) == pytest.approx(SIGMA_MAX, rel=1e-9)
    assert sigma_at(-5, table) == pytest.approx(SIGMA_MIN, rel=1e-9)
