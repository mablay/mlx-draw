# Copyright © 2023-2024 Apple Inc.

import time
from pathlib import Path
from typing import Optional, Tuple

import mlx.core as mx

from .model_io import (
    _DEFAULT_MODEL,
    load_autoencoder,
    load_diffusion_config,
    load_text_encoder,
    load_tokenizer,
    load_unet,
)
from .sampler import SimpleEulerAncestralSampler, SimpleEulerSampler


class StableDiffusion:
    def __init__(self, model: str = _DEFAULT_MODEL, float16: bool = False, file_path: Optional[Path] = None):
        # Extension (upstream vendored file): file_path= loads all
        # components from a local diffusers-layout directory instead of HF hub.
        self.dtype = mx.float16 if float16 else mx.float32
        self.diffusion_config = load_diffusion_config(model, file_path=file_path)
        self.unet = load_unet(model, float16, file_path=file_path)
        self.text_encoder = load_text_encoder(model, float16, file_path=file_path)
        self.autoencoder = load_autoencoder(model, False, file_path=file_path)
        self.sampler = SimpleEulerSampler(self.diffusion_config)
        self.tokenizer = load_tokenizer(model, file_path=file_path)

    def ensure_models_are_loaded(self):
        mx.eval(self.unet.parameters())
        mx.eval(self.text_encoder.parameters())
        mx.eval(self.autoencoder.parameters())

    def _chunk_tokens(self, tokenizer, text: str, pad_token: int):
        """Tokenize into <=77-token chunks: every chunk
        is BOS + up to 75 content tokens + EOS, padded to 77 so it fits the
        CLIP positional-embedding table. Chunk boundaries are word-agnostic
        here (tokens are already BPE-merged); pad positions trail EOS, so the
        causal mask keeps them out of every content position's output.
        """
        content = tokenizer.tokenize(text)[1:-1]  # strip the raw BOS/EOS pair
        bos, eos = tokenizer.bos_token, tokenizer.eos_token
        chunks = []
        for i in range(0, len(content) or 1, 75):
            group = content[i : i + 75]
            chunk = [bos] + group + [eos]
            chunks.append(chunk + [pad_token] * (77 - len(chunk)))
        return chunks

    def _tokenize(
        self,
        tokenizer,
        text: str,
        negative_text: Optional[str] = None,
        pad_token: Optional[int] = None,
    ):
        # Extension (upstream vendored file): chunked tokenization.
        # Returns (chunks, n_pos) — length-77 token rows for the
        # positive prompt followed by the negative prompt's rows, plus the
        # positive row count so callers can split the batch per prompt.
        # CLIP-L pads with the end token; callers for CLIP-G pass
        # pad_token=0.
        pad = pad_token if pad_token is not None else tokenizer.eos_token
        pos = self._chunk_tokens(tokenizer, text, pad)
        n_pos = len(pos)
        if negative_text is None:
            return pos, n_pos
        neg = self._chunk_tokens(tokenizer, negative_text, pad)
        empty = self._chunk_tokens(tokenizer, "", pad)[0]
        # Pad the shorter prompt out with empty chunks so pos/neg rows stay
        # stackable in one encoder batch. (Batching cond/neg here makes a
        # cfg>1 run with chunked prompts an approximation of separate
        # per-prompt calls.)
        if len(neg) < n_pos:
            neg += [list(empty)] * (n_pos - len(neg))
        elif len(pos) < len(neg):
            pos += [list(empty)] * (len(neg) - n_pos)
            n_pos = len(pos)
        return pos + neg, n_pos

    @staticmethod
    def _merge_chunk_outputs(x):
        """Concatenate a prompt's per-chunk hidden states along the sequence
        axis (per-chunk outputs joined into one sequence)."""
        return mx.concatenate([x[i : i + 1] for i in range(x.shape[0])], axis=1)

    def _get_text_conditioning(
        self,
        text: str,
        n_images: int = 1,
        cfg_weight: float = 7.5,
        negative_text: str = "",
    ):
        chunks, n_pos = self._tokenize(
            self.tokenizer, text, (negative_text if cfg_weight > 1 else None)
        )

        # Compute the features
        encoder_out = self.text_encoder(mx.array(chunks))
        hidden = encoder_out.last_hidden_state
        if hidden is None:  # pragma: no cover (CLIPOutput declares Optional)
            raise ValueError("text encoder returned no hidden state")
        pos = self._merge_chunk_outputs(hidden[:n_pos])
        if n_pos < hidden.shape[0]:
            neg = self._merge_chunk_outputs(hidden[n_pos:])
            conditioning = mx.concatenate([pos, neg], axis=0)
        else:
            conditioning = pos

        # Repeat the conditioning for each of the generated images
        if n_images > 1:
            conditioning = mx.repeat(conditioning, n_images, axis=0)

        return conditioning

    def _denoising_step(
        self, x_t, t, t_prev, conditioning, cfg_weight: float = 7.5, text_time=None
    ):
        x_t_unet = mx.concatenate([x_t] * 2, axis=0) if cfg_weight > 1 else x_t
        t_unet = mx.broadcast_to(t, [len(x_t_unet)])
        eps_pred = self.unet(
            x_t_unet, t_unet, encoder_x=conditioning, text_time=text_time
        )

        if cfg_weight > 1:
            eps_text, eps_neg = eps_pred.split(2)
            eps_pred = eps_neg + cfg_weight * (eps_text - eps_neg)

        x_t_prev = self.sampler.step(eps_pred, x_t, t, t_prev)

        return x_t_prev

    def _denoising_loop(
        self,
        x_T,
        T,
        conditioning,
        num_steps: int = 50,
        cfg_weight: float = 7.5,
        text_time=None,
    ):
        x_t = x_T
        for t, t_prev in self.sampler.timesteps(
            num_steps, start_time=T, dtype=self.dtype
        ):
            x_t = self._denoising_step(
                x_t, t, t_prev, conditioning, cfg_weight, text_time
            )
            yield x_t

    def generate_latents(
        self,
        text: str,
        n_images: int = 1,
        num_steps: int = 50,
        cfg_weight: float = 7.5,
        negative_text: str = "",
        latent_size: Tuple[int] = (64, 64),
        seed=None,
    ):
        # Set the PRNG state
        seed = int(time.time()) if seed is None else seed
        mx.random.seed(seed)

        # Get the text conditioning
        conditioning = self._get_text_conditioning(
            text, n_images, cfg_weight, negative_text
        )

        # Create the latent variables
        x_T = self.sampler.sample_prior(
            (n_images, *latent_size, self.autoencoder.latent_channels), dtype=self.dtype
        )

        # Perform the denoising loop
        yield from self._denoising_loop(
            x_T, self.sampler.max_time, conditioning, num_steps, cfg_weight
        )

    def generate_latents_from_image(
        self,
        image,
        text: str,
        n_images: int = 1,
        strength: float = 0.8,
        num_steps: int = 50,
        cfg_weight: float = 7.5,
        negative_text: str = "",
        seed=None,
    ):
        # Set the PRNG state
        seed = int(time.time()) if seed is None else seed
        mx.random.seed(seed)

        # Define the num steps and start step
        start_step = self.sampler.max_time * strength
        num_steps = int(num_steps * strength)

        # Get the text conditioning
        conditioning = self._get_text_conditioning(
            text, n_images, cfg_weight, negative_text
        )

        # Get the latents from the input image and add noise according to the
        # start time.
        x_0, _ = self.autoencoder.encode(image[None])
        x_0 = mx.broadcast_to(x_0, (n_images,) + x_0.shape[1:])
        x_T = self.sampler.add_noise(x_0, mx.array(start_step))

        # Perform the denoising loop
        yield from self._denoising_loop(
            x_T, start_step, conditioning, num_steps, cfg_weight
        )

    def decode(self, x_t):
        x = self.autoencoder.decode(x_t)
        x = mx.clip(x / 2 + 0.5, 0, 1)
        return x


