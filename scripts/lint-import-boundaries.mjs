import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AREAS, LOOSE, POINTING_UP, TOP } from './lint-server-areas.mjs'

/* The layer boundaries between shared/, src/, actors/ and server/, as an oxlint JS plugin
   (`jsPlugins` in oxlint.config.ts; .context/CODESTYLE.md#layer-boundaries). Each import is
   resolved to the file it names, both ends are put in a layer (the top folder), and an import the
   importing layer may not make is reported with what to do instead: ONLY lists all that shared/
   and actors/ may import, FORBIDDEN what src/ and server/ may not. It resolves paths, so an import is judged
   by the file it names, however many `../` or which alias spell it: oxlint's own
   no-restricted-imports only matches the import string.

   It checks `import` and `export … from` (type-only when written `import type` / `export type`:
   `import { type X }` stays a runtime import under verbatimModuleSyntax), `import()`, the type
   `import('…').T` and `require()`, through relative paths and the `@/` alias. Packages are not
   its concern, nor `import.meta.glob`; `import x = require()` cannot occur (erasableSyntaxOnly).
   `server-areas` does the same inside server/, where each area has a folder and the areas stand in
   an order (scripts/lint-server-areas.mjs): a file imports from its own area and those below it.

   tests/importBoundariesLint.fast.test.ts runs both through oxlint. */

/** The real path, so a checkout opened through a symlink or junction is still inside ROOT. */
function real(file) {
  try {
    return realpathSync.native(file)
  } catch {
    return file
  }
}

const ROOT = real(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))

const LAYERS = ['shared', 'src', 'actors', 'server', 'generated']
const NAMES = {
  shared: 'shared/',
  src: 'src/ (the browser app)',
  actors: 'actors/ (the canvas actor)',
  server: 'server/',
  generated: 'generated/ (the actor client)',
  'shared/api': 'shared/api/ (the route definitions)',
}

/** The layer of a repo-relative path (a file, or a layer's folder itself as `'../server'`
 *  names it): its top folder, or undefined outside the five. */
function layerOf(file) {
  const [top = ''] = file.split('/')
  return LAYERS.includes(top) ? top : undefined
}

/** The layer an import reaches: its target's, with the route definitions (and routePattern.ts, which
 *  reads them) apart from the rest of shared/, since the browser may import only their types. */
const reachedBy = (target) => (/^shared\/(api(\/|$)|routePattern\b)/.test(target) ? 'shared/api' : layerOf(target))

const FROM_SHARED =
  'shared/ runs in the browser, on the server and in the canvas actor, so it imports only shared/ and packages. Move the piece you need into shared/, or have the caller pass it in.'
const BROWSER_TO_SERVER =
  'The browser app reaches the server over HTTP and the canvas room socket, never by import. Move what both sides need into shared/.'
const FROM_ACTOR =
  'The canvas actor is built independently: it imports only actors/, shared/ and packages. Move what it needs into shared/.'

/* The layers that run outside the server and the browser, which may import only the folders
   listed (and packages): anything else in the repository is reported, a folder outside the five
   or a file at the root such as package.json among them. shared/ is loaded by every side, and
   the actor is deployed on its own with only what it imports. */
const ONLY = {
  shared: { allowed: ['shared'], message: FROM_SHARED },
  actors: { allowed: ['actors', 'shared'], message: FROM_ACTOR },
}

/* For src/ and server/: imported layer -> what to do instead. An edge not listed is allowed:
   each imports itself, shared/ and the folders beside the five, and server/ imports the
   generated actor client. `types: true` lets `import type` through and stops everything else:
   the types of what goes to and from the actor are declared in actors/actor.ts, beside the
   methods that take and answer them, because Durable Actors’ client generator copies a public method's
   types only from the actor's own file (bun run actors:generate refuses one declared elsewhere). */
const FORBIDDEN = {
  src: {
    server: BROWSER_TO_SERVER,
    generated:
      'generated/actors is the server-side client of the canvas actors: the browser talks to its actor over the actor socket (src/lib/actorFrames.ts).',
    /* the browser talks to its canvas's actor over the actor's socket (src/lib/actorFrames.ts,
       src/lib/actorReads.ts) and needs only the shapes of what goes over it */
    actors: {
      types: true,
      message:
        'The canvas actor runs in Durable Actors, not in the browser: import its types with `import type` and talk to it over its socket (src/lib/actorFrames.ts). Logic both need goes in shared/.',
    },
    /* their schemas would bring zod into the browser's bundle */
    'shared/api': {
      types: true,
      message:
        'The route definitions hold the schemas the server checks a request with: import their types with `import type`, and call a route by its key (`call`, src/lib/api.ts).',
    },
  },
  server: {
    src: 'server/ does not import the browser app. Move what both sides need into shared/.',
    /* the server calls canvas actors through the generated client (generated/actors), typed with
       the actor's own types (server/canvas/actor/actorHost.ts and the other actor*.ts files); the actor's code
       never runs in the server process */
    actors: {
      types: true,
      message:
        'server/ calls the canvas actor through its generated client (generated/actors) and imports only its types from actors/, with `import type`.',
    },
  },
}

