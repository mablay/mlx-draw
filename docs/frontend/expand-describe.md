# Describe in Expand

The Describe button in [Expand](./expand.md) mode asks the vision model two
closed questions about the flattened sprite, one after the other, because a
free description names the sprite's subject and a named subject gets drawn
again:

- the **medium**, exactly one of: photo; flat 2D vector illustration;
  cartoon illustration; anime illustration; 3D render; oil painting;
  watercolour painting; pencil drawing; pixel art;
- the **light**, exactly one of: soft natural daylight; bright direct
  sunlight; even studio light; warm indoor light; golden evening light;
  overcast light; night light; flat even light.

Each answer is matched against its list, ignoring case, surrounding space
and trailing punctuation; an answer not on the list is dropped. The prompt
becomes `<medium>, <light>, ` from the parts that matched, with the cursor
at the end, so the user continues with what fills the new area. When
neither matched, an information notice says so and the prompt is
unchanged.
