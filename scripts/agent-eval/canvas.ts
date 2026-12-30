/* The canvas every run starts from, and how a run reads it back. Built over MCP with the eval's agent key, as an
   agent would build it: a Button, an Icon sprite (one <svg> holding every glyph, an enum prop picking the one shown,
   the incident's shape), and a Card that nests both, used on three screens. Each run gets its own copy, so runs never
   see each other's work. */
import { parse, type DefaultTreeAdapterMap } from 'parse5'

export type Element = DefaultTreeAdapterMap['element']
type ParentNode = DefaultTreeAdapterMap['parentNode']

const SEED_AGENT = 'Agent eval'

/** One stateless MCP tools/call with a bearer key, as agents send them; the parsed JSON of its text. */
export async function mcp<T = Record<string, unknown>>(
  base: string,
  key: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  if (res.status !== 200) throw new Error(`${name}: HTTP ${res.status} ${await res.text()}`)
  const body = (await res.json()) as { result: { isError?: boolean; content: { text?: string }[] } }
  const text = body.result.content[0]?.text ?? ''
  if (body.result.isError) throw new Error(`${name}: ${text}`)
  /* a result is its JSON, then any notes on lines of their own */
  return JSON.parse(text.slice(0, jsonEnd(text))) as T
}

/** Where the first JSON value in `text` ends. */
function jsonEnd(text: string): number {
  let depth = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '\\') i++
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = true
    else if (c === '{' || c === '[') depth++
    else if ((c === '}' || c === ']') && --depth === 0) return i + 1
  }
  return text.length
}

const GLYPHS: Record<string, string> = {
  home: 'M3 11l9-8 9 8v10h-6v-6H9v6H3z',
  search: 'M10 3a7 7 0 1 0 4.2 12.6l5.6 5.6 1.4-1.4-5.6-5.6A7 7 0 0 0 10 3zm0 2a5 5 0 1 1 0 10 5 5 0 0 1 0-10z',
  bell: 'M12 3a6 6 0 0 0-6 6v4l-2 3h16l-2-3V9a6 6 0 0 0-6-6zm-2 15a2 2 0 0 0 4 0z',
  mail: 'M3 5h18v14H3zm2 2v.5l7 4.5 7-4.5V7zm0 3v7h14v-7l-7 4.5z',
  user: 'M12 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zm-8 17c0-4 4-6 8-6s8 2 8 6z',
  star: 'M12 2l3 7h7l-5.5 4.5 2 7.5-6.5-4.5-6.5 4.5 2-7.5L2 9h7z',
  heart: 'M12 21l-8-8a5 5 0 0 1 8-6 5 5 0 0 1 8 6z',
  settings: 'M11 2h2l1 3 3 1 3-1 1 2-2 2v4l2 2-1 2-3-1-3 1-1 3h-2l-1-3-3-1-3 1-1-2 2-2v-4L3 7l1-2 3 1 3-1z',
}

const COMPONENTS = [
  {
    name: 'Button',
    description: 'The one button. tone="ghost" for the secondary action.',
    html: '<button class="btn"><span class="btn-label" data-doop-prop="label">Get started</span></button>',
    css: '.btn{display:inline-flex;align-items:center;padding:10px 18px;border-radius:8px;border:1px solid #111;background:#111;color:#fff;font:500 14px/1 system-ui,sans-serif;cursor:pointer}.btn[data-tone="ghost"]{background:transparent;color:#111}',
    props: [{ name: 'tone', type: 'enum', options: ['primary', 'ghost'], default: 'primary' }],
    auto_props: false,
  },
  {
    name: 'Icon',
    description: 'Every icon of the product: name picks the glyph.',
    html: `<svg class="icon" viewBox="0 0 24 24" width="20" height="20" fill="currentColor">${Object.entries(GLYPHS)
      .map(([name, d]) => `<g class="g-${name}"><path d="${d}"/></g>`)
      .join('')}</svg>`,
    css: `.icon g{display:none}${Object.keys(GLYPHS)
      .map((name) => `.icon[data-name="${name}"] .g-${name}{display:inline}`)
      .join('')}`,
    props: [{ name: 'name', type: 'enum', options: Object.keys(GLYPHS), default: 'home' }],
    auto_props: false,
  },
  {
    name: 'Card',
    description: 'A feature or plan card: icon, title, text and a ghost button.',
    html: '<article class="card"><doop-use component="Icon" name="star"></doop-use><h3 class="card-title" data-doop-prop="title">Title</h3><p class="card-text" data-doop-prop="text">Text</p><doop-use component="Button" label="Learn more" tone="ghost"></doop-use></article>',
    css: '.card{display:flex;flex-direction:column;gap:10px;padding:24px;border-radius:14px;background:#fff;box-shadow:0 4px 16px rgba(0,0,0,.08);width:260px}.card-title{font:600 18px system-ui,sans-serif;margin:0}.card-text{font:14px/1.5 system-ui,sans-serif;color:#5f5e5b;margin:0}',
    auto_props: false,
  },
]

