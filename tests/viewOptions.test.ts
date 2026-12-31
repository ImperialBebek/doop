// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_VIEW_OPTIONS, parseZoomPercent, readViewOptions, writeViewOptions } from '../src/lib/viewOptions'

describe('readViewOptions / writeViewOptions', () => {
  afterEach(() => localStorage.clear())

  it('starts with snapping enabled even when the saved preferences predate it', () => {
    expect(readViewOptions()).toEqual(DEFAULT_VIEW_OPTIONS)
    localStorage.setItem('doop:view-options', '{"pixelGrid":false}')
    expect(readViewOptions()).toMatchObject({ canvasSnapping: true, pixelGrid: false })
  })

  it('round-trips a choice', () => {
    const options = { canvasSnapping: false, pixelGrid: false, cursors: true, comments: false, printGuides: false }
    writeViewOptions(options)
    expect(readViewOptions()).toEqual(options)
  })

  it('falls back field by field on a damaged value', () => {
    localStorage.setItem('doop:view-options', '{"cursors":false,"comments":"no"}')
    expect(readViewOptions()).toEqual({ ...DEFAULT_VIEW_OPTIONS, cursors: false })
    localStorage.setItem('doop:view-options', 'not json')
    expect(readViewOptions()).toEqual(DEFAULT_VIEW_OPTIONS)
  })
})

describe('parseZoomPercent', () => {
  it('reads a percentage with or without the sign', () => {
    expect(parseZoomPercent('150')).toBe(1.5)
    expect(parseZoomPercent(' 50 % ')).toBe(0.5)
    expect(parseZoomPercent('12.5%')).toBe(0.125)
  })

  it('refuses anything else', () => {
    for (const text of ['', '%', 'abc', '0', '-50', '1e3', '50%%']) expect(parseZoomPercent(text)).toBeNull()
  })
})
