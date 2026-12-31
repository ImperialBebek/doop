import { isRecord } from '../../shared/isRecord'
import { editorSession } from './editorSession'
import { trackSave } from './editorMutation'
import type { Frame } from '../../shared/types'
import { api } from './api'
import { createFrameCopies, discardCopies, type FrameRequest } from './copiedFrames'
import { useStore } from './store'
import { tellEditFailed } from './tellEditFailed'
import { useCamera } from './camera'
import { frameHtmlReady } from './pages'
import { t } from './i18n'
import { posthog } from './posthog'
import { recordCreates, replaceFramesTracked } from './history'
import { copyFrameGuides } from './guides'
import { ELEMENT_CLIP_KEY, FRAME_CLIP_KEY as CLIP_KEY, SECTION_CLIP_KEY } from './clipboardKeys'
import { stageViewportSize } from './framePlacement'
import { importSvgInBrowser, looksLikeSvg } from './svgImport'
import { importPdf, isPdfFile } from './pdfImport'
import { formats } from '../integrations/formats'
import { DOOP_ATTR } from '../../shared/doopAttrs'

/** One copied frame, positioned relative to the top-left of the copied group
 *  so a multi-frame paste keeps the frames' layout. */
interface ClipFrame {
  id?: string
  name: string
  html: string
  x: number
  y: number
  width: number
  height: number
  /** degrees clockwise about the centre, when the copied frame was turned */
  rotation?: number
}

interface FrameClip {
  frames: ClipFrame[]
}

/** Put these frames on the canvas clipboard; false (nothing copied) for none,
 *  or while one's page is on its way, its HTML here a blank or stale copy. */
export function copyFrames(frames: Frame[]): boolean {
  if (!frames.length) return false
  if (!frames.every((frame) => frameHtmlReady(useStore.getState(), frame.id))) {
    useStore.getState().pushNotice(t('stage.pageLoading'))
    return false
  }
  const clip = relativeFrames(frames)
  localStorage.setItem(CLIP_KEY, JSON.stringify(clip))
  localStorage.removeItem(ELEMENT_CLIP_KEY)
  localStorage.removeItem(SECTION_CLIP_KEY)
  return true
}

export function relativeFrames(frames: ClipFrame[]): FrameClip {
  const left = Math.min(...frames.map((f) => f.x))
  const top = Math.min(...frames.map((f) => f.y))
  return {
    frames: frames.map((f) => ({
      id: f.id,
      name: f.name,
      html: f.html,
      x: f.x - left,
      y: f.y - top,
      width: f.width,
      height: f.height,
      ...(f.rotation ? { rotation: f.rotation } : {}),
    })),
  }
}

export function isClipFrame(value: unknown): value is ClipFrame {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.html === 'string' &&
    [value.x, value.y, value.width, value.height].every(Number.isFinite) &&
    (value.id === undefined || typeof value.id === 'string') &&
    (value.rotation === undefined || Number.isFinite(value.rotation))
  )
}

export function readFrameClip(): ClipFrame[] {
  const raw = localStorage.getItem(CLIP_KEY)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return []
    const frames: unknown[] = Array.isArray(parsed.frames) ? parsed.frames : [{ ...parsed, x: 0, y: 0 }]
    return frames.every(isClipFrame) ? frames : []
  } catch {
    return []
  }
}

export function hasFrameClip(): boolean {
  return !!localStorage.getItem(CLIP_KEY)
}

/** Overall size of the copied group, for centring it in the view. */
export function clipBounds(frames: ClipFrame[]) {
  return {
    width: Math.max(...frames.map((f) => f.x + f.width)),
    height: Math.max(...frames.map((f) => f.y + f.height)),
  }
}

/** Create several frames at once. The requests are independent, so one
 *  failing must not orphan its siblings: whatever landed is still recorded
 *  in history (undoable as a group) and becomes the selection. */
