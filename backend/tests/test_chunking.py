"""Prompt-chunking tests (CPU-only): 77-token chunk conventions.

The vendored CLIP positional table is exactly 77 rows; prompts over 77
tokens (incl. BOS/EOS) chunk as BOS + <=75 content + EOS + pad-to-77.
The chunk arithmetic matches HF transformers reference behavior on real
prompts; these tests pin the arithmetic + per-encoder pad conventions with
controlled tokenizer fakes.
"""

from mlxdraw_backend.pipeline.bundle import _chunk_tokens, _tokenize

BOS = 49406
EOS = 49407
PAD_L = EOS  # CLIP-L pads with the end token
PAD_G = 0  # CLIP-bigG pads with 0


class FixedTokenizer:
    """Tokenizes to a fixed content length; real BPE is irrelevant to chunk math."""

    def __init__(self, content_len: int):
        self.content_len = content_len
        self.bos_token = BOS
        self.eos_token = EOS

    def tokenize(self, text: str) -> list[int]:
        return [BOS] + [100] * self.content_len + [EOS]


class PerCharTokenizer:
    """One content token per character (drives pos/neg chunk-count differences)."""

    bos_token = BOS
    eos_token = EOS

    def tokenize(self, text: str) -> list[int]:
        return [BOS] + [100] * len(text) + [EOS]


def test_short_prompt_single_chunk():
    tok = FixedTokenizer(content_len=22)
    c = _chunk_tokens(tok, "a prompt", PAD_L)
    assert len(c) == 1
    assert len(c[0]) == 77
    assert c[0][0] == BOS and c[0][23] == EOS  # BOS + 22 content + EOS at index 23
    assert all(t == PAD_L for t in c[0][24:])  # pad trails EOS


def test_86_token_prompt_two_chunks():
    tok = FixedTokenizer(content_len=84)  # 84 content + BOS + EOS = 86 tokens
    c = _chunk_tokens(tok, "long prompt", PAD_L)
    assert len(c) == 2  # ceil(84 / 75)
    assert len(c[0]) == len(c[1]) == 77
    assert c[0][0] == BOS and c[0][76] == EOS  # 75 content + EOS closing the chunk
    assert c[1][0] == BOS
    assert c[1][1:10] == [100] * 9  # remaining 9 content tokens
    assert c[1][10] == EOS
    assert all(t == PAD_L for t in c[1][11:])


def test_empty_prompt_one_empty_chunk():
    tok = FixedTokenizer(content_len=0)
    c = _chunk_tokens(tok, "", PAD_L)
    assert len(c) == 1
    assert c[0][0] == BOS and c[0][1] == EOS
    assert all(t == PAD_L for t in c[0][2:])


def test_clip_big_pads_with_zero():
    tok = FixedTokenizer(content_len=22)
    c = _chunk_tokens(tok, "a prompt", PAD_G)
    assert c[0][24] == 0
    assert all(t == 0 for t in c[0][24:])


def test_neg_shorter_than_pos_gets_empty_chunks():
    """Longer positive pads the negative with empty chunks (stackable batch)."""
    tok = PerCharTokenizer()
    rows, n_pos = _tokenize(tok, "x" * 80, "neg")  # pos: ceil(80/75)=2 chunks
    assert n_pos == 2
    assert len(rows) == 4  # 2 pos + neg chunk + 1 empty-padded neg row
    assert rows[2][0] == BOS and rows[2][1] != EOS  # the neg content chunk
    assert rows[3][0] == BOS and rows[3][1] == EOS  # empty chunk
    assert all(t == PAD_L for t in rows[3][2:])


def test_pos_shorter_than_neg_gets_empty_chunks():
    tok = PerCharTokenizer()
    rows, n_pos = _tokenize(tok, "hi", "n" * 160)  # neg: ceil(160/75)=3 chunks
    assert n_pos == 3  # positive padded with empty chunks to stay stackable
    assert len(rows) == 6
    assert rows[0][0] == BOS and rows[0][1] != EOS  # pos content chunk ("hi")
    assert rows[1][0] == BOS and rows[1][1] == EOS  # pos empty chunk
    assert rows[2][0] == BOS and rows[2][1] == EOS  # pos empty chunk
    assert rows[3][1] != EOS or rows[3][2] != PAD_L  # first neg row has content
    # every chunk still closes with EOS before its pad tail
    for row in rows:
        assert len(row) == 77 and row[0] == BOS and EOS in row
