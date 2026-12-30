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

/** Never filter by secret value. With encryption enabled, fresh IVs make equal plaintexts compare differently. */
const sealedText = customType<{ data: string; driverData: string }>({
  dataType: () => 'text',
  toDriver: (value) => seal(value),
  fromDriver: (value) => open(value),
})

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

/** Push-to-start tokens can start a Live Activity while the app is closed. Treat them as delivery secrets. */
export const liveActivityStarters = pgTable('live_activity_starters', {
  token: text('token').primaryKey(),
  userId: ownedBy('user_id'),
  environment: text('environment').notNull(),
  /** the server origin string the app uses, echoed into the activity's attributes */
  origin: text('origin').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
})

/** Frames and components can be written out of order, so neither has a foreign key to canvases. */
export const canvases = pgTable(
  'canvases',
  {
    pages: jsonb('pages').$type<CanvasPageInfo[]>(),
    guides: jsonb('guides').$type<CanvasGuide[]>(),
    printColors: jsonb('print_colors').$type<PrintColor[]>(),
    /** Preserve display order. Null means no themes. */
    tokenThemes: jsonb('token_themes').$type<string[]>(),
    decisionCaptureEnabled: boolean('decision_capture_enabled').notNull().default(true),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    ownerId: text('owner_id'),
    /** Null disables link access. Workspace policy can override a saved grant. */
    linkAccess: text('link_access'),
    /** Publishing allows previews and copies without granting access to the original canvas. */
    publishedAt: bigint('published_at', { mode: 'number' }),
    description: text('description'),
    category: text('category'),
    copyCount: integer('copy_count').notNull().default(0),
    /** Null means personal. Folder permissions can restrict access within a workspace. */
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    /** Null places a workspace canvas at the top level. */
    folderId: text('folder_id').references(() => folders.id, { onDelete: 'set null' }),
    /** Null selects Postgres. For 'actor', the actor owns the content and Postgres still tracks frame metadata. */
    frameStore: text('frame_store'),
    /** A fresh token on each access change until the actor confirms it closed its sockets. */
    pendingActorRevoke: text('pending_actor_revoke'),
    /** Retained for earlier servers. New writes use frame_store. */
    contentStore: text('content_store'),
    thumbnailFrameId: text('thumbnail_frame_id'),
    /** Null means the preview has yet to be chosen. An empty string means no suitable frame was found. */
    previewFrameId: text('preview_frame_id'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  /* Leave updated_at unindexed so frequent saves remain eligible for PostgreSQL HOT updates. */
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

/* A socket can outlive a server restart. Revoke it by user and canvas without retaining the ticket or URL. */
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

/** A missing row means the flag is off. */
export const featureFlags = pgTable(
  'feature_flags',
  {
    flag: text('flag').notNull(),
    userId: ownedBy('user_id'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.flag, t.userId] })],
)

/** Keep the deletion pending across restarts until the actor confirms cleanup. */
export const actorCleanups = pgTable('actor_cleanups', {
  canvasId: text('canvas_id').primaryKey(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

/** Pending changes from earlier actor implementations. Kept for rolling upgrades. */
export const actorContentOutbox = pgTable(
  'actor_content_outbox',
  {
    canvasId: text('canvas_id').notNull(),
    kind: text('kind').notNull(),
    /** the component's id, the token's name, 'tokenThemes' */
    key: text('key').notNull(),
    value: jsonb('value'),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.canvasId, table.kind, table.key] })],
)

export const workspaces = pgTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  ownerId: text('owner_id').notNull(),
  /** Purchased seats are a floor. Bill for the member count if it is higher. */
  seatsBought: integer('seats_bought').notNull().default(1),
  /** 'admins' restricts publishing to owners and admins. Otherwise library editors may publish. */
  libraryPublish: text('library_publish'),
  /** 'off' blocks both share links and gallery listings across the workspace. */
  linkSharing: text('link_sharing'),
  /** Null uses the default statuses. */
  frameStatuses: jsonb('frame_statuses').$type<FrameStatus[]>(),
  /**
   * 'approvers' limits approval to the workspace owner, admins and folder approvers. Otherwise editors may
   * approve.
   */
  approvals: text('approvals'),
  /** 'off' prevents members from creating personal canvases. */
  personalCanvases: text('personal_canvases'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

export const stripeCustomers = pgTable('stripe_customers', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  stripeId: text('stripe_id').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

/** Retain Stripe's last reported state even after a subscription ends. */
export const stripeSubscriptions = pgTable('stripe_subscriptions', {
  id: text('id').primaryKey(),
  /** Raw Stripe status, before mapping to a workspace status. */
  status: text('status').notNull(),
  /** Null for an unrecognized Stripe price. */
  interval: text('interval'),
  quantity: integer('quantity').notNull(),
  currentPeriodEnd: bigint('current_period_end', { mode: 'number' }),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
})

/** A workspace can have multiple plans on record. With billing disabled, no plan row is required. */
export const workspaceSubscriptions = pgTable(
  'workspace_subscriptions',
  {
    id: text('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    plan: text('plan').notNull(),
    /** Null for manually granted plans. */
    stripeSubscriptionId: text('stripe_subscription_id').references(() => stripeSubscriptions.id),
    grantedBy: text('granted_by'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [uniqueIndex('workspace_subscriptions_stripe_idx').on(table.workspaceId, table.stripeSubscriptionId)],
)

/** The workspace owner counts as a member for billing. */
export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    role: text('role').notNull(),
    addedBy: text('added_by').notNull(),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] }), index('workspace_members_user_idx').on(t.userId)],
)

/** Pending invitations consume no seat until accepted. */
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

/** Direct invitations only. Workspace and link access are resolved separately. */
export const canvasMembers = pgTable(
  'canvas_members',
  {
    canvasId: text('canvas_id').notNull(),
    userId: text('user_id').notNull(),
    /** Null grants edit access. */
    role: text('role'),
    addedBy: text('added_by').notNull(),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.userId] })],
)

