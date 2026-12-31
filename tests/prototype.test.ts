// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import type { Canvas, Frame } from '../shared/types'
import {
  defaultOverlay,
  flowStartFrame,
  overlaySettings,
  interactionAttributes,
  parseInteractions,
  prototypeLinks,
  scanInteractions,
  sectionAction,
  remapFrameTargets,
  remapStoredTargets,
  type Interaction,
} from '../shared/prototype'
import {
  historyStep,
  sideButtonMove,
  overlayPlacement,
  protoHistoryState,
  readProtoHistory,
  sanitizeInteraction,
  sanitizeRect,
  screenLayout,
  transitionFrames,
  pagerPlace,
} from '../src/lib/prototypePlayer'
import { elementInteractions, withElementInteractions } from '../src/lib/prototype'

const click = (action: string, extra: Partial<Interaction> = {}): Interaction => ({
  ...parseInteractions({ on: 'click', action })[0]!,
  ...extra,
})

describe('parseInteractions', () => {
  it('round-trips page-scoped section links, including a page ID with separators, through both attribute forms and the sandbox', () => {
    const section = { pageId: "canvas:page / John's", sectionId: 'nested' }
    const action = sectionAction(section)
    expect(action).toBe('section:canvas:page%20%2F%20John%27s/nested')
    const i = click(action)
    expect(i).toMatchObject({ action: 'navigate', section })
    expect(sanitizeInteraction(i)).toEqual(i)
    const html = withElementInteractions('<button>go</button>', 'button', [i, click('navigate:abc')])!
    expect(elementInteractions(html, 'button')).toEqual([i, click('navigate:abc')])
    const copy = remapFrameTargets(html, new Map([['abc', 'xyz']]), {
      fromPageId: section.pageId,
      toPageId: 'new:page',
      ids: new Map([['nested', 'copy']]),
    })
    expect(elementInteractions(copy, 'button')).toEqual([click('section:new:page/copy'), click('navigate:xyz')])
    expect(sanitizeInteraction({ ...i, target: 'abc' })).toBeNull()
    expect(sanitizeInteraction({ ...i, section: {} })).toBeNull()
    expect(sanitizeInteraction({ ...i, action: 'overlay' })).toBeNull()
    for (const bad of [
      'section:p/nested/extra',
      'section:p%/bad',
      'section:/missing',
      'section:p/',
      'section:p/../x',
    ]) {
      expect(parseInteractions({ on: 'click', action: bad })).toEqual([])
    }
  })

  it('reads the single-attribute form with defaults', () => {
    expect(parseInteractions({ on: 'click', action: 'navigate:abc' })).toEqual([
      { trigger: 'click', action: 'navigate', target: 'abc', transition: 'instant', duration: 300 },
    ])
    expect(
      parseInteractions({ on: 'hover', action: 'overlay:menu-1', transition: 'dissolve', duration: '120' }),
    ).toEqual([
      {
        trigger: 'hover',
        action: 'overlay',
        target: 'menu-1',
        transition: 'dissolve',
        duration: 120,
        overlay: { position: 'center', offset: { x: 0, y: 0 }, closeOutside: true, backdrop: true },
      },
    ])
  })

  it('reads delay and key triggers', () => {
    expect(parseInteractions({ on: 'delay:1500', action: 'back' })[0]).toMatchObject({ trigger: 'delay', delay: 1500 })
    expect(parseInteractions({ on: 'key:ArrowRight', action: 'navigate:n2' })[0]).toMatchObject({
      trigger: 'key',
      key: 'ArrowRight',
    })
    expect(parseInteractions({ on: 'key:Space', action: 'back' })[0]).toMatchObject({ key: ' ' })
    expect(parseInteractions({ on: 'press', action: 'close-overlay' })[0]).toMatchObject({
      trigger: 'press',
      action: 'close-overlay',
    })
  })

  it('reads the JSON form after the single form', () => {
    const list = parseInteractions({
      on: 'click',
      action: 'navigate:a',
      interactions: JSON.stringify([
        { on: 'key:Escape', action: 'back' },
        { on: 'delay:200', action: 'scroll-to:#pricing', transition: 'slide-left', duration: 50 },
      ]),
    })
    expect(list.map((i) => [i.trigger, i.action, i.target])).toEqual([
      ['click', 'navigate', 'a'],
      ['key', 'back', undefined],
      ['delay', 'scroll-to', '#pricing'],
    ])
    expect(list[2]).toMatchObject({ transition: 'slide-left', duration: 50 })
  })

  it('ignores invalid entries and values', () => {
    expect(parseInteractions({ on: 'dblclick', action: 'back' })).toEqual([])
    expect(parseInteractions({ on: 'click', action: 'teleport:x' })).toEqual([])
    expect(parseInteractions({ on: 'click', action: 'navigate:' })).toEqual([])
    expect(parseInteractions({ on: 'click', action: 'navigate:bad id!' })).toEqual([])
    expect(parseInteractions({ on: 'click' })).toEqual([])
    expect(parseInteractions({ interactions: 'not json' })).toEqual([])
    expect(
      parseInteractions({ interactions: '[1, null, {"on":"click"}, {"on":"click","action":"back"}]' }),
    ).toHaveLength(1)
    /* an unknown transition or a bad duration falls back to the defaults */
    expect(parseInteractions({ on: 'click', action: 'back', transition: 'spin', duration: '-5' })[0]).toMatchObject({
      transition: 'instant',
      duration: 300,
    })
    expect(parseInteractions({ on: 'click', action: 'back', duration: '999999' })[0]!.duration).toBe(5000)
  })

  it('allows only http and https links', () => {
    expect(parseInteractions({ on: 'click', action: 'url:https://doop.design/docs' })[0]).toMatchObject({
      action: 'url',
      target: 'https://doop.design/docs',
    })
    expect(parseInteractions({ on: 'click', action: 'url:http://example.com' })).toHaveLength(1)
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com', 'file:///etc/passwd', 'nope'])
      expect(parseInteractions({ on: 'click', action: `url:${bad}` })).toEqual([])
  })
})

