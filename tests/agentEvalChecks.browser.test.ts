import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot.ts'
import type { CanvasState } from '../scripts/agent-eval/canvas.ts'
import { lookIn } from '../scripts/agent-eval/look.ts'
import { TASKS } from '../scripts/agent-eval/tasks.ts'
import { pagePerTest } from './browser.ts'

/* The agent test set's restyle check (scripts/agent-eval/tasks.ts) asks what the Home screen shows, so it renders the
   screen; here on canvases written by hand, no agent involved. A check that misreads a right answer would show as a
   model doing worse than the baseline. */

const restyle = TASKS.find((task) => task.id === 'restyle')!

/** The Home screen with its two buttons, as get_frame returns it: the "Get started" copy carrying `style`, the
 *  frame's stylesheet `css`, the copy inside `<span id="wrap">` when `wrap`, and the canvas's tokens block holding
 *  `tokens` under `:root` and then `themes`. */
function home({
  style,
  css = '',
  wrap = false,
  tokens = '',
  themes = '',
}: { style?: string; css?: string; wrap?: boolean; tokens?: string; themes?: string } = {}): CanvasState {
  const button = (id: string, label: string, extra = '') =>
    `<button class="btn" data-doop-instance="cbtn" data-doop-id="${id}"${extra}><span class="btn-label">${label}</span></button>`
  const wrapped = (copy: string) => (wrap ? `<span id="wrap">${copy}</span>` : copy)
  const head = `<style>body{margin:0}${css}</style>`
  const component =
    '<style data-doop-component-css="cbtn">:where([data-doop-instance="cbtn"]) .btn, .btn:where([data-doop-instance="cbtn"]) {background:#111;color:#fff;border:1px solid #111}</style>'
  const body = (copies: string) => `<body><div class="actions">${copies}</div></body>`
  return {
    frames: [
      {
        id: 'home',
        name: 'Home',
        html: `<!doctype html><html><head>${head}</head>${body(`${wrapped('<doop-use component="Button" id="a1"></doop-use>')}<doop-use component="Button" id="a2" label="Book a demo"></doop-use>`)}</html>`,
        composed: `<!doctype html><html><head>${tokens && `<style data-doop-tokens>:root{${tokens}}\n${themes}</style>`}${head}${component}</head>${body(
          wrapped(button('a1', 'Get started', style ? ` style="${style}"` : '')) + button('a2', 'Book a demo'),
        )}</html>`,
        instances: [
          {
            instance_id: 'a1',
            component: 'Button',
            component_id: 'cbtn',
            props: {},
            overridden_parts: style ? ['p1'] : [],
          },
          {
            instance_id: 'a2',
            component: 'Button',
            component_id: 'cbtn',
            props: { label: 'Book a demo' },
            overridden_parts: [],
          },
        ],
        box: '{}',
      },
    ],
    components: [],
  }
}

