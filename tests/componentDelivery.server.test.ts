import type { ReferenceChange } from '../shared/componentPropertyCommand.ts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { wireComponent } from '../shared/components.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import { build } from 'esbuild'
import { findBrowserPath, launchBrowser } from '../server/render/screenshot.ts'
import type { RenderBatch } from '../src/lib/frameRenderer.ts'
import { expect, it } from 'vitest'
import { benchEnv, loop, memory, propagationIdle, serverCpu } from '../scripts/bench/server.ts'
import { buildComponentCanvas, ICON_FRAME, screenName, SCREENS } from '../scripts/bench/component-canvas.ts'
import { COMPOSES_HEADER, composeFrameHtml } from '../shared/frameCompose.ts'
import type { FrameViewPage } from '../shared/frameViews.ts'
import type { Canvas } from '../shared/types.ts'
import { Client, startServer } from './harness.ts'

const digest = (s: string) => createHash('sha256').update(s, 'utf16le').digest('hex')
async function json<T>(response: Promise<Response>): Promise<T> {
  const res = await response
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 240))
  return res.json() as Promise<T>
}

// Check the actual bundled browser worker against the server digests.
// Time job dispatch through response, excluding CDP and network transfer.
async function browserExpansion(origin: string, batches: RenderBatch[]) {
  if (!findBrowserPath()) return
  const bundle = await build({
    entryPoints: ['src/lib/frameRender.worker.ts'],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
  })
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage()
    await page.goto(origin + '/healthz')
    const result = await page.evaluate(
      async (code, jobs) => {
        const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
        const worker = new Worker(url, { type: 'module' })
        const start = performance.now()
        let rendered = 0
        try {
          for (const job of jobs) {
            const answers = await new Promise<(string | null)[]>((resolve, reject) => {
              worker.onerror = (e) => reject(new Error(e.message))
              worker.onmessage = (e) => resolve(e.data.results)
              worker.postMessage(job)
            })
            rendered += answers.filter((html) => html !== null).length
          }
          return { rendered, workerMs: Math.round(performance.now() - start) }
        } finally {
          worker.terminate()
          URL.revokeObjectURL(url)
        }
      },
      bundle.outputFiles[0]!.text,
      batches,
    )
    expect(result.rendered).toBe(batches.reduce((n, b) => n + b.inputs.length, 0))
    return result
  } finally {
    await browser.close()
  }
}

