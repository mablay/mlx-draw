# Diffusion mechanics

How MLX Draw lets an image model draw one part of a picture and join it to
the rest without a visible edge. This document explains the idea and needs no
prior knowledge. The exact rules are in [Replace](backend/replace.md),
[Expand](frontend/expand.md) and, for Refine, the
[redraw change mask](frontend/redraw-change-mask.md) and its
[conditioning](backend/generation.md#masked-redraw-conditioning).

## The task

**Replace** draws an area inside the picture anew. **Expand** draws an area
beyond the picture's edge. For the model both are the same task: draw the new
area, keep everything else, and make the two fit together. **Refine** is
different: it keeps the picture and improves it. It has
[its own section](#refine-improving-what-is-there).

![Replace puts a cat on a kitchen floor, Expand continues a portrait downwards into a full figure](images/diffusion-mechanics/task.webp)

## From noise to picture

A diffusion model does not draw line by line. It starts with noise and
removes some of it in every step, guided by the prompt, until a picture is
left. The user chooses how many steps with **Effort**; MLX Draw starts with 4.

The early steps settle the large things: what is where, which shapes, which
light. The late steps only add fine detail.

A run can also begin with an existing picture that has noise mixed in. Then
the step at which the model takes over decides how much may change:

- **Early:** hardly anything of the picture is visible, so the model invents.
- **Late:** almost everything is visible, so the model only touches up.

![The same picture at the start of each step of a run with 8, from almost pure noise to almost clean](images/diffusion-mechanics/steps.webp)

## Drawing only one part

The model does not work on single pixels but on a compressed version of the
picture. One **cell** of it stands for 8 × 8 pixels, and each cell can be
treated differently:

- **Cells of the new area** are drawn from step 0, so they start from almost
  pure noise.
- **All other cells are held.** Before every step they are set back to the
  original picture, with as much noise as belongs to that step.

The model always looks at the whole picture. It therefore sees the held cells
while it draws, and continues their lines, colours and light.

That alone is not enough: the model does not know which part it is supposed
to fill, and figures often come out broken. So a second model helps, the
**ControlNet**. It receives the picture with a black hole where the new area
is. In every step it guides the image model to fill this hole with
something that fits the surroundings.

![The picture with a black hole for the ControlNet, and the cells that are drawn or held](images/diffusion-mechanics/held-cells.webp)

## Why a line appears

The model returns a whole picture, including the part that was held. That part
is only a copy: compressing and decompressing changes it a little, most of all
next to the new area. The new area fits this copy, not the original.

The original pixels should stay, so only the new area is taken from the model.
Pasted directly beside the original, the small difference shows as a line.

![Brightness across the edge: the model's picture is smooth, the pasted picture jumps](images/diffusion-mechanics/line.webp)

A direct paste also cuts off whatever does not fit into the new area, such as
the ear of a cat.

## The strip: a gradual transition

The solution is not to switch from "keep" to "draw" at a single edge. A
**strip** of the original picture beside the new area, usually 64 pixels wide,
is redrawn as well, but later:

- Right beside the new area the cells join at step 2. Only a quarter of the
  original is visible there, so the model can adapt them to the new area.
- Further away they join later and later, up to step 6. Almost everything is
  visible by then, so they barely change.
- Beyond the strip the cells are held throughout.

Giving each cell its own start step is called **differential diffusion**.

![The start step of each cell: 0 in the new area, 2 to 6 in the strip, none beyond it](images/diffusion-mechanics/strip-cells.webp)

Pasting is gradual too. The model's picture is used fully in the new area and
in the nearer half of the strip. Over the farther half it fades into the
original. The two pictures now meet where they are almost identical, and
beyond the strip every original pixel stays exactly as it was.

## The result

In Expand the line disappears. The curves show the same place as above: with
the strip, the brightness no longer jumps at the old edge but leaves the
original gradually.

![Paper mountains extended to the left: pasted directly with a visible edge, with the strip without one](images/diffusion-mechanics/result-expand.webp)

In Replace, content may also reach a little past the selected area. Pasted
directly, the cat loses an ear at the edge of the selection. With the strip
the ear is whole.

![A cat drawn into a kitchen: one ear missing when pasted directly, complete with the strip](images/diffusion-mechanics/result-replace.webp)

## How the app tells the model

The app sends the picture with two grey images of the same size:

- The **change mask** marks the new area.
- The **strip** says how close each pixel is to the new area: white where it
  touches the new area, evenly darker further away, black where the strip ends.

From the brightness of the strip follow both the start step of each cell and
how strongly the model's picture is pasted in.

![The picture, change mask and strip that the app sends, and the start steps and paste strength that follow from them](images/diffusion-mechanics/strip-image.webp)

The strip holds closeness, not step numbers. It therefore also works
with more or fewer than 8 steps: each part of the strip joins when about as
much of the picture is visible as in the 8-step run. Only a run with a single
step has no later step to join at, so its strip is not redrawn.

## Where the strip runs

- **Replace:** all around the new area, whatever its shape.
- **Expand:** only along the straight edges of the picture. Around the outline
  of a cut-out person it would redraw the person, and a small face would
  change. If the picture is small within the new frame, the strip is narrower,
  so that it does not cover too much of the picture.

The app's Blend mode uses the same way of drawing without a strip, because
it has to keep the inside of a cut-out exactly.

## Refine: improving what is there

Refine does not invent an area, it improves one: more detail in a small face,
cleaner fingers, crisper lines. So it does not begin with noise but with the
picture itself, with some noise mixed in. Two settings control the run:

- **Retain** decides how much of the picture is still visible at the start,
  usually 70 %. The higher it is, the less can change.
- **Effort** is the number of steps from there to the finished picture. More
  steps add detail. If the field is empty, the app picks a number that suits
  Retain.

Your mask says how much each place may change: fully, not at all, or something
in between. In-between values come from a soft brush, from **Padding** along
the border, or from the **Fade** slider.

But what does "change by half" mean? Laying the old and the new picture over
each other half transparent would blur both, as hair or knitwear never match
exactly. Refine uses start steps instead, as the strip does:

- **Fully marked cells** join at the first step and change the most.
- **Partly marked cells** join later, the weaker the mark, the later. They see
  more of the original and change less, but what they show is one sharp
  picture.
- **Unmarked cells** are held throughout.

![Three mask edges: a hard brush, a soft brush, and a hard brush with the Fade slider, each with the steps in which its cells are drawn, how strongly they are pasted, and the resulting change](images/diffusion-mechanics/refine-ramp.webp)

Read each column from top to bottom:

1. **Your mask** at its edge, seen from the side.
2. **When each cell joins.** A soft edge becomes a staircase: with every step,
   a few more cells take part. The cells are always spread over all steps of
   the run, so more steps make a finer staircase.
3. **How strongly it is pasted.** The model's picture counts fully down to
   half strength and fades into the original below that. Cells that join late
   have changed only a little, so an earlier fade would make them almost
   disappear.
4. **What you see.** The change falls with your mask, though it stays somewhat
   below it. How closely it follows depends on the picture and the number of
   steps.

The edge is your choice. With a **hard brush** the change stops exactly where
you painted, which can show as a line on smooth areas such as a sky. A soft
brush or the Fade slider avoids that. The app never softens a hard edge by
itself.

Refine works without the ControlNet: the picture is still visible, so the
model knows what belongs there.

## Limits

- **The strip joins, it does not correct.** If the model continues a line in
  the wrong place, the two ends are connected, but a bend remains. Another
  seed often helps.
- **Only the edge is treated.** A new area that is sharper than its
  surroundings, or lit differently, still stands out.
- **The strip changes a little.** Its fine texture can become slightly softer.

![A kitchen extended downwards: the broken line of a drawer is joined, but keeps a bend](images/diffusion-mechanics/limit.webp)