describe('interactionAttributes', () => {
  it('writes one interaction as single attributes and clears the JSON form', () => {
    expect(interactionAttributes([click('navigate:abc', { transition: 'dissolve' })])).toEqual({
      'data-doop-on': 'click',
      'data-doop-action': 'navigate:abc',
      'data-doop-transition': 'dissolve',
      'data-doop-duration': null,
      'data-doop-overlay-position': null,
      'data-doop-overlay-offset': null,
      'data-doop-overlay-close-outside': null,
      'data-doop-overlay-backdrop': null,
      'data-doop-interactions': null,
    })
  })

  it('writes several as JSON that parses back to the same list', () => {
    const list = [click('navigate:a'), { ...click('back'), trigger: 'key' as const, key: ' ' }]
    const attrs = interactionAttributes(list)
    expect(attrs['data-doop-on']).toBeNull()
    expect(parseInteractions({ interactions: attrs['data-doop-interactions'] })).toEqual(list)
  })

  it('clears every attribute for no interactions', () => {
    expect(Object.values(interactionAttributes([])).every((v) => v === null)).toBe(true)
    expect(Object.keys(interactionAttributes([]))).toHaveLength(9)
  })
})

describe('overlay settings', () => {
  const overlay = (attrs: Record<string, string>) =>
    parseInteractions({ on: 'click', action: 'overlay:menu', ...attrs })[0]!.overlay

  it('defaults to a centred overlay over a scrim that a click outside closes', () => {
    expect(overlay({})).toEqual({ position: 'center', offset: { x: 0, y: 0 }, closeOutside: true, backdrop: true })
    /* only overlays carry settings */
    expect(parseInteractions({ on: 'click', action: 'navigate:a', position: 'anchor' })[0]!.overlay).toBeUndefined()
  })

  it('reads an anchored dropdown: no backdrop by default, the offset kept', () => {
    expect(overlay({ position: 'anchor', offset: '0, 48' })).toEqual({
      position: 'anchor',
      offset: { x: 0, y: 48 },
      closeOutside: true,
      backdrop: false,
    })
    expect(overlay({ position: 'bottom-right', closeOutside: 'false', backdrop: '' })).toMatchObject({
      position: 'bottom-right',
      closeOutside: false,
      backdrop: true,
    })
  })

  it('falls back to the defaults for invalid values', () => {
    expect(overlay({ position: 'middle', offset: '1,2', closeOutside: 'maybe', backdrop: 'yes' })).toEqual({
      position: 'center',
      offset: { x: 0, y: 0 },
      closeOutside: true,
      backdrop: true,
    })
    expect(overlay({ position: 'anchor', offset: 'a,b' })!.offset).toEqual({ x: 0, y: 0 })
    expect(overlay({ position: 'anchor', offset: '1,2,3' })!.offset).toEqual({ x: 0, y: 0 })
    expect(overlay({ position: 'anchor', offset: '-99999,4.6' })!.offset).toEqual({ x: -10000, y: 5 })
  })

  it('reads the JSON keys, booleans and an offset pair', () => {
    const [a, b] = parseInteractions({
      interactions: JSON.stringify([
        { on: 'click', action: 'overlay:m', position: 'anchor', offset: [4, 40], closeOutside: false },
        { on: 'key:k', action: 'swap-overlay:n', position: 'top-center', backdrop: true, offset: { x: 1, y: 1 } },
      ]),
    })
    expect(a!.overlay).toEqual({ position: 'anchor', offset: { x: 4, y: 40 }, closeOutside: false, backdrop: false })
    expect(b).toMatchObject({ action: 'swap-overlay', target: 'n' })
    expect(b!.overlay).toEqual({ position: 'top-center', offset: { x: 0, y: 0 }, closeOutside: true, backdrop: true })
  })

  it('writes only the settings that differ from the defaults, and round-trips', () => {
    const dropdown = parseInteractions({ on: 'click', action: 'overlay:menu', position: 'anchor', offset: '0,48' })
    expect(interactionAttributes(dropdown)).toMatchObject({
      'data-doop-overlay-position': 'anchor',
      'data-doop-overlay-offset': '0,48',
      'data-doop-overlay-close-outside': null,
      'data-doop-overlay-backdrop': null,
    })
    const centred = parseInteractions({ on: 'click', action: 'overlay:menu' })
    const attrs = interactionAttributes(centred)
    expect(Object.keys(attrs).filter((k) => k.includes('overlay') && attrs[k] !== null)).toEqual([])
    const modal = parseInteractions({
      on: 'click',
      action: 'overlay:menu',
      position: 'center',
      closeOutside: 'false',
      backdrop: 'false',
    })
    expect(interactionAttributes(modal)).toMatchObject({
      'data-doop-overlay-position': null,
      'data-doop-overlay-close-outside': 'false',
      'data-doop-overlay-backdrop': 'false',
    })
    const anchorWithBackdrop = parseInteractions({
      on: 'click',
      action: 'overlay:m',
      position: 'anchor',
      backdrop: 'true',
    })
    expect(interactionAttributes(anchorWithBackdrop)['data-doop-overlay-backdrop']).toBe('true')

    const list = [...dropdown, ...modal, ...anchorWithBackdrop, click('swap-overlay:x')]
    const json = interactionAttributes(list)['data-doop-interactions']!
    expect(JSON.parse(json)).toEqual([
      { on: 'click', action: 'overlay:menu', position: 'anchor', offset: '0,48' },
      { on: 'click', action: 'overlay:menu', closeOutside: false, backdrop: false },
      { on: 'click', action: 'overlay:m', position: 'anchor', backdrop: true },
      { on: 'click', action: 'swap-overlay:x' },
    ])
    expect(parseInteractions({ interactions: json })).toEqual(list)
  })

  it('fills in the defaults for an overlay built without settings', () => {
    const bare: Interaction = { trigger: 'click', action: 'overlay', target: 'm', transition: 'instant', duration: 300 }
    expect(interactionAttributes([bare])['data-doop-action']).toBe('overlay:m')
    expect(overlaySettings(bare)).toEqual(defaultOverlay())
  })

  it('places overlays by position against the screen, or at the anchor', () => {
    const base = { left: 100, top: 50, width: 400, height: 300 }
    const size = { width: 100, height: 60 }
    expect(overlayPlacement('center', base, 1, size, undefined)).toBeNull()
    expect(overlayPlacement('top-left', base, 1, size, undefined)).toEqual({ left: 100, top: 50 })
    expect(overlayPlacement('top-center', base, 1, size, undefined)).toEqual({ left: 250, top: 50 })
    expect(overlayPlacement('bottom-right', base, 1, size, undefined)).toEqual({ left: 400, top: 290 })
    /* the anchor is in the base screen's design px, scaled with it */
    expect(overlayPlacement('anchor', base, 0.5, size, { x: 20, y: 600 })).toEqual({ left: 110, top: 350 })
    expect(overlayPlacement('anchor', base, 1, size, undefined)).toBeNull()
  })
})