async function settleFrames(requests: FrameRequest[]) {
  const session = editorSession()
  const page = useStore.getState().activePageId
  const { results, retryHtml } = await createFrameCopies(requests)
  const created = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) console.error(`${requests.length - created.length} of ${requests.length} frame(s) failed`, failed.reason)
  if (created.length && !session.disposed) {
    recordCreates(created, retryHtml)
    if (useStore.getState().activePageId === page) useStore.getState().selectMany(created.map((f) => f.id))
  }
  return { created, results }
}

function clipRequests(canvasId: string, frames: ClipFrame[], x: number, y: number): FrameRequest[] {
  return frames.map((f) => ({
    canvasId,
    sourceId: f.id,
    frame: {
      name: f.name,
      html: f.html,
      width: f.width,
      height: f.height,
      x: Math.round(x + f.x),
      y: Math.round(y + f.y),
      ...(f.rotation ? { rotation: f.rotation } : {}),
    },
  }))
}

/** Create the copied frames with the group's top-left at a world point. */
function createFromClip(canvasId: string, frames: ClipFrame[], x: number, y: number) {
  if (!frames.length) return
  const pending = settleFrames(clipRequests(canvasId, frames, x, y)).then(({ created }) => {
    if (created.length) posthog.capture('frame_pasted', { count: created.length })
  })
  trackSave(pending)
}

/** Paste with the group's top-left at a screen point (e.g. a right-click). */
export function pasteFrameAtScreen(canvasId: string, clientX: number, clientY: number, frames = readFrameClip()) {
  const stage = document.querySelector('.stage')?.getBoundingClientRect()
  const vp = useCamera.getState().viewport
  createFromClip(
    canvasId,
    frames,
    Math.round((clientX - (stage?.left ?? 0) - vp.x) / vp.zoom),
    Math.round((clientY - (stage?.top ?? 0) - vp.y) / vp.zoom),
  )
}

/** Paste centered in the current view (keyboard ⌘V). */
export function pasteFrameCentered(canvasId: string, frames = readFrameClip()) {
  if (!frames.length) return
  const { width, height } = clipBounds(frames)
  const vp = useCamera.getState().viewport
  /* the stage, not the window: docked panels leave it only part of it */
  const stage = stageViewportSize()
  createFromClip(
    canvasId,
    frames,
    Math.round((stage.width / 2 - vp.x) / vp.zoom - width / 2),
    Math.round((stage.height / 2 - vp.y) / vp.zoom - height / 2),
  )
}

/* ---- image paste: clipboard bitmap -> uploaded asset -> image frame ---- */

/** Frames larger than this get scaled down on paste (retina screenshots
 *  would otherwise land enormous); the asset keeps its full resolution. */
const MAX_PASTE_DIM = 900

/** A pasted or dropped image is a top-level canvas element, the way a drawn
 *  shape is: a transparent shell the size of its one image, which the Layers
 *  panel lists at the root under its name, moves into frames and back out of,
 *  and scales with when resized. */
function imageElementHtml(url: string, name: string): string {
  const doc = new DOMParser().parseFromString('<!doctype html><html><head></head><body></body></html>', 'text/html')
  doc.documentElement.style.cssText = 'width:100%;height:100%;margin:0;'
  doc.body.style.cssText = 'width:100%;height:100%;margin:0;'
  doc.body.setAttribute(DOOP_ATTR.canvasElement, 'true')
  const img = doc.createElement('img')
  img.setAttribute(DOOP_ATTR.drawing, 'image')
  img.setAttribute('data-name', name)
  img.src = url
  img.alt = name
  img.setAttribute(
    'style',
    'position:absolute;left:0;top:0;width:100%;height:100%;box-sizing:border-box;margin:0;display:block;object-fit:contain;',
  )
  doc.body.append(img)
  return '<!doctype html>\n' + doc.documentElement.outerHTML
}

function imageSize(blob: Blob): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve({ width: img.naturalWidth || 512, height: img.naturalHeight || 512 })
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      resolve({ width: 512, height: 512 })
    }
    img.src = url
  })
}

/** Horizontal breathing room between images dropped together. */
const IMAGE_ROW_GAP = 40

