// Replays how the hero picture was made. Every layer was exported from the
// app; nothing is generated here. Without this script, with reduced motion, or
// when a picture fails to load, the page simply shows the finished picture.
{
  const root = document.documentElement
  const scene = document.getElementById('scene')
  const step = document.getElementById('step')
  const button = document.getElementById('replay')
  const headline = document.querySelector('h1')

  // Left, top, width and height in the 1664 × 988 pixel scene.
  const WIDTH = 1664
  const HEIGHT = 988
  const STUDIO = [160, 0, 1344, 768]
  const BEHIND = [567.2, 368.8, 246.9, 377.7]
  const PAINTER = [584.4, 383.3, 228.6, 346.9]
  const WHALE_CARD = [392, -2.3, 994.6, 568.3]
  /** The whale after a 3D Turn by 0°, 5°, … 35°. */
  const WHALE = [
    [426, 165.6, 942, 316.7],
    [417.1, 166.4, 925.7, 316],
    [411.2, 167.1, 905, 315.2],
    [409, 167.9, 878.4, 314.5],
    [410.4, 168.6, 846.6, 313.8],
    [414.9, 169.3, 810.3, 312.3],
    [423.8, 170.1, 768.9, 311.5],
    [437.1, 170.8, 722.2, 310.1],
  ]
  /** Where the turned whale ends up: its centre, how much it grew, its tilt. */
  const WHALE_END = { x: 907, y: 309, scale: 1.38, tilt: -5 }

  /** The sharpened painter, and the elbow the Liquify twist turns them around. */
  const SHARP = [507.6, 347.3, 396.2, 411.7]
  const ELBOW = { x: 690, y: 504.6, twist: -55 }

  const files = [
    'title',
    ...[0, 1, 2, 3, 4].map((i) => `noise-${i}`),
    'room',
    'behind',
    'painter',
    'whale-card',
    ...WHALE.map((_, i) => `whale-${i * 5}`),
    ...[0, 1, 2, 3, 4].map((i) => `refine-${i}`),
    'painter-sharp',
    ...[1, 2, 3, 4, 5, 6, 7].map((i) => `relax-${i}`),
  ]

  let run = 0
  let loaded
  let layers = []

  function load(name) {
    const img = new Image()
    img.alt = ''
    img.src = name === 'final' ? 'img/hero.webp' : `replay/${name}.webp`
    return img.decode().then(() => [name, img])
  }

  function place(el, [x, y, w, h], tilt = 0) {
    el.style.left = `${(x / WIDTH) * 100}%`
    el.style.top = `${(y / HEIGHT) * 100}%`
    el.style.width = `${(w / WIDTH) * 100}%`
    el.style.height = `${(h / HEIGHT) * 100}%`
    el.style.transform = tilt ? `rotate(${tilt}deg)` : ''
  }

  function add(el, box, before = null) {
    if (box) place(el, box)
    else el.className = 'full'
    el.style.opacity = 1
    scene.insertBefore(el, before)
    layers.push(el)
    return el
  }

  function clear() {
    for (const el of layers) {
      for (const animation of el.getAnimations()) animation.cancel()
      el.remove()
      el.removeAttribute('style')
      el.className = ''
    }
    layers = []
    // The finished fade-in would keep the headline visible in the next run.
    for (const animation of headline.getAnimations()) animation.cancel()
    step.textContent = ''
  }

  function finish() {
    run++
    clear()
    root.classList.remove('replaying')
    button.textContent = 'Replay'
    button.hidden = false
  }

  async function play() {
    const id = ++run
    clear()
    root.classList.add('replaying')
    button.textContent = 'Skip'
    button.hidden = false

    /** Goes on only while this run is the current one. */
    const never = new Promise(() => {})
    const still = (promise) =>
      promise.then(
        (value) => (id === run ? value : never),
        (error) => (id === run ? Promise.reject(error) : never),
      )
    const wait = (ms) => still(new Promise((resolve) => setTimeout(resolve, ms)))
    const animate = (el, frames, duration, easing = 'ease') =>
      still(el.animate(frames, { duration, easing, fill: 'forwards' }).finished)
    const fadeIn = (el, ms) => animate(el, { opacity: [0, 1] }, ms)
    const fadeOut = (el, ms) => animate(el, { opacity: [1, 0] }, ms)
    const say = (title, text = '') => {
      const name = document.createElement('b')
      name.textContent = title
      step.replaceChildren(name, text)
    }

    // The app's name on an empty canvas, while the pictures load.
    const [, title] = await still(load('title'))
    title.className = 'title'
    title.style.opacity = 1
    scene.parentElement.insertBefore(title, null)
    layers.push(title)
    await fadeIn(title, 500)
    loaded ??= Promise.all([...files.slice(1), 'final'].map(load)).then(Object.fromEntries)
    const tooLong = new Promise((_, reject) => setTimeout(reject, 12000, new Error('slow')))
    const [img] = await still(Promise.all([Promise.race([loaded, tooLong]), wait(900)]))
    await fadeOut(title, 600)

    say('Generate')
    const line = document.createTextNode('')
    step.append(line)
    const noise = add(img['noise-0'], STUDIO)
    fadeIn(noise, 300)
    for (const word of 'A small dark artist studio, a wall of wet paint, a tiny painter'.split(' ')) {
      line.data += `${word} `
      await wait(70)
    }
    for (let i = 1; i < 5; i++) {
      add(img[`noise-${i}`], STUDIO)
      await wait(150)
    }
    const room = add(img.room)
    const inset = (l, t, r, b) => `inset(${t}% ${r}% ${b}% ${l}%)`
    const cut = inset(
      (STUDIO[0] / WIDTH) * 100,
      0,
      (1 - (STUDIO[0] + STUDIO[2]) / WIDTH) * 100,
      (1 - STUDIO[3] / HEIGHT) * 100,
    )
    room.style.clipPath = cut
    await fadeIn(room, 500)
    await wait(600)

    say('Expand', 'More room for big ideas')
    const frame = document.createElement('div')
    for (const [x, y] of [[0, 0], [50, 0], [100, 0], [0, 50], [100, 50], [0, 100], [50, 100], [100, 100]]) {
      const handle = document.createElement('i')
      handle.style.left = `${x}%`
      handle.style.top = `${y}%`
      frame.append(handle)
    }
    add(frame, STUDIO).className = 'frame'
    await fadeIn(frame, 200)
    const percent = (box) => ({
      left: `${(box[0] / WIDTH) * 100}%`,
      top: `${(box[1] / HEIGHT) * 100}%`,
      width: `${(box[2] / WIDTH) * 100}%`,
      height: `${(box[3] / HEIGHT) * 100}%`,
    })
    animate(frame, [percent(STUDIO), percent([0, 0, WIDTH, HEIGHT])], 900, 'ease-in-out')
    await animate(room, { clipPath: [cut, inset(0, 0, 0, 0)] }, 900, 'ease-in-out')
    await fadeOut(frame, 300)

    say('Magic Mask', 'One click lifts the painter out')
    add(img.behind, BEHIND)
    const painter = add(img.painter, PAINTER)
    painter.className = 'selected'
    await animate(painter, { scale: [1, 1.04, 1] }, 800, 'ease-in-out')
    painter.className = ''

    say('Drop in a picture', 'Then cut out the whale')
    const card = add(img['whale-card'], WHALE_CARD, painter)
    animate(card, { translate: ['0 -60%', '0 0'] }, 600, 'cubic-bezier(.2,.8,.3,1)')
    await fadeIn(card, 400)
    await wait(400)
    const flat = add(img['whale-0'], WHALE[0], painter)
    flat.className = 'selected'
    await fadeOut(card, 600)
    await wait(200)
    flat.className = ''

    say('3D Turn', 'Turn a flat picture in space')
    const turned = WHALE.map((box, i) => (i ? add(img[`whale-${i * 5}`], box, painter) : flat))
    const between = (a, b, t) => a + (b - a) * t
    const start = performance.now()
    for (let t = 0; t < 1; ) {
      const now = await still(new Promise(requestAnimationFrame))
      t = Math.min(1, Math.max(0, (now - start) / 1700))
      const eased = t * t * (3 - 2 * t)
      // The turn shows the nearest exported angle at the size in between.
      const at = eased * (WHALE.length - 1)
      const a = WHALE[Math.floor(at)]
      const b = WHALE[Math.ceil(at)]
      const [x, y, w, h] = a.map((value, i) => between(value, b[i], at % 1))
      const scale = between(1, WHALE_END.scale, eased)
      const tilt = WHALE_END.tilt * eased
      const turn = (tilt * Math.PI) / 180
      const cx = between(x + w / 2, WHALE_END.x, eased)
      const cy = between(y + h / 2, WHALE_END.y, eased)
      const [hw, hh] = [(w * scale) / 2, (h * scale) / 2]
      const left = cx - hw * Math.cos(turn) + hh * Math.sin(turn)
      const top = cy - hw * Math.sin(turn) - hh * Math.cos(turn)
      turned.forEach((el, i) => {
        el.style.opacity = i === Math.round(at) ? 1 : 0
        place(el, [left, top, hw * 2, hh * 2], tilt)
      })
    }
    await wait(300)

    say('Refine', 'One prompt turns it all into one picture')
    await wait(500)
    // The painter is a layer of their own and stays as they are.
    for (let i = 0; i < 4; i++) {
      await fadeIn(add(img[`refine-${i}`], null, painter), [250, 350, 350, 600][i])
    }
    await wait(700)

    say('Refine', 'The tail melts into the canvas')
    const sharp = add(img['painter-sharp'], SHARP)
    fadeIn(sharp, 700)
    await fadeIn(add(img['refine-4'], null, painter), 1100)
    await fadeOut(painter, 200)
    await wait(200)

    say('Liquify', 'Twist at the elbow, then relax the rest')
    const ring = document.createElement('div')
    const circle = (x, y, r) => ({
      left: `${((x - r) / WIDTH) * 100}%`,
      top: `${((y - r) / HEIGHT) * 100}%`,
      width: `${((2 * r) / WIDTH) * 100}%`,
      height: `${((2 * r) / HEIGHT) * 100}%`,
    })
    const { x, y } = ELBOW
    add(ring).className = 'ring'
    Object.assign(ring.style, circle(x, y, 260))
    await fadeIn(ring, 200)
    sharp.style.transformOrigin = `${((x - SHARP[0]) / SHARP[2]) * 100}% ${((y - SHARP[1]) / SHARP[3]) * 100}%`
    await animate(sharp, { rotate: ['0deg', `${ELBOW.twist}deg`] }, 900, 'ease-in-out')
    await wait(150)
    animate(ring, [circle(x + 60, 690, 130), circle(650, 610, 130), circle(645, 440, 110)], 900)
    let last = sharp
    for (let i = 1; i <= 7; i++) {
      const next = add(img[`relax-${i}`], SHARP, ring)
      last.style.visibility = 'hidden'
      last = next
      await wait(120)
    }
    await fadeOut(ring, 200)

    say('Refine', 'One last pass on the painter')
    await fadeIn(add(img.final), 700)
    await wait(500)

    step.textContent = ''
    root.classList.remove('replaying')
    await animate(headline, { opacity: [0, 1], translate: ['0 24px', '0 0'] }, 700)
    finish()
  }

  const start = () =>
    play().catch((error) => {
      console.warn('The replay stopped:', error)
      loaded = undefined
      finish()
    })
  button.addEventListener('click', () => (root.classList.contains('replaying') ? finish() : start()))
  if (root.classList.contains('replaying')) start()
  else button.hidden = false
}
