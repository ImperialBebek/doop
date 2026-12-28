import { parse } from 'node:querystring'
import express from 'express'
import type { z } from 'zod'
import { apiRoutes, type ApiRouteKey, type ApiRoutes } from '../../shared/api/index.ts'
import type { AnswerOf, BodyOf, ParamsOf, QueryOf, RouteDefinition } from '../../shared/api/route.ts'
import { InputError } from './inputError.ts'
import { plainWording } from './zodWording.ts'

/* The server's half of a route defined in shared/api: who may use it, and what it does.

     const on = routesOn(app)
     on('PATCH /api/canvases/:id/members/:userId', canvasOwner, async ({ canvas, params, body }) => {
       if (!canvas.members?.includes(params.userId)) return refuse(404, 'not a member')
       await setMemberRole(canvas, params.userId, body.role)
       return { ok: true }
     })

   In this order: the gate loads what the route reads and checks the caller's access, the query
   and the body are checked against the definition (400, naming the field), and the handler
   answers by returning. A handler that returns anything but the definition's answer does not
   compile. A refusal is returned too, never thrown: what the handler changed before it stays,
   where an error thrown undoes the request (server/http/middleware/errors.ts) and is answered with the
   definition's `failure`. Only an `InputError` thrown is a refusal: a 400 with its message. */

/** Who may use a route, and what they get to work on. */
export interface Gate<Params, Found extends object> {
  /** runs first: what the route reads of the canvas (server/http/middleware/canvasLoading.ts) */
  load?: express.RequestHandler<Params> | express.RequestHandler<Params>[]
  /** what the caller may work on, handed to the handler; or a refusal, null when it has already
   *  been sent */
  admit: (req: express.Request<Params>, res: express.Response) => Promise<Admission<Found>> | Admission<Found>
}
type Admission<Found extends object> = Found | Refusal | null

export type SessionUser = NonNullable<express.Request['user']>

/** Anyone signed in, whatever they ask for: the handler checks what is not theirs. */
export const signedIn: Gate<unknown, { user: SessionUser }> = { admit: (req) => ({ user: req.user! }) }

/** Anyone at all: a route registered ahead of the session gate on `/api`. */
export const anyone: Gate<unknown, object> = { admit: () => ({}) }

/** `gate`, for callers who also pass `check`: it answers why not, or nothing when they may. */
export const provided = <Params, Found extends object>(
  gate: Gate<Params, Found>,
  check: (found: Found) => Promise<Refusal | false> | Refusal | false,
): Gate<Params, Found> => ({
  ...gate,
  admit: async (req, res) => {
    const found = await gate.admit(req, res)
    return found && !(found instanceof Refusal) ? (await check(found)) || found : found
  },
})

/** An answer other than the route's own: made by `refuse`. */
export class Refusal {
  readonly status: number
  readonly body: object
  readonly headers: Record<string, string>
  constructor(status: number, body: object, headers: Record<string, string>) {
    this.status = status
    this.body = body
    this.headers = headers
  }
}

/** Answer `status` with an error: its text, or a whole body when the caller reads more of it
 *  than `error`. */
export const refuse = (status: number, error: string | object, headers: Record<string, string> = {}) =>
  new Refusal(status, typeof error === 'string' ? { error } : error, headers)

class Redirect {
  readonly url: string
  constructor(url: string) {
    this.url = url
  }
}

/** Send the browser on to `url`. */
export const redirect = (url: string) => new Redirect(url)

class Sent {
  readonly through = 'res'
}

/** The handler has sent the response itself, through `res`: a file, a stream. */
export const SENT = new Sent()

type Reply<Key extends ApiRouteKey> = AnswerOf<ApiRoutes[Key]> | Refusal | Redirect | Sent

type Handler<Key extends ApiRouteKey, Found> = (
  request: Found & {
    params: ParamsOf<Key>
    query: QueryOf<ApiRoutes[Key]>
    body: BodyOf<ApiRoutes[Key]>
    /** the uploaded bytes, none when there were none; for a route defined to take a `file` */
    file: ApiRoutes[Key] extends { file: number } ? Buffer : undefined
    req: express.Request
    res: express.Response
  },
) => Promise<Reply<Key>> | Reply<Key>

type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete'

/** Registers routes on `app` by their key in shared/api. A router mounted under a path is given
 *  that path: its routes are registered by what is left of theirs. */
export function routesOn(app: Pick<express.IRouter, Verb>, mountedAt = '') {
  return <Key extends ApiRouteKey, Found extends object>(
    key: Key,
    gate: Gate<ParamsOf<Key>, Found>,
    handler: Handler<Key, Found>,
  ): void => {
    const [method, path] = key.split(' ') as [string, string]
    if (!path.startsWith(mountedAt)) throw new Error(`${key} is not under ${mountedAt}`)
    const definition: RouteDefinition = apiRoutes[key]
    app[method.toLowerCase() as Verb]<ParamsOf<Key>>(
      path.slice(mountedAt.length) || '/',
      ...[gate.load ?? []].flat(),
      ...(definition.file ? [bytesUpTo(definition.file)] : []),
      /* named, so tests/apiRoutes.test.ts knows a route registered here from one written by hand */
      async function definedRoute(req, res) {
        res.locals.failure = definition.failure
        const found = await gate.admit(req, res)
        if (!found) return
        if (found instanceof Refusal) return send(res, found)
        const query = checked(definition.query, queryOf(req))
        const body = query instanceof Refusal ? query : checked(definition.body, req.body)
        if (body instanceof Refusal) return send(res, body)
        const file = definition.file && (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0))
        const request = { ...found, params: req.params, query, body, file, req, res }
        try {
          return send(res, await handler(request as Parameters<typeof handler>[0]))
        } catch (error) {
          if (error instanceof InputError) return send(res, refuse(400, error.message))
          throw error
        }
      },
    )
  }
}

/** Reads a file into `req.body`, whatever type it says it is. A little over the limit is read too,
 *  for the handler to say what the limit is. */
const bytesUpTo = (limit: number) => express.raw({ type: () => true, limit: limit + 1024 })

/** The query, flat: a value for each name, or a list where the name is repeated. `req.query` nests it
 *  (`a[0]=1` adds to `a`), and has an object for a name repeated more than 20 times. */
const queryOf = ({ url }: express.Request) => parse(url.replace(/^[^?]*\??/, ''), undefined, undefined, { maxKeys: 0 })

function send(res: express.Response, reply: unknown) {
  if (reply instanceof Sent) return
  if (reply instanceof Redirect) return res.redirect(reply.url)
  if (reply instanceof Refusal) return res.status(reply.status).set(reply.headers).json(reply.body)
  return reply === undefined ? res.status(204).end() : res.json(reply)
}

/** `sent` as `schema` reads it, or the 400 that says which field is wrong and why (`width: must
 *  be a finite number`). A missing body is read as `{}`, so a schema of optional fields takes an
 *  empty request. */
function checked(schema: z.ZodType | undefined, sent: unknown): unknown {
  const parsed = schema?.safeParse(sent ?? {}, { error: namingTheField })
  if (!parsed || parsed.success) return parsed?.data
  return refuse(400, parsed.error.issues[0]?.message ?? 'invalid')
}

/** What a 400 says of a field, unless the definition words it itself (`z.string('email
 *  required')`): that is then the whole text. */
const namingTheField: z.core.$ZodErrorMap = (issue) => {
  const worded = plainWording(issue)
  const text = typeof worded === 'object' ? worded?.message : worded
  return `${issue.path?.join('.') || 'body'}: ${text ?? 'Invalid input'}`
}
