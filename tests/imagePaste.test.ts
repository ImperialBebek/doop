// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'
import type { FileFormat } from '../src/integrations/formats'

const documentFormat: FileFormat = {
  id: 'example',
  label: 'Example',
  url: (id) => '/files/' + id,
  clipboard: {
    accepts: (file) => file.name.endsWith('.example'),
    validate(file) {
      if (!file.size) throw new Error('Empty document')
    },
    read: async (_bytes, name) => [
      { name, width: 120, height: 80, html: '<p>Page</p>', texts: 1, layers: 0, fonts: { embedded: [], fallback: [] } },
    ],
    failure: 'Cannot read this document',
  },
}
vi.mock('../src/integrations/optionalFormats', () => ({ optionalFormats: [documentFormat] }))

/* a pasted image goes up as an asset and comes back as a canvas element:
   stub the network, and give every image the natural size its file name
   asks for, since the test DOM decodes nothing */
const api = {
  uploadAsset: vi.fn(async () => ({ url: '/a/pasted.png' })),
  createFrame: vi.fn(async (canvasId: string, rest: Partial<Frame>) => ({ ...rest, canvasId, id: 'f1' }) as Frame),
}
vi.mock('../src/lib/api', () => ({ api }))
const posthog = { capture: vi.fn() }
vi.mock('../src/lib/posthog', () => ({ posthog }))

const sizes = new Map<string, { width: number; height: number }>()
vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (f: File) => f.name, revokeObjectURL: () => {} }))
vi.stubGlobal(
  'Image',
  class {
    naturalWidth = 0
    naturalHeight = 0
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    set src(name: string) {
      const size = sizes.get(name)
      if (size) [this.naturalWidth, this.naturalHeight] = [size.width, size.height]
      queueMicrotask(() => this.onload?.())
    }
  },
)

const {
  uploadImageFrames,
  pasteFilesCentered,
  dropFiles,
  splitIncoming,
  importDocumentFile,
  hasIncoming,
  fileImportError,
} = await import('../src/lib/frameClipboard')
const { useStore } = await import('../src/lib/store')
const { isCanvasElement } = await import('../src/lib/drawing')
const { buildLayerTree } = await import('../src/lib/layers')

function image(name: string, width: number, height: number): File {
  sizes.set(name, { width, height })
  return new File(['png'], name, { type: 'image/png' })
}

beforeEach(() => vi.clearAllMocks())

it('keeps file import errors readable when a file reader rejects without an Error', () => {
  expect(fileImportError(new Error('Invalid PDF'))).toBe('Invalid PDF')
  expect(fileImportError(null)).toBe('import failed')
  expect(fileImportError(new Error())).toBe('import failed')
})

describe('optional document formats', () => {
  it.each(['application/pdf', 'image/svg+xml'])('recognizes a custom file even with the %s type', async (type) => {
    const file = new File(['page'], 'Poster.example', { type })
    const incoming = splitIncoming([file])
    expect(incoming).toEqual({ documents: [file], images: [], pdfs: [], vectors: [], markup: null })
    expect(hasIncoming(incoming)).toBe(true)
    await expect(importDocumentFile('c1', file)).resolves.toEqual(['f1'])
    expect(api.createFrame).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ name: 'Poster', width: 120, height: 80, html: '<p>Page</p>' }),
    )
  })

  it('counts only PDF pages in a mixed drop and none for an optional document alone', async () => {
    const document = new File(['page'], 'Poster.example', { type: 'application/pdf' })
    await pasteFilesCentered('c1', splitIncoming([document]))
    expect(posthog.capture).toHaveBeenCalledWith('files_pasted', { images: 0, vectors: 0, pages: 1 })
    expect(posthog.capture).not.toHaveBeenCalledWith('pdf_imported', expect.anything())
    const bytes = readFileSync(import.meta.dirname + '/fixtures/pdf/report.pdf')
    const pdf = new File([new Uint8Array(bytes)], 'Report.pdf', { type: 'application/pdf' })
    await dropFiles('c1', splitIncoming([pdf, document]), { x: 40, y: 80 })
    expect(posthog.capture).toHaveBeenCalledWith('files_dropped', { images: 0, vectors: 0, pages: 2 })
    expect(posthog.capture).toHaveBeenCalledWith('pdf_imported', { page_count: 1, via: 'drop' })
  })

  it('reports both failures when a bad PDF precedes a bad optional document', async () => {
    const invalid = [new File(['bad'], 'Invalid.pdf'), new File([], 'Empty.example')]
    const message = 'The PDF could not be read. Empty document'
    await expect(pasteFilesCentered('c1', splitIncoming(invalid))).rejects.toThrow(message)
    await pasteFilesCentered('c1', splitIncoming([...invalid, image('photo.png', 100, 50)]))
    expect(useStore.getState().notice?.text).toBe(message)
    expect(api.createFrame).toHaveBeenCalledTimes(1)
    expect(posthog.capture).not.toHaveBeenCalledWith('pdf_imported', expect.anything())
  })

  it('still imports a document beside a blank vector', async () => {
    const file = new File(['page'], 'Poster.example')
    const blank = new File(['<svg/>'], 'empty.svg', { type: 'image/svg+xml' })
    await pasteFilesCentered('c1', splitIncoming([file, blank]))
    expect(api.createFrame).toHaveBeenCalledTimes(1)
    expect(api.createFrame).toHaveBeenCalledWith('c1', expect.objectContaining({ name: 'Poster' }))
  })

  it('rejects invalid files before reading them and still pastes valid siblings', async () => {
    const invalid = new File([], 'Empty.example')
    await expect(importDocumentFile('c1', invalid)).rejects.toThrow('Empty document')
    expect(api.createFrame).not.toHaveBeenCalled()
    await pasteFilesCentered('c1', splitIncoming([image('photo.png', 100, 50), invalid]))
    expect(api.createFrame).toHaveBeenCalledTimes(1)
    expect(useStore.getState().notice?.text).toBe('Empty document')
  })
})

