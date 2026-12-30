import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { JsxError, jsxDocument, jsxToHtml } from '../../shared/jsxToHtml.ts'
import { createFrame } from './api.ts'
import { uploadBytes } from './assets.ts'
import { callJson } from './client.ts'
import { numberFlag, type Context, type Outcome } from './context.ts'
import { CliError, EXIT, usage } from './errors.ts'
import { connectPeer, type Peer } from './mcpPeer.ts'
import { paperLogin, paperLogout, paperSignedInTo, paperToken } from './paperAuth.ts'
import { readPaperCache, writePaperCache, type PaperArtboard, type PaperCache, type PaperToken } from './paperCache.ts'
import { slugOf } from './project.ts'

/**
 * `doop import`: designs made elsewhere onto the canvas as frames, converted by rule and not by
 * a model. `import jsx` takes files of static JSX; `import paper` reads the artboards of a Paper
 * file through Paper's own MCP server (`get_basic_info`, then `get_jsx` per artboard, then
 * `get_tokens` for the tokens they name). Either way the JSX becomes the HTML React would render
 * for it (shared/jsxToHtml.ts), its pictures go into Doop's asset store, and each design lands as
 * one frame at its own size.
 *
 * Paper's answers are read as its remote server (mcp.paper.design) gave them on 2026-12-07: two
 * text blocks, one naming the file and one with the answer; `get_basic_info` lists at most 100
 * artboards (`truncated`); `get_jsx` needs the file's id and answers `( <div style={{…}}>… )`
 * with colors and sizes as `var(--token)`. An answer that cannot be read is shown as it came.
 */

const USAGE = [
  'doop import paper --id <artboard id>… --file <name, id or link> [--name "Hero"] [--page <page>] [-o <dir>]',
  'doop import paper <artboard name>… --file <…>    by name, which takes the artboard list first',
  'doop import paper --all --file <…>     every artboard of the file (one Paper call each)',
  "doop import paper list --file <…>      the file's artboards with their ids; imports nothing",
  "doop import paper login | logout       sign in to Paper's remote server (no desktop app needed)",
  'doop import jsx <file.jsx>… [--name "Hero"] [--width 1440] [--height 900] [--page <page>] [-o <dir>]',
  '',
  'Options',
  '  --file <name, id or link>  the Paper file, needed when none is open (also PAPER_FILE)',
  '  --id <artboard id>         the artboard to import, as `list` shows it; repeat for several. One Paper call each',
  '  --width <px> --height <px> supply missing Paper dimensions or override the size of a JSX file',
  '  --refresh                  ask Paper for the artboard list again instead of the remembered one',
  '  -o <dir>                   only convert: write the HTML there and create no frame',
  '',
  'Environment',
  '  PAPER_MCP    Paper\'s MCP server, as a command or an http URL (default: the server signed in to, else "paper mcp")',
  '  PAPER_TOKEN  a Bearer token for an http server, in place of signing in',
]

const PAPER_DEFAULT = 'paper mcp'

interface Design {
  name: string
  jsx: string
  /** the size asked for, or the one last heard of: the markup's own, read fresh, comes first
   *  unless `sized` says a person gave it */
  width?: number
  height?: number
  sized?: boolean
  /** the file it was read from, as the person named it */
  from?: string
  /** the directory a file's relative pictures are read from */
  base?: string
}

type Token = PaperToken

interface Imported {
  name: string
  width: number
  height: number
  /** the frame made, or the file written under `-o` */
  frame?: string
  file?: string
  assets: number
}

/** A CSS length in px as a number: `390`, `"390px"`. */
function px(value: unknown): number | undefined {
  if (typeof value === 'number' && value > 0) return value
  const found = typeof value === 'string' ? /^(\d+(?:\.\d+)?)(?:px)?$/.exec(value.trim()) : null
  return found ? Number(found[1]) || undefined : undefined
}

/** A place on Paper's canvas, which may be zero or left of it. */
function coordinate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined
}

