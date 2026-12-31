import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * List the canvas actor's source files and runtime dependencies for a standalone build.
 */

const root = fileURLToPath(new URL('../', import.meta.url))
/** The order a bare `.sort()` gives strings, by UTF-16 code unit, spelled out. */
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
/** The canvas actor's own folder, a layer of its own (.context/CODESTYLE.md#layer-boundaries). */
const actorDir = 'actors'
export const entrypoint = `${actorDir}/actor.ts`
/* the actor applies these itself when it wakes; deployed whole, the SQL files beside the module */
export const migrations = `${actorDir}/actor-db/migrations`

/**
 * Stage actors/ as src/ so the standalone entry point is src/actor.ts.
 * Its relative imports still resolve against the sibling shared/ directory.
 */
export function deployedPath(file) {
  if (file.startsWith(`${actorDir}/`)) return `src/${file.slice(actorDir.length + 1)}`
  /* only the actor's own files may land in src/, alongside the entrypoint */
  if (file.startsWith('src/')) throw new Error(`the actor imports ${file}, which would be deployed in its place`)
  return file
}

/** Is the module at this URL the script Node was started with? By real path: Node resolves
 *  a symlinked script to its target for `import.meta.url` and leaves `argv[1]` as typed. */
export function isEntry(moduleUrl) {
  if (!process.argv[1] || !existsSync(process.argv[1])) return false
  return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl))
}

/** The project file a relative import names: as written, or the TypeScript behind a `.js`. */
function resolved(from, specifier) {
  const target = path.resolve(path.dirname(from), specifier)
  const candidates = [target, target.replace(/\.js$/, '.ts'), `${target}.ts`]
  const found = candidates.find((candidate) => existsSync(candidate) && path.extname(candidate))
  if (!found) throw new Error(`${path.relative(root, from)} imports ${specifier}, which is not a file`)
  return found
}

/** The text of a string literal node, or undefined for anything computed. */
function literalText(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node?.type === 'TSLiteralType') return literalText(node.literal)
  return undefined
}

/** The module a syntax node names, where it names one with a literal. */
function namedModule(node) {
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
    case 'ImportExpression':
      return literalText(node.source)
    /* `import("./x").T` in a type position; the field was `argument` before it was `source` */
    case 'TSImportType':
      return literalText(node.source ?? node.argument)
    /* `import x = require("./x")` */
    case 'TSExternalModuleReference':
      return literalText(node.expression)
    case 'CallExpression':
      if (node.callee?.type !== 'Identifier' || node.callee.name !== 'require') return undefined
      return node.arguments.length === 1 ? literalText(node.arguments[0]) : undefined
    default:
      return undefined
  }
}

/** Every module specifier a source file names, in the order written, after the declaration
 *  files it asks for by `/// <reference path="…" />`: those are comments to a parser, and the
 *  deploy's type check needs them staged like any import. */
function importedBy(file, source, parseSync) {
  const { program, errors } = parseSync(file, source)
  const fatal = errors.find((error) => error.severity === 'Error')
  if (fatal) throw new Error(`${path.relative(root, file)} does not parse: ${fatal.message}`)
  const specifiers = [...source.matchAll(/^\/\/\/\s*<reference\s+path="([^"]+)"\s*\/>/gm)].map(([, referenced]) =>
    referenced.startsWith('.') ? referenced : `./${referenced}`,
  )
  const pending = [program]
  for (let node = pending.pop(); node; node = pending.pop()) {
    const specifier = namedModule(node)
    if (specifier !== undefined) specifiers.push(specifier)
    for (const value of Object.values(node)) {
      const children = Array.isArray(value) ? value : [value]
      /* reversed, since the stack hands back the last one first */
      for (const child of children.toReversed()) {
        if (child && typeof child === 'object' && typeof child.type === 'string') pending.push(child)
      }
    }
  }
  return specifiers
}

/**
 * Every project file the actor's entrypoint reaches and the packages those files name:
 * every `import` and `export … from`, type-only ones too (the deploy type-checks the whole
 * program), and `import()` and `require()` of a literal, an `import("…")` type among
 * them (`importedBy`). So a file the actor starts importing is staged with no list to keep, and only what
 * it imports leaves the repository. The migrations directory is deployed whole and is not
 * listed file by file.
 */
export async function actorSources() {
  const { parseSync } = await import('oxc-parser')
  const files = new Set()
  const packages = new Set()
  const pending = [path.join(root, entrypoint)]
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (files.has(file)) continue
    if (path.relative(root, file).startsWith('..')) throw new Error(`${file} is outside the repository`)
    files.add(file)
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue
    for (const specifier of importedBy(file, await readFile(file, 'utf8'), parseSync)) {
      if (specifier.startsWith('node:')) continue
      if (specifier.startsWith('.')) pending.push(resolved(file, specifier))
      else packages.add(specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/'))
    }
  }
  return {
    files: [...files]
      .map((file) => path.relative(root, file).split(path.sep).join('/'))
      .filter((file) => !file.startsWith(`${migrations}/`))
      .sort(byCodeUnit),
    packages: [...packages].sort(byCodeUnit),
  }
}

/**
 * The copy of a package a bundled file belongs to, as the directory it is installed in
 * (`node_modules/parse5/node_modules/entities`), with the package's name; undefined for a
 * file of the project's own. A copy is told from another of the same name by where it
 * is; where that is says nothing about any lockfile, and is not used for one.
 */