interface Slot {
  width: number
  height: number
  /** A vector keeps its proportions; a bitmap sits in a box it fits inside. */
  uniform?: boolean
  /** A page keeps its size: its markup is laid out in those px. */
  exact?: boolean
}

/** Lay sizes out in a row centered as a group on `at` (a screen point, the
 *  middle of the view when left out; one lands dead-center), in world px. */
function rowSlots(sizes: Slot[], at?: { x: number; y: number }) {
  const scaled = sizes.map((d) => {
    if (d.exact) return { width: d.width, height: d.height }
    const scale = Math.min(1, MAX_PASTE_DIM / Math.max(d.width, d.height))
    if (d.uniform)
      return { width: Math.max(1, Math.round(d.width * scale)), height: Math.max(1, Math.round(d.height * scale)) }
    return { width: Math.max(40, Math.round(d.width * scale)), height: Math.max(40, Math.round(d.height * scale)) }
  })
  const vp = useCamera.getState().viewport
  /* a drop point is in window coordinates, the viewport in the stage's (the
     desktop shell's title bar sits above it); a paste centers in the stage */
  const stage = document.querySelector('.stage')?.getBoundingClientRect()
  const { width, height } = stageViewportSize()
  const point = at ? { x: at.x - (stage?.left ?? 0), y: at.y - (stage?.top ?? 0) } : { x: width / 2, y: height / 2 }
  const cx = (point.x - vp.x) / vp.zoom
  const cy = (point.y - vp.y) / vp.zoom
  const totalW = scaled.reduce((sum, s) => sum + s.width, 0) + IMAGE_ROW_GAP * (scaled.length - 1)
  let x = cx - totalW / 2
  return scaled.map((size) => {
    const slot = { ...size, x: Math.round(x), y: Math.round(cy - size.height / 2) }
    x += size.width + IMAGE_ROW_GAP
    return slot
  })
}

/** Upload images and place them as canvas elements laid out in a row,
 *  centered as a group on `at`. Sizes are read first so differently-sized
 *  images sit side by side, never stacked. */
export async function uploadImageFrames(
  canvasId: string,
  files: File[],
  { fallbackName = 'Pasted image', at }: { fallbackName?: string; at?: { x: number; y: number } } = {},
): Promise<Frame[]> {
  const placed = rowSlots(await Promise.all(files.map((f) => imageSize(f))), at)
  return Promise.all(
    files.map(async (file, i) => {
      const slot = placed[i]
      if (!slot) throw new Error('image slot missing')
      const { url } = await api.uploadAsset(canvasId, file)
      const name = fileStem(file.name) || fallbackName
      return api.createFrame(canvasId, {
        name,
        html: imageElementHtml(url, name),
        width: slot.width,
        height: slot.height,
        x: slot.x,
        y: slot.y,
      })
    }),
  )
}

function fileStem(name: string): string {
  return name.replace(/\.[a-z0-9]+$/i, '').trim()
}

/* ---- files from the clipboard or a drop: bitmaps become pictures, SVGs editable shapes ---- */

/** An SVG on the clipboard or in a drop, by type or by name. */
function isSvgFile(file: File): boolean {
  return file.type === 'image/svg+xml' || /\.svg$/i.test(file.name)
}

/** The text on the clipboard when it is an SVG document, as copying a file's
 *  source or an icon from a design tool puts there. */
export function svgMarkupOf(data: DataTransfer | null): string | null {
  const text = data?.getData('text/plain') ?? ''
  return looksLikeSvg(text) ? text : null
}

/** What a paste or drop brought: image files, SVG files, PDFs, or SVG source text. */
export interface IncomingFiles {
  images: File[]
  vectors: File[]
  pdfs: File[]
  documents?: File[]
  markup?: string | null
}

function documentReader(file: File) {
  return formats.find((format) => format.clipboard?.accepts(file))?.clipboard
}

export function splitIncoming(files: File[], markup: string | null = null): IncomingFiles {
  // Check extensions first. A document's MIME type can be PDF or SVG.
  const documents: File[] = []
  const standard: File[] = []
  for (const file of files) {
    if (documentReader(file)) documents.push(file)
    else standard.push(file)
  }
  return {
    vectors: standard.filter(isSvgFile),
    pdfs: standard.filter(isPdfFile),
    images: standard.filter((file) => file.type.startsWith('image/') && !isSvgFile(file)),
    ...(documents.length ? { documents } : {}),
    markup: files.length ? null : markup,
  }
}

