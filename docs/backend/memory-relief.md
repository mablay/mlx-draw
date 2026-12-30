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
checkpoint, and the ControlNet for Replace or for a Refine that asks for it,
from the moment it needs them until the job ends.

Pressure, idle time and other models release a model as a whole. A generation
job can also release parts of its own checkpoint ([the budget](#the-budget)).
Every release hands MLX's pool of freed buffers back to the system with it.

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

## The budget

All work together must also fit the machine's size. The budget is the GPU
working set that macOS recommends for the machine (about 10.7 GB on a 16 GB
Mac), less a margin of 0.5 GB.

A generation job runs in phases: load, prompt, encode, sampling, decode.
Before each one it adds what is in use, the weights still to be read, the
phase's [known peak](memory.md#encode-and-decode-peaks) (raised for a picture
above one megapixel) and what other running work may still need. When the sum
is over the budget, it frees memory in this order, stopping as soon as the
phase fits:

1. MLX's pool of freed buffers.
2. The full-precision copy of the VAE (0.3 GB). It is only needed when half
   precision overflows, and is then read from the checkpoint file again.
3. Models that nothing is using, the least recently used one first.
4. What the job has finished with: the text encoders after the prompt, and
   the ControlNet after sampling.
5. The UNet after sampling, as a last resort. The next job reads it and
   merges the LoRA again, which takes one to two seconds. In practice this
   happens for a VAE that needs full precision.

None of this changes the picture. A released part stays released until
something needs it. Encoded prompts are kept, so the text encoders are read
again only for a new prompt or checkpoint. The backend remembers which
checkpoints need the full-precision VAE until it is restarted.

Before a helper runs, unused models are released until the helper fits. That
includes the checkpoint, for example for 3D Turn on a 16 GB Mac.

A phase that still does not fit runs anyway: macOS may swap, which makes it
slower. On a machine with enough memory the budget changes nothing.

## Work at the same time

A generation and helpers run side by side when they fit together. Otherwise
the later one waits:

- Each piece of work reserves the most it will still need. A job reserves
  its largest remaining phase, so it never has to stop halfway for a helper.
- Work starts in the order it was asked for. Nothing overtakes waiting work.
- Waiting work holds no model, and a waiting job can be cancelled.
- Work that is too large for the budget even alone runs alone.

`pnpm serve --memory-budget 10.7` makes the backend act as if the GPU had
that much memory. It shows what a job would need on a smaller Mac, but not
swapping, a slower drive or the memory of the browser.

## Observing it

Every finished job logs its peak in each phase, the budget, what it did to
fit, what it loaded or released, and how long it waited for other work; going
over the budget is logged as a warning. The same figures are in the job's
[done event](job-lifecycle.md#stream-ws-jobsidstream). They cover the whole
process, including models that other features keep loaded. A helper logs its
peak too, unless other work ran beside it.


The backend logs every release with the model, its size and the reason, and
every change of the pressure level. `memory_pressure -S -l warn -s 90` (run
with `sudo`) makes macOS report a warning for 90 seconds without using up
memory; every program on the Mac sees it.
