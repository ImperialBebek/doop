import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  PDFArray,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  cmyk as cmykColor,
  decodePDFRawStream,
  type PDFPage,
} from 'pdf-lib'
import type { Frame as PuppeteerFrame } from 'puppeteer-core'
import type { Frame } from '../../shared/types.ts'
import { MAX_TOTAL_INK, totalInk, type Cmyk } from '../../shared/cmyk.ts'
import { composeFrameHtml } from '../../shared/frameCompose.ts'
import { MAX_PDF_FRAMES, PDF_RENDER_CONCURRENCY } from '../../shared/pdfLimits.ts'
import { bleedPx, PT_PER_MM, trimSizeMm } from '../../shared/printSizes.ts'
import { printProfile, printProfilePath, type PrintProfile } from './cmykProfile.ts'
import { parsePrintColors, printColorMap, type PrintColor } from '../../shared/printColors.ts'
import { env } from '../env.ts'
import { resourcesOf } from '../canvas/frames/frameCompose.ts'
import {
  PdfRendererUnavailableError,
  mapLimited,
  pageSizeFor,
  pdfRendererAvailable,
  printFramePage,
} from './pdfExport.ts'
import { store } from '../canvas/store.ts'

/**
 * Print PDF export: the vector PDF export (pdfExport.ts) made ready for a
 * print shop.
 *
 * 1. Chrome renders the screen design with stock photos fetched at print size.
 * 2. For solid colors with an export mapping, rewrite the color operator to
 *    the requested CMYK inks. Pure black defaults to K only.
 * 3. Each page gets a TrimBox and a BleedBox (the frame is drawn at trim size
 *    plus bleed), and crop marks on a slug around it when asked.
 * 4. Ghostscript converts every remaining RGB color and image to CMYK
 *    through the print profile, leaves the exact inks untouched, and writes
 *    PDF/X-4 (or X-1a) with the profile as its output intent.
 */

export type PdfxVersion = 'x4' | 'x1a'

export interface PrintOptions {
  /** the bleed the frame is drawn with on every side, in mm (0 for none) */
  bleedMm: number
  cropMarks: boolean
  pdfx: PdfxVersion
  /** pure RGB black as black ink only, not four-ink black */
  pureBlack: boolean
  /** the print profile's id (cmykProfile.ts); the default when unset */
  profile?: string
  /** colors to print with exact inks on top of the canvas's print color map (an agent's export) */
  printColors?: PrintColor[]
}

export const DEFAULT_PRINT_OPTIONS: PrintOptions = { bleedMm: 3, cropMarks: true, pdfx: 'x4', pureBlack: true }

interface PrintWarning {
  frameId: string
  frameName: string
  kind: 'low-resolution' | 'total-ink' | 'no-paper-size'
  message: string
}

export interface PrintResult {
  pdf: Buffer
  warnings: PrintWarning[]
  profile: string
}

/** An image prints sharp from about 300 ppi; below this it is called out. */
const MIN_IMAGE_PPI = 250

export const PRINT_UNAVAILABLE_MESSAGE =
  'Print PDF export needs Ghostscript on the server (install ghostscript, or set GHOSTSCRIPT_PATH) and a CMYK profile'

export class PrintUnavailableError extends Error {
  constructor() {
    super(PRINT_UNAVAILABLE_MESSAGE)
    this.name = 'PrintUnavailableError'
  }
}

export class PrintFrameSizeError extends Error {}

let ghostscript: boolean | undefined

export function printExportAvailable(): boolean {
  if (ghostscript === undefined) {
    const probe = spawnSync(env.GHOSTSCRIPT_PATH, ['--version'], { timeout: 5_000 })
    ghostscript = probe.status === 0
  }
  return ghostscript && printProfilePath() !== null && pdfRendererAvailable()
}

/* --------------------------------------------------------------- compose */