describe('pasted images', () => {
  it('land as a top-level canvas element, not a frame', async () => {
    const [created] = await uploadImageFrames('c1', [image('Hero shot.png', 400, 300)])
    const html = created?.html ?? ''
    expect(isCanvasElement(html)).toBe(true)
    const body = new DOMParser().parseFromString(html, 'text/html').body
    expect(body.children).toHaveLength(1)
    const img = body.firstElementChild as HTMLImageElement
    expect(img.tagName).toBe('IMG')
    expect(img.getAttribute('src')).toBe('/a/pasted.png')
    expect(img.getAttribute('data-doop-drawing')).toBe('image')
    expect(img.getAttribute('data-name')).toBe('Hero shot')
  })

  it('fill their shell, so resizing the element resizes the image', async () => {
    const [created] = await uploadImageFrames('c1', [image('wide.png', 1800, 900)])
    const img = new DOMParser().parseFromString(created?.html ?? '', 'text/html').querySelector('img')
    expect(img?.style.position).toBe('absolute')
    expect(img?.style.width).toBe('100%')
    expect(img?.style.height).toBe('100%')
    expect(img?.style.objectFit).toBe('contain')
    /* the shell takes the image's proportions, capped at 900px */
    expect(created).toMatchObject({ width: 900, height: 450 })
  })

  it('are one root layer named after the file', async () => {
    const [created] = await uploadImageFrames('c1', [image('logo.png', 200, 200)])
    const [only, ...more] = buildLayerTree(created?.html ?? '')
    expect(more).toHaveLength(0)
    expect(only).toMatchObject({ kind: 'image', label: 'logo' })
  })

  it('keep a name with markup in it literal', async () => {
    const [created] = await uploadImageFrames('c1', [image('"a" <b>.png', 100, 100)])
    const doc = new DOMParser().parseFromString(created?.html ?? '', 'text/html')
    const img = doc.querySelector('img')
    expect(img?.getAttribute('data-name')).toBe('"a" <b>')
    expect(img?.getAttribute('alt')).toBe('"a" <b>')
    expect(doc.querySelector('b')).toBeNull()
  })
})

describe('files pasted together', () => {
  const icon = () =>
    new File(
      ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12"><rect width="24" height="12"/></svg>'],
      'icon.svg',
      {
        type: 'image/svg+xml',
      },
    )

  it('lays bitmaps and vectors out in one row, and a vector keeps its proportions', async () => {
    await pasteFilesCentered('c1', splitIncoming([image('photo.png', 400, 300), icon()]))
    const created = api.createFrame.mock.calls.map(([, frame]) => frame)
    expect(created).toHaveLength(2)
    const [vector, photo] = created
    /* a 24×12 icon does not become a 40×40 box the way a tiny bitmap's shell would */
    expect({ width: vector!.width, height: vector!.height }).toEqual({ width: 28, height: 16 })
    expect(vector!.x! + vector!.width!).toBeLessThan(photo!.x!)
    expect(api.uploadAsset).toHaveBeenCalledTimes(1)
  })

  it('keeps the frames that landed when a sibling request fails', async () => {
    api.createFrame.mockImplementationOnce(async () => {
      throw new Error('offline')
    })
    await expect(pasteFilesCentered('c1', splitIncoming([icon(), image('photo.png', 40, 40)]))).resolves.toBeUndefined()
    expect(api.createFrame).toHaveBeenCalledTimes(2)
    expect(useStore.getState().selectedIds).toEqual(['f1'])
    /* what landed is counted by kind, never by what was asked for */
    expect(posthog.capture).toHaveBeenCalledWith('files_pasted', { images: 1, vectors: 0, pages: 0 })
  })

  it('still lands the vector when a bitmap’s upload fails, and reports that failure when nothing lands', async () => {
    api.uploadAsset.mockRejectedValueOnce(new Error('Image is larger than 5 MB'))
    await pasteFilesCentered('c1', splitIncoming([image('huge.png', 40, 40), icon()]))
    expect(api.createFrame).toHaveBeenCalledTimes(1)
    expect(api.createFrame.mock.calls[0]![1].name).toBe('icon')
    expect(posthog.capture).toHaveBeenCalledWith('files_pasted', { images: 0, vectors: 1, pages: 0 })
    /* the SVG counts as a feature of its own too */
    expect(posthog.capture).toHaveBeenLastCalledWith('svg_imported', { count: 1, via: 'paste' })
    api.uploadAsset.mockRejectedValueOnce(new Error('Image is larger than 5 MB'))
    await expect(pasteFilesCentered('c1', splitIncoming([image('huge.png', 40, 40)]))).rejects.toThrow('5 MB')
  })
})
