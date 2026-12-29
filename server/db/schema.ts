import { user } from './authSchema.ts'
import type { ReportKind } from '../../shared/contentSafety.ts'
import type { PrintColor } from '../../shared/printColors.ts'
import {
  pgTable,
  text,
  doublePrecision,
  bigint,
  boolean,
  integer,
  index,
  uniqueIndex,
  primaryKey,
  jsonb,
  customType,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { open, seal } from '../ops/secretBox.ts'
import type { ActorKind, CanvasGuide, CanvasPageInfo, FrameApproval } from '../../shared/types.ts'
import type { FrameStatus } from '../../shared/frameStatuses.ts'
import type { AutomationRunState, AutomationTrigger, Schedule, Step } from '../../shared/automations.ts'
import type { StorybookRunResult, StorybookSourceComponent } from '../../shared/storybookSource.ts'
import type { ComponentCode, ComponentDef, ComponentProp, ComponentSlot } from '../../shared/components.ts'

/** A credential kept on a user's behalf: sealed on write and opened on read
 *  (server/ops/secretBox.ts), so call sites see plaintext and the row does not.
 *  Never filter on one: every write seals with a fresh IV, so equal secrets
 *  store as different strings. */
const sealedText = customType<{ data: string; driverData: string }>({
  dataType: () => 'text',
  toDriver: (value) => seal(value),
  fromDriver: (value) => open(value),
})

/** The account a row belongs to: Postgres deletes the row with it. */
const ownedBy = (column: string) =>
  text(column)
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' })

/** ActivityKit tokens are delivery secrets: never return them through read APIs. */
export const liveActivities = pgTable('live_activities', {
  id: text('id').primaryKey(),
  userId: ownedBy('user_id'),
  canvasId: text('canvas_id').notNull(),
  token: text('token').notNull().unique(),
  environment: text('environment').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  lastPayload: text('last_payload'),
  lastTimestamp: bigint('last_timestamp', { mode: 'number' }).notNull().default(0),
})

/** Push-to-start tokens (iOS 17.2+): one per device and server origin, so the
 *  server can start a Live Activity for an agent task on any canvas the user
 *  belongs to, app open or not. Delivery secrets like the update tokens above. */
export const liveActivityStarters = pgTable('live_activity_starters', {
  token: text('token').primaryKey(),
  userId: ownedBy('user_id'),
  environment: text('environment').notNull(),
  /** the server origin string the app uses, echoed into the activity's attributes */
  origin: text('origin').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
})

/**
 * One Postgres-dialect schema for every environment: PGlite (embedded, file
 * in ./data) during development, a managed Postgres via DATABASE_URL in
 * production. Timestamps are epoch-ms bigints to match the in-memory types.
 * What belongs to an account or a workspace has a foreign key to it and goes
 * with it, but for canvases, which leave a workspace that is deleted. Frames and components have none: they are written in the
 * background, and the order of their rows should not matter.
 */

export const canvases = pgTable(
  'canvases',
  {
    pages: jsonb('pages').$type<CanvasPageInfo[]>(),
    /** ruler guides of every page; null = none */
    guides: jsonb('guides').$type<CanvasGuide[]>(),
    /** the print color map, hex -> exact inks (shared/printColors.ts); null = none */
    printColors: jsonb('print_colors').$type<PrintColor[]>(),
    /** design token themes (light, dark, …) in display order; null = none */
    tokenThemes: jsonb('token_themes').$type<string[]>(),
    decisionCaptureEnabled: boolean('decision_capture_enabled').notNull().default(true),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    ownerId: text('owner_id'),
    /** 'edit' | 'none'; null = 'none' (private — link sharing is opt-in) */
    linkAccess: text('link_access'),
    /** set when the owner has listed this canvas in the community gallery;
     *  null = private to its collaborators. Publishing grants read-only
     *  previews and copies, never access to the canvas itself. */
    publishedAt: bigint('published_at', { mode: 'number' }),
    /** gallery blurb and category — meaningful only while published */
    description: text('description'),
    category: text('category'),
    /** how many times the gallery has copied this canvas — the "trending" signal */
    copyCount: integer('copy_count').notNull().default(0),
    /** the shared workspace this canvas lives in; null = the owner's personal
     *  space. Every workspace member can open a workspace canvas. */
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    /** the folder of its workspace it is filed in (folders below); null = the
     *  workspace's top level */
    folderId: text('folder_id').references(() => folders.id, { onDelete: 'set null' }),
    /** 'actor': frames, components, their revisions and design tokens live in the canvas's
     *  actor, and this database holds none of them (server/canvas/actor/actorFrames.ts,
     *  server/canvas/actor/actorContent.ts); null: the frames, components, component_revisions and
     *  design_tokens tables */
    frameStore: text('frame_store'),
    /** A fresh token on each access change until the actor confirms it closed its sockets. */
    pendingActorRevoke: text('pending_actor_revoke'),
    /** Retained for earlier servers. New writes use frame_store. */
    contentStore: text('content_store'),
    /** the frame a person or agent picked as the canvas's thumbnail ("Set as
     *  thumbnail"); null = none picked */
    thumbnailFrameId: text('thumbnail_frame_id'),
    /** the frame dashboards preview: the picked thumbnail, else the first suitable frame
     *  on the first nonempty page (server/canvas/store.ts `refreshPreview`); kept
     *  here so a canvas lists its preview without its frames' HTML. '' = worked
     *  out, nothing to show; null = not worked out yet (the most recently edited
     *  frame stands in) */
    previewFrameId: text('preview_frame_id'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  /* the access lists find a person's, a workspace's and the link-opened canvases by these
     (server/workspaces/accessReads.ts); `updated_at` stays unindexed so a canvas's saves remain HOT updates */
  (t) => [
    index('canvases_owner_idx').on(t.ownerId),
    index('canvases_workspace_idx').on(t.workspaceId),
    index('canvases_folder_idx').on(t.folderId),
    index('canvases_pending_actor_revoke_idx')
      .on(t.id)
      .where(sql`${t.pendingActorRevoke} is not null`),
    index('canvases_link_access_idx').on(t.linkAccess),
  ],
)

/* A visitor may still have a live actor socket after an app restart. Store only
   the pair needed to revoke it on account removal, never the ticket or URL. */
export const actorTicketHolders = pgTable(
  'actor_ticket_holders',
  {
    userId: text('user_id').notNull(),
    canvasId: text('canvas_id')
      .notNull()
      .references(() => canvases.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.canvasId] }), index('actor_ticket_canvas_idx').on(t.canvasId)],
)

/** Per-user feature flags (server/accounts/featureFlags.ts): a row turns `flag` on for
 *  `user_id`; no row is off. Changed with `bun run flags`, read every 30s. */
export const featureFlags = pgTable(
  'feature_flags',
  {
    flag: text('flag').notNull(),
    userId: ownedBy('user_id'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.flag, t.userId] })],
)

/** canvas-actors: a deleted canvas whose actor has not yet confirmed it
 *  dropped its frames and closed its sockets. Retried until it does, at
 *  boot too (server/canvas/actor/actorFrames.ts `resumeActorCleanups`). */
