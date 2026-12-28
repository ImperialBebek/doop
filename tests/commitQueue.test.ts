import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

import { broadcast, edit, emitEvent, wire } from '../server/canvas/actions/effects.ts'
import { committing, forgetOwed, inCanvasOrder, resting } from '../server/db/writes/commitQueue.ts'
import * as t from '../server/db/schema.ts'
import { statementLogger, waitForWrites, writeCounts } from '../server/db/writes/lifecycle.ts'
import { RowBatch } from '../server/db/writes/rowBatch.ts'
import { onCanvasEvent } from '../server/canvas/events.ts'
import { carriesHtml, forgetView, setRenderedHtml, unloadHtml } from '../server/canvas/frames/frameHtml.ts'
import {
  afterCommit,
  atCommitOn,
  checkpoint,
  keep,
  openTransaction,
  recordUndo,
  requireBoundary,
  restOn,
  stand,
  storeRow,
  transaction,
  unattended,
} from '../server/db/writes/journal.ts'
import { NotSaved } from '../server/db/writes/notSaved.ts'
import { WriteRefusedError } from '../server/lib/writeRefusal.ts'
import type { Actor, AgentTask, Frame } from '../shared/types.ts'

/*
 * When an operation's rows are stored, in which order, and what is taken back when Postgres does not take
 * them. Postgres is played by hand: `statements` holds each commit's statement as it is sent, to
 * be taken or refused by the test.
 */
interface Statement {
  /** names of the canvas rows in it */
  names: string[]
  take(): Promise<void>
  refuse(error?: Error): Promise<void>
}
const statements: Statement[] = []
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))

/** what the rooms and other systems heard, and what memory holds: canvas -> the changes in it */
let heard: string[]
let memory: Record<string, string[]>

/** Change a canvas: in memory at once, its row and its room at the commit. The undo puts the whole
 *  value back, as the store's do. */
function change(canvasId: string, what: string) {
  requireBoundary('a test write')
  const before = memory[canvasId] ?? []
  recordUndo(() => (memory[canvasId] = before))
  memory[canvasId] = [...before, what]
  storeRow(canvasId, (rows) => rows.put(t.canvases, { id: canvasId, name: what, createdAt: 1, updatedAt: 1 }))
  say(canvasId, `${canvasId}: ${what}`)
}

const say = (canvasId: string, what: string) => atCommitOn(canvasId, () => () => heard.push(what))

/** An operation under way: it goes on when told to. */
function operation(work: (next: () => Promise<void>) => Promise<void>) {
  let step = () => {}
  const next = () => new Promise<void>((resolve) => (step = resolve))
  const outcome = transaction(() => work(next)).then(
    () => 'stored' as const,
    (error: unknown) => error,
  )
  return { outcome, goOn: () => (step(), turn()) }
}

const outcomeOf = (operation: Promise<unknown>) =>
  operation.then(
    () => 'stored' as const,
    (error: unknown) => error,
  )

