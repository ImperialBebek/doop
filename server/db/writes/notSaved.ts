import { awaited } from './lifecycle.ts'
import { reportError } from '../../ops/errorReports.ts'
import { InputError } from '../../http/inputError.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'

/** A change Postgres did not store: nothing changed, and whoever asked for it hears so, a person as a
 *  503 (`notSaved` in server/http/middleware/errors.ts), an agent as its tool call's error. A job does it
 *  over, like after any `RetryLaterError`. */
export class NotSaved extends RetryLaterError {
  /** names the refusal in the 503 */
  readonly code: string = 'not_saved'
  /** may the editor send it again by itself, without asking the person: the 503 says when */
  readonly resend: boolean

  constructor(cause: unknown, { resend = false } = {}) {
    super("Couldn't save that change. Try again.", { cause })
    this.name = 'NotSaved'
    this.resend = resend
  }
}

/** Store a change before anything answers or hears of it: resolves once Postgres has it, rejects
 *  with `NotSaved` when it does not. The caller changes memory and tells the room after. `where`
 *  names the write in the error report; `Refusal` is a `NotSaved` with a code of its own. An `InputError`
 *  from the write is no failure to save: it goes on to whoever asked, as it is. */
export async function mustSave<T>(where: string, write: PromiseLike<T>, Refusal = NotSaved): Promise<T> {
  try {
    return await awaited(Promise.resolve(write))
  } catch (error) {
    if (error instanceof InputError) throw error
    reportError(error, { where })
    throw new Refusal(error)
  }
}