describe('scanInteractions', () => {
  it('recognises mixed-case attributes and decodes only the values an interaction uses', () => {
    expect(scanInteractions('<div title="&amp;">Nothing to do</div>')).toEqual([])
    const found = scanInteractions(`
      <p title="> &lt;button DATA-DOOP-ACTION=back>">ignored</p>
      <BUTTON ID="a&amp;b" DATA-DOOP-ON="cl&#105;ck" DATA-DOOP-ACTION="ba&#99;k">fallback</BUTTON>
      <i class="menu&#45;item other" DATA-DOOP-INTERACTIONS='[{"on":"click","action":"back"}]'></i>
    `)
    expect(found.map((el) => el.label)).toEqual(['#a&b', '.menu-item'])
    expect(found.map((el) => el.interactions[0]?.action)).toEqual(['back', 'back'])
  })

  it('finds interactive elements in raw HTML, decoding entities and skipping scripts', () => {
    const html = `<!doctype html><body>
      <button id="go" data-doop-on="click" data-doop-action="navigate:f2">Go</button>
      <a class="cta big" data-doop-interactions="[{&quot;on&quot;:&quot;hover&quot;,&quot;action&quot;:&quot;overlay:f3&quot;}]">Menu &gt;</a>
      <div data-doop-on='key:Escape' data-doop-action=back>x</div>
      <script>const s = '<p data-doop-on="click" data-doop-action="back">'</script>
      <p data-doop-on="click" data-doop-action="url:javascript:alert(1)">bad</p>
    </body>`
    const found = scanInteractions(html)
    expect(found.map((f) => f.label)).toEqual(['#go', '"Menu >"', '"x"', '"bad"'])
    expect(found[1]!.interactions[0]).toMatchObject({ trigger: 'hover', action: 'overlay', target: 'f3' })
    expect(found[2]!.interactions[0]).toMatchObject({ trigger: 'key', key: 'Escape', action: 'back' })
    expect(found[3]!.interactions).toEqual([])
  })

  it('skips script and style bodies whatever the letter case of their tags', () => {
    const html = `<body>
      <SCRIPT type="text/x-template"><button data-doop-on="click" data-doop-action="back">in a script</button></script>
      <Style>/* <a data-doop-on="click" data-doop-action="back"> */</STYLE>
      <script-host data-doop-on="click" data-doop-action="back">custom</script-host>
      <BUTTON ID="real" data-doop-on="click" data-doop-action="back">Real</BUTTON>
    </body>`
    expect(scanInteractions(html).map((f) => f.label)).toEqual(['"custom"', '#real'])
  })
})