export const actorCleanups = pgTable('actor_cleanups', {
  canvasId: text('canvas_id').primaryKey(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

/** Pending changes from earlier actor implementations. Kept for rolling upgrades. */
export const actorContentOutbox = pgTable(
  'actor_content_outbox',
  {
    canvasId: text('canvas_id').notNull(),
    /** 'component' | 'token' | 'themes' */
    kind: text('kind').notNull(),
    /** the component's id, the token's name, 'tokenThemes' */
    key: text('key').notNull(),
    value: jsonb('value'),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.canvasId, table.kind, table.key] })],
)

/** A shared workspace: a team's home for canvases. Membership (below) grants
 *  access to every canvas inside it, so a workspace is the org-level unit
 *  the per-canvas invite model never had. What it pays for is in
 *  `workspace_subscriptions` (below). */
export const workspaces = pgTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  ownerId: text('owner_id').notNull(),
  /** the seats the owner chose to pay for: the billed quantity is this or
   *  the member count, whichever is larger, so invites fill bought seats first */
  seatsBought: integer('seats_bought').notNull().default(1),
  /** who may publish to the workspace's component library: 'admins' (owner and
   *  admins only); anything else, null too, is everyone who can edit the library canvas */
  libraryPublish: text('library_publish'),
  /** 'off': no canvas in it may be shared by link or listed in the Community
   *  gallery; anything else, null too, allows both (each canvas's owner decides) */
  linkSharing: text('link_sharing'),
  /** its frame statuses (shared/frameStatuses.ts); null uses the defaults */
  frameStatuses: jsonb('frame_statuses').$type<FrameStatus[]>(),
  /** 'approvers': only folder approvers and the owner/admins mark frames
   *  approved; anything else, null too, is everyone who can edit the canvas */
  approvals: text('approvals'),
  /** 'off': its members keep no canvases in their personal space, every new
   *  one is filed here; anything else, null too, allows them */
  personalCanvases: text('personal_canvases'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** The Stripe customer a workspace pays as, made the first time it checks out. */
export const stripeCustomers = pgTable('stripe_customers', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  /** cus_… */
  stripeId: text('stripe_id').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

/** A subscription as Stripe last answered for it: a copy, never decided here. One that ended stays. */
export const stripeSubscriptions = pgTable('stripe_subscriptions', {
  /** sub_… */
  id: text('id').primaryKey(),
  /** Stripe's own word: 'active', 'past_due', 'incomplete'… (`workspaceStatusFrom` in shared/billing.ts) */
  status: text('status').notNull(),
  /** 'month' | 'year'; null for a price Doop does not sell */
  interval: text('interval'),
  /** the seats Stripe is billing for */
  quantity: integer('quantity').notNull(),
  /** epoch ms the current billing period ends (= the next renewal) */
  currentPeriodEnd: bigint('current_period_end', { mode: 'number' }),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
})

/** The plans a workspace has had: one for each Stripe subscription, and one for each plan given by
 *  hand, which lasts until its row is deleted. The live one counts (`readBillings` in
 *  server/workspaces/workspaceBilling.ts). Without Stripe configured (self-hosting) every workspace
 *  is active and needs no row here. */
export const workspaceSubscriptions = pgTable(
  'workspace_subscriptions',
  {
    id: text('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** 'team' */
    plan: text('plan').notNull(),
    /** null for a plan given by hand */
    stripeSubscriptionId: text('stripe_subscription_id').references(() => stripeSubscriptions.id),
    /** who gave it, for a plan given by hand */
    grantedBy: text('granted_by'),
    /** epoch ms it was bought or given */
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [uniqueIndex('workspace_subscriptions_stripe_idx').on(table.workspaceId, table.stripeSubscriptionId)],
)

/** Who is in a workspace, and as what. The owner IS listed here (role
 *  'owner'), unlike canvas_members — every seat is a row, so the seat count
 *  billed to Stripe is a plain count of this table. */
export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    /** 'owner' | 'admin' | 'member' */
    role: text('role').notNull(),
    addedBy: text('added_by').notNull(),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] }), index('workspace_members_user_idx').on(t.userId)],
)

/** An invitation to someone who has no doop account yet. Accepted
 *  automatically the moment an account with that email is created; a seat
 *  is only billed from then on. */
export const workspaceInvites = pgTable(
  'workspace_invites',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role').notNull(),
    invitedBy: text('invited_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    uniqueIndex('workspace_invites_workspace_email_idx').on(t.workspaceId, t.email),
    index('workspace_invites_email_idx').on(t.email),
  ],
)

/** Users invited to collaborate on a canvas (the owner is not listed).
 *  Access = owner ∪ members ∪ (everyone, when link_access = 'edit'). */
export const canvasMembers = pgTable(
  'canvas_members',
  {
    canvasId: text('canvas_id').notNull(),
    userId: text('user_id').notNull(),
    /** 'view' | 'comment'; null = edit */
    role: text('role'),
    addedBy: text('added_by').notNull(),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.userId] })],
)

/** A folder in a workspace (shared/folders.ts, server/workspaces/folders.ts). Who may
 *  open the canvases in it is set on its top-level folder: `access` for the
 *  workspace's other members plus folder_grants; a subfolder follows its
 *  top-level folder and stores no access of its own. */
export const folders = pgTable(
  'folders',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** the folder it sits in; null = top level */
    parentId: text('parent_id'),
    name: text('name').notNull(),
    /** top-level folders: 'none' | 'view' | 'comment'; null = edit */
    access: text('access'),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('folders_workspace_idx').on(t.workspaceId)],
)

/** Who a top-level folder is shared with, and as what: a person or a user
 *  group, 'view' | 'comment' | 'edit' | 'approve'. */
export const folderGrants = pgTable(
  'folder_grants',
  {
    folderId: text('folder_id')
      .notNull()
      .references(() => folders.id, { onDelete: 'cascade' }),
    /** 'user' | 'group' */
    principalType: text('principal_type').notNull(),
    principalId: text('principal_id').notNull(),
    role: text('role').notNull(),
    addedBy: text('added_by').notNull(),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.folderId, t.principalType, t.principalId] })],
)

/** A named set of a workspace's members, which folders are shared with. */
export const userGroups = pgTable(
  'user_groups',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('user_groups_workspace_idx').on(t.workspaceId)],
)

export const userGroupMembers = pgTable(
  'user_group_members',
  {
    groupId: text('group_id')
      .notNull()
      .references(() => userGroups.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    addedBy: text('added_by').notNull(),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index('user_group_members_user_idx').on(t.userId)],
)

/** A property edit and its acknowledgement commit together. Only the digest
 * of the authenticated intent is needed to recognize a retry. */
export const propertyEdits = pgTable(
  'property_edits',
  {
    canvasId: text('canvas_id').notNull(),
    requestId: text('request_id').notNull(),
    digest: text('digest').notNull(),
    version: bigint('version', { mode: 'number' }).notNull(),
    changed: boolean('changed').notNull(),
    /** Guarded inverse, consumed atomically by undo or redo. No document snapshot. */
    inverse: text('inverse'),
    expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.canvasId, t.requestId] }),
    index('property_edits_expiry_idx').on(t.canvasId, t.expiresAt),
  ],
)