/** Stock photos (the photo proxy, server/assets/photoProxy.ts) at three times their size. */
export function atPrintSize(html: string): string {
  return html.replace(
    /(\/photos\/pexels\/\d{1,12}\.(?:jpe?g|png))(\?[^"'\s)<>]*)?/g,
    (_whole, path: string, query?: string) => {
      const params = (query ?? '')
        .replace(/^\?/, '')
        .replace(/&amp;/g, '&')
        .split('&')
        .filter((p) => p && !p.startsWith('dpr='))
      return `${path}?${[...params, 'dpr=3'].join('&')}`
    },
  )
}

/* ---------------------------------------------------------------- render */

interface ImageCheck {
  src: string
  ppi: number
}

/** Images below print resolution: their pixels over the inches they print at (96 CSS px an inch). */
async function lowResolutionImages(design: PuppeteerFrame): Promise<ImageCheck[]> {
  return design.evaluate((minPpi: number) => {
    const found: { src: string; ppi: number }[] = []
    for (const img of Array.from(document.images)) {
      const box = img.getBoundingClientRect()
      const src = img.currentSrc || img.src
      /* an SVG is vector art at any size */
      if (/^data:image\/svg|\.svg(?:[?#]|$)/i.test(src)) continue
      if (box.width < 24 || box.height < 24 || !img.naturalWidth) continue
      const ppi = Math.min(img.naturalWidth / (box.width / 96), img.naturalHeight / (box.height / 96))
      if (ppi < minPpi) found.push({ src, ppi: Math.round(ppi) })
    }
    return found
  }, MIN_IMAGE_PPI)
}

/* --------------------------------------------------------------- recolor */

const ink = (n: number) => String(Math.round(n * 100) / 10_000)
const channel = (text: string) => {
  const n = Number(text)
  return Number.isFinite(n) && n >= 0 && n <= 1 ? Math.round(n * 255) : null
}
const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`

const RGB_OP = /(^|[\s\]>)])(\d*\.?\d+)\s+(\d*\.?\d+)\s+(\d*\.?\d+)\s+(rg|RG)(?=[\s[<(/]|$)/g
const GRAY_OP = /(^|[\s\]>)])(\d*\.?\d+)\s+(g|G)(?=[\s[<(/]|$)/g

/** A content stream with marker colors as their exact inks and pure black as black ink only. */
export function recolorContent(
  content: string,
  markers: ReadonlyMap<string, Cmyk>,
  pureBlack: boolean,
  used?: Set<string>,
): string {
  const cmykOp = (cmyk: Cmyk, stroke: boolean) =>
    `${ink(cmyk.c)} ${ink(cmyk.m)} ${ink(cmyk.y)} ${ink(cmyk.k)} ${stroke ? 'K' : 'k'}`
  const black: Cmyk = { c: 0, m: 0, y: 0, k: 100 }
  let out = content.replace(RGB_OP, (whole, lead: string, r: string, g: string, b: string, op: string) => {
    const rgb = [channel(r), channel(g), channel(b)]
    if (rgb.some((n) => n === null)) return whole
    const [red, green, blue] = rgb as [number, number, number]
    const key = hex(red, green, blue)
    const marked = markers.get(key)
    if (marked) {
      used?.add(key)
      return `${lead}${cmykOp(marked, op === 'RG')}`
    }
    if (pureBlack && red === 0 && green === 0 && blue === 0) return `${lead}${cmykOp(black, op === 'RG')}`
    return whole
  })
  out = out.replace(GRAY_OP, (whole, lead: string, level: string, op: string) => {
    const n = channel(level)
    if (n === null) return whole
    const key = hex(n, n, n)
    const mapped = markers.get(key)
    if (mapped) {
      used?.add(key)
      return `${lead}${cmykOp(mapped, op === 'G')}`
    }
    return pureBlack && n === 0 ? `${lead}${cmykOp(black, op === 'G')}` : whole
  })
  return out
}

/** The content streams of a document: page contents, form XObjects and tiling patterns. */
function contentStreams(doc: PDFDocument): PDFRef[] {
  const refs = new Set<PDFRef>()
  for (const page of doc.getPages()) {
    const contents = page.node.get(PDFName.of('Contents'))
    if (contents instanceof PDFRef) refs.add(contents)
    else if (contents instanceof PDFArray) {
      for (const item of contents.asArray()) if (item instanceof PDFRef) refs.add(item)
    }
  }
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue
    const subtype = object.dict.get(PDFName.of('Subtype'))
    const patternType = object.dict.get(PDFName.of('PatternType'))
    if (subtype === PDFName.of('Form') || (patternType instanceof PDFNumber && patternType.asNumber() === 1))
      refs.add(ref)
  }
  return [...refs]
}

async function recolorPdf(
  bytes: Uint8Array,
  markers: ReadonlyMap<string, Cmyk>,
  pureBlack: boolean,
  used: Set<string>,
): Promise<Uint8Array> {
  if (!markers.size && !pureBlack) return bytes
  const doc = await PDFDocument.load(bytes)
  for (const ref of contentStreams(doc)) {
    const stream = doc.context.lookup(ref)
    if (!(stream instanceof PDFRawStream)) continue
    const filter = stream.dict.get(PDFName.of('Filter'))
    /* Chrome compresses its streams with Flate alone; anything else is left as it is */
    if (filter && filter !== PDFName.of('FlateDecode')) continue
    const decoded = Buffer.from(filter ? decodePDFRawStream(stream).decode() : stream.contents).toString('latin1')
    const recolored = recolorContent(decoded, markers, pureBlack, used)
    if (recolored === decoded) continue
    const packed = deflateSync(Buffer.from(recolored, 'latin1'))
    const dict = stream.dict.clone(doc.context)
    dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'))
    dict.delete(PDFName.of('DecodeParms'))
    dict.set(PDFName.of('Length'), PDFNumber.of(packed.length))
    doc.context.assign(ref, PDFRawStream.of(dict, packed))
  }
  return doc.save()
}

/* ------------------------------------------------------- boxes and marks */

const MARK_LENGTH_MM = 5
const MARK_WEIGHT_PT = 0.25

type Box = { x: number; y: number; width: number; height: number }

/** Chrome prints a CSS px at 72/96 pt. */
const PT_PER_PX = 0.75

function setBox(page: PDFPage, key: 'TrimBox' | 'BleedBox', box: Box) {
  page.node.set(PDFName.of(key), page.doc.context.obj([box.x, box.y, box.x + box.width, box.y + box.height]))
}

/** The page's trim inside its media (the frame less the bleed, at the exact paper size it is). */
function trimBox(heightPt: number, frame: Frame, bleedMm: number): { trim: Box; paper: string | null } {
  const size = trimSizeMm(frame, bleedMm)
  const width = size.width * PT_PER_MM
  const height = size.height * PT_PER_MM
  /* the trim starts the whole-px bleed in from the frame's top left, where the canvas draws the trim
     line (shared/printSizes.ts); PDF y counts up from the bottom */
  const inset = bleedPx(bleedMm) * PT_PER_PX
  return { trim: { x: inset, y: heightPt - inset - height, width, height }, paper: size.paper }
}

/** Crop marks at the trim corners, outside the bleed, in registration (all four inks). */
function drawCropMarks(page: PDFPage, trim: Box, bleedPt: number) {
  const offset = Math.max(bleedPt, 3 * PT_PER_MM)
  const length = MARK_LENGTH_MM * PT_PER_MM
  const color = cmykColor(1, 1, 1, 1)
  const line = (x1: number, y1: number, x2: number, y2: number) =>
    page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: MARK_WEIGHT_PT, color })
  const left = trim.x
  const right = trim.x + trim.width
  const bottom = trim.y
  const top = trim.y + trim.height
  for (const [x, dx] of [
    [left, -1],
    [right, 1],
  ] as const) {
    for (const [y, dy] of [
      [bottom, -1],
      [top, 1],
    ] as const) {
      line(x + dx * offset, y, x + dx * (offset + length), y)
      line(x, y + dy * offset, x, y + dy * (offset + length))
    }
  }
}

/* ------------------------------------------------------------ ghostscript */

const psString = (text: string) => `(${text.replace(/[\\()]/g, '\\$&').replace(/[^\x20-\x7e]/g, '?')})`

/** The pdfmark prologue Ghostscript reads before the PDF: the PDF/X version and the output intent. */
export function pdfxPrologue(version: PdfxVersion, title: string, profilePath: string, condition: string): string {
  const name = version === 'x4' ? 'PDF/X-4' : 'PDF/X-1a:2001'
  return [
    `[ /GTS_PDFXVersion ${psString(name)} /Title ${psString(title)} /Trapped /False /DOCINFO pdfmark`,
    '[/_objdef {icc_PDFX} /type /stream /OBJ pdfmark',
    '[{icc_PDFX} << /N 4 >> /PUT pdfmark',
    `[{icc_PDFX} ${psString(profilePath)} (r) file /PUT pdfmark`,
    '[/_objdef {OutputIntent_PDFX} /type /dict /OBJ pdfmark',
    `[{OutputIntent_PDFX} << /Type /OutputIntent /S /GTS_PDFX /OutputCondition ${psString(condition)} /Info ${psString(condition)} /OutputConditionIdentifier ${psString(condition)} /RegistryName (http://www.color.org) /DestOutputProfile {icc_PDFX} >> /PUT pdfmark`,
    '[{Catalog} << /OutputIntents [ {OutputIntent_PDFX} ] >> /PUT pdfmark',
    '',
  ].join('\n')
}

const GHOSTSCRIPT_TIMEOUT_MS = 120_000

async function toPdfx(pdf: Uint8Array, version: PdfxVersion, title: string, chosen: PrintProfile): Promise<Buffer> {
  const profile = chosen.path
  const dir = await mkdtemp(join(tmpdir(), 'doop-print-'))
  try {
    const input = join(dir, 'in.pdf')
    const output = join(dir, 'out.pdf')
    const prologue = join(dir, 'pdfx.ps')
    await writeFile(input, pdf)
    await writeFile(prologue, pdfxPrologue(version, title, profile, chosen.condition))
    const args = [
      '-dBATCH',
      '-dNOPAUSE',
      '-dQUIET',
      '-dSAFER',
      `--permit-file-read=${profile}`,
      `--permit-file-read=${dir}/`,
      `--permit-file-write=${dir}/`,
      '-sDEVICE=pdfwrite',
      `-dPDFX=${version === 'x4' ? 4 : 1}`,
      '-sColorConversionStrategy=CMYK',
      '-sProcessColorModel=DeviceCMYK',
      `-sOutputICCProfile=${profile}`,
      '-dPDFSETTINGS=/prepress',
      /* the exact inks are DeviceCMYK already: Ghostscript passes them through */
      `-sOutputFile=${output}`,
      prologue,
      input,
    ]
    await new Promise<void>((resolve, reject) => {
      execFile(
        env.GHOSTSCRIPT_PATH,
        args,
        { timeout: GHOSTSCRIPT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
        (error, _out, stderr) =>
          error
            ? reject(
                new Error(
                  `Ghostscript failed: ${String(stderr || error.message)
                    .trim()
                    .slice(0, 400)}`,
                ),
              )
            : resolve(),
      )
    })
    return await readFile(output)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/* ------------------------------------------------------------------ whole */

interface PrintedFrame {
  frame: Frame
  pdf: Uint8Array
  images: ImageCheck[]
  swatches: { name: string; cmyk: Cmyk }[]
}

async function printFrame(frame: Frame, options: PrintOptions): Promise<PrintedFrame> {
  const canvas = store.getCanvas(frame.canvasId)
  const resources = canvas ? resourcesOf(canvas) : { tokens: [], themes: [], components: [] }
  const mapped = printColorMap([...(canvas?.printColors ?? []), ...(options.printColors ?? [])])
  const document = atPrintSize(composeFrameHtml(frame.html ?? '', resources))
  const printed = await printFramePage(frame, { document, probe: lowResolutionImages })
  const used = new Set<string>()
  const pdf = await recolorPdf(printed.pdf, mapped, options.pureBlack, used)
  const swatches = [...used].map((name) => ({ name, cmyk: mapped.get(name)! }))
  return { frame, pdf, images: printed.probed ?? [], swatches }
}

/** An image as a warning names it: its file name, or "an embedded image" for a data: URL. */
function imageName(src: string): string {
  if (src.startsWith('data:')) return 'an embedded image'
  const path = src.split(/[?#]/)[0] ?? src
  return path.slice(path.lastIndexOf('/') + 1).slice(0, 80) || src.slice(0, 80)
}

function warningsFor(printed: PrintedFrame, paper: string | null): PrintWarning[] {
  const { frame } = printed
  const base = { frameId: frame.id, frameName: frame.name }
  const warnings: PrintWarning[] = []
  for (const image of printed.images) {
    warnings.push({
      ...base,
      kind: 'low-resolution',
      message: `An image prints at ${image.ppi} ppi (${MIN_IMAGE_PPI}+ looks sharp; 300 is ideal): ${imageName(image.src)}`,
    })
  }
  const used = new Set<string>()
  for (const swatch of printed.swatches) {
    const total = totalInk(swatch.cmyk)
    if (total <= MAX_TOTAL_INK || used.has(swatch.name)) continue
    used.add(swatch.name)
    warnings.push({
      ...base,
      kind: 'total-ink',
      message: `${swatch.name} uses ${Math.round(total)}% ink in total; most coated paper takes at most ${MAX_TOTAL_INK}% before it smears`,
    })
  }
  if (!paper) {
    warnings.push({
      ...base,
      kind: 'no-paper-size',
      message: 'The frame is not a standard paper size plus the bleed, so it prints at its own size',
    })
  }
  return warnings
}

/** Frames as one print-ready PDF/X: a page per frame, in the order given. */
export async function renderPrintPdf(
  frames: readonly Frame[],
  options: PrintOptions,
  title: string,
): Promise<PrintResult> {
  if (!frames.length) throw new Error('No frames to export')
  if (frames.length > MAX_PDF_FRAMES) throw new Error(`A PDF holds at most ${MAX_PDF_FRAMES} frames`)
  const bleed = 2 * bleedPx(options.bleedMm)
  for (const frame of frames) {
    if (pageSizeFor(frame).scale !== 1)
      throw new PrintFrameSizeError(`“${frame.name}” exceeds the maximum print size. Reduce the frame dimensions.`)
    if (frame.width <= bleed || frame.height <= bleed)
      throw new PrintFrameSizeError(
        `“${frame.name}” is too small for the selected bleed. Reduce the bleed or enlarge the frame.`,
      )
  }
  if (!pdfRendererAvailable()) throw new PdfRendererUnavailableError()
  if (!printExportAvailable()) throw new PrintUnavailableError()
  const snapshots = frames.map((frame) => ({ ...frame }))
  const printed = await mapLimited(snapshots, PDF_RENDER_CONCURRENCY, (frame) => printFrame(frame, options))
  const merged = await PDFDocument.create({ updateMetadata: false })
  const bleedPt = options.bleedMm * PT_PER_MM
  const slug = options.cropMarks ? Math.max(bleedPt, 3 * PT_PER_MM) + (MARK_LENGTH_MM + 2) * PT_PER_MM - bleedPt : 0
  const warnings: PrintWarning[] = []
  for (const item of printed) {
    const [embedded] = await merged.embedPdf(item.pdf, [0])
    if (!embedded) continue
    const media = { width: embedded.width, height: embedded.height }
    const { trim, paper } = trimBox(media.height, item.frame, options.bleedMm)
    const page = merged.addPage([media.width + 2 * slug, media.height + 2 * slug])
    page.drawPage(embedded, { x: slug, y: slug })
    const placed = { ...trim, x: trim.x + slug, y: trim.y + slug }
    setBox(page, 'TrimBox', placed)
    setBox(page, 'BleedBox', {
      x: Math.max(slug, placed.x - bleedPt),
      y: Math.max(slug, placed.y - bleedPt),
      width: Math.min(media.width, placed.width + 2 * bleedPt),
      height: Math.min(media.height, placed.height + 2 * bleedPt),
    })
    if (options.cropMarks) drawCropMarks(page, placed, bleedPt)
    warnings.push(...warningsFor(item, paper))
  }
  merged.setTitle(title)
  merged.setProducer('Doop')
  merged.setCreator('Doop')
  const profile = printProfile(options.profile)
  if (!profile) throw new PrintUnavailableError()
  const pdf = await toPdfx(await merged.save(), options.pdfx, title, profile)
  return { pdf, warnings, profile: profile.name }
}

/** Print options from a query or a tool call; out-of-range values fall back to the defaults. */
export function parsePrintOptions(raw: {
  bleed?: unknown
  marks?: unknown
  pdfx?: unknown
  pureBlack?: unknown
  profile?: unknown
  printColors?: unknown
}): PrintOptions {
  const colors = raw.printColors === undefined ? [] : parsePrintColors(raw.printColors)
  const bleed = Number(raw.bleed)
  const flag = (value: unknown, fallback: boolean) =>
    value === undefined ? fallback : value === true || value === '1' || value === 'true'
  return {
    bleedMm: Number.isFinite(bleed) && bleed >= 0 && bleed <= 10 ? bleed : DEFAULT_PRINT_OPTIONS.bleedMm,
    cropMarks: flag(raw.marks, DEFAULT_PRINT_OPTIONS.cropMarks),
    pdfx: raw.pdfx === 'x1a' ? 'x1a' : 'x4',
    pureBlack: flag(raw.pureBlack, DEFAULT_PRINT_OPTIONS.pureBlack),
    ...(typeof raw.profile === 'string' && raw.profile ? { profile: raw.profile } : {}),
    ...(typeof colors !== 'string' && colors.length ? { printColors: colors } : {}),
  }
}
