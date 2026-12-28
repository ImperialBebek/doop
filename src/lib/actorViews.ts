import type { FrameCommand, ViewsRead } from '../../actors/actor'
import type { FrameView } from '../../shared/frameViews'
import { openActorSocket } from './actorFrames'

/**
 * Frames read straight from the actor that keeps the canvas, in the form the server's `frame-views` answers them
 * (`CanvasActor.answerViews`): on such a canvas their HTML need not pass through the server to be shown. When to
 * read, and which frames, is src/lib/viewportReads.ts's, the same for every canvas.
 *
 * Nothing waits for the socket: without one, or when the actor does not answer, a read resolves with nothing and the
 * caller asks the server. The caller opens it after each read it makes (`open`), not before the first: a ticket asked
 * for beside a visit's first frames would hold them up, as the actor answers one call at a time. After `MAX_FAILURES`
 * in a row the server answers every read of this visit.
 */

const ANSWER_MS = 5000
const MAX_FAILURES = 2

type ViewsCommand = Extract<FrameCommand, { type: 'views' }>
type Received = ViewsRead | { type: 'error' | 'frames-index' | 'state_update' }

export class ActorViews {
  private readonly canvasId: string
  private readonly stopped = new AbortController()
  /** reads on their way, by id */
  private readonly reads = new Map<string, (answer?: ViewsRead) => void>()
  private socket: WebSocket | undefined
  private opening = false
  private failures = 0

  constructor(canvasId: string) {
    this.canvasId = canvasId
  }

  /** The first of these frames, in this order, or undefined when the actor did not answer. `whole`: as HTML, since
   *  this browser could not make the same of their sources. */
  async read(ids: readonly string[], signal: AbortSignal, whole?: true): Promise<FrameView[] | undefined> {
    const { socket } = this
    if (!socket) return undefined
    try {
      const { views } = await this.ask(socket, { ids: [...ids], ...(whole && { whole }) }, signal)
      if (!views.length || views.some((view, at) => view.frameId !== ids[at])) throw new Error('Unexpected frame views')
      this.failures = 0
      return views
    } catch {
      /* a socket that did not answer is not asked again */
      if (!signal.aborted) {
        this.failures++
        socket.close()
      }
      return undefined
    }
  }

  stop() {
    this.stopped.abort()
  }

  /** Have a socket for the next read: one that closed (the actor went, access changed) is opened again. */
  async open() {
    if (this.socket || this.opening || this.failures >= MAX_FAILURES || this.stopped.signal.aborted) return
    this.opening = true
    try {
      const { socket } = await openActorSocket(this.canvasId, { read: '1' }, this.stopped.signal)
      socket.onmessage = ({ data }) => this.receive(JSON.parse(String(data)) as Received)
      socket.onclose = () => {
        this.socket = undefined
        this.dropReads()
      }
      this.socket = socket
    } catch {
      this.failures++
    } finally {
      this.opening = false
    }
  }

  private async ask(socket: WebSocket, asked: Pick<ViewsCommand, 'ids' | 'whole'>, signal: AbortSignal) {
    const readId = crypto.randomUUID()
    const command: ViewsCommand = { type: 'views', readId, ...asked }
    let giveUp = () => {}
    const answer = new Promise<ViewsRead>((resolve, reject) => {
      giveUp = () => reject(new Error('No answer'))
      this.reads.set(readId, (read) => (read && read.error === undefined ? resolve(read) : giveUp()))
    })
    const late = setTimeout(giveUp, ANSWER_MS)
    signal.addEventListener('abort', giveUp, { once: true })
    try {
      socket.send(JSON.stringify(command))
      return await answer
    } finally {
      clearTimeout(late)
      signal.removeEventListener('abort', giveUp)
      this.reads.delete(readId)
    }
  }

  private receive(message: Received) {
    if (message.type === 'views-read') this.reads.get(message.readId)?.(message)
    /* an actor from before these reads answers them as an edit it refuses */
    if (message.type === 'error') this.dropReads()
  }

  private dropReads() {
    for (const settle of [...this.reads.values()]) settle()
  }
}
