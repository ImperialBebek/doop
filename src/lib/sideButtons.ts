import { sideButtonStep, type SideButtonStep } from '../../shared/prototype'

const EVENTS = ['mousedown', 'mouseup', 'auxclick'] as const

/* Browsers navigate on different button events. Suppress each one but step only once on release. */
export function takeSideButtons(onStep?: (direction: SideButtonStep) => void): () => void {
  function onButton(e: MouseEvent) {
    const direction = sideButtonStep(e.button)
    if (!direction) return
    e.preventDefault()
    if (e.type === 'mouseup') onStep?.(direction)
  }
  for (const type of EVENTS) window.addEventListener(type, onButton, true)
  return () => {
    for (const type of EVENTS) window.removeEventListener(type, onButton, true)
  }
}