beforeEach(() => {
  statements.length = 0
  heard = []
  memory = {}
  vi.spyOn(RowBatch.prototype, 'store').mockImplementation(function (this: RowBatch) {
    if (this.empty) return Promise.resolve()
    const names = [...this['tables'].values()].flatMap(({ puts }) => [...puts.values()].map(({ name }) => String(name)))
    return new Promise<void>((resolve, reject) => {
      statements.push({
        names,
        take: () => (resolve(), turn()),
        refuse: (error = new Error('connection refused')) => (reject(error), turn()),
      })
    })
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  /* what a failed test left open would hold up the ones after it */
  for (const statement of statements) await statement.take()
  await waitForWrites()
  vi.restoreAllMocks()
  /* whatever an operation came to, it is over */
  expect(resting.size).toBe(0)
})

describe('an operation that changed rows', () => {
  it('is over, and its room hears of it, once they are stored', async () => {
    let answered = false
    const done = transaction(async () => change('c1', 'one')).then(() => (answered = true))
    await turn()
    expect(memory).toEqual({ c1: ['one'] })
    expect(committing('c1')).toBe(true)
    expect(writeCounts().awaited).toBe(1)
    expect([answered, heard]).toEqual([false, []])

    await statements[0]!.take()
    await done
    expect(heard).toEqual(['c1: one'])
    expect(committing('c1')).toBe(false)
    expect(writeCounts().awaited).toBe(0)
  })

  it('stores its rows in one statement, each as the operation left it', async () => {
    const put = vi.spyOn(RowBatch.prototype, 'put')
    const done = transaction(async () => {
      const row = { id: 'c1', name: 'first', createdAt: 1, updatedAt: 1 }
      storeRow('c1', (rows) => rows.put(t.canvases, row), 'canvas')
      storeRow('c1', (rows) => rows.put(t.canvases, row), 'canvas')
      await turn()
      row.name = 'last'
    })
    await turn()
    await turn()
    await statements[0]!.take()
    await done
    expect(statements).toHaveLength(1)
    expect(put.mock.calls.map(([, row]) => row)).toEqual([expect.objectContaining({ name: 'last' })])
  })

  it('goes after those committed before it on the canvas, and holds up no other canvas', async () => {
    const first = transaction(async () => change('c1', 'one'))
    const second = transaction(async () => change('c1', 'two'))
    const told = transaction(async () => say('c1', 'c1: only told'))
    const elsewhere = transaction(async () => change('c2', 'other'))
    await turn()
    expect(statements).toHaveLength(2)
    await statements[1]!.take()
    await elsewhere
    expect(heard).toEqual(['c2: other'])

    await statements[0]!.take()
    await first
    expect(heard).toEqual(['c2: other', 'c1: one'])
    await statements[2]!.take()
    await Promise.all([second, told])
    expect(heard).toEqual(['c2: other', 'c1: one', 'c1: two', 'c1: only told'])
  })

  it('goes before what is told to its room afterwards with no operation open', async () => {
    const done = transaction(async () => change('c1', 'one'))
    await turn()
    say('c1', 'c1: after')
    say('c2', 'c2: at once')
    expect(heard).toEqual(['c2: at once'])
    await statements[0]!.take()
    await done
    await turn()
    expect(heard).toEqual(['c2: at once', 'c1: one', 'c1: after'])
  })

  it('is answered at once when it is not awaited, and still undone when it is not stored', async () => {
    expect(transaction(() => (change('c1', 'one'), 'done'))).toBe('done')
    expect(memory).toEqual({ c1: ['one'] })
    await turn()
    await statements[0]!.refuse()
    expect(memory).toEqual({ c1: [] })
    expect(heard).toEqual([])
    expect(console.error).toHaveBeenCalledOnce()
  })
})

describe('what a commit says', () => {
  const actor: Actor = { name: 'Ada', kind: 'user', color: '#0177d3' }
  let frames: Frame[]
  beforeEach(() => {
    frames = []
    wire(
      (_canvasId, message) => {
        if (message.type === 'task') heard.push(message.task.status)
        if (message.type === 'frame:updated') frames.push(message.frame as Frame)
      },
      () => {},
    )
  })
  afterEach(() =>
    wire(
      () => {},
      () => {},
    ),
  )

  it('is how a record stood then, whatever changes it while the rows are on their way', async () => {
    const task: AgentTask = { id: 't1', agentName: 'Import', color: '#0177d3', status: 'waiting', startedAt: 1 }
    const events: string[] = []
    const stop = onCanvasEvent((_canvasId, event) => event.type === 'task.completed' && events.push(event.task.status))
    const set = (status: string) =>
      outcomeOf(
        transaction(async () => {
          change('c1', status)
          edit(task).status = status
          broadcast('c1', { type: 'task', task })
          emitEvent('c1', { type: 'task.completed', task })
        }),
      )
    const outcomes: Promise<unknown>[] = []
    for (const status of ['importing', 'reading', 'refused']) {
      outcomes.push(set(status))
      await turn()
    }
    await statements[0]!.take()
    expect([task.status, heard, events]).toEqual(['refused', ['c1: importing', 'importing'], ['importing']])
    heard = []
    await statements[1]!.take()
    expect([heard, events]).toEqual([
      ['c1: reading', 'reading'],
      ['importing', 'reading'],
    ])
    heard = []
    await statements[2]!.refuse()
    expect([task.status, heard, events]).toEqual(['reading', [], ['importing', 'reading']])
    expect(await Promise.all(outcomes)).toEqual(['stored', 'stored', expect.any(NotSaved)])
    stop()
  })

  it('has a frame with the HTML it had, written out only where that was not in memory', async () => {
    const page = (id: string) => ({ id, canvasId: 'c1', name: 'before', html: `<p>${id}</p>` }) as Frame
    const [plain, large, asleep, unloaded] = [page('plain'), page('large'), page('asleep'), page('unloaded')]
    const writeOut = vi.fn((frame: Frame) => `<p>${frame.id}</p>`)
    for (const frame of [large, asleep]) setRenderedHtml(frame, frame.html, () => writeOut(frame))
    forgetView(asleep)
    unloadHtml(unloaded)
    const all = [plain, large, asleep, unloaded]
    const done = transaction(async () => {
      change('c1', 'one')
      for (const frame of all) broadcast('c1', { type: 'frame:updated', frame, actor })
    })
    await turn()
    for (const frame of all) Object.assign(frame, { name: 'after', html: '<p>after</p>' })
    await statements[0]!.take()
    await done
    expect(frames.map((frame) => [frame.id, frame.name])).toEqual(all.map((frame) => [frame.id, 'before']))
    expect(writeOut).not.toHaveBeenCalled()
    expect(frames.map((frame) => carriesHtml(frame) && frame.html)).toEqual([
      '<p>plain</p>',
      '<p>large</p>',
      '<p>asleep</p>',
      false,
    ])
    expect(writeOut).toHaveBeenCalledOnce()
  })

  it('is said, with no operation open, as things were then, or as they are once what was ahead is undone', async () => {
    const sayWhatIs = () =>
      atCommitOn('c1', () => {
        const changes = memory.c1!.join()
        return () => heard.push(changes)
      })
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    await turn()
    sayWhatIs()
    const second = outcomeOf(transaction(async () => change('c1', 'two')))
    await turn()
    sayWhatIs()
    await statements[0]!.take()
    expect(await first).toBe('stored')
    await turn()
    expect(heard).toEqual(['c1: one', 'one'])
    await statements[1]!.refuse()
    expect(await second).toBeInstanceOf(NotSaved)
    expect(heard).toEqual(['c1: one', 'one', 'one'])
  })
})

describe('an operation Postgres does not store', () => {
  it('is undone, tells nobody, and fails for whoever asked, who may send it again', async () => {
    memory = { c1: ['before'] }
    const queued = vi.fn()
    const outcome = outcomeOf(
      transaction(async () => {
        change('c1', 'one')
        afterCommit(queued)
      }),
    )
    await turn()
    await statements[0]!.refuse()
    expect(await outcome).toBeInstanceOf(NotSaved)
    expect(memory).toEqual({ c1: ['before'] })
    expect(heard).toEqual([])
    expect(queued).not.toHaveBeenCalled()
  })

  it.each([
    ['22003', 'value "1e10" is out of range for type integer'],
    ['23503', 'violates foreign key constraint'],
  ])('says so when it is the row that cannot be stored (%s): sending it again is no use', async (code, message) => {
    const outcome = outcomeOf(transaction(async () => change('c1', 'too large')))
    await turn()
    await statements[0]!.refuse(new Error('Failed query', { cause: Object.assign(new Error(message), { code }) }))
    expect(await outcome).toBeInstanceOf(WriteRefusedError)
    expect(await outcome).toMatchObject({ message: expect.stringContaining(message) })
    expect(memory).toEqual({ c1: [] })
  })

  it('says it only to whoever wrote that row: what was made on top of it may be sent again', async () => {
    const bad = outcomeOf(transaction(async () => change('c1', 'too large')))
    const onTop = outcomeOf(transaction(async () => change('c1', 'fine')))
    await turn()
    await statements[0]!.refuse(Object.assign(new Error('out of range'), { code: '22003' }))
    expect(await bad).toBeInstanceOf(WriteRefusedError)
    expect(await onTop).toBeInstanceOf(NotSaved)
    expect(await onTop).toMatchObject({ resend: true })
    expect(memory).toEqual({ c1: [] })
  })

  it('takes what was made on top of it along, newest first: committed, or still at work', async () => {
    memory = { c1: ['before'] }
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    const atWork = operation(async (next) => {
      change('c1', 'two')
      await next()
    })
    const committed = outcomeOf(transaction(async () => change('c1', 'three')))
    const elsewhere = outcomeOf(transaction(async () => change('c2', 'other')))
    await turn()
    expect(memory).toEqual({ c1: ['before', 'one', 'two', 'three'], c2: ['other'] })

    await statements[0]!.refuse()
    expect(memory).toEqual({ c1: ['before'], c2: ['other'] })
    expect(await first).toBeInstanceOf(NotSaved)
    expect(await committed).toBeInstanceOf(NotSaved)
    await atWork.goOn()
    expect(await atWork.outcome).toBeInstanceOf(NotSaved)

    await statements[1]!.take()
    expect(await elsewhere).toBe('stored')
    expect(statements).toHaveLength(2)
    expect(heard).toEqual(['c2: other'])
  })

  it('leaves an operation alone that changed the canvas only before it', async () => {
    const early = operation(async (next) => {
      change('c1', 'early')
      await next()
    })
    const late = outcomeOf(transaction(async () => change('c1', 'late')))
    await turn()
    await statements[0]!.refuse()
    expect(await late).toBeInstanceOf(NotSaved)
    expect(memory).toEqual({ c1: ['early'] })
    await early.goOn()
    await statements[1]!.take()
    expect(await early.outcome).toBe('stored')
    expect(heard).toEqual(['c1: early'])
  })

  it('reaches a third canvas through an operation on both, and nothing committed there before that', async () => {
    const there = outcomeOf(transaction(async () => change('c2', 'there before')))
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    const onBoth = outcomeOf(
      transaction(async () => {
        change('c1', 'both')
        change('c2', 'both')
      }),
    )
    const after = outcomeOf(transaction(async () => change('c2', 'after')))
    await turn()
    await statements[1]!.refuse()
    expect(memory).toEqual({ c1: [], c2: ['there before'] })
    await statements[0]!.take()
    expect(await there).toBe('stored')
    for (const outcome of [first, onBoth, after]) expect(await outcome).toBeInstanceOf(NotSaved)
    expect(heard).toEqual(['c2: there before'])
  })

  it('refuses the next write of an operation taken back with it, before memory changes', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    const atWork = operation(async (next) => {
      change('c1', 'two')
      await next()
      change('c1', 'three')
    })
    await turn()
    await statements[0]!.refuse()
    await atWork.goOn()
    expect(await atWork.outcome).toBeInstanceOf(NotSaved)
    expect(memory).toEqual({ c1: [] })
    await first
  })

  it('fails a request taken back with it when its response starts, once', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    const request = openTransaction()
    request.run(() => change('c1', 'two'))
    await turn()
    await statements[0]!.refuse()
    await first
    await expect(request.commit()).rejects.toBeInstanceOf(NotSaved)
    expect(request.commit()).toBeUndefined()
    request.rollback()
    expect(memory).toEqual({ c1: [] })
  })

  it('leaves later operations free to try', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    await turn()
    await statements[0]!.refuse()
    await first
    const again = outcomeOf(transaction(async () => change('c1', 'one')))
    await turn()
    await statements[1]!.take()
    expect(await again).toBe('stored')
    expect(memory).toEqual({ c1: ['one'] })
    expect(heard).toEqual(['c1: one'])
  })
})