const frame = (id: string, x: number, y: number, html = '<p>hi</p>', pageId = 'p1'): Frame => ({
  id,
  canvasId: 'c',
  pageId,
  name: id.toUpperCase(),
  x,
  y,
  width: 100,
  height: 100,
  html,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Test',
})

describe('flows and targets', () => {
  const canvas: Canvas = {
    id: 'c',
    name: 'C',
    pages: [{ id: 'p1', name: 'One' }],
    frames: [
      frame('b', 200, 0, '<button data-doop-on="click" data-doop-action="navigate:a">A</button>'),
      frame('a', 0, 0, '<i data-doop-on="click" data-doop-action="overlay:gone">?</i>'),
    ],
    createdAt: 0,
    updatedAt: 0,
  }

  it('starts on the explicit start frame, else the top-left frame', () => {
    expect(flowStartFrame(canvas, 'p1')?.id).toBe('a')
    expect(flowStartFrame({ ...canvas, pages: [{ id: 'p1', name: 'One', startFrameId: 'b' }] }, 'p1')?.id).toBe('b')
    /* a start frame that was deleted falls back */
    expect(flowStartFrame({ ...canvas, pages: [{ id: 'p1', name: 'One', startFrameId: 'zz' }] }, 'p1')?.id).toBe('a')
  })

  it('flags a swap-overlay whose target frame does not exist', () => {
    const swap = frame('s', 0, 300, '<i data-doop-on="click" data-doop-action="swap-overlay:nope">x</i>')
    const links = prototypeLinks({ ...canvas, frames: [...canvas.frames, swap] })
    expect(links.find((l) => l.fromFrameId === 's')!.problem).toContain('nope')
  })

  it('flags interactions whose target frame does not exist', () => {
    const links = prototypeLinks(canvas)
    expect(links).toHaveLength(2)
    expect(links[0]).toMatchObject({ fromFrameId: 'b', element: '"A"' })
    expect(links[0]!.problem).toBeUndefined()
    expect(links[1]!.problem).toContain('gone')
  })
})

