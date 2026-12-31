export const ARROW_NUDGE: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
}

/** ⌘ on Mac, Ctrl elsewhere — for the shortcut hints in menus. */
export const MOD_KEY = /mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+'

/** The ⌘ / Ctrl chords the canvas page acts on, as `[shift+]key` (key
 *  lowercased; a shifted digit by its `code`, as ⌘⇧7 types & on US keyboards). A frame document with the focus keeps them from its browser
 *  defaults (Ctrl+D bookmarking, Ctrl+K the search bar, Ctrl+± page zoom)
 *  before relaying them, since the page's own preventDefault arrives too
 *  late to reach that document. ⌘[ / ⌘] would otherwise take the frame's
 *  document back and forward in its history; `+` is listed shifted and bare,
 *  since a number pad types it without ⇧. ⌘N is the desktop app's New
 *  canvas, which only that shell's webview hands a page. ⌘C and ⌘X are not
 *  relayed at all: the clipboard is the frame's when text is selected in it. */
export const CANVAS_MOD_CHORDS = [
  'n',
  'z',
  'shift+z',
  'y',
  'k',
  'd',
  'a',
  '.',
  'shift+h',
  'shift+l',
  '0',
  '=',
  '-',
  '+',
  'shift++',
  '[',
  ']',
  'b',
  'i',
  'u',
  'shift+x',
  'shift+7',
  'shift+8',
]

/** Canvas shortcuts must leave native fields and rich-text editors alone. */
export function isTypingTarget(target: EventTarget | null): target is HTMLElement {
  return target instanceof HTMLElement && (target.matches('input, textarea, select') || target.isContentEditable)
}

/** Focus is in an open menu (a context or dropdown menu). As in Figma, the
 *  canvas's shortcuts rest while one is open: a letter is the menu's
 *  typeahead, moving to the item that starts with it, ↩, Tab, Esc and the
 *  arrows walk and close it, and ⌘ chords and the clipboard do nothing. */
export function isMenuTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[role="menu"]') !== null
}

/** ⌘. (Ctrl+. elsewhere): Figma's "hide UI" — only the bare chord, so
 *  ⌘⇧. and ⌥-variants stay free for the browser and the OS. */
export function isHideUiShortcut(
  e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & { code?: string },
) {
  return pressedKey(e) === '.' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey
}

/** An Enter that only confirms an IME composition (Chinese, Japanese,
 *  Korean input) — the text is not committed yet, so an Enter-to-send field
 *  must let it through instead of posting. Safari ends the composition
 *  before this key event fires, leaving keyCode 229 as the only tell. */
export function isComposingEnter(e: {
  key: string
  keyCode?: number
  nativeEvent?: { isComposing?: boolean }
}): boolean {
  return e.key === 'Enter' && (e.nativeEvent?.isComposing === true || e.keyCode === 229)
}

/** ⌥ on Mac, Alt elsewhere — for the shortcut hints in menus. */
export const ALT_KEY = /mac/i.test(navigator.platform) ? '⌥' : 'Alt+'

/** The hint for ⌘⌥↩ / Ctrl+Alt+Enter, as a tooltip shows it. */
export const PRESENT_SHORTCUT_HINT = `${MOD_KEY}${ALT_KEY}↩`

/** ⌘⌥↩ (Ctrl+Alt+Enter elsewhere): Figma's "present from this frame" — the
 *  player opens on the selected frame, else on the page's flow start. Shift
 *  is left out so the chord stays one thing. */
export function isPresentShortcut(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>) {
  return e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey
}

/** ⌘⌥↩ (Ctrl+Alt+Enter elsewhere) runs the open automation: the canvas's
 *  Present chord, since both start what is on screen. ⌘R stays the
 *  browser's reload. */
export const RUN_SHORTCUT_HINT = PRESENT_SHORTCUT_HINT
export const isRunShortcut = isPresentShortcut

/** The hint for ⌘S / Ctrl+S, as a tooltip shows it. */
export const SAVE_SHORTCUT_HINT = `${MOD_KEY}S`

/** A key landing on a control — a button, link, menu, tab, tree — belongs to
 *  that control: ↩ presses it, Tab leaves it. The canvas's traversal keys
 *  act only when nothing like that has the keyboard. */