describe('a checkpoint', () => {
  it('awaited, waits for its rows; they stay although the rest is refused', async () => {
    const work = operation(async () => {
      change('c1', 'kept')
      await checkpoint()
      heard.push('went on')
      change('c1', 'refused')
      throw new Error('over budget')
    })
    await turn()
    expect(heard).toEqual([])
    await statements[0]!.take()
    expect(await work.outcome).toMatchObject({ message: 'over budget' })
    expect(heard).toEqual(['c1: kept', 'went on'])
    expect(memory).toEqual({ c1: ['kept'] })
  })

  it('that is not stored ends the operation, awaited or not, with what it did since', async () => {
    const work = operation(async (next) => {
      change('c1', 'one')
      void checkpoint()
      change('c2', 'two')
      await next()
    })
    await turn()
    await statements[0]!.refuse()
    expect(memory).toEqual({ c1: [], c2: [] })
    await work.goOn()
    expect(await work.outcome).toBeInstanceOf(NotSaved)
    expect(statements).toHaveLength(1)
    expect(heard).toEqual([])
  })

  it('that is not stored ends an operation that had done nothing since', async () => {
    const work = operation(async (next) => {
      change('c1', 'one')
      void checkpoint()
      await next()
      change('c1', 'two')
    })
    await turn()
    await statements[0]!.refuse()
    await work.goOn()
    expect(await work.outcome).toBeInstanceOf(NotSaved)
    expect(memory).toEqual({ c1: [] })
  })

  it('that is not stored fails an operation that was at its end by then', async () => {
    const work = outcomeOf(
      transaction(async () => {
        change('c1', 'one')
        void checkpoint()
      }),
    )
    const thrown = outcomeOf(
      transaction(async () => {
        change('c2', 'two')
        void checkpoint()
        throw new Error('no such page')
      }),
    )
    await turn()
    for (const statement of [...statements]) await statement.refuse()
    expect(await work).toBeInstanceOf(NotSaved)
    expect(await thrown).toBeInstanceOf(NotSaved)
    expect(memory).toEqual({ c1: [], c2: [] })
  })

  it('still on its way is stored although the operation is taken back for another canvas', async () => {
    const elsewhere = outcomeOf(transaction(async () => change('c1', 'one')))
    const refused = outcomeOf(transaction(async () => change('c2', 'refused')))
    await turn()
    const work = operation(async (next) => {
      change('c1', 'kept')
      void checkpoint()
      change('c2', 'on top')
      await next()
    })
    await turn()
    await statements[1]!.refuse()
    expect(await refused).toBeInstanceOf(NotSaved)
    expect(memory).toEqual({ c1: ['one', 'kept'], c2: [] })

    await statements[0]!.take()
    await statements[2]!.take()
    expect(await elsewhere).toBe('stored')
    expect(heard).toEqual(['c1: one', 'c1: kept'])
    await work.goOn()
    expect(await work.outcome).toBeInstanceOf(NotSaved)
  })
})