/** The repo-relative path an import names, or undefined for a package or a path out of the repo. */
function resolveImport(filename, specifier) {
  const bare = specifier.replace(/[?#].*$/, '')
  let absolute
  if (bare.startsWith('.')) absolute = path.resolve(path.dirname(filename), bare)
  else if (bare.startsWith('@/')) absolute = path.join(ROOT, 'src', bare.slice(2))
  else return undefined
  const relative = path.relative(ROOT, absolute).split(path.sep).join('/')
  return relative.startsWith('..') ? undefined : relative
}

// scripts/register-addons.mjs forwards each optional entry to its counterpart.
const REGISTRATIONS = new Set([
  'server/optionalExtensions.ts',
  'server/optionalEnv.ts',
  'shared/optionalExtensions.ts',
  'src/integrations/optionalFormats.ts',
  'src/integrations/optionalIntegrations.tsx',
  'src/integrations/optionalMessages.ts',
])

/** What an import from layer `from` of the repo-relative `target` crosses into and what to do
 *  instead, or undefined when it may import it. */
function crossing(from, target, file) {
  const [top = ''] = target.split('/')
  if (top === 'addons') {
    if (target === `addons/${file}` && REGISTRATIONS.has(file)) return undefined
    return { to: top, message: 'Use the extension list for this layer instead.' }
  }
  const only = ONLY[from]
  if (only) return only.allowed.includes(top) ? undefined : { to: top, message: only.message }
  const to = reachedBy(target)
  const edge = to && FORBIDDEN[from]?.[to]
  if (!edge) return undefined
  return typeof edge === 'string' ? { to, message: edge } : { to, ...edge }
}

/** How a report names what was imported: the layer, another folder, or a file at the root
 *  (a name with an extension; `'../tests'` names the folder). */
function nameOf(to, target) {
  if (NAMES[to]) return NAMES[to]
  if (!target) return 'the repository root'
  return target.includes('/') || !/\.[^.]+$/.test(target) ? `${to}/` : target
}

/** The file being linted: its real path, and that path from the root of the repository. */
function linted(context) {
  const filename = real(context.filename)
  return { filename, file: path.relative(ROOT, filename).split(path.sep).join('/') }
}

/** The visitor that calls `check(source, typeOnly)` for everything a file imports. */
const onImports = (check) => ({
  ImportDeclaration: (node) => check(node.source, node.importKind === 'type'),
  ExportNamedDeclaration: (node) => check(node.source, node.exportKind === 'type'),
  ExportAllDeclaration: (node) => check(node.source, node.exportKind === 'type'),
  ImportExpression: (node) => check(node.source, false),
  /* `import('../x').T` in a type position: its string sits in a literal type */
  TSImportType: (node) => check(node.source ?? node.argument?.literal, true),
  'CallExpression[callee.name="require"]': (node) => check(node.arguments[0], false),
})

const layers = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep the shared/, src/, actors/ and server/ layers apart.' },
    schema: [],
  },
  create(context) {
    const { filename, file } = linted(context)
    const from = layerOf(file)
    if (!ONLY[from] && !FORBIDDEN[from]) return {}

    function check(source, typeOnly) {
      if (source?.type !== 'Literal' || typeof source.value !== 'string') return
      const target = resolveImport(filename, source.value)
      const crossed = target !== undefined && crossing(from, target, file)
      if (!crossed) return
      const { to, types = false, message } = crossed
      if (types && typeOnly) return
      context.report({
        node: source,
        message: `'${source.value}' crosses from ${NAMES[from]} into ${nameOf(to, target)}. ${message}`,
      })
    }

    return onImports(check)
  },
}

/** A file of server/ as scripts/lint-server-areas.mjs names it: its path in there, without the ending. */
const serverName = (file) => file.replace(/^server\//, '').replace(/\.\w+$/, '')

/** The area of a file of server/. A folder that is none is answered as it is, whatever is inside it. */
function areaOf(name) {
  const [folder, inner, file] = name.split('/')
  if (!inner) return LOOSE[name]
  const atTop = file && (inner === 'routes' || (folder === 'http' && inner === 'middleware'))
  return atTop && AREAS.includes(folder) ? TOP : folder
}

const areaName = (area) => (area === TOP ? 'the top (routes, middleware and what starts the server)' : `${area}/`)

const serverAreas = {
  meta: {
    type: 'problem',
    docs: { description: 'Give every file of server/ an area, and let the areas import one way.' },
    schema: [],
  },
  create(context) {
    const { filename, file } = linted(context)
    if (!file.startsWith('server/')) return {}
    const name = serverName(file)
    const area = areaOf(name)
    const report = (message) => context.report({ loc: { line: 1, column: 0 }, message })
    if (!AREAS.includes(area)) {
      const Program = () =>
        report(
          area === undefined
            ? 'server/ itself holds only what starts the server. Put this file in the folder of its area: docs/architecture/README.md says what each is for.'
            : `server/${area}/ is not an area. Use one that docs/architecture/README.md lists, or give the new one its place in scripts/lint-server-areas.mjs and a line there.`,
        )
      return { Program }
    }

    const gone = new Set(POINTING_UP[name])
    function check(source, typeOnly) {
      if (typeOnly || source?.type !== 'Literal' || typeof source.value !== 'string') return
      const target = resolveImport(filename, source.value)
      if (!target?.startsWith('server/')) return
      const imported = serverName(target)
      const to = areaOf(imported)
      if (AREAS.indexOf(to) <= AREAS.indexOf(area)) return
      gone.delete(imported)
      if (POINTING_UP[name]?.includes(imported)) return
      context.report({
        node: source,
        message: `'${source.value}' points up, from ${areaName(area)} to ${areaName(to)}. In server/ an area imports only those before it in scripts/lint-server-areas.mjs. Take what this needs as an argument, connect the two in server/wiring.ts, or move the shared piece down.`,
      })
    }
    return {
      ...onImports(check),
      'Program:exit': () => {
        for (const entry of gone)
          report(`This file no longer imports ${entry}: take that out of POINTING_UP in scripts/lint-server-areas.mjs.`)
      },
    }
  },
}

export default { meta: { name: 'boundaries' }, rules: { layers, 'server-areas': serverAreas } }
