# Memory Relief

The backend keeps models in memory so that the next use starts at once, and
gives them back when the memory is needed elsewhere or a model has not been
used for a long time. A released model loads again on its next use, which
takes one to three seconds ([load times](memory.md#resident-weights)).

## What can be released

Each checkpoint, the ControlNet, and each helper: captions, speech, 3D
geometry, magic mask (with its matting model and encoded pictures) and
object removal. The safety detector and the preview decoder are too small to
matter and stay.

A model that is in use is never released. A generation job uses its
checkpoint, and the ControlNet for a Replace job, from the moment it needs
them until the job ends.

A release always takes the whole model, and hands MLX's pool of freed buffers
back to the system with it.

## macOS memory pressure

macOS rates memory pressure for the whole Mac as normal, warning or
critical. The backend looks at it every two seconds, so an unused backend
gives its models up when other programs need the memory. Several backends on
one Mac need no knowledge of each other: each sees the same pressure and
releases what it does not use.

| Pressure | Released |
| --- | --- |
| normal | models past their idle time |
| warning | every model unused for one minute |
| critical | every model not in use |

The rule holds for as long as the pressure lasts, so a model loaded during it
is released again after its use.

## Room for a model

Pressure can rise only after macOS has started to compress or swap. To
prevent that, the backend checks before every load: when the memory macOS can
still hand out (free memory and file cache) is less than the model's weights
plus what running it needs, unused models are released first, the least
recently used one first, until it fits. The load goes ahead either way.

## Idle time

- Helpers and a second checkpoint: 10 minutes without use.
- The active checkpoint (the one used last) and the ControlNet: 30 minutes.
- MLX's pool of freed buffers: 30 seconds without any work.

## Observing it

The backend logs every release with the model, its size and the reason, and
every change of the pressure level. `memory_pressure -S -l warn -s 90` (run
with `sudo`) makes macOS report a warning for 90 seconds without using up
memory; every program on the Mac sees it.