describe('an operation whose answer rests on a canvas', () => {
  /** Asks for what `change` has done there already: it finds nothing left to do. */
  const alreadySo = (canvasId: string, what: string) =>
    transaction(async () => {
      restOn(canvasId)
      if (!memory[canvasId]?.includes(what)) change(canvasId, what)
      else return 'already so'
    })

  it('ends once what it found there is stored, and holds up nobody', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'done')))
    const same = alreadySo('c1', 'done').then((answer) => heard.push(answer!))
    await turn()
    expect(heard).toEqual([])
    const next = outcomeOf(transaction(async () => change('c1', 'next')))
    await statements[0]!.take()
    expect(await first).toBe('stored')
    await same
    expect(heard).toEqual(['c1: done', 'already so'])
    await statements[1]!.take()
    expect(await next).toBe('stored')
    /* nothing on its way: at once */
    expect(await alreadySo('c1', 'done')).toBe('already so')
  })

  it('fails when that is undone, and does it the next time', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'done')))
    const same = outcomeOf(alreadySo('c1', 'done'))
    await turn()
    await statements[0]!.refuse()
    expect(await first).toBeInstanceOf(NotSaved)
    expect(await same).toBeInstanceOf(NotSaved)

    const again = outcomeOf(alreadySo('c1', 'done'))
    await turn()
    await statements[1]!.take()
    expect(await again).toBe('stored')
    expect(memory).toEqual({ c1: ['done'] })
  })

  it('fails for that and not for what it found wrong, which may not be so', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'deleted')))
    const looked = outcomeOf(
      transaction(async () => {
        restOn('c1')
        throw new Error('no such frame')
      }),
    )
    await turn()
    await statements[0]!.refuse()
    await first
    expect(await looked).toBeInstanceOf(NotSaved)
    const atOnce = () =>
      transaction(() => {
        restOn('c1')
        throw new Error('no such frame')
      })
    expect(atOnce).toThrow('no such frame')
  })

  it('fails when that was undone before it ended, unless it went on to change something', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'done')))
    const look = (after: () => void) =>
      operation(async (next) => {
        restOn('c1')
        await next()
        after()
      })
    const same = look(() => {})
    const elsewhere = operation(async (next) => {
      restOn('c2')
      await next()
    })
    const later = look(() => change('c1', 'later'))
    await turn()
    await statements[0]!.refuse()
    await first
    for (const one of [same, elsewhere, later]) await one.goOn()
    await statements[1]!.take()
    expect(await same.outcome).toBeInstanceOf(NotSaved)
    expect(await elsewhere.outcome).toBe('stored')
    expect(await later.outcome).toBe('stored')
    expect(memory).toEqual({ c1: ['later'] })
  })

  it('fails then also when all it did was something it gives back', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'done')))
    let charged = 0
    const same = operation(async (next) => {
      restOn('c1')
      charged++
      recordUndo(() => charged--)
      await next()
    })
    await turn()
    await statements[0]!.refuse()
    await first
    expect(charged).toBe(1)
    await same.goOn()
    expect(await same.outcome).toBeInstanceOf(NotSaved)
    expect(charged).toBe(0)
  })
})

