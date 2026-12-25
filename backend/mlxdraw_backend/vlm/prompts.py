"""Qwen3.5 prompt text for the MLX runtime.

Qwen3.5 is a chat model: the service wraps each prompt in the checkpoint's
own chat template (image placeholder first, thinking disabled), so the
prompts here are plain instructions. A fixed system message keeps the
chat model from answering conversationally: every answer is only the
requested content, as plain prose, with no preamble, headings or markdown.
That matters because describe answers land verbatim in the generation
prompt field and in sprite names. The same message caps answers at about
45 words, which stays under the 77-token limit of the image generator's
text encoder; the system message outranks any longer-form request in the
user question.

The app's caption lengths map onto fixed instructions:

- `short` asks for the main subject's name in two or three words — the
  terse label style the short caption was designed around.
- `normal` asks for a one-sentence description.
- `detailed` asks for a one-paragraph description.
"""

from __future__ import annotations

from typing import Literal

CaptionLength = Literal["short", "normal", "detailed"]

SYSTEM_PROMPT = (
    "You describe images. Reply with only the requested content as plain "
    "prose: no preamble, no introduction, no headings, no lists, no markdown, "
    "no quotation marks and no closing remarks. Describe only what is visible. "
    "Be dense and economical: name the subject first, then its most telling "
    "visual traits (shape, colors, material, style, pose, lighting) as a "
    "comma-separated phrase, with no filler such as 'The image shows' or "
    "'appears to be'. Keep every answer under 45 words, even when asked for "
    "detail, so it fits an image-generation prompt limit of 77 tokens."
)

# App-level answer budget: describe/normal/detailed answers; short captions
# need only a couple of words.
ANSWER_MAX_TOKENS = 200
SHORT_MAX_TOKENS = 16

_CAPTION_INSTRUCTIONS: dict[CaptionLength, str] = {
    "short": (
        "Name the main subject of this image in two or three words. "
        "Reply with the name only, no punctuation."
    ),
    "normal": "Describe this image in one sentence.",
    "detailed": "Describe this image in detail in one paragraph.",
}


def caption_call(length: CaptionLength) -> tuple[str, int]:
    """(prompt, max_tokens) for an app caption length."""
    max_tokens = SHORT_MAX_TOKENS if length == "short" else ANSWER_MAX_TOKENS
    return _CAPTION_INSTRUCTIONS[length], max_tokens


def describe_prompt(question: str) -> str:
    """The user question is the prompt; the chat template adds the framing."""
    return question
