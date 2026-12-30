import { execFileSync } from 'node:child_process'
import path from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HTTPRequest, Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { openBrowser, serveBuilt, type BuiltServer, type TestBrowser } from './browser'
import { until as poll } from './support/until'
import { Client, freePort, startServer, type Server } from './harness'

/* The whole loop in the real editor, over the real server: make a component
   from the Layers menu, place it from the panel, change an instance from the
   Design panel, watch a main's change arrive in the live iframe, undo, detach. */

const SHOTS = process.env.COMPONENT_SHOTS

describe.skipIf(!findBrowserPath())('components in the editor', { timeout: 60_000 }, () => {
  let web: BuiltServer
  let server: Server
  let browser: TestBrowser
  let page: Page
  let canvasId: string
  let frameId: string

  const canvas = () =>
    page.evaluate(
      async (id) =>
        (await (await fetch(`/api/canvases/${id}`)).json()) as {
          components?: { id: string; name: string; rev: number }[]
          frames: { id: string; html: string; updatedAt: number }[]
        },
      canvasId,
    )
  const frameHtml = async () => (await canvas()).frames.find((frame) => frame.id === frameId)!.html

  async function clickByText(text: string, scope = 'body') {
    await page.waitForFunction(
      (t, s) =>
        [...document.querySelector(s)!.querySelectorAll('button,[role="menuitem"],[role="radio"]')].some((el) =>
          el.textContent?.trim().startsWith(t),
        ),
      {},
      text,
      scope,
    )
    await page.evaluate(
      (t, s) => {
        const el = [
          ...document.querySelector(s)!.querySelectorAll<HTMLElement>('button,[role="menuitem"],[role="radio"]'),
        ].find((candidate) => candidate.textContent?.trim().startsWith(t))!
        el.click()
      },
      text,
      scope,
    )
  }

  /* the Layers panel's faces are Radix tabs, which switch on a real pointer press */
  async function switchTab(label: string) {
    const tabs = await page.$$('[data-slot="panel-icon-tab"]')
    for (const tab of tabs) {
      const text = await tab.evaluate((el) => el.textContent?.trim() ?? '')
      if (text === label) {
        await tab.click()
        return
      }
    }
    throw new Error(`no ${label} tab`)
  }

  async function shortcut(key: string, shift = false) {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.down('Meta')
    if (shift) await page.keyboard.down('Shift')
    await page.keyboard.press(key as never)
    if (shift) await page.keyboard.up('Shift')
    await page.keyboard.up('Meta')
  }

  /** Keep back the replies to edits of an instance, so the server has saved what this page does not know of yet.
   *  Let them through with the function this returns. */
  async function holdReplies() {
    const release = await page.evaluateHandle(() => {
      const original = window.fetch
      let resume!: () => void
      const held = new Promise<void>((resolve) => {
        resume = resolve
      })
      window.fetch = async (...args) => {
        const response = await original(...args)
        if (response.ok && args[1]?.method === 'PATCH' && response.url.endsWith('/component-property')) await held
        return response
      }
      return () => {
        window.fetch = original
        resume()
      }
    })
    return async () => {
      await release.evaluate((resume) => resume())
      await release.dispose()
    }
  }

  /** a state the server holds, asked for again until it is there */
  const until = (check: () => Promise<boolean>, what: string) => poll(check, { timeout: 10_000, interval: 25, what })

  beforeAll(async () => {
    const port = await freePort()
    web = await serveBuilt({
      '/api': { target: `http://localhost:${port}` },
      '/ws': { target: `ws://localhost:${port}`, ws: true },
      '/i': { target: `http://localhost:${port}` },
    })
    const origin = web.origin
    server = await startServer({ PORT: String(port), BETTER_AUTH_URL: origin })
    browser = await openBrowser()
    page = await browser.newPage()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    await page.goto(origin)
    const seeded = await page.evaluate(async () => {
      const signup = await fetch('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Designer', email: 'components@test.dev', password: 'password12345' }),
      })
      if (!signup.ok) throw new Error(await signup.text())
      /* a fresh account is asked the onboarding questions over its first page,
         and that modal's overlay would take the clicks meant for the canvas */
      await fetch('/api/me/onboarding', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: null, intent: null }),
      })
      const made = await (
        await fetch('/api/canvases', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Components' }),
        })
      ).json()
      const frame = await (
        await fetch(`/api/canvases/${made.id}/frames`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Screen',
            x: 100,
            y: 100,
            width: 420,
            height: 320,
            html: `<!doctype html><html><head><style>.pill{display:inline-block;padding:8px 14px;border-radius:99px;background:#111;color:#fff;font:14px sans-serif}.pill[data-tone="ghost"]{background:#eee;color:#111}</style></head><body style="margin:20px"><button class="pill"><span class="pill-label">Buy now</span></button></body></html>`,
          }),
        })
      ).json()
      return { canvasId: made.id as string, frameId: frame.id as string }
    })
    canvasId = seeded.canvasId
    frameId = seeded.frameId
    await page.goto(`${origin}/c/${canvasId}`)
    await page.waitForSelector('[data-slot="frame-section-heading"]')
  }, 60_000)

  afterAll(async () => {
    await page?.close()
    await browser?.close()
    await web?.close()
    await server?.stop()
  })

  it('makes a component from the layers menu', async () => {
    /* select the frame and open its row, then right-click the button's */
    await page.waitForSelector(`[data-row-key="${frameId}"]`, { timeout: 10_000 }).catch(() => undefined)
    await page.evaluate((id) => {
      const row = document.querySelector<HTMLElement>(`[data-row-key="${id}"]`)
      row?.click()
    }, frameId)
    const rowSelector = `[data-row-key^="${frameId}|"]`
    await page.waitForSelector(rowSelector)
    const row = await page.$(rowSelector)
    await row!.click({ button: 'right' })
    await clickByText('Create component')
    await until(async () => ((await canvas()).components?.length ?? 0) === 1, 'the component')
    const made = (await canvas()).components![0]!
    expect(made.name).toBe('Pill')
    expect(await frameHtml()).toContain(`data-doop-component="${made.id}"`)

    /* undo takes back this step, not whatever came before it, and redo links the main again */
    await shortcut('z')
    await until(async () => !(await frameHtml()).includes('data-doop-component='), 'undo of the create')
    await shortcut('z', true)
    await until(async () => (await frameHtml()).includes(`data-doop-component="${made.id}"`), 'redo of the create')
  })

  it('lists it in the panel with a preview, and places it into the selected frame', async () => {
    await switchTab('Components')
    await page.waitForSelector('[data-component-card="Pill"] iframe')
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/panel.png` })
    /* a click on the card places nothing; its menu does, once: every insert the page asks
       the server for from the click on is counted */
    const inserts: string[] = []
    const countInsert = (request: HTTPRequest) => {
      if (request.method() === 'POST' && request.url().endsWith(`/api/frames/${frameId}/instances`)) {
        inserts.push(request.url())
      }
    }
    page.on('request', countInsert)
    try {
      await page.click('[data-component-card="Pill"]')
      expect(await frameHtml()).not.toContain(' data-doop-instance=')
      await Promise.all([
        page.waitForResponse(
          (response) => response.request().method() === 'POST' && response.url().endsWith('/instances'),
        ),
        (async () => {
          await page.click('[data-component-card="Pill"] [data-component-menu]')
          await clickByText('Insert instance')
        })(),
      ])
      await until(async () => (await frameHtml()).includes(' data-doop-instance='), 'the instance')
    } finally {
      page.off('request', countInsert)
    }
    expect(inserts).toHaveLength(1)
    expect((await frameHtml()).split(' data-doop-instance=')).toHaveLength(2)
    expect(await frameHtml()).toContain('Buy now')
  })

  it('edits an instance from the design panel, and undo takes it back', async () => {
    await switchTab('Layers')
    const instance = await page.evaluateHandle((id) => {
      const rows = [...document.querySelectorAll<HTMLElement>(`[data-row-key^="${id}|"]`)]
      return rows.find((row) => row.querySelector('[data-component-icon="instance"]')) ?? null
    }, frameId)
    await (instance.asElement() as unknown as { click(): Promise<void> }).click()
    await page.waitForSelector('[data-slot="component-section"]')
    /* an instance wears its own glyph, never the main's */
    expect(await page.$('[data-slot="component-section"] [data-component-icon="instance"]')).not.toBeNull()
    expect(await page.$('[data-slot="component-section"] [data-component-icon="main"]')).toBeNull()
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/instance.png` })
    const field = await page.waitForSelector('[data-slot="component-section"] input')
    await field!.click({ count: 3 })
    // The placement shares a frame with its main. Hold the guarded
    // reply until the room echo arrives. A legacy write must never win.
    const network = await page.createCDPSession()
    await network.send('Network.enable')
    let echoed = false
    network.on('Network.webSocketFrameReceived', ({ response }) => {
      if (response.payloadData.includes('frame:updated') && response.payloadData.includes(frameId)) echoed = true
    })
    const release = await holdReplies()
    try {
      const write = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/component-property'))
      await field!.type('Sign up')
      await page.keyboard.press('Enter')
      expect(JSON.parse((await write).postData()!).command).toMatchObject({
        type: 'set-component-property',
        expectedValue: 'Buy now',
      })
      await until(async () => echoed, 'the room echo before the reply')
      expect(await frameHtml()).toMatch(/data-doop-props="[^"]*Sign up/)
    } finally {
      await release()
      await network.detach()
    }
    await until(async () => {
      for (const child of page.frames()) {
        if (
          await child
            .evaluate(() => document.querySelector('[data-doop-instance]')?.textContent === 'Sign up')
            .catch(() => false)
        )
          return true
      }
      return false
    }, 'the instance in the live iframe after the reply')

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await shortcut('z')
    await until(async () => !(await frameHtml()).includes('Sign up'), 'undo')
    expect(await frameHtml()).toContain(' data-doop-instance=')
  })

  it('changes and resets the linked root width alongside its main', async () => {
    const width = await page.waitForSelector('input[aria-label="Width"]')
    await width!.click({ count: 3 })
    await page.keyboard.type('160')
    const committed = () =>
      page.waitForResponse((r) => r.ok() && r.request().method() === 'PATCH' && r.url().endsWith('/component-property'))
    const [response] = await Promise.all([committed(), page.keyboard.press('Enter')])
    expect(JSON.parse(response.request().postData()!).command).toMatchObject({
      type: 'set-component-part-field',
      field: { style: 'width' },
      expected: { kind: 'inherit' },
      next: { kind: 'literal', value: '160px' },
    })
    expect((await frameHtml()).split('width: 160px')).toHaveLength(2)
    const reset = page.locator('button[aria-label="Reset width"]')
    const [cleared] = await Promise.all([committed(), reset.click()])
    expect(JSON.parse(cleared.request().postData()!).command).toMatchObject({
      field: { style: 'width' },
      next: { kind: 'inherit' },
    })
    expect(await frameHtml()).not.toContain('width: 160px')
  })

  it('keeps a typed width in its field while it is being saved, and the layer’s own once that is undone', async () => {
    const field = 'input[aria-label="Width"]'
    const shown = () => page.$eval(field, (input) => (input as HTMLInputElement).value)
    await page.waitForSelector('button[aria-label="Reset width"]', { hidden: true })
    await until(async () => (await shown()) !== '160', 'the width without the last edit')
    const own = await shown()
    const release = await holdReplies()
    try {
      await page.click(field, { count: 3 })
      await page.keyboard.type('160')
      await page.keyboard.press('Enter')
      /* something else in the frame changes meanwhile, and the panel reads the layer again */
      const read = await page.evaluate(async (title) => {
        const frame = document.querySelector<HTMLIFrameElement>(`iframe[title="${title}"]`)!.contentWindow!
        const answer = new Promise<number>((resolve) => {
          window.addEventListener('message', function heard({ source, data }) {
            if (source !== frame || data.type !== 'doop:inspect-layers-result') return
            window.removeEventListener('message', heard)
            resolve(data.layers[0].info.width)
          })
        })
        window.dispatchEvent(new MessageEvent('message', { source: frame, data: { type: 'doop:frame-updated' } }))
        const width = await answer
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        return width
      }, 'Screen')
      expect(read).not.toBe(160)
      expect(await shown()).toBe('160')
    } finally {
      await release()
    }
    await page.waitForSelector('button[aria-label="Reset width"]')
    await shortcut('z')
    await until(async () => (await shown()) === own, 'the width from before in its field')
  })

  it('keeps a linked resize local until release and undoes the whole gesture', async () => {
    await page.waitForFunction(() => {
      const width = document.querySelector<HTMLInputElement>('input[aria-label="Width"]')
      return width && width.value !== '160' && !document.querySelector('button[aria-label="Reset width"]')
    })
    const handle = await page.waitForSelector('[data-resize-handle="e"]', { visible: true })
    const box = await handle!.boundingBox()
    const x = box!.x + box!.width / 2
    const y = box!.y + box!.height / 2
    const original = await frameHtml()
    const begin = async () => {
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 40, y, { steps: 4 })
      await page.waitForFunction(
        (start) => {
          const grip = document.querySelector('[data-resize-handle="e"]')
          return grip && grip.getBoundingClientRect().left > start + 10
        },
        {},
        x,
      )
      expect(await frameHtml()).toBe(original)
    }
    await begin()
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await page.waitForFunction(
      (start) => {
        const grip = document.querySelector('[data-resize-handle="e"]')
        return grip && Math.abs(grip.getBoundingClientRect().left - start) < 2
      },
      {},
      box!.x,
    )
    await begin()
    const saved = page.waitForResponse((r) => r.ok() && r.url().endsWith('/component-property'))
    await page.mouse.up()
    expect(JSON.parse((await saved).request().postData()!).command).toMatchObject({
      type: 'set-component-part-field',
      field: { style: 'width' },
    })
    await page.waitForSelector('button[aria-label="Reset width"]')
    await shortcut('z')
    await until(async () => (await frameHtml()) === original, 'undo linked resize')
  })

  it('takes no instance edits while the frame is locked', async () => {
    const setLocked = (locked: boolean) =>
      page.evaluate(
        async (id, value) => {
          const res = await fetch(`/api/frames/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ locked: value }),
          })
          if (!res.ok) throw new Error(await res.text())
        },
        frameId,
        locked,
      )
    const disabled = () =>
      page.evaluate(() => document.querySelector<HTMLInputElement>('[data-slot="component-section"] input')?.disabled)
    await setLocked(true)
    await until(async () => (await disabled()) === true, 'the fields to lock')
    await setLocked(false)
    await until(async () => (await disabled()) === false, 'the fields to unlock')
  })

  it('carries a main’s change into the instance live, and detach cuts only that link', async () => {
    const { components } = await canvas()
    await page.evaluate(
      async (id, component) => {
        const res = await fetch(`/api/canvases/${id}/components/${component}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ find: 'class="pill"', replace: 'class="pill live-update"' }),
        })
        if (!res.ok) throw new Error(await res.text())
      },
      canvasId,
      components![0]!.id,
    )
    await until(async () => {
      const frames = page.frames()
      for (const frame of frames) {
        const count = await frame
          .evaluate(() => document.querySelectorAll('[data-doop-instance].live-update').length)
          .catch(() => 0)
        if (count > 0) return true
      }
      return false
    }, 'the live iframe to update')

    /* detach lives in the element's context menu, here from its Layers row */
    const instanceRow = await page.evaluateHandle((id) => {
      const rows = [...document.querySelectorAll<HTMLElement>(`[data-row-key^="${id}|"]`)]
      return rows.find((row) => row.querySelector('[data-component-icon="instance"]')) ?? null
    }, frameId)
    await (instanceRow.asElement() as unknown as { click(o: { button: string }): Promise<void> }).click({
      button: 'right',
    })
    await clickByText('Detach instance')
    await until(async () => !(await frameHtml()).includes(' data-doop-instance='), 'the detach')
    const html = await frameHtml()
    expect(html).toContain(' data-doop-component=')
    expect(html.match(/live-update/g)!.length).toBeGreaterThanOrEqual(2)

    /* cut loose, it still wears the component's styles: a ghost-free dark pill on the page */
    await until(async () => {
      for (const frame of page.frames()) {
        const background = await frame
          .evaluate(() => {
            const el = document.querySelector('[data-doop-detached-from]')
            return el ? getComputedStyle(el).backgroundColor : null
          })
          .catch(() => null)
        if (background === 'rgb(17, 17, 17)') return true
      }
      return false
    }, 'the detached instance to keep its look')
  })

  it('renames a component from the panel menu, and Escape keeps the old name', async () => {
    const name = async () => (await canvas()).components![0]!.name
    const field = '[data-component-card] input[aria-label="Component name"]'
    await switchTab('Components')
    await page.waitForSelector('[data-component-card="Pill"]')

    /* Escape leaves the name alone */
    await page.click('[data-component-card="Pill"] [data-component-menu]')
    await clickByText('Rename')
    await page.waitForSelector(field)
    await page.keyboard.type('Nope')
    await page.keyboard.press('Escape')
    await page.waitForSelector(field, { hidden: true })
    expect(await name()).toBe('Pill')

    /* the field opens with the name selected, so typing replaces it */
    await page.click('[data-component-card="Pill"] [data-component-menu]')
    await clickByText('Rename')
    await page.waitForSelector(field)
    expect(await page.$eval(field, (el) => document.activeElement === el)).toBe(true)
    await page.keyboard.type('Badge')
    await page.keyboard.press('Enter')
    await until(async () => (await name()) === 'Badge', 'the rename to save')
    await page.waitForSelector('[data-component-card="Badge"]')

    /* the main's Layers row renames it too */
    await switchTab('Layers')
    const mainRow = await page.evaluate((id) => {
      const rows = [...document.querySelectorAll<HTMLElement>(`[data-row-key^="${id}|"]`)]
      return rows.find((row) => row.querySelector('[data-component-icon="main"]'))?.dataset.rowKey ?? ''
    }, frameId)
    await page.click(`[data-row-key="${mainRow}"] > span:nth-of-type(3)`, { count: 2 })
    const rowField = 'input[aria-label="Item name"]'
    await page.waitForSelector(rowField)
    await page.keyboard.type('Tag')
    await page.keyboard.press('Enter')
    await until(async () => (await name()) === 'Tag', 'the rename from the layers row')
  })

  it('names an instance’s layer on its own from its Layers row, as Figma does', async () => {
    const component = async () => (await canvas()).components!.find((def) => def.name === 'Tag')!
    const { id } = await component()
    await switchTab('Components')
    await page.click('[data-component-card="Tag"] [data-component-menu]')
    await clickByText('Insert instance')
    await until(async () => (await frameHtml()).includes(` data-doop-instance="${id}"`), 'the instance')
    await switchTab('Layers')
    const instanceRow = await page.waitForFunction(
      (frame) =>
        [...document.querySelectorAll<HTMLElement>(`[data-row-key^="${frame}|"]`)].find((row) =>
          row.querySelector('[data-component-icon="instance"]'),
        )?.dataset.rowKey,
      {},
      frameId,
    )
    const rowKey = (await instanceRow.jsonValue()) as string
    /* unnamed, the row shows the component's name */
    expect(await page.$eval(`[data-row-key="${rowKey}"]`, (row) => row.textContent)).toContain('Tag')
    await page.click(`[data-row-key="${rowKey}"] > span:nth-of-type(3)`, { count: 2 })
    await page.waitForSelector('input[aria-label="Item name"]')
    await page.keyboard.type('Hero CTA')
    await page.keyboard.press('Enter')
    const named = (html: string) =>
      new RegExp(
        `data-doop-instance="${id}"[^>]*data-doop-name="Hero CTA"|data-doop-name="Hero CTA"[^>]*data-doop-instance="${id}"`,
      ).test(html)
    await until(async () => named(await frameHtml()), 'the instance to carry its own name')
    expect((await component()).name).toBe('Tag')
    await page.waitForFunction(
      (key) => document.querySelector(`[data-row-key="${key}"]`)?.textContent?.includes('Hero CTA'),
      {},
      rowKey,
    )

    /* a change to the main reaches the instance and leaves its name alone */
    await page.evaluate(
      async (canvas, ref) => {
        const res = await fetch(`/api/canvases/${canvas}/components/${ref}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ find: 'class="pill live-update"', replace: 'class="pill live-update renamed-check"' }),
        })
        if (!res.ok) throw new Error(await res.text())
      },
      canvasId,
      id,
    )
    await until(async () => {
      const html = await frameHtml()
      return html.includes('renamed-check') && named(html)
    }, 'the main’s change to arrive with the name kept')

    /* a layer name the main carries is inherited, not the instance's own: an
       unnamed instance still shows the component's name */
    await page.evaluate(
      async (canvas, ref) => {
        const res = await fetch(`/api/canvases/${canvas}/components/${ref}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            find: 'class="pill live-update renamed-check"',
            replace: 'class="pill live-update renamed-check" data-doop-name="Old layer"',
          }),
        })
        if (!res.ok) throw new Error(await res.text())
      },
      canvasId,
      id,
    )
    await until(
      async () => (await frameHtml()).includes('data-doop-name="Old layer"'),
      'the main to carry a layer name',
    )
    await switchTab('Components')
    await page.click('[data-component-card="Tag"] [data-component-menu]')
    await clickByText('Insert instance')
    await until(
      async () => (await frameHtml()).split(` data-doop-instance="${id}"`).length - 1 >= 2,
      'the second instance',
    )
    await switchTab('Layers')
    const labels = async () =>
      page.evaluate(
        (frame) =>
          [...document.querySelectorAll<HTMLElement>(`[data-row-key^="${frame}|"]`)]
            .filter((row) => row.querySelector('[data-component-icon="instance"]'))
            .map((row) => row.textContent ?? ''),
        frameId,
      )
    await until(async () => (await labels()).length >= 2, 'both instance rows')
    const shown = await labels()
    expect(shown.some((text) => text.includes('Hero CTA'))).toBe(true)
    expect(shown.some((text) => text.includes('Old layer'))).toBe(false)
    expect(shown.filter((text) => text.includes('Tag')).length).toBeGreaterThanOrEqual(1)

    /* the instance's own name stays its own even when the main takes the same one */
    await page.evaluate(
      async (canvas, ref) => {
        const res = await fetch(`/api/canvases/${canvas}/components/${ref}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ find: 'data-doop-name="Old layer"', replace: 'data-doop-name="Hero CTA"' }),
        })
        if (!res.ok) throw new Error(await res.text())
      },
      canvasId,
      id,
    )
    await until(async () => {
      const now = await labels()
      return (
        now.length >= 2 &&
        now.filter((text) => text.includes('Hero CTA')).length === 1 &&
        now.some((text) => text.includes('Tag'))
      )
    }, 'the named instance to keep its name and the other to show the component’s')
  })

  it('renames a standalone main’s component and its frame from the Layers row', async () => {
    const made = await page.evaluate(async (id) => {
      const post = async <T>(url: string, body: unknown) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!res.ok) throw new Error(await res.text())
        return res.json() as Promise<T>
      }
      const frame = await post<{ id: string }>(`/api/canvases/${id}/frames`, {
        name: 'Shape',
        x: 700,
        y: 100,
        width: 80,
        height: 80,
        html: '<!doctype html><html><head></head><body data-doop-canvas-element="true"><div data-doop-id="dotdot" data-doop-drawing="rect" style="width:80px;height:80px;background:#0177d3"></div></body></html>',
      })
      const { component } = await post<{ component: { id: string } }>(`/api/canvases/${id}/components`, {
        name: 'Dot',
        frameId: frame.id,
        element: 'dotdot',
      })
      return { frameId: frame.id, componentId: component.id }
    }, canvasId)
    const state = async () => {
      const data = await canvas()
      return {
        component: data.components!.find((def) => def.id === made.componentId)!.name,
        frame: (data.frames as { id: string; name?: string }[]).find((frame) => frame.id === made.frameId)!.name,
      }
    }
    const row = await page.waitForFunction(
      (id) =>
        [...document.querySelectorAll<HTMLElement>(`[data-row-key^="${id}"]`)].find((el) =>
          el.querySelector('[data-component-icon="main"]'),
        )?.dataset.rowKey,
      {},
      made.frameId,
    )
    const rowKey = (await row.jsonValue()) as string
    await page.click(`[data-row-key="${rowKey}"] > span:nth-of-type(3)`, { count: 2 })
    await page.waitForSelector('input[aria-label="Item name"]')
    await page.keyboard.type('Marker')
    await page.keyboard.press('Enter')
    await until(async () => {
      const now = await state()
      return now.component === 'Marker' && now.frame === 'Marker'
    }, 'the component and its frame to take the new name')

    const renameRow = async (value: string) => {
      await page.click(`[data-row-key="${rowKey}"] > span:nth-of-type(3)`, { count: 2 })
      await page.waitForSelector('input[aria-label="Item name"]')
      await page.keyboard.down('Meta')
      await page.keyboard.press('a')
      await page.keyboard.up('Meta')
      await page.keyboard.type(value)
      await page.keyboard.press('Enter')
    }
    const renameFrameOnServer = (name: string) =>
      page.evaluate(
        async (id, next) => {
          const res = await fetch(`/api/frames/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: next }),
          })
          if (!res.ok) throw new Error(await res.text())
        },
        made.frameId,
        name,
      )

    /* the frame takes the name the server saved, not what was typed */
    await renameFrameOnServer('Shape')
    await until(async () => (await state()).frame === 'Shape', 'the frame to be renamed apart')
    await renameRow('Pin <b>')
    await until(async () => {
      const now = await state()
      return now.component === 'Pin b' && now.frame === 'Pin b'
    }, 'both to take the cleaned name')

    /* typing the component's own name still brings a frame that drifted back to it */
    await renameFrameOnServer('Shape')
    await until(async () => (await state()).frame === 'Shape', 'the frame to be renamed apart again')
    await renameRow('Pin b')
    await until(async () => (await state()).frame === 'Pin b', 'the frame to follow the unchanged name')
  })

  /** a component made over the API, its markup and rules as given */
  const makeComponent = (component: { name: string; html: string; css: string }) =>
    page.evaluate(
      async (id, body) => {
        const res = await fetch(`/api/canvases/${id}/components`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!res.ok) throw new Error(await res.text())
      },
      canvasId,
      component,
    )

  /** a card's preview once its sheet has reported its size: an iframe below the fold
      may wait to lay out until it is scrolled to, as the panel's own would */
  async function readyPreview(name: string) {
    const card = `[data-component-card="${name}"]`
    await page.waitForSelector(card)
    await page.$eval(card, (el) => el.scrollIntoView({ block: 'center' }))
    const frame = await page.waitForSelector(`${card} [data-component-thumb="ready"] iframe`)
    return frame!
  }

  it('fits a component bigger than a preview cell whole into its card, with nothing to scroll', async () => {
    /* a slide-sized card whose root takes the height of what it is in, as agents write them */
    await makeComponent({
      name: 'Stat Card',
      html: '<div class="stat"><div class="stat-value">3,312</div></div>',
      css: '.stat{box-sizing:border-box;height:100%;padding:56px;overflow:hidden;background:#111}.stat-value{width:480px;height:400px}',
    })
    await makeComponent({
      name: 'Banner',
      html: '<div class="banner">Launch week</div>',
      css: '.banner{width:4000px;height:1000px;background:#111}',
    })
    await switchTab('Components')
    const fit = async (name: string) => {
      const frame = await readyPreview(name)
      /* the sheet is in an iframe of its own origin, read from inside it */
      const sheet = await (await frame.contentFrame())!.evaluate(() => {
        const root = document.documentElement
        return { size: [root.scrollWidth, root.scrollHeight], scrolls: getComputedStyle(root).overflow !== 'hidden' }
      })
      const shown = await frame.evaluate((el) => {
        const well = el.parentElement!.getBoundingClientRect()
        const box = el.getBoundingClientRect()
        return {
          sandbox: el.getAttribute('sandbox'),
          frame: [(el as HTMLIFrameElement).offsetWidth, (el as HTMLIFrameElement).offsetHeight],
          inside:
            box.top >= well.top - 0.5 &&
            box.bottom <= well.bottom + 0.5 &&
            box.left >= well.left - 0.5 &&
            box.right <= well.right + 0.5,
        }
      })
      return { ...sheet, ...shown }
    }
    /* each with the cell's 20px around it: all of the sheet in the frame, and the frame in the
       well; isolated as frames on the canvas are, so its markup never asks the app as the viewer */
    const whole = { scrolls: false, inside: true, sandbox: 'allow-scripts' }
    expect(await fit('Stat Card')).toEqual({ ...whole, size: [720, 552], frame: [720, 552] })
    expect(await fit('Banner')).toEqual({ ...whole, size: [4040, 1040], frame: [4040, 1040] })
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/big-previews.png` })
  })

  it('shows a preview before every image in it has loaded', async () => {
    /* an image host that never answers, so the sheet's load event never comes */
    const hang = http.createServer(() => {})
    await new Promise<void>((resolve) => hang.listen(0, '127.0.0.1', resolve))
    const { port } = hang.address() as AddressInfo
    try {
      await makeComponent({
        name: 'Photo Card',
        html: `<div class="photo"><img src="http://127.0.0.1:${port}/photo.jpg" width="400" height="300" alt=""></div>`,
        css: '.photo{width:400px;height:900px;background:#111}',
      })
      await switchTab('Components')
      const frame = await readyPreview('Photo Card')
      expect(await frame.evaluate((el) => [(el as HTMLIFrameElement).offsetWidth, el.offsetHeight])).toEqual([720, 940])
      /* fitted while the image is still on its way */
      expect(await (await frame.contentFrame())!.evaluate(() => document.readyState)).not.toBe('complete')
    } finally {
      hang.closeAllConnections()
      hang.close()
    }
  })

  it('opens the card’s menu on a right-click, with the entries of its “…” button', async () => {
    const card = '[data-component-card="Tag"]'
    const entries = (slot: string) =>
      page.$$eval(`[data-slot="${slot}"]`, (items) => items.map((item) => item.textContent?.trim() ?? ''))
    await switchTab('Components')
    await page.waitForSelector(card)
    await page.$eval(card, (el) => el.scrollIntoView({ block: 'center' }))
    await page.waitForSelector(`${card} [data-component-thumb="ready"]`)

    await page.click(`${card} [data-component-thumb]`, { button: 'right' })
    await page.waitForSelector('[data-slot="context-menu-content"]')
    const rightClick = await entries('context-menu-item')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-slot="context-menu-content"]', { hidden: true })

    await page.click(`${card} [data-component-menu]`)
    await page.waitForSelector('[data-slot="dropdown-menu-content"]')
    const button = await entries('dropdown-menu-item')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-slot="dropdown-menu-content"]', { hidden: true })

    expect(rightClick).toEqual(['Insert instance', 'Rename', 'Go to main', 'Delete component'])
    expect(rightClick).toEqual(button)

    /* Rename from the right-click menu opens the field, focused, as the button's does */
    const field = `${card} input[aria-label="Component name"]`
    await page.click(`${card} [data-component-thumb]`, { button: 'right' })
    await clickByText('Rename', '[data-slot="context-menu-content"]')
    await page.waitForSelector(field)
    expect(await page.$eval(field, (el) => document.activeElement === el)).toBe(true)
    await page.keyboard.press('Escape')
    await page.waitForSelector(field, { hidden: true })
  })

  it('loads nearby cards only and reopens a saved revision as an image', async () => {
    await switchTab('Layers')
    for (let i = 0; i < 18; i++)
      await makeComponent({ name: 'Zoom ' + String(i).padStart(2, '0'), html: '<strong>Saved</strong>', css: '' })
    const last = '[data-component-card="Zoom 17"]'
    const def = (await canvas()).components!.find((c) => c.name === 'Zoom 17')!
    const url = `/api/canvases/${canvasId}/components/${def.id}/preview?thumbnail=1`
    let loads = 0
    const count = (request: HTTPRequest) => {
      if (request.url().endsWith(url)) loads++
    }
    page.on('request', count)
    try {
      await switchTab('Components')
      await page.waitForSelector(last)
      await page.waitForSelector('[data-component-card] [data-component-thumb="ready"]')
      expect(await page.$(`${last} [data-component-thumb]`)).toBeNull()
      expect(loads).toBe(0)
      await readyPreview('Zoom 17')
      expect(loads).toBe(1)
      expect(await page.$$eval('[data-component-card] iframe', (nodes) => nodes.length)).toBeLessThan(18)
    } finally {
      page.off('request', count)
    }
    await switchTab('Layers')
    await poll(() => page.evaluate(async (u) => !!(await (await fetch(u)).json()).image, url), {
      interval: 150,
      what: 'a persisted card',
    })
    await switchTab('Components')
    await page.waitForSelector(last)
    await page.$eval(last, (el) => el.scrollIntoView({ block: 'center' }))
    const image = await page.waitForSelector(`${last} img`)
    expect(
      await image!.evaluate(async (el) => {
        const img = el as HTMLImageElement
        await img.decode()
        return [img.naturalWidth, img.naturalHeight]
      }),
    ).toEqual([720, 170])
    expect(await page.$(`${last} iframe`)).toBeNull()
  })

  it('copies a Community selection into Components without placing it on the design', async () => {
    const author = await new Client(server).signUp('publisher@components.test', 'Publisher')
    const kit = await (await author.post('/api/canvases', { name: 'Checkout kit' })).json()
    const base = `/api/canvases/${kit.id}`
    await author.post(`${base}/tokens`, { name: '--ink', type: 'color', value: '#111', themes: { dark: '#eee' } })
    await author.post(`${base}/components`, {
      name: 'Buy',
      html: '<button data-doop-theme="dark" style="color:var(--ink)">Buy</button>',
    })
    await author.post(`${base}/components`, {
      name: 'Checkout',
      html: '<div><doop-use component="Buy"></doop-use></div>',
    })
    const listing = await author.req(`${base}/publish`, { method: 'PUT', body: JSON.stringify({ category: 'app' }) })
    expect(listing.status).toBe(200)
    const before = await frameHtml()
    await switchTab('Components')
    await clickByText('Browse Community')
    await page.waitForSelector('input[placeholder="Search Community"]')
    await page.waitForSelector('[data-import-canvas="Checkout kit"]')
    await page.click('[data-import-canvas="Checkout kit"]')
    await page.waitForSelector('[data-import-component="Checkout"]')
    await page.$eval('[data-slot="import-components"]', async (modal) => {
      await Promise.all(modal.getAnimations().map((animation) => animation.finished))
    })
    const cardPositions = () =>
      page.$$eval('[data-import-component]', (cards) =>
        cards.map((card) => {
          const { top, height } = card.getBoundingClientRect()
          return { top, height }
        }),
      )
    const beforePicking = await cardPositions()
    await page.click('[data-import-component="Checkout"] label')
    expect(await page.$eval('[data-import-component="Buy"]', (card) => card.textContent)).toContain('Included')
    expect(await cardPositions()).toEqual(beforePicking)
    await clickByText('Clear')
    expect(await cardPositions()).toEqual(beforePicking)
    await page.click('[data-import-component="Checkout"] label')
    await clickByText('Copy 2 components')
    await page.waitForSelector('[data-component-card="Checkout"]')
    const preview = await (await readyPreview('Buy')).contentFrame()
    const colors = await preview!.evaluate(() => {
      const button = document.querySelector('button')!
      const themed = getComputedStyle(button).color
      button.removeAttribute('data-doop-theme')
      return [themed, getComputedStyle(button).color]
    })
    expect(colors).toEqual(['rgb(238, 238, 238)', 'rgb(17, 17, 17)'])
    expect(await frameHtml()).toBe(before)
  })

  async function enableActors() {
    await page.goto('about:blank')
    await server.settleWrites()
    const { dataDir, port } = server
    await server.stop({ keepData: true })
    execFileSync(
      process.execPath,
      [path.join(process.cwd(), 'scripts/feature-flags.ts'), 'enable', 'canvas-actors', 'components@test.dev'],
      { cwd: dataDir, env: { ...process.env, DATABASE_URL: '' } },
    )
    server = await startServer({ PORT: String(port), BETTER_AUTH_URL: web.origin }, dataDir)
    await page.goto(web.origin)
  }

  it.skipIf(!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL)(
    'keeps a restarted actor stream visible and read-only without reconnecting',
    async () => {
      await enableActors()
      const { id, frameId, pages } = await page.evaluate(async () => {
        const post = async (url: string, data: unknown) => {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          })
          if (!response.ok) throw new Error(await response.text())
          return (await response.json()) as { id: string; pages?: { id: string }[] }
        }
        const { id, pages } = await post('/api/canvases', { name: 'Stream recovery' })
        const frame = await post('/api/canvases/' + id + '/frames', {
          name: 'Progress',
          x: 100,
          y: 100,
          width: 400,
          height: 300,
          html: '<p>Before</p>',
        })
        return { id, frameId: frame.id, pages: pages!.map((p) => p.id) }
      })
      await page.goto('about:blank')
      await server.settleWrites()
      const { dataDir, port } = server
      await server.stop({ keepData: true })
      const { actors } = await import('../server/canvas/actor/actorClient.ts')
      const actor = actors.CanvasActor.get(id)
      await actor.run(
        {
          type: 'append-frame-html',
          frameId,
          actor: { name: 'Designer' },
          start: true,
          chunk: '<main>Still writing</main>',
        },
        { leanFrames: true, compactFrames: true, fonts: [], pages },
        { requestId: 'stream-for-viewport' },
      )
      expect((await actor.frameStreams([frameId])).streaming).toEqual([frameId])
      server = await startServer({ PORT: String(port), BETTER_AUTH_URL: web.origin }, dataDir)
      let reads = 0
      const observe = (req: HTTPRequest) => {
        if (req.url().includes('/frame-views?') && req.url().includes(frameId)) reads++
      }
      page.on('request', observe)
      try {
        await page.goto(web.origin + '/c/' + id)
        await until(async () => {
          for (const child of page.frames())
            if (
              await child
                .evaluate(() => document.querySelector('main')?.textContent === 'Still writing')
                .catch(() => false)
            )
              return true
          return false
        }, 'the interrupted document in the live iframe')
        expect(reads).toBe(1)
        expect(await page.$('[data-frame-box][data-frame-read-only]')).not.toBeNull()
      } finally {
        page.off('request', observe)
      }
    },
  )

  it.skipIf(!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL)(
    'shows a changed frame from its actor, without its HTML passing through the server',
    async () => {
      await enableActors()
      const ids = await page.evaluate(async () => {
        const post = async (url: string, data: unknown) => {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          })
          if (!response.ok) throw new Error(await response.text())
          return (await response.json()) as { id: string }
        }
        const { id } = await post('/api/canvases', { name: 'Read from the actor' })
        await post('/api/canvases/' + id + '/components', { name: 'Tag', html: '<b data-doop-prop="label">Tag</b>' })
        const html = '<main><doop-use component="Tag" label="Before"></doop-use></main>'
        const frame = await post('/api/canvases/' + id + '/frames', { name: 'Card', x: 100, y: 100, html })
        return { canvas: id, frame: frame.id }
      })
      const network = await page.createCDPSession()
      await network.send('Network.enable')
      const actorSockets = new Set<string>()
      let opened = false
      let answers = 0
      let reads = 0
      network.on('Network.webSocketCreated', ({ requestId, url }) => {
        if (!url.endsWith('/ws')) actorSockets.add(requestId)
      })
      network.on('Network.webSocketHandshakeResponseReceived', ({ requestId }) => {
        opened ||= actorSockets.has(requestId)
      })
      network.on('Network.webSocketFrameReceived', ({ requestId, response }) => {
        if (actorSockets.has(requestId) && response.payloadData.includes('"views-read"')) answers++
      })
      network.on('Network.requestWillBeSent', ({ request }) => {
        if (request.url.includes('/frame-views?')) reads++
      })
      const shown = (label: string) =>
        poll(async () => {
          for (const child of page.frames())
            if (
              await child.evaluate((t) => document.querySelector('main b')?.textContent === t, label).catch(() => false)
            )
              return true
          return false
        })
      await page.goto(web.origin + '/c/' + ids.canvas)
      await shown('Before')
      await poll(() => opened)
      const before = reads
      await page.evaluate(async (id) => {
        const response = await fetch('/api/frames/' + id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ html: '<main><doop-use component="Tag" label="After"></doop-use></main>' }),
        })
        if (!response.ok) throw new Error(await response.text())
      }, ids.frame)
      await shown('After')
      expect(answers).toBeGreaterThan(0)
      expect(reads).toBe(before)
      await network.detach()
    },
  )

  it('paints linked SVG shapes and commits only the final gradient stop color', async () => {
    const created = await page.evaluate(async () => {
      const post = async (url: string, data: unknown) => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        })
        if (!response.ok) throw new Error(await response.text())
        return (await response.json()) as { id: string }
      }
      const canvas = await post('/api/canvases', { name: 'Linked paint' })
      const path = '/api/canvases/' + canvas.id
      await post(path + '/components', {
        name: 'Icon',
        html: '<svg width="40" height="40" viewBox="0 0 40 40"><defs><rect width="30" height="30" fill="green" /></defs><g><circle data-doop-part="disc" cx="20" cy="20" r="12" fill="red" stroke="blue" /><path data-doop-part="line" d="M0 10H40V20Z" fill="red" stroke="blue" /></g></svg>',
      })
      await post(path + '/components', {
        name: 'Swatch',
        html: '<div style="height: 50px; background-image: linear-gradient(90deg, red, blue)"></div>',
      })
      await post(path + '/components', {
        name: 'Stipple',
        html: '<svg width="60" height="10">' + '<circle cx="4" cy="4" r="3" fill="blue" />'.repeat(21) + '</svg>',
      })
      await post(path + '/components', { name: 'Tag', html: '<span data-doop-prop="label">Default</span>' })
      await post(path + '/components', {
        name: 'Cover',
        html: '<div style="height: 50px; --paint: #123456; background: var(--paint)"><doop-use component="Tag" label="Featured"></doop-use></div>',
      })
      const frame = await post(path + '/frames', {
        name: 'Screen',
        x: 100,
        y: 100,
        width: 420,
        height: 320,
        html: '<body><doop-use component="Icon"></doop-use><doop-use component="Swatch"></doop-use><doop-use component="Stipple"></doop-use><doop-use component="Cover"></doop-use></body>',
      })
      return { canvasId: canvas.id, frameId: frame.id }
    })
    canvasId = created.canvasId
    frameId = created.frameId
    await page.goto(`${web.origin}/c/${canvasId}`)
    await page.waitForSelector('[data-slot="frame-section-heading"]')
    await switchTab('Layers')
    await (await page.waitForSelector(`[data-row-key="${frameId}"]`))!.click()
    const icons = `[data-row-key^="${frameId}|"] [data-component-icon="instance"]`
    await page.waitForSelector(icons)
    const pick = (index: number) =>
      page.$$eval(icons, (els, i) => els[i]!.closest<HTMLElement>('[data-row-key]')!.click(), index)
    const command = () => page.waitForResponse((r) => r.ok() && r.url().endsWith('/component-property'))
    const color = async (label: string, final: 'black' | 'white') => {
      await (await page.waitForSelector(`button[aria-label="Pick ${label}"]`))!.click()
      const area = (await (await page.waitForSelector('.react-colorful__saturation'))!.boundingBox())!
      const pending = command()
      await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2)
      await page.mouse.down()
      await page.mouse.move(area.x - 1, final === 'black' ? area.y + area.height + 1 : area.y - 1, { steps: 4 })
      await page.mouse.up()
      const saved = await pending
      await page.keyboard.press('Escape')
      await page.waitForSelector('.react-colorful', { hidden: true })
      const { command: savedCommand }: { command: { type: string; changes: { part: string }[] } } = JSON.parse(
        saved.request().postData()!,
      )
      return savedCommand
    }
    await pick(0)
    const render = async (field: 'fill' | 'stroke', value: string) => {
      await until(async () => {
        for (const frame of page.frames()) {
          if (
            await frame
              .evaluate(
                (name, color) => {
                  const shapes = document.querySelectorAll('svg[data-doop-instance] g > *')
                  return shapes.length === 2 && [...shapes].every((shape) => getComputedStyle(shape)[name] === color)
                },
                field,
                value,
              )
              .catch(() => false)
          )
            return true
        }
        return false
      }, 'visible SVG ' + field)
    }
    const fill = await color('fill color', 'black')
    expect(fill.type).toBe('edit-component-batch')
    expect(fill.changes.map((change) => change.part).sort()).toEqual(['disc', 'disc', 'line', 'line'])
    await render('fill', 'rgb(0, 0, 0)')
    const stroke = await color('border color', 'white')
    expect(stroke.changes.map((change) => change.part).sort()).toEqual(['disc', 'line'])
    await render('stroke', 'rgb(255, 255, 255)')
    await page.click('button[aria-label="Reset fill"]')
    await render('fill', 'rgb(255, 0, 0)')
    await render('stroke', 'rgb(255, 255, 255)')
    await shortcut('z')
    await render('fill', 'rgb(0, 0, 0)')
    await pick(1)
    await (await page.waitForSelector('[data-fill="gradient"] [aria-label="Edit fill"]'))!.click()
    const gradient = await color('stop color', 'black')
    expect(gradient).toMatchObject({
      field: { style: 'background-image' },
      next: { value: expect.stringContaining('#000000') },
    })
    expect(await frameHtml()).toContain('#000000')
    await page.keyboard.press('Escape')
    await pick(2)
    // An icon that cannot be painted atomically still has layout controls.
    await page.waitForFunction(() =>
      document.querySelector('[data-slot="component-section"]')?.textContent?.includes('Stipple'),
    )
    await page.waitForSelector('input[aria-label="Width"]')
    expect(await page.$('input[aria-label="Fill color"],input[aria-label="Border color"]')).toBeNull()
    await pick(3)
    await (await page.waitForSelector('[data-fill="solid"] [aria-label="Edit fill"]'))!.click()
    await page.click('[aria-label="Fill type"] button:last-child')
    await clickByText('Use image link')
    const url = new URL('/logo.png', web.origin).href
    await page.type('[aria-label="Image URL"]', url)
    const [image] = await Promise.all([command(), page.keyboard.press('Enter')])
    const batch: { type: string; changes: { field: { style: string } }[] } = JSON.parse(
      image.request().postData()!,
    ).command
    expect(batch.type).toBe('edit-component-batch')
    expect(batch.changes.map((item) => item.field.style).sort()).toEqual([
      'background-color',
      'background-image',
      'background-position',
      'background-repeat',
      'background-size',
    ])
    await page.waitForSelector('[data-fill="image"]')
    const saved = await frameHtml()
    expect(saved).toContain('background-size: cover')
    expect(saved).toContain(url)
    // The parent still has its Design controls after its first override.
    expect(saved).toContain('>Featured</span>')
    await page.waitForSelector('button[aria-label="Reset background-size"]')
    await page.keyboard.press('Escape')
    await shortcut('z')
    await until(async () => !(await frameHtml()).includes(url), 'undo the entire linked image fill')
    await page.waitForSelector('[data-fill="solid"]')
  })

  // Both runs restart the server and drive dozens of edits, uploads and undos.
  // Allow for their combined time on shared runners. Each browser wait still has its own limit.
  const inspectorTimeout = 120_000
  it(
    'retries a guarded label, edits and resets choices, and keeps a conflicting draft',
    () => exerciseInspector(false),
    inspectorTimeout,
  )
  it('repeats the inspector matrix during a guarded-only cutover', () => exerciseInspector(true), inspectorTimeout)
  async function exerciseInspector(cutover: boolean) {
    // Run this same gesture against the actor with bun run test:actors.
    const actor = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
    if (actor) await enableActors()
    const created = await page.evaluate(async () => {
      const post = async (path: string, data: unknown) => {
        const response = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        })
        if (!response.ok) throw new Error(await response.text())
        return (await response.json()) as { id: string; component?: { id: string } }
      }
      const made = await post('/api/canvases', { name: 'Guarded properties' })
      const path = '/api/canvases/' + made.id
      await post(path + '/components', {
        name: 'Emblem',
        html: '<strong data-doop-prop="label">Default emblem</strong>',
      })
      await post(path + '/components', {
        name: 'RailItem',
        html: '<span><i data-doop-slot="icon">Default icon</i><b data-doop-prop="label">Home</b></span>',
      })
      await post(path + '/components', {
        name: 'NoteRow',
        html: '<span><i data-doop-name="Accessory holder" data-doop-slot="accessory"></i></span>',
      })
      await post(path + '/components', {
        name: 'DeepNote',
        html: '<b data-doop-prop="label">Nested</b>',
      })
      const caption = await post(path + '/components', {
        name: 'Caption',
        html: '<u data-doop-prop="label">Caption text</u>',
      })
      await post(path + '/components', { name: 'Glyph', html: '<b data-doop-prop="label">Stamp</b>' })
      const seal = await post(path + '/components', {
        name: 'Seal',
        html: '<span><em data-doop-name="Seal text" data-doop-part="caption" data-doop-prop="label">Replacement</em><doop-use component="Glyph" data-doop-part="stamp"></doop-use></span>',
      })
      await post(path + '/components', {
        name: 'Badge',
        html: '<a href="/buy?a=1&amp;b=2" data-doop-prop="href:url"><span data-doop-name="Title text" data-doop-part="title" data-doop-prop="label">Buy</span><span class="guarded-hint" data-doop-name="Hint text" data-doop-part="hint">Hint</span><i data-doop-if="visible">★</i><img data-doop-prop="art"><doop-use component="Emblem" label="Inner"></doop-use><doop-use data-doop-part="mark" component="Emblem"></doop-use><small data-doop-name="Note holder" data-doop-slot="note">Default</small><small data-doop-name="Message holder" data-doop-part="message" data-doop-slot="message">Hello</small><doop-use component="RailItem" label="Back"><template slot="icon"><i data-lucide="chevron-left"></i></template></doop-use></a>',
        props: [{ name: 'tone', type: 'enum', options: ['solid', 'ghost'], default: 'solid' }],
      })
      const frame = await post(path + '/frames', {
        name: 'Screen',
        x: 100,
        y: 100,
        width: 420,
        height: 320,
        html: `<!doctype html><html><head><style>.guarded-hint { display: inline !important }/*${'x '.repeat(4500)}*/</style></head><body><doop-use component="Badge" label="Old" overrides='{"hint":{"text":"Custom"},"mark":{"swap":"${seal.component!.id}"},"title":{"style":{"color":"red"}}}'><template slot="note"><b>My note</b><doop-use component="Caption"></doop-use><doop-use component="Caption" label="Neighbor"></doop-use><doop-use component="NoteRow"><template slot="accessory"><doop-use component="DeepNote"></doop-use></template></doop-use></template></doop-use><h1>Title</h1></body></html>`,
      })
      return { canvasId: made.id, frameId: frame.id, sealId: seal.component!.id, captionId: caption.component!.id }
    })
    canvasId = created.canvasId
    frameId = created.frameId
    await page.goto('about:blank')
    await server.settleWrites()
    const { dataDir, port } = server
    await server.stop({ keepData: true })
    server = await startServer(
      {
        PORT: String(port),
        BETTER_AUTH_URL: web.origin,
        DOOP_TEST_COMPONENT_CUTOVER: String(cutover),
      },
      dataDir,
    )
    const opened = performance.now()
    const sourceRead = page.waitForResponse(
      (response) => response.url().includes('/frame-views?') && response.url().includes('renderer=worker'),
    )
    await page.goto(`${web.origin}/c/${canvasId}`)
    await page.waitForSelector('[data-slot="frame-section-heading"]')
    await switchTab('Layers')
    await (await page.waitForSelector(`[data-row-key="${frameId}"]`))!.click()
    const icon = await page.waitForSelector(`[data-row-key^="${frameId}|"] [data-component-icon="instance"]`)
    await icon!.evaluate((el) => el.closest<HTMLElement>('[data-row-key]')!.click())
    const selector = '[data-slot="component-section"] input[aria-label="label"]'
    const field = await page.waitForSelector(selector)
    expect(page.workers().some((worker) => worker.url().includes('frameRender.worker'))).toBe(true)
    expect((await (await sourceRead).json()).views[0]).toMatchObject({
      kind: 'source',
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    const firstEditable = Math.round(performance.now() - opened)
    let framePaintMs: number | undefined
    if (cutover && process.env.COMPONENT_METRICS === '1') {
      const navigation = await page.evaluate(() => performance.timeOrigin)
      // Chrome gives each document its own clock. Use only the loaded
      // design iframe, excluding the editor shell and preview thumbnails.
      await until(async () => {
        for (const child of page.frames()) {
          if (child === page.mainFrame()) continue
          const paint = await child
            .evaluate(() => {
              if (document.querySelector('a [data-doop-part="title"]')?.textContent !== 'Old') return
              const entry = performance.getEntriesByName('first-contentful-paint', 'paint')[0]
              return entry && performance.timeOrigin + entry.startTime
            })
            .catch(() => undefined)
          if (paint && paint >= navigation) {
            framePaintMs = Math.round(paint - navigation)
            return true
          }
        }
        return false
      }, 'the loaded design iframe to report first contentful paint')
    }
    const commands: {
      type: string
      requestId: string
      instanceId: string
      componentId: string
      revision: number
      targetRequestId?: string
    }[] = []
    const requests = new WeakMap<HTTPRequest, number>()
    const elapsed: number[] = []
    const legacy: HTTPRequest[] = []
    const responded = (res: import('puppeteer-core').HTTPResponse) => {
      const start = requests.get(res.request())
      if (start !== undefined && res.ok()) elapsed.push(performance.now() - start)
    }
    page.on('response', responded)
    const observe = (req: HTTPRequest) => {
      if (req.method() === 'PATCH' && req.url().endsWith('/instances')) legacy.push(req)
      if (req.url().endsWith('/component-property')) {
        commands.push(JSON.parse(req.postData()!).command)
        requests.set(req, performance.now())
      }
    }
    const patch = async (suffix: string, body: unknown) =>
      page.evaluate(
        async (path, data) => {
          const response = await fetch(path, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          })
          if (!response.ok) throw new Error(await response.text())
        },
        '/api/frames/' + frameId + suffix,
        body,
      )
    const read = (label: string) =>
      page.waitForFunction(
        (sel, value) => {
          const input = document.querySelector<HTMLInputElement>(sel)
          return input?.value === value && !input.disabled && !input.readOnly
        },
        {},
        selector,
        label,
      )
    const emblem = (html: string) => html.match(/<strong[^>]*>Inner<\/strong>/)?.[0]
    const originalChild = emblem(await frameHtml())
    expect(originalChild).toContain('data-doop-id=')
    page.on('request', observe)
    try {
      await page.evaluate(() => {
        const original = window.fetch
        window.fetch = async (...args) => {
          const response = await original(...args)
          if (response.ok && response.url.endsWith('/component-property')) {
            window.fetch = original
            throw new TypeError('Response lost after commit')
          }
          return response
        }
      })
      await field!.click({ count: 3 })
      await field!.type('Sign up')
      await page.keyboard.press('Enter')
      await until(async () => commands.length >= 2, 'retry with the same request')
      await read('Sign up')
      expect(commands).toHaveLength(2)
      expect(commands[0]).toMatchObject({ type: 'set-component-property', expectedValue: 'Old' })
      expect(commands[0]!.requestId.split(':')[0]).toBe(actor ? 'actor' : 'server')
      expect(commands[1]).toEqual(commands[0])
      const saved = await frameHtml()
      expect(saved).toContain('>Sign up</span>')
      expect(saved).toContain('style="color: red"')
      expect(saved).toContain('>Custom</span>')
      expect(emblem(saved)).toBe(originalChild)
      expect(saved).toContain('>My note</b>')
      await patch('', { html: saved.replace('>Title<', '>Collaborator<').replace('>My note<', '>Their note<') })
      await server.settleWrites()
      // The live update can precede the undo acknowledgement. Redo
      // becomes available only once the first history step has settled.
      const editAndWait = async (action: () => Promise<unknown>) => {
        const answer = page.waitForResponse(
          (r) => r.url().endsWith('/component-property') && r.request().method() === 'PATCH',
        )
        await action()
        const response = await answer
        expect(response.status()).toBe(200)
        return response.json() as Promise<unknown>
      }
      const reverse = (redo = false) => editAndWait(() => shortcut('z', redo))
      await reverse()
      await read('Old')
      expect(await frameHtml()).toContain('>Collaborator<')
      expect(await frameHtml()).toContain('>Their note</b>')
      expect(emblem(await frameHtml())).toBe(originalChild)
      // Make the frame large enough to exercise the worker during redo.
      expect(await reverse(true)).toMatchObject({ patch: { reference: { after: expect.stringContaining('Sign up') } } })
      await read('Sign up')
      expect(emblem(await frameHtml())).toBe(originalChild)
      expect(commands[2]).toMatchObject({ type: 'reverse-component-property', targetRequestId: commands[0]!.requestId })
      expect(commands[3]).toMatchObject({ type: 'reverse-component-property', targetRequestId: commands[2]!.requestId })
      // Clearing pins an empty label. Only Reset resumes inheritance.
      await page.click(selector, { count: 3 })
      await page.keyboard.press('Backspace')
      await page.keyboard.press('Enter')
      await read('')
      expect(commands.at(-1)).toMatchObject({ next: { kind: 'literal', value: '' } })
      const section = '[data-slot="component-section"]'
      const resetButton = (name: string) => page.locator(`${section} button[aria-label="Reset ${name}"]`)
      await resetButton('label').click()
      await read('Buy')
      expect(commands.at(-1)).toMatchObject({ next: { kind: 'inherit' } })
      expect(await frameHtml()).toContain('>Buy</span>')
      const tone = section + ' select[aria-label="tone"]'
      const toggle = section + ' [role="switch"][aria-label="visible"]'
      const reset = (name: string) => editAndWait(() => resetButton(name).click())
      // Use the actual nested Layers row. Parent and child both bind "label".
      const layer = `[data-row-key^="${frameId}|"]`
      const instanceRow = (name: string) =>
        page.waitForFunction(
          (selector, value) =>
            [...document.querySelectorAll<HTMLElement>(selector)].find(
              (el) => el.querySelector('[data-component-icon="instance"]') && el.textContent?.includes(value),
            )!,
          { timeout: 8000 },
          layer,
          name,
        )
      const selectInstance = async (name: string) => {
        await (await instanceRow(name)).evaluate((el) => el.click())
      }
      await page.evaluate((selector) => {
        const rows = [...document.querySelectorAll<HTMLElement>(selector)].filter((el) =>
          el.querySelector('[data-component-icon="instance"]'),
        )
        if (rows.length === 1) rows[0]!.querySelector<HTMLElement>('[data-icon]')!.click()
      }, layer)
      await selectInstance('RailItem')
      await read('Back')
      const beforeRail = await frameHtml()
      await page.click(selector, { count: 3 })
      await page.keyboard.type('Next')
      await editAndWait(() => page.keyboard.press('Enter'))
      await read('Next')
      expect(await frameHtml()).toContain('data-lucide="chevron-left"')
      expect(await frameHtml()).toContain('>Next</b>')
      await reverse()
      await until(async () => (await frameHtml()) === beforeRail, 'undo configured slot child edit')
      await selectInstance('Emblem')
      await read('Inner')
      // The parent supplies the label. Editing a style must not pin it.
      expect(await page.$(section + ' button[aria-label^="Reset "]')).toBeNull()
      await (await page.waitForSelector('input[aria-label="Width"]'))!.click({ count: 3 })
      await page.keyboard.type('160')
      await editAndWait(() => page.keyboard.press('Enter'))
      expect(await frameHtml()).toContain('width: 160px')
      await read('Inner')
      await editAndWait(() => page.locator('button[aria-label="Reset width"]').click())
      expect(emblem(await frameHtml())).toBe(originalChild)
      await page.click(selector, { count: 3 })
      await page.keyboard.type('Child')
      await editAndWait(() => page.keyboard.press('Enter'))
      await read('Child')
      expect(commands.at(-1)).toMatchObject({
        instanceId: originalChild!.match(/data-doop-id="([^"]+)"/)![1],
        parent: { instanceId: commands[0]!.instanceId, part: originalChild!.match(/data-doop-part="([^"]+)"/)![1] },
        property: 'label',
        expected: { kind: 'inherit' },
        expectedValue: 'Inner',
        next: { kind: 'literal', value: 'Child' },
      })
      expect(await frameHtml()).toContain('>Child</strong>')
      expect(await frameHtml()).toContain('>Buy</span>')
      await reverse()
      await read('Inner')
      expect(emblem(await frameHtml())).toBe(originalChild)
      await reverse(true)
      await read('Child')
      await selectInstance('Seal')
      await read('Replacement')
      await page.click(selector, { count: 3 })
      await page.keyboard.type('Swapped')
      await editAndWait(() => page.keyboard.press('Enter'))
      await read('Swapped')
      expect(commands.at(-1)).toMatchObject({
        componentId: created.sealId,
        parent: { instanceId: commands[0]!.instanceId, part: 'mark' },
        expectedValue: 'Replacement',
      })
      const sealId = commands.at(-1)!.instanceId
      expect(await frameHtml()).toContain('>Swapped</em>')
      expect(await frameHtml()).toContain('>Child</strong>')
      await reverse()
      await read('Replacement')
      await reverse(true)
      await read('Swapped')
      const reveal = (container: string, child: string) =>
        page.evaluate(
          (selector, container, child) => {
            const rows = [...document.querySelectorAll<HTMLElement>(selector)]
            if (
              rows.some((el) => el.textContent?.includes(child) && el.querySelector('[data-component-icon="instance"]'))
            )
              return
            rows
              .find((el) => el.textContent?.includes(container))
              ?.querySelector<HTMLElement>('[data-icon]')
              ?.click()
          },
          layer,
          container,
          child,
        )
      await reveal('Seal', 'Glyph')
      await selectInstance('Glyph')
      await read('Stamp')
      await page.click(selector, { count: 3 })
      await page.keyboard.type('Inside')
      await editAndWait(() => page.keyboard.press('Enter'))
      await read('Inside')
      expect(commands.at(-1)).toMatchObject({
        parent: {
          instanceId: commands[0]!.instanceId,
          part: 'mark',
          through: [{ instanceId: sealId, componentId: created.sealId, part: 'stamp' }],
        },
        expectedValue: 'Stamp',
      })
      expect(await frameHtml()).toContain('>Inside</b>')
      expect(await frameHtml()).toContain('style="color: red"')
      expect(await frameHtml()).toContain('>Custom</span>')
      expect(await frameHtml()).toContain('>Swapped</em>')
      await reverse()
      await read('Stamp')
      await reverse(true)
      await read('Inside')
      await (await instanceRow('Seal')).click({ button: 'right' })
      await editAndWait(() => clickByText('Reset overrides', '[data-slot="context-menu-content"]'))
      expect(commands.at(-1)).toMatchObject({
        type: 'reset-component-instance',
        instanceId: sealId,
        componentId: created.sealId,
        parent: { instanceId: commands[0]!.instanceId, part: 'mark' },
        expectedInstance: '{"parts":{"stamp":{"use":{"props":{"label":"Inside"}}}},"props":{"label":"Swapped"}}',
      })
      const checkSeal = async (changed: boolean) => {
        const html = await frameHtml()
        expect(html).toContain(changed ? '>Swapped</em>' : '>Replacement</em>')
        expect(html).toContain(changed ? '>Inside</b>' : '>Stamp</b>')
        expect(html).toContain('>Child</strong>')
        expect(html).toContain('>Their note</b>')
        expect(html).toContain('>Custom</span>')
      }
      await checkSeal(false)
      await reverse()
      await checkSeal(true)
      await reverse(true)
      await checkSeal(false)
      await reverse()
      await checkSeal(true)
      const swapField = section + ' select[aria-label="Swap"]'
      const dialog = '[data-slot="confirm-dialog"]'
      await selectInstance('Seal')
      await read('Swapped')
      const choices = await page.$eval(swapField, (el) =>
        Array.from((el as HTMLSelectElement).options).map((o) => o.text),
      )
      expect(choices).toContain('Caption')
      expect(choices).not.toContain('Badge')
      const beforeSwap = commands.length
      await page.select(swapField, created.captionId)
      await clickByText('Cancel', dialog)
      await page.waitForSelector(dialog, { hidden: true })
      expect(commands).toHaveLength(beforeSwap)
      await checkSeal(true)
      await page.select(swapField, created.captionId)
      await editAndWait(() => clickByText('Swap', dialog))
      expect(commands.at(-1)).toMatchObject({
        type: 'swap-component-child',
        instanceId: sealId,
        componentId: created.sealId,
        replacement: { componentId: created.captionId },
        expectedInstance: '{"parts":{"stamp":{"use":{"props":{"label":"Inside"}}}},"props":{"label":"Swapped"}}',
      })
      await read('Caption text')
      const checkCaption = async () => {
        const html = await frameHtml()
        expect(html).not.toContain('>Swapped</em>')
        expect(html).not.toContain('>Inside</b>')
        expect(html).toContain('>Child</strong>')
        expect(html).toContain('>Neighbor</u>')
        expect(await page.$eval(swapField, (el) => (el as HTMLSelectElement).value)).toBe(created.captionId)
      }
      await checkCaption()
      await reverse()
      await read('Swapped')
      await checkSeal(true)
      await reverse(true)
      await read('Caption text')
      await checkCaption()
      await reverse()
      await read('Swapped')
      await checkSeal(true)
      const hint = await page.waitForFunction(
        (selector) =>
          [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.includes('Hint text'))!,
        { timeout: 8000 },
        layer,
      )
      await hint.click({ button: 'right' })
      const menu = await page.waitForSelector('[data-slot="context-menu-content"]')
      const text = await menu!.evaluate((el) => el.textContent ?? '')
      expect(text).toContain('Reset overrides')
      expect(text).toContain('Detach instance')
      for (const item of ['Reset this element', 'Duplicate', 'Delete element', 'Flip horizontal', 'Cut'])
        expect(text).not.toContain(item)
      await page.keyboard.press('Escape')
      await hint.evaluate((el) => el.click())
      const preserved = await frameHtml()
      const attempts = commands.length
      await shortcut('d')
      await shortcut('b')
      await page.keyboard.press('ArrowRight')
      await page.keyboard.press('Backspace')
      expect(await frameHtml()).toBe(preserved)
      expect(commands).toHaveLength(attempts)
      const elementText = section + ' input[aria-label="Element text"]'
      const readText = (value: string, field = elementText) =>
        page.waitForFunction(
          (sel, value) => {
            const input = document.querySelector<HTMLInputElement>(sel)
            return input?.value === value && !input.disabled && !input.readOnly
          },
          {},
          field,
          value,
        )
      await page.waitForSelector(section + ' input[aria-label="label"]')
      await readText('Custom')
      await page.waitForSelector(section + ' header button[aria-label="Go to main"] svg')
      await page.waitForSelector(section + ' header button[aria-label="Detach"] svg')
      await reset('Element text')
      await readText('Hint')
      await page.click(elementText, { count: 3 })
      await page.keyboard.type('A & B')
      await editAndWait(() => page.keyboard.press('Enter'))
      await readText('A & B')
      expect(commands.at(-1)).toMatchObject({
        type: 'set-component-part-field',
        part: 'hint',
        field: 'text',
        expectedValue: 'Hint',
        expected: { kind: 'inherit' },
        next: { kind: 'literal', value: 'A & B' },
      })
      expect(await frameHtml()).toContain('>A &amp; B</span>')
      const firstText = commands.at(-1)!
      await reverse()
      await readText('Hint')
      await reverse(true)
      await readText('A & B')
      const display = 'select[aria-label="Display"]'
      const position = 'select[aria-label="Position type"]'
      const selectStyle = (selector: string, value: string) => editAndWait(() => page.select(selector, value))
      const readStyle = (sel: string, value: string) =>
        page.waitForFunction(
          (sel, value) => {
            const control = document.querySelector<HTMLSelectElement>(sel)
            return control?.value === value && !control.disabled
          },
          {},
          sel,
          value,
        )
      await readStyle(display, 'inline')
      await selectStyle(display, 'block')
      expect(commands.at(-1)).toMatchObject({
        type: 'set-component-part-field',
        part: 'hint',
        field: { style: 'display' },
        expectedValue: null,
        next: { kind: 'literal', value: 'block !important' },
      })
      await readStyle(display, 'block')
      await selectStyle(position, 'relative')
      expect(commands.at(-1)).toMatchObject({
        part: 'hint',
        field: { style: 'position' },
        next: { kind: 'literal', value: 'relative' },
      })
      await readStyle(position, 'relative')
      expect(await frameHtml()).toContain('style="display: block !important; position: relative"')
      await reverse()
      await readStyle(position, 'static')
      for (const [control, style, value] of [
        ['[role="switch"][aria-label="Clip content"]', 'overflow', 'hidden'],
        ['[aria-label="Text alignment"] [aria-label="Align center"]', 'text-align', 'center'],
        ['button[aria-label="Hide element"]', 'visibility', 'hidden'],
      ] as const) {
        await editAndWait(() => page.click(control))
        expect(commands.at(-1)).toMatchObject({
          type: 'set-component-part-field',
          part: 'hint',
          field: { style },
          next: { kind: 'literal', value },
        })
        await until(async () => (await frameHtml()).includes(style + ': ' + value), 'set ' + style)
        await reverse()
        await until(async () => !(await frameHtml()).includes(style + ': ' + value), 'undo ' + style)
      }
      await readStyle(display, 'block')
      await reverse()
      await readStyle(display, 'inline')
      await readText('A & B')
      await page.click(elementText, { count: 3 })
      await page.keyboard.press('Backspace')
      await editAndWait(() => page.keyboard.press('Enter'))
      await readText('')
      expect(commands.at(-1)).toMatchObject({ field: 'text', next: { kind: 'literal', value: '' } })
      await reset('Element text')
      await readText('Hint')
      expect(commands.at(-1)).toMatchObject({
        part: 'hint',
        field: 'text',
        expected: { kind: 'literal', value: '' },
        next: { kind: 'inherit' },
      })
      expect(await frameHtml()).toContain('>Inside</b>')
      // A live field edit during typing must conflict with the captured
      // observation, keeping the local draft until the user discards it.
      await page.click(elementText, { count: 3 })
      await page.keyboard.type('My hint')
      await patch('/component-property', {
        command: {
          ...firstText,
          requestId: firstText.requestId + '-other',
          next: { kind: 'literal', value: 'Their hint' },
        },
      })
      await until(async () => (await frameHtml()).includes('>Their hint</span>'), 'the other hint')
      await page.keyboard.press('Enter')
      await page.waitForSelector(elementText + '[readonly]:enabled')
      expect(await page.$eval(elementText, (el) => (el as HTMLInputElement).value)).toBe('My hint')
      expect(commands.at(-1)).toMatchObject({
        expected: { kind: 'inherit' },
        next: { kind: 'literal', value: 'My hint' },
      })
      expect(await frameHtml()).toContain('>Their hint</span>')
      await clickByText('Discard draft', section)
      await readText('Their hint')
      await reset('Element text')
      await readText('Hint')
      await reveal('Seal', 'Glyph')
      const titleRow = await page.waitForFunction(
        (selector) =>
          [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.includes('Title text'))!,
        { timeout: 8000 },
        layer,
      )
      await titleRow.evaluate((el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
      const captionRow = await page.waitForFunction(
        (selector) =>
          [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.includes('Seal text'))!,
        { timeout: 8000 },
        layer,
      )
      await captionRow.evaluate((el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
      await page.waitForSelector(section, { hidden: true })
      await readStyle(display, 'inline')
      await selectStyle(display, 'block')
      expect(commands.at(-1)).toMatchObject({
        type: 'edit-component-batch',
        changes: expect.arrayContaining([
          expect.objectContaining({
            instanceId: commands[0]!.instanceId,
            part: 'hint',
            next: { kind: 'literal', value: 'block !important' },
          }),
          expect.objectContaining({
            instanceId: commands[0]!.instanceId,
            part: 'title',
            next: { kind: 'literal', value: 'block' },
          }),
          expect.objectContaining({ instanceId: sealId, part: 'caption', next: { kind: 'literal', value: 'block' } }),
        ]),
      })
      await readStyle(display, 'block')
      expect(await frameHtml()).toContain('style="display: block !important"')
      expect(await frameHtml()).toContain('style="display: block"')
      await reverse()
      await readStyle(display, 'inline')
      expect(await frameHtml()).not.toContain('style="display: block')
      const messageRow = await page.waitForFunction(
        (selector) =>
          [...document.querySelectorAll<HTMLElement>(selector)].find((el) =>
            el.textContent?.includes('Message holder'),
          )!,
        { timeout: 8000 },
        layer,
      )
      await messageRow.evaluate((el) => el.click())
      const message = section + ' input[aria-label="Slot text"]'
      await readText('Hello', message)
      await page.click(message, { count: 3 })
      await page.keyboard.type('New & linked')
      await editAndWait(() => page.keyboard.press('Enter'))
      await readText('New & linked', message)
      expect(commands.at(-1)).toMatchObject({
        type: 'set-component-slot-text',
        instanceId: commands[0]!.instanceId,
        slotName: 'message',
        expectedText: 'Hello',
        next: 'New & linked',
      })
      expect(await frameHtml()).toContain('>New &amp; linked</small>')
      await reverse()
      await readText('Hello', message)
      await reverse(true)
      await readText('New & linked', message)
      await reset('Slot text')
      await readText('Hello', message)
      expect(commands.at(-1)).toMatchObject({
        type: 'set-component-slot-text',
        slotName: 'message',
        expectedText: 'New & linked',
        next: 'Hello',
      })
      expect(await frameHtml()).toContain('>Their note</b>')
      const slotArea = section + ' textarea[aria-label="New slot HTML"]'
      await clickByText('Advanced slot HTML…', section)
      await page.waitForSelector(slotArea)
      await page.type(slotArea, '<em>Rich replacement</em>')
      await editAndWait(() => clickByText('Replace contents', section))
      expect(commands.at(-1)).toMatchObject({
        type: 'edit-component-overrides',
        instanceId: commands[0]!.instanceId,
        changes: { parts: { message: { slot: '<em>Rich replacement</em>' } } },
      })
      expect(await frameHtml()).toContain('<em>Rich replacement</em>')
      expect(await frameHtml()).toContain('>Their note</b>')
      await reverse()
      await readText('Hello', message)
      await reverse(true)
      expect(await frameHtml()).toContain('<em>Rich replacement</em>')
      await reverse()
      await readText('Hello', message)
      // A second edit while the replacement is being drafted cannot
      // retarget the original replacement onto the newer contents.
      await clickByText('Advanced slot HTML…', section)
      await page.type(slotArea, '<b>My draft</b>')
      await page.click(message, { count: 3 })
      await page.keyboard.type('More recent')
      await editAndWait(() => page.keyboard.press('Enter'))
      await readText('More recent', message)
      await clickByText('Replace contents', section)
      await page.waitForFunction((sel) => document.querySelector<HTMLTextAreaElement>(sel)?.readOnly, {}, slotArea)
      expect(await page.$eval(slotArea, (el) => (el as HTMLTextAreaElement).value)).toBe('<b>My draft</b>')
      expect(await frameHtml()).toContain('>More recent</small>')
      await selectInstance('Badge')
      const recovery = '[data-slot="slot-draft-recovery"]'
      await page.waitForSelector(recovery + ' textarea[readonly]')
      expect(await page.$eval(recovery + ' textarea', (el) => (el as HTMLTextAreaElement).value)).toBe(
        '<b>My draft</b>',
      )
      await clickByText('Discard draft', recovery)
      await page.waitForSelector(recovery, { hidden: true })
      await reverse()
      expect(await frameHtml()).toContain('>Hello</small>')
      await reveal('Note holder', 'Caption')
      await reveal('NoteRow', 'DeepNote')
      await reveal('Accessory holder', 'DeepNote')
      await selectInstance('DeepNote')
      await read('Nested')
      const beforeDeep = await frameHtml()
      await page.click(selector, { count: 3 })
      await page.keyboard.type('Deep edit')
      await editAndWait(() => page.keyboard.press('Enter'))
      await read('Deep edit')
      expect(commands.at(-1)).toMatchObject({
        parent: { slotName: 'note', through: [{ slotName: 'accessory' }] },
        expectedValue: 'Nested',
      })
      expect(await frameHtml()).toContain('>Deep edit</b>')
      await reverse()
      await until(async () => (await frameHtml()) === beforeDeep, 'undo nested slot edit')
      await selectInstance('Caption')
      await read('Caption text')
      expect(await page.$(swapField)).toBeNull()
      // The adjacent NoteRow owns another slot. Its contents must survive
      // both the placed Caption's visual overrides and its property edits.
      const beforeWidth = await frameHtml()
      await (await page.waitForSelector('input[aria-label="Width"]'))!.click({ count: 3 })
      await page.keyboard.type('124')
      await editAndWait(() => page.keyboard.press('Enter'))
      expect(commands.at(-1)).toMatchObject({
        componentId: created.captionId,
        parent: { slotName: 'note' },
        field: { style: 'width' },
      })
      expect(await frameHtml()).toContain('width: 124px')
      expect(await frameHtml()).toContain('>Nested</b>')
      await read('Caption text')
      await reverse()
      await until(async () => (await frameHtml()) === beforeWidth, 'undo placed width')
      await page.click(selector, { count: 3 })
      await page.keyboard.type('Slot edit')
      await editAndWait(() => page.keyboard.press('Enter'))
      await read('Slot edit')
      expect(commands.at(-1)).toMatchObject({
        componentId: created.captionId,
        parent: { instanceId: commands[0]!.instanceId, slotName: 'note', part: expect.any(String) },
        expectedValue: 'Caption text',
      })
      expect(await frameHtml()).toContain('>Slot edit</u>')
      expect(await frameHtml()).toContain('>Neighbor</u>')
      await reverse()
      await read('Caption text')
      await reverse(true)
      await read('Slot edit')
      await selectInstance('Badge')
      await read('Buy')
      await editAndWait(() => page.select(tone, 'ghost'))
      expect(await frameHtml()).toContain('>Child</strong>')
      expect(await frameHtml()).toContain('>Swapped</em>')
      await page.waitForSelector(tone + ':enabled')
      await selectInstance('Caption')
      await read('Slot edit')
      await reset('label')
      await read('Caption text')
      expect(await frameHtml()).toContain('>Neighbor</u>')
      expect(await frameHtml()).toContain('>Swapped</em>')
      await selectInstance('Seal')
      await read('Swapped')
      await reset('label')
      await read('Replacement')
      expect(await frameHtml()).toContain('>Replacement</em>')
      expect(await frameHtml()).toContain('>Inside</b>')
      await reveal('Seal', 'Glyph')
      await selectInstance('Glyph')
      await read('Inside')
      await reset('label')
      await read('Stamp')
      expect(await frameHtml()).toContain('>Their note</b>')
      expect(await frameHtml()).toContain('>Child</strong>')
      await selectInstance('Emblem')
      await read('Child')
      await reset('label')
      await read('Inner')
      expect(emblem(await frameHtml())).toBe(originalChild)
      expect(await frameHtml()).toContain('data-tone="ghost"')
      await selectInstance('Badge')
      await read('Buy')
      await reset('tone')
      await page.waitForSelector(tone + ':enabled')
      await editAndWait(() => page.select(tone, 'ghost'))
      expect(commands.at(-1)).toMatchObject({
        property: 'tone',
        expected: { kind: 'inherit' },
        expectedValue: 'solid',
        next: { kind: 'literal', value: 'ghost' },
      })
      expect(await frameHtml()).toContain('data-tone="ghost"')
      await reverse()
      expect(await frameHtml()).toContain('data-tone="solid"')
      await reverse(true)
      expect(await frameHtml()).toContain('data-tone="ghost"')
      await page.waitForSelector(tone + ':enabled')
      await reset('tone')
      expect(commands.at(-1)).toMatchObject({ property: 'tone', next: { kind: 'inherit' } })
      expect(await frameHtml()).toContain('data-tone="solid"')
      await editAndWait(() => page.click(toggle))
      expect(commands.at(-1)).toMatchObject({
        property: 'visible',
        expected: { kind: 'inherit' },
        expectedValue: 'true',
        next: { kind: 'literal', value: 'false' },
      })
      expect(await frameHtml()).not.toContain('★')
      await page.waitForSelector(toggle + '[aria-checked="false"]:enabled')
      await reset('visible')
      expect(commands.at(-1)).toMatchObject({ property: 'visible', next: { kind: 'inherit' } })
      expect(await frameHtml()).toContain('★')
      const link = section + ' input[aria-label="url"]'
      await page.click(link, { count: 3 })
      await page.keyboard.type('/offer')
      await editAndWait(() => page.keyboard.press('Enter'))
      expect(commands.at(-1)).toMatchObject({
        property: 'url',
        expectedValue: '/buy?a=1&b=2',
        next: { kind: 'literal', value: '/offer' },
      })
      expect(await frameHtml()).toContain('href="/offer"')
      await reset('url')
      expect(await frameHtml()).toContain('href="/buy?a=1&amp;b=2"')

      // Reset the owner as one operation, including the filled note,
      // its two placed captions, local fields and a swapped child.
      const beforeSlotReset = await frameHtml()
      await (await instanceRow('Badge')).click({ button: 'right' })
      await editAndWait(() => clickByText('Reset overrides', '[data-slot="context-menu-content"]'))
      expect(commands.at(-1)).toMatchObject({ type: 'reset-component-slot-owner', instanceId: commands[0]!.instanceId })
      await until(async () => (await frameHtml()).includes('>Default</small>'), 'reset slot owner')
      const defaults = await frameHtml()
      expect(defaults).not.toContain('>Their note</b>')
      expect(defaults).not.toContain(created.captionId)
      expect(defaults).not.toContain(created.sealId)
      await reverse()
      await until(async () => (await frameHtml()) === beforeSlotReset, 'restore rich slots and assigned children')
      await reverse(true)
      await until(async () => (await frameHtml()) === defaults, 'redo whole slot reset')
      await reverse()
      await until(async () => (await frameHtml()) === beforeSlotReset, 'restore slot owner again')
      const beforeDetach = await frameHtml()
      await selectInstance('Badge')
      await read('Buy')
      await page.click('[role="tab"][id$="-trigger-html"]')
      await page.waitForSelector('[role="tabpanel"] textarea[readonly]')
      await page.click('[role="tab"][id$="-trigger-design"]')
      expect(await frameHtml()).toBe(beforeDetach)
      await editAndWait(() => page.click(section + ' button[aria-label="Detach"]'))
      const cut = commands.at(-1)!
      expect(cut).toMatchObject({ type: 'detach-component-instance', instanceId: commands[0]!.instanceId })
      await until(async () => (await frameHtml()).includes('data-doop-detached-from='), 'guarded detach')
      const plain = await frameHtml()
      expect(plain).toContain('>Their note</b>')
      expect(plain).toContain('>Neighbor</u>')
      expect(plain).toContain('data-doop-instance="' + created.sealId + '"')
      expect(plain).toContain('data-doop-id="' + sealId + '"')
      await reverse()
      expect(commands.at(-1)).toMatchObject({ type: 'reverse-component-property', targetRequestId: cut.requestId })
      await until(async () => (await frameHtml()) === beforeDetach, 'restore detached instance')
      await reverse(true)
      await until(async () => (await frameHtml()) === plain, 'redo detach')
      await reverse()
      await until(async () => (await frameHtml()) === beforeDetach, 'relink after redo')
      await selectInstance('Badge')
      await read('Buy')
      const image = section + ' button[aria-label="art"]'
      const upload = async () => {
        await page.click(image)
        const file = await page.waitForSelector('[aria-label="Image fill settings"] input[type="file"]')
        await file!.evaluate(async (input) => {
          const png = await new Promise<Blob>((done) => document.createElement('canvas').toBlob((blob) => done(blob!)))
          const transfer = new DataTransfer()
          transfer.items.add(new File([png], 'image.png', { type: 'image/png' }))
          ;(input as HTMLInputElement).files = transfer.files
          input.dispatchEvent(new Event('change', { bubbles: true }))
        })
      }
      await editAndWait(upload)
      expect(commands.at(-1)).toMatchObject({
        property: 'art',
        expectedValue: null,
        next: { kind: 'literal', value: expect.any(String) },
      })
      await page.waitForSelector(image + ':enabled img')
      if (await page.$(image + '[aria-expanded="true"]')) await page.click(image)
      const asset = await page.$eval(image + ' img', (el) => el.getAttribute('src'))
      expect(asset).toBeTruthy()
      expect(await frameHtml()).toContain('src="' + asset + '"')
      await reverse()
      await page.waitForSelector(image + ' img', { hidden: true })
      expect(await frameHtml()).not.toContain(asset!)
      await reverse(true)
      await page.waitForSelector(image + ':enabled img')
      expect(await frameHtml()).toContain('src="' + asset + '"')
      await page.click(image)
      await editAndWait(() => clickByText('Remove image'))
      expect(commands.at(-1)).toMatchObject({ property: 'art', next: { kind: 'literal', value: '' } })
      await reset('art')
      expect(commands.at(-1)).toMatchObject({ property: 'art', expectedValue: '', next: { kind: 'inherit' } })
      await page.waitForSelector(image + ' img', { hidden: true })

      // Hold a real upload until a collaborator has replaced both fields.
      await page.evaluate(() => {
        const original = window.fetch
        window.fetch = async (...args) => {
          const response = await original(...args)
          if (response.url.endsWith('/assets') && response.ok) {
            window.fetch = original
            await new Promise<void>((done) => {
              window.addEventListener('finish-upload', () => done(), { once: true })
              document.body.dataset.upload = 'waiting'
            })
          }
          return response
        }
      })
      const pending = page.waitForResponse((r) => r.url().endsWith('/assets') && r.request().method() === 'POST')
      await upload()
      const { url: draftUrl } = await (await pending).json()
      await page.waitForSelector('body[data-upload="waiting"]')
      await page.click(selector, { count: 3 })
      await page.keyboard.type('My draft')
      const { instanceId, componentId, revision } = commands[0]!
      const stale = { changes: [{ instanceId, props: { label: 'Theirs', art: '/other.png' } }] }
      if (cutover) {
        expect(legacy).toHaveLength(0)
        await expect(patch('/instances', stale)).rejects.toThrow('guarded component command')
        const baseVersion = (await canvas()).frames.find((f) => f.id === frameId)!.updatedAt
        const target = {
          type: 'set-component-property',
          instanceId,
          componentId,
          revision,
          expected: { kind: 'inherit' },
        }
        await patch('/component-property', {
          command: {
            type: 'edit-component-batch',
            canvasId,
            frameId,
            baseVersion,
            requestId: commands[0]!.requestId + '-collaborator',
            changes: [
              { ...target, property: 'label', expectedValue: 'Buy', next: { kind: 'literal', value: 'Theirs' } },
              { ...target, property: 'art', expectedValue: null, next: { kind: 'literal', value: '/other.png' } },
            ],
          },
        })
      } else await patch('/instances', stale)
      await page.waitForSelector(image + ' img[src="/other.png"]')
      await page.evaluate(() => window.dispatchEvent(new Event('finish-upload')))
      await page.keyboard.press('Enter')
      await page.waitForFunction(
        (scope) =>
          [...document.querySelectorAll(scope + ' button')].filter((el) => el.textContent === 'Discard draft')
            .length === 2,
        {},
        section,
      )
      expect(await frameHtml()).toContain('src="/other.png"')
      expect(await page.$eval(image + ' img', (el) => el.getAttribute('src'))).toBe(draftUrl)
      expect(await page.$eval(selector, (el) => (el as HTMLInputElement).value)).toBe('My draft')
      expect(await frameHtml()).toContain('>Theirs</span>')
      await clickByText('Discard draft', section)
      await clickByText('Discard draft', section)
      await page.waitForSelector(image + ' img[src="/other.png"]')
      await read('Theirs')
      // Older clients may stamp the template root key on the instance.
      // The next edit must still go through the guarded writer.
      const count = commands.length
      await page.click(selector, { count: 3 })
      await page.keyboard.type('Again')
      await page.keyboard.press('Enter')
      await until(
        async () => (await frameHtml()).includes('>Again</span>'),
        'the edit after discarding the stale draft',
      )
      expect(commands).toHaveLength(count + 1)
      expect(legacy).toHaveLength(1)
      expect(commands.at(-1)).toMatchObject({
        type: 'set-component-property',
        property: 'label',
        expectedValue: 'Theirs',
      })
      if (cutover) {
        elapsed.sort((a, b) => a - b)
        if (process.env.COMPONENT_METRICS === '1') {
          expect(elapsed.length).toBeGreaterThan(0)
          console.log(
            'Inspector metrics',
            JSON.stringify({
              owner: actor ? 'actor' : 'server',
              framePaintMs,
              firstEditableMs: firstEditable,
              requests: elapsed.length,
              ackP95Ms: Math.round(elapsed[Math.ceil(elapsed.length * 0.95) - 1]!),
            }),
          )
        }
      }
    } finally {
      page.off('response', responded)
      page.off('request', observe)
    }
  }
})