/** What drizzle tells of a statement before it is sent. */
const writeAtOnce = () => statementLogger.logQuery('insert into "assets" ("id") values ($1)')

describe('an operation of which something is stored already', () => {
  const ways: Record<string, () => Promise<void> | void> = {
    'what it was asked for, at once': keep,
    'a checkpoint': async () => {
      change('c2', 'kept')
      const stored = checkpoint()
      await turn()
      await statements.at(-1)!.take()
      await stored
    },
    'a checkpoint with nothing to wait for': () => {
      afterCommit(() => heard.push('a frame is saved'))
      void checkpoint()
    },
    'something stored elsewhere': stand,
  }
  /** Its row of a canvas, as that is by then. */
  const rowOfCanvas = () =>
    storeRow('c1', (rows) => {
      const name = memory.c1?.join(' + ') || 'as it was'
      rows.put(t.canvases, { id: 'c1', name, createdAt: 1, updatedAt: 1 })
    })

  it.each(Object.entries(ways))('(%s) neither fails nor is undone for what others lose', async (_way, store) => {
    for (const goesOn of [() => {}, rowOfCanvas])
      for (const atWork of [true, false]) {
        const work = operation(async (next) => {
          restOn('c1')
          await store()
          await next()
          goesOn()
          await next()
        })
        await turn()
        await turn()
        const other = outcomeOf(transaction(async () => change('c1', 'one')))
        await work.goOn()
        const refusal = statements.at(-1)!
        if (atWork) await refusal.refuse()
        await work.goOn()
        if (!atWork) await refusal.refuse()
        expect(await other).toBeInstanceOf(NotSaved)
        if (goesOn === rowOfCanvas) {
          expect(statements.at(-1)!.names).toEqual(['as it was'])
          await statements.at(-1)!.take()
        }
        expect(await work.outcome).toBe('stored')
      }
  })

  it('is undone for its own rows, with what it did after them, and says so', async () => {
    const work = operation(async (next) => {
      restOn('c1')
      keep()
      for (const canvasId of ['c1', 'c2']) {
        change(canvasId, 'one')
        checkpoint()?.catch(() => {})
      }
      await next()
    })
    await turn()
    await statements[0]!.refuse()
    await work.goOn()
    expect(await work.outcome).toBeInstanceOf(NotSaved)
    expect(memory).toEqual({ c1: [], c2: [] })
    expect(statements).toHaveLength(1)
  })

  it('does not count what else it writes at once', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    const work = operation(async (next) => {
      restOn('c1')
      writeAtOnce()
      await next()
    })
    await turn()
    await statements[0]!.refuse()
    await first
    await work.goOn()
    expect(await work.outcome).toBeInstanceOf(NotSaved)
  })

  it('has to be stored before what it is made on top of is undone: after that it stores nothing', async () => {
    for (const store of [writeAtOnce, stand]) {
      statements.length = 0
      const first = outcomeOf(transaction(async () => change('c1', 'one')))
      const tried: unknown[] = []
      const work = operation(async (next) => {
        change('c1', 'two')
        await next()
        try {
          store()
          tried.push('done')
        } catch (error) {
          tried.push(error)
        }
      })
      await turn()
      await statements[0]!.refuse()
      await first
      await work.goOn()
      expect(await work.outcome).toBeInstanceOf(NotSaved)
      expect(tried).toEqual([expect.any(NotSaved)])
      expect(memory).toEqual({ c1: [] })
    }
  })
})