/** Subfolders inherit access and grants from their top-level folder. */
export const folders = pgTable(
  'folders',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Null means top level. */
    parentId: text('parent_id'),
    name: text('name').notNull(),
    /** On a top-level folder, null grants workspace members edit access. */
    access: text('access'),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('folders_workspace_idx').on(t.workspaceId)],
)

/** Top-level folder grants can target a user or a group. */
export const folderGrants = pgTable(
  'folder_grants',
  {
    folderId: text('folder_id')
      .notNull()
      .references(() => folders.id, { onDelete: 'cascade' }),
    principalType: text('principal_type').notNull(),
    principalId: text('principal_id').notNull(),
    role: text('role').notNull(),
    addedBy: text('added_by').notNull(),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.folderId, t.principalType, t.principalId] })],
)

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
    /** Null for user-created frames. */
    demo: boolean('demo'),
    hidden: boolean('hidden'),
    locked: boolean('locked'),
    /** Null falls back to creation order. */
    z: doublePrecision('z'),
    /** Clockwise degrees about the center. Null means zero. */
    rotation: doublePrecision('rotation'),
    approval: jsonb('approval').$type<FrameApproval>(),
    /** Trust the outline and component_refs only when outline_at matches updated_at. */
    outlineAt: bigint('outline_at', { mode: 'number' }),
    htmlLength: integer('html_length'),
    colors: jsonb('colors').$type<string[]>(),
    fonts: jsonb('fonts').$type<string[]>(),
    syncMarker: text('sync_marker'),
    /** An empty string means no import. Null means the source must be read from HTML. */
    importedFrom: text('imported_from'),
  },
  (t) => [index('frames_canvas_idx').on(t.canvasId)],
)

/** Count direct placements in the frame. Nested dependencies come from component definitions. */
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

/** Snapshots describe the design before a burst of edits. Attribution belongs to that earlier state. */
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
    /** Null when the previous author's kind is unknown. */
    savedByKind: text('saved_by_kind'),
  },
  (t) => [index('frame_versions_frame_idx').on(t.frameId), index('frame_versions_canvas_idx').on(t.canvasId)],
)

