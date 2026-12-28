import type { Request, Response } from 'express'
import { env } from '../env.ts'
import { hostedCopies, sendCopy } from './hostedCopies.ts'
import { hostIconLinks } from '../../shared/hostedIcons.ts'

/**
 * Icons from search_icons, served from Doop: /icons/iconify/<prefix>/<name>.svg (the provider in the path, so another icon source
 * can sit beside it), fetched from the
 * Iconify API by the server. A frame hotlinking api.iconify.design rendered
 * blank in screenshots and exports on and off (the renderer is a hosted browser that fetches
 * outside pages itself), while Doop's own /a/ assets always loaded; an icon on Doop's origin
 * loads like those, for viewers and every renderer alike. Each icon is fetched from Iconify once
 * and kept in the bucket (server/assets/hostedCopies.ts).
 */

const ICONIFY_ENDPOINT = 'https://api.iconify.design'
const FETCH_TIMEOUT_MS = 10_000
const MAX_ICON_BYTES = 256 * 1024
const CACHE_LIMIT = 4000
/** Iconify fetches at once, and how many more may wait: a burst of new colors cannot pile up work. */
const MAX_ACTIVE = 16
const MAX_WAITING = 64

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** The Iconify customisations a frame may ask for, each with the values it may take. */
const PARAMS: Record<string, RegExp> = {
  color: /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20})$/,
  width: /^(?:\d{1,4}(?:\.\d{1,2})?|auto|unset|none)$/,
  height: /^(?:\d{1,4}(?:\.\d{1,2})?|auto|unset|none)$/,
  rotate: /^(?:[0-3]|\d{1,3}deg)$/,
  flip: /^(?:horizontal|vertical|horizontal,vertical|vertical,horizontal)$/,
  box: /^(?:1|true)$/,
}

/** Where a frame loads the icon `<prefix>:<name>` from. */
export function iconUrl(prefix: string, name: string): string {
  return `${env.BETTER_AUTH_URL}/icons/iconify/${prefix}/${name}.svg`
}

/** The upstream address for an icon, or null for a name or customisation Iconify would not serve. */
export function upstreamFor(prefix: string, file: string, query: Record<string, unknown>): string | null {
  const name = file.endsWith('.svg') ? file.slice(0, -4) : null
  if (!NAME.test(prefix) || !name || !NAME.test(name)) return null
  const params = new URLSearchParams()
  for (const [key, pattern] of Object.entries(PARAMS)) {
    const value = query[key]
    if (typeof value === 'string' && pattern.test(value)) params.set(key, value)
  }
  params.sort()
  const search = params.size ? `?${params}` : ''
  return `${ICONIFY_ENDPOINT}/${prefix}/${name}.svg${search}`
}

/**
 * One Iconify API request (`/search?…`, `/<prefix>/<name>.svg?…`), asked of our own Iconify API
 * (`ICONIFY_API_URL`, with `ICONIFY_API_KEY` as a Bearer token) or else Iconify's public one. The
 * public API limits requests per IP, and every agent's search and every new icon leaves from this
 * server's one address, so a busy instance drew 429s that agents saw as Doop's.
 */
export function iconifyFetch(
  pathAndQuery: string,
  timeoutMs: number,
  init: Omit<RequestInit, 'signal'> = {},
): Promise<globalThis.Response> {
  const headers = new Headers(init.headers)
  if (env.ICONIFY_API_URL && env.ICONIFY_API_KEY) headers.set('authorization', `Bearer ${env.ICONIFY_API_KEY}`)
  const host = env.ICONIFY_API_URL ?? ICONIFY_ENDPOINT
  return fetch(`${host}${pathAndQuery}`, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) })
}

const icons = hostedCopies({
  provider: 'iconify',
  maxBytes: MAX_ICON_BYTES,
  cacheLimit: CACHE_LIMIT,
  maxActive: MAX_ACTIVE,
  maxWaiting: MAX_WAITING,
  timeoutMs: FETCH_TIMEOUT_MS,
  /* the source URL names api.iconify.design (it is the bucket key), whichever API serves it */
  fetch: (url, { signal: _whole, ...init }) => {
    const { pathname, search } = new URL(url)
    return iconifyFetch(pathname + search, FETCH_TIMEOUT_MS, init)
  },
})

/** One icon's SVG, from memory, the bucket or Iconify; null when Iconify has no such icon. */
async function iconSvg(url: string): Promise<Buffer | null> {
  return (await icons.get(url))?.body ?? null
}

/** A Doop icon URL read in-process (exports that must not fetch their own origin); undefined when it is not one. */
export function hostedIconSvg(src: URL): Promise<Buffer | null> | undefined {
  if (src.origin !== new URL(env.BETTER_AUTH_URL).origin) return undefined
  const match = /^\/icons\/iconify\/([^/]+)\/([^/]+)$/.exec(src.pathname)
  if (!match) return undefined
  const upstream = upstreamFor(match[1]!, match[2]!, Object.fromEntries(src.searchParams))
  return upstream ? iconSvg(upstream) : Promise.resolve(null)
}

export async function serveIcon(req: Request, res: Response) {
  const { prefix, file } = req.params as { prefix: string; file: string }
  const upstream = upstreamFor(prefix, file, req.query)
  if (!upstream) return res.status(404).end()
  await sendCopy(res, icons.get(upstream), 'public, max-age=604800')
}

/** A frame's Iconify hotlinks pointed at Doop's copies (shared/hostedIcons.ts). Every frame
 *  write applies it (`iconOrigin` in shared/frameCommands.ts `CanvasSupplies`); renderers apply
 *  it too, for frames written before. */
export function withHostedIcons(html: string): string {
  return hostIconLinks(html, env.BETTER_AUTH_URL)
}

/* a Doop icon link as frame HTML spells it, query included (an attribute's may be `&amp;`-encoded) */
const HOSTED_LINK = /\/icons\/iconify\/([a-z0-9-]+)\/([a-z0-9-]+\.svg)((?:\?[^\s"'<>()\\]*)?)/g
/** Background fetches for every write on this server together: the route keeps the rest of
 *  its fetch slots for viewers, and a write past the queue's length warms nothing more. */
const WARM_AT_ONCE = 2
const MAX_WARM_QUEUE = 512
const warmQueue = new Set<string>()
let warming = 0

async function drainWarmQueue() {
  warming++
  try {
    for (let url = warmQueue.values().next().value; url; url = warmQueue.values().next().value) {
      warmQueue.delete(url)
      await iconSvg(url).catch(() => null)
    }
  } finally {
    warming--
  }
}

/** Start fetching the icons a saved frame links, so they are in the bucket before anyone
 *  opens it. Fire and forget: whatever is not warmed is fetched by the first viewer instead. */
export function warmHostedIcons(html: string): void {
  if (!html.includes('/icons/iconify/')) return
  for (const [, prefix, file, query] of html.matchAll(HOSTED_LINK)) {
    if (warmQueue.size >= MAX_WARM_QUEUE) break
    const params = new URLSearchParams((query ?? '').slice(1).replace(/&amp;/gi, '&'))
    const upstream = upstreamFor(prefix!, file!, Object.fromEntries(params))
    if (upstream) warmQueue.add(upstream)
  }
  while (warming < WARM_AT_ONCE && warmQueue.size) void drainWarmQueue()
}
