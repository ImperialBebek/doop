import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { loadMeter } from '../server/ops/memoryLog.ts'

function blockFor(ms: number) {
  const end = Date.now() + ms
  while (Date.now() < end);
}

describe('the load part of the [memory] line', () => {
  it('reports the most queries that waited for a connection since the last line, not only the queue now', () => {
    const pool = { totalCount: 10, idleCount: 0, waitingCount: 0 }
    const load = loadMeter({ pool, sockets: () => 812 })
    for (const waiting of [0, 5, 87, 0]) {
      pool.waitingCount = waiting
      load.sample()
    }
    pool.idleCount = 3
    expect(load.read()).toMatch(/; db pool 10 open, 3 idle, up to 87 waiting \(in 40% of seconds\); 812 sockets$/)
    /* the next line starts over */
    expect(load.read()).toContain('up to 0 waiting (in 0% of seconds)')
  })

  it('leaves the pool out on PGlite, which has none', () => {
    const line = loadMeter({ sockets: () => 0 }).read()
    expect(line).toMatch(/^loop \d+% busy, delay p99 [\d,]+ ms, max [\d,]+ ms; 0 sockets$/)
  })

  it('shows a blocked event loop as busy, with the block as the worst delay', async () => {
    const load = loadMeter({ sockets: () => 0 })
    load.read()
    await sleep(50)
    blockFor(200)
    /* the delay histogram's own timer records the late tick once the loop is free */
    await sleep(50)
    const [, busy, worst] = /^loop (\d+)% busy, delay p99 [\d,]+ ms, max ([\d,]+) ms/.exec(load.read()) ?? []
    expect(Number(busy)).toBeGreaterThanOrEqual(40)
    expect(Number(worst?.replace(',', ''))).toBeGreaterThanOrEqual(200)
  })
})
