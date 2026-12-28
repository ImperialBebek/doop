import { parse as parseDocument, parseFragment as parseDocumentFragment } from 'parse5'

/**
 * How much HTML one piece of work may hand the component engine's parser, and how long it
 * may spend in it. The server counts this per operation (server/canvas/workBudget.ts, whose
 * limits are these unless its environment says otherwise); a canvas actor, which has no
 * operations, counts it per piece of work it runs with the budget made here (a frame it
 * renders, a write it prepares). Either way the engine is synchronous, parsing is what it
 * costs, and a frame that needs more is read with its references as placeholders instead of
 * holding everything else up.
 */

/** megabytes of HTML one piece of work may hand the parser (`DOOP_WORK_BUDGET_PARSE_MB`'s default) */
export const PARSE_BUDGET_MB = 96
/** milliseconds one piece of work may spend inside the parser (`DOOP_WORK_BUDGET_MS`'s default) */
export const PARSE_BUDGET_MS = 2000

export interface ParseLimits {
  /** characters handed to the parser; 0 lifts the limit */
  maxChars: number
  /** milliseconds inside the parser; 0 lifts the limit */
  maxMs: number
}

export const PARSE_LIMITS: ParseLimits = { maxChars: PARSE_BUDGET_MB * 1024 * 1024, maxMs: PARSE_BUDGET_MS }

/* The most a caller may have in place of the defaults (a server handing over the limits
   its own environment sets): never unlimited, and never more than a process can take. */
export const MAX_BUDGET_MB = 1024
export const MAX_BUDGET_MS = 30_000

/**
 * Limits a caller asked for, as megabytes and milliseconds: the defaults where it asked for
 * nothing, and the most there is where it asked for more, or for 0, which is how the
 * server's own settings say "no limit" (`DOOP_WORK_BUDGET_*`). So a server can hand over
 * whatever its environment sets and every call still runs, on a limit. Only what is no
 * amount at all (negative, not a number) is refused.
 */
export function parseLimits(asked: { parseMb?: number; parseMs?: number } = {}): ParseLimits {
  const within = (value: number | undefined, most: number, fallback: number, name: string) => {
    if (value === undefined) return fallback
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be 0 or more`)
    return value === 0 ? most : Math.min(value, most)
  }
  return {
    maxChars: within(asked.parseMb, MAX_BUDGET_MB, PARSE_BUDGET_MB, 'parseMb') * 1024 * 1024,
    maxMs: within(asked.parseMs, MAX_BUDGET_MS, PARSE_BUDGET_MS, 'parseMs'),
  }
}

export class ParseBudgetError extends Error {
  readonly reason: 'chars' | 'time'

  constructor(reason: 'chars' | 'time') {
    super(
      reason === 'chars'
        ? 'it needed more HTML parsed than one piece of work may have parsed'
        : 'it needed more time in the parser than one piece of work may take',
    )
    this.reason = reason

    this.name = 'ParseBudgetError'
  }
}

export interface ParseBudget {
  /** the engine's parsers, charged to the work in progress: hand them to `setEngineParsers` */
  parsers: { parse: typeof parseDocument; parseFragment: typeof parseDocumentFragment }
  /**
   * Run one piece of work on a budget of its own, within `limits` (this budget's own,
   * without). A parse that takes it over throws a ParseBudgetError: before the parse for
   * characters, after it for time (a running parse cannot be interrupted), as the
   * server's does. Work run inside other work shares that work's budget. Nothing is carried
   * from one piece of work to the next, whether it ended or threw; a parse made outside any
   * is a piece of work by itself.
   */
  run<T>(work: () => T, limits?: ParseLimits): T
  /**
   * A budget of its own for work done on the way that is not the caller's (a write reading
   * frames it does not write): everything run through what this answers is charged to that
   * one budget, within `limits`, from call to call. The work in progress around a call is
   * charged nothing for it and goes on with what it had.
   */
  separate(limits?: ParseLimits): <T>(work: () => T) => T
  /** the characters the work in progress has handed the parser so far (as the server's
   *  `usage().parsedBytes`), for work that shares out what is left */
  spent(): number
}

export function parseBudget(defaults: ParseLimits = PARSE_LIMITS): ParseBudget {
  let limits = defaults
  let running = false
  let chars = 0
  let elapsed = 0
  const begin = (within: ParseLimits) => {
    limits = within
    chars = 0
    elapsed = 0
  }
  const check = () => {
    if (limits.maxChars && chars > limits.maxChars) throw new ParseBudgetError('chars')
    if (limits.maxMs && elapsed > limits.maxMs) throw new ParseBudgetError('time')
  }
  const timed = <T>(length: number, parse: () => T): T => {
    /* no work was begun for this parse: it is not charged what an earlier one left */
    if (!running) begin(defaults)
    chars += length
    check()
    const started = performance.now()
    let result: T
    try {
      result = parse()
    } finally {
      elapsed += performance.now() - started
    }
    check()
    return result
  }
  return {
    parsers: {
      parse: ((html: string, options?: never) =>
        timed(html.length, () => parseDocument(html, options))) as typeof parseDocument,
      parseFragment: ((...args: unknown[]) => {
        const html = args.find((arg): arg is string => typeof arg === 'string') ?? ''
        return timed(html.length, () => (parseDocumentFragment as (...forwarded: unknown[]) => unknown)(...args))
      }) as typeof parseDocumentFragment,
    },
    run(work, within = defaults) {
      if (running) return work()
      running = true
      begin(within)
      try {
        return work()
      } finally {
        running = false
      }
    },
    spent: () => chars,
    separate(within = defaults) {
      let spent = { chars: 0, elapsed: 0 }
      return (work) => {
        const outer = { limits, running, chars, elapsed }
        ;({ chars, elapsed } = spent)
        limits = within
        running = true
        try {
          return work()
        } finally {
          spent = { chars, elapsed }
          ;({ limits, running, chars, elapsed } = outer)
        }
      }
    },
  }
}
