import { parse as parseDocument, parseFragment as parseDocumentFragment } from 'parse5'

let parse: typeof parseDocument = parseDocument

let parseFragment: typeof parseDocumentFragment = parseDocumentFragment

export interface EngineParsers {
  parse: typeof parseDocument
  parseFragment: typeof parseDocumentFragment
}

let host: EngineParsers | undefined

/** Keep one parser pair per process so another host cannot silently replace the active work budget. */
export function setEngineParsers(parsers: EngineParsers) {
  if (host && (host.parse !== parsers.parse || host.parseFragment !== parsers.parseFragment))
    throw new Error(
      'The component engine already parses through another host’s parsers: two hosts (the server and a canvas actor) were loaded into one process',
    )
  host = parsers
  parse = parsers.parse
  parseFragment = parsers.parseFragment
}

/** Resolve the host parsers at call time because the host can register after this module loads. */
export const parseHtml: typeof parseDocument = ((html: string, options?: never) =>
  parse(html, options)) as typeof parseDocument

export const parseHtmlFragment: typeof parseDocumentFragment = ((...args: unknown[]) =>
  (parseFragment as (...forwarded: unknown[]) => unknown)(...args)) as typeof parseDocumentFragment

export const hostParsers = { parse: parseHtml, parseFragment: parseHtmlFragment }