export function hasIncoming({ images, vectors, pdfs, documents, markup }: IncomingFiles): boolean {
  return images.length > 0 || vectors.length > 0 || pdfs.length > 0 || !!documents?.length || !!markup
}

export function fileImportError(error: unknown): string {
  return error instanceof Error && error.message ? error.message : t('canvas.errImportFailed')
}

/** One frame to create, sized and named, with its markup ready. */
type Prepared = { kind: 'image' | 'vector' | 'pdf' | 'document'; name: string; size: Slot; html: () => Promise<string> }

/** What a paste or drop landed, by kind. */
interface Landed {
  images: number
  vectors: number
  pages: number
}

/** Place everything a paste or drop brought as one row, bitmaps and vectors
 *  alike, centered on `at`. Whatever lands is recorded as one undo step and
 *  becomes the selection, even when a sibling's upload or request fails. */
async function importIncoming(
  canvasId: string,
  incoming: IncomingFiles,
  { fallbackName, at }: { fallbackName: string; at?: { x: number; y: number } },
): Promise<{ landed: Landed; frameIds: string[]; pdfPages: number }> {
  const images: Prepared[] = await Promise.all(
    incoming.images.map(async (file) => ({
      kind: 'image' as const,
      name: fileStem(file.name) || fallbackName,
      size: await imageSize(file),
      html: async () => {
        const { url } = await api.uploadAsset(canvasId, file)
        return imageElementHtml(url, fileStem(file.name) || fallbackName)
      },
    })),
  )
  const sources = incoming.markup
    ? [{ name: 'Vector', markup: incoming.markup }]
    : await Promise.all(
        incoming.vectors.map(async (file) => ({ name: fileStem(file.name) || 'Vector', markup: await file.text() })),
      )
  const vectors: Prepared[] = sources.flatMap(({ name, markup }) => {
    const result = importSvgInBrowser(markup, name)
    if (!result) return []
    return [
      {
        kind: 'vector' as const,
        name,
        size: { width: result.width, height: result.height, uniform: true },
        html: () => Promise.resolve(result.html),
      },
    ]
  })
  /* Each page becomes a frame. Unreadable documents leave the others intact. */
  const documents = [...incoming.pdfs, ...(incoming.documents ?? [])].map((file) => ({
    file,
    reader: documentReader(file),
  }))
  if (sources.length && !vectors.length && !images.length && !documents.length)
    throw new Error('The SVG has no shapes to import.')
  const read = await Promise.allSettled(
    documents.map(async ({ file, reader }) => {
      reader?.validate(file)
      return (reader?.read ?? importPdf)(
        new Uint8Array(await file.arrayBuffer()),
        fileStem(file.name) || (reader ? 'Document' : 'PDF'),
        {
          importSvg: importSvgInBrowser,
          /* pictures become assets, so a photo-heavy page stays under the frame's size cap */
          storeImage: async (bytes, mime) =>
            (await api.uploadAsset(canvasId, new Blob([bytes as BlobPart], { type: mime }))).url,
        },
      )
    }),
  )
  const errors = new Set<string>()
  const pages = read.flatMap<Prepared>((result, index) => {
    const { reader } = documents[index]!
    if (result.status === 'rejected') {
      console.error('Document import failed', result.reason)
      errors.add(
        reader
          ? result.reason instanceof Error
            ? result.reason.message
            : reader.failure
          : 'The PDF could not be read.',
      )
      return []
    }
    if (!result.value.length) {
      errors.add(reader ? 'The document has no pages to import.' : 'The PDF has no pages to import.')
    }
    return result.value.map((page): Prepared => ({
      kind: reader ? 'document' : 'pdf',
      name: page.name,
      size: { width: page.width, height: page.height, exact: true },
      html: () => Promise.resolve(page.html),
    }))
  })
  const error = [...errors].join(' ')
  if (error && !pages.length && !vectors.length && !images.length) throw new Error(error)
  const prepared = [...vectors, ...pages, ...images]
  const placed = rowSlots(
    prepared.map((p) => p.size),
    at,
  )
  /* a bitmap whose upload fails (too large, say) drops out on its own; the
     others keep their slots */
  const ready = await Promise.allSettled(
    prepared.map(async (p, i) => {
      const slot = placed[i]!
      return {
        kind: p.kind,
        canvasId,
        frame: { name: p.name, html: await p.html(), width: slot.width, height: slot.height, x: slot.x, y: slot.y },
      }
    }),
  )
  const requests = ready.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
  const upload = ready.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (upload) console.error(`${ready.length - requests.length} of ${ready.length} file(s) failed`, upload.reason)
  const { created, results } = await settleFrames(requests)
  const landed: Landed = { images: 0, vectors: 0, pages: 0 }
  let pdfPages = 0
  const counted = { image: 'images', vector: 'vectors', pdf: 'pages', document: 'pages' } as const
  results.forEach((result, i) => {
    if (result.status === 'rejected') return
    const kind = requests[i]!.kind
    landed[counted[kind]]++
    if (kind === 'pdf') pdfPages++
  })
  if (!landed.images && !landed.vectors && !landed.pages && prepared.length) {
    if (upload) throw upload.reason instanceof Error ? upload.reason : new Error(String(upload.reason))
    throw new Error('Couldn’t add the files.')
  }
  if (error) tellEditFailed(error, { canvasId })
  return { landed, pdfPages, frameIds: created.map((frame) => frame.id) }
}