/** Write-only access to one canvas through /ingest. Only the public key ID belongs in synced frame HTML. */
export const syncKeys = pgTable(
  'sync_keys',
  {
    id: text('id').primaryKey(),
    secret: text('secret').notNull(),
    canvasId: text('canvas_id')
      .notNull()
      .references(() => canvases.id, { onDelete: 'cascade' }),
    /** Also used as the actor name for synced frames. */
    name: text('name').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastUsedAt: bigint('last_used_at', { mode: 'number' }),
  },
  (t) => [index('sync_keys_canvas_idx').on(t.canvasId), index('sync_keys_secret_idx').on(t.secret)],
)

export const storybookSources = pgTable(
  'storybook_sources',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    url: text('url').notNull(),
    components: jsonb('components').$type<StorybookSourceComponent[]>().notNull(),
    /** Sync may update only tokens created by this source. */
    tokens: jsonb('tokens').$type<string[]>().notNull(),
    lastResult: jsonb('last_result').$type<StorybookRunResult | null>(),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    syncedAt: bigint('synced_at', { mode: 'number' }),
  },
  (t) => [uniqueIndex('storybook_sources_canvas_url_idx').on(t.canvasId, t.url)],
)

/** Replace hotspots on each capture so removed links disappear. */
export const syncLinks = pgTable(
  'sync_links',
  {
    keyId: text('key_id')
      .notNull()
      .references(() => syncKeys.id, { onDelete: 'cascade' }),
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

/** Count actual navigations separately from declared links. */
export const syncEdges = pgTable(
  'sync_edges',
  {
    keyId: text('key_id')
      .notNull()
      .references(() => syncKeys.id, { onDelete: 'cascade' }),
    fromPage: text('from_page').notNull(),
    toPage: text('to_page').notNull(),
    count: integer('count').notNull().default(0),
    lastAt: bigint('last_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.fromPage, t.toPage] })],
)

/** MCP keys act as their owner and require the same access checks as OAuth. Show the secret only at creation. */
export const agentKeys = pgTable(
  'agent_keys',
  {
    id: text('id').primaryKey(),
    /** Store only the SHA-256 digest of the secret. */
    secretHash: text('secret_hash').notNull(),
    userId: ownedBy('user_id'),
    name: text('name').notNull(),
    start: text('start').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastUsedAt: bigint('last_used_at', { mode: 'number' }),
  },
  (t) => [index('agent_keys_user_idx').on(t.userId), uniqueIndex('agent_keys_hash_idx').on(t.secretHash)],
)

/** Keep installation tokens and personal access tokens out of GitHub import responses. */
export const githubConnections = pgTable(
  'github_connections',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id')
      .notNull()
      .references(() => canvases.id, { onDelete: 'cascade' }),
    /** "owner/name" */
    repo: text('repo').notNull(),
    branch: text('branch').notNull(),
    token: sealedText('token'),
    installationId: text('installation_id'),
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
    /** Distinguishes outside agents that share a name. */
    agentKey: text('agent_key'),
    owner: text('owner'),
    color: text('color').notNull(),
    status: text('status').notNull(),
    startedAt: bigint('started_at', { mode: 'number' }).notNull(),
    /** Null on the first step. Later steps inherit the start time of the run. */
    runStartedAt: bigint('run_started_at', { mode: 'number' }),
    endedAt: bigint('ended_at', { mode: 'number' }),
    auto: boolean('auto').notNull().default(false),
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
    /** Use the account that queued the card to select model credentials. */
    queuedByUserId: text('queued_by_user_id'),
    /** Null for prompt cards. */
    kind: text('kind'),
    /** Structured card payloads must never include secrets. */
    payload: text('payload'),
    /** JSON CardScope: the frame/element the prompt was scoped to when queued */
    scope: text('scope'),
    /** comma-joined ids of the frames edited while the task was open, most recent last */
    frameIds: text('frame_ids'),
    /** JSON RunnerPick: the connection and model the composer picked for a card */
    runner: text('runner'),
    reply: text('reply'),
    ranOn: text('ran_on'),
  },
  (t) => [
    index('tasks_canvas_idx').on(t.canvasId, t.startedAt),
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
    /** A name cannot distinguish a resident from an outside agent. Legacy claims may have no flag. */
    claimedByResident: boolean('claimed_by_resident'),
    completedAt: bigint('completed_at', { mode: 'number' }),
    failedAt: bigint('failed_at', { mode: 'number' }),
    failureReason: text('failure_reason'),
    /** Preserve the task's runner selection at the time of feedback. */
    runner: text('runner'),
    reply: text('reply'),
    ranOn: text('ran_on'),
  },
  (t) => [index('feedback_canvas_idx').on(t.canvasId, t.at)],
)

export const comments = pgTable(
  'comments',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    /*
     * Element anchors use elementId. Frame points use design coordinates and page points use world coordinates.
     * Keep selector for legacy anchors awaiting conversion.
     */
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

/** canvas_id records provenance. References from other canvases can keep the asset alive. */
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
    description: text('description'),
    describedAt: bigint('described_at', { mode: 'number' }),
    describedBy: text('described_by'),
    describeAttempts: integer('describe_attempts').notNull().default(0),
    /** Choose the payer before the first attempt. Null uses server credentials. */
    describePayerId: text('describe_payer_id'),
    describeProvider: text('describe_provider'),
    /** A skip reason rules out further attempts. */
    describeSkipped: text('describe_skipped'),
  },
  (t) => [index('assets_canvas_idx').on(t.canvasId)],
)

/** Recompute references from the frame so garbage collection need not scan every document. */
export const assetRefs = pgTable(
  'asset_refs',
  {
    assetId: text('asset_id').notNull(),
    frameId: text('frame_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.assetId, t.frameId] }), index('asset_refs_frame_idx').on(t.frameId)],
)

/** A null workspace ID selects the owner's personal library. Removing a font leaves existing asset URLs intact. */
export const fonts = pgTable(
  'fonts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id'),
    family: text('family').notNull(),
    /** a CSS font-weight: '400', or '100 900' for a variable font */
    weight: text('weight').notNull(),
    style: text('style').notNull(),
    /** CSS font format for @font-face, which may differ from the file extension. */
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

/** Derive the foreign key from workspace scopes so deleting a workspace cascades. Personal scopes yield null. */
const workspaceOfScope = () =>
  text('workspace_id')
    .generatedAlwaysAs(sql`case when scope like 'ws:%' then substr(scope, 4) end`)
    .references(() => workspaces.id, { onDelete: 'cascade' })

/** Handles are scoped to a workspace (ws:<id>) or person (user:<id>). */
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

/** Null fields inherit the built-in agent's values. */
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

export const guidelines = pgTable(
  'guidelines',
  {
    canvasId: text('canvas_id').notNull(),
    name: text('name').notNull(),
    markdown: text('markdown').notNull(),
    /* Null displays the slug. */
    title: text('title'),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
    /* Legacy coordinates for style guides. */
    x: doublePrecision('x'),
    y: doublePrecision('y'),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.name] })],
)

/** Canvas copies preserve component IDs so existing instance markers still resolve. An actor canvas's rows have no
 *  content (template, CSS, head, props, slots, code), which only its actor keeps. */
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
    /** Soft deletion keeps the definition available for rendering and restoration. */
    status: text('status').$type<'active' | 'deleted'>().notNull().default('active'),
    deletedAt: bigint('deleted_at', { mode: 'number' }),
    deletedBy: text('deleted_by'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.id] })],
)

