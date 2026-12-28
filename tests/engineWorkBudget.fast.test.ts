import { describe, expect, it } from 'vitest'
import {
  compactDocument,
  contextOfDefs,
  expandUses,
  fragmentIn,
  rootFragment,
} from '../server/canvas/components/componentEngine.ts'
import { needsWaking, wakingHtml } from '../server/canvas/frames/frameRest.ts'
import type { ComponentDef } from '../shared/components.ts'
import { runOperation, usage } from '../server/canvas/workBudget.ts'
import { env } from '../server/env.ts'
import { PARSE_BUDGET_MB, PARSE_BUDGET_MS } from '../shared/parseBudget.ts'

/* The component engine lives in shared/ so a canvas actor can run it, and takes its parsers
   from its host. On the server every parse it makes must still be charged to the operation
   it runs in (server/canvas/workBudget.ts), whichever of its entry points the parse comes through. */

const parsedIn = (work: () => unknown): number =>
  runOperation('engine parse', undefined, () => {
    work()
    return usage().parsedBytes
  })

describe('the shared component engine on the server', () => {
  it('has the limits a canvas actor renders a frame within as its own defaults', () => {
    expect(env.DOOP_WORK_BUDGET_PARSE_MB).toBe(PARSE_BUDGET_MB)
    expect(env.DOOP_WORK_BUDGET_MS).toBe(PARSE_BUDGET_MS)
  })

  it('charges a fragment parse to the operation', () => {
    expect(parsedIn(() => rootFragment('<p>one</p>'))).toBeGreaterThan(0)
  })

  it('charges a parse inside a table context too', () => {
    expect(parsedIn(() => fragmentIn('<td>cell</td>', 'tr'))).toBeGreaterThan(0)
  })

  it('charges reading a stored frame', () => {
    const def = {
      id: 'cbadge0000',
      name: 'Badge',
      description: '',
      template: '<span class="badge">New</span>',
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
    } satisfies ComponentDef
    const stored = '<main><doop-use component="cbadge0000" id="abc123"></doop-use></main>'
    expect(needsWaking(stored, [def])).toBe(true)
    let awake = ''
    expect(parsedIn(() => (awake = wakingHtml(stored, [def], 'test')))).toBeGreaterThan(0)
    expect(awake).toContain('class="badge"')
    expect(awake).not.toContain('<doop-use')
  })

  it('reads the content of nested slots at most once a level', () => {
    const box = {
      id: 'cbox000000',
      name: 'Box',
      description: '',
      template:
        '<div class="box" data-doop-part="p0"><div class="in" data-doop-part="p1" data-doop-slot="children"></div></div>',
      css: '',
      rawCss: '',
      head: [],
      props: [],
      slots: [{ name: 'children' }],
      rev: 1,
      mainFrameId: null,
      history: [],
      createdAt: 1,
      updatedAt: 1,
      updatedBy: 'Ada',
    } as unknown as ComponentDef
    const depth = 4
    const rows = '<p class="row">A row of text</p>'.repeat(500)
    const use = (level: number): string =>
      level ? `<doop-use component="Box" id="b${level}aaaa"><div>${use(level - 1)}</div></doop-use>` : rows
    const context = () => contextOfDefs(() => [box])
    const full = expandUses(use(depth), context(), [], 0, { final: true })
    let compact = ''
    /* it was two parses a level: the slot written out and parsed again, then its <doop-use> */
    expect(parsedIn(() => (compact = compactDocument(full, context())))).toBeLessThan(full.length * (depth + 1))
    expect(compact.match(/<doop-use/g)).toHaveLength(depth)
    expect(compact).toContain(rows)
  })
})
