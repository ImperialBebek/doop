/* Older shells can lack window permissions. Fall back to the browser API when the native call fails. */

import { create } from 'zustand'

type ShellWindow = {
  setFullscreen: (on: boolean) => Promise<void>
  isFullscreen: () => Promise<boolean>
  onResized: (handler: () => void) => Promise<() => void>
}

type Bridge = {
  __TAURI__?: { window?: { getCurrentWindow?: () => Partial<ShellWindow> } }
}

/** Whether something is full screen: the shell's window or the page. */
export const useFullScreen = create<{ on: boolean }>(() => ({ on: false }))

/** The browser can enter or exit before fullscreenchange reaches the store. */
export function fullScreenActive(): boolean {
  return !!document.fullscreenElement || (!!shellWindow() && useFullScreen.getState().on)
}

/* undefined until the shell has been asked once; false once it refused */
let windowGrant: boolean | undefined
/* the first read, once watching has started */
let watching: Promise<void> | null = null

function shellWindow(): ShellWindow | null {
  const win = (globalThis as Bridge).__TAURI__?.window?.getCurrentWindow?.()
  if (!win?.setFullscreen || !win.isFullscreen || !win.onResized) return null
  return win as ShellWindow
}

/** Whether full screen can be had here: the shell's window, or the page's
 *  API (an iPhone's Safari has none). */
export function canFullScreen(): boolean {
  return shellWindow() !== null || document.fullscreenEnabled === true
}

async function readFullScreen(): Promise<boolean> {
  if (document.fullscreenElement) return true
  const win = shellWindow()
  return win ? win.isFullscreen().catch(() => false) : false
}

function sync(): Promise<void> {
  return readFullScreen()
    .then((on) => useFullScreen.setState({ on }))
    .catch(console.error)
}

/** Full screen can change outside the page, including through the native window controls. */
export function watchFullScreen(): Promise<void> {
  if (watching) return watching
  document.addEventListener('fullscreenchange', onChange)
  /* entering and leaving full screen resize the window */
  shellWindow()?.onResized(onChange).catch(console.error)
  watching = sync()
  return watching
}

function onChange() {
  void sync()
}

async function setWindowFullScreen(on: boolean): Promise<boolean> {
  const win = windowGrant === false ? null : shellWindow()
  if (!win) return false
  try {
    await win.setFullscreen(on)
  } catch {
    /* a shell without the grant: the page's own full screen stands in */
    windowGrant = false
    return false
  }
  windowGrant = true
  useFullScreen.setState({ on })
  return true
}

/** Request full screen during user activation. */
export async function setFullScreen(on: boolean): Promise<void> {
  /* the first read lands before this switch, never over it */
  await watchFullScreen()
  if (!on && document.fullscreenElement) {
    await document.exitFullscreen()
    return
  }
  if (await setWindowFullScreen(on)) return
  if (on && !document.fullscreenElement) await document.documentElement.requestFullscreen()
}

/** Forget what the shell answered (tests). */
export function resetFullScreenForTests() {
  windowGrant = undefined
  watching = null
  document.removeEventListener('fullscreenchange', onChange)
  useFullScreen.setState({ on: false })
}
