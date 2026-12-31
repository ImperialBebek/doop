import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { chooseSizing } from './imageSizing'
import { findBrowserPath } from '../server/render/screenshot'
import { elementRect, fixtureUrl, pagePerTest } from './browser'
import type { Frame } from '../shared/types'
import type { DesignToken } from '../shared/designTokens'

/** The fixture's harness, as this file uses it (other files declare their own view of it). */
interface FillHarness {
  seed: (frame: Frame) => void
  inspectFrame: () => void
  tokens: (tokens: DesignToken[]) => void
  undo: () => Promise<void>
}
declare const window: typeof globalThis.window & { elementPanelHarness: FillHarness }

const FILL = 'input[aria-label="Fill color"]'
const OPACITY = 'input[aria-label="Fill opacity"]'

/** The frame Inspector's Fill: the frame's own background, edited with the
 *  element panel's Fill section through the live frame. */
describe.skipIf(!findBrowserPath())('frame fill', () => {
  const pages = pagePerTest()
  let page: Page
  let saved: Frame
  let holdSave: Promise<void> | undefined

  async function open(html: string) {
    saved = {
      id: 'f',
      canvasId: 'c',
      name: 'Screen',
      x: 40,
      y: 60,
      width: 400,
      height: 300,
      createdAt: 0,
      updatedAt: 0,
      updatedBy: 'Tester',
      html,
    }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    const frame = await (await page.waitForSelector('iframe'))!.contentFrame()
    await frame.waitForSelector('#content')
    await page.evaluate(() => window.elementPanelHarness.inspectFrame())
    await page.waitForSelector(`${FILL}, [aria-label="Add fill"], [aria-label="Remove fill"]`)
    return frame
  }

  async function typeFill(value: string) {
    await page.click(FILL, { count: 3 })
    await page.keyboard.type(value)
    await page.keyboard.press('Enter')
  }

  beforeEach(async () => {
    holdSave = undefined
    page = await pages.open()
    page.setDefaultTimeout(5_000)
    await page.setViewport({ width: 1000, height: 800 })
    await page.setRequestInterception(true)
    page.on('request', async (request) => {
      if (new URL(request.url()).pathname === '/api/canvases/c/tokens' && request.method() === 'POST') {
        const { tokens }: { tokens: Pick<DesignToken, 'name' | 'type' | 'value'>[] } = JSON.parse(request.postData()!)
        await request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            results: tokens.map(({ name }) => ({ name, result: 'created' })),
            tokens,
          }),
        })
        return
      }
      if (new URL(request.url()).pathname === '/api/frames/f' && request.method() === 'PATCH') {
        saved = { ...saved, ...JSON.parse(request.postData()!) }
        await holdSave
        await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(saved) })
      } else await request.continue()
    })
    await page.goto(fixtureUrl('elementPanel.html'))
    await page.waitForFunction(() => 'elementPanelHarness' in window)
  }, 60_000)

  async function choose(label: string, name: string) {
    await page.click(`[role="combobox"][aria-label="${label}"]`)
    const option = await page.waitForSelector(`[role="option"] ::-p-text(${name})`)
    await option!.click()
    await page.waitForSelector('[role="listbox"]', { hidden: true })
  }

  async function channel(label: string, value: string) {
    const input = await page.waitForSelector(`input[aria-label="${label}"]`)
    await input!.click({ count: 3 })
    await page.keyboard.type(value)
    await page.keyboard.press('Enter')
  }

  it('creates and binds a token from the current picker value', async () => {
    const frame = await open('<body style="--accent:#336699;background-color:#336699"><div id="content"></div></body>')
    await page.evaluate(() =>
      window.elementPanelHarness.tokens([
        { name: '--brand', type: 'color', value: '#336699', order: 0, updatedAt: 0, updatedBy: 'Tester' },
      ]),
    )
    await page.click('[aria-label="Edit fill"]')
    await page.click('[aria-label="Create color token"]')
    expect(await page.$eval('[data-slot="popover-content"] h3', (el) => el.textContent)).toBe('Create color token')
    expect(await page.$eval('input[aria-label="Value"]', (el) => el.value)).toBe('#336699')
    await page.click('input[aria-label="Name"]', { count: 3 })
    await page.keyboard.type('accent')
    await page.click('input[aria-label="Value"]', { count: 3 })
    await page.keyboard.type('var(--brand)')
    await page.click('[data-slot="popover-content"] button[type="submit"]')
    await frame.waitForFunction(() => document.body.style.backgroundColor === 'var(--accent)')
    await expect.poll(() => saved.html).toContain('var(--accent)')
  })

  it('rotates a gradient, changes its blend and edits its CSS without replacing the base', async () => {
    const frame = await open(
      '<body style="--brand:red;background-image:linear-gradient(90deg,var(--brand),blue),linear-gradient(black,white);background-color:white"><div id="content"></div></body>',
    )
    await page.click('[aria-label="Edit fill"]')
    await page.click('[aria-label="Rotate 90° counterclockwise"]')
    await frame.waitForFunction(() =>
      getComputedStyle(document.body).backgroundImage.startsWith('linear-gradient(0deg'),
    )
    await page.click('[aria-label="Blend"]')
    await page.locator('::-p-aria(Multiply[role="menuitemradio"])').click()
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundBlendMode === 'multiply, normal')
    expect(await page.$('input[aria-label="Gradient CSS"]')).toBeNull()
    await page.click('[data-slot="collapsible-trigger"]::-p-text(Gradient CSS)')
    const input = 'input[aria-label="Gradient CSS"]'
    const gradient = () => page.$eval(input, (el) => el.value)
    async function typeGradient(value: string) {
      await page.focus(input)
      await page.$eval(input, (el) => el.select())
      await page.keyboard.type(value)
      expect(await gradient()).toBe(value)
    }
    const warning = '[role="alert"]::-p-text(Gradient not applied)'
    const pickerHeight = () => page.$eval(input, (el) => el.closest('[data-slot="popover-content"]')!.scrollHeight)
    const before = await gradient()
    for (const invalid of [
      'linear-gradient(red,)',
      'linear-gradient(var(--missing, red), blue)',
      'linear-gradient(var(--brand), bleu)',
      'linear-gradient(red,blue',
      'linear-gradient(var(--a),rgb(0,0,0)',
    ]) {
      await typeGradient(invalid)
      expect(await page.$(warning)).toBeNull()
      const height = await pickerHeight()
      await page.keyboard.press('Enter')
      await page.waitForSelector(warning)
      expect(await pickerHeight()).toBe(height)
      expect(await gradient()).toBe(before)
    }
    await page.locator('[aria-label="Rotate 90° counterclockwise"]').click()
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.includes('270deg'))
    await page.waitForSelector(warning, { hidden: true })
    await typeGradient('radial-gradient(circle, var(--brand), blue)')
    await page.keyboard.press('Enter')
    await frame.waitForFunction(() =>
      getComputedStyle(document.body).backgroundImage.startsWith('radial-gradient(circle'),
    )
    await choose('Radial shape', 'Ellipse')
    // Chromium omits ellipse, the default radial shape, when serializing CSS.
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.startsWith('radial-gradient(rgb'))
    await expect.poll(() => saved.html).toContain('var(--brand) 0%')
    expect(saved.html).toMatch(/linear-gradient\(black,\s*white\)/)
    expect(saved.html).toContain('background-blend-mode: multiply')
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(255, 255, 255)')
  })

  it('previews a snapped angle during a drag and restores both controls and canvas on Escape', async () => {
    const frame = await open('<body style="background:linear-gradient(45deg,red,blue)"><div id="content"></div></body>')
    await page.click('[aria-label="Edit fill"]')
    const area = (await page.waitForSelector('[title="Drag to set the angle"]'))!
    const rect = (await area.boundingBox())!
    const angle = () => page.$eval('input[aria-label="Gradient angle"]', (el) => el.value)
    const background = () => frame.evaluate(() => getComputedStyle(document.body).backgroundImage)
    const original = await background()
    await page.mouse.move(rect.x + rect.width / 2, rect.y + 8)
    await page.mouse.down()
    await page.keyboard.down('Shift')
    await page.mouse.move(rect.x + rect.width - 8, rect.y + rect.height / 2 + 5, { steps: 5 })
    await expect.poll(angle).toBe('90')
    await expect.poll(background).toContain('90deg')
    await page.keyboard.press('Escape')
    await page.keyboard.up('Shift')
    await page.mouse.up()
    await expect.poll(angle).toBe('45')
    await expect.poll(background).toBe(original)
  })

  it('previews an opacity drag and commits one undo step on release', async () => {
    const frame = await open('<body style="background:#123456"><div id="content"></div></body>')
    await page.click('[aria-label="Edit fill"]')
    const slider = (await page.waitForSelector('input[type="range"][aria-label="Opacity"]'))!
    const box = (await slider.boundingBox())!
    const color = () => frame.evaluate(() => getComputedStyle(document.body).backgroundColor)
    const y = box.y + box.height / 2
    await page.mouse.move(box.x + box.width - 6, y)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2, y, { steps: 4 })
    await expect.poll(color).toBe('rgba(18, 52, 86, 0.5)')
    expect(saved.html).not.toContain('rgba')
    await page.mouse.up()
    await expect.poll(() => saved.html).toContain('rgba(18, 52, 86, 0.5)')
    await page.evaluate(() => window.elementPanelHarness.undo())
    await expect.poll(color).toBe('rgb(18, 52, 86)')
  })

  it('includes named and modern page colors without matching ID selectors', async () => {
    await open(
      '<style>#fab {color:red; /* Brand */ --brand:#123456;filter:drop-shadow(0 0 2px #ABCDEF)}</style><body style="background:#112233"><p id="content" style="color:oklch(100% 0 0);background-image:url(&quot;logo.png&quot;),linear-gradient(#556677,#445566)">Hi</p></body>',
    )
    await page.click('[aria-label="Edit fill"]')
    await page.waitForSelector('button[aria-label="#112233"]')
    for (const color of ['#FF0000', '#FFFFFF', '#123456', '#ABCDEF', '#556677', '#445566']) {
      expect(await page.$(`button[aria-label="${color}"]`), color).toBeTruthy()
    }
    expect(await page.$('button[aria-label="#FFAABB"]')).toBeNull()
  })

  it('batches stop movement before paint and flushes the final position on release', async () => {
    const frame = await open(
      '<body style="background:linear-gradient(red,green 40%,blue 70%)"><div id="content"></div></body>',
    )
    await page.click('[aria-label="Edit fill"]')
    const handle = (await page.waitForSelector('[aria-label="Stop 2"]'))!
    const rect = await handle.evaluate((el) => {
      const { left, top, width, height } = el.parentElement!.getBoundingClientRect()
      return { left, top, width, height }
    })
    await frame.evaluate(() => {
      let writes = 0
      window.addEventListener('message', (e) => {
        if (e.data?.type === 'doop:style') document.documentElement.dataset.writes = String(++writes)
      })
    })
    await page.mouse.move(rect.left + 0.4 * rect.width, rect.top + rect.height / 2)
    await page.evaluate(() =>
      window.addEventListener(
        'pointerdown',
        (e) => {
          for (let i = 1; i <= 100; i++)
            window.dispatchEvent(
              new PointerEvent('pointermove', { pointerId: e.pointerId, clientX: e.clientX + i * 0.4, buttons: 1 }),
            )
        },
        { once: true },
      ),
    )
    await page.mouse.down()
    await page.mouse.up()
    const last = Math.round(40 + 4000 / rect.width)
    await expect.poll(() => saved.html).toContain(last + '%')
    expect(await frame.evaluate(() => document.documentElement.dataset.writes)).toBe('1')
  })

  it('edits HSB, CSS and opacity and remembers the preferred format', async () => {
    const frame = await open(
      '<body style="background:#ff0000"><a id="content" href="#add" style="color:#112233;border-color:#123">it&#8217;s</a></body>',
    )
    await page.click('[aria-label="Edit fill"]')
    const color = () => frame.evaluate(() => getComputedStyle(document.body).backgroundColor)
    await (await page.waitForSelector('[aria-label="#112233"]'))!.click()
    await expect.poll(color).toBe('rgb(17, 34, 51)')
    expect(await page.$('[aria-label="#AADDDD"]')).toBeNull()
    await choose('Color format', 'CSS')
    await channel('CSS', 'not-a-color')
    expect(await page.$eval('input[aria-label="CSS"]', (el) => el.value)).toBe('#112233')
    await channel('CSS', 'rgb(255 0 0 / 50%)')
    await expect.poll(color).toBe('rgba(255, 0, 0, 0.5)')
    await choose('Color format', 'HSB')
    await channel('Brightness', '60')
    await expect.poll(color).toBe('rgba(153, 0, 0, 0.5)')
    await page.focus('input[type=range][aria-label="Opacity"]')
    for (let i = 0; i < 5; i++) await page.keyboard.down('ArrowRight')
    await page.keyboard.up('ArrowRight')
    await expect.poll(color).toBe('rgba(153, 0, 0, 0.55)')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.react-colorful', { hidden: true })
    await page.click('[aria-label="Edit fill"]')
    await page.waitForSelector('input[aria-label="Brightness"]')
  })

  it('searches and binds a library color from a gradient stop', async () => {
    const frame = await open(
      '<body style="--brand:#123456;background:linear-gradient(red,blue)"><div id="content"></div></body>',
    )
    await page.evaluate(() =>
      window.elementPanelHarness.tokens([
        { name: '--brand', type: 'color', value: '#123456', order: 0, updatedAt: 0, updatedBy: 'Tester' },
        { name: '--other', type: 'color', value: '#222222', order: 1, updatedAt: 0, updatedBy: 'Tester' },
      ]),
    )
    await page.click('[aria-label="Edit fill"]')
    await (await page.waitForSelector('[aria-label="Pick stop color"]'))!.click()
    await page.locator('[aria-label="Swatches"] [role="tab"]::-p-text(Tokens)').click()
    await page.waitForSelector('[aria-label="brand"]')
    await page.locator('[aria-label="Color picker"] [role="tab"]::-p-text(Libraries)').click()
    await page.type('[aria-label="Search tokens"]', 'brand')
    await page.click('[aria-label="Grid view"]')
    expect(await page.$('[aria-label="other"]')).toBeNull()
    await page.click('[aria-label="brand"]')
    await frame.waitForFunction(() => document.body.style.backgroundImage.includes('var(--brand)'))
    await expect.poll(() => saved.html).toContain('var(--brand)')
    await page.locator('[data-token-chip]').click()
    await page.locator('[aria-label="Color picker"] [role="tab"]::-p-text(Custom)').click()
    await page.focus('[aria-label="Use a token"] input[type="range"][aria-label="Opacity"]')
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => saved.html).not.toContain('var(--brand)')
    await frame.waitForFunction(() =>
      getComputedStyle(document.body).backgroundImage.includes('rgba(18, 52, 86, 0.99)'),
    )
  })

  it('edits a translucent gradient stop with the shared picker and keeps the gradient open on Escape', async () => {
    const frame = await open(
      '<body style="background:linear-gradient(rgba(255,0,0,.4),blue)"><div id="content"></div></body>',
    )
    await page.click('[aria-label="Edit fill"]')
    await (await page.waitForSelector('[aria-label="Pick stop color"]'))!.click()
    await page.waitForSelector('.react-colorful')
    await choose('Color format', 'RGB')
    await channel('Green', '255')
    const gradient = () => frame.evaluate(() => getComputedStyle(document.body).backgroundImage)
    await expect.poll(gradient).toMatch(/rgba\(255, 255, 0, 0.4\).*rgb\(0, 0, 255\)/)
    await choose('Color format', 'HSL')
    await channel('Hue', '120')
    await expect.poll(gradient).toMatch(/rgba\(0, 255, 0, 0.4\).*rgb\(0, 0, 255\)/)
    await choose('Color format', 'Hex')
    await page.waitForSelector('input[aria-label="Hex color"]')
    expect(await page.$eval('input[aria-label="Hex color"]', (el) => el.value)).toBe('#00ff00')
    const opacity = await page.waitForSelector(
      '[role="dialog"][aria-label="Pick stop color"] input[aria-label="Stop opacity"]',
    )
    await opacity!.click({ count: 3 })
    await page.keyboard.type('65')
    await page.keyboard.press('Enter')
    await expect.poll(gradient).toMatch(/rgba\(0, 255, 0, 0.65\).*rgb\(0, 0, 255\)/)
    await page.keyboard.press('Escape')
    await page.waitForSelector('.react-colorful', { hidden: true })
    expect(await page.$('[aria-label="Stop 2"]')).toBeTruthy()
  })

  it('keeps hue and saturation when typing HSL from white without changing opacity', async () => {
    const frame = await open('<body style="background:rgba(255,255,255,.5)"><div id="content"></div></body>')
    await page.click('[aria-label="Edit fill"]')
    await page.waitForSelector('.react-colorful')
    await choose('Color format', 'HSL')
    await channel('Hue', '240')
    await channel('Saturation', '100')
    await channel('Lightness', '50')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgba(0, 0, 255, 0.5)')
  })

  it('paints an unfilled frame on its body and saves it, undoably', async () => {
    const frame = await open('<!doctype html><html><head></head><body><p id="content">Hi</p></body></html>')
    await page.click('[aria-label="Add fill"]')
    await page.waitForSelector('.react-colorful')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[aria-label="Fill type"]', { hidden: true })
    await page.waitForFunction(
      () => document.querySelector<HTMLInputElement>('[aria-label="Fill color"]')?.value === '#ffffff',
    )

    await typeFill('ff0000')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgb(255, 0, 0)')
    await expect.poll(() => saved.html).toMatch(/<body style="background-color: (rgb\(255, 0, 0\)|#ff0000);?"/)
    await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLInputElement).value === '#ff0000', {}, FILL)
    expect(await page.$eval(OPACITY, (el) => el.value)).toBe('100')

    await page.click(OPACITY, { count: 3 })
    await page.keyboard.type('50')
    await page.keyboard.press('Enter')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgba(255, 0, 0, 0.5)')
    await expect.poll(() => saved.html).toContain('rgba(255, 0, 0, 0.5)')

    /* edits a moment apart coalesce into one undo step, as an element's styles do */
    await page.evaluate(() => window.elementPanelHarness.undo())
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgba(0, 0, 0, 0)')
    await page.waitForSelector('[aria-label="Add fill"]')
  }, 30_000)

  it('edits the root when only <html> paints the frame', async () => {
    const frame = await open(
      '<!doctype html><html><head><style>html { background: #00ff00 }</style></head><body><p id="content">Hi</p></body></html>',
    )
    await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLInputElement).value === '#00ff00', {}, FILL)

    await typeFill('0000ff')
    await frame.waitForFunction(() => getComputedStyle(document.documentElement).backgroundColor === 'rgb(0, 0, 255)')
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
    await expect.poll(() => saved.html).toMatch(/<html style="background-color: (rgb\(0, 0, 255\)|#0000ff);?"/)
  }, 30_000)

  it('keeps a fill token while browsing Custom and detaches only on a paint edit', async () => {
    const frame = await open(
      '<body style="--brand:#123456;background-color:var(--brand)"><p id="content" style="color:#ff8800">Hi</p></body>',
    )
    await page.evaluate(() =>
      window.elementPanelHarness.tokens([
        { name: '--brand', type: 'color', value: '#123456', order: 0, updatedAt: 0, updatedBy: 'Tester' },
      ]),
    )
    const fill = () => frame.evaluate(() => document.body.style.backgroundColor)
    const tab = (name: string) => page.locator(`[aria-label="Color picker"] [role="tab"]::-p-text(${name})`).click()
    await page.locator('[data-token-chip]').click()
    await page.waitForSelector('input[aria-label="Search tokens"]')
    await tab('Custom')
    await choose('Color format', 'RGB')
    await tab('Libraries')
    await tab('Custom')
    expect(await fill()).toBe('var(--brand)')
    await channel('Red', '200')
    await expect.poll(fill).toBe('rgb(200, 52, 86)')
    await page.waitForSelector('[data-token-chip]', { hidden: true })
    await tab('Libraries')
    await page.locator('[data-slot="popover-content"] button[aria-label="brand"]').click()
    await page.locator('[data-token-chip]').click()
    await tab('Custom')
    await page.locator('button[aria-label="#FF8800"]').click()
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgb(255, 136, 0)')
    await expect.poll(() => saved.html).not.toContain('var(--brand)')
    expect(await frame.evaluate(() => document.body.style.getPropertyValue('--brand'))).toBe('#123456')
  })

  it('keeps the color text aligned when binding and detaching a frame fill token', async () => {
    const frame = await open(
      '<!doctype html><html><head><style>:root { --brand: #123456 }</style></head><body style="background-color: #ffffff"><p id="content">Hi</p></body></html>',
    )
    await page.evaluate(() =>
      window.elementPanelHarness.tokens([
        { name: '--brand', type: 'color', value: '#123456', order: 0, updatedAt: 0, updatedBy: 'Tester' },
      ]),
    )
    await page.click('label:has(input[aria-label="Fill color"]) button[aria-label="Use a token"]')
    await page.locator('[data-slot="popover-content"] button[aria-label="brand"]').click()
    await frame.waitForFunction(() => document.body.style.backgroundColor === 'var(--brand)')
    await expect.poll(() => saved.html).toContain('background-color: var(--brand)')
    await page.click('[aria-label="Edit fill"]')
    await page.waitForSelector('.react-colorful')
    await choose('Color format', 'RGB')
    await choose('Color format', 'HSL')
    await choose('Color format', 'Hex')
    expect(await frame.evaluate(() => document.body.style.backgroundColor)).toBe('var(--brand)')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.react-colorful', { hidden: true })
    const textBox = (selector: string) =>
      page.$eval(selector, (el) => {
        const box = el.getBoundingClientRect()
        return { top: box.top - el.closest('[data-field]')!.getBoundingClientRect().top, height: box.height }
      })
    const bound = await textBox('[data-token-chip] span:last-child')
    await page.click('[aria-label="Detach from brand"]')
    await page.waitForSelector(FILL)
    expect(await textBox(FILL)).toEqual(bound)
    expect(await textBox(OPACITY)).toEqual(bound)
  }, 30_000)

  it('changes only the opacity number while dragging in the panel and solid picker', async () => {
    await open('<body style="background:rgba(45,113,97,.38)"><p id="content">Hi</p></body>')
    async function drag(scope: string) {
      const field = `${scope} ${OPACITY}`
      const box = (await (await page.waitForSelector(field))!.boundingBox())!
      const value = () => page.$eval(field, (el) => Number((el as HTMLInputElement).value))
      const before = await value()
      await page.mouse.move(box.x + 5, box.y + box.height / 2)
      expect(await page.$(`${scope} [data-slide]`)).toBeNull()
      await page.mouse.down()
      await page.mouse.move(box.x + 15, box.y + box.height / 2, { steps: 4 })
      expect(await value()).toBeGreaterThan(before)
      expect(await page.$(`${scope} [data-slide]`)).toBeNull()
      await page.mouse.up()
      await expect.poll(value).toBeGreaterThan(before)
    }
    await drag('[data-fill="solid"]')
    await page.click('[aria-label="Edit fill"]')
    await drag('[data-slot="popover-content"]')
  })

  it('edits the root around a body that is only a centred column', async () => {
    const frame = await open(
      '<!doctype html><html><head><style>html { background: #111111 } body { background: #ffffff; width: 120px; margin: 0 auto }</style></head><body><p id="content">Hi</p></body></html>',
    )
    await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLInputElement).value === '#111111', {}, FILL)
    await typeFill('222222')
    await frame.waitForFunction(() => getComputedStyle(document.documentElement).backgroundColor === 'rgb(34, 34, 34)')
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(255, 255, 255)')
  }, 30_000)

  it('edits a body that covers the frame even when the root is painted too', async () => {
    const frame = await open(
      '<!doctype html><html><head><style>html { background: #111111 } body { background: #eeeeee; margin: 0; min-height: 100vh }</style></head><body><p id="content">Hi</p></body></html>',
    )
    await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLInputElement).value === '#eeeeee', {}, FILL)
    await typeFill('333333')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgb(51, 51, 51)')
  }, 30_000)

  it('counts a transparent modern color as unpainted', async () => {
    await open(
      '<!doctype html><html><head><style>html { background: #00aa00 } body { background: oklch(0 0 0 / 0) }</style></head><body><p id="content">Hi</p></body></html>',
    )
    await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLInputElement).value === '#00aa00', {}, FILL)
  }, 30_000)

  it('replaces a gradient with the color picked for the fill', async () => {
    const frame = await open(
      '<!doctype html><html><head></head><body style="background: linear-gradient(#ff0000, #0000ff)"><p id="content">Hi</p></body></html>',
    )
    await page.click('[aria-label="Edit fill"]')
    await page.click('[aria-label="Fill type"] button:first-child')
    await page.waitForSelector(FILL)
    await typeFill('00ff00')
    await frame.waitForFunction(
      () =>
        getComputedStyle(document.body).backgroundImage === 'none' &&
        getComputedStyle(document.body).backgroundColor === 'rgb(0, 255, 0)',
    )
    await expect.poll(() => saved.html).toContain('rgb(0, 255, 0)')
    expect(saved.html).not.toContain('linear-gradient')
  }, 30_000)

  it('offers the image fill of a frame painted with an image', async () => {
    const svg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>')
    await open(
      `<!doctype html><html><head></head><body style="background-image: url('data:image/svg+xml,${svg}')"><p id="content">Hi</p></body></html>`,
    )
    await page.waitForSelector('button[aria-label="Image fill"]')
  }, 30_000)

  it('keeps the preview in place when releasing a drag while the frame saves', async () => {
    await open('<body style="background:linear-gradient(red,blue)"><div id="content"></div></body>')
    await page.click('[aria-label="Edit fill"]')
    const preview = (await page.waitForSelector('[title="Drag to set the angle"]'))!
    const box = (await preview.boundingBox())!
    let release!: () => void
    holdSave = new Promise<void>((resolve) => (release = resolve))
    try {
      await page.mouse.move(box.x + box.width / 2, box.y + 10)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width - 10, box.y + box.height / 2, { steps: 4 })
      await page.mouse.up()
      await expect.poll(() => saved.html).toContain('90deg')
      expect((await preview.boundingBox())?.y).toBe(box.y)
      await page.click('[aria-label="Status"]')
      await page.waitForSelector('::-p-text(Wait for changes to finish saving before approving.)')
    } finally {
      release()
    }
  })

  it('keeps a single gradient stop editable, then clears and adds a fresh white fill', async () => {
    const frame = await open('<body style="background:#5036db"><div id="content"></div></body>')
    await page.click('[aria-label="Edit fill"]')
    await page.click('[aria-label="Fill type"] button:nth-child(2)')
    await page.waitForSelector('[aria-label="Stop 2"]')
    await page.click('[aria-label="Stop 2"]')
    await page.keyboard.press('Delete')
    await page.waitForSelector('[aria-label="Remove stop"]', { hidden: true })
    await page.keyboard.press('Backspace')
    expect(await page.$('[aria-label="Gradient type"]')).toBeTruthy()
    await frame.waitForFunction(
      () => getComputedStyle(document.body).backgroundImage === 'linear-gradient(90deg, rgb(80, 54, 219) 0%)',
    )
    await page.click('[aria-label="Add stop"]')
    await page.waitForSelector('[aria-label="Stop 2"]')
    await page.click('[aria-label="Gradient type"]')
    await (await page.waitForSelector('[role="option"]:last-child'))!.click()
    await page.waitForSelector('[aria-label="Center Y"]')
    await page.click('[title="Drag to set the center"]', { offset: { x: 30, y: 18 } })
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.includes('20%'))
    await expect.poll(() => saved.html).toContain('conic-gradient')
    await page.click('[aria-label="Remove fill"]')
    await page.waitForSelector('[aria-label="Remove fill"]', { hidden: true })
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundImage)).toBe('none')
    await page.click('[aria-label="Add fill"]')
    await page.waitForSelector(FILL)
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(255, 255, 255)')
  }, 30_000)

  it.each(['oklch(60% .15 30 / .4)', 'color(display-p3 1 0.2 0.1 / .4)'])(
    'retains a solid %s as the first gradient stop, including opacity',
    async (color) => {
      const frame = await open(`<body style="background:${color}"><p id="content">Hi</p></body>`)
      const original = await frame.evaluate(() => getComputedStyle(document.body).backgroundColor)
      const swatch = await page.$eval(FILL, (el) => el.value)
      expect(swatch).toMatch(/^#[0-9a-f]{6}$/i)
      await page.click('[aria-label="Edit fill"]')
      await page.click('[aria-label="Fill type"] button:nth-child(2)')
      await page.waitForSelector('[aria-label="Stop 2"]')
      expect(await page.$eval('input[aria-label="Stop color"]', (el) => el.value)).toBe(swatch)
      expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundImage)).toContain(original)
      expect(await page.$eval('input[aria-label="Stop opacity"]', (el) => el.value)).toBe('40')
      await page.click('[aria-label="Flip gradient"]')
      await expect.poll(() => saved.html).toContain(original + ' 100%')
    },
  )

  it('applies a burst of gradient nudges across another stop as one undoable edit', async () => {
    const frame = await open(
      '<body style="background:linear-gradient(red,green 40%,blue 42%)"><p id="content">Hi</p></body>',
    )
    await page.click('[aria-label="Edit fill"]')
    await page.$eval('[aria-label="Stop 2"]', (el) => {
      ;(el as HTMLElement).focus()
      // All events arrive before the first read from the sandbox.
      for (let i = 0; i < 5; i++) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, repeat: i > 0 }))
      }
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }))
    })
    await expect.poll(() => saved.html).toContain('45%')
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundImage)).toContain('rgb(0, 128, 0) 45%')
    await page.evaluate(() => window.elementPanelHarness.undo())
    await page.waitForSelector('[aria-label="Stop 2"][aria-valuenow="40"]')
  })

  it('moves a gradient stop across another and cancels a drag on Escape', async () => {
    const frame = await open(
      '<body style="background:linear-gradient(red,green 40%,blue 70%)"><div id="content"></div></body>',
    )
    await page.click('[aria-label="Edit fill"]')
    const handle = (await page.waitForSelector('[aria-label="Stop 2"]'))!
    const rect = await handle.evaluate(
      (el) => el.parentElement!.getBoundingClientRect().toJSON() as Omit<DOMRectReadOnly, 'toJSON'>,
    )
    const move = (p: number) => page.mouse.move(rect.left + p * rect.width, rect.top + rect.height / 2, { steps: 4 })
    await move(0.4)
    await page.mouse.down()
    await move(0.9)
    await page.mouse.up()
    await page.waitForSelector('[aria-label="Stop 3"][aria-valuenow="90"]')
    await expect.poll(() => saved.html).toContain('90%')
    await page.mouse.down()
    await move(0.2)
    await page.waitForSelector('[aria-label="Stop 2"][aria-valuenow="20"]')
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.endsWith('rgb(0, 128, 0) 90%)'))
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Stop 3')
    await page.click('[aria-label="Remove stop"]')
    await page.waitForSelector('[aria-label="Stop 3"]', { hidden: true })
    await page.click('[aria-label="Remove stop"]')
    await page.waitForSelector('[aria-label="Remove stop"]', { hidden: true })
    expect(await page.$('[aria-label="Stop 1"]')).toBeTruthy()
  })

  it('changes and removes a base colour without disturbing its gradient, then undoes', async () => {
    const frame = await open(
      '<body style="background:#123 linear-gradient(45deg,rgba(0,0,0,.5),transparent)"><div id="content"></div></body>',
    )
    const gradient = () => frame.evaluate(() => getComputedStyle(document.body).backgroundImage)
    const original = await gradient()
    expect(await page.$('[aria-label="Gradient type"]')).toBeNull()
    await typeFill('abcdef')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgb(171, 205, 239)')
    await page.click('[data-fill="solid"] [aria-label="Remove fill"]')
    await page.waitForSelector(FILL, { hidden: true })
    expect(await gradient()).toBe(original)
    await expect.poll(() => saved.html).not.toContain('171, 205, 239')
    await page.evaluate(() => window.elementPanelHarness.undo())
    await page.waitForSelector(FILL)
    expect(await gradient()).toBe(original)
  })

  it('keeps the line in the nearest gap even around the dragged row and cancels with Escape', async () => {
    const frame = await open(
      '<body style="background:linear-gradient(red,blue), radial-gradient(black,white), gold"><div id="content"></div></body>',
    )
    const rows = await page.$$eval('[data-fill]', (els) =>
      els.map((el) => el.getBoundingClientRect().toJSON() as Omit<DOMRectReadOnly, 'toJSON'>),
    )
    const start = rows[1]!
    const x = start.left + 12
    await page.mouse.move(x, start.top + 10)
    await page.mouse.down()
    for (const [i, offset, slot] of [
      [1, -2, 1],
      [1, 2, 2],
      [2, -3, 2],
      [2, 3, 3],
      [0, 2, 1],
      [0, -2, 0],
    ] as const) {
      await page.mouse.move(x, rows[i]!.top + rows[i]!.height / 2 + offset)
      const line = await page.waitForSelector(`[data-drop-slot="${slot}"]`, { visible: true })
      const box = (await line!.boundingBox())!
      expect(box.height).toBe(1)
      expect(slot === rows.length ? box.y + box.height : box.y).toBeCloseTo(rows[slot]?.top ?? rows[2]!.bottom)
      expect(box.width).toBeCloseTo(start.width)
    }
    await page.keyboard.press('Escape')
    await page.mouse.up()
    expect(await page.$('[data-drop-slot]')).toBeNull()
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundImage)).toMatch(/^linear-gradient/)
  })

  it('saves image and gradient opacity independently and restores the original paint at 100%', async () => {
    const frame = await open(
      `<body style="--brand:#ef4444;background-color:gold;background-image:linear-gradient(var(--brand),transparent),url('/logo.png');background-size:auto,contain"><div id="content"></div></body>`,
    )
    await page.waitForSelector('[data-fill="gradient"]')
    const css = () => frame.evaluate(() => getComputedStyle(document.body).backgroundImage)
    const before = await css()
    async function opacity(kind: string, value: number) {
      const field = `[data-fill="${kind}"] ${OPACITY}`
      await page.click(field, { count: 3 })
      await page.keyboard.type(String(value))
      await page.keyboard.press('Enter')
    }
    const values = () => page.$$eval(OPACITY, (fields) => fields.map((el) => el.value))
    expect(await values()).toEqual(['100', '100', '100'])
    await opacity('gradient', 45)
    await expect.poll(css).toContain(', 0.45)')
    await opacity('image', 0)
    await expect.poll(css).toMatch(/logo\.png"\), 0\)$/)
    await expect.poll(() => saved.html).toMatch(/cross-fade.*var\(--brand\).*0\.45\).*cross-fade.*logo\.png.*?, 0\)/)
    expect(await values()).toEqual(['45', '0', '100'])
    await page.focus('[data-grip]')
    await page.keyboard.press('ArrowDown')
    await expect.poll(values).toEqual(['0', '45', '100'])
    await page.keyboard.press('ArrowUp')
    await expect.poll(values).toEqual(['45', '0', '100'])
    await page.click('[data-fill="gradient"] [aria-label="Edit fill"]')
    await page.waitForSelector('[aria-label="Stop 2"]')
    expect(await page.$eval('[aria-label="Stop opacity"]', (el) => (el as HTMLInputElement).value)).toBe('100')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[aria-label="Fill type"]', { hidden: true })
    // Both commits before the frame can reply. A stale list on the second
    // commit would restore the image's old zero opacity.
    await page.evaluate((selector) => {
      for (const kind of ['image', 'gradient']) {
        const input = document.querySelector<HTMLInputElement>(`[data-fill="${kind}"] ${selector}`)!
        input.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '100')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.blur()
      }
    }, OPACITY)
    await expect.poll(css).toBe(before)
    await expect.poll(() => saved.html).not.toContain('cross-fade')
    expect(saved.html).toContain('var(--brand)')
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundSize)).toBe('auto, contain')
  })

  it('moves one fill through a burst of arrow keys before the frame replies and undoes it once', async () => {
    const frame = await open(
      '<body style="background-image:linear-gradient(red,blue),radial-gradient(black,white),conic-gradient(pink,cyan);background-size:cover,contain,auto"><p id="content">Hi</p></body>',
    )
    const layers = () =>
      frame.evaluate(() => {
        const style = getComputedStyle(document.body)
        return [style.backgroundImage.match(/\w+-gradient/g), style.backgroundSize]
      })
    const original = await layers()
    await page.focus('[data-grip]')
    await page.evaluate(() => {
      for (let i = 0; i < 2; i++) {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', repeat: i > 0, bubbles: true }),
        )
      }
      document.activeElement!.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }))
    })
    await expect
      .poll(layers)
      .toEqual([['radial-gradient', 'conic-gradient', 'linear-gradient'], 'contain, auto, cover'])
    await expect.poll(() => saved.html).toMatch(/radial-gradient.*conic-gradient.*linear-gradient/)
    expect(await page.$eval('[data-fill]:last-child [data-grip]', (el) => el === document.activeElement)).toBe(true)
    await page.evaluate(() => window.elementPanelHarness.undo())
    await expect.poll(layers).toEqual(original)
  })

  it('moves sizing from a CSS variable with its images and restores the variable on undo', async () => {
    const frame = await open(
      '<body style="--sizes:cover, contain; background-image:url(/a.png), url(/b.png); background-size:var(--sizes)"><p id="content">Hi</p></body>',
    )
    await page.focus('[aria-label="Reorder fill"]')
    await page.keyboard.press('ArrowDown')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundSize === 'contain, cover')
    await expect.poll(() => saved.html).toMatch(/b\.png.*a\.png/)
    await page.evaluate(() => window.elementPanelHarness.undo())
    await frame.waitForFunction(() => document.body.style.backgroundSize === 'var(--sizes)')
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundSize)).toBe('cover, contain')
  })

  it('edits one of two gradients and reorders them by keyboard', async () => {
    const frame = await open(
      '<body style="background:linear-gradient(red,blue), radial-gradient(black,white)"><div id="content"></div></body>',
    )
    await page.click('[aria-label="Edit fill"]')
    await page.click('[aria-label="Flip gradient"]')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.includes('rgb(0, 0, 255) 0%'))
    await page.keyboard.press('Escape')
    await page.focus('[aria-label="Reorder fill"]')
    await page.keyboard.press('ArrowDown')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.startsWith('radial-gradient'))
    await expect.poll(() => saved.html).toMatch(/radial-gradient.*linear-gradient/)
    await page.evaluate(() => window.elementPanelHarness.undo())
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.startsWith('linear-gradient'))
  })

  it('opens the new solid on each add and switches only that row to the chosen type', async () => {
    const frame = await open('<body style="background:#123456"><p id="content">Hi</p></body>')
    for (const count of [2, 3]) {
      await page.click('[aria-label="Add fill"]')
      await page.waitForSelector('[data-fill]:first-child [aria-expanded="true"]')
      await page.waitForSelector('.react-colorful')
      expect(await page.$$eval('[data-fill]', (rows) => rows.length)).toBe(count)
      expect(await page.$$eval('[aria-label="Fill type"]', (pickers) => pickers.length)).toBe(1)
      await page.click('[aria-label="Fill type"] button:nth-child(2)')
      await page.waitForSelector('[data-fill="gradient"]:first-child')
      await page.waitForSelector('[aria-label="Stop 2"]')
    }
    await page.keyboard.press('Escape')
    await page.waitForSelector('[aria-label="Fill type"]', { hidden: true })
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit fill')
    expect(await page.$$eval('[data-fill]', (rows) => rows.map((row) => row.getAttribute('data-fill')))).toEqual([
      'gradient',
      'gradient',
      'solid',
    ])
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(18, 52, 86)')
  })

  it('adds an overlay above an image and a base, edits it inline, converts it and keeps the image sizing', async () => {
    const src =
      'data:image/svg+xml,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><circle cx="2" cy="2" r="2" fill="coral"/></svg>',
      )
    const frame = await open(
      `<body style="background:url('${src}') center / cover no-repeat #123"><div id="content"></div></body>`,
    )
    await page.click('[aria-label="Add fill"]')
    await page.waitForSelector('[data-fill="solid"]:first-child')
    await page.waitForSelector('.react-colorful')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[aria-label="Fill type"]', { hidden: true })
    await typeFill('ffcc00')
    await frame.waitForFunction(() =>
      getComputedStyle(document.body).backgroundImage.startsWith('linear-gradient(rgba(255, 204, 0, 0.2)'),
    )
    await page.click('[aria-label="Edit fill"]')
    await page.waitForSelector('.react-colorful')
    await page.click('[aria-label="Fill type"] button:nth-child(2)')
    await page.waitForSelector('[aria-label="Stop 2"]')
    await page.click('[aria-label="Image fill"]')
    await page.waitForSelector('[aria-label="Image sizing"]')
    await chooseSizing(page, 'Fit')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundSize === 'auto, contain')
    await page.click('[data-fill="gradient"] [aria-label="Remove fill"]')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundSize === 'contain')
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(17, 34, 51)')
  })

  it('edits blend on a single solid and carries it through gradient and image settings', async () => {
    const frame = await open('<body style="background-color:#123456"><p id="content">Hi</p></body>')
    const blend = async (name: string) => {
      await page.locator('[aria-label="Blend"]').click()
      await page.locator(`::-p-aria(${name}[role="menuitemradio"])`).click()
    }
    const mode = () => frame.evaluate(() => getComputedStyle(document.body).backgroundBlendMode)
    const type = (name: string) => page.locator(`[aria-label="Fill type"] ::-p-text(${name})`).click()

    await page.click('[aria-label="Edit fill"]')
    await blend('Multiply')
    await expect.poll(mode).toBe('multiply')
    await blend('Normal')
    await expect.poll(mode).toBe('normal')
    await blend('Overlay')
    await expect.poll(mode).toBe('overlay')
    await type('Gradient')
    await page.waitForSelector('[aria-label="Gradient type"]')
    expect(await mode()).toBe('overlay')
    await type('Image')
    await blend('Screen')
    expect(await mode()).toBe('overlay')
    await page.click('::-p-text(Use image link)')
    await page.type('[aria-label="Image URL"]', new URL('/logo.png', page.url()).href)
    await page.keyboard.press('Enter')
    await page.waitForSelector('[aria-label="Image sizing"]')
    await expect.poll(mode).toBe('screen')
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundSize)).toBe('cover')
    await blend('Darken')
    await expect.poll(mode).toBe('darken')
    await expect.poll(() => saved.html).toContain('background-blend-mode: darken')
  })

  it('keeps sizing, blend and opacity when switching between gradient and image', async () => {
    const frame = await open(
      '<body style="background-image:-webkit-cross-fade(linear-gradient(transparent, transparent), linear-gradient(red, black), 0.5);background-size:contain;background-blend-mode:screen"><p id="content">Hi</p></body>',
    )
    await page.click('[data-fill="gradient"] [aria-label="Edit fill"]')
    await page.click('[aria-label="Fill type"] button:last-child')
    await page.click('::-p-text(Use image link)')
    await page.type('[aria-label="Image URL"]', new URL('/logo.png', page.url()).href)
    await page.keyboard.press('Enter')
    for (const kind of ['image', 'gradient']) {
      if (kind === 'gradient') await page.click('[aria-label="Fill type"] button:nth-child(2)')
      await page.waitForSelector(`[data-fill="${kind}"]`)
      expect(await page.$eval(OPACITY, (el) => el.value)).toBe('50')
      expect(
        await frame.evaluate(() => {
          const style = getComputedStyle(document.body)
          return [style.backgroundSize, style.backgroundBlendMode]
        }),
      ).toEqual(['contain', 'screen'])
    }
  })

  it.each(['blue', 'transparent'])(
    'keeps layer settings and effective alpha when switching types over %s',
    async (base) => {
      const frame = await open(
        `<body style="--brand:rgba(255,0,0,.4);background-color:${base};background-image:-webkit-cross-fade(linear-gradient(transparent, transparent), linear-gradient(var(--brand), black), 0.5);background-size:80%;background-position:center;background-repeat:no-repeat;background-blend-mode:multiply;background-origin:content-box;background-clip:padding-box;background-attachment:fixed"><p id="content">Hi</p></body>`,
      )
      const settings = () =>
        frame.evaluate(() => {
          const style = getComputedStyle(document.body)
          return [
            style.backgroundSize,
            style.backgroundPosition,
            style.backgroundRepeat,
            style.backgroundBlendMode,
            style.backgroundOrigin,
            style.backgroundClip,
            style.backgroundAttachment,
          ]
        })
      const before = await settings()
      await page.click('[data-fill="gradient"] [aria-label="Edit fill"]')
      await page.click('[aria-label="Fill type"] button:first-child')
      await page.waitForSelector('[data-fill="solid"]:first-child')
      expect(await settings()).toEqual(before)
      await expect.poll(() => saved.html).toContain('rgb(from var(--brand) r g b / 0.2)')
      expect(await page.$eval(OPACITY, (el) => el.value)).toBe('20')
      await page.click('[aria-label="Fill type"] button:nth-child(2)')
      await page.waitForSelector('[data-fill="gradient"]:first-child')
      expect(await settings()).toEqual(before)
      await expect.poll(() => saved.html).toContain('rgb(from var(--brand) r g b / 0.2) 0%')
    },
  )

  it('keeps an overlay’s blend and sizing settings when changing its color', async () => {
    const frame = await open(
      '<body style="background:linear-gradient(red,red) center / 80% no-repeat blue;background-blend-mode:multiply"><p id="content">Hi</p></body>',
    )
    const settings = () =>
      frame.evaluate(() => {
        const style = getComputedStyle(document.body)
        return [style.backgroundBlendMode, style.backgroundSize, style.backgroundRepeat, style.backgroundPosition]
      })
    const before = await settings()
    await typeFill('00ff00')
    await frame.waitForFunction(() =>
      getComputedStyle(document.body).backgroundImage.startsWith('linear-gradient(rgb(0, 255, 0)'),
    )
    expect(await settings()).toEqual(before)
  })

  it('keeps an image-only variable live when splitting the background shorthand', async () => {
    const frame = await open(
      '<body style="--photo:url(/logo.png); background:var(--photo)"><p id="content">Hi</p></body>',
    )
    await page.click('[aria-label="Add fill"]')
    await frame.waitForFunction(() => document.body.style.backgroundImage.includes('var(--photo)'))
    await frame.evaluate(() => document.body.style.setProperty('--photo', 'url(/replacement.png)'))
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundImage)).toContain('/replacement.png')
  })

  it('expands a complete background variable without using it as an image-only value', async () => {
    const frame = await open(
      '<body style="--bg:url(/logo.png) center / cover no-repeat; background:var(--bg)"><p id="content">Hi</p></body>',
    )
    await page.click('[aria-label="Add fill"]')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.startsWith('linear-gradient'))
    expect(
      await frame.evaluate(() => {
        const style = getComputedStyle(document.body)
        return [style.backgroundImage, style.backgroundSize, style.backgroundRepeat, style.backgroundPosition]
      }),
    ).toEqual([expect.stringContaining('/logo.png'), 'auto, cover', 'repeat, no-repeat', '0% 0%, 50% 50%'])
    await expect.poll(() => saved.html).toContain('background-size: auto, cover')
  })

  it('keeps the original base token when adding a fill over a background shorthand', async () => {
    const frame = await open(
      '<body style="--surface: #123456; background: var(--surface)"><p id="content">Hi</p></body>',
    )
    await page.click('[aria-label="Add fill"]')
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.startsWith('linear-gradient'))
    await expect.poll(() => saved.html).toContain('background-color: var(--surface)')
    await frame.evaluate((html) => {
      const copy = new DOMParser().parseFromString(html, 'text/html')
      document.body.style.cssText = copy.body.style.cssText
      document.body.style.setProperty('--surface', '#00ff00')
    }, saved.html)
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgb(0, 255, 0)')
    await page.waitForSelector('[data-fill="solid"]:nth-child(2)')
  })

  it('leaves the fill intact until a valid image is chosen, then drags it above a gradient', async () => {
    const frame = await open(
      '<body style="background:linear-gradient(45deg,red,transparent),#fff"><p id="content">Hi</p></body>',
    )
    await page.click('[data-fill="solid"] [aria-label="Edit fill"]')
    await page.click('[aria-label="Fill type"] button:last-child')
    await page.click('::-p-text(Use image link)')
    const url = '[aria-label="Image URL"]'
    await page.type(url, 'javascript:alert(1)')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[role="alert"]')
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(255, 255, 255)')
    await page.$eval(url, (el) => (el as HTMLInputElement).select())
    await page.keyboard.sendCharacter(new URL('/logo.png', page.url()).href)
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-fill="image"]')
    await page.keyboard.press('Escape')
    const grip = await page.$eval('[aria-label="Reorder fill"]', elementRect)
    await page.mouse.move(grip.x + 6, grip.y + 10)
    await page.mouse.down()
    await page.mouse.move(grip.x + 6, grip.y + 51, { steps: 5 })
    await page.mouse.up()
    await frame.waitForFunction(() => getComputedStyle(document.body).backgroundImage.startsWith('url('))
    expect(await frame.evaluate(() => getComputedStyle(document.body).backgroundSize)).toBe('cover, auto')
    await expect.poll(() => saved.html).toMatch(/logo\.png.*linear-gradient/)
  })

  it('shows a token set through the background shorthand, and a color replaces it', async () => {
    const frame = await open(
      '<!doctype html><html><head><style>:root { --surface: #abcdef }</style></head><body style="background: var(--surface)"><p id="content">Hi</p></body></html>',
    )
    await page.evaluate(() =>
      window.elementPanelHarness.tokens([
        { name: '--surface', type: 'color', value: '#abcdef', order: 0, updatedAt: 0, updatedBy: 'Tester' },
      ]),
    )
    await page.waitForSelector('button[aria-label^="Detach from"]')
    await page.click('button[aria-label^="Detach from"]')
    await frame.waitForFunction(
      () =>
        document.body.style.background === '' &&
        getComputedStyle(document.body).backgroundColor === 'rgb(171, 205, 239)',
    )
  }, 30_000)
})
