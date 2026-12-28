import { WebSocket } from 'ws'
import type { ServerMessage } from '../../shared/types.ts'

/* the messages for each connection whose access is being decided again (`refreshRoomRoles`) */
const held = new Map<WebSocket, string[]>()
/** what one held connection may keep waiting; past it, it is closed and joins again */
const MAX_HELD_CHARS = 8 * 1024 * 1024
const heldChars = new Map<WebSocket, number>()

const maxEventBytes = new WeakMap<WebSocket, number>()

export function limitMessages(ws: WebSocket, bytes: number): void {
  maxEventBytes.set(ws, bytes)
}

/** Send what a re-decided connection was held from, then let it through again. */
export function release(ws: WebSocket) {
  const waiting = held.get(ws)
  discardMessages(ws)
  if (ws.readyState === WebSocket.OPEN) for (const data of waiting ?? []) ws.send(data)
}

export function holdMessages(ws: WebSocket): void {
  if (!held.has(ws)) held.set(ws, [])
}

export function messagesHeld(ws: WebSocket): boolean {
  return held.has(ws)
}

export function discardMessages(ws: WebSocket): void {
  held.delete(ws)
  heldChars.delete(ws)
}

export function send(ws: WebSocket, msg: ServerMessage): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false
  const data = JSON.stringify(msg)
  const limit = maxEventBytes.get(ws)
  if (limit !== undefined && Buffer.byteLength(data) > limit) {
    ws.close(1009, 'canvas event too large')
    return false
  }
  const waiting = held.get(ws)
  if (!waiting) {
    ws.send(data)
    return true
  }
  const chars = (heldChars.get(ws) ?? 0) + data.length
  /* too much waiting (a long stream while the database is slow): it rejoins rather than piling up */
  if (chars > MAX_HELD_CHARS) {
    held.set(ws, [])
    heldChars.delete(ws)
    ws.close(1011, 'access re-check took too long')
    return false
  }
  heldChars.set(ws, chars)
  waiting.push(data)
  return true
}
