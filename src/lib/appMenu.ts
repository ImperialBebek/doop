import { firstChord, matchesChord, type Chord } from './actions/chords'
import {
  ACTIONS,
  MENUS,
  isEnabled,
  onActionHostChange,
  runAction,
  takesKey,
  type CanvasAction,
  type MenuId,
} from './actions/registry'
import { onLocaleChange, t } from './i18n'
import { isTypingTarget } from './keys'
import { useStore } from './store'

/** One row of a native menu; `null` in a menu's items is a separator. */
export interface NativeMenuItem {
  id: string
  label: string
  /** a Tauri accelerator ("Alt+Cmd+KeyG"), or null for none */
  accelerator: string | null
  checkable: boolean
}

export interface NativeMenu {
  id: Exclude<MenuId, 'general'>
  label: string
  items: (NativeMenuItem | null)[]
}

/** An item's state: id, enabled, and checked for a checkable one. */
export type NativeItemState = [id: string, enabled: boolean, checked: boolean | null]

/* the shell's predefined Undo and Redo stand for these: they are what makes
   ⌘Z reach a text field, and the canvas takes the key before the menu does */
const SHELL_OWNED = new Set(['undo', 'redo'])
/* the ⌘K palette opens the Help menu, as the canvas menu's search sits above
   its submenus */
const HELP_LEAD = ['palette']

const PUNCTUATION: Record<string, string> = {
  '[': 'BracketLeft',
  ']': 'BracketRight',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  '\\': 'Backslash',
  "'": 'Quote',
  '=': 'Equal',
  '-': 'Minus',
  ';': 'Semicolon',
  '`': 'Backquote',
}
const NAMED = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'Escape',
  'Tab',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
])

/* the physical key, as `KeyboardEvent.code` names it, which the shell's
   accelerator parser reads; null for a key it has no name for */
