import type { z } from 'zod'

/* One definition for each `/api` route: its method and path, what it takes and what it answers.
   Both sides are derived from it. The server registers the route by its key, checks the query and
   the body against it before the handler runs, and does not compile when the handler returns
   anything but `answer` (`routesOn`, server/http/apiRoute.ts). The browser calls it by the same key
   and has its input and answer typed by it (`call`, src/lib/api.ts).

     export const memberRoutes = {
       'PATCH /api/canvases/:id/members/:userId': {
         body: z.object({ role: canvasRole }),
         answer: json<{ ok: true }>(),
       },
     } satisfies RouteTable

   The key is what to search for: it finds the definition, the handler and the caller.

   The browser imports only types from this folder, so neither zod nor a schema is in its bundle
   (`boundaries/layers` in scripts/lint-import-boundaries.mjs holds it to that). */

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
type RouteKey = `${Method} /api/${string}`

/** What a route answers when it does what it was asked. `body` is there for the type checker
 *  alone: nothing carries it, and nothing checks an answer as it is sent. */
interface Answer<Body> {
  readonly type: string
  readonly body: Body
}

export interface RouteDefinition {
  /** the query string: text by its name, or a list where a name is repeated.
   *  `{ published: z.literal('1').optional() }` */
  readonly query?: z.ZodType
  /** the JSON body. Fields it does not name are accepted and left out */
  readonly body?: z.ZodType
  /** the body is a file instead, of at most this many bytes */
  readonly file?: number
  readonly answer: Answer<unknown>
  /** what the caller is told when the route fails unexpectedly, where the app shows it to people;
   *  a general text without it (`INTERNAL_ERROR`, server/http/http.ts) */
  readonly failure?: string
}
export type RouteTable = Record<RouteKey, RouteDefinition>

/** A JSON answer. */
export const json = <Body>() => ({ type: 'application/json' }) as Answer<Body>

/** No answer but that it is done: an empty 204. The handler returns nothing. */
export const nothing = { type: '' } as Answer<undefined>

/** Any other answer: a file, a stream, a redirect to a page. The browser opens these by their URL,
 *  never through `call`. */
export const sent = (type: string) => ({ type }) as Answer<never>

/** The names of a path's parameters: `id` and `userId` of `/api/canvases/:id/members/:userId`. */
type ParamNames<Path extends string> = Path extends `${string}/:${infer Rest}`
  ? Rest extends `${infer Name}/${infer Tail}`
    ? Name | ParamNames<`/${Tail}`>
    : Rest
  : never
export type ParamsOf<Key extends string> = { [Name in ParamNames<Key>]: string }

export type AnswerOf<Route extends RouteDefinition> = Route['answer']['body']

/** What a handler reads: the input once it is checked. */
type Checked<Schema> = Schema extends z.ZodType ? z.output<Schema> : undefined
export type BodyOf<Route extends RouteDefinition> = Checked<Route['body']>
export type QueryOf<Route extends RouteDefinition> = Checked<Route['query']>

/** What a caller gives: the path's parameters by name, with `body`, `file` and `query` beside
 *  them where the route takes them (left out at will when nothing in them is required). */
type Given<Name extends string, Schema> = Schema extends z.ZodType
  ? object extends z.input<Schema>
    ? { [Part in Name]?: z.input<Schema> }
    : { [Part in Name]: z.input<Schema> }
  : unknown
export type InputOf<Key extends string, Route extends RouteDefinition> = ParamsOf<Key> &
  Given<'body', Route['body']> &
  Given<'query', Route['query']> &
  (Route extends { file: number } ? { file: Blob } : unknown)