export const frames = pgTable(
  'frames',
  {
    pageId: text('page_id'),
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    name: text('name').notNull(),
    x: doublePrecision('x').notNull(),
    y: doublePrecision('y').notNull(),
    width: doublePrecision('width').notNull(),
    height: doublePrecision('height').notNull(),
    /** A missing actor row was recovered before its assets. A restart must still repair them. */
    assetRefsPending: boolean('asset_refs_pending'),
    html: text('html').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
    /** product-made onboarding/example content; null = a real user frame */
    demo: boolean('demo'),
    /** hidden from the stage via the Layers panel; null = shown */
    hidden: boolean('hidden'),
    /** Figma-style lock; null = unlocked */
    locked: boolean('locked'),
    /** stacking order on the page (shared/frameStack.ts); null = by created_at */
    z: doublePrecision('z'),
    /** degrees clockwise about the centre (shared/frameRotation.ts); null = 0 */
    rotation: doublePrecision('rotation'),
    approval: jsonb('approval').$type<FrameApproval>(),
    /** What the frame's stored HTML says of it, written with it (server/canvas/frames/storedText.ts): its length
     *  (0 for a blank one), its own colors and fonts, the page it is synced from, where it was imported from. True, with its
     *  `component_refs`, while `outline_at` is `updated_at`: a frame saved by a release without
     *  these moves only the second. Null: not known until the frame's next save. */
    outlineAt: bigint('outline_at', { mode: 'number' }),
    htmlLength: integer('html_length'),
    colors: jsonb('colors').$type<string[]>(),
    fonts: jsonb('fonts').$type<string[]>(),
    syncMarker: text('sync_marker'),
    /** `github:<connection id>`, `meta:<ad id>` or `web:<address>` (server/canvas/frames/importMarker.ts), '' for a
     *  frame that was not imported. Null: last saved by a release without the column, so its HTML has to say. */
    importedFrom: text('imported_from'),
  },
  (t) => [index('frames_canvas_idx').on(t.canvasId)],
)

/** Which components a frame uses: how many instances of each its own HTML places. Written in the
 *  transaction that writes the frame's HTML. What those components are built from is in their
 *  definitions, not here, so a change to a component leaves these rows as they are. Component ids
 *  are the canvas's own: a copied canvas keeps them. */
export const componentRefs = pgTable(
  'component_refs',
  {
    frameId: text('frame_id')
      .notNull()
      .references(() => frames.id, { onDelete: 'cascade' }),
    componentId: text('component_id').notNull(),
    placed: integer('placed').notNull(),
  },
  (t) => [primaryKey({ columns: [t.frameId, t.componentId] })],
)

/** Frame design history: the HTML (and size) a frame had before a burst of
 *  edits replaced it, so an agent's one-shot redesign or stream is never the
 *  only copy left. Append-only, pruned to the newest MAX_FRAME_VERSIONS per
 *  frame; `saved_by`/`saved_at` name who authored that state and when. Cold
 *  path: written on each burst boundary, read only by the history UI. */
export const frameVersions = pgTable(
  'frame_versions',
  {
    id: text('id').primaryKey(),
    frameId: text('frame_id').notNull(),
    canvasId: text('canvas_id').notNull(),
    html: text('html').notNull(),
    width: doublePrecision('width').notNull(),
    height: doublePrecision('height').notNull(),
    savedAt: bigint('saved_at', { mode: 'number' }).notNull(),
    savedBy: text('saved_by').notNull(),
    /** 'user' | 'agent'; null when the author's kind was not known (a state
     *  authored before the server last booted) */
    savedByKind: text('saved_by_kind'),
  },
  (t) => [index('frame_versions_frame_idx').on(t.frameId), index('frame_versions_canvas_idx').on(t.canvasId)],
)

/** Design-sync keys: the write-only capability behind the /ingest endpoint.
 *  An app embeds the doop-sync snippet with a key's secret, and its live
 *  screens land on ONE canvas as frames — the secret grants no reads and no
 *  other writes, so shipping it in an internal app's bundle is safe. `id` is
 *  the public handle (stamped into synced frame HTML to match page → frame);
 *  the secret never appears in canvas content. Cold path: read per ingest
 *  request, no in-memory mirror. Revocation = row deletion. */
export const syncKeys = pgTable(
  'sync_keys',
  {
    id: text('id').primaryKey(),
    secret: text('secret').notNull(),
    canvasId: text('canvas_id').notNull(),
    /** label shown in the share modal and used as the frames' actor name */
    name: text('name').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastUsedAt: bigint('last_used_at', { mode: 'number' }),
  },
  (t) => [index('sync_keys_canvas_idx').on(t.canvasId), index('sync_keys_secret_idx').on(t.secret)],
)

/** A Storybook a canvas imported components from, kept so it can be synced again
 *  (.context/reference/storybook.md, "Sync"). One per canvas and Storybook URL; cold path,
 *  read when someone imports or syncs. */
export const storybookSources = pgTable(
  'storybook_sources',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    url: text('url').notNull(),
    /** the components picked, and what each became */
    components: jsonb('components').$type<StorybookSourceComponent[]>().notNull(),
    /** tokens this source made, which a sync may update (any other token of the name is left alone) */
    tokens: jsonb('tokens').$type<string[]>().notNull(),
    /** the last run's outcome per component, for the import section */
    lastResult: jsonb('last_result').$type<StorybookRunResult | null>(),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    syncedAt: bigint('synced_at', { mode: 'number' }),
  },
  (t) => [uniqueIndex('storybook_sources_canvas_url_idx').on(t.canvasId, t.url)],
)

/** Link hotspots a synced page declares: where each same-app link sits in the
 *  snapshot and which page it leads to. Replaced wholesale on every capture
 *  of that page — the set mirrors the CURRENT design, it is not history. */
export const syncLinks = pgTable(
  'sync_links',
  {
    keyId: text('key_id').notNull(),
    page: text('page').notNull(),
    toPage: text('to_page').notNull(),
    x: doublePrecision('x').notNull(),
    y: doublePrecision('y').notNull(),
    width: doublePrecision('width').notNull(),
    height: doublePrecision('height').notNull(),
    label: text('label'),
  },
  (t) => [index('sync_links_page_idx').on(t.keyId, t.page)],
)

/** Navigations users actually made in the synced app, accumulated per route
 *  pair — the traffic weights on top of the declared link map. */
