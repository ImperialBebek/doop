import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ActorCompiler } from 'durable-actors/compiler'
import { generateClientArtifacts } from 'durable-actors/codegen'
const entrypoint = 'actors/actor.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = path.join(root, 'generated/actors')

/** Every file under `dir`, as paths relative to it. */
async function listFiles(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort()
}

function compileContract() {
  const compile = () => new ActorCompiler().compileContract(path.join(root, entrypoint))
  // TypeScript cannot emit relative imports across Windows drives. The compiler
  // creates and removes its own temporary declaration directory under TEMP.
  if (process.platform !== 'win32' || !path.isAbsolute(path.relative(root, tmpdir()))) return compile()
  const previous = process.env.TEMP
  try {
    process.env.TEMP = root
    return compile()
  } finally {
    if (previous === undefined) delete process.env.TEMP
    else process.env.TEMP = previous
  }
}

export async function generateActors(check = false) {
  const contract = compileContract()
  // Compile the contract locally. No project credentials or running service are needed.
  const files = new Map(await generateClientArtifacts(contract))
  // The generated client embeds the MIT-licensed Durable Actors runtime.
  files.set('LICENSE.md', await readFile(path.join(root, 'node_modules/durable-actors/LICENSE.md'), 'utf8'))
  const existing = await listFiles(output).catch((/** @type {unknown} */ error) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  const unexpected = existing.filter((name) => !files.has(name))
  if (check && unexpected.length) throw new Error(`Unexpected files in generated/actors: ${unexpected.join(', ')}`)
  for (const file of unexpected) await rm(path.join(output, file))
  for (const [file, expected] of files) {
    const dest = path.join(output, file)
    if ((await readFile(dest, 'utf8').catch(() => undefined)) === expected) continue
    if (check) throw new Error(`Stale generated actor client: ${file}. Run bun run actors:generate.`)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, expected)
  }
  console.log(`[actors] Generated client ${check ? 'is current' : 'updated'}.`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).some((arg) => arg !== '--check')) throw new Error('Usage: generate-actors.mjs [--check]')
  await generateActors(process.argv.includes('--check'))
}
