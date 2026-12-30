/* Cancelling Space unnecessarily hides the pointer in WebKit on macOS. */
export function spaceWouldScroll(start: Element | null, backward: boolean): boolean {
  for (let el = start; el; el = el.parentElement) {
    if (el === document.body || el === document.documentElement) break
    const { overflowY } = getComputedStyle(el)
    if ((overflowY === 'auto' || overflowY === 'scroll') && hasRoom(el, backward)) return true
  }
  const root = document.scrollingElement
  return !!root && viewportOverflow() !== 'hidden' && hasRoom(root, backward)
}

/* the viewport takes `<html>`'s overflow, or `<body>`'s when `<html>` leaves it visible */
function viewportOverflow(): string {
  const own = getComputedStyle(document.documentElement).overflowY
  return own === 'visible' ? getComputedStyle(document.body).overflowY : own
}

function hasRoom(el: Element, backward: boolean): boolean {
  if (el.scrollHeight <= el.clientHeight) return false
  return backward ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight
}