describe('an operation that stands', () => {
  /** What it does is stored elsewhere by then, so no undo is recorded. */
  const copy = (name = 'copy') =>
    transaction(async () => {
      stand()
      memory.copies = [name]
      const row = () => [...(memory.c1 ?? []), name].join(' + ')
      storeRow('c1', (rows) => rows.put(t.canvases, { id: 'c1', name: row(), createdAt: 1, updatedAt: 1 }))
      atCommitOn('c1', () => {
        const what = row()
        return () => heard.push(what)
      })
    })

  it('outlives what it was made on top of: stored and told as things are without that', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    const stands = outcomeOf(copy())
    await turn()
    await statements[0]!.refuse()
    expect(await first).toBeInstanceOf(NotSaved)
    expect(memory).toEqual({ c1: [], copies: ['copy'] })
    expect(statements[1]!.names).toEqual(['copy'])
    await statements[1]!.take()
    expect(await stands).toBe('stored')
    expect(heard).toEqual(['copy'])
  })

  it('loses nothing it did before that either', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    const work = operation(async (next) => {
      storeRow('c1', (rows) => rows.put(t.canvases, { id: 'c1', name: 'before', createdAt: 1, updatedAt: 1 }))
      stand()
      await next()
    })
    await turn()
    await statements[0]!.refuse()
    await first
    await work.goOn()
    expect(statements[1]!.names).toEqual(['before'])
    await statements[1]!.take()
    expect(await work.outcome).toBe('stored')
  })

  describe('and whose rows Postgres does not take', () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
    afterEach(() => void vi.useRealTimers())

    it('ends well all the same; they are stored later, in the order of the commits', async () => {
      const stands = outcomeOf(copy())
      await turn()
      await statements[0]!.refuse()
      expect(await stands).toBe('stored')
      expect(heard).toEqual(['copy'])
      expect(committing('c1')).toBe(true)

      await statements[1]!.refuse()
      const other = outcomeOf(transaction(async () => change('c2', 'other')))
      await vi.advanceTimersByTimeAsync(500)
      expect(statements.map(({ names }) => names)).toEqual([['copy'], ['copy'], ['other'], ['copy']])
      await statements[2]!.take()
      expect(await other).toBe('stored')
      await statements[3]!.take()
      expect(committing('c1')).toBe(false)
    })

    it('keeps to itself what a later commit has stored newer, or deleted with its canvas', async () => {
      for (const settle of [
        async () => {
          const newer = outcomeOf(transaction(async () => change('c1', 'newer')))
          await turn()
          await statements.at(-1)!.take()
          expect(await newer).toBe('stored')
        },
        async () => forgetOwed('c1'),
      ]) {
        statements.length = 0
        const stands = outcomeOf(copy())
        await turn()
        await statements[0]!.refuse()
        await stands
        await statements[1]!.refuse()
        await settle()
        const sent = statements.length
        await vi.advanceTimersByTimeAsync(500)
        expect(statements).toHaveLength(sent)
        expect(committing('c1')).toBe(false)
      }
    })

    it('leaves a row to a later one whose rows are owed too, whichever comes to its turn first', async () => {
      for (const name of ['older', 'newer']) {
        const stands = outcomeOf(copy(name))
        for (let tries = 0; tries < 2; tries++) {
          await turn()
          await statements.at(-1)!.refuse()
        }
        expect(await stands).toBe('stored')
        await vi.advanceTimersByTimeAsync(300)
      }
      statements.length = 0
      await vi.advanceTimersByTimeAsync(60_000)
      expect(statements.map(({ names }) => names)).toEqual([['newer']])
      await statements[0]!.take()
      expect(committing('c1')).toBe(false)
    })
  })
})

