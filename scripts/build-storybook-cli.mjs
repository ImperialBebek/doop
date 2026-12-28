import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/* The Storybook CLI (cli/doop-storybook.ts) as one file Doop serves at /cli/doop-storybook.mjs,
   for a Storybook only the developer's machine reaches. See .context/reference/storybook.md. */
const out = new URL('../public/cli/', import.meta.url)
await mkdir(out, { recursive: true })
await build({
  entryPoints: [fileURLToPath(new URL('../cli/doop-storybook.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('doop-storybook.mjs', out)),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  banner: { js: '#!/usr/bin/env node' },
  /* the page is handed functions by their source: keep it free of esbuild's helpers */
  keepNames: false,
  minify: false,
})
console.log('Built the Storybook CLI in public/cli')
