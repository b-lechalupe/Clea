/*
  The quill at work (kit 04, 07-Mouvement) — ported from
  clea-plume-animation.js's installCleaMotion, adapted to the app:
  models are re-queried each tick (Vue mounts/unmounts the indicator
  as phases change), labels stay in ChatView's i18n, and the done
  flight targets the last .clea-paraph inside the element marked
  [data-clea-finished] (set by ChatView on the just-finished answer).

  States: think = axial roll on the shaft axis; write = irregular
  writing gestures; done = return to rest, then fly to the paraphe.
  Reduced motion: quill at rest, paraphe fades in. Hat never moves.
*/

import { watch } from 'vue'

export type CleaMotionState = 'think' | 'write' | 'done'

export interface CleaMotion {
  setState(next: CleaMotionState): void
  /** Stop the loop and rest the quill (error / idle, no flight). */
  idle(): void
  destroy(): void
}

export function createCleaMotion(
  root: HTMLElement,
  reducedMotion: { value: boolean },
): CleaMotion {
  const tipAngle = (Math.atan2(-71, 180) * 180) / Math.PI

  const random = (a: number, b: number) => a + Math.random() * (b - a)
  const clamp = (x: number) => Math.max(0, Math.min(1, x))
  const smooth = (x: number) => x * x * (3 - 2 * x)
  const mix = (a: number, b: number, t: number) => a + (b - a) * t

  let state: CleaMotionState | 'idle' = 'idle'
  let frame = 0
  let generation = 0
  let start = performance.now()
  let last = start
  let elapsed = 0
  let roll = 0
  let rollStart = 0
  let rollTarget = 0
  let rollBegin = 0
  let rollDuration = 0
  let nextRoll = 1400

  type Word = {
    count: number
    speed: number
    pause: number
    width: number
    height: number
    jump: boolean
    phase: number
    duration: number
  }
  let wordStart = 0
  let word: Word | null = null
  let finishStart = 0

  let pose = { x: 0, y: 0, a: 0, r: 0 }
  let finishPose = { ...pose }

  const flights = new Set<Animation>()

  function models() {
    return Array.from(root.querySelectorAll<SVGSVGElement>('.clea-motion')).map((svg) => ({
      gesture: svg.querySelector('[data-clea-gesture]') as SVGGElement | null,
      roll: svg.querySelector('[data-clea-roll]') as SVGGElement | null,
    }))
  }

  function newWord(now: number): Word {
    const count = Math.floor(random(2, 6))
    const speed = random(145, 245)
    word = {
      count,
      speed,
      pause: random(100, 280),
      width: random(10, 18),
      height: random(5, 10),
      jump: Math.random() < 0.23,
      phase: random(0, Math.PI * 2),
      duration: count * speed,
    }
    wordStart = now
    return word
  }

  function reflection(now: number) {
    if (now >= nextRoll) {
      rollStart = roll
      rollTarget = roll + (Math.random() < 0.5 ? -1 : 1) * (Math.random() < 0.48 ? Math.PI : 2 * Math.PI)
      rollBegin = now
      rollDuration = Math.abs(rollTarget - rollStart) > 4 ? random(1450, 2150) : random(850, 1350)
      nextRoll = now + rollDuration + random(2300, 5400)
    }
    if (rollDuration > 0) {
      const u = clamp((now - rollBegin) / rollDuration)
      roll = mix(rollStart, rollTarget, smooth(u))
    }
    return {
      x: 1.2 * Math.sin(now / 1250),
      y: 1.1 * Math.sin(now / 930),
      a: 2.4 * Math.sin(now / 1080) + 1.5 * Math.sin(now / 1780),
      r: roll,
    }
  }

  function writing(now: number) {
    let w = word ?? newWord(now)
    let t = now - wordStart
    if (t > w.duration + w.pause) {
      w = newWord(now)
      t = 0
    }
    const u = clamp(t / w.duration)
    const theta = 2 * Math.PI * w.count * u + 0.16 * Math.sin(2 * Math.PI * w.count * u)
    const edge = Math.min(1, u * 9, (1 - u) * 9)
    const e = smooth(clamp(edge))
    if (t < w.duration) {
      return {
        x: e * (w.width * Math.sin(theta) + 3 * Math.sin(theta * 0.51 + w.phase)),
        y: e * (-w.height * Math.sin(2 * theta) * 0.78 + 2 * Math.sin(theta + w.phase)),
        a: e * (4.4 * Math.sin(theta + 0.8) + 1.8 * Math.cos(theta * 0.63)),
        r: 0,
      }
    }
    const pause = clamp((t - w.duration) / w.pause)
    const lift = Math.sin(Math.PI * pause)
    return {
      x: (w.jump ? -14 : -3) * lift,
      y: (w.jump ? -12 : -5) * lift,
      a: -3.4 * lift,
      r: 0,
    }
  }

  function draw(p: { x: number; y: number; a: number; r: number }): void {
    let c = Math.cos(p.r)
    if (Math.abs(c) < 0.035) c = c < 0 ? -0.035 : 0.035
    for (const m of models()) {
      m.gesture?.setAttribute('transform', `translate(${p.x} ${p.y}) rotate(${p.a})`)
      m.roll?.setAttribute('transform', `rotate(${tipAngle}) scale(1 ${c}) rotate(${-tipAngle})`)
    }
  }

  function cancelFlights(): void {
    for (const a of flights) a.cancel()
    flights.clear()
    root.querySelectorAll('.clea-flying').forEach((g) => g.remove())
  }

  function sign(token: number): void {
    if (token !== generation) return
    const indicator = root.querySelector<HTMLElement>('.clea-indicator')
    const source = root.querySelector<SVGSVGElement>('.clea-indicator .clea-motion')
    const finished = root.querySelector('[data-clea-finished]')
    const target = finished?.querySelectorAll('.clea-paraph')
    const mark = target && target.length ? (target[target.length - 1] as HTMLElement) : null
    if (!source || !mark) return

    const from = source.getBoundingClientRect()
    const to = mark.getBoundingClientRect()
    if (indicator) indicator.style.visibility = 'hidden'

    if (reducedMotion.value || !source.animate) {
      mark.removeAttribute('data-hidden')
      if (mark.animate) {
        const fade = mark.animate([{ opacity: 0 }, { opacity: 0.78 }], { duration: 120, easing: 'ease-out' })
        flights.add(fade)
        fade.finished.catch(() => {}).finally(() => flights.delete(fade))
      }
      return
    }

    const clone = source.cloneNode(true) as SVGSVGElement
    clone.removeAttribute('class')
    const image = document.createElement('img')
    image.setAttribute('aria-hidden', 'true')
    image.className = 'clea-flying'
    image.src =
      'data:image/svg+xml;charset=utf-8,' +
      encodeURIComponent(new XMLSerializer().serializeToString(clone))
    image.style.left = from.left + 'px'
    image.style.top = from.top + 'px'
    image.style.width = from.width + 'px'
    image.style.height = from.height + 'px'
    root.appendChild(image)

    const dx = to.left - from.left
    const dy = to.top - from.top
    const s = to.width / from.width
    const flight = image.animate(
      [
        { transform: 'translate(0px,0px) scale(1)', opacity: 1 },
        { transform: `translate(${dx * 0.48}px,${dy * 0.37 - 7}px) scale(.96)`, opacity: 0.9, offset: 0.48 },
        { transform: `translate(${dx}px,${dy}px) scale(${s})`, opacity: 0.78 },
      ],
      { duration: 720, easing: 'cubic-bezier(.35,0,.2,1)', fill: 'forwards' },
    )
    flights.add(flight)
    flight.finished.then(() => {
      if (token === generation) mark.removeAttribute('data-hidden')
    }).catch(() => {}).finally(() => {
      image.remove()
      flights.delete(flight)
    })
  }

  function tick(now: number): void {
    frame = 0
    const dt = Math.min(45, Math.max(0, now - last))
    last = now
    elapsed += dt
    if (reducedMotion.value) {
      draw({ x: 0, y: 0, a: 0, r: 0 })
      return
    }
    if (state === 'done') {
      const u = clamp((now - finishStart) / 520)
      const e = smooth(u)
      const rest = Math.round(finishPose.r / (2 * Math.PI)) * 2 * Math.PI
      pose = {
        x: mix(finishPose.x, 0, e),
        y: mix(finishPose.y, 0, e) - 2.4 * Math.sin(Math.PI * u),
        a: mix(finishPose.a, 0, e),
        r: mix(finishPose.r, rest, e),
      }
      draw(pose)
      if (u >= 1) {
        pose = { x: 0, y: 0, a: 0, r: 0 }
        draw(pose)
        sign(generation)
        return
      }
    } else {
      const target = state === 'think' ? reflection(elapsed) : writing(elapsed)
      const k = 1 - Math.exp(-dt / 45)
      const kRoll = 1 - Math.exp(-dt / 95)
      const rollGoal = state === 'write' ? Math.round(pose.r / (2 * Math.PI)) * 2 * Math.PI : target.r
      pose = {
        x: mix(pose.x, target.x, k),
        y: mix(pose.y, target.y, k),
        a: mix(pose.a, target.a, k),
        r: mix(pose.r, rollGoal, kRoll),
      }
      draw(pose)
    }
    frame = requestAnimationFrame(tick)
  }

  function setState(next: CleaMotionState): void {
    if (next === state) return
    generation++
    cancelFlights()
    cancelAnimationFrame(frame)
    state = next
    root.dataset.cleaState = state
    last = performance.now()
    root.querySelectorAll('.clea-indicator').forEach((el) => {
      ;(el as HTMLElement).style.visibility = 'visible'
    })
    if (state === 'think') {
      roll = pose.r
      rollDuration = 0
      nextRoll = elapsed + random(1000, 2200)
    }
    if (state === 'write') {
      newWord(elapsed)
    }
    if (state === 'done') {
      finishPose = { ...pose }
      finishStart = last
    }
    if (reducedMotion.value) {
      pose = { x: 0, y: 0, a: 0, r: 0 }
      draw(pose)
      if (state === 'done') {
        const token = generation
        requestAnimationFrame(() => sign(token))
      }
      return
    }
    frame = requestAnimationFrame(tick)
  }

  function idle(): void {
    generation++
    cancelFlights()
    cancelAnimationFrame(frame)
    state = 'idle'
    pose = { x: 0, y: 0, a: 0, r: 0 }
    draw(pose)
  }

  const preferenceChanged = () => {
    if (state === 'think' || state === 'write' || state === 'done') setState(state)
    else idle()
  }
  // Vue watch outside a setup context: keep the stop handle for destroy.
  const stopWatch = watch(
    () => reducedMotion.value,
    preferenceChanged,
  )

  return {
    setState,
    idle,
    destroy() {
      generation++
      cancelAnimationFrame(frame)
      cancelFlights()
      stopWatch()
    },
  }
}
