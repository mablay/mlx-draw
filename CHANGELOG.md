# Changelog

All notable changes to MLX Draw are documented here. The SPA and the backend
share a single version, tracked in `backend/pyproject.toml`.

## 0.1.0 — 2026-12-27

First public release.

- Infinite canvas with sprites, groups, brushes and masks, text boxes,
  non-destructive sprite effects, and undo.
- Image generation and redraw with SDXL checkpoints on MLX, with live
  previews. The DMD2 LoRA makes it work in a few steps.
- Magic Mask selects and cuts out objects; object removal fills the area
  behind them.
- Opt-in features with a model of their own: captions and picture
  descriptions, voice prompts, Replace, Blend and Expand, and 3D Turn.
- Models dialog: installs image models from a catalog and shows the state of
  the core models and opt-in features.
- Content filter for generated images, on by default.
- Projects are saved as WebP files that any image viewer can show, to a
  projects folder or as a download. PNG export of the canvas and of single
  sprites.