const page = (body: string, style: string) =>
  `<!doctype html><html><head><style>*{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;color:#111;background:#f7f7f7}${style}</style></head><body>${body}</body></html>`

const instance = (component: string, props: Record<string, string>) =>
  `<doop-use component="${component}"${Object.entries(props)
    .map(([name, value]) => ` ${name}="${value}"`)
    .join('')}></doop-use>`

/** The screens, by name; the tasks name them and the copies on them. */
const FRAMES = [
  {
    name: 'Home',
    width: 1280,
    height: 800,
    html: page(
      `<header class="nav"><strong class="logo">Relay</strong><nav class="tools">${['home', 'search', 'bell', 'user']
        .map((name) => instance('Icon', { name }))
        .join('')}</nav></header>` +
        `<section class="hero"><h1>Design together, live.</h1><p>One canvas for your whole team.</p><div class="actions">${instance('Button', { label: 'Get started' })}${instance('Button', { label: 'Book a demo', tone: 'ghost' })}</div></section>` +
        `<section class="features">${instance('Card', { title: 'Fast sync', text: 'Everyone sees changes as they happpen.' })}${instance('Card', { title: 'Live cursors', text: 'Follow your team around the canvas.' })}${instance('Card', { title: 'Agent ready', text: 'Let AI agents design next to you.' })}</section>`,
      '.nav{display:flex;justify-content:space-between;align-items:center;padding:20px 48px;background:#fff}.tools{display:flex;gap:16px}.hero{padding:72px 48px 40px}.hero h1{font-size:52px;margin:0 0 12px}.hero p{font-size:18px;color:#5f5e5b;margin:0 0 28px}.actions{display:flex;gap:12px}.features{display:flex;gap:24px;padding:24px 48px}',
    ),
  },
  {
    name: 'Pricing',
    width: 1280,
    height: 800,
    html: page(
      `<section class="plans"><h1>Pricing</h1><div class="row">${instance('Card', { title: 'Starter', text: 'Free for one canvas.' })}${instance('Card', { title: 'Pro', text: '$24 a month, every feature.' })}${instance('Card', { title: 'Team', text: '$18 per seat, billed yearly.' })}</div><footer class="contact"><p>Need something else?</p>${instance('Button', { label: 'Contact us', tone: 'ghost' })}</footer></section>`,
      '.plans{padding:64px 48px}.plans h1{font-size:44px;margin:0 0 32px}.row{display:flex;gap:24px}.contact{display:flex;align-items:center;gap:16px;margin-top:40px}',
    ),
  },
  {
    name: 'Settings',
    width: 900,
    height: 700,
    html: page(
      `<main class="settings"><h1>Settings</h1><ul class="rows">${[
        ['user', 'Profile'],
        ['bell', 'Notifications'],
        ['mail', 'Email'],
      ]
        .map(([name, label]) => `<li class="row">${instance('Icon', { name: name! })}<span>${label}</span></li>`)
        .join(
          '',
        )}</ul><div class="actions">${instance('Button', { label: 'Save changes' })}${instance('Button', { label: 'Cancel', tone: 'ghost' })}</div></main>`,
      '.settings{padding:48px}.settings h1{font-size:36px;margin:0 0 24px}.rows{list-style:none;margin:0;padding:0;background:#fff;border-radius:12px}.row{display:flex;align-items:center;gap:12px;padding:16px 20px;border-bottom:1px solid #ececec}.actions{display:flex;gap:12px;margin-top:24px}',
    ),
  },
]

