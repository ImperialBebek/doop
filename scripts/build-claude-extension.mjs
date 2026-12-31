// Keep nested dependencies and license files intact. Claude runs the bundled proxy without an install step.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

const root = resolve(fileURLToPath(new URL('../', import.meta.url)))
const output = join(root, 'public/claude-extension/doop.mcpb')
const date = new Date('2026-01-01T00:00:00Z')
const packed = new Set()

const SKIPPED_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'docs', 'example', 'examples'])
const SKIPPED_FILES = /\.(d\.[cm]?ts|map|md|markdown)$/i
const KEPT_FILES = /^(licen[cs]e|notice|copying)\b/i

/** Every file under a package directory to ship, as [source, destination], in name order. */
async function filesIn(directory) {
  const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  const nested = await Promise.all(
    entries.map(async (entry) => {
      // Dependencies are visited separately; never sweep in unrelated packages.
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) return []
      const source = join(directory, entry.name)
      if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : filesIn(source)
      if (SKIPPED_FILES.test(entry.name) && !KEPT_FILES.test(entry.name)) return []
      return [[source, relative(root, source).split(sep).join('/')]]
    }),
  )
  return nested.flat()
}

/** The installed directory of every package the proxy loads, closest dependency first. */
async function packageDirectories(name, parent) {
  // Walk Node's installed package locations, closest dependency first. Bun
  // treats undici as a built-in and returns null from require.resolve.paths,
  // but the archive still needs the real package for Claude's Node runtime.
  // Reading manifests directly also handles restrictive package exports.
  let directory
  for (let search = parent; ; search = dirname(search)) {
    if (basename(search) !== 'node_modules') {
      const candidate = join(search, 'node_modules', name)
      if (existsSync(join(candidate, 'package.json'))) {
        directory = candidate
        break
      }
    }
    if (search === root) break
  }
  if (!directory || !relative(root, directory).startsWith(`node_modules${sep}`)) {
    throw new Error(`Cannot package ${name}: install dependencies with bun install first`)
  }
  if (packed.has(directory)) return
  packed.add(directory)
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  for (const dependency of Object.keys(manifest.dependencies ?? {}).sort()) {
    await packageDirectories(dependency, directory)
  }
}

await packageDirectories('mcp-remote', root)
const files = [
  ...(await Promise.all([...packed].map(filesIn))).flat(),
  [join(root, 'claude-extension/manifest.json'), 'manifest.json'],
  [join(root, 'claude-extension/README.md'), 'README.md'],
  [join(root, 'public/logo.png'), 'icon.png'],
  [join(root, 'LICENSE'), 'LICENSE'],
]
const contents = await Promise.all(
  files.map(async ([source]) => {
    const [info, data] = await Promise.all([stat(source), readFile(source)])
    return { mode: info.mode & 0o777, data }
  }),
)

const hash = createHash('sha256')
hash.update(await readFile(fileURLToPath(import.meta.url)))
hash.update(createRequire(import.meta.url)('jszip/package.json').version)
for (const [index, [, destination]] of files.entries()) {
  const { mode, data } = contents[index]
  hash.update(`\0${destination}\0${mode}\0${data.length}\0`)
  hash.update(data)
}
const comment = `doop-inputs ${hash.digest('hex')}`

const current = existsSync(output) && (await readFile(output)).subarray(-comment.length).toString('latin1') === comment
if (current && !process.argv.includes('--force')) {
  console.log(`public/claude-extension/doop.mcpb is up to date (${packed.size} bundled packages)`)
} else {
  const zip = new JSZip()
  for (const [index, [, destination]] of files.entries()) {
    const { mode, data } = contents[index]
    zip.file(destination, data, { date, unixPermissions: mode })
  }
  await mkdir(dirname(output), { recursive: true })
  await writeFile(
    output,
    await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      platform: 'UNIX',
      comment,
    }),
  )
  console.log(`Built public/claude-extension/doop.mcpb (${packed.size} bundled packages)`)
}
