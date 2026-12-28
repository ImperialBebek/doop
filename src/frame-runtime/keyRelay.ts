import { IS_MAC } from '../lib/actions/chords'
import { CANVAS_MOD_CHORDS, pressedKey } from '../lib/keys'
import {
  apply,
  elementMatches,
  isTrusted,
  KEY_FIELDS,
  keyGetters,
  readEditable,
  readNodeType,
  readTarget,
  postToEditor,
  readType,
  runtimePort,
  sendToEditor,
  type KeyField,
} from './channel'
import { editing } from './textSelection'
import { dropPendingTextSave, endEditFromFrame, postEdited } from './edit'
import { protoOn } from './proto'
import { setTimeout } from './timers'

/* Focus stays in the frame after text editing ends, and the canvas page
   never sees a key pressed in here: relay every key, so its shortcuts
   (undo, delete, tools, Space to pan) keep working. Not while editing
   text, not in a field of the design, not while a prototype plays, and
   added ahead of the Escape listener below, which ends editing on the
   very key it would otherwise see as a canvas Escape. Keys go down the
   editor's port (channel.ts), read through the pinned getters. */

const MOD_CHORDS: readonly string[] = CANVAS_MOD_CHORDS

type PressedKey = Record<KeyField, unknown> & {
  key: string
  code: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
  repeat: boolean
}

function relayKey(ev: KeyboardEvent): void {
  if (!runtimePort) return
  if (!isTrusted(ev)) return
  const read = {} as Record<KeyField, unknown>
  /* indexed, not for…of: the array iterator is the design's to patch */
  for (let f = 0; f < KEY_FIELDS.length; f++) read[KEY_FIELDS[f]!] = apply(keyGetters[KEY_FIELDS[f]!], ev, [])
  const k = read as PressedKey
  /* ⌘1…⌘9 switch the desktop shell's tabs, ⌘, opens Settings and ⌘N makes
     a canvas (desktop.ts), so they travel from text being edited and a field
     too: nothing in here types with them. A playing prototype keeps them
     (it is modal) */
  const plainMod = (k.metaKey || k.ctrlKey) && !k.altKey && !k.shiftKey
  /* the Latin key on any layout, as the page reads it (keys.ts) */
  const letter = pressedKey({ key: String(k.key), code: String(k.code) })
  if (protoOn && (letter !== 'f' || k.repeat || k.altKey || k.metaKey || k.ctrlKey || k.shiftKey)) return
  /* ⌃N is "next line" in a Mac's text: there only ⌘ makes N the shell's */
  const newCanvas = plainMod && letter === 'n' && (!IS_MAC || (k.metaKey && !k.ctrlKey))
  const shellChord = newCanvas || (plainMod && /^(Digit[1-9]|Comma)$/.test(String(k.code)))
  /* the shell is about to leave this canvas: text typed in the last
     400ms goes first, down the key's own port so it arrives ahead of it */
  if (shellChord && editing && apply(readType, ev, []) === 'keydown' && dropPendingTextSave()) postEdited()
  if (!shellChord) {
    if (editing) return
    const t = apply(readTarget, ev, []) as EventTarget | null
    if (t && apply(readNodeType, t, []) === 1) {
      if (apply(elementMatches, t, ['input, textarea, select'])) return
      if (t instanceof HTMLElement && apply(readEditable, t, [])) return
    }
  }
  /* relayKey listens for these two alone */
  const type = apply(readType, ev, []) as 'keydown' | 'keyup'
  if (protoOn) {
    /* Let key:f interactions and the design's own handlers take the key first. */
    if (type === 'keydown') {
      setTimeout(() => {
        if (protoOn && runtimePort && !ev.defaultPrevented) sendToEditor({ event: 'prototype-fullscreen' })
      }, 0)
    }
    return
  }
  const mod = (k.metaKey || k.ctrlKey) && !k.altKey
  /* ⌘C / ⌘X stay this document's: the page cannot see text selected in
     here, and would take the chord for its own selection instead */
  if (mod && !k.shiftKey && (letter === 'c' || letter === 'x')) return
  /* ⌫ and Delete are never relayed: the page removes what is selected on them */
  if (k.key === 'Backspace' || k.key === 'Delete') return
  const digit = k.shiftKey && /^Digit[0-9]$/.test(k.code) ? k.code.slice(5) : ''
  const chord = (k.shiftKey ? 'shift+' : '') + letter
  const byCode = digit ? 'shift+' + digit : chord
  /* Space would scroll this document while the page pans on it */
  if (type === 'keydown' && k.key === ' ' && !mod) ev.preventDefault()
  if (type === 'keydown' && mod && (MOD_CHORDS.indexOf(chord) >= 0 || MOD_CHORDS.indexOf(byCode) >= 0))
    ev.preventDefault()
  sendToEditor({
    event: type,
    key: k.key,
    code: k.code,
    ctrlKey: k.ctrlKey,
    metaKey: k.metaKey,
    shiftKey: k.shiftKey,
    altKey: k.altKey,
    repeat: k.repeat,
  })
}

export function installKeyRelay(): void {
  document.addEventListener('keydown', relayKey)
  document.addEventListener('keyup', relayKey)

  /* Escape pressed with focus inside the frame: the parent never sees the
     key event itself, so relay it (present mode closes on it) */
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return
    if (editing) return endEditFromFrame()
    if (!protoOn) return postToEditor({ type: 'doop:esc' })
    /* a playing prototype gives the design's own scripts the key first, as
       an in-frame dropdown closing on Escape: they register after this
       listener, on document and window too, so the relay waits until the
       whole dispatch is over. One that called preventDefault() keeps it;
       the player then neither closes an overlay nor exits */
    setTimeout(() => {
      if (!ev.defaultPrevented) postToEditor({ type: 'doop:esc' })
    }, 0)
  })
}
