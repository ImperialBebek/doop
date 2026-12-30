import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Lint as `bun run lint` does it, over probe files: this repo's oxlint.config.ts, its plugins and oxlint itself, run on
 * files laid out like the repo in a scratch directory. The rules that are JS plugins (`jsPlugins` in the config) are
 * tested this way rather than on their own because JS plugins are an alpha oxlint API: an upgrade that stopped
 * loading a plugin or calling a rule would otherwise pass lint in silence. The probes need not type-check or import
 * files that exist.
 */

const root = fileURLToPath(new URL('../', import.meta.url))

export interface Diagnostic {
  /** the rule as oxlint names it, `plugin(rule)`; absent on a report about a disable directive */
  code?: string
  /** relative to the directory linted, with forward slashes */
  filename: string
  message: string
  line: number
}

interface RawDiagnostic {
  code?: string
  filename: string
  message: string
  labels: { span: { line: number } }[]
}

/**
 * A scratch copy of the repo's lint setup holding `probes`, each a path and its source. Answers the scratch
 * directory, to remove afterwards; the copy is its `repo` folder.
 */
export async function scratchRepo(
  probes: Iterable<readonly [file: string, source: string, ...unknown[]]>,
): Promise<string> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'doop-lint-'))
  const dir = path.join(scratch, 'repo')
  await mkdir(path.join(dir, 'scripts'), { recursive: true })
  await copyFile(path.join(root, 'oxlint.config.ts'), path.join(dir, 'oxlint.config.ts'))
  /* the local plugins, and the packages they and the config load (a junction on Windows, which needs no rights) */
  for (const script of await readdir(path.join(root, 'scripts'))) {
    if (script.startsWith('lint-'))
      await copyFile(path.join(root, 'scripts', script), path.join(dir, 'scripts', script))
  }
  await symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction')
  for (const [file, source] of probes) {
    await mkdir(path.join(dir, path.dirname(file)), { recursive: true })
    await writeFile(path.join(dir, file), source.endsWith('\n') ? source : `${source}\n`)
  }
  return scratch
}

/** Every report oxlint makes on the files under `cwd`, a scratch repo or a link to one. */
export function lint(cwd: string): Diagnostic[] {
  const oxlint = path.join(root, 'node_modules/oxlint/bin/oxlint')
  const run = spawnSync(process.execPath, [oxlint, '-c', 'oxlint.config.ts', '-f', 'json', '.'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (!run.stdout.startsWith('{')) throw new Error(`oxlint printed no report: ${run.stdout}${run.stderr}`)
  return (JSON.parse(run.stdout) as { diagnostics: RawDiagnostic[] }).diagnostics.map((d) => ({
    code: d.code,
    filename: d.filename.split(path.sep).join('/'),
    message: d.message,
    line: d.labels[0]?.span.line ?? 0,
  }))
}

/** The reports of `rules` in one file, each as `line: message`, in order. */
export function reportsIn(diagnostics: Diagnostic[], file: string, rules: string[]): string[] {
  return diagnostics
    .filter((d) => d.filename === file && d.code !== undefined && rules.includes(d.code))
    .map((d) => `${d.line}: ${d.message}`)
    .sort()
}