describe('an awaited write in its place among the commits', () => {
  it('goes after those made before it, stored or not, and before those that follow', async () => {
    const first = outcomeOf(transaction(async () => change('c1', 'one')))
    await turn()
    let written = () => {}
    const write = inCanvasOrder(['c1'], () => {
      heard.push('write')
      return new Promise<string>((resolve) => (written = () => resolve('written')))
    })
    const last = outcomeOf(transaction(async () => change('c1', 'last')))
    await turn()
    expect(heard).toEqual([])
    await statements[0]!.refuse()
    expect(await first).toBeInstanceOf(NotSaved)
    expect(heard).toEqual(['write'])
    expect(statements).toHaveLength(1)
    written()
    expect(await write).toBe('written')
    await turn()
    /* made on top of the refused one, it was taken back with it */
    expect(await last).toBeInstanceOf(NotSaved)
    expect(committing('c1')).toBe(false)
  })
})

describe('an operation nobody waits for', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
  afterEach(() => void vi.useRealTimers())

  it('is done over from the start, after a wait, when it was not stored', async () => {
    const found: string[][] = []
    const done = outcomeOf(
      unattended(async () => {
        found.push(memory.c1 ?? [])
        change('c1', 'one')
      }),
    )
    await turn()
    await statements[0]!.refuse()
    expect(memory).toEqual({ c1: [] })
    await vi.advanceTimersByTimeAsync(499)
    expect(statements).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await turn()
    await statements[1]!.take()
    expect(await done).toBe('stored')
    expect(found).toEqual([[], []])
    expect([memory, heard]).toEqual([{ c1: ['one'] }, ['c1: one']])
  })

  it('goes on through an outage of minutes', async () => {
    const done = outcomeOf(unattended(async () => change('c1', 'one')))
    for (let tried = 0; tried < 10; tried++) {
      await turn()
      await statements[tried]!.refuse()
      await vi.advanceTimersByTimeAsync(30_000)
    }
    await turn()
    await statements[10]!.take()
    expect(await done).toBe('stored')
    expect(memory).toEqual({ c1: ['one'] })
  })

  it('fails when it goes on for more than an hour, and at once for any other reason', async () => {
    const lost = outcomeOf(unattended(async () => change('c1', 'one')))
    await turn()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000)
    await statements[0]!.refuse()
    await vi.advanceTimersByTimeAsync(500)
    await statements[1]!.refuse()
    expect(await lost).toBeInstanceOf(NotSaved)
    expect(memory).toEqual({ c1: [] })

    const wrong = new Error('no such card')
    expect(await outcomeOf(unattended(() => Promise.reject(wrong)))).toBe(wrong)
    const tooLarge = outcomeOf(unattended(async () => change('c1', 'too large')))
    await turn()
    await statements[2]!.refuse(Object.assign(new Error('out of range'), { code: '22003' }))
    expect(await tooLarge).toBeInstanceOf(WriteRefusedError)
    expect(statements).toHaveLength(3)
  })

  it('is part of the operation that calls it, whose caller is told instead', async () => {
    const asked = outcomeOf(
      transaction(async () => {
        change('c1', 'one')
        await unattended(async () => change('c1', 'two'))
      }),
    )
    await turn()
    await statements[0]!.refuse()
    expect(await asked).toBeInstanceOf(NotSaved)
    await vi.advanceTimersByTimeAsync(30_000)
    expect([memory, statements.length]).toEqual([{ c1: [] }, 1])
  })
})
