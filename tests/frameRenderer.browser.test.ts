import { createHash } from 'node:crypto'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { wireComponent, type ComponentDef } from '../shared/components'
import { wakingHtml } from '../shared/frameWake'
import type { RenderBatch } from '../src/lib/frameRenderer'
import { browserRig, openBrowser } from './browser'

it.skipIf(!findBrowserPath())(
  'runs the shared engine in a real browser worker and admits only exact expansions',
  async () => {
    const browser = await openBrowser()
    try {
      const page = await browser.newPage()
      await page.goto(browserRig().fixtureOrigin)
      const def: ComponentDef = {
        id: 'cbadge0000',
        name: 'Badge',
        description: '',
        template: '<div><b>Ready 🧩</b></div>',
        css: '',
        rawCss: '',
        head: [],
        props: [],
        slots: [],
        rev: 1,
        mainFrameId: null,
        history: [],
        createdAt: 1,
        updatedAt: 1,
        updatedBy: 'Ada',
      }
      const source = '<main><doop-use component="cbadge0000" id="abc123"></doop-use><p>Beside it</p></main>'
      const expected = wakingHtml(source, [def], 'one')
      expect(expected).toContain('Ready 🧩')
      const next = { ...def, template: '<div><b>Revised</b></div>', rev: 2 }
      const changed = wakingHtml(source, [next], 'one')
      const input = (html: string) => ({
        frameId: 'one',
        source,
        digest: createHash('sha256').update(html, 'utf16le').digest('hex'),
      })
      const big = { ...def, template: '<div>' + '🧩'.repeat(20000) + '</div>' }
      const largeSource = '<p>' + 'x'.repeat(34000) + '</p>' + source
      const largeHtml = wakingHtml(largeSource, [big], 'one')
      const editable = {
        ...def,
        template: '<span data-doop-part="root" data-doop-prop="label">Old</span>',
        props: [{ name: 'label', type: 'text' as const }],
      }
      const before = '<doop-use component="cbadge0000" id="abc123"></doop-use>'
      const after = before.replace(' id=', ' label="New 🧩" id=')
      const reference = { before, after, baseVersion: 1 }
      const old = wakingHtml(before, [editable], 'one')
      const updated = wakingHtml(after, [editable], 'one')
      expect(updated).toContain('New 🧩')
      const patch = (baseline: string, target: string) => ({ ...input(target), source: baseline, reference })
      const missing = '<p>Unrelated</p>'
      const jobs: RenderBatch[] = [
        { job: 1, definitions: [wireComponent(def)], inputs: [input(expected), input(changed)] },
        { job: 2, definitions: [wireComponent(next)], inputs: [input(changed)] },
        { job: 3, inputs: [input(changed), { ...input('bad'), source: '<p>different</p>' }] },
        { job: 4, inputs: [{ ...input(largeHtml), source: largeSource }] },
        { job: 5, definitions: [wireComponent(big)], inputs: [{ ...input(largeHtml), source: largeSource }] },
        {
          job: 6,
          definitions: [wireComponent(editable)],
          inputs: [
            // Even hashes matching a no-op or naive first replacement must be rejected.
            patch(missing, missing),
            patch(old + old, updated + old),
            patch(old, updated + '!'),
            patch(old, updated),
          ],
        },
      ]
      const bundle = await build({
        entryPoints: ['src/lib/frameRender.worker.ts'],
        bundle: true,
        write: false,
        platform: 'browser',
        format: 'esm',
      })
      const results = await page.evaluate(
        async (code, batches) => {
          const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
          const worker = new Worker(url, { type: 'module' })
          try {
            const answers: string[][] = []
            for (const job of batches)
              answers.push(
                await new Promise<string[]>((resolve, reject) => {
                  worker.onerror = (e) => reject(new Error(e.message))
                  worker.onmessage = (e) => resolve(e.data.results)
                  worker.postMessage(job)
                }),
              )
            return answers
          } finally {
            worker.terminate()
            URL.revokeObjectURL(url)
          }
        },
        bundle.outputFiles[0]!.text,
        jobs,
      )
      expect(results).toEqual([
        [expected, null],
        [changed],
        [changed, null],
        [null],
        [largeHtml],
        [null, null, null, updated],
      ])
    } finally {
      await browser.close()
    }
  },
  30000,
)
