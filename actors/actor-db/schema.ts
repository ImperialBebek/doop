import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { FrameApproval, Json } from '../actor.js'

export const frames = sqliteTable('frames', {
  id: text().primaryKey(),
  canvasId: text().notNull(),
  pageId: text(),
  name: text().notNull(),
  x: real().notNull(),
  y: real().notNull(),
  width: real().notNull(),
  height: real().notNull(),
  html: text().notNull(),
  createdAt: integer().notNull(),
  updatedAt: integer().notNull(),
  updatedBy: text().notNull(),
  demo: integer({ mode: 'boolean' }),
  hidden: integer({ mode: 'boolean' }),
  locked: integer({ mode: 'boolean' }),
  /** stacking order on its page (shared/frameStack.ts); unset stacks by createdAt */
  z: real(),
  /** degrees clockwise about the centre (shared/frameRotation.ts); unset is 0 */
  rotation: real(),
  approval: text({ mode: 'json' }).$type<FrameApproval>(),
})

export const components = sqliteTable('components', {
  id: text().primaryKey(),
  rev: integer().notNull(),
  updatedAt: integer().notNull(),
  def: text({ mode: 'json' }).$type<Json>().notNull(),
})

export const componentDependencies = sqliteTable(
  'component_dependencies',
  {
    parentId: text().notNull(),
    reference: text().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.parentId, t.reference] }),
    index('component_dependencies_reference_idx').on(t.reference),
  ],
)

export const frameComponentRefs = sqliteTable(
  'frame_component_refs',
  {
    frameId: text().notNull(),
    reference: text().notNull(),
    lookup: text().notNull(),
    markers: integer().notNull(),
    placements: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.frameId, t.reference] }), index('frame_component_refs_lookup_idx').on(t.lookup)],
)

/** An earlier revision of a component: written once, never changed, the newest few kept. */
export const componentRevisions = sqliteTable(
  'component_revisions',
  {
    componentId: text().notNull(),
    rev: integer().notNull(),
    snapshot: text({ mode: 'json' }).$type<Json>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.componentId, table.rev] })],
)

export const designTokens = sqliteTable('design_tokens', {
  name: text().primaryKey(),
  order: real().notNull(),
  updatedAt: integer().notNull(),
  token: text({ mode: 'json' }).$type<Json>().notNull(),
})

export const canvasSettings = sqliteTable('canvas_settings', {
  key: text().primaryKey(),
  value: text({ mode: 'json' }).$type<unknown>(),
})

/** Keep receipts so a retry after a lost reply cannot repeat the write. */
export const writeRequests = sqliteTable('write_requests', {
  requestId: text().primaryKey(),
  revision: integer().notNull(),
  at: integer().notNull(),
  chars: integer().notNull(),
  /** a hash of the command and its settings: the same id with another is not a repeat */
  writesHash: text().notNull(),
  answer: text().notNull(),
})

/** Socket edits can retry through HTTP with the same request ID. */
export const browserEdits = sqliteTable('browser_edits', {
  requestId: text().primaryKey(),
  frameId: text().notNull(),
  /** a hash of the edit (frame, patch, version check): the same id with another edit is refused */
  editHash: text().notNull(),
  revision: integer().notNull(),
  at: integer().notNull(),
  event: text().notNull(),
})

/** The server may need this previous HTML for history even when the frame is unloaded. */
export const replacedHtml = sqliteTable(
  'replaced_html',
  {
    revision: integer().notNull(),
    frameId: text().notNull(),
    html: text().notNull(),
    chars: integer().notNull(),
    width: real().notNull(),
    height: real().notNull(),
    updatedAt: integer().notNull(),
    updatedBy: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.revision, table.frameId] })],
)

/** A stream must survive actor sleep between chunks. */
export const streams = sqliteTable('streams', {
  frameId: text().primaryKey(),
  actor: text({ mode: 'json' }).$type<Json>().notNull(),
  /** the opening chunk arrived escaped: every chunk is decoded */
  escaped: integer({ mode: 'boolean' }).notNull(),
  lastActivity: integer().notNull(),
  /** the frame's HTML before the stream replaced it */
  base: text().notNull(),
  tail: text().notNull(),
  issues: text({ mode: 'json' }).$type<Json[]>().notNull(),
  renames: text({ mode: 'json' }).$type<Json[]>().notNull(),
})

/** Shared by socket and HTTP property edits. An actor owns one canvas. */
export const propertyEdits = sqliteTable(
  'property_edits',
  {
    requestId: text().primaryKey(),
    digest: text().notNull(),
    version: integer().notNull(),
    changed: integer({ mode: 'boolean' }).notNull(),
    /** Guarded inverse, consumed atomically by undo or redo. No document snapshot. */
    inverse: text('inverse'),
    expiresAt: integer().notNull(),
  },
  (t) => [index('property_edits_expiry_idx').on(t.expiresAt)],
)

/** One unfiled pre-edit version per frame. New property writes on that
 * frame wait until the server files and acknowledges this one. Independent
 * of receipt expiry, so a server outage cannot prune the only copy. */
export const propertyHistory = sqliteTable('property_history', {
  frameId: text().primaryKey(),
  requestId: text().notNull(),
  html: text().notNull(),
  width: real().notNull(),
  height: real().notNull(),
  updatedAt: integer().notNull(),
  updatedBy: text().notNull(),
  event: text().notNull(),
})

/** A browser can reuse a render only while its source and component versions match. */
export const frameDigests = sqliteTable('frame_digests', {
  frameId: text().primaryKey(),
  source: text().notNull(),
  components: text().notNull(),
  digest: text().notNull(),
  chars: integer().notNull(),
})
