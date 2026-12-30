import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lint, scratchRepo } from './lintHarness.ts'

/**
 * How files are named, by folder (.context/CODESTYLE.md#file-names). Which style counts depends on the order of three
 * overrides in this repo's oxlint.config.ts, so oxlint itself is asked, with that config, over files laid out like the
 * repo in a scratch directory (tests/lintHarness.ts).
 */

/* no two names in these lists may differ only in case: macOS and Windows would make one file of them */
const GOOD = [
  'server/db/authSchema.ts',
  'shared/doopAttrs.ts',
  'actors/actorSchema.ts',
  'cli/doop/paperAuth.ts',
  /* the command it is built into */
  'cli/doop-storybook.ts',
  'vscode-extension/src/canvasPanel.ts',
  'tests/mcpTools.test.ts',
  'tests/frameStatus.browser.test.tsx',
  'src/lib/frameCompose.ts',
  'src/lib/i18n/pt-BR/settings.ts',
  'src/frame-runtime/vitePlugin.ts',
  'src/App.tsx',
  'src/components/FrameView.tsx',
  'src/components/frame/useFrameDrag.ts',
  'src/pages/CanvasPage.tsx',
  'src/integrations/linear/LinearCard.tsx',
  'src/stories/Buttons.stories.tsx',
  'src/components/ui/alert-dialog.tsx',
  'src/hooks/use-mobile.ts',
  'scripts/doc-check.mjs',
  'scripts/bench/memory-probe.ts',
  'ios/scripts/local-https.mjs',
  'desktop/scripts/universal-app.mjs',
]

const BAD = [
  'server/db/auth-schema.ts',
  'server/canvas/CanvasStore.ts',
  'shared/doop-attrs.ts',
  'actors/actor-schema.ts',
  'cli/doop/paper-auth.ts',
  'vscode-extension/src/canvas-panel.ts',
  'tests/mcp-tools.test.ts',
  'tests/frame-status.browser.test.tsx',
  'src/lib/frame-compose.ts',
  'src/lib/FrameLayers.ts',
  'src/frame-runtime/vite-plugin.ts',
  'src/app-shell.tsx',
  'src/components/frame-view.tsx',
  'src/components/frame/use-frame-drag.ts',
  'src/pages/canvas-page.tsx',
  'src/integrations/linear/linear-card.tsx',
  'src/stories/all-buttons.stories.tsx',
  'src/components/ui/AlertDialog.tsx',
  'src/components/ui/dropdownMenu.tsx',
  'src/hooks/useMobile.ts',
  'scripts/docCheck.mjs',
  'scripts/bench/memoryProbe.ts',
  'ios/scripts/localHttps.mjs',
  'desktop/scripts/universalApp.mjs',
]

let scratch = ''
let reported: string[] = []

beforeAll(async () => {
  scratch = await scratchRepo([...GOOD, ...BAD].map((file) => [file, 'export {}'] as const))
  reported = lint(path.join(scratch, 'repo'))
    .filter((d) => d.code === 'unicorn(filename-case)')
    .map((d) => d.filename)
}, 60_000)

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true })
})

describe('file names', () => {
  it.each(GOOD)('%s is fine', (file) => {
    expect(reported).not.toContain(file)
  })
  it.each(BAD)('%s is reported', (file) => {
    expect(reported).toContain(file)
  })
})