export const syncEdges = pgTable(
  'sync_edges',
  {
    keyId: text('key_id').notNull(),
    fromPage: text('from_page').notNull(),
    toPage: text('to_page').notNull(),
    count: integer('count').notNull().default(0),
    lastAt: bigint('last_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.fromPage, t.toPage] })],
)

/** Agent keys: account-scoped bearer credentials for the /mcp endpoint — the
 *  headless counterpart to the MCP OAuth flow, for agents with no browser to
 *  approve in (Mastra, n8n, CI). A key acts as its owner: every MCP call it
 *  authenticates goes through the same canvas-access gate as an OAuth
 *  session. Unlike sync keys the secret is hashed at rest — it grants the
 *  account's full agent surface, not a single write-only drop box — and is
 *  shown once, at mint time. `start` keeps the first characters so the list
 *  UI can say which key is which. Revocation = row deletion, checked on
 *  every request. */
export const agentKeys = pgTable(
  'agent_keys',
  {
    id: text('id').primaryKey(),
    /** sha256 hex of the full secret; the secret itself is never stored */
    secretHash: text('secret_hash').notNull(),
    userId: ownedBy('user_id'),
    name: text('name').notNull(),
    start: text('start').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastUsedAt: bigint('last_used_at', { mode: 'number' }),
  },
  (t) => [index('agent_keys_user_idx').on(t.userId), uniqueIndex('agent_keys_hash_idx').on(t.secretHash)],
)

/** A GitHub repo connected to a canvas as an import source. Two credential
 *  modes: a GitHub App installation (`installationId` set, short-lived
 *  tokens minted per call — the preferred flow) or a fine-grained PAT
 *  (`token` set — the paste-a-token fallback). Either way credentials stay
 *  server-side; API responses carry connection metadata only. Revocation =
 *  row deletion (plus uninstalling the app / revoking the PAT on GitHub).
 *  Frames imported through a connection carry a marker meta in their HTML
 *  (see server/integrations/github.ts), same provenance pattern as design-sync frames —
 *  no frame column. */
export const githubConnections = pgTable(
  'github_connections',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    /** "owner/name" */
    repo: text('repo').notNull(),
    branch: text('branch').notNull(),
    token: sealedText('token'),
    installationId: text('installation_id'),
    /** live deployment of this repo; enables the capture lane */
    deployUrl: text('deploy_url'),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastSyncedAt: bigint('last_synced_at', { mode: 'number' }),
  },
  (t) => [index('github_connections_canvas_idx').on(t.canvasId)],
)

export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    agentName: text('agent_name').notNull(),
    /** an outside agent's identity when its name is not enough (shared/agentIdentity.ts) */
    agentKey: text('agent_key'),
    owner: text('owner'),
    color: text('color').notNull(),
    status: text('status').notNull(),
    startedAt: bigint('started_at', { mode: 'number' }).notNull(),
    /** when the run this status is a step of began; null for its first one */
    runStartedAt: bigint('run_started_at', { mode: 'number' }),
    endedAt: bigint('ended_at', { mode: 'number' }),
    auto: boolean('auto').notNull().default(false),
    /** a job with countable steps (an import): how many are done, of how many */
    progressDone: integer('progress_done'),
    progressTotal: integer('progress_total'),
    queuedBy: text('queued_by'),
    claimedAt: bigint('claimed_at', { mode: 'number' }),
    failedAt: bigint('failed_at', { mode: 'number' }),
    failureReason: text('failure_reason'),
    /** comma-joined agent-role ids; null for status tasks and legacy cards */
    pipeline: text('pipeline'),
    stage: integer('stage'),
    /** comma-joined reference-frame ids uploaded with the prompt */
    attachments: text('attachments'),
    /** account id of the human who queued the card — picks the model credential */
    queuedByUserId: text('queued_by_user_id'),
    /** structured cards ('sketch', 'design-system'); null for prompt cards */
    kind: text('kind'),
    /** JSON payload of a structured card — what its runner needs, never a secret */
    payload: text('payload'),
    /** JSON CardScope: the frame/element the prompt was scoped to when queued */
    scope: text('scope'),
    /** comma-joined ids of the frames edited while the task was open, most recent last */
    frameIds: text('frame_ids'),
    /** JSON RunnerPick: the connection and model the composer picked for a card */
    runner: text('runner'),
    /** a card's agent answer: the latest run's closing words */
    reply: text('reply'),
    /** the label of the model that run ran on */
    ranOn: text('ran_on'),
  },
  (t) => [
    /* a canvas's newest tasks, read when it opens and for the home list */
    index('tasks_canvas_idx').on(t.canvasId, t.startedAt),
    /* the unfinished ones: the home list's active tasks, Live Activities, waiting cards */
    index('tasks_open_idx')
      .on(t.canvasId)
      .where(sql`${t.endedAt} is null`),
  ],
)

export const feedback = pgTable(
  'feedback',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').notNull(),
    canvasId: text('canvas_id').notNull(),
    agentName: text('agent_name').notNull(),
    targetAgent: text('target_agent'),
    fromName: text('from_name').notNull(),
    fromUserId: text('from_user_id'),
    text: text('text').notNull(),
    at: bigint('at', { mode: 'number' }).notNull(),
    deliveredAt: bigint('delivered_at', { mode: 'number' }),
    claimedBy: text('claimed_by'),
    /** the claim came from a resident run (in-process), not an outside agent
     *  that happens to share a resident's name; null on claims made before
     *  custom agents, when only built-in names were resident */
    claimedByResident: boolean('claimed_by_resident'),
    completedAt: bigint('completed_at', { mode: 'number' }),
    failedAt: bigint('failed_at', { mode: 'number' }),
    failureReason: text('failure_reason'),
    /** JSON RunnerPick of the task it answers, kept from when it was left */
    runner: text('runner'),
    /** the closing words of the run that handled it */
    reply: text('reply'),
    /** the label of the model that run ran on */
    ranOn: text('ran_on'),
  },
  (t) => [index('feedback_canvas_idx').on(t.canvasId, t.at)],
)

export const comments = pgTable(
  'comments',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    /* element comment: the frame + the element's data-doop-id + snippet;
       frame comment: the frame and a design point; canvas comment: no frame,
       a page and a world point instead. `selector` is the positional CSS path
       comments were anchored by before element ids: read once at boot to
       stamp the element and fill `element_id`, never written again. */
    frameId: text('frame_id'),
    elementId: text('element_id'),
    elementOrigin: jsonb('element_origin').$type<{ x: number; y: number }>(),
    selector: text('selector'),
    snippet: text('snippet').notNull(),
    pageId: text('page_id'),
    x: doublePrecision('x'),
    y: doublePrecision('y'),
    fromName: text('from_name').notNull(),
    fromUserId: text('from_user_id'),
    authorKind: text('author_kind').$type<ActorKind>(),
    editedAt: bigint('edited_at', { mode: 'number' }),
    text: text('text').notNull(),
    at: bigint('at', { mode: 'number' }).notNull(),
    forAgent: boolean('for_agent').notNull().default(false),
    targetAgent: text('target_agent'),
    claimedBy: text('claimed_by'),
    claimedAt: bigint('claimed_at', { mode: 'number' }),
    failedAt: bigint('failed_at', { mode: 'number' }),
    failureReason: text('failure_reason'),
    resolvedBy: text('resolved_by'),
    resolvedAt: bigint('resolved_at', { mode: 'number' }),
    parentId: text('parent_id'),
  },
  (t) => [index('comments_canvas_idx').on(t.canvasId)],
)

/** Uploaded image assets: metadata only — bytes live in object storage (or
 *  ./data/assets in dev). canvas_id is a housekeeping hint, not ownership:
 *  liveness comes from asset_refs, so a URL copied to another canvas keeps
 *  its asset alive. */
