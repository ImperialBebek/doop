import { z } from 'zod'
import { anyText } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* Design sync: an app's live screens as frames (server/imports/ingest.ts). Its keys are for the canvas's
   owner and invited members: one is a standing credential to write to it. */

/** A write-only design-sync key: apps embed its secret in the doop-sync
 *  snippet to push their live screens onto this canvas. */
export interface SyncKeyInfo {
  id: string
  secret: string
  canvasId: string
  name: string
  createdAt: number
  lastUsedAt: number | null
  /** synced frames currently on the canvas */
  frames: number
}

/** The flow map of a canvas's synced app(s): link hotspots between frames
 *  and how often users actually navigated each pair. */
export interface SyncFlow {
  links: {
    fromFrameId: string
    toFrameId: string
    x: number
    y: number
    width: number
    height: number
    label: string | null
  }[]
  edges: { fromFrameId: string; toFrameId: string; count: number; lastAt: number }[]
}

export const syncRoutes = {
  'GET /api/canvases/:id/sync-keys': { answer: json<SyncKeyInfo[]>() },
  'POST /api/canvases/:id/sync-keys': { body: z.object({ name: anyText }), answer: json<SyncKeyInfo>() },
  'DELETE /api/canvases/:id/sync-keys/:keyId': { answer: json<{ ok: true }>() },
  /** for anyone who can see the frames: how they connect is no credential */
  'GET /api/canvases/:id/sync-flow': { answer: json<SyncFlow>() },
} satisfies RouteTable
