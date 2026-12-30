import type { Request, Response } from 'express'
import type { UserEvent } from '../../shared/userEvents.ts'

const HEARTBEAT_MS = 25_000

const streams = new Map<string, Set<Response>>()

export function subscribe(req: Request, res: Response): void {
  const userId = req.user!.id
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    /* nginx-style proxies buffer responses unless told otherwise */
    'X-Accel-Buffering': 'no',
  })
  res.write('retry: 5000\n\n')
  let set = streams.get(userId)
  if (!set) streams.set(userId, (set = new Set()))
  set.add(res)
  /* idle proxies cut silent connections; a comment line keeps it open */
  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS)
  heartbeat.unref?.()
  req.on('close', () => {
    clearInterval(heartbeat)
    set.delete(res)
    if (!set.size) streams.delete(userId)
  })
}

export function notifyUsers(userIds: Iterable<string>, event: UserEvent): void {
  const line = `data: ${JSON.stringify(event)}\n\n`
  for (const id of new Set(userIds)) for (const res of streams.get(id) ?? []) res.write(line)
}

/** Test seam: open streams for a user. */
export function streamCount(userId: string): number {
  return streams.get(userId)?.size ?? 0
}