// An explicit local benchmark. The normal test command uses the smaller
// parity fixture in tests/support/frameViews.ts.
it.runIf(process.env.COMPONENT_METRICS === '1')(
  'reopens the shared sprite fixture, verifies composed delivery and records the read budget',
  async () => {
    const endpoint = process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
    const actors = !!endpoint
    if (endpoint && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(endpoint).hostname))
      throw new Error('Use test:actors with the isolated local runtime')
    const env = await benchEnv()
    if (actors) delete env.DURABLE_ACTORS_CONTROL_PLANE_URL
    env.DOOP_TEST_COMPONENT_CUTOVER = 'true'
    let server = await startServer(env)
    try {
      const email = 'delivery@example.test'
      const owner = await new Client(server).signUp(email, 'Delivery')
      const restart = async (enable = false) => {
        const dir = server.dataDir
        await server.settleWrites()
        await server.stop({ keepData: true })
        if (enable)
          execFileSync(process.execPath, [path.resolve('scripts/feature-flags.ts'), 'enable', 'canvas-actors', email], {
            cwd: dir,
            env: { ...process.env, DATABASE_URL: '' },
          })
        server = await startServer(env, dir)
      }
      if (actors) await restart(true)
      const canvas = await json<Canvas>(owner.post('/api/canvases', { name: 'Sprite delivery' }))
      expect(canvas.frameStore ?? 'server').toBe(actors ? 'actor' : 'server')
      const { secret } = await json<{ secret: string }>(owner.post('/api/agent-keys', { name: 'Delivery' }))
      await buildComponentCanvas(server, secret, canvas.id)
      await propagationIdle(env)
      const url = '/api/canvases/' + canvas.id
      const all = await json<Canvas>(owner.req(url, { headers: { [COMPOSES_HEADER]: '1' } }))
      const resources = { components: all.components ?? [], tokens: all.tokens ?? [], themes: all.tokenThemes ?? [] }
      const expanded = new Map(all.frames.map((f) => [f.id, digest(f.html)]))
      const entries = [ICON_FRAME, ...Array.from({ length: SCREENS }, (_, i) => screenName(i))].map((name) => {
        const frame = all.frames.find((f) => f.name === name)
        if (!frame) throw new Error('Missing frame ' + name)
        return { id: frame.id, digest: digest(composeFrameHtml(frame.html, resources)) }
      })
      await restart()
      const before = await memory(env)
      const cpu = await serverCpu(env)
      await loop(env)
      let bytes = 0,
        pages = 0,
        firstPageMs = 0
      const start = performance.now()
      for (let offset = 0; offset < entries.length;) {
        const params = new URLSearchParams({ mode: 'composed', version: '1' })
        for (const frame of entries.slice(offset, offset + 32)) params.append('frameId', frame.id)
        const answer = await owner.get(url + '/frame-views?' + params)
        expect(answer.status).toBe(200)
        const text = await answer.text()
        const { views } = JSON.parse(text) as FrameViewPage
        const size = Buffer.byteLength(text)
        if (pages === 0) firstPageMs = Math.round(performance.now() - start)
        pages++
        expect(size).toBeLessThanOrEqual(views.length === 1 ? 8 * 1024 * 1024 : 2 * 1024 * 1024)
        bytes += size
        expect(views.length).toBeGreaterThan(0)
        for (const view of views) {
          const frame = entries[offset++]!
          expect(view.frameId).toBe(frame.id)
          if (view.kind !== 'composed')
            throw new Error('Expected composed HTML, received ' + view.kind + ' for ' + frame.id)
          expect(digest(view.html)).toBe(frame.digest)
        }
      }
      const elapsedMs = Math.round(performance.now() - start)
      const cpuMs = Math.round((await serverCpu(env)) - cpu)
      const { delay } = await loop(env)
      const after = await memory(env)
      console.log(
        'Delivery metrics',
        JSON.stringify({
          owner: actors ? 'actor' : 'server',
          frames: entries.length,
          pages,
          bytes,
          firstPageMs,
          elapsedMs,
          cpuMs,
          maxLoopDelayMs: Math.round(delay),
          heapDeltaMiB: Math.round(after.heap - before.heap),
          rssMiB: Math.round(after.rss),
          peakRssMiB: Math.round(after.peakRss),
        }),
      )
      // Both readers use the actual JSON responses. Include the editor's
      // definition snapshot once, even on the server-rendered baseline.
      const defs = resources.components.map(wireComponent)
      const snapshot = JSON.stringify(defs)
      const jobs: RenderBatch[] = []
      const readBrowser = async (renderer: 'worker' | 'server', capture = false) => {
        let bytes = Buffer.byteLength(snapshot)
        let gzip = gzipSync(snapshot).length
        let sources = 0
        let readMs = 0
        let pages = 0
        for (let offset = 0; offset < entries.length;) {
          const params = new URLSearchParams({ mode: 'source', version: '1', renderer })
          for (const frame of entries.slice(offset, offset + 12)) params.append('frameId', frame.id)
          const before = performance.now()
          const answer = await owner.get(url + '/frame-views?' + params)
          expect(answer.status).toBe(200)
          const text = await answer.text()
          readMs += performance.now() - before
          pages++
          bytes += Buffer.byteLength(text)
          gzip += gzipSync(text).length
          const { views } = JSON.parse(text) as FrameViewPage
          expect(views.length).toBeGreaterThan(0)
          if (capture)
            jobs.push({
              job: pages,
              ...(pages === 1 ? { definitions: defs } : {}),
              inputs: views.flatMap((v) =>
                v.kind === 'source' && v.digest ? [{ frameId: v.frameId, source: v.source, digest: v.digest }] : [],
              ),
            })
          for (const view of views) {
            const id = entries[offset++]!.id
            expect(view.frameId).toBe(id)
            if (view.kind === 'source') {
              sources++
              expect(view.digest).toBe(expanded.get(id))
              const html = wakingHtml(
                view.source,
                defs.map((def) => ({ ...def, history: [] })),
                id,
              )
              expect(digest(html)).toBe(expanded.get(id))
            } else if (view.kind === 'expanded') {
              expect(digest(view.html)).toBe(expanded.get(id))
            } else throw new Error('Unexpected ' + view.kind)
          }
        }
        return { pages, sources, bytes, gzip, readMs: Math.round(readMs) }
      }
      const baseline = await readBrowser('server')
      const first = await readBrowser('worker', true)
      const repeat = await readBrowser('worker')
      console.log('Browser delivery', JSON.stringify({ actors, baseline, first, repeat }))
      console.log('Chromium', await browserExpansion(server.base, jobs))
      expect(baseline.sources).toBe(0)
      expect(first.sources).toBe(entries.length)
      expect(repeat.sources).toBe(entries.length)
      expect(first.bytes * 10).toBeLessThan(baseline.bytes)

      // The largest frame must also stay small on write. Verify the actual
      // worker output against the full acknowledgement from an older client.
      const frame = all.frames.find((f) => f.name === ICON_FRAME)!
      const source = jobs.flatMap((job) => job.inputs).find((v) => v.frameId === frame.id)!.source
      const icon = defs.find((d) => d.name === 'Icon')!
      const instanceId = /<doop-use [^>]*id="([^"]+)"[^>]*name="ic037"/.exec(source)![1]
      const command = {
        type: 'set-component-property',
        canvasId: canvas.id,
        frameId: frame.id,
        requestId: (actors ? 'actor' : 'server') + ':' + Date.now() + ':edit',
        baseVersion: frame.updatedAt,
        componentId: icon.id,
        revision: icon.rev,
        instanceId,
        property: 'name',
        expected: { kind: 'literal', value: 'ic037' },
        expectedValue: 'ic037',
        next: { kind: 'literal', value: 'ic038' },
      }
      const edit = (framePatch?: number) =>
        owner.req('/api/frames/' + frame.id + '/component-property', {
          method: 'PATCH',
          body: JSON.stringify({ command, includeFrame: true, framePatch, actor: { clientId: 'qa' } }),
          headers: { [COMPOSES_HEADER]: '1' },
        })
      const response = await edit(1)
      const text = await response.text()
      expect(response.status).toBe(200)
      expect(Buffer.byteLength(text)).toBeLessThan(10_000)
      const saved = JSON.parse(text) as { version: number; patch: { digest: string; reference: ReferenceChange } }
      expect(saved).not.toHaveProperty('frame')
      expect(saved).toMatchObject({
        kind: 'committed',
        patch: { frame: { id: frame.id, updatedAt: saved.version }, reference: { baseVersion: frame.updatedAt } },
      })
      const { reference, digest: hash } = saved.patch
      expect(reference.after).toContain('ic038')
      expect(hash).not.toBe(expanded.get(frame.id))
      const full = await (await edit()).text()
      const retry = JSON.parse(full) as { frame: { html: string } }
      expect(retry).toMatchObject({ kind: 'repeated', version: saved.version })
      expect(digest(retry.frame.html)).toBe(hash)
      console.log('response bytes', {
        actors,
        full: Buffer.byteLength(full),
        patch: Buffer.byteLength(text),
        gzip: gzipSync(text).length,
      })
      console.log(
        'Chromium edit',
        await browserExpansion(server.base, [
          { job: 1, definitions: defs, inputs: [{ frameId: frame.id, source: frame.html, digest: hash, reference }] },
        ]),
      )
      await restart()
      const reopened = await json<FrameViewPage>(
        owner.get(url + '/frame-views?mode=source&renderer=server&version=1&frameId=' + frame.id),
      )
      const view = reopened.views[0]!
      if (view.kind !== 'expanded') throw new Error('Missing saved frame')
      expect(view.updatedAt).toBe(saved.version)
      expect(digest(view.html)).toBe(hash)
    } finally {
      await server.stop()
    }
  },
  180000,
)
