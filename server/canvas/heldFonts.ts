import type { Canvas } from '../../shared/types.ts'
import { dropLibraries, holdLibrary } from '../assets/fontLibrary.ts'
import { libraryOfCanvas } from '../assets/fonts.ts'
import { store } from './store.ts'

/** Undefined when the fonts such a canvas designs with are in memory, else their read. */
export function holdFonts(canvas: Pick<Canvas, 'workspaceId' | 'ownerId'>): Promise<void> | undefined {
  const library = libraryOfCanvas(canvas)
  return library && holdLibrary(library)
}

/** Wired by server/wiring.ts: a canvas's fonts are held from when the canvas is opened, and let go once no canvas in
 *  memory designs with them (store.keepPerCanvas). */
export const fontsInUse = {
  load(canvasId: string): Promise<void> | undefined {
    const canvas = store.canvasIfLoaded(canvasId)
    return canvas && holdFonts(canvas)
  },
  evict() {
    const open = new Set([...store.canvases.values()].map((canvas) => JSON.stringify(libraryOfCanvas(canvas))))
    dropLibraries((library) => !open.has(JSON.stringify(library)))
  },
}
