![A painter in a dark studio reaches up to a gigantic whale that floats out of a colourful wall of wet paint](docs/images/readme-hero.webp)

# MLX Draw

An AI-assisted drawing app for Apple Silicon Macs. Paint, generate, redraw,
cut out and compose images on an infinite canvas. Zoom in anywhere and refine
again, as deep as you like. All models run locally on your Mac with
[MLX](https://github.com/ml-explore/mlx); there is no account and no cloud
service. The app contacts Hugging Face to list and download models.

**[See what it can do on the project page](https://mablay.github.io/mlx-draw/)**

> [!NOTE]
> **MLX Draw is in an alpha phase.** Expect bugs and rough edges in the user
> experience. Feedback is very welcome: please
> [open an issue](https://github.com/mablay/mlx-draw/issues) if something
> breaks, feels awkward or is missing.

## Requirements

- **Mac with Apple Silicon** (M1 or later) and macOS 14 or later. Intel Macs,
  Windows and Linux are not supported.
- **Memory:** works with 16 GB or more.
- **Disk:** about 10 GB free, 20 GB with every optional
  feature, plus 7 GB for each further image model.
- **Browser:** Chrome, Edge or another Chromium-based browser.
- **Tools:** Git, [Node.js](https://nodejs.org) 22.18+ or 24.12+,
  [pnpm](https://pnpm.io) and [uv](https://docs.astral.sh/uv/). The install
  script checks for them and asks before it installs anything that is missing.
  uv downloads Python 3.14 for the app by itself.

## Install and start

Paste this into the Terminal app. It installs MLX Draw into the folder
`mlx-draw` in your home folder:

```sh
curl -fsSL https://raw.githubusercontent.com/mablay/mlx-draw/main/install.sh | bash
```

You can [read the script](install.sh) first. Then start the app:

```sh
~/mlx-draw/run.sh
```

It opens the app in your browser at <http://localhost:5173>. The first start
takes longer, because it downloads the Python packages.

- **Stop:** press Ctrl+C in the terminal, or close its window. Closing only
  the browser tab leaves the app running.
- **Update:** stop the app and run the install command again.

### First picture

1. The app asks you to choose an image model. Pick one and click
   **Download**:

   | Model                                                                          | Good at                                                                         |
   | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
   | [Juggernaut XL Ragnarok](https://huggingface.co/Kandoo/Juggernaut-XL-Ragnarok) | realistic pictures, and most other styles if you name them; a good first choice |
   | [Nova Anime XL](https://civitai.com/models/376130)                             | colourful anime and illustration                                                |
   | [DynaVision XL](https://civitai.com/models/122606)                             | people and characters in the look of 3D animated films                          |

   **Browse all models** opens the full catalog instead. You can paint and
   import pictures while the model downloads.

2. When the model is ready, choose the **Generate** tool on the left and drag
   a rectangle on the canvas. Describe the picture in the panel at the bottom
   and click **Submit**.

To add or remove models later, click **Models…** in the same panel. It shows
while the Generate tool is active and a picture or frame is selected.

### What gets downloaded

| What                 | When                                  | Size         |
| -------------------- | ------------------------------------- | ------------ |
| Python packages      | first start                           | about 0.3 GB |
| Core models          | automatically, on first backend start | 0.9 GB       |
| One SDXL image model | when you choose it                    | about 7 GB   |

That is **about 8.2 GB** to get started. These features are optional; enable
them under **Models…**, one by one or all at once, or when you first use one:

| Feature                   | Size   |
| ------------------------- | ------ |
| Captions and Describe     | 1.7 GB |
| Voice prompt              | 1.0 GB |
| Replace, Blend and Expand | 2.5 GB |
| 3D Turn                   | 5.0 GB |

If the backend stops during a download, that model starts again at the next
start; models that are already complete are kept. Models go to the shared
Hugging Face cache (`~/.cache/huggingface`), so files you already have there
are reused.

To use your own SDXL checkpoints, put the `.safetensors` files into
`~/.mlx-draw/models`, or point `MLXDRAW_MODELS_ROOT` at an existing folder.

## Good to know

- Only your own Mac can open the app. To use it from other devices on your
  network, start [both parts separately](#development) with `--host`:
  `pnpm serve --host` and `pnpm dev --host`, which prints the address to open.
  If macOS asks whether Python may accept incoming connections, allow it.
  There is no login, so do this only in a network you trust. On such an
  address browsers switch off the microphone, the projects folder and copying
  pictures.
- A content filter for generated images (SFW mode) is on by default.

## Development

To run the two parts separately, clone the repository, run `pnpm install` in
its folder and use two terminals:

```sh
# terminal 1: backend
pnpm serve
# terminal 2: frontend, with live reload
pnpm dev
```

- `pnpm qa` checks documentation and frontend; `pnpm pycheck` checks the
  Python code. The browser tests need Playwright's own Chromium, installed once
  with `pnpm -C web exec playwright install chromium`.
- [Requirements](docs/requirements.md) describes the app's behavior,
  [backend/README.md](backend/README.md) covers backend tests and options.

Built with Vue, TypeScript, Konva and three.js in the frontend, and Python,
MLX and FastAPI in the backend.

## Acknowledgements

The first prototype of MLX Draw used
[ComfyUI](https://github.com/comfyanonymous/ComfyUI) as its backend, and a lot
of what the app does was first tried out there. MLX Draw later moved to its
own backend on MLX to get the most out of Apple Silicon. Thank you to the
ComfyUI community, and to the authors of the models and libraries listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

MLX Draw is source-available under the
[PolyForm Noncommercial License 1.0.0](LICENSE.md): you may use, change and
share it for any noncommercial purpose. Commercial use needs separate
permission.

Third-party code and the downloaded models keep their own licenses, listed
in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). One helper model, DMD2,
is itself limited to noncommercial use.
