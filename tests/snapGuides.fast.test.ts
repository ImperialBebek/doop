import { describe, expect, it } from 'vitest'
import { guideDelta, snapFrame, snapGuideAt, snapPointToGuides } from '../src/lib/snap'
import { printSnapGuides } from '../src/lib/printGuides'
import { frameOffset, isGuideId, ownGuide, placeGuides, sameGuide } from '../shared/guides'
import { pageRoutes } from '../shared/api/pages'
import type { CanvasGuide, Frame } from '../shared/types'

const guide = (axis: 'v' | 'h', at: number, id = `${axis}${at}`): CanvasGuide => ({ id, pageId: 'p', axis, at })
const frame = (x: number, y: number, width: number, height: number): Frame => ({
  id: `f${x}`,
  canvasId: 'c',
  name: 'F',
  x,
  y,
  width,
  height,
  html: '',
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'T',
})

describe('snapFrame with ruler guides', () => {
  it('pulls a moving frame edge onto a guide within the screen tolerance', () => {
    const moved = snapFrame('move', { x: 205, y: 0, width: 100, height: 100 }, [], 1, [guide('v', 200)])
    expect(moved.x).toBe(200)
    expect(moved.guides).toEqual([{ axis: 'v', at: 200, from: 0, to: 100 }])
  })

  it('snaps the far edge and the centre, too', () => {
    expect(snapFrame('move', { x: 96, y: 0, width: 100, height: 100 }, [], 1, [guide('v', 200)]).x).toBe(100)
    expect(snapFrame('move', { x: 0, y: 147, width: 100, height: 100 }, [], 1, [guide('h', 200)]).y).toBe(150)
  })

  it('scales the tolerance with the zoom', () => {
    /* 8 screen px: 16 world px at 50%, 4 at 200% */
    expect(snapFrame('move', { x: 212, y: 0, width: 100, height: 100 }, [], 0.5, [guide('v', 200)]).x).toBe(200)
    expect(snapFrame('move', { x: 206, y: 0, width: 100, height: 100 }, [], 2, [guide('v', 200)]).x).toBe(206)
  })

  it('takes whichever is closer, a guide or another frame', () => {
    const others = [frame(0, 500, 203, 50)]
    const near = snapFrame('move', { x: 205, y: 0, width: 100, height: 100 }, others, 1, [guide('v', 200)])
    expect(near.x).toBe(203)
    expect(near.guides[0]).toMatchObject({ axis: 'v', at: 203, from: 0, to: 550 })
  })

  it('snaps the right and bottom edges of a resize', () => {
    const resized = snapFrame('resize', { x: 0, y: 0, width: 296, height: 203 }, [], 1, [
      guide('v', 300),
      guide('h', 200),
    ])
    expect(resized).toMatchObject({ width: 300, height: 200 })
  })

  it('ignores guides of the other axis', () => {
    expect(snapFrame('move', { x: 205, y: 0, width: 100, height: 100 }, [], 1, [guide('h', 200)]).x).toBe(205)
  })
})

describe('guideDelta and snapPointToGuides', () => {
  const guides = [guide('v', 100), guide('v', 110), guide('h', -40)]
  it('moves a value onto the nearest guide in range', () => {
    expect(guideDelta(104, guides, 'v', 1)).toBe(-4)
    expect(guideDelta(106, guides, 'v', 1)).toBe(4)
    expect(guideDelta(140, guides, 'v', 1)).toBe(0)
  })

  it('snaps both coordinates of a point independently', () => {
    expect(snapPointToGuides({ x: 97, y: -45 }, guides, 1)).toEqual({ x: 100, y: -40 })
    expect(snapPointToGuides({ x: 50, y: -45 }, guides, 1)).toEqual({ x: 50, y: -40 })
  })
})