export async function pasteFilesCentered(canvasId: string, incoming: IncomingFiles) {
  const { landed, pdfPages } = await importIncoming(canvasId, incoming, { fallbackName: 'Pasted image' })
  posthog.capture('files_pasted', landed)
  trackFileImports(landed, pdfPages, 'paste')
}

/** The source picker uses the same placement, asset storage and undo as a drop. */
export async function importDocumentFile(canvasId: string, file: File): Promise<string[]> {
  const { frameIds } = await importIncoming(canvasId, splitIncoming([file]), { fallbackName: 'Document' })
  return frameIds
}

/** Files dragged in from the desktop land centered on the drop point. */
export async function dropFiles(canvasId: string, incoming: IncomingFiles, at: { x: number; y: number }) {
  const { landed, pdfPages } = await importIncoming(canvasId, incoming, { fallbackName: 'Dropped image', at })
  posthog.capture('files_dropped', landed)
  trackFileImports(landed, pdfPages, 'drop')
}

/** SVG and PDF imports as features of their own, beside the paste or drop
 *  that brought them. */
function trackFileImports(landed: Landed, pdfPages: number, via: 'paste' | 'drop') {
  if (landed.vectors) posthog.capture('svg_imported', { count: landed.vectors, via })
  if (pdfPages) posthog.capture('pdf_imported', { page_count: pdfPages, via })
}

/** Duplicate frames 40px down-right of the originals, keeping their layout;
 *  several frames land as one undo step and become the new selection. */
export function duplicateFrames(frames: Frame[]) {
  if (!frames.length) return
  const session = editorSession()
  const pending = settleFrames(
    frames.map((frame) => ({
      sourceId: frame.id,
      canvasId: frame.canvasId,
      frame: {
        name: `${frame.name} copy`,
        html: frame.html,
        x: frame.x + 40,
        y: frame.y + 40,
        width: frame.width,
        height: frame.height,
        ...(frame.rotation ? { rotation: frame.rotation } : {}),
      },
    })),
  ).then(async ({ created, results }) => {
    if (created.length) posthog.capture('frame_duplicated', { count: created.length })
    if (session.disposed) return
    await Promise.all(
      results.flatMap((result, i) => {
        const source = frames[i]
        return result.status === 'fulfilled' && source
          ? [copyFrameGuides(source.canvasId, source.id, result.value.id, false)]
          : []
      }),
    )
  })
  trackSave(pending)
}