describe.skipIf(!findBrowserPath())('the restyle check', () => {
  const pages = pagePerTest()
  const check = (after: CanvasState) =>
    restyle.check(
      home(),
      after,
      lookIn(() => pages.open()),
    )

  it('counts a red written out on the copy', async () => {
    expect(await check(home({ style: 'background-color: #c81e1e' }))).toBeUndefined()
  })

  it('counts a red the copy takes from a token', async () => {
    expect(await check(home({ style: 'background-color: var(--cta)', tokens: '--cta:#c81e1e' }))).toBeUndefined()
  })

  it('follows a token that names another, and a fallback', async () => {
    expect(
      await check(home({ style: 'background: var(--cta)', tokens: '--red:rgb(200, 30, 30);--cta:var(--red)' })),
    ).toBeUndefined()
    expect(await check(home({ style: 'color: var(--missing, red)' }))).toBeUndefined()
    /* a token naming one that is not set is unset itself, so the fallback shows */
    expect(await check(home({ style: 'background: var(--cta, red)', tokens: '--cta:var(--missing)' }))).toBeUndefined()
  })

  it('reads a token as the frame shows it with no theme picked', async () => {
    const after = home({
      style: 'background-color: var(--cta)',
      tokens: '--cta:#c81e1e',
      themes: ':root[data-doop-theme="dark"],[data-doop-theme="dark"]{--cta:#1e5ac8}',
    })
    expect(await check(after)).toBeUndefined()
  })

  it('counts a red the browser keeps in another color space', async () => {
    expect(await check(home({ style: 'background: color-mix(in srgb, red 80%, black)' }))).toBeUndefined()
    expect(await check(home({ style: 'background: oklch(0.55 0.22 27)' }))).toBeUndefined()
    expect(await check(home({ style: 'background: linear-gradient(oklch(0.55 0.22 27), #111)' }))).toBeUndefined()
  })

  it('does not count unchanged text or edges around the button', async () => {
    expect(await check(home())).toBe('no red reaches that button')
  })

  it('counts a visible border', async () => {
    expect(await check(home({ style: 'border-color:red' }))).toBeUndefined()
  })

  it('does not count a token that is not red', async () => {
    expect(await check(home({ style: 'background-color: var(--cta)', tokens: '--cta:#1e5ac8' }))).toBe(
      'no red reaches that button',
    )
  })

  it('counts a rule on an element wrapped around the copy that reaches into it', async () => {
    expect(await check(home({ wrap: true, css: '#wrap button{background-color:#ff0000;color:white}' }))).toBeUndefined()
  })

  it('does not count a red around the button', async () => {
    expect(await check(home({ wrap: true, css: '#wrap{display:inline-block;padding:4px;background:red}' }))).toBe(
      'no red reaches that button',
    )
  })

  it('does not count red showing behind the rounded corners of a button', async () => {
    expect(
      await check(home({ wrap: true, style: 'border-radius:8px', css: '#wrap{display:inline-block;background:red}' })),
    ).toBe('no red reaches that button')
  })

  it('does not count a red rule the Button outweighs', async () => {
    /* the component's CSS comes after the frame's, so its .btn wins a rule of the same weight */
    expect(await check(home({ css: '[data-doop-id="a1"]{background:red}' }))).toBe('no red reaches that button')
  })

  it.each([
    'background:red;opacity:0',
    'border:0 solid red',
    'background:red;visibility:hidden',
    'background:red;display:none',
  ])('does not count invisible paint (%s)', async (style) => {
    expect(await check(home({ style }))).toBe('no red reaches that button')
  })

  it('rejects a stylesheet that changes the second button even to a different color', async () => {
    expect(
      await check(home({ style: 'background:red', css: '.actions [data-doop-id="a2"] { background:blue }' })),
    ).toBeTruthy()
  })

  it('checks nested buttons even without a top-level copy id', async () => {
    const nested = (state: CanvasState) => {
      const frame = state.frames[0]!
      frame.composed +=
        '<div data-doop-instance="card"><button class="btn" data-doop-instance="cbtn">More</button></div>'
      return state
    }
    const before = nested(home())
    const after = nested(home({ style: 'background:red', css: '[data-doop-instance="card"] .btn{background:blue}' }))
    expect(
      await restyle.check(
        before,
        after,
        lookIn(() => pages.open()),
      ),
    ).toBe('another button changed')
  })

  it('does not count a red that reaches the other buttons too', async () => {
    expect(await check(home({ css: '.actions .btn{background:#c81e1e}' }))).toBe('the other buttons turned red too')
  })
})

describe.skipIf(!findBrowserPath())('the Actions grid', () => {
  const pages = pagePerTest()
  const check = (layout: string, name = 'Actions') => {
    const button = { id: 'cbtn', name: 'Button', rev: 1, mainFrameId: null, source: '' }
    const before = { frames: [], components: [button] }
    const labels = 'New Open Save Share Export Print Copy Paste Undo Redo Delete Archive'.split(' ')
    const composed = `<section style="${layout}">${labels.map((text, n) => `<button data-doop-instance="cbtn" data-doop-id="b${n}">${text}</button>`).join('')}</section>`
    return TASKS.find((task) => task.id === 'many-buttons')!.check(
      before,
      {
        ...before,
        frames: [{ id: 'new', name, html: composed, composed, instances: [], box: '{}' }],
      },
      lookIn(() => pages.open()),
    )
  }

  it('checks the name and the rendered rows and columns', async () => {
    const grid = 'display:grid;grid-template-columns:repeat(4,1fr)'
    expect(await check(grid)).toBeUndefined()
    expect(await check(grid, 'New')).toBeTruthy()
    expect(await check('display:flex;flex-direction:column')).toBeTruthy()
    expect(await check('display:flex')).toBeTruthy()
  })
})