export const assets = pgTable(
  'assets',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id'),
    ownerId: text('owner_id'),
    mime: text('mime').notNull(),
    ext: text('ext').notNull(),
    size: integer('size').notNull(),
    uploadedBy: text('uploaded_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    /** what the picture shows, written once by a small vision model
     *  (server/assets/imageDescriptions.ts) so agents reading the canvas know;
     *  null until described, and for good after three failed attempts */
    description: text('description'),
    describedAt: bigint('described_at', { mode: 'number' }),
    /** the model label that wrote it */
    describedBy: text('described_by'),
    describeAttempts: integer('describe_attempts').notNull().default(0),
    /** Fixed before the first attempt; null payer means server credentials. */
    describePayerId: text('describe_payer_id'),
    describeProvider: text('describe_provider'),
    /** why the image was left undescribed for good (`DescribeSkip`); null while it may still be */
    describeSkipped: text('describe_skipped'),
  },
  (t) => [index('assets_canvas_idx').on(t.canvasId)],
)

/** Which frames reference which assets — a projection of frame HTML, synced
 *  on every durable frame write (recomputed from the frame's full HTML, so
 *  it cannot drift like a counter would) and rebuilt at boot. GC is then an
 *  indexed anti-join here instead of a scan over all HTML. */
export const assetRefs = pgTable(
  'asset_refs',
  {
    assetId: text('asset_id').notNull(),
    frameId: text('frame_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.assetId, t.frameId] }), index('asset_refs_frame_idx').on(t.frameId)],
)

/** Font libraries (shared/fonts.ts): one row per uploaded font file. A row
 *  with a workspace_id is that workspace's; one without is owner_id's own,
 *  used on their personal canvases. The bytes are an ordinary /a/ asset, so
 *  deleting a row leaves every frame that already loads it rendering. */
export const fonts = pgTable(
  'fonts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id'),
    family: text('family').notNull(),
    /** a CSS font-weight: '400', or '100 900' for a variable font */
    weight: text('weight').notNull(),
    /** 'normal' | 'italic' */
    style: text('style').notNull(),
    /** the @font-face format(): 'woff2' | 'woff' | 'truetype' | 'opentype' */
    format: text('format').notNull(),
    assetId: text('asset_id').notNull(),
    ext: text('ext').notNull(),
    fileName: text('file_name').notNull(),
    size: integer('size').notNull(),
    uploadedBy: text('uploaded_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('fonts_workspace_idx').on(t.workspaceId), index('fonts_owner_idx').on(t.ownerId)],
)

/** The workspace a `scope` names, null for a person's. Postgres fills it in, and removes the row with
 *  the workspace. */
const workspaceOfScope = () =>
  text('workspace_id')
    .generatedAlwaysAs(sql`case when scope like 'ws:%' then substr(scope, 4) end`)
    .references(() => workspaces.id, { onDelete: 'cascade' })

/** Custom agents (shared/customAgents.ts): specialists a workspace or a
 *  person adds to the built-in team. `scope` is 'ws:<workspaceId>' or
 *  'user:<userId>'; a handle is unique within it. */
export const customAgents = pgTable(
  'custom_agents',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    workspaceId: workspaceOfScope(),
    handle: text('handle').notNull(),
    name: text('name').notNull(),
    color: text('color').notNull(),
    blurb: text('blurb').notNull(),
    brief: text('brief').notNull(),
    reviewer: boolean('reviewer').notNull().default(false),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    uniqueIndex('custom_agents_scope_handle_idx').on(t.scope, t.handle),
    uniqueIndex('custom_agents_scope_name_idx').on(t.scope, t.name),
    index('custom_agents_workspace_idx').on(t.workspaceId),
  ],
)

/** Skills (shared/skills.ts): named instructions a workspace or a person
 *  writes once and asks for with `/handle`. `scope` as in `custom_agents`;
 *  a handle is unique within it. */
export const skills = pgTable(
  'skills',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    workspaceId: workspaceOfScope(),
    handle: text('handle').notNull(),
    description: text('description').notNull(),
    body: text('body').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    uniqueIndex('skills_scope_handle_idx').on(t.scope, t.handle),
    index('skills_workspace_idx').on(t.workspaceId),
  ],
)

/** A workspace's or a person's changes to one built-in agent
 *  (shared/agents.ts): switched off, or its color, one-liner, instructions or
 *  reviewer flag replaced. A null field keeps the built-in value; no row is
 *  the built-in agent as it ships. `scope` as in `custom_agents`. */
export const agentOverrides = pgTable(
  'agent_overrides',
  {
    scope: text('scope').notNull(),
    workspaceId: workspaceOfScope(),
    roleId: text('role_id').notNull(),
    disabled: boolean('disabled').notNull().default(false),
    color: text('color'),
    blurb: text('blurb'),
    brief: text('brief'),
    reviewer: boolean('reviewer'),
    updatedBy: text('updated_by').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.roleId] }), index('agent_overrides_workspace_idx').on(t.workspaceId)],
)

/** Named design docs per canvas (brand rules, style recipes) — markdown
 *  written mostly for agents. Small and cold-path; hydrated with the canvas. */
export const guidelines = pgTable(
  'guidelines',
  {
    canvasId: text('canvas_id').notNull(),
    name: text('name').notNull(),
    markdown: text('markdown').notNull(),
    /* pretty display name; null = show the slug */
    title: text('title'),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
    /* world position of the card on the canvas; null = auto-placed */
    x: doublePrecision('x'),
    y: doublePrecision('y'),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.name] })],
)

/** Reusable designs. Keyed per canvas: a copied canvas keeps its ids, so the
 *  instance markers in its copied frames still point at the right rows. Mirrored
 *  in memory like guidelines. Earlier revisions are rows of `component_revisions`. */
export const components = pgTable(
  'components',
  {
    canvasId: text('canvas_id').notNull(),
    id: text('id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    template: text('template').notNull(),
    css: text('css').notNull(),
    rawCss: text('raw_css').notNull(),
    head: jsonb('head').$type<string[]>().notNull(),
    props: jsonb('props').$type<ComponentProp[]>().notNull(),
    slots: jsonb('slots').$type<ComponentSlot[]>().notNull(),
    rev: integer('rev').notNull(),
    /** `ComponentDef.renderRev`: the revision instances are marked with. Null means `rev` */
    renderRev: integer('render_rev'),
    mainFrameId: text('main_frame_id'),
    code: jsonb('code').$type<ComponentCode>(),
    source: jsonb('source').$type<NonNullable<ComponentDef['source']>>(),
    communityOrigin: jsonb('community_origin').$type<NonNullable<ComponentDef['communityOrigin']>>(),
    /** 'deleted' is a soft delete: the row stays, so instances keep what they were
     *  rendered from and the component can be restored */
    status: text('status').$type<'active' | 'deleted'>().notNull().default('active'),
    deletedAt: bigint('deleted_at', { mode: 'number' }),
    deletedBy: text('deleted_by'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.id] })],
)

/** A component's earlier states, one row per revision: inserted once, never updated, and
 *  pruned to the newest `MAX_COMPONENT_HISTORY` per component. Read into memory per canvas as
 *  `ComponentDef.history` when a write or a history read first needs them (`store.loadRevisions`),
 *  because merging a stale save needs them synchronously. */
