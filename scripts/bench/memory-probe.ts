/* Preloaded into the server the bench starts (NODE_OPTIONS --import, scripts/bench/server.ts), so
   the bench reads the server's own numbers without the server knowing, on BENCH_PROBE_PORT:
   `/cpu` the CPU time the process has used (user and system, every thread), `/memory` its heap used
   and RSS after a full garbage collection (--expose-gc), `/loop` how busy the event loop was and its
   worst delay since the last `/loop` (since the process started, the first time), and `/idle`, which
   answers once the server's component work queue (server/canvas/frames/propagation.ts) has nothing left to do. */
import { createServer } from 'node:http'
import path from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { isMainThread } from 'node:worker_threads'

const port = Number(process.env.BENCH_PROBE_PORT)
/* the same URL the server loads the queue by, so the import below finds its instance rather
   than a second, empty one; imported when first asked, long after the server loaded it */
const propagation = pathToFileURL(
  path.join(import.meta.dirname, '..', '..', 'server', 'canvas', 'frames', 'propagation.ts'),
).href
/* NODE_OPTIONS reaches the server's workers and child processes too: workers skip it, and a child
   that finds the port taken stays quiet */
if (port && isMainThread) {
  /* a sample every 10 ms: the delay it reports is the longest gap between two samples, so an idle
     loop reads about 10 ms (more where the OS timer is coarser, about 16 ms on Windows) */
  const delay = monitorEventLoopDelay({ resolution: 10 })
  delay.enable()
  let mark = performance.eventLoopUtilization()
  createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/cpu') {
      const { user, system } = process.cpuUsage()
      res.end(JSON.stringify({ micros: user + system }))
      return
    }
    if (req.url === '/loop') {
      const now = performance.eventLoopUtilization()
      const { active, idle } = performance.eventLoopUtilization(now, mark)
      mark = now
      res.end(JSON.stringify({ active, idle, delay: delay.max / 1e6 }))
      delay.reset()
      return
    }
    if (req.url === '/idle') {
      void (import(propagation) as Promise<typeof import('../../server/canvas/frames/propagation.ts')>)
        .then((queue) => queue.whenIdle())
        .then(() => res.end('{}'))
      return
    }
    globalThis.gc?.()
    const { heapUsed, rss } = process.memoryUsage()
    res.end(JSON.stringify({ heapUsed, rss, peakRssKiB: process.resourceUsage().maxRSS }))
  })
    .on('error', () => {})
    .listen(port, '127.0.0.1')
    .unref()
}