/** The size a design gives its own root element, which is its artboard. */
function rootSize(markup: string): { width?: number; height?: number } {
  const style = /^<[^>]*?\sstyle="([^"]*)"/.exec(markup)?.[1] ?? ''
  const of = (property: string) => px(new RegExp(`(?:^|;)${property}:([^;]+)`).exec(style)?.[1])
  return { width: of('width'), height: of('height') }
}

/** A picture an image element loads, and one a style names: the reference is the last group. */
const SRC = /(<(?:img|source|video)\b[^>]*?\ssrc=")([^"]+)(?=")/g
const CSS_URL = /(url\((?:&quot;|')?)([^)']+?)(?=(?:&quot;|')?\))/g

/** Every picture a document loads: `src` of an image, and `url(…)` in a style. */
function pictureRefs(html: string): string[] {
  const refs = new Set<string>()
  for (const found of [...html.matchAll(SRC), ...html.matchAll(CSS_URL)]) refs.add(found[2] ?? '')
  refs.delete('')
  return [...refs].filter((ref) => !ref.startsWith('#'))
}

async function pictureBytes(ref: string, base: string | undefined): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const data = /^data:[^;,]*(;base64)?,(.*)$/s.exec(ref)
  if (data) return data[1] ? Buffer.from(data[2] ?? '', 'base64') : Buffer.from(decodeURIComponent(data[2] ?? ''))
  if (/^https?:\/\//.test(ref)) {
    const response = await fetch(ref)
    if (!response.ok) throw new CliError(`${ref} answered ${response.status}`)
    return new Uint8Array(await response.arrayBuffer())
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || !base) return undefined
  const path = resolve(base, ref)
  return existsSync(path) ? readFileSync(path) : undefined
}

/** Frames carry markup and never files: each picture goes into the asset store once and the
 *  document names the URL it got. One it cannot read stays as written, with a warning. */
async function hostPictures(
  context: Context,
  html: string,
  base: string | undefined,
  hosted: Map<string, string>,
): Promise<{ html: string; count: number }> {
  const urls = new Map<string, string>()
  for (const ref of pictureRefs(html)) {
    /* entities were written by the converter: the reference itself has none */
    const plain = ref.replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    /* a relative picture is its file's own: the same name beside another file is another picture */
    const key = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(plain) ? plain : `${base ?? ''}\n${plain}`
    let url = hosted.get(key)
    if (!url) {
      let bytes: Uint8Array<ArrayBuffer> | undefined
      try {
        bytes = await pictureBytes(plain, base)
      } catch (error) {
        context.warnings.push(`a picture was left as it is: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (!bytes) {
        context.warnings.push(`a picture was left as it is, since it could not be read: ${plain.slice(0, 120)}`)
        continue
      }
      url = (await uploadBytes(context, context.canvasId(), bytes, plain.slice(0, 60))).url
      hosted.set(key, url)
    }
    urls.set(ref, url)
  }
  /* only where a picture is loaded: the same words in a caption or an alt text stay */
  const swap = (whole: string, lead: string, ref: string) => (urls.has(ref) ? `${lead}${urls.get(ref)}` : whole)
  return { html: html.replace(SRC, swap).replace(CSS_URL, swap), count: urls.size }
}

/** Finds the list of artboards in what `get_basic_info` answered, wherever it keeps it. */
function artboardsIn(info: unknown): PaperArtboard[] {
  if (typeof info !== 'object' || info === null) return []
  for (const [key, value] of Object.entries(info)) {
    if (!/artboard/i.test(key) || !Array.isArray(value)) continue
    return value.flatMap((entry: Record<string, unknown> | null) => {
      const id = entry?.id ?? entry?.nodeId
      if (typeof id !== 'string') return []
      const size = (entry?.size ?? entry?.styles ?? entry) as Record<string, unknown>
      return [
        {
          id,
          name: typeof entry?.name === 'string' ? entry.name : id,
          width: px(size.width),
          height: px(size.height),
          x: coordinate(entry?.worldX ?? entry?.x),
          y: coordinate(entry?.worldY ?? entry?.y),
        },
      ]
    })
  }
  return Object.values(info).flatMap((value) => artboardsIn(value))
}

/** A tool's text answer without the code fence a server may put around it. */
function unfenced(text: string): string {
  return /^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/.exec(text)?.[1] ?? text
}

/** Paper answers in two blocks: one naming the file it read and the hash of its tokens, then
 *  the tool's own answer. */
function paperAnswer(blocks: string[]): { fileId?: string; tokensHash?: string; body: string } {
  const body = unfenced(blocks.at(-1) ?? '')
  if (blocks.length < 2) return { body }
  try {
    const header = JSON.parse(blocks[0] ?? '') as { file?: { id?: unknown }; contentHash?: { tokens?: unknown } }
    return {
      fileId: typeof header.file?.id === 'string' ? header.file.id : undefined,
      tokensHash: typeof header.contentHash?.tokens === 'string' ? header.contentHash.tokens : undefined,
      body,
    }
  } catch {
    return { body }
  }
}

function parsed<T>(tool: string, body: string): T {
  try {
    return JSON.parse(body) as T
  } catch {
    throw new CliError(`${tool} answered something that is not JSON`, EXIT.error, body.slice(0, 600))
  }
}

interface PaperFile {
  id: string
  name: string
  type?: string
}

async function paperFiles(peer: Peer): Promise<PaperFile[]> {
  const { body } = paperAnswer(await peer.call('list_resources', { limit: 200 }))
  const listed = parsed<{ resources?: PaperFile[] }>('list_resources', body).resources ?? []
  return listed.filter((entry) => entry.type === 'file')
}

/** The id of the file `--file` names, where it can be told without asking Paper: its link
 *  (`app.paper.design/file/<id>/…`), its id, or a name an earlier import learned. */
function knownFileId(cache: PaperCache, ref: string): string | undefined {
  const linked = /\/file\/([0-9A-Za-z]+)/.exec(ref)?.[1]
  if (linked) return linked
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(ref)) return ref
  return Object.entries(cache).find(([id, file]) => id === ref || file.name?.toLowerCase() === ref.toLowerCase())?.[0]
}

/** Asks Paper which file `ref` names, and remembers every file's name it lists. */
async function findFileId(peer: Peer, cache: PaperCache, ref: string): Promise<string> {
  const files = await paperFiles(peer)
  for (const file of files) cache[file.id] = { ...cache[file.id], name: file.name }
  const found = files.find((file) => file.id === ref || file.name.toLowerCase() === ref.toLowerCase())
  if (!found)
    throw new CliError(`no Paper file "${ref}"`, EXIT.notFound, `it has: ${files.map((file) => file.name).join(', ')}`)
  return found.id
}

interface PaperInfo {
  fileName?: string
  rootNodeId?: string
  artboards?: unknown
  truncated?: boolean
  truncatedMessage?: string
}

async function paperInfo(peer: Peer, fileId: string | undefined) {
  try {
    return paperAnswer(await peer.call('get_basic_info', fileId ? { fileId } : {}))
  } catch (error) {
    if (fileId || !(error instanceof CliError) || !/fileId/.test(error.message)) throw error
    const names = await paperFiles(peer).then(
      (files) => files.map((file) => file.name),
      () => [],
    )
    throw usage(
      'this Paper server has no file open: name one with --file (its name, id or link)',
      names.length ? `it has: ${names.join(', ')}` : undefined,
    )
  }
}

/** `get_basic_info` lists 100 artboards at most. The rest are the page's other top-level nodes,
 *  which `get_children` names without their size: that is read from each one's own markup. */
async function unlistedArtboards(
  peer: Peer,
  fileId: string | undefined,
  rootNodeId: string | undefined,
  listed: { id: string }[],
): Promise<PaperArtboard[] | undefined> {
  if (!rootNodeId) return undefined
  try {
    const { body } = paperAnswer(
      await peer.call('get_children', { nodeIds: [rootNodeId], ...(fileId ? { fileId } : {}) }),
    )
    const children =
      parsed<{ parents?: { children?: { id?: string; name?: string }[] }[] }>('get_children', body).parents?.[0]
        ?.children ?? []
    const known = new Set(listed.map((artboard) => artboard.id))
    return children.flatMap((child) =>
      child.id && !known.has(child.id) ? [{ id: child.id, name: child.name ?? child.id }] : [],
    )
  } catch (error) {
    if (error instanceof CliError) return undefined
    throw error
  }
}

/** The artboard `ref` names: by id, else by name. A name several artboards carry picks none of
 *  them, since which one was meant cannot be told. */
function artboardNamed(artboards: PaperArtboard[], ref: string): PaperArtboard | undefined {
  const byId = artboards.find((artboard) => artboard.id === ref)
  if (byId) return byId
  const named = artboards.filter((artboard) => artboard.name.toLowerCase() === ref.toLowerCase())
  if (named.length > 1)
    throw usage(
      `${named.length} artboards are named "${ref}": pass the one you mean as --id`,
      `${artboardTable(named.slice(0, 12)).join('\n')}${named.length > 12 ? '\n…' : ''}\n\`doop import paper list\` shows them all`,
    )
  return named[0]
}

/** The file's artboards as Paper lists them now, remembered for the next import. */
async function listArtboards(
  context: Context,
  peer: Peer,
  cache: PaperCache,
  known: string | undefined,
): Promise<{ fileId?: string; artboards: PaperArtboard[] }> {
  const answered = await paperInfo(peer, known)
  const fileId = answered.fileId ?? known
  const info = parsed<PaperInfo>('get_basic_info', answered.body)
  const artboards = artboardsIn(info)
  if (!artboards.length)
    throw new CliError('get_basic_info lists no artboards', EXIT.error, answered.body.slice(0, 600))
  if (info.truncated) {
    const rest = await unlistedArtboards(peer, fileId, info.rootNodeId, artboards)
    if (rest) artboards.push(...rest)
    else context.warnings.push(`Paper: ${info.truncatedMessage ?? 'not every artboard was listed'}`)
  }
  if (fileId) cache[fileId] = { ...cache[fileId], name: info.fileName ?? cache[fileId]?.name, artboards }
  return { fileId, artboards }
}

/** `doop import paper list`: the file's artboards, from memory when it has them, so that one of several of a
 *  name can be imported by its id. */
async function paperArtboards(context: Context, peer: Peer, cache: PaperCache): Promise<PaperArtboard[]> {
  const ref = (context.flags.file ?? context.env.PAPER_FILE)?.trim()
  const fileId = ref ? (knownFileId(cache, ref) ?? (await findFileId(peer, cache, ref))) : undefined
  const remembered =
    fileId && !context.flags.refresh && !context.env.PAPER_REFRESH ? cache[fileId]?.artboards : undefined
  return remembered ?? (await listArtboards(context, peer, cache, fileId)).artboards
}

function artboardTable(artboards: PaperArtboard[]): string[] {
  const wide = Math.max(2, ...artboards.map((artboard) => artboard.id.length))
  const named = Math.max(4, ...artboards.map((artboard) => artboard.name.length))
  const row = (id: string, name: string, size: string, place: string) =>
    `${id.padEnd(wide)}  ${name.padEnd(named)}  ${size.padEnd(11)}  ${place}`.trimEnd()
  return [
    row('ID', 'NAME', 'SIZE', 'POSITION'),
    ...artboards.map((artboard) =>
      row(
        artboard.id,
        artboard.name,
        artboard.width && artboard.height ? `${artboard.width}×${artboard.height}` : '',
        artboard.x === undefined || artboard.y === undefined ? '' : `${artboard.x}, ${artboard.y}`,
      ),
    ),
  ]
}

interface PaperRead {
  designs: Design[]
  asked: number
  fileId?: string
  tokensHash?: string
}

/** Reads the artboards asked for. Paper is asked as little as it takes: which file and which
 *  artboards it has are remembered (cli/doop/paperCache.ts), so an artboard imported by name from
 *  a file read before costs the one `get_jsx` call. */
async function paperDesigns(context: Context, peer: Peer, cache: PaperCache, wanted: string[]): Promise<PaperRead> {
  const width = numberFlag(context.flags.width, 'width')
  const height = numberFlag(context.flags.height, 'height')
  if ((width !== undefined && width <= 0) || (height !== undefined && height <= 0))
    throw usage('--width and --height must be positive')
  const ref = (context.flags.file ?? context.env.PAPER_FILE)?.trim()
  let fileId = ref ? (knownFileId(cache, ref) ?? (await findFileId(peer, cache, ref))) : undefined
  const remembered =
    fileId && !context.flags.refresh && !context.env.PAPER_REFRESH ? cache[fileId]?.artboards : undefined
  /* an id needs no list: Paper is asked for that artboard's markup and nothing else. Its name is
     the one remembered, else the one given, else the id */
  const ids = context.flags.id ?? []
  let picked: (PaperArtboard | undefined)[] = ids.length
    ? ids.map(
        (id) => remembered?.find((artboard) => artboard.id === id) ?? { id, name: context.flags.name ?? `Paper ${id}` },
      )
    : remembered && wanted.length
      ? wanted.map((name) => artboardNamed(remembered, name))
      : []
  const fromMemory = picked.length > 0 && picked.every(Boolean)
  if (!fromMemory) {
    const listed = await listArtboards(context, peer, cache, fileId)
    fileId = listed.fileId
    picked = wanted.length
      ? wanted.map((name) => {
          const found = artboardNamed(listed.artboards, name)
          if (!found)
            throw new CliError(
              `no artboard "${name}" in the Paper file`,
              EXIT.notFound,
              `it has: ${[...new Set(listed.artboards.map((artboard) => artboard.name))].slice(0, 20).join(', ')}\n\`doop import paper list\` shows them with their ids`,
            )
          return found
        })
      : listed.artboards
  }
  const designs: Design[] = []
  let tokensHash: string | undefined
  for (const artboard of picked) {
    if (!artboard) continue
    let answer: string[]
    try {
      answer = await peer.call('get_jsx', {
        nodeId: artboard.id,
        styles: 'inline',
        ...(fileId ? { fileId } : {}),
      })
    } catch (error) {
      if (!(error instanceof CliError)) throw error
      /* Paper rations its MCP calls (a weekly limit on its free plan): what was read before it
         stopped is still imported, and the rest is said */
      if (designs.length) {
        context.warnings.push(`stopped after ${designs.length} of ${picked.length} artboards: ${error.message}`)
        break
      }
      throw fromMemory
        ? new CliError(error.message, error.exitCode, 'if the artboard changed in Paper, run again with --refresh')
        : error
    }
    const read = paperAnswer(answer)
    tokensHash = read.tokensHash ?? tokensHash
    designs.push({
      name: artboard.name,
      jsx: read.body,
      width: artboard.width ?? width,
      height: artboard.height ?? height,
    })
  }
  return { designs, asked: picked.length, fileId, tokensHash }
}

/** The tokens of the Paper file that the designs name as `var(--…)` and `has` lacks. Paper's
 *  token types are Doop's own eleven, so they go over as they are. Paper is asked only when the
 *  ones remembered are of another state of the file than the one just read. */
async function paperTokens(
  context: Context,
  peer: Peer,
  cache: PaperCache,
  read: PaperRead,
  has: Set<string>,
): Promise<Token[]> {
  const named = new Set(read.designs.flatMap((design) => design.jsx.match(/--[\w-]+/g) ?? []))
  if ([...named].every((name) => has.has(name))) return []
  const kept = read.fileId ? cache[read.fileId]?.tokens : undefined
  if (kept && kept.hash === read.tokensHash) return kept.items.filter((token) => named.has(token.name))
  try {
    const answered = paperAnswer(
      await peer.call('get_tokens', { ...(read.fileId ? { fileId: read.fileId } : {}), format: 'json' }),
    )
    const items = parsed<{ tokens?: Token[] }>('get_tokens', answered.body).tokens ?? []
    if (read.fileId && answered.tokensHash)
      cache[read.fileId] = { ...cache[read.fileId], tokens: { hash: answered.tokensHash, items } }
    return items.filter((token) => named.has(token.name))
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    context.warnings.push(`the tokens were not read: ${error.message}`)
    return []
  }
}

async function canvasTokens(context: Context): Promise<Map<string, Token>> {
  const { value } = await callJson<{ tokens: Token[] }>(context.connection, 'get_tokens', {
    canvas_id: context.canvasId(),
  })
  return new Map(value.tokens.map((token) => [token.name, token]))
}

/** Creates on the canvas the tokens it does not have yet; one it has under another value is left
 *  alone and said. */
async function landTokens(context: Context, tokens: Token[], current: Map<string, Token>): Promise<number> {
  for (const token of tokens) {
    const held = current.get(token.name)
    if (held && String(held.value) !== String(token.value))
      context.warnings.push(`${token.name} is ${held.value} on the canvas and ${token.value} in Paper: kept`)
  }
  const wanted = tokens.filter((token) => !current.has(token.name))
  if (!wanted.length) return 0
  const written = await callJson<{ results?: { name: string; result: string; message?: string }[] }>(
    context.connection,
    'create_tokens',
    { canvas_id: context.canvasId(), tokens: wanted },
  )
  /* the call succeeds as a whole while refusing single tokens: each says how it went */
  const results = written.value.results ?? []
  for (const entry of results)
    if (entry.result !== 'created')
      context.warnings.push(`${entry.name} was not created: ${entry.message ?? entry.result}`)
  return results.filter((entry) => entry.result === 'created').length
}

function fileDesigns(context: Context, files: string[]): Design[] {
  if (!files.length) throw usage('usage: doop import jsx <file.jsx>…')
  if (context.flags.name && files.length > 1) throw usage('--name names one frame: pass one file with it')
  return files.map((file) => {
    const path = resolve(context.cwd, file)
    if (!existsSync(path)) throw new CliError(`${path} does not exist`, EXIT.notFound)
    return {
      name: context.flags.name ?? basename(file).replace(/\.[^.]+$/, ''),
      jsx: readFileSync(path, 'utf8'),
      width: numberFlag(context.flags.width, 'width'),
      height: numberFlag(context.flags.height, 'height'),
      sized: true,
      from: file,
      base: dirname(path),
    }
  })
}

/** The tokens as a stylesheet, for a file written with `-o`: on a canvas they are the canvas's. */
function tokenSheet(tokens: Token[]): string {
  return tokens.length ? `<style>:root{${tokens.map((token) => `${token.name}:${token.value}`).join(';')}}</style>` : ''
}

async function land(context: Context, designs: Design[], tokens: Token[] = []): Promise<Imported[]> {
  const out = context.flags.out ? resolve(context.cwd, context.flags.out) : undefined
  const hosted = new Map<string, string>()
  const written = new Map<string, number>()
  const imported: Imported[] = []
  for (const design of designs) {
    let markup: string
    try {
      markup = jsxToHtml(design.jsx)
    } catch (error) {
      if (error instanceof JsxError) throw new CliError(`${design.from ?? design.name}: ${error.message}`)
      throw error
    }
    const drawn = rootSize(markup)
    /* a size remembered from an earlier listing may be the artboard's old one */
    const width = design.sized ? (design.width ?? drawn.width) : (drawn.width ?? design.width)
    const height = design.sized ? (design.height ?? drawn.height) : (drawn.height ?? design.height)
    if (!width || !height) throw usage(`${design.name} does not say how large it is`, 'pass --width and --height')
    if (out) {
      mkdirSync(out, { recursive: true })
      /* artboards share names: each gets a file of its own */
      const slug = slugOf(design.name)
      const taken = (written.get(slug) ?? 0) + 1
      written.set(slug, taken)
      const file = join(out, `${taken > 1 ? `${slug}-${taken}` : slug}.html`)
      writeFileSync(file, jsxDocument(markup).replace('</head>', `${tokenSheet(tokens)}</head>`))
      imported.push({ name: design.name, width, height, file, assets: 0 })
      continue
    }
    const pictures = await hostPictures(context, jsxDocument(markup), design.base, hosted)
    const made = await createFrame(context.connection, context.canvasId(), pictures.html, {
      name: design.name,
      width,
      height,
      page: context.flags.page,
    })
    context.warnings.push(...made.warnings.map((warning) => `${design.name}: ${warning}`))
    imported.push({ name: design.name, width, height, frame: made.frame.id, assets: pictures.count })
  }
  return imported
}

export async function importDesign(context: Context): Promise<Outcome> {
  const [source, ...rest] = context.args
  let imported: Imported[]
  let tokens = 0
  let short = false
  if (source === 'jsx') imported = await land(context, fileDesigns(context, rest))
  else if (source === 'paper' && rest[0] === 'login' && rest.length === 1) {
    const server = await paperLogin(context.env, (line) => process.stderr.write(`${line}\n`))
    return { text: `signed in to Paper at ${server}`, data: { server } }
  } else if (source === 'paper' && rest[0] === 'logout' && rest.length === 1) {
    const had = paperLogout(context.env)
    return { text: had ? 'signed out of Paper' : 'not signed in to Paper', data: { signedOut: had } }
  } else if (source === 'paper') {
    /* `list`, `login` and `logout` alone are commands: an artboard of such a name goes by its id */
    const listing = rest[0] === 'list' && rest.length === 1
    /* every artboard is one call each of the few Paper allows a week: never by leaving names out */
    const ids = context.flags.id ?? []
    if (ids.length && (rest.length || context.flags.all)) throw usage('--id goes without artboard names or --all')
    if (!listing && !rest.length && !ids.length && !context.flags.all)
      throw usage(
        'say which artboards to import with --id (or by name), or pass --all for every one in the file',
        '`doop import paper list` shows them with their ids',
      )
    if (context.flags.all && rest.length) throw usage('--all takes no artboard names')
    /* Paper's desktop app unless this machine signed in to its remote server */
    const target = context.env.PAPER_MCP || paperSignedInTo(context.env) || PAPER_DEFAULT
    const refused = (error: unknown) => error instanceof CliError && error.exitCode === EXIT.auth
    const own = context.env.PAPER_TOKEN
    const peer = await connectPeer(target, 'Paper', own || (await paperToken(context.env, target)))
      /* a kept token Paper no longer takes is renewed once before giving up */
      .catch(async (error: unknown) => {
        if (own || !refused(error)) throw error
        const renewed = await paperToken(context.env, target, true)
        if (!renewed) throw error
        return connectPeer(target, 'Paper', renewed)
      })
      .catch((error: unknown) => {
        if (refused(error) && error instanceof CliError && target.startsWith('http'))
          throw new CliError(error.message, EXIT.auth, 'run `doop import paper login` to sign in to Paper')
        /* nothing was set up: the fallback is the desktop app's command, which may not be there,
           or may be another program of that name */
        if (target === PAPER_DEFAULT)
          throw new CliError(
            'not connected to Paper',
            EXIT.auth,
            'run `doop import paper login` to sign in, or open the Paper desktop app (its `paper mcp` did not answer)',
          )
        throw error
      })
    try {
      const cache = readPaperCache(context.env)
      try {
        if (listing) {
          const artboards = await paperArtboards(context, peer, cache)
          return { text: artboardTable(artboards).join('\n'), data: { artboards } }
        }
        const read = await paperDesigns(context, peer, cache, context.flags.all ? [] : rest)
        short = read.designs.length < read.asked
        /* tokens first: the frames name them. Those the canvas has are not asked of Paper again */
        const current = context.flags.out ? new Map<string, Token>() : await canvasTokens(context)
        const paper = await paperTokens(context, peer, cache, read, new Set(current.keys()))
        if (!context.flags.out) tokens = await landTokens(context, paper, current)
        imported = await land(context, read.designs, paper)
      } finally {
        writePaperCache(context.env, cache)
      }
    } finally {
      peer.close()
    }
  } else throw usage(`usage:\n${USAGE.join('\n')}`)
  return {
    text: [
      ...(tokens ? [`created    ${tokens} token${tokens === 1 ? '' : 's'}`] : []),
      ...imported.map((entry) => {
        const size = `${entry.width}×${entry.height}`
        const pictures = entry.assets ? `, ${entry.assets} picture${entry.assets === 1 ? '' : 's'} uploaded` : ''
        return entry.file
          ? `converted  ${entry.name}  ${size}  ->  ${entry.file}`
          : `imported   ${entry.name}  ${size}  frame ${entry.frame}${pictures}`
      }),
    ].join('\n'),
    data: { imported, tokens },
    ...(short ? { exitCode: EXIT.error } : {}),
  }
}

export const IMPORT_USAGE = USAGE