export function isControlTarget(target: EventTarget | null): boolean {
  if (isTypingTarget(target)) return true
  if (!(target instanceof HTMLElement)) return false
  return !!target.closest(
    'button, a[href], summary, [role="button"], [role="link"], [role="menu"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="listbox"], [role="tab"], [role="radio"], [role="switch"], [role="checkbox"], [role="slider"], [role="tree"], [role="treeitem"], [role="dialog"]',
  )
}

/** The Latin character of each printable physical key, as a US keyboard types it. */
const LATIN_BY_CODE: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Array.from('abcdefghijklmnopqrstuvwxyz', (c) => [`Key${c.toUpperCase()}`, c])),
  ...Object.fromEntries(Array.from('0123456789', (d) => [`Digit${d}`, d])),
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
}

/** The key a shortcut reads, lowercased; '' when the event carries none
 *  (Chrome's autofill and password managers dispatch `keydown` / `keyup`
 *  events with no `key` at all, despite the DOM type). A Latin character is
 *  taken as typed, so AZERTY's A and Dvorak's J are their own letters. A
 *  character outside ASCII (a Cyrillic or Greek layout, a ⌥ symbol on a Mac)
 *  falls back to the Latin label of the physical key, as Figma reads it, so
 *  ⇧R on a Russian keyboard (⇧К) is still ⇧R. Named keys (Escape, Enter)
 *  pass through. */
export function pressedKey(e: { key?: string; code?: string }): string {
  const key = (e.key ?? '').toLowerCase()
  if (key.length !== 1 || key <= '~') return key
  return (e.code && Object.hasOwn(LATIN_BY_CODE, e.code) && LATIN_BY_CODE[e.code]) || key
}

type Chord = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>

/** ⌘A (Ctrl+A elsewhere): Figma's select all. */
export function isSelectAllShortcut(e: Chord) {
  return pressedKey(e) === 'a' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey
}

export type ReorderMove = 'forward' | 'backward' | 'front' | 'back'

/** ⌘] / ⌘[ step the selection forward or backward, ⌘⌥] / ⌘⌥[ take it to
 *  the front or the back, as in Figma. Read by code as well as key: with ⌥
 *  held macOS types another character for the bracket keys. */
export function reorderShortcut(e: Chord): ReorderMove | null {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey) return null
  const key = pressedKey(e)
  const right = key === ']' || e.code === 'BracketRight'
  const left = key === '[' || e.code === 'BracketLeft'
  if (!right && !left) return null
  if (e.altKey) return right ? 'front' : 'back'
  return right ? 'forward' : 'backward'
}

/** Ctrl held, on every platform (⌃ on a Mac too) — mid-drag, the
 *  move snaps to nothing. Read while the drag runs, never at press: ⌃-click
 *  is the context menu on a Mac and the link chord elsewhere. ⌥ means
 *  duplicate on a move now, so the bypass that was its is Ctrl's. */
export function snapBypassHeld(e: Pick<MouseEvent, 'ctrlKey'>): boolean {
  return e.ctrlKey
}

/** The drag's last pointer position again, with the modifiers a key press
 *  just changed: Ctrl pressed or let go mid-drag takes the snap, and the
 *  guide it shows, away or back at once, without waiting for the pointer
 *  to move. */
export function replayWithKeys(
  at: Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>,
  key: KeyboardEvent,
): PointerEvent {
  return new PointerEvent('pointermove', {
    pointerId: at.pointerId,
    isPrimary: true,
    clientX: at.clientX,
    clientY: at.clientY,
    altKey: key.altKey,
    shiftKey: key.shiftKey,
    ctrlKey: key.ctrlKey,
    metaKey: key.metaKey,
  })
}

/** The mouse is usually let go before ⌥: the drag's own keyup listener is
 *  already gone by then, and a bare Alt keyup toggles the menu bar on Linux
 *  Firefox/WebKitGTK. After a gesture that saw ⌥, swallow the next one. */
export function swallowAltKeyupOnce() {
  const off = () => {
    window.removeEventListener('keyup', onKey, true)
    window.removeEventListener('pointerdown', off, true)
    clearTimeout(timer)
  }
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== 'Alt') return
    ev.preventDefault()
    off()
  }
  const timer = setTimeout(off, 2000)
  window.addEventListener('keyup', onKey, true)
  window.addEventListener('pointerdown', off, true)
}