export function packageCopy(file) {
  const parts = file.split(path.sep).join('/').split('/')
  const last = parts.lastIndexOf('node_modules')
  if (last === -1) return undefined
  const scoped = parts[last + 1]?.startsWith('@')
  const name = scoped ? `${parts[last + 1]}/${parts[last + 2]}` : parts[last + 1]
  return { copy: parts.slice(0, last + (scoped ? 3 : 2)).join('/'), name }
}

// The actor runtime supplies durable-actors, so keep it external when tracing the bundle.
export async function bundledGraph() {
  let esbuild
  try {
    esbuild = await import('esbuild')
  } catch (error) {
    throw new Error(
      'esbuild is not installed: install the project (bun install) before asking what the actor bundles',
      {
        cause: error,
      },
    )
  }
  const { metafile } = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [entrypoint],
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    external: ['durable-actors', 'durable-actors/*'],
    loader: { '.sql': 'text' },
  })
  const roots = new Set()
  const packages = {}
  for (const [file, input] of Object.entries(metafile.inputs)) {
    const from = packageCopy(file)
    if (from) packages[from.copy] ??= { name: from.name, needs: [] }
    for (const imported of input.imports) {
      const to = imported.external ? undefined : packageCopy(imported.path)
      if (!to || to.copy === from?.copy) continue
      packages[to.copy] ??= { name: to.name, needs: [] }
      if (!from) roots.add(to.copy)
      else if (!packages[from.copy].needs.includes(to.copy)) packages[from.copy].needs.push(to.copy)
    }
  }
  if (!roots.size) throw new Error(`the bundle of ${entrypoint} holds no third-party package: it was not read`)
  return { roots: [...roots].sort(byCodeUnit), packages }
}

// A missing entry is expected when comparing against an older lockfile, but fails the current build.
export function resolveBundled(lockText, { roots, packages }, { missing = 'throw' } = {}) {
  try {
    return resolveAll(lockText, roots, packages)
  } catch (error) {
    if (missing !== 'differs' || !(error instanceof MissingFromLockfile)) throw error
    return [`not the same bundle: ${error.message}`]
  }
}

class MissingFromLockfile extends Error {}

function resolveAll(lockText, roots, packages) {
  /* bun.lock is JSON with trailing commas */
  const entries = JSON.parse(lockText.replace(/,(\s*[}\]])/g, '$1')).packages ?? {}
  const nearest = (from, name) => {
    const parts = from.split('/')
    const chain = []
    for (let at = 0; at < parts.length; at++)
      chain.push(parts[at].startsWith('@') ? `${parts[at]}/${parts[++at]}` : parts[at])
    for (let depth = chain.length; depth > 0; depth--) {
      const nested = `${chain.slice(0, depth).join('/')}/${name}`
      if (entries[nested]) return nested
    }
    return entries[name] ? name : undefined
  }
  const resolved = new Set()
  const seen = new Set()
  const pending = roots.map((copy) => {
    const { name } = packages[copy]
    if (!entries[name]) throw new MissingFromLockfile(`the actor bundles ${name}, which this lockfile does not have`)
    return [copy, name]
  })
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [copy, key] = next
    if (seen.has(`${copy} ${key}`)) continue
    seen.add(`${copy} ${key}`)
    resolved.add(entries[key][0])
    for (const need of packages[copy].needs) {
      const { name } = packages[need]
      const found = nearest(key, name)
      if (!found)
        throw new MissingFromLockfile(
          `the actor bundles ${name} (imported by ${packages[copy].name}), which this lockfile does not have`,
        )
      pending.push([need, found])
    }
  }
  return [...resolved].sort(byCodeUnit)
}

/* `files` and `packages` list what the actor is built from, off its imports alone.
   `bundled` prints what the bundler found, as JSON, to bundle once and ask several
   lockfiles: `lock [lockfile] [bundled.json] [--missing-differs]` resolves it in a lockfile
   (bun.lock here, without one; bundling for itself, without the JSON). Only `lock` with a saved
   graph works without installing the project. */
if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2)
  const flags = args.filter((arg) => arg.startsWith('--'))
  const [what = 'files', file, bundled] = args.filter((arg) => !arg.startsWith('--'))
  const lines = (list) => [...new Set(list)].sort(byCodeUnit).join('\n')
  const modes = {
    files: async () => lines([...(await actorSources()).files, migrations]),
    packages: async () => lines((await actorSources()).packages),
    bundled: async () => JSON.stringify(await bundledGraph()),
    lock: async () =>
      lines(
        resolveBundled(
          await readFile(file ?? path.join(root, 'bun.lock'), 'utf8'),
          bundled ? JSON.parse(await readFile(bundled, 'utf8')) : await bundledGraph(),
          { missing: flags.includes('--missing-differs') ? 'differs' : 'throw' },
        ),
      ),
  }
  if (!modes[what]) throw new Error(`actor-sources: ${what} is not one of ${Object.keys(modes).join(', ')}`)
  let out
  try {
    out = await modes[what]()
  } catch (error) {
    throw new Error(`actor-sources ${[what, file, bundled].filter(Boolean).join(' ')}: ${error.message}`, {
      cause: error,
    })
  }
  if (!out) throw new Error(`actor-sources ${what}: found nothing, so the actor's sources were not read`)
  console.log(out)
}
