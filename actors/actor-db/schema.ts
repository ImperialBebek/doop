import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { FrameApproval, Json } from '../actor.js'

/* A canvas actor's own SQLite: the canvas's frames, as the Postgres frames
   table holds them on main, and what those frames are rendered from: the canvas's
   components, their earlier revisions and its design tokens. After editing, run
   `bun run actors:migrations`; the actor applies pending migrations when it wakes. */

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

/* What follows is kept as the server hands it over, as JSON: the server owns the shape of a
   component and a token (shared/components.ts, shared/designTokens.ts), so a new field there
   needs no migration and no deploy here. Only what the actor itself reads is a column. */

/** A component definition, without its earlier revisions. */
export const components = sqliteTable('components', {
  id: text().primaryKey(),
  rev: integer().notNull(),
  updatedAt: integer().notNull(),
  def: text({ mode: 'json' }).$type<Json>().notNull(),
})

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

/** A design token, by its CSS custom property name. */
export const designTokens = sqliteTable('design_tokens', {
  name: text().primaryKey(),
  order: real().notNull(),
  updatedAt: integer().notNull(),
  token: text({ mode: 'json' }).$type<Json>().notNull(),
})

/** One value per key about the canvas as a whole: its token themes. */
export const canvasSettings = sqliteTable('canvas_settings', {
  key: text().primaryKey(),
  value: text({ mode: 'json' }).$type<unknown>(),
})

/** The server's commands, by request id, each with the answer it committed with, so a repeat is
 *  answered without being run again (`CanvasActor.run`). A bounded few, pruned on every insert. */
export const writeRequests = sqliteTable('write_requests', {
  requestId: text().primaryKey(),
  /** the actor's revision the command committed at */
  revision: integer().notNull(),
  at: integer().notNull(),
  /** the answer's length as JSON, for the bound on how much is kept */
  chars: integer().notNull(),
  /** a hash of the command and its settings: the same id with another is not a repeat */
  writesHash: text().notNull(),
  /** the answer as JSON, serialised once by the actor (and measured as `chars`) */
  answer: text().notNull(),
})

/** The browser edits the actor ran as commands while it writes the canvas (step 5b), by the
 *  browser's request id: a retry of one whose answer was lost, on the socket or through the app
 *  API, is answered as committed and not run again. Apart from `write_requests`, so a busy
 *  browser never pushes the server's own ids out. A bounded few, pruned on every insert. */
export const browserEdits = sqliteTable('browser_edits', {
  requestId: text().primaryKey(),
  frameId: text().notNull(),
  /** a hash of the edit (frame, patch, version check): the same id with another edit is refused */
  editHash: text().notNull(),
  /** the actor's revision the edit committed at */
  revision: integer().notNull(),
  at: integer().notNull(),
  /** the committed-write event it was pushed as, as JSON: small, never a document */
  event: text().notNull(),
})

/** The stored HTML each browser edit replaced, by the revision it committed at and the frame
 *  (step 5b): what the server files the edit's version from when the frame's HTML is not in its
 *  memory, since the committed-write event carries no document. A bounded few, the newest kept
 *  by count and characters, pruned on every insert. */
export const replacedHtml = sqliteTable(
  'replaced_html',
  {
    revision: integer().notNull(),
    frameId: text().notNull(),
    html: text().notNull(),
    /** the HTML's length, for the bound on how much is kept */
    chars: integer().notNull(),
    /** what a version records of the frame as it was */
    width: real().notNull(),
    height: real().notNull(),
    updatedAt: integer().notNull(),
    updatedBy: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.revision, table.frameId] })],
)

/** A stream an agent is writing into a frame (shared/streamCommands.ts `StreamRecord`), beside
 *  the frame, since an actor forgets what is not stored when it sleeps. One per frame, gone
 *  when the stream closes or the frame is deleted. */
export const streams = sqliteTable('streams', {
  frameId: text().primaryKey(),
  /** who streams, as the server's room knows them (a name at least) */
  actor: text({ mode: 'json' }).$type<Json>().notNull(),
  /** the opening chunk arrived escaped: every chunk is decoded */
  escaped: integer({ mode: 'boolean' }).notNull(),
  /** when it last received a chunk */
  lastActivity: integer().notNull(),
  /** the frame's HTML before the stream replaced it */
  base: text().notNull(),
  /** the end of what the agent sent, as it sent it */
  tail: text().notNull(),
  /** what its chunks said about the uses they expanded, for the done chunk */
  issues: text({ mode: 'json' }).$type<Json[]>().notNull(),
  /** token renames it takes when it closes */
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

/** What a frame's source renders to, as a hash, and what that was worked out from (actors/actorViews.ts): a browser
 *  checks its own rendering against it. Only ever a saving, and never the word on a frame: a row whose source or
 *  components are not the ones held is worked out again. */
export const frameDigests = sqliteTable('frame_digests', {
  frameId: text().primaryKey(),
  /** a hash of the frame's stored HTML */
  source: text().notNull(),
  /** the components it was rendered from, each with its version, as JSON */
  components: text().notNull(),
  digest: text().notNull(),
  /** the length of the rendered HTML */
  chars: integer().notNull(),
})