/** A new canvas holding the seed; its id. */
export async function seedCanvas(base: string, key: string, name: string, signal: AbortSignal): Promise<string> {
  const canvas = await mcp<{ id: string }>(base, key, 'create_canvas', { name, agent_name: SEED_AGENT }, signal)
  await mcp(
    base,
    key,
    'create_components',
    { canvas_id: canvas.id, components: COMPONENTS, agent_name: SEED_AGENT },
    signal,
  )
  let x = 0
  for (const frame of FRAMES) {
    await mcp(base, key, 'create_frame', { canvas_id: canvas.id, ...frame, x, y: 0, agent_name: SEED_AGENT }, signal)
    x += frame.width + 120
  }
  return canvas.id
}

export interface Instance {
  instance_id: string
  component: string
  component_id: string
  component_deleted?: boolean
  props: Record<string, string>
  overridden_parts: string[]
}

export interface FrameState {
  id: string
  name: string
  /** the short form, as get_frame returns it */
  html: string
  /** with every copy written out and the canvas's CSS composed in (expand_components) */
  composed: string
  instances: Instance[]
  /** where it sits on the canvas: position, size, rotation, hidden */
  box: string
}

export interface ComponentState {
  id: string
  name: string
  rev: number
  mainFrameId: string | null
  /** its template, html and CSS as get_component returns them */
  source: string
}

export interface CanvasState {
  frames: FrameState[]
  components: ComponentState[]
}

/** Every screen of the canvas (the Components page's mains left out) in both forms, and every live component. */
export async function readCanvas(
  base: string,
  key: string,
  canvasId: string,
  signal: AbortSignal,
): Promise<CanvasState> {
  type Listed = { id: string; name: string; x: number; y: number; width: number; height: number }
  const canvas = await mcp<{ frames: (Listed & { rotation?: number; hidden?: boolean })[] }>(
    base,
    key,
    'get_canvas',
    {
      canvas_id: canvasId,
    },
    signal,
  )
  const list = await mcp<{ components: { id: string; name: string }[] }>(
    base,
    key,
    'list_components',
    {
      canvas_id: canvasId,
    },
    signal,
  )
  const components: ComponentState[] = []
  for (const entry of list.components) {
    const detail = await mcp<{ rev: number; main_frame_id?: string | null; template: string; css?: string }>(
      base,
      key,
      'get_component',
      { canvas_id: canvasId, component: entry.id },
      signal,
    )
    components.push({
      id: entry.id,
      name: entry.name,
      rev: detail.rev,
      mainFrameId: detail.main_frame_id ?? null,
      source: `${detail.template}\n${detail.css ?? ''}`,
    })
  }
  const mains = new Set(components.map((c) => c.mainFrameId))
  const frames: FrameState[] = []
  for (const { id, name, x, y, width, height, rotation, hidden } of canvas.frames) {
    if (mains.has(id)) continue
    const short = await mcp<{ html: string; instances?: Instance[] }>(base, key, 'get_frame', { frame_id: id }, signal)
    const full = await mcp<{ html: string }>(base, key, 'get_frame', { frame_id: id, expand_components: true }, signal)
    const box = JSON.stringify({ x, y, width, height, rotation, hidden })
    frames.push({ id, name, html: short.html, composed: full.html, instances: short.instances ?? [], box })
  }
  return { frames, components }
}

/* ------------------------------------------------------------ reading markup */

export function elements(html: string): Element[] {
  const found: Element[] = []
  const walk = (node: ParentNode) => {
    for (const child of node.childNodes)
      if ('tagName' in child) {
        found.push(child)
        walk('content' in child ? child.content : child)
      }
  }
  walk(parse(html))
  return found
}

export const attr = (el: Element, name: string) => el.attrs.find((a) => a.name === name)?.value

export function textOf(el: Element): string {
  let text = ''
  const walk = (node: ParentNode) => {
    for (const child of node.childNodes)
      if ('value' in child && child.nodeName === '#text') text += child.value
      else if ('childNodes' in child) walk(child)
  }
  walk(el)
  return text.replace(/\s+/g, ' ').trim()
}

/** The written-out root of copy `instanceId` in a composed frame. */
export function copyRoot(state: FrameState, instanceId: string): Element | undefined {
  return elements(state.composed).find(
    (el) => attr(el, 'data-doop-instance') !== undefined && attr(el, 'data-doop-id') === instanceId,
  )
}
