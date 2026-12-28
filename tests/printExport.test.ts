import { spawnSync } from 'node:child_process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { printProfilePath } from '../server/render/cmykProfile.ts'
import { buildMcpServer } from '../server/agents/mcp.ts'
import {
  atPrintSize,
  DEFAULT_PRINT_OPTIONS,
  parsePrintOptions,
  pdfxPrologue,
  recolorContent,
  renderPrintPdf,
} from '../server/render/printExport.ts'
import { findBrowserPath } from '../server/render/screenshot.ts'
import { store } from '../server/canvas/store.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { Canvas, Frame } from '../shared/types.ts'

vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))

/** The print PDF export (server/render/printExport.ts): CMYK swatches at their exact inks, PDF/X, bleed. */

const OWNER_ID = 'print-owner'

const token = (name: string, value: string): DesignToken => ({
  name,
  type: 'color',
  value,
  order: 0,
  updatedAt: 0,
  updatedBy: 'test',
})

const TOKENS = [token('--color-brand', '#00aeef'), token('--color-ink', '#000000')]

describe('recoloring content streams', () => {
  const markers = new Map([['#00aef0', { c: 100, m: 0, y: 0, k: 0 }]])

  it('turns a marker into its exact inks, fill and stroke', () => {
    expect(recolorContent('q 0 .6824 .9412 rg 0 0 10 10 re f', markers, false)).toBe('q 1 0 0 0 k 0 0 10 10 re f')
    expect(recolorContent('0 .6824 .9412 RG', markers, false)).toBe('1 0 0 0 K')
  })

  it('makes pure black black ink only, when asked', () => {
    expect(recolorContent('0 0 0 rg BT', markers, true)).toBe('0 0 0 1 k BT')
    expect(recolorContent('0 g 0 G', markers, true)).toBe('0 0 0 1 k 0 0 0 1 K')
    expect(recolorContent('0 0 0 rg', markers, false)).toBe('0 0 0 rg')
  })

  it('leaves every other color for the profile', () => {
    expect(recolorContent('1 .2 .4 rg .5 g', markers, true)).toBe('1 .2 .4 rg .5 g')
  })
})

describe('the print document', () => {
  it('asks the photo proxy for stock photos at three times their size', () => {
    expect(atPrintSize('<img src="https://x.test/photos/pexels/123.jpeg?h=650&amp;w=940">')).toBe(
      '<img src="https://x.test/photos/pexels/123.jpeg?h=650&w=940&dpr=3">',
    )
    expect(atPrintSize('url(/photos/pexels/9.png)')).toBe('url(/photos/pexels/9.png?dpr=3)')
  })

  it.each([
    [{ width: 19_201, height: 800 }, /maximum print size/],
    [{ width: 800, height: 24 }, /too small for the selected bleed/],
  ] as const)('rejects a frame that cannot print at size before rendering', async (size, error) => {
    await expect(renderPrintPdf([{ ...FLYER, ...size }], DEFAULT_PRINT_OPTIONS, 'Proof')).rejects.toThrow(error)
  })

  it('escapes what it hands Ghostscript', () => {
    expect(pdfxPrologue('x4', 'A (b)', '/p/x.icc', 'FOGRA39')).toContain('/Title (A \\(b\\))')
  })

  it('reads its options, falling back to the defaults', () => {
    expect(parsePrintOptions({ bleed: '5', marks: '0', pdfx: 'x1a' })).toEqual({
      bleedMm: 5,
      cropMarks: false,
      pdfx: 'x1a',
      pureBlack: true,
    })
    expect(parsePrintOptions({ bleed: '50' }).bleedMm).toBe(3)
  })
})

/* ----------------------------------------------------- the whole export */

const FLYER: Frame = {
  id: 'flyer',
  canvasId: 'print-canvas',
  name: 'Flyer',
  html: `<!doctype html><html><head></head><body style="margin:0;background:var(--color-brand)">
    <h1 style="color:var(--color-ink);padding:60px">Summer sale</h1></body></html>`,
  x: 0,
  y: 0,
  /* A4 plus 3 mm bleed */
  width: 818,
  height: 1147,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
}

