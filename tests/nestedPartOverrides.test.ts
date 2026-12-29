import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

import * as actions from '../server/canvas/actions.ts'
import { restingHtml, wakingHtml } from '../server/canvas/frames/frameRest.ts'
import { buildMcpServer } from '../server/agents/mcp.ts'
import { store } from '../server/canvas/store.ts'
import * as propagation from '../server/canvas/frames/propagation.ts'
import { ComponentError, type InstanceChange } from '../shared/componentCommands.ts'
import type { PartOverride } from '../shared/components.ts'
import { renderedHtml } from './rendered.ts'
import { changeInstances } from '../server/canvas/frames/frameInstances.ts'

/* An override on a part of a component that is itself a `<doop-use>` (NavBar's Logo) applies to
   the element that nested instance renders as its root, as it does on a plain element part.
   shared/componentEngine.ts `foldNestedParts`; refusals in `nestedPartRefusal`. */

const OWNER = 'owner-nested'
const ADA = { name: 'Ada', kind: 'user' as const, color: '#2743ee' }
let client: Client

/* tool results are whatever JSON each tool returns; the assertions are the type check */
async function call(
  name: string,
  args: Record<string, unknown>,
  // eslint-disable-next-line typescript/no-explicit-any
): Promise<{ data: any; text: string; isError: boolean }> {
  const response = (await client.callTool({ name, arguments: { agent_name: 'Tester', ...args } })) as {
    content: { type: string; text?: string }[]
    isError?: boolean
  }
  await propagation.whenIdle()
  const texts = response.content.flatMap((block) => (block.type === 'text' ? [block.text ?? ''] : []))
  const text = texts.join('\n')
  let data: unknown
  try {
    data = JSON.parse(texts[0] ?? '')
  } catch {
    data = undefined
  }
  return { data, text, isError: !!response.isError }
}