export const componentRevisions = pgTable(
  'component_revisions',
  {
    canvasId: text('canvas_id').notNull(),
    componentId: text('component_id').notNull(),
    rev: integer('rev').notNull(),
    /** `ComponentSnapshot.renderRev`; null means `rev` */
    renderRev: integer('render_rev'),
    template: text('template').notNull(),
    rawCss: text('raw_css').notNull(),
    head: jsonb('head').$type<string[]>().notNull(),
    props: jsonb('props').$type<ComponentProp[]>().notNull(),
    savedAt: bigint('saved_at', { mode: 'number' }).notNull(),
    savedBy: text('saved_by').notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.componentId, t.rev] })],
)

/** What a workspace library has published: one snapshot per component of a
 *  library canvas. A canvas is a library while it has rows here, and serves the
 *  workspace it is in at that moment (read from the canvas, not stored). Read with
 *  the canvas (server/db/publication.ts). */
export const libraryComponents = pgTable(
  'library_components',
  {
    canvasId: text('canvas_id').notNull(),
    id: text('id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    template: text('template').notNull(),
    css: text('css').notNull(),
    rawCss: text('raw_css').notNull(),
    head: jsonb('head').$type<string[]>().notNull(),
    props: jsonb('props').$type<ComponentProp[]>().notNull(),
    slots: jsonb('slots').$type<ComponentSlot[]>().notNull(),
    code: jsonb('code').$type<ComponentCode>(),
    /** nested components from other libraries: component id → library canvas id */
    nested: jsonb('nested').$type<Record<string, string>>(),
    rev: integer('rev').notNull(),
    publishedAt: bigint('published_at', { mode: 'number' }).notNull(),
    publishedBy: text('published_by').notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.id] })],
)

/** Append-only history of guideline docs: one snapshot per save, an empty
 *  markdown marks a deletion. Capped per doc at write time; read on demand
 *  (cold path — no in-memory mirror). */
export const guidelineVersions = pgTable(
  'guideline_versions',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    name: text('name').notNull(),
    markdown: text('markdown').notNull(),
    savedAt: bigint('saved_at', { mode: 'number' }).notNull(),
    savedBy: text('saved_by').notNull(),
  },
  (t) => [index('guideline_versions_doc_idx').on(t.canvasId, t.name)],
)

/** Design tokens (shared/designTokens.ts): a canvas's named design values,
 *  each a CSS custom property frames use as `var(--name)`. Small and read on
 *  every frame write; hydrated with the canvas. */
export const designTokens = pgTable(
  'design_tokens',
  {
    canvasId: text('canvas_id').notNull(),
    /** the CSS custom property name, `--color-primary` */
    name: text('name').notNull(),
    /** one of TOKEN_TYPES */
    type: text('type').notNull(),
    value: text('value').notNull(),
    /** the value under each of the canvas's token themes that overrides `value` */
    themes: jsonb('themes').$type<Record<string, string>>(),
    description: text('description'),
    /** display order within the canvas */
    order: doublePrecision('order').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.name] })],
)

/* Legacy snapshots kept for existing installations. Only canvas deletion touches them. */
export const memoryReferences = pgTable(
  'memory_references',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    frameId: text('frame_id').notNull(),
    title: text('title').notNull(),
    html: text('html').notNull(),
    width: doublePrecision('width').notNull(),
    height: doublePrecision('height').notNull(),
    pinnedBy: text('pinned_by').notNull(),
    pinnedAt: bigint('pinned_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('memory_references_canvas_idx').on(t.canvasId)],
)

/** Resolved design decisions captured from addressed feedback/comments —
 *  the distiller's raw material. */
export const decisions = pgTable(
  'decisions',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    text: text('text').notNull(),
    summary: text('summary'),
    source: text('source').notNull(),
    frameId: text('frame_id'),
    fromName: text('from_name').notNull(),
    agentName: text('agent_name'),
    at: bigint('at', { mode: 'number' }).notNull(),
    distilledAt: bigint('distilled_at', { mode: 'number' }),
  },
  (t) => [index('decisions_canvas_idx').on(t.canvasId)],
)

/** Rule edits the distiller proposed; humans accept (→ guide) or dismiss. */
export const memoryProposals = pgTable(
  'memory_proposals',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    guideName: text('guide_name').notNull(),
    guideTitle: text('guide_title'),
    rule: text('rule').notNull(),
    rationale: text('rationale').notNull(),
    /** comma-joined decision ids */
    basedOn: text('based_on').notNull(),
    at: bigint('at', { mode: 'number' }).notNull(),
    status: text('status').notNull(),
    resolvedBy: text('resolved_by'),
    resolvedAt: bigint('resolved_at', { mode: 'number' }),
  },
  (t) => [index('memory_proposals_canvas_idx').on(t.canvasId)],
)

export const activity = pgTable(
  'activity',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    actorName: text('actor_name').notNull(),
    actorKind: text('actor_kind').notNull(),
    actorColor: text('actor_color').notNull(),
    message: text('message').notNull(),
    frameId: text('frame_id'),
    at: bigint('at', { mode: 'number' }).notNull(),
  },
  /* a canvas's newest lines are read in order, never all of them (persist.readActivity) */
  (t) => [index('activity_canvas_at_idx').on(t.canvasId, t.at)],
)

/* free-tier metering: how many resident-team tasks each user has initiated */
export const residentUsage = pgTable('resident_usage', {
  userId: ownedBy('user_id').primaryKey(),
  used: integer('used').notNull().default(0),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** A user's own model subscription, connected so the Doop Agent keeps running
 *  once their free tasks are gone. Today that is ChatGPT (OAuth against
 *  auth.openai.com, refreshed here) or a plain OpenAI API key — `kind` says
 *  which, and the token columns are empty for the key path. Secrets: these
 *  rows are as sensitive as a password, and never leave the server. */
/** A person's model accounts, one per provider kind: several can be connected
 *  at once, each switched on or off, and `agent_defaults` names the one work
 *  without a pick runs on. */
export const modelAccounts = pgTable(
  'model_accounts',
  {
    userId: ownedBy('user_id'),
    /** 'chatgpt' (subscription, OAuth) | 'openai-key' | 'anthropic-key' | 'openrouter-key' | 'gemini-key' | 'deepseek-key' | 'kimi-key' | 'kimi-code' | 'mistral-key' | 'custom:<id>' */
    kind: text('kind').notNull(),
    /** off keeps the credential but takes the account out of the composer and the default */
    enabled: boolean('enabled').notNull().default(true),
    /** chatgpt: the ChatGPT account the tokens are scoped to */
    accountId: text('account_id'),
    /** display only — whose subscription this is, and which plan */
    email: text('email'),
    plan: text('plan'),
    accessToken: sealedText('access_token'),
    refreshToken: sealedText('refresh_token'),
    /** epoch ms the access token expires; refreshed ahead of this */
    expiresAt: bigint('expires_at', { mode: 'number' }),
    apiKey: sealedText('api_key'),
    /** the model tier this user picked; null = the server default */
    model: text('model'),
    /** OpenAI reasoning effort this user picked; null = the server default */
    reasoningEffort: text('reasoning_effort'),
    /** a custom provider (kind `custom:<id>`): its name, API type, base URL,
     *  models and options (shared/customProvider.ts); null on every other kind */
    custom: jsonb('custom'),
    /** a custom provider's extra request headers, as JSON; they can carry a
     *  credential, so they are sealed like the key */
    customHeaders: sealedText('custom_headers'),
    connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })],
)