describe('editor writes', () => {
  const html = '<!doctype html><html><head></head><body><button>Go</button></body></html>'
  const selector = 'body > button:nth-of-type(1)'

  it('round-trips an element’s interactions through the frame HTML', () => {
    const one = withElementInteractions(html, selector, [click('navigate:f2')])!
    expect(one).toContain('data-doop-on="click"')
    expect(one).toContain('data-doop-action="navigate:f2"')
    expect(elementInteractions(one, selector)).toEqual([click('navigate:f2')])

    const two = withElementInteractions(one, selector, [click('navigate:f2'), click('back')])!
    expect(two).not.toContain('data-doop-on=')
    expect(elementInteractions(two, selector)).toHaveLength(2)

    const none = withElementInteractions(two, selector, [])!
    expect(none).not.toContain('data-doop')
    expect(withElementInteractions(html, 'body > nav', [])).toBeNull()
  })
})

describe('player helpers', () => {
  it('re-validates interactions posted from the sandbox', () => {
    expect(sanitizeInteraction(click('navigate:f2'))).toEqual(click('navigate:f2'))
    const dropdown = parseInteractions({ on: 'click', action: 'swap-overlay:m', position: 'anchor', offset: '3,40' })[0]
    expect(sanitizeInteraction(dropdown)).toEqual(dropdown)
    expect(
      sanitizeInteraction({
        ...dropdown,
        overlay: { position: 'nowhere', offset: { x: 'evil' }, closeOutside: 'no', backdrop: 1 },
      })!.overlay,
    ).toEqual(defaultOverlay())
    expect(sanitizeRect({ x: 1, y: 2, width: 3, height: 4 })).toEqual({ x: 1, y: 2, width: 3, height: 4 })
    expect(sanitizeRect({ x: 1, y: 2, width: 3, height: NaN })).toBeNull()
    expect(sanitizeRect('1,2')).toBeNull()
    expect(sanitizeInteraction({ trigger: 'click', action: 'url', target: 'javascript:alert(1)' })).toBeNull()
    expect(sanitizeInteraction({ trigger: 'click', action: 'navigate', target: '../../x' })).toBeNull()
    expect(sanitizeInteraction('navigate:f2')).toBeNull()
  })

  it('plays Back as the arriving transition reversed', () => {
    const forward = transitionFrames('slide-left', false)
    expect(forward.incoming[0]).toEqual({ transform: 'translate(100%, 0%)' })
    expect(forward.outgoingOnTop).toBe(false)
    const back = transitionFrames('slide-left', true)
    expect(back.outgoing.at(-1)).toEqual({ transform: 'translate(100%, 0%)' })
    expect(back.outgoingOnTop).toBe(true)
    const push = transitionFrames('push-right', false)
    expect(push.outgoing.at(-1)).toEqual({ transform: 'translate(100%, 0%)' })
    expect(transitionFrames('instant', false).incoming).toEqual([])
  })

  it('tells repeated screens in the browser history apart by depth', () => {
    const stack = [
      { frameId: 'a', depth: 0 },
      { frameId: 'b', depth: 1 },
      { frameId: 'a', depth: 2 },
    ]
    expect(historyStep(stack, { frameId: 'a', depth: 2 })).toBe('none')
    expect(historyStep(stack, { frameId: 'b', depth: 1 })).toBe('back')
    /* Forward onto a screen seen earlier is a step forward, not a Back */
    expect(historyStep(stack.slice(0, 2), { frameId: 'a', depth: 2 })).toBe('jump')
    expect(historyStep(stack.slice(0, 1), { frameId: 'b', depth: 1 })).toBe('jump')
    expect(historyStep(stack, { frameId: 'a', depth: 0 })).toBe('jump')
  })

  it("gives a mouse's side buttons to the prototype, and to the history only where it is the prototype's", () => {
    const presenting = { depth: 0, overlay: false, history: false, shell: false }
    expect(sideButtonMove('back', presenting)).toBe('back')
    expect(sideButtonMove('forward', presenting)).toBe('none')
    expect(sideButtonMove('back', { ...presenting, shell: true })).toBe('back')

    const page = { depth: 2, overlay: false, history: true, shell: false }
    expect(sideButtonMove('forward', page)).toBe('history-forward')
    expect(sideButtonMove('back', page)).toBe('history-back')
    /* an overlay is no history entry */
    expect(sideButtonMove('back', { ...page, overlay: true })).toBe('back')
    /* Restart leaves one screen on the stack at its depth: the entries behind it are still there */
    expect(sideButtonMove('back', { ...page, shell: true })).toBe('history-back')
    /* the first screen: a browser leaves, the desktop app would switch tabs */
    expect(sideButtonMove('back', { ...page, depth: 0 })).toBe('history-back')
    expect(sideButtonMove('back', { ...page, depth: 0, shell: true })).toBe('none')
  })

  it('reads back only the history entries the player wrote', () => {
    expect(readProtoHistory(protoHistoryState('a', 0))).toEqual({ frameId: 'a', depth: 0 })
    expect(readProtoHistory(null)).toBeNull()
    expect(readProtoHistory({ doopProto: true })).toBeNull()
    expect(readProtoHistory({ doopProto: true, frameId: 'a', depth: -1 })).toBeNull()
  })

  it('sizes a screen by the picked scaling', () => {
    const frame = { width: 400, height: 300 }
    const viewport = { w: 800, h: 300 }
    expect(screenLayout(frame, viewport, 'actual')).toEqual({ width: 400, height: 300, scale: 1, scrolls: true })
    expect(screenLayout(frame, viewport, 'responsive')).toEqual({ width: 800, height: 300, scale: 1, scrolls: true })
    expect(screenLayout(frame, viewport, 'fit-width')).toEqual({ width: 400, height: 300, scale: 2, scrolls: true })
    expect(screenLayout(frame, viewport, 'fit')).toEqual({ width: 400, height: 300, scale: 1, scrolls: false })
    expect(screenLayout(frame, viewport, 'fill')).toEqual({ width: 400, height: 300, scale: 2, scrolls: false })
    expect(screenLayout({ width: 0, height: 300 }, viewport, 'fill').scale).toBe(1)
  })

  it('fits a screen smaller than the player at its design size, never larger', () => {
    const phone = { width: 375, height: 812 }
    const monitor = { w: 2560, h: 1300 }
    expect(screenLayout(phone, monitor, 'fit')).toEqual({ width: 375, height: 812, scale: 1, scrolls: false })
    /* Fit width still fills the width, as Figma's does */
    expect(screenLayout(phone, monitor, 'fit-width').scale).toBeCloseTo(2560 / 375)
  })

  it('shrinks a screen larger than the player to fit it whole', () => {
    const desktop = { width: 1440, height: 1024 }
    expect(screenLayout(desktop, { w: 720, h: 1024 }, 'fit').scale).toBe(0.5)
    expect(screenLayout(desktop, { w: 1440, h: 800 }, 'fit')).toEqual({ ...desktop, scale: 800 / 1024, scrolls: false })
  })

  it('fits a long page to the width under Auto and scrolls it, never enlarged', () => {
    const window = { w: 1440, h: 800 }
    /* a landing page: whole, it would shrink to an eighth */
    expect(screenLayout({ width: 1280, height: 6385 }, window, 'auto')).toEqual({
      width: 1280,
      height: 6385,
      scale: 1,
      scrolls: true,
    })
    /* a phone page: 1 / 19 whole, at its design width it scrolls */
    expect(screenLayout({ width: 390, height: 14938 }, window, 'auto')).toMatchObject({ scale: 1, scrolls: true })
    /* wider than the window: shrunk to the width the scrollbar leaves */
    expect(screenLayout({ width: 1280, height: 6385 }, { w: 1000, h: 800 }, 'auto', 15)).toMatchObject({
      scale: 985 / 1280,
      scrolls: true,
    })
    expect(screenLayout({ width: 1280, height: 6385 }, window, 'fit')).toMatchObject({
      scale: 800 / 6385,
      scrolls: false,
    })
  })

  it('scrolls portrait desktop frames in Auto without enlarging them', () => {
    const stage = { w: 1568, h: 772 }
    for (const frame of [
      { width: 1024, height: 1025 },
      { width: 1440, height: 1800 },
      { width: 1440, height: 3180 },
    ]) {
      expect(screenLayout(frame, stage, 'auto')).toEqual({ ...frame, scale: 1, scrolls: true })
    }
  })

  it('keeps ordinary screens whole in Auto even when the viewport gets shorter', () => {
    for (const frame of [
      { width: 390, height: 844 },
      { width: 360, height: 800 },
      { width: 1023, height: 1800 },
      { width: 1024, height: 1024 },
      { width: 1440, height: 1024 },
    ]) {
      for (const h of [512, 632, 633, 800]) {
        const stage = { w: 1440, h }
        expect(screenLayout(frame, stage, 'auto')).toEqual(screenLayout(frame, stage, 'fit'))
      }
    }
    expect(screenLayout({ width: 300, height: 900 }, { w: 600, h: 1000 }, 'auto')).toMatchObject({
      scale: 1,
      scrolls: false,
    })
  })
})