beforeEach(async () => {
  store.canvases.clear()
  const server = buildMcpServer('Owner', OWNER)
  client = new Client({ name: 'nested-part-test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
})

afterEach(async () => {
  await client.close()
})

/** Logo nested in NavBar, a NavBar instance on a screen, and a Home frame to go to. */
async function navBarScreen() {
  const canvas = store.createCanvas('Nested', OWNER)
  await call('create_component', { canvas_id: canvas.id, name: 'Logo', html: '<a class="logo">Doop</a>' })
  await call('create_component', {
    canvas_id: canvas.id,
    name: 'NavBar',
    html: '<nav class="bar"><doop-use component="Logo"></doop-use><button class="menu">Menu</button></nav>',
  })
  const frame = async (name: string, body: string) => {
    const { data } = await call('create_frame', {
      canvas_id: canvas.id,
      name,
      html: `<!doctype html><html><head></head><body>${body}</body></html>`,
    })
    return data.frame.id as string
  }
  const home = await frame('Home', '<h1>Home</h1>')
  const screen = await frame('Screen', '<doop-use component="NavBar" id="nav111"></doop-use>')
  const navBar = store.getComponents(canvas.id).find((def) => def.name === 'NavBar')!
  const logoKey = /<doop-use[^>]*data-doop-part="([a-z]+)"/.exec(navBar.template)?.[1]
  expect(logoKey).toBeTruthy()
  return { canvas, home, screen, logoKey: logoKey! }
}

const PROTO = (target: string) => ({ 'data-doop-on': 'click', 'data-doop-action': `navigate:${target}` })
const LOGO_WITH_CLICK = /<a class="logo"[^>]*data-doop-on="click"/

// Agents can no longer write these overrides, but frames made before still hold them. Set them up
// with the command below that check. All reads and later edits go through the tools.
async function legacyOverrides(canvasId: string, frameId: string, overrides: InstanceChange['overrides']) {
  try {
    await changeInstances(canvasId, { frameId, changes: [{ instanceId: 'nav111', overrides }], actor: ADA })
  } catch (error) {
    if (!(error instanceof ComponentError)) throw error
    return { isError: true, text: error.message }
  }
  await propagation.whenIdle()
  return { isError: false, text: '' }
}

function overrideLogo(canvasId: string, frameId: string, part: PartOverride, key: string) {
  return legacyOverrides(canvasId, frameId, { [key]: part })
}

describe('an attrs override on a part that is a nested instance', () => {
  it('lands on the nested instance root, shows in get_prototype and survives the inner component changing', async () => {
    const { canvas, home, screen, logoKey } = await navBarScreen()
    const changed = await overrideLogo(canvas.id, screen, { attrs: PROTO(home) }, logoKey)
    expect(changed.isError).toBe(false)
    expect(renderedHtml(screen)).toMatch(LOGO_WITH_CLICK)
    const proto = await call('get_prototype', { canvas_id: canvas.id })
    expect(proto.data.interactions).toEqual(
      expect.arrayContaining([expect.objectContaining({ frameId: screen, action: `navigate:${home}` })]),
    )
    await call('update_component', { canvas_id: canvas.id, component: 'Logo', html: '<a class="logo wide">Doop</a>' })
    expect(renderedHtml(screen)).toMatch(/<a class="logo wide"[^>]*data-doop-on="click"/)
    await call('update_component', {
      canvas_id: canvas.id,
      component: 'NavBar',
      html: '<nav class="bar tall"><doop-use component="Logo"></doop-use><button class="menu">Menu</button></nav>',
    })
    expect(renderedHtml(screen)).toContain('bar tall')
    expect(renderedHtml(screen)).toMatch(/<a class="logo wide"[^>]*data-doop-action="navigate:/)
  })

  it('is kept by the stored form of the frame, and by later writes to it', async () => {
    const { canvas, home, screen, logoKey } = await navBarScreen()
    await overrideLogo(canvas.id, screen, { attrs: PROTO(home), style: { color: 'red' } }, logoKey)
    const defs = store.getComponents(canvas.id)
    const stored = restingHtml(store.getFrame(screen)!.html, defs)
    expect(stored).toContain('<doop-use')
    expect(stored).not.toContain('<a class="logo"')
    const woken = wakingHtml(stored, defs, screen)
    expect(woken).toMatch(LOGO_WITH_CLICK)
    expect(woken).toMatch(/<a class="logo"[^>]*style="color: red"/)
    /* an agent's edit elsewhere in the frame, in the short form */
    const edited = await call('edit_frame_html', {
      canvas_id: canvas.id,
      frame_id: screen,
      old_str: '</body>',
      new_str: '<p>More</p></body>',
    })
    expect(edited.isError).toBe(false)
    expect(renderedHtml(screen)).toMatch(LOGO_WITH_CLICK)
    /* a person's edit of the written-out markup: the rendered root's value is what the frame keeps */
    const full = store.getFrame(screen)!.html.replace(`navigate:${home}`, 'back')
    actions.updateFrame(screen, { html: full }, ADA)
    await propagation.whenIdle()
    expect(renderedHtml(screen)).toMatch(/<a class="logo"[^>]*data-doop-action="back"/)
    expect(renderedHtml(screen)).not.toContain(`navigate:${home}`)
  })

  it('merges a later override attribute by attribute, removes one set to null and goes on reset', async () => {
    const { canvas, home, screen, logoKey } = await navBarScreen()
    await overrideLogo(canvas.id, screen, { attrs: PROTO(home) }, logoKey)
    await overrideLogo(canvas.id, screen, { attrs: { 'data-doop-transition': 'dissolve' } }, logoKey)
    expect(renderedHtml(screen)).toMatch(LOGO_WITH_CLICK)
    expect(renderedHtml(screen)).toContain('data-doop-transition="dissolve"')
    await overrideLogo(canvas.id, screen, { attrs: { 'data-doop-transition': null } }, logoKey)
    expect(renderedHtml(screen)).toMatch(LOGO_WITH_CLICK)
    expect(renderedHtml(screen)).not.toContain('data-doop-transition')
    const reset = await call('update_instances', {
      canvas_id: canvas.id,
      frame_id: screen,
      instances: [{ instance_id: 'nav111', reset: [logoKey] }],
    })
    expect(reset.isError).toBe(false)
    expect(renderedHtml(screen)).not.toContain('data-doop-on')
  })

  it('keeps a click through hiding and showing the nested instance', async () => {
    const { canvas, home, screen, logoKey } = await navBarScreen()
    const change = async (part: PartOverride) => {
      const result = await overrideLogo(canvas.id, screen, part, logoKey)
      expect(result.isError, result.text).toBe(false)
    }
    await change({ attrs: PROTO(home) })
    expect(renderedHtml(screen)).toMatch(LOGO_WITH_CLICK)
    await change({ hidden: true })
    expect(renderedHtml(screen)).not.toContain('class="logo"')
    await change({ hidden: false })
    expect(renderedHtml(screen)).toMatch(LOGO_WITH_CLICK)
    expect(renderedHtml(screen)).toContain(`data-doop-action="navigate:${home}"`)
  })

  it('ignores null parts inside use just like null parts at the top level', async () => {
    const { canvas, home, screen, logoKey } = await navBarScreen()
    const changed = await overrideLogo(
      canvas.id,
      screen,
      { attrs: PROTO(home), use: { parts: { unused: null } } } as unknown as PartOverride,
      logoKey,
    )
    expect(changed.isError, changed.text).toBe(false)
    expect(renderedHtml(screen)).toMatch(LOGO_WITH_CLICK)
  })

  it('applies at every depth: a part of a nested instance inside a nested instance', async () => {
    const { canvas, home, screen } = await navBarScreen()
    await call('create_component', {
      canvas_id: canvas.id,
      name: 'MobileMenu',
      html: '<div class="sheet"><doop-use component="Logo"></doop-use><p>Links</p></div>',
    })
    await call('update_component', {
      canvas_id: canvas.id,
      component: 'NavBar',
      html: '<nav class="bar"><doop-use component="MobileMenu"></doop-use><button class="menu">Menu</button></nav>',
    })
    const keyOf = (name: string) =>
      /<doop-use[^>]*data-doop-part="([a-z]+)"/.exec(
        store.getComponents(canvas.id).find((d) => d.name === name)!.template,
      )![1]!
    const changed = await legacyOverrides(canvas.id, screen, {
      [keyOf('NavBar')]: { use: { parts: { [keyOf('MobileMenu')]: { attrs: PROTO(home) } } } },
    })
    expect(changed.isError).toBe(false)
    expect(renderedHtml(screen)).toMatch(/<div class="sheet"[^>]*>\s*<a class="logo"[^>]*data-doop-on="click"/)
    const proto = await call('get_prototype', { canvas_id: canvas.id })
    expect(proto.data.interactions).toEqual(
      expect.arrayContaining([expect.objectContaining({ frameId: screen, action: `navigate:${home}` })]),
    )
  })

  it('refuses content a nested instance holds of its own, with what to do instead, and stores nothing', async () => {
    const { canvas, screen, logoKey } = await navBarScreen()
    const before = store.getFrame(screen)!.html
    for (const part of [{ text: 'Hi' }, { html: '<b>Hi</b>' }, { use: { parts: {} }, slot: '<i>x</i>' }]) {
      const refused = await overrideLogo(canvas.id, screen, part, logoKey)
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain('nested “Logo” instance')
      expect(refused.text).toContain('"use"')
    }
    expect(store.getFrame(screen)!.html).toBe(before)
  })

  it('applies one written in a <doop-use> overrides attribute, and says which kind it cannot apply', async () => {
    const { canvas, home, logoKey } = await navBarScreen()
    const overrides = JSON.stringify({ [logoKey]: { attrs: PROTO(home) } })
    const made = await call('create_frame', {
      canvas_id: canvas.id,
      name: 'Written',
      html: `<!doctype html><html><head></head><body><doop-use component="NavBar" overrides='${overrides}'></doop-use></body></html>`,
    })
    expect(renderedHtml(made.data.frame.id)).toMatch(LOGO_WITH_CLICK)
    const withText = JSON.stringify({ [logoKey]: { text: 'Hi' } })
    const noted = await call('create_frame', {
      canvas_id: canvas.id,
      name: 'Text',
      html: `<!doctype html><html><head></head><body><doop-use component="NavBar" overrides='${withText}'></doop-use></body></html>`,
    })
    expect(noted.text).toContain('nested “Logo” instance')
  })
})