/** Which connection work without a pick (comments, @mentions, automations)
 *  runs on: an account kind or 'claude-local'. A provider that is no longer
 *  connected or switched on is skipped, and the fallback order applies. */
export const agentDefaults = pgTable('agent_defaults', {
  userId: ownedBy('user_id').primaryKey(),
  provider: text('provider').notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/* The curated background library behind search_backgrounds
   (server/assets/backgrounds.ts). Bytes live in object storage under bg/<id>.webp
   and bg/<id>-t.webp; this row is everything the search ranks on. */
export const backgrounds = pgTable('backgrounds', {
  id: text('id').primaryKey(),
  /** sha1 of the uploaded source file — re-uploads of the same image are skipped */
  source: text('source').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  tone: text('tone').notNull(),
  style: text('style').notNull(),
  avgColor: text('avg_color').notNull(),
  palette: jsonb('palette').$type<string[]>().notNull(),
  tags: jsonb('tags').$type<string[]>().notNull(),
  slots: jsonb('slots').$type<string[]>().notNull(),
  textZone: text('text_zone').notNull(),
  description: text('description').notNull(),
  /** off = kept but hidden from search; new uploads without tags start off */
  enabled: boolean('enabled').notNull().default(true),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

/** A user's connection to an outside service. One row per
 *  user and provider; the token never leaves the server — API responses
 *  carry the account list and display fields only. Revocation = row
 *  deletion. Automations reference the provider, not the row, so a
 *  reconnect picks the same automations back up. */
export const integrations = pgTable(
  'integrations',
  {
    id: text('id').primaryKey(),
    userId: ownedBy('user_id'),
    /** The connection provider. */
    provider: text('provider').notNull(),
    accessToken: sealedText('access_token').notNull(),
    /** Some OAuth providers rotate this token on every refresh. */
    refreshToken: sealedText('refresh_token'),
    /** epoch ms the token expires; null = the provider said it doesn't */
    expiresAt: bigint('expires_at', { mode: 'number' }),
    /** the provider-side identity the token belongs to — display only */
    accountName: text('account_name'),
    /** what the connection unlocks: Meta ad accounts the user may pull from;
     *  empty for providers without sub-accounts */
    accounts: jsonb('accounts').$type<{ id: string; name: string }[]>().notNull(),
    /** A provider-specific API origin, if the connection overrides the default. */
    apiBase: text('api_base'),
    connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [uniqueIndex('integrations_user_provider_idx').on(t.userId, t.provider)],
)

/** A scheduled workflow: `schedule` says when, `steps` say what (see
 *  shared/automations.ts). Owned by a user; every step names a canvas the
 *  owner must be able to reach. Cold path — read by the scheduler tick and
 *  the Automations pages, no in-memory mirror. */
export const automations = pgTable(
  'automations',
  {
    id: text('id').primaryKey(),
    ownerId: ownedBy('owner_id'),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    schedule: jsonb('schedule').$type<Schedule>().notNull(),
    trigger: jsonb('trigger').$type<AutomationTrigger>().notNull().default({ type: 'schedule' }),
    approvalSince: bigint('approval_since', { mode: 'number' }).notNull().default(0),
    steps: jsonb('steps').$type<Step[]>().notNull(),
    /** when the scheduler fires it next; null while disabled or incomplete */
    nextRunAt: bigint('next_run_at', { mode: 'number' }),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('automations_owner_idx').on(t.ownerId), index('automations_next_run_idx').on(t.nextRunAt)],
)

/** One execution of an automation, kept as a slim log line. */
export const automationRuns = pgTable(
  'automation_runs',
  {
    id: text('id').primaryKey(),
    automationId: text('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    startedAt: bigint('started_at', { mode: 'number' }).notNull(),
    endedAt: bigint('ended_at', { mode: 'number' }),
    /** 'running' | 'ok' | 'failed' */
    status: text('status').notNull(),
    summary: text('summary'),
    error: text('error'),
    canvasId: text('canvas_id'),
    /** 'reconnect' when the fix is re-authorising an integration */
    failure: text('failure'),
    state: jsonb('state').$type<AutomationRunState>(),
    leaseUntil: bigint('lease_until', { mode: 'number' }).notNull().default(0),
  },
  (t) => [index('automation_runs_automation_idx').on(t.automationId)],
)

/** Approval receipts outlive the run log so pruning cannot dispatch a design twice. */
export const automationApprovals = pgTable(
  'automation_approvals',
  {
    automationId: text('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    frameId: text('frame_id').notNull(),
    approvedAt: bigint('approved_at', { mode: 'number' }).notNull(),
  },
  (t) => [uniqueIndex('automation_approvals_event_idx').on(t.automationId, t.frameId, t.approvedAt)],
)

/** Local execution preference; Claude credentials never leave the desktop. */
export const localAgentPreferences = pgTable('local_agent_preferences', {
  userId: ownedBy('user_id').primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  model: text('model').notNull().default('default'),
  /** `claude --effort`; null = the CLI's own setting */
  effort: text('effort'),
})

/** One row per account after the onboarding survey was answered or skipped. */
export const onboardingProfiles = pgTable('onboarding_profiles', {
  userId: ownedBy('user_id').primaryKey(),
  role: text('role'),
  intent: text('intent'),
  completedAt: bigint('completed_at', { mode: 'number' }).notNull(),
})

/** A CLI agent on the person's desktop (OpenCode), driven over ACP: on or
 *  off, the model its tasks run on (`default` = the CLI's own) and the model
 *  ids the CLI listed when the desktop last asked it. Its providers and
 *  logins never leave the desktop. */
export const cliAgentPreferences = pgTable(
  'cli_agent_preferences',
  {
    userId: ownedBy('user_id'),
    agent: text('agent').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    model: text('model').notNull().default('default'),
    models: jsonb('models').$type<string[]>().notNull().default([]),
  },
  (t) => [primaryKey({ columns: [t.userId, t.agent] })],
)

/** Per-user notification switches. No row means everything is on: comment
 *  email is opt-out, so the person who shared a review link hears about the
 *  feedback without first finding a setting. */
export const notificationPrefs = pgTable('notification_prefs', {
  userId: ownedBy('user_id').primaryKey(),
  commentEmails: boolean('comment_emails').notNull().default(true),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** Whether, and on whose model, images uploaded to a user's canvases get a
 *  description for agents (shared/imageDescriptions.ts). No row = `account`:
 *  the owner's connected model account, else the server tier. */
export const imageDescriptionPrefs = pgTable('image_description_prefs', {
  userId: ownedBy('user_id').primaryKey(),
  mode: text('mode').notNull().default('account'),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** Outbound webhooks: per-user endpoints told about events on the canvases
 *  that user durably has access to (owner, invited, workspace). The secret
 *  signs every delivery (HMAC), so it is stored as-is, like an integration
 *  token. Delivery health lives on the row so the settings page can show it. */
export const webhooks = pgTable(
  'webhooks',
  {
    id: text('id').primaryKey(),
    userId: ownedBy('user_id'),
    url: text('url').notNull(),
    secret: sealedText('secret').notNull(),
    /** subscribed event names (shared/webhooks.ts WEBHOOK_EVENTS) */
    events: jsonb('events').$type<string[]>().notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastStatus: integer('last_status'),
    lastAt: bigint('last_at', { mode: 'number' }),
    lastError: text('last_error'),
    /** consecutive failed deliveries; the hook pauses itself past a ceiling */
    failures: integer('failures').notNull().default(0),
    /** null = every canvas the owner can reach (made in Settings); set = only
     *  this canvas's events (every hook an agent makes over MCP) */
    canvasId: text('canvas_id'),
    /** the agent_name of the MCP agent that made it; null when a person did */
    createdByAgent: text('created_by_agent'),
  },
  (t) => [index('webhooks_user_idx').on(t.userId)],
)

/** Which image model generate_image draws with, per user. Separate from
 *  model_accounts because a server-tier user (no account row) still picks
 *  among the server-enabled image models. */
export const imagePrefs = pgTable('image_prefs', {
  userId: ownedBy('user_id').primaryKey(),
  model: text('model').notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** One app-actor installation per Linear workspace, billed to its installer. */
export const linearInstallations = pgTable('linear_installations', {
  organizationId: text('organization_id').primaryKey(),
  userId: ownedBy('user_id').unique(),
  appUserId: text('app_user_id').notNull(),
  name: text('name').notNull(),
  accessToken: sealedText('access_token').notNull(),
  refreshToken: sealedText('refresh_token').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
})

export const linearOAuthStates = pgTable('linear_oauth_states', {
  hash: text('hash').primaryKey(),
  userId: ownedBy('user_id'),
  verifier: text('verifier').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
})

/** A durable inbox and result outbox. Session IDs deduplicate Linear retries. */
export const linearSessions = pgTable(
  'linear_sessions',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    userId: ownedBy('user_id'),
    issueId: text('issue_id'),
    title: text('title').notNull(),
    prompt: text('prompt').notNull(),
    status: text('status').notNull().default('pending'),
    canvasId: text('canvas_id'),
    taskId: text('task_id'),
    error: text('error'),
    ackId: text('ack_id').notNull(),
    resultId: text('result_id').notNull(),
    nextAttemptAt: bigint('next_attempt_at', { mode: 'number' }).notNull().default(0),
    linked: boolean('linked').notNull().default(false),
    acknowledged: boolean('acknowledged').notNull().default(false),
    reported: boolean('reported').notNull().default(false),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('linear_sessions_status_idx').on(t.status), index('linear_sessions_user_idx').on(t.userId)],
)

/** One bot installation per Slack workspace, billed to its Doop installer. */
export const slackInstallations = pgTable('slack_installations', {
  teamId: text('team_id').primaryKey(),
  userId: ownedBy('user_id').unique(),
  botUserId: text('bot_user_id').notNull(),
  name: text('name').notNull(),
  botToken: sealedText('bot_token').notNull(),
  connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
})

export const slackOAuthStates = pgTable('slack_oauth_states', {
  hash: text('hash').primaryKey(),
  userId: ownedBy('user_id'),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
})

/** A durable inbox and result outbox, one row per Slack mention or slash
 *  command. Slack's event_id / trigger_id is the row id, so a redelivery
 *  never starts a second run. */
export const slackSessions = pgTable(
  'slack_sessions',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    userId: ownedBy('user_id'),
    channelId: text('channel_id').notNull(),
    /** the thread Doop answers in; a slash command has none until Doop posts */
    threadTs: text('thread_ts'),
    requesterId: text('requester_id').notNull(),
    /** slash commands only: Slack's response_url fallback when the bot is not in the channel */
    responseUrl: text('response_url'),
    title: text('title').notNull(),
    prompt: text('prompt').notNull(),
    status: text('status').notNull().default('pending'),
    canvasId: text('canvas_id'),
    taskId: text('task_id'),
    /** a follow-up mention in a thread Doop already designed for: reuse that canvas */
    followUp: boolean('follow_up').notNull().default(false),
    error: text('error'),
    /** ts of the "Doop is on it" message, updated in place with the canvas link */
    ackTs: text('ack_ts'),
    nextAttemptAt: bigint('next_attempt_at', { mode: 'number' }).notNull().default(0),
    acknowledged: boolean('acknowledged').notNull().default(false),
    linked: boolean('linked').notNull().default(false),
    reported: boolean('reported').notNull().default(false),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    index('slack_sessions_status_idx').on(t.status),
    index('slack_sessions_thread_idx').on(t.teamId, t.channelId, t.threadTs),
    index('slack_sessions_user_idx').on(t.userId),
  ],
)

/** Agents' own reports about Doop: problems (report_issue, kind 'issue') and
 *  ideas or praise (share_feedback, kind 'feedback'). Read by instance admins,
 *  not shown on any canvas. */
export const agentFeedback = pgTable(
  'agent_feedback',
  {
    id: text('id').primaryKey(),
    at: bigint('at', { mode: 'number' }).notNull(),
    kind: text('kind').notNull(),
    source: text('source').notNull(),
    category: text('category').notNull(),
    message: text('message').notNull(),
    tool: text('tool'),
    agentName: text('agent_name'),
    client: text('client'),
    canvasId: text('canvas_id'),
    /** cleared with the account: the report stays */
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
  },
  (t) => [index('agent_feedback_at_idx').on(t.at), index('agent_feedback_user_idx').on(t.userId)],
)

/** The instance's sign-in policy (shared/instanceSettings.ts): one row, id
 *  'instance', written by admins in Admin → Sign-in and read into memory at
 *  boot. Absent row = the defaults. */
export const instanceSettings = pgTable('instance_settings', {
  id: text('id').primaryKey(),
  emailPasswordSignup: boolean('email_password_signup').notNull().default(true),
  ssoAutoRedirect: boolean('sso_auto_redirect').notNull().default(false),
  defaultWorkspaceId: text('default_workspace_id'),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  updatedBy: text('updated_by'),
})

export const safetyTerms = pgTable('safety_terms', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  version: text('version').notNull(),
  acceptedAt: bigint('accepted_at', { mode: 'number' }).notNull(),
})

export const userBlocks = pgTable(
  'user_blocks',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    blockedId: text('blocked_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.blockedId] }), index('user_blocks_blocked_idx').on(t.blockedId)],
)

export const safetyReports = pgTable(
  'safety_reports',
  {
    id: text('id').primaryKey(),
    reporterId: text('reporter_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    subjectId: text('subject_id').references(() => user.id, { onDelete: 'set null' }),
    canvasId: text('canvas_id').notNull(),
    kind: text('kind').$type<ReportKind>().notNull(),
    targetId: text('target_id'),
    reason: text('reason').notNull(),
    details: text('details').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    resolvedAt: bigint('resolved_at', { mode: 'number' }),
    resolvedBy: text('resolved_by').references(() => user.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('safety_reports_queue_idx').on(t.resolvedAt, t.createdAt),
    index('safety_reports_author_idx').on(t.reporterId, t.createdAt),
  ],
)
