"""VLM prompt tests (CPU-only, offline-safe): caption-length routing."""

from mlxdraw_backend.vlm import caption_call, describe_prompt
from mlxdraw_backend.vlm.prompts import SYSTEM_PROMPT


def test_describe_prompt_is_the_plain_question():
    assert describe_prompt("What is this?") == "What is this?"


def test_caption_lengths_map_to_plain_instructions():
    prompts = {length: caption_call(length)[0] for length in ("short", "normal", "detailed")}
    assert len(set(prompts.values())) == 3
    assert all(p and "<|" not in p for p in prompts.values())


def test_short_caption_has_the_smallest_budget():
    assert caption_call("short")[1] < caption_call("normal")[1]
    assert caption_call("normal")[1] == caption_call("detailed")[1]


def test_system_prompt_forbids_conversational_framing():
    assert "no preamble" in SYSTEM_PROMPT
    assert "no markdown" in SYSTEM_PROMPT


def test_system_prompt_budgets_answers_for_the_generation_prompt_limit():
    assert "under 45 words" in SYSTEM_PROMPT
    assert "77 tokens" in SYSTEM_PROMPT