describe('a guide', () => {
  const sent = pageRoutes['PUT /api/canvases/:id/guides/:guideId'].body

  it('is saved with its position rounded', () => {
    expect(sent.parse({ pageId: 'p', axis: 'h', at: 10.123 })).toEqual({ pageId: 'p', axis: 'h', at: 10.12 })
  })

  it('is refused when it is malformed, and says why', () => {
    const refusal = (body: unknown) => sent.safeParse(body).error?.issues[0]?.message
    expect(refusal({ pageId: 'p', axis: 'x', at: 0 })).toBe("A guide's axis is 'v' or 'h'.")
    expect(refusal({ pageId: 'p', axis: 'v', at: Number.NaN })).toMatch(/^A guide sits within/)
    expect(refusal({ pageId: 'p', axis: 'v', at: 2e6 })).toMatch(/^A guide sits within/)
    expect(refusal({ axis: 'v', at: 0 })).toBe('page not found')
    expect([isGuideId('g1'), isGuideId('bad id!')]).toEqual([true, false])
  })

  it('compares guides by value', () => {
    expect(sameGuide(guide('v', 1), guide('v', 1))).toBe(true)
    expect(sameGuide(guide('v', 1), { ...guide('v', 1), at: 2 })).toBe(false)
    expect(sameGuide(null, undefined)).toBe(true)
    expect(sameGuide(null, guide('v', 1))).toBe(false)
  })
})

describe('print frame guides', () => {
  /* A4 plus 3 mm bleed: the trim 12 px in, the safe line at 24 px */
  const flyer = frame(100, 50, 818, 1147)

  it('puts the trim and safe lines on whole px in world space', () => {
    const at = (id: string) => printSnapGuides(flyer).find((g) => g.id === `print:${flyer.id}:${id}`)?.at
    expect(at('trim:left')).toBe(112)
    expect(at('trim:top')).toBe(62)
    expect(at('safe:right')).toBe(100 + 818 - 24)
    expect(at('safe:bottom')).toBe(50 + 1147 - 24)
  })

  it('pulls an element dragged near the safe line onto it', () => {
    const moved = snapFrame('move', { x: 126, y: 77, width: 200, height: 80 }, [], 1, printSnapGuides(flyer))
    expect({ x: moved.x, y: moved.y }).toEqual({ x: 124, y: 74 })
  })

  it('has none on a frame that is no paper size, or a turned one', () => {
    expect(printSnapGuides(frame(0, 0, 640, 360))).toEqual([])
    expect(printSnapGuides({ ...flyer, rotation: 10 })).toEqual([])
  })
})

describe('equal spacing while moving', () => {
  it('extends a column with mixed heights in either direction and respects zoom and axis locks', () => {
    const peers = [frame(0, 100, 80, 50), frame(0, 170, 80, 80)]
    const move = (y: number, zoom = 1, moveAxis?: 'x' | 'y') =>
      snapFrame('move', frame(0, y, 80, 40), peers, zoom, [], undefined, { peers, moveAxis })
    expect(move(275).y).toBe(270)
    expect(move(275).guides.filter((line) => line.spacing)).toMatchObject([
      { axis: 'v', from: 150, to: 170 },
      { axis: 'v', from: 250, to: 270 },
    ])
    expect(move(36).y).toBe(40)
    expect(move(275, 2).y).toBe(275)
    expect(move(275, 1, 'x').y).toBe(275)
  })

  it('chooses the closer ruler and ignores objects outside the spacing row', () => {
    const peers = [frame(0, 0, 80, 40), frame(200, 0, 80, 40)]
    const raw = frame(95, 0, 80, 40)
    const snap = snapFrame('move', raw, peers, 1, [guide('v', 97)], undefined, { peers })
    expect(snap.x).toBe(97)
    expect(snap.guides.some((g) => g.spacing)).toBe(false)
    const lone = snapFrame('move', { ...raw, y: 100 }, peers, 1, [], undefined, { peers })
    expect(lone.x).toBe(95)
  })
})

