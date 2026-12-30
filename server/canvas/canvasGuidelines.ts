import type { Canvas, GuidelineDoc } from '../../shared/types.ts'
import * as persist from '../db/persist.ts'
import { requireBoundary, storeRow } from '../db/writes/journal.ts'
import { store } from './store.ts'

function storeGuideline(c: Canvas, name: string) {
  storeRow(c.id, (rows) => {
    const doc = c.guidelines?.find((held) => held.name === name)
    if (doc) persist.saveGuideline(rows, c.id, doc)
    else persist.deleteGuideline(rows, c.id, name)
  })
}

export function setGuideline(
  canvasId: string,
  name: string,
  markdown: string,
  by: string,
  pos?: { x: number; y: number },
  title?: string,
): GuidelineDoc | undefined {
  const c = store.getCanvas(canvasId)
  if (!c) return undefined
  requireBoundary('setGuideline')
  store.remember(c, ['guidelines', 'updatedAt'])
  const docs = (c.guidelines ??= [])
  const now = Date.now()
  let doc = docs.find((d) => d.name === name)
  if (doc) {
    doc.markdown = markdown
    doc.updatedAt = now
    doc.updatedBy = by
    if (pos) Object.assign(doc, pos)
    if (title !== undefined) doc.title = title || undefined
  } else {
    const placed = pos ?? placeGuideline(c, docs.length)
    doc = { name, markdown, ...(title ? { title } : {}), updatedAt: now, updatedBy: by, ...placed }
    docs.push(doc)
    docs.sort((a, b) => a.name.localeCompare(b.name))
  }
  c.updatedAt = now
  storeGuideline(c, name)
  store.saveCanvasLater(c)
  return doc
}

function placeGuideline(c: Canvas, index: number): { x: number; y: number } {
  const CARD_W = 360
  if (!c.frames.length) return { x: 120, y: 120 + index * 380 }
  const minX = Math.min(...c.frames.map((f) => f.x))
  const minY = Math.min(...c.frames.map((f) => f.y))
  return { x: minX - CARD_W - 100, y: minY + index * 380 }
}

export function patchGuideline(
  canvasId: string,
  name: string,
  patch: { x?: number; y?: number; title?: string },
): GuidelineDoc | undefined {
  const c = store.getCanvas(canvasId)
  const doc = c?.guidelines?.find((d) => d.name === name)
  if (!c || !doc) return undefined
  requireBoundary('patchGuideline')
  store.remember(c, ['guidelines'])
  if (patch.x !== undefined) doc.x = patch.x
  if (patch.y !== undefined) doc.y = patch.y
  if (patch.title !== undefined) doc.title = patch.title || undefined
  storeGuideline(c, name)
  return doc
}

export function deleteGuideline(canvasId: string, name: string): boolean {
  const c = store.getCanvas(canvasId)
  const idx = c?.guidelines?.findIndex((d) => d.name === name) ?? -1
  if (!c || idx === -1) return false
  requireBoundary('deleteGuideline')
  store.remember(c, ['guidelines', 'updatedAt'])
  c.guidelines!.splice(idx, 1)
  c.updatedAt = Date.now()
  storeGuideline(c, name)
  store.saveCanvasLater(c)
  return true
}
