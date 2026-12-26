// The before/after sliders: a range input over each pair of pictures sets how
// much of the "before" picture shows, so mouse, touch and arrow keys all work.
for (const compare of document.querySelectorAll('.compare')) {
  const input = compare.querySelector('input')
  const update = () => compare.style.setProperty('--at', `${input.value}%`)
  input.addEventListener('input', update)
  update()
}