/** ⇧⌘V on frames: the copied frames centred over the selected ones. */
export function pasteFramesOver(canvasId: string, over: Frame[]): boolean {
  const frames = readFrameClip()
  if (!frames.length || !over.length) return false
  const { width, height } = clipBounds(frames)
  const left = Math.min(...over.map((f) => f.x))
  const top = Math.min(...over.map((f) => f.y))
  const right = Math.max(...over.map((f) => f.x + f.width))
  const bottom = Math.max(...over.map((f) => f.y + f.height))
  createFromClip(canvasId, frames, (left + right) / 2 - width / 2, (top + bottom) / 2 - height / 2)
  return true
}

/* the frame as the canvas holds it now */
function liveFrame(id: string): Frame | undefined {
  return useStore.getState().canvas?.frames.find((f) => f.id === id)
}

/** ⇧⌘R on frames: the copied frames land at each selected frame's top-left,
 *  and each selected frame goes once all of its replacements have landed.
 *  One whose replacements did not all land stays, and the copies that did
 *  are taken back; any that cannot be taken back stay in the undo step, so
 *  Undo still removes them. */
export function replaceFramesWithClip(canvasId: string, targets: Frame[]): boolean {
  const frames = readFrameClip()
  const replaceable = targets.filter((f) => !f.locked)
  if (!frames.length || !replaceable.length) return false
  /* the canvas and history this replacement belongs to: left behind, it
     must not land in another canvas's history */
  const session = editorSession()
  const pending = Promise.all(
    replaceable.map(async (target) => {
      const { results, linkFailed } = await createFrameCopies(clipRequests(canvasId, frames, target.x, target.y))
      const created = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      if (!linkFailed && created.length === frames.length) return { target, created, leftovers: [] }
      if (created.length !== frames.length)
        console.error(`replacing ${target.id}: ${frames.length - created.length} frame(s) failed`)
      const leftovers = await discardCopies(created)
      return { target, created: null, leftovers }
    }),
  ).then(async (outcomes) => {
    const finished = outcomes.flatMap((o) => (o.created ? [{ target: o.target, created: o.created }] : []))
    const leftovers = outcomes.flatMap((o) => o.leftovers)
    if (!finished.length && !leftovers.length) return
    const movedOn = () => useStore.getState().canvas?.id !== canvasId || session.disposed
    /* the person moved on (another canvas, history cleared): no undo step
       could take this back, so the replacements go and the originals stay */
    const dropAll = () => {
      for (const f of finished.flatMap((o) => o.created)) api.deleteFrame(f.id, f.updatedAt).catch(console.error)
    }
    if (movedOn()) return dropAll()
    /* a target a teammate edited while its replacements were made keeps that
       edit, and its replacements go; a copy that cannot go stays in the undo
       step, so Undo still takes it back */
    const stale = finished.filter(({ target }) => liveFrame(target.id)?.updatedAt !== target.updatedAt)
    const ready = finished.filter((o) => !stale.includes(o))
    const staleCopies = stale.filter(({ target }) => liveFrame(target.id)).flatMap((o) => o.created)
    leftovers.push(...(await discardCopies(staleCopies)))
    /* one deleted meanwhile has nothing left to remove: its copies stay */
    leftovers.push(...stale.filter(({ target }) => !liveFrame(target.id)).flatMap((o) => o.created))
    if (movedOn()) return dropAll()
    /* read once more after the cleanup: a target edited during it keeps its
       edit too, and its copies stay as plain copies */
    const done: { target: Frame; created: Frame[] }[] = []
    for (const { target, created } of ready) {
      const now = liveFrame(target.id)
      if (now?.updatedAt === target.updatedAt) done.push({ target: now, created })
      else leftovers.push(...created)
    }
    const created = [...done.flatMap((o) => o.created), ...leftovers]
    if (!created.length) return
    replaceFramesTracked(done, leftovers)
    useStore.getState().selectMany(created.map((f) => f.id))
    posthog.capture('frame_pasted', { count: created.length })
  })
  trackSave(pending)
  return true
}
