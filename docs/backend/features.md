# Opt-in Features

Four features need a large model of their own and are off until the user
enables them:

| Feature | Model | Download |
| --- | --- | --- |
| `captions` (sprite names, Describe) | Qwen3.5 VLM | 1.75 GB |
| `voice` (voice prompt) | Qwen3-ASR | 1.01 GB |
| `replace` (Replace, Blend, Expand, Refine with the ControlNet) | union ControlNet | 2.51 GB |
| `turn3d` (3D Turn) | MoGe-3 | 5.00 GB |

`POST /features/enable` takes a list of features, remembers them in a small
JSON file (`~/.mlx-draw/features.json`, `MLXDRAW_FEATURES` to move it) and
queues the missing models on the
[startup bootstrap](model-management.md#startup-bootstrap) thread. It answers
at once. The file only decides what a start downloads, so an interrupted
download starts again at the next start; whether a feature works is always
decided by its model being present. A model that is already cached makes its feature
available without enabling it.

`GET /models` lists every feature with its status, the size of the download
and the bytes received so far. A queued model counts as downloading.

Refine needs none of them, unless its request asks for the
[ControlNet](refine-controlnet.md).

No request downloads one of these models by itself: until it is present, the
endpoint that needs it answers with its typed "unavailable" error.
