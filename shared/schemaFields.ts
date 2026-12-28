import { z } from 'zod'

/* zod fields the server's schemas share: the room's messages (shared/roomSchemas.ts), the agents'
   tools (server/agents/agentToolShapes.ts) and the `/api` routes (shared/api, with more in fields.ts there). */

/** An object keyed by any text. Its JSON Schema is the one agents have always been sent, `{ type: 'object',
 *  additionalProperties }`: zod's converter adds `propertyNames: { type: 'string' }`, which says nothing, and the
 *  providers that take a subset of JSON Schema have only ever been sent these tools without it. */
export const keyed = <Value extends z.ZodType>(value: Value) =>
  z.record(z.string(), value).meta({ propertyNames: undefined })

/** A number a position, size or angle can be: not a string, not NaN, not infinity (zod's number
 *  takes neither). Its message is the one a 400 names the field with (`width: must be a finite
 *  number`). */
export const finite = z.number({ error: 'must be a finite number' })