const CANVAS: Canvas = {
  id: 'print-canvas',
  name: 'Print',
  ownerId: OWNER_ID,
  createdAt: 0,
  updatedAt: 0,
  frames: [FLYER],
  tokens: TOKENS,
  printColors: [{ hex: '#00aeef', cmyk: { c: 100, m: 0, y: 0, k: 0 } }],
}

interface CallResult {
  content: Array<{ type: string; text?: string; resource?: { mimeType?: string; blob?: string } }>
  isError?: boolean
}

async function exportFrame(args: Record<string, unknown>): Promise<CallResult> {
  const server = buildMcpServer('Test Owner', OWNER_ID)
  const client = new Client({ name: 'doop-print-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    return (await client.callTool({ name: 'export_frame', arguments: args })) as unknown as CallResult
  } finally {
    await client.close()
    await server.close()
  }
}

const canPrint = !!findBrowserPath() && spawnSync('gs', ['--version']).status === 0 && printProfilePath() !== null

describe('export_frame format print-pdf', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    store.init([CANVAS])
    vi.spyOn(store, 'getCanvas').mockImplementation((id: string) => (id === CANVAS.id ? CANVAS : undefined))
    vi.spyOn(store, 'getFrame').mockImplementation((id: string) => CANVAS.frames.find((f) => f.id === id))
  })

  it.skipIf(!canPrint)(
    'returns a CMYK PDF/X-4 with the exact inks, the A4 trim and the bleed',
    async () => {
      const result = await exportFrame({ frame_id: FLYER.id, format: 'print-pdf' })
      expect(result.isError).toBeFalsy()
      const meta = JSON.parse(result.content.find((block) => block.type === 'text')!.text!)
      expect(meta).toMatchObject({ file_name: 'Flyer-print.pdf', pdfx: 'PDF/X-4', bleed_mm: 3, crop_marks: true })
      const bytes = Buffer.from(result.content.find((block) => block.type === 'resource')!.resource!.blob!, 'base64')
      const pdf = await PDFDocument.load(bytes)
      const objects = pdf.context
        .enumerateIndirectObjects()
        .map(([, object]) => String(object))
        .join('\n')
      expect(objects).toContain('/GTS_PDFXVersion (PDF/X-4)')
      expect(objects).toContain('/OutputIntents')
      expect(objects).not.toContain('/DeviceRGB')
      const page = pdf.getPages()[0]!
      const box = (key: string) =>
        String(page.node.get(PDFName.of(key)))
          .replace(/[[\]]/g, '')
          .trim()
          .split(/\s+/)
          .map(Number)
      const [x1, y1, x2, y2] = box('TrimBox')
      /* 210 x 297 mm in points */
      expect(x2! - x1!).toBeCloseTo(595.28, 1)
      expect(y2! - y1!).toBeCloseTo(841.89, 1)
      /* the cut is 12 px (9 pt) in from the frame's top left, where the canvas draws the trim line;
         the frame sits 7 mm of slug (the crop marks' room) into the page. Chrome's sheet can come out a
         fraction taller than asked, so the top is measured from the page's own top */
      const slug = (7 * 72) / 25.4
      const [, , , pageTop] = box('MediaBox')
      expect(x1).toBeCloseTo(slug + 9, 1)
      expect(y2).toBeCloseTo(pageTop! - slug - 9, 1)
      const [bx1, , bx2] = box('BleedBox')
      expect(bx2! - bx1! - (x2! - x1!)).toBeGreaterThanOrEqual(17)
      let content = ''
      for (const [, object] of pdf.context.enumerateIndirectObjects()) {
        if (!(object instanceof PDFRawStream) || object.dict.get(PDFName.of('Subtype'))) continue
        try {
          content += Buffer.from(decodePDFRawStream(object).decode()).toString('latin1')
        } catch {
          /* not a stream this test reads */
        }
      }
      expect(content).toMatch(/(^|\s)1 0 0 0 k/)
      expect(content).toMatch(/(^|\s)0 0 0 1 k/)
      expect(content).not.toMatch(/\srg\b/)
    },
    90_000,
  )
})