/** Immutable snapshots let stale edits merge against the revision the editor saw. */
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

/** A library serves its canvas's current workspace, which can change after publication. */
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

/** Empty markdown records a deletion. */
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

export const designTokens = pgTable(
  'design_tokens',
  {
    canvasId: text('canvas_id').notNull(),
    /** the CSS custom property name, `--color-primary` */
    name: text('name').notNull(),
    type: text('type').notNull(),
    value: text('value').notNull(),
    /** Values by theme override the base value. */
    themes: jsonb('themes').$type<Record<string, string>>(),
    description: text('description'),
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
  (t) => [index('activity_canvas_at_idx').on(t.canvasId, t.at)],
)

export const residentUsage = pgTable('resident_usage', {
  userId: ownedBy('user_id').primaryKey(),
  used: integer('used').notNull().default(0),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** Never expose model account credentials in API responses. */
export const modelAccounts = pgTable(
  'model_accounts',
  {
    userId: ownedBy('user_id'),
    kind: text('kind').notNull(),
    /** Disabling an account preserves its credentials but excludes it from selection. */
    enabled: boolean('enabled').notNull().default(true),
    /** Scopes OAuth tokens to a ChatGPT account. */
    accountId: text('account_id'),
    email: text('email'),
    plan: text('plan'),
    accessToken: sealedText('access_token'),
    refreshToken: sealedText('refresh_token'),
    expiresAt: bigint('expires_at', { mode: 'number' }),
    apiKey: sealedText('api_key'),
    /** Null uses the default model. */
    model: text('model'),
    /** Null uses the default reasoning effort. */
    reasoningEffort: text('reasoning_effort'),
    /** Only custom accounts have provider configuration. */
    custom: jsonb('custom'),
    /** Store headers separately because they can contain credentials. */
    customHeaders: sealedText('custom_headers'),
    connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })],
)

/** Fall back if the preferred provider is disabled or disconnected. */
export const agentDefaults = pgTable('agent_defaults', {
  userId: ownedBy('user_id').primaryKey(),
  provider: text('provider').notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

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

/** Automations refer to the provider so they survive reconnection. Keep tokens out of API responses. */
export const integrations = pgTable(
  'integrations',
  {
    id: text('id').primaryKey(),
    userId: ownedBy('user_id'),
    provider: text('provider').notNull(),
    accessToken: sealedText('access_token').notNull(),
    /** Some OAuth providers rotate this token on every refresh. */
    refreshToken: sealedText('refresh_token'),
    /** epoch ms the token expires; null = the provider said it doesn't */
    expiresAt: bigint('expires_at', { mode: 'number' }),
    /** the provider-side identity the token belongs to — display only */
    accountName: text('account_name'),
    /** Empty for providers without sub-accounts. */
    accounts: jsonb('accounts').$type<{ id: string; name: string }[]>().notNull(),
    apiBase: text('api_base'),
    connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [uniqueIndex('integrations_user_provider_idx').on(t.userId, t.provider)],
)

/** The owner needs access to each canvas a step targets. */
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

export const automationRuns = pgTable(
  'automation_runs',
  {
    id: text('id').primaryKey(),
    automationId: text('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    startedAt: bigint('started_at', { mode: 'number' }).notNull(),
    endedAt: bigint('ended_at', { mode: 'number' }),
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

/** Keep Claude credentials on the desktop. */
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

/** A model of 'default' defers to the desktop CLI. Provider credentials stay on the desktop. */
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

/** Without a preferences row, notifications default to on. */
export const notificationPrefs = pgTable('notification_prefs', {
  userId: ownedBy('user_id').primaryKey(),
  commentEmails: boolean('comment_emails').notNull().default(true),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** A missing row uses account mode, with the server tier as fallback. */
export const imageDescriptionPrefs = pgTable('image_description_prefs', {
  userId: ownedBy('user_id').primaryKey(),
  mode: text('mode').notNull().default('account'),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** A share link alone never qualifies a canvas for webhook delivery. */
export const webhooks = pgTable(
  'webhooks',
  {
    id: text('id').primaryKey(),
    userId: ownedBy('user_id'),
    url: text('url').notNull(),
    /** Signing deliveries requires the original secret. */
    secret: sealedText('secret').notNull(),
    events: jsonb('events').$type<string[]>().notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastStatus: integer('last_status'),
    lastAt: bigint('last_at', { mode: 'number' }),
    lastError: text('last_error'),
    /** Consecutive failures can pause delivery. */
    failures: integer('failures').notNull().default(0),
    /** Null covers all eligible canvases. A canvas ID narrows delivery to that canvas. */
    canvasId: text('canvas_id'),
    /** the agent_name of the MCP agent that made it; null when a person did */
    createdByAgent: text('created_by_agent'),
  },
  (t) => [index('webhooks_user_idx').on(t.userId)],
)

/** Users can select an image model even without a model account. */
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

/** Use the event or trigger ID to deduplicate Slack retries. */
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

/** Feedback is visible to instance admins and never appears on a canvas. */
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
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
  },
  (t) => [index('agent_feedback_at_idx').on(t.at), index('agent_feedback_user_idx').on(t.userId)],
)

/** A missing row uses the default sign-in policy. */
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