describe('frame guide placement', () => {
  const host = { id: 'f', x: 100, y: 200, width: 400, height: 300 }
  const turned = { ...host, rotation: 10 }
  const framed = (axis: 'v' | 'h', at: number, frameId = 'f', id = `${axis}${at}`): CanvasGuide => ({
    id,
    pageId: 'p',
    axis,
    at,
    frameId,
  })

  it('places frame guides in canvas px with the frame span and keeps canvas guides of the page', () => {
    const v = framed('v', 48)
    const h = framed('h', 10)
    const onPage = guide('v', 50)
    const otherPage: CanvasGuide = { id: 'other', pageId: 'q', axis: 'h', at: 25 }
    const otherPageFrame: CanvasGuide = { id: 'fOtherPage', pageId: 'q', axis: 'v', at: 20, frameId: 'f' }
    const dropped = [framed('v', 10, 'missing'), framed('v', 401), framed('v', -1)]

    expect(placeGuides([v, h, onPage, otherPage, otherPageFrame, ...dropped], 'p', [host])).toEqual([
      { guide: v, axis: 'v', at: 148, span: { from: 200, to: 500 } },
      { guide: h, axis: 'h', at: 210, span: { from: 100, to: 500 } },
      { guide: onPage, axis: 'v', at: 50, span: null },
      { guide: otherPageFrame, axis: 'v', at: 120, span: { from: 200, to: 500 } },
    ])
  })

  it('drops frame guides on a rotated frame or when no page matches a canvas guide', () => {
    expect(placeGuides([framed('v', 48), guide('v', 50)], null, [turned])).toEqual([])
    expect(placeGuides([framed('v', 48)], 'p', [turned])).toEqual([])
  })

  it('turns a canvas guide over an unrotated frame into a frame guide', () => {
    const g = guide('v', 148)
    expect(ownGuide(g, host)).toEqual({ ...g, at: 48, frameId: 'f' })
    expect(ownGuide(g, undefined)).toBe(g)
    expect(ownGuide(g, turned)).toBe(g)
    const outside = guide('v', 99.5)
    expect(ownGuide(outside, host)).toBe(outside)
    expect(ownGuide(outside, host).frameId).toBeUndefined()
  })

  it('keeps a guide snapped to a fractional frame edge as a frame guide', () => {
    const frac = { id: 'f', x: 100.4, y: 200.6, width: 300.3, height: 150.7 }
    const left = ownGuide(guide('v', 100.4), frac)
    const right = ownGuide(guide('v', 400.7), frac)
    expect(left).toEqual({ id: 'v100.4', pageId: 'p', axis: 'v', at: 0, frameId: 'f' })
    expect(right).toEqual({ id: 'v400.7', pageId: 'p', axis: 'v', at: 300.3, frameId: 'f' })
    expect(placeGuides([left, right], 'p', [frac])).toEqual([
      { guide: left, axis: 'v', at: 100.4, span: { from: 200.6, to: 200.6 + 150.7 } },
      { guide: right, axis: 'v', at: 400.7, span: { from: 200.6, to: 200.6 + 150.7 } },
    ])

    const frac3 = { id: 'f3', x: 100.444, y: 200.666, width: 300.336, height: 150.774 }
    const left3 = ownGuide(guide('v', 100.44), frac3)
    const right3 = ownGuide(guide('v', 400.78), frac3)
    expect(left3).toEqual({ id: 'v100.44', pageId: 'p', axis: 'v', at: 0, frameId: 'f3' })
    expect(right3).toEqual({ id: 'v400.78', pageId: 'p', axis: 'v', at: 300.34, frameId: 'f3' })
    expect(placeGuides([left3, right3], 'p', [frac3]).map((p) => p.guide.id)).toEqual(['v100.44', 'v400.78'])
  })

  it('computes frameOffset for canvas and frame guides', () => {
    expect(frameOffset(guide('v', 148), host)).toBe(48)
    expect(frameOffset(guide('v', 50), host)).toBeNull()
    expect(frameOffset(guide('v', 148), turned)).toBeNull()
    expect(frameOffset(framed('v', 48), host)).toBe(48)
    expect(frameOffset(framed('v', 48, 'other'), host)).toBeNull()
    expect(frameOffset(framed('v', 401), host)).toBeNull()
  })
})

describe('snapGuideAt', () => {
  const box = { x: 48, y: 0, width: 100, height: 20 }

  it('snaps to the nearest start, centre or end within tolerance', () => {
    expect(snapGuideAt(45, 'v', [box], 1)).toEqual({ at: 48, box })
    expect(snapGuideAt(96, 'v', [box], 1)).toEqual({ at: 98, box })
    expect(snapGuideAt(150, 'v', [box], 1)).toEqual({ at: 148, box })
    expect(snapGuideAt(30, 'v', [box], 1)).toEqual({ at: 30, box: null })
  })

  it('scales tolerance with zoom and snaps horizontal guides too', () => {
    expect(snapGuideAt(45, 'v', [box], 4)).toEqual({ at: 45, box: null })
    expect(snapGuideAt(8, 'h', [box], 1)).toEqual({ at: 10, box })
  })
})