function keyCode(chord: Chord): string | null {
  if (chord.code) return chord.code
  const key = chord.key ?? ''
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`
  if (/^\d$/.test(key)) return `Digit${key}`
  return PUNCTUATION[key] ?? (NAMED.has(key) ? key : null)
}

/** The chord as a macOS key equivalent: ⌃⌥⇧⌘ in the system's order, then
 *  the physical key. */
export function nativeAccelerator(chord: Chord): string | null {
  const code = keyCode(chord)
  if (!code) return null
  const modifiers = [chord.ctrl && 'Ctrl', chord.alt && 'Alt', chord.shift && 'Shift', chord.mod && 'Cmd']
  return [...modifiers.filter(Boolean), code].join('+')
}

/* A native key equivalent can fire while a text field owns focus. */
function typesText(chord: Chord): boolean {
  return !chord.mod && !chord.ctrl && !chord.alt
}

function item(action: CanvasAction): NativeMenuItem {
  const chord = firstChord(action.keys, true)
  return {
    id: action.id,
    label: t(action.label),
    accelerator: chord && (!typesText(chord) || shellNamesKeys()) ? nativeAccelerator(chord) : null,
    checkable: !!action.checked,
  }
}

/* the registry's rows of one menu, a separator between sections */
function rows(actions: readonly CanvasAction[]): (NativeMenuItem | null)[] {
  const sections = [...new Set(actions.map((a) => a.section))]
  return sections.flatMap((section, i) => [
    ...(i > 0 ? [null] : []),
    ...actions.filter((a) => a.section === section).map(item),
  ])
}

/** Every menu the page puts in the bar, in the registry's order. */
export function nativeMenus(): NativeMenu[] {
  return MENUS.map((menu) => {
    const own = ACTIONS.filter((a) => a.menu === menu.id && !SHELL_OWNED.has(a.id))
    const lead = menu.id === 'help' ? ACTIONS.filter((a) => HELP_LEAD.includes(a.id)).map(item) : []
    return { id: menu.id, label: t(menu.label), items: lead.length ? [...lead, null, ...rows(own)] : rows(own) }
  })
}

/** What each item in the bar shows now. */
export function nativeStates(): NativeItemState[] {
  const inBar = (a: CanvasAction) => !SHELL_OWNED.has(a.id) && (a.menu !== 'general' || HELP_LEAD.includes(a.id))
  return ACTIONS.filter(inBar).map((a) => {
    const enabled = isEnabled(a)
    return [a.id, enabled, a.checked ? enabled && a.checked() : null]
  })
}

/* The shell's `key` flag reads the event AppKit is handling when the pick is
   relayed. On the Chromium shell a key reaches the menu only after the page
   has answered it, and by then a key-up, a scroll or a pointer move can be
   the current event: the pick arrives as a click, and an N typed into a
   comment flew to the next frame. So the page keeps the last key it heard
   itself, and a pick that follows one of the action's own chords this
   closely is that key, whatever the shell says. A key the page took for
   itself (Esc closing the find bar) never reaches the menu, so it excuses
   nothing: a click on the item right after it is a click. */
const KEY_ECHO_MS = 500
let heardKey: { event: KeyboardEvent; at: number } | null = null

/* the event itself is kept: whether a handler took the key is only known
   once it has been through all of them */
function hearKey(event: KeyboardEvent) {
  heardKey = { event, at: performance.now() }
}

/* one key excuses one pick: the next pick of the same item is a click again */
function echoesHeardKey(action: CanvasAction): boolean {
  const heard = heardKey
  if (!heard || heard.event.defaultPrevented || performance.now() - heard.at > KEY_ECHO_MS) return false
  /* the menu bar is the Mac's, so the chords are read as a Mac reads them */
  if (!action.keys?.some((chord) => matchesChord(heard.event, chord, true))) return false
  heardKey = null
  return true
}

export function runNativeItem(id: string, key: boolean) {
  const action = ACTIONS.find((a) => a.id === id)
  if (!action) return
  const focused = document.activeElement
  const byKey = echoesHeardKey(action) || key
  if (byKey && !takesKey(action, isTypingTarget(focused) || focused instanceof HTMLIFrameElement)) return
  runAction(action)
}

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>
type Listen = <T>(event: string, handler: (e: { payload: T }) => void) => Promise<unknown>
type AppMenuBridge = {
  __DOOP_APP_MENU__?: boolean
  /** the shell's `key` is reliable: it hears every key press itself (app_menu.rs) */
  __DOOP_MENU_KEYS__?: boolean
  __TAURI__?: { core?: { invoke?: Invoke }; event?: { listen?: Listen } }
}

const bridge = globalThis as AppMenuBridge

/* whether the shell can tell a typed key's pick from a click */
function shellNamesKeys(): boolean {
  return bridge.__DOOP_MENU_KEYS__ === true
}

/** Whether this shell builds its menu bar from the page. */
export function hasAppMenu(): boolean {
  return bridge.__DOOP_APP_MENU__ === true && !!bridge.__TAURI__?.core?.invoke
}

const SYNC_DELAY_MS = 120
/* what the shell shows, by item id, so only a change is sent */
const shown = new Map<string, string>()
let syncTimer: ReturnType<typeof setTimeout> | null = null

function invoke(command: string, args: Record<string, unknown>) {
  bridge.__TAURI__?.core?.invoke?.(command, args).catch(console.error)
}

/** Send the items whose state moved since the last send. */
export function syncAppMenu() {
  if (syncTimer) clearTimeout(syncTimer)
  syncTimer = null
  const items = nativeStates().filter(([id, enabled, checked]) => {
    const state = `${enabled}:${checked}`
    if (shown.get(id) === state) return false
    shown.set(id, state)
    return true
  })
  if (items.length) invoke('app_menu_state', { items })
}

/* Coalesce bursts of changes before sending updated menu state to the shell. */
function scheduleSync() {
  syncTimer ??= setTimeout(syncAppMenu, SYNC_DELAY_MS)
}

function buildAppMenu() {
  shown.clear()
  invoke('app_menu_set', { menus: nativeMenus() })
  syncAppMenu()
}

/** Hand the menu bar to the page; once, from the shell's start-up. */
export function initAppMenu() {
  if (!hasAppMenu()) return
  buildAppMenu()
  onLocaleChange(buildAppMenu)
  onActionHostChange(scheduleSync)
  useStore.subscribe(scheduleSync)
  /* what Paste can take changes outside the store */
  for (const event of ['copy', 'cut', 'focus'] as const) window.addEventListener(event, scheduleSync)
  /* capture phase: a field that stops its keys is still heard */
  window.addEventListener('keydown', hearKey, true)
  bridge.__TAURI__?.event
    ?.listen?.<{ id?: unknown; key?: unknown }>('app-menu', ({ payload }) => {
      if (typeof payload?.id === 'string') runNativeItem(payload.id, payload.key === true)
    })
    .catch(console.error)
}