describe('remapFrameTargets', () => {
  const ids = new Map([['old', 'new']])

  it('rewrites frame targets in both interaction attribute forms', () => {
    const json = JSON.stringify([{ on: 'click', action: 'overlay:old' }]).replaceAll('"', '&quot;')
    const html = `<a data-doop-on="click" data-doop-action="navigate:old">Go</a><b data-doop-interactions="${json}"></b><i data-doop-action='navigate:other'></i><u data-doop-action="swap-overlay:old"></u>`
    const out = remapFrameTargets(html, ids)
    expect(out).toContain('data-doop-action="navigate:new"')
    expect(out).toContain('data-doop-action="swap-overlay:new"')
    expect(out).toContain('overlay:new')
    expect(out).toContain("data-doop-action='navigate:other'")
    expect(out).not.toContain(':old')
  })

  it('leaves text, URLs and longer ids alone', () => {
    const html =
      '<p>Use navigate:old to link</p><a href="https://x.test/?q=overlay:old">x</a><a data-doop-action="navigate:old-two"></a>'
    expect(remapFrameTargets(html, ids)).toBe(html)
  })
})

describe('remapStoredTargets', () => {
  const ids = new Map([['old', 'new']])

  it('rewrites the links an instance keeps in its props, overrides and slots, as a reference or written out', () => {
    const json = JSON.stringify({ name: { html: '<a data-doop-action="navigate:old">Go > on</a>' } })
    const kept = json.replaceAll('"', '&quot;')
    for (const html of [
      `<doop-use component="Card" goto="navigate:old" overrides="${kept}"></doop-use>`,
      `<b data-doop-instance="c1" data-doop-props="${kept}" data-doop-overrides='${kept}'>x</b>`,
      '<a data-doop-action="navigate:old">Go</a>',
    ])
      expect(remapStoredTargets(html, ids)).toBe(html.replaceAll(':old', ':new'))
  })

  it('leaves text, URLs and longer ids alone', () => {
    const html =
      '<p>Use navigate:old to link</p><a href="https://x.test/?q=overlay:old">x</a><doop-use component="Card" goto="navigate:old-two">overlay:old</doop-use>'
    expect(remapStoredTargets(html, ids)).toBe(html)
  })
})

