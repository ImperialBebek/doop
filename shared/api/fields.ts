import { z } from 'zod'

/* Fields the route definitions share. Shipped apps keep sending what they always sent, so a field
   that was read leniently before it had a schema still is: its type is what a caller should send,
   and what it does with anything else is said here. */

/** A number, not text, NaN or infinity, named in its 400: `width: must be a finite number`. */
export const finiteNumber = z.number({ error: ({ path }) => `${path?.join('.')}: must be a finite number` })

/** A number, or text that reads as one. */
export const anyNumber = z.preprocess((sent: number) => Number(sent), z.number())

/** On for anything truthy; off when it is left out. */
export const flag = z.preprocess((sent: boolean | undefined) => !!sent, z.boolean().default(false))

/** Text, or whatever was sent as text; nothing is empty text. */
export const anyText = z.preprocess((sent: string) => String(sent ?? ''), z.string())

/** Text without the space around it, read as leniently. */
export const trimmed = z.preprocess((sent: string) => String(sent ?? ''), z.string().trim())

/** The same, refused with `text` when nothing is left of it. */
export const filled = (text: string) => trimmed.refine((given) => given !== '', text)

/** One line of text, any run of space in it a single one; anything but text is refused with `text`. */
export const oneLine = (text: string) => z.string(text).overwrite((sent) => sent.trim().replace(/\s+/g, ' '))

/** What something is called: required, and cut to what a list has room for. */
export const nameUpTo = (max: number) =>
  z
    .string('name required')
    .trim()
    .min(1, 'name required')
    .overwrite((name) => name.slice(0, max))

// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/
/** Whether text has no control character in it: no stray bell or escape. */
export const isPlain = (text: string) => !CONTROL.test(text)

/** A field that may be left out, or sent as null (a NaN arrives as null): the write has its default. */
export const orDefault = <Field extends z.ZodType>(field: Field) =>
  field.nullish().transform((value) => value ?? undefined)

/** A field that counts as not sent when it is anything else. */
export const orIgnored = <Field extends z.ZodType>(field: Field) => field.optional().catch(undefined)

/** `shape` is what to send, but anything else goes on as it was sent: the write it is for checks it
 *  entry by entry, and says what is wrong with one beside what became of the rest. */
export const checkedByWrite = <Shape extends z.ZodType>(shape: Shape) =>
  /* the converter to JSON Schema asks for the value with no context */
  shape.catch((context?: { value: unknown }) => context?.value as z.output<Shape>)

/** Typed for who sends it, and passed on as it is, or missing: the write it is for parses it whole,
 *  and answers for what is wrong with it in its own way. */
export const readByWrite = <Value>() => z.unknown().optional() as z.ZodType<Value, Value>

/** `schema`, with one text for anything wrong in it, however deep: the whole of the 400. */
export const worded = <Schema extends z.ZodType>(text: string, schema: Schema) =>
  z.preprocess((sent: z.input<Schema>, context) => {
    if (!schema.safeParse(sent).success) context.addIssue(text)
    return sent
  }, schema)

/** What `parse` makes of the value, or the text it refuses it with: the whole of the 400. `shape`
 *  is what to send. */
export const readBy = <Schema extends z.ZodType>(parse: (sent: unknown) => z.output<Schema> | string, shape: Schema) =>
  z.preprocess((sent: z.input<Schema>, context) => {
    const read = parse(sent)
    if (typeof read === 'string') context.addIssue(read)
    return read
  }, shape)

/** Which of the author's browsers sent the write, and which page open in it (`tab`), so the room can tell
 *  its own from anyone else's. Read by the route's gate (`userActor`); the name is the account's, never this
 *  one. */
export const actor = orIgnored(z.object({ clientId: z.string(), tab: z.string().optional() }).loose())

/** The version (`updatedAt`) of the frame a write was made against: refused with a 409 when it
 *  has moved on since. Checked by the route's gate, before the rest of the body. */
export const frameVersion = z.number().int().nonnegative()

/** Whose library of fonts, agents or skills: this workspace's, or the caller's own without it. */
export const libraryQuery = z.object({ workspace: orIgnored(z.string()) })
