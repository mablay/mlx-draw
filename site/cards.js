// Types the description into its box, waits, and starts over.
function typewriter(shot) {
  const line = shot.querySelector('p')
  const text = line.textContent
  const rest = document.createElement('span')
  let timer = 0
  const show = (count) => {
    rest.textContent = text.slice(count)
    line.replaceChildren(text.slice(0, count), rest)
    timer = setTimeout(show, count < text.length ? 35 : 5000, count < text.length ? count + 1 : 0)
  }
  return (playing) => {
    clearTimeout(timer)
    if (playing) show(0)
  }
}

// The feature cards move only while they are on screen, and never with reduced
// motion: then every card shows its still picture.
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const describe = document.querySelector('.describe')
  const type = typewriter(describe)
  const watcher = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        target.classList.toggle('playing', isIntersecting)
        if (target === describe) type(isIntersecting)
        if (!(target instanceof HTMLVideoElement)) continue
        if (isIntersecting) target.play().catch(() => {})
        else target.pause()
      }
    },
    { threshold: 0.35 },
  )
  for (const shot of document.querySelectorAll('.shot')) watcher.observe(shot)
}