describe('pagerPlace', () => {
  const at = (id: string, x: number, y: number, extra: Partial<Frame> = {}): Frame => ({
    id,
    canvasId: 'c',
    pageId: 'p1',
    name: id,
    x,
    y,
    width: 100,
    height: 100,
    html: '<p>x</p>',
    createdAt: 0,
    updatedAt: 0,
    updatedBy: 'Test',
    ...extra,
  })
  const canvas: Pick<Canvas, 'id' | 'pages' | 'frames'> = {
    id: 'c',
    pages: [
      { id: 'p1', name: 'Deck' },
      { id: 'p2', name: 'Other' },
    ],
    frames: [
      at('s3', 0, 300),
      at('s1', 0, 0),
      at('s2', 200, 0),
      at('hidden', 400, 0, { hidden: true }),
      at('elsewhere', 0, 0, { pageId: 'p2' }),
    ],
  }

  it("steps through the shown frame's page in reading order", () => {
    expect(pagerPlace(canvas, 's1')).toEqual({ index: 1, total: 3, prev: null, next: 's2' })
    expect(pagerPlace(canvas, 's2')).toEqual({ index: 2, total: 3, prev: 's1', next: 's3' })
    expect(pagerPlace(canvas, 's3')).toEqual({ index: 3, total: 3, prev: 's2', next: null })
  })

  it('shows nothing for a hidden frame or a page with one frame', () => {
    expect(pagerPlace(canvas, 'hidden')).toBeNull()
    expect(pagerPlace(canvas, 'elsewhere')).toBeNull()
  })
})