class StableDiffusionXL(StableDiffusion):
    def __init__(self, model: str = _DEFAULT_MODEL, float16: bool = False, file_path: Optional[Path] = None):
        super().__init__(model, float16, file_path=file_path)

        self.sampler = SimpleEulerAncestralSampler(self.diffusion_config)

        self.text_encoder_1 = self.text_encoder
        self.tokenizer_1 = self.tokenizer
        del self.tokenizer, self.text_encoder

        self.text_encoder_2 = load_text_encoder(
            model,
            float16,
            model_key="text_encoder_2",
            file_path=file_path,
        )
        self.tokenizer_2 = load_tokenizer(
            model,
            merges_key="tokenizer_2_merges",
            vocab_key="tokenizer_2_vocab",
            file_path=file_path,
        )

    def ensure_models_are_loaded(self):
        mx.eval(self.unet.parameters())
        mx.eval(self.text_encoder_1.parameters())
        mx.eval(self.text_encoder_2.parameters())
        mx.eval(self.autoencoder.parameters())

    def _get_text_conditioning(
        self,
        text: str,
        n_images: int = 1,
        cfg_weight: float = 7.5,
        negative_text: str = "",
    ):
        chunks_1, n_pos = self._tokenize(
            self.tokenizer_1,
            text,
            (negative_text if cfg_weight > 1 else None),
        )
        chunks_2, _ = self._tokenize(
            self.tokenizer_2,
            text,
            (negative_text if cfg_weight > 1 else None),
            # CLIP-bigG pads with 0, not the end token.
            pad_token=0,
        )

        conditioning_1 = self.text_encoder_1(mx.array(chunks_1))
        conditioning_2 = self.text_encoder_2(mx.array(chunks_2))
        hidden_1 = conditioning_1.hidden_states[-2]
        hidden_2 = conditioning_2.hidden_states[-2]
        pos = mx.concatenate(
            [
                self._merge_chunk_outputs(hidden_1[:n_pos]),
                self._merge_chunk_outputs(hidden_2[:n_pos]),
            ],
            axis=-1,
        )
        if n_pos < len(chunks_1):
            neg = mx.concatenate(
                [
                    self._merge_chunk_outputs(hidden_1[n_pos:]),
                    self._merge_chunk_outputs(hidden_2[n_pos:]),
                ],
                axis=-1,
            )
            conditioning = mx.concatenate([pos, neg], axis=0)
        else:
            conditioning = pos
        # Pool each prompt at its first chunk's EOS
        # (first_pooled = pooled[0:1]).
        pooled_conditioning = conditioning_2.pooled_output[:1]
        if n_pos < len(chunks_2):
            pooled_conditioning = mx.concatenate(
                [pooled_conditioning, conditioning_2.pooled_output[n_pos : n_pos + 1]],
                axis=0,
            )

        if n_images > 1:
            conditioning = mx.repeat(conditioning, n_images, axis=0)
            pooled_conditioning = mx.repeat(pooled_conditioning, n_images, axis=0)

        return conditioning, pooled_conditioning

    def generate_latents(
        self,
        text: str,
        n_images: int = 1,
        num_steps: int = 2,
        cfg_weight: float = 0.0,
        negative_text: str = "",
        latent_size: Tuple[int] = (64, 64),
        seed=None,
    ):
        # Set the PRNG state
        seed = int(time.time()) if seed is None else seed
        mx.random.seed(seed)

        # Get the text conditioning
        conditioning, pooled_conditioning = self._get_text_conditioning(
            text, n_images, cfg_weight, negative_text
        )
        text_time = (
            pooled_conditioning,
            mx.array([[512, 512, 0, 0, 512, 512.0]] * len(pooled_conditioning)),
        )

        # Create the latent variables
        x_T = self.sampler.sample_prior(
            (n_images, *latent_size, self.autoencoder.latent_channels), dtype=self.dtype
        )

        # Perform the denoising loop
        yield from self._denoising_loop(
            x_T,
            self.sampler.max_time,
            conditioning,
            num_steps,
            cfg_weight,
            text_time=text_time,
        )

    def generate_latents_from_image(
        self,
        image,
        text: str,
        n_images: int = 1,
        strength: float = 0.8,
        num_steps: int = 2,
        cfg_weight: float = 0.0,
        negative_text: str = "",
        seed=None,
    ):
        # Set the PRNG state
        seed = seed or int(time.time())
        mx.random.seed(seed)

        # Define the num steps and start step
        start_step = self.sampler.max_time * strength
        num_steps = int(num_steps * strength)

        # Get the text conditioning
        conditioning, pooled_conditioning = self._get_text_conditioning(
            text, n_images, cfg_weight, negative_text
        )
        text_time = (
            pooled_conditioning,
            mx.array([[512, 512, 0, 0, 512, 512.0]] * len(pooled_conditioning)),
        )

        # Get the latents from the input image and add noise according to the
        # start time.
        x_0, _ = self.autoencoder.encode(image[None])
        x_0 = mx.broadcast_to(x_0, (n_images,) + x_0.shape[1:])
        x_T = self.sampler.add_noise(x_0, mx.array(start_step))

        # Perform the denoising loop
        yield from self._denoising_loop(
            x_T, start_step, conditioning, num_steps, cfg_weight, text_time=text_time
        )
