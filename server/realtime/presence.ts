import * as actions from '../canvas/actions.ts'
import { colorFor, type Actor, type Presence } from '../../shared/types.ts'
import { agentKeyOf } from '../../shared/agentIdentity.ts'
import { swallow } from '../db/writes/lifecycle.ts'
import { connections } from './rooms.ts'
import { broadcast } from './broadcast.ts'

/** A changed profile photo reaches every room the person is in: their
 *  presence is re-announced with the new face (a join for a known clientId
 *  is an update on the client). */
export function refreshPresenceImage(userId: string, image: string | undefined): void {
  for (const conn of connections()) {
    if (conn.userId !== userId || conn.silent) continue
    conn.presence = { ...conn.presence, image }
    broadcast(conn.canvasId, { type: 'presence:join', presence: conn.presence }, conn.presence.clientId)
  }
}

/* Agents show up in presence while they are actively calling tools. */
interface AgentPresence extends Presence {
  lastSeen: number
}
const agentPresences = new Map<string, Map<string, AgentPresence>>() // canvasId -> agent identity -> presence

export function agentTouch(
  canvasId: string,
  agent: Pick<Actor, 'name' | 'owner' | 'brand' | 'agentKey'>,
  frameId?: string | null,
  status?: string | null,
) {
  const owner = agent.owner
  /* one presence per agent identity (shared/agentIdentity.ts), not per name:
     two agents both called "Claude" are two faces */
  const key = agentKeyOf(agent)
  let byKey = agentPresences.get(canvasId)
  if (!byKey) agentPresences.set(canvasId, (byKey = new Map<string, AgentPresence>()))
  let p = byKey.get(key)
  const isNew = !p
  if (!p) {
    p = {
      clientId: `agent:${key}`,
      name: agent.name,
      color: colorFor(agent.name),
      kind: 'agent',
      owner,
      brand: agent.brand,
      ...(agent.agentKey ? { agentKey: agent.agentKey } : {}),
      lastSeen: Date.now(),
      activeFrameId: frameId ?? null,
    }
    byKey.set(key, p)
  }
  p.lastSeen = Date.now()
  if (owner && !p.owner) p.owner = owner
  /* a presence first seen through a task update has no client to read; the
     next tool call brings one, and viewers get the presence again */
  const learnedBrand = !isNew && !!agent.brand && p.brand !== agent.brand
  if (learnedBrand) p.brand = agent.brand
  if (frameId !== undefined) p.activeFrameId = frameId
  let statusChanged = false
  if (status !== undefined) {
    const next = status?.trim() || undefined
    if (p.status !== next) {
      p.status = next
      statusChanged = true
    }
  }
  if (isNew || learnedBrand) {
    broadcast(canvasId, { type: 'presence:join', presence: p })
  } else {
    if (frameId !== undefined) {
      broadcast(canvasId, { type: 'editing', clientId: p.clientId, frameId: p.activeFrameId ?? null })
    }
    if (statusChanged) {
      broadcast(canvasId, { type: 'status', clientId: p.clientId, status: p.status ?? null })
    }
  }
}

export function agentsInRoom(canvasId: string): AgentPresence[] {
  return [...(agentPresences.get(canvasId)?.values() ?? [])]
}

export function hasAgentPresence(canvasId: string): boolean {
  return (agentPresences.get(canvasId)?.size ?? 0) > 0
}

export function startPresenceExpiry(): void {
  setInterval(() => expireAgentPresence(Date.now()), 5000)
}

/** Ends the presence of every agent that has not been heard from for long enough at `now`. */
export function expireAgentPresence(now: number): void {
  for (const [canvasId, byKey] of agentPresences) {
    for (const [key, p] of byKey) {
      /* an agent with a posted status is likely thinking between tool calls —
         keep it (and its status) on screen longer before expiring */
      if (now - p.lastSeen > (p.status ? 60_000 : 20_000)) {
        byKey.delete(key)
        broadcast(canvasId, { type: 'presence:leave', clientId: p.clientId })
        swallow(actions.endAgentTasks(canvasId, p, p.lastSeen), 'presence.end')
      }
    }
  }
}
