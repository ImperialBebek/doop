import { rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'vitest'
import { lint, scratchRepo } from './lintHarness.ts'

const short = '  // note\n'.repeat(9)
const long = `${short}  // tenth line\n`
const block = `/*\n${' * note\n'.repeat(8)} */\n`
const required = '/* oxlint-disable-next-line bensandee/max-comment-lines -- required license */\n'

it('reports each long comment once at its first line across the repository', async () => {
  const probes: [string, string, number[]][] = [
    ['src/view.tsx', `export const view = <div>{${block}}</div>`, [1]],
    ['server/http/route.ts', `export {}\n${long}${short}`, [2]],
    ['shared/types.ts', `/**\n${' * note\n'.repeat(8)} */\n${long}`, [1, 11]],
    ['actors/worker.mjs', block.replaceAll('\n', '\r\n'), [1]],
    ['src/short.ts', `${short}/*\n${' * note\n'.repeat(7)} */`, []],
    ['src/separate.ts', `${short}\n${short}export {} // trailing\n${short}`, []],
    ['src/string.ts', 'export const text = `' + long + block + '`', []],
    ['src/directive.ts', `${short}// @ts-expect-error missing type\nunknownName()`, [1]],
    ['src/license.ts', required + block.replace('/*', '/**\n * @license MIT'), []],
    ['src/notice.ts', `${required}// Copyright 2026 Example\n${long}`, []],
    ['tests/example.test.ts', long, [1]],
    ['scripts/example.mjs', `#!/usr/bin/env node\n${long}`, [2]],
    ['cli/example.ts', block, [1]],
    ['public/example.js', block, [1]],
    ['vscode-extension/src/example.ts', long, [1]],
    ['example.config.ts', block, [1]],
  ]
  const scratch = await scratchRepo(probes)
  try {
    const diagnostics = lint(path.join(scratch, 'repo'))
    for (const [file, , expected] of probes) {
      const reports = diagnostics.filter((d) => d.filename === file && d.code === 'bensandee(max-comment-lines)')
      expect(
        reports.map((d) => d.line).sort((a, b) => a - b),
        file,
      ).toEqual(expected)
    }
    expect(diagnostics.filter((d) => !d.code)).toEqual([])
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})
