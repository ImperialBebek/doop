import type { LibraryComponent } from '../../shared/components.ts'
import type { Canvas } from '../../shared/types.ts'

/**
 * What a canvas has published as a workspace library, by name: read from Postgres with the canvas
 * (`persist.readCanvas`) and gone from memory with it. Kept beside the canvas, not on it, so that
 * nothing that sends a canvas sends this too.
 */
const publications = new WeakMap<Canvas, LibraryComponent[]>()

const NOTHING: LibraryComponent[] = []

export const publicationOf = (canvas: Canvas): LibraryComponent[] => publications.get(canvas) ?? NOTHING

export function setPublication(canvas: Canvas, components: LibraryComponent[]) {
  publications.set(canvas, components)
}
