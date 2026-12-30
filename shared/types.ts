import type { ViewMode, ViewRequest } from './frameViews.ts'
import type { PrintColor } from './printColors.ts'
import type { AgentBrand } from './agentBrand.ts'
import type { BillingInterval, WorkspaceStatus } from './billing.ts'
import type { CanvasRole, LinkAccess } from './canvasRole.ts'
import type { ApprovalPolicy, PersonalCanvasPolicy } from './folders.ts'
import type { ComponentDef, WireComponentDef } from './components.ts'
import type { AgentRole } from './agents.ts'
import type { DesignToken } from './designTokens.ts'
import type { RunnerPick } from './agentRunner.ts'
import type { FrameStatus, FrameStatusCategory } from './frameStatuses.ts'

export interface Frame {
  id: string
  canvasId: string
  /** Legacy frames without a page ID belong to the first page. */
  pageId?: string
  name: string
  x: number
  y: number
  width: number
  height: number
  html: string
  createdAt: number
  updatedAt: number
  updatedBy: string
  /** Agents must ignore demo frames when inferring the user's design style. */
  demo?: boolean
  hidden?: boolean
  locked?: boolean
  /** Back to front within a page. Defaults to creation time. */
  z?: number
  /** Clockwise degrees about the center. Position and size describe the unrotated frame. */
  rotation?: number
  /** Null or absent selects the first draft status. */
  approval?: FrameApproval | null
  /** Component edits can change HTML without advancing `updatedAt`. Break ties with the higher `rendered` value. */
  rendered?: number
}

export interface FrameApproval {
  /** Compatibility status for clients that predate workspace statuses. */
  status: 'ready_for_dev' | 'needs_review' | 'draft'
  /** Absent on legacy records and when a design edit reopens a sign-off. */
  statusId?: string
  category?: FrameStatusCategory
  /** The attribution still belongs to the original sign-off. */
  reopened?: boolean
  approvedBy: string
  approvedByUserId: string
  approvedAt: number
  /** The frame revision the person saw when they set the status. */
  approvedFrameUpdatedAt: number
  /** Agent acting on the approver's behalf. */
  approvedVia?: string
}

/** The state and author immediately before a burst of edits. */
export interface FrameVersionInfo {
  id: string
  frameId: string
  canvasId: string
  width: number
  height: number
  savedBy: string
  savedByKind?: ActorKind
  savedAt: number
  htmlBytes: number
}

export interface FrameVersion extends FrameVersionInfo {
  html: string
}

export interface CanvasMeta {
  id: string
  name: string
  /** Legacy canvases can be unclaimed. */
  ownerId?: string
  /** True for non-owners, including those with access through a workspace. */
  shared?: boolean
  workspaceId?: string
  folderId?: string
  createdAt: number
  updatedAt: number
  /** Required by the iOS decoder. */
  frameCount: number
  previewFrameId?: string
  /** Show a wide banner in full on the dashboard. */
  fitPreview?: boolean
  /** Most recently active first. */
  agents?: { name: string; owner?: string; lastAt?: number }[]
  /** Owner first, followed by invitees. */
  people?: { id: string; name: string; image?: string }[]
}

/** Size preview tiles using the same height cap as the renderer. */
export const PREVIEW_MAX_HEIGHT = 1200

export const COMMUNITY_CATEGORIES = ['website', 'app', 'dashboard', 'mobile', 'marketing', 'other'] as const
export type CommunityCategory = (typeof COMMUNITY_CATEGORIES)[number]
export const MAX_LISTING_DESCRIPTION = 280

export function isCommunityCategory(value: unknown): value is CommunityCategory {
  return typeof value === 'string' && (COMMUNITY_CATEGORIES as readonly string[]).includes(value)
}

/** Public listings expose frame metadata for previews. Keep frame HTML private. */
export interface CommunityItem {
  id: string
  name: string
  description?: string
  category: CommunityCategory
  authorName: string
  publishedAt: number
  updatedAt: number
  copyCount: number
  frames: { id: string; name: string; width: number; height: number }[]
}

export interface CanvasPageInfo {
  id: string
  name: string
  /** The Figma page whose coordinates this page uses across import requests. */
  figmaSource?: { fileKey: string; pageId: string }
  /** Page list saves must preserve the flow start and background. Each has its own update. */
  startFrameId?: string
  background?: string
}

/** World pixels on one page. Vertical guides use x and horizontal guides use y. */
export interface CanvasGuide {
  id: string
  pageId: string
  axis: 'v' | 'h'
  at: number
}

export interface Canvas {
  id: string
  name: string
  ownerId?: string
  /** An actor stores the content while Postgres tracks frame metadata. Unset means Postgres stores both. */
  frameStore?: 'actor'
  /** An explicit choice overrides automatic preview selection. */
  thumbnailFrameId?: string
  /** An empty string means no suitable frame. Unset means the server has yet to choose. */
  previewFrameId?: string
  /** Defaults to no link access. Workspace policy can override a saved grant. */
  linkAccess?: LinkAccess
  /** Viewer-specific role. Never persist it on the canvas. */
  role?: CanvasRole
  /** Approval permission can differ from edit permission. Resolve it per viewer. */
  approver?: boolean
  /** Default page for links to a library canvas that omit a page. */
  landingPageId?: string
  /** Keep agent instructions private. Send empty briefs to clients. */
  team?: AgentRole[]
  /** Defaults apply when omitted. Custom statuses belong to the workspace. */
  frameStatuses?: FrameStatus[]
  /** Direct invites exclude the owner. */
  memberIds?: string[]
  /** Invited users missing from this map have edit access. */
  memberRoles?: Record<string, Exclude<CanvasRole, 'edit'>>
  components?: ComponentDef[]
  /** Unset means personal. Folder permissions can restrict access within a workspace. */
  workspaceId?: string
  /** Members can edit top-level canvases when no folder is set. */
  folderId?: string
  /** Publishing grants previews and copies without changing access to the original. */
  publishedAt?: number
  description?: string
  category?: CommunityCategory
  copyCount?: number
  createdAt: number
  updatedAt: number
  frames: Frame[]
  pages?: CanvasPageInfo[]
  guides?: CanvasGuide[]
  printColors?: PrintColor[]
  guidelines?: GuidelineDoc[]
  /** All sources of new Memory decisions are enabled unless explicitly switched off. */
  decisionCaptureEnabled?: boolean
  tokens?: DesignToken[]
  /** Preserve the user's theme order. */
  tokenThemes?: string[]
}

const WORKSPACE_ROLES = ['owner', 'admin', 'member'] as const
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number]

export function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return typeof value === 'string' && (WORKSPACE_ROLES as readonly string[]).includes(value)
}

/** Publishing still requires edit access when the policy is 'everyone'. */
export const LIBRARY_PUBLISH_POLICIES = ['everyone', 'admins'] as const
export type LibraryPublishPolicy = (typeof LIBRARY_PUBLISH_POLICIES)[number]

/** 'off' blocks both public links and Community listings. */
export const LINK_SHARING_POLICIES = ['allowed', 'off'] as const
export type LinkSharingPolicy = (typeof LINK_SHARING_POLICIES)[number]

export interface WorkspaceSummary {
  id: string
  name: string
  ownerId: string
  /** The viewer's role. */
  role: WorkspaceRole
  status: WorkspaceStatus
  /** Controls whether the workspace can grow. A lapsed subscription leaves existing canvases accessible. */
  active: boolean
  plan: 'team' | null
  interval: BillingInterval | null
  /** Seats currently billed. */
  seats: number
  /** Purchased seats are a minimum. Additional members increase the bill. */
  seatsBought: number
  memberCount: number
  canvasCount: number
  /** Epoch milliseconds. Also the end date if cancellation is scheduled. */
  currentPeriodEnd?: number
  cancelAtPeriodEnd: boolean
  libraryPublish: LibraryPublishPolicy
  linkSharing: LinkSharingPolicy
  frameStatuses: FrameStatus[]
  frameStatusesCustom: boolean
  approvals: ApprovalPolicy
  personalCanvases: PersonalCanvasPolicy
  createdAt: number
  updatedAt: number
}

export interface WorkspaceMember {
  userId: string
  name: string
  email: string
  image?: string
  role: WorkspaceRole
  addedAt: number
}

/** Pending invitation for someone without an account. */
export interface WorkspaceInvite {
  id: string
  email: string
  role: WorkspaceRole
  invitedByName: string
  createdAt: number
}

export interface WorkspaceDetail extends WorkspaceSummary {
  members: WorkspaceMember[]
  /** Only the owner and admins see invitations. */
  invites: WorkspaceInvite[]
  billing: {
    enabled: boolean
    portal: boolean
  }
}

export interface DesignDecision {
  id: string
  text: string
  summary?: string
  source: 'feedback' | 'comment' | 'chat'
  frameId?: string
  from: string
  agentName?: string
  at: number
  /** A decision can be processed without yielding a proposal. */
  distilledAt?: number
}

/** A proposal changes a guide only after human approval. */
export interface MemoryProposal {
  id: string
  guideName: string
  /** Used when creating a guide. */
  guideTitle?: string
  /** Markdown to append. */
  rule: string
  rationale: string
  /** Source decision IDs. */
  basedOn: string[]
  at: number
  status: 'pending' | 'accepted' | 'dismissed'
  resolvedBy?: string
  resolvedAt?: number
}

export interface GuidelineDoc {
  /** Slug unique within the canvas. */
  name: string
  title?: string
  markdown: string
  updatedAt: number
  updatedBy: string
  /** Legacy canvas coordinates retained in saved guides. */
  x?: number
  y?: number
}

export type ActorKind = 'user' | 'agent'

export interface Actor {
  name: string
  kind: ActorKind
  color: string
  clientId?: string
  /** Identifies the writing tab because tabs share a clientId. */
  tab?: string
  /** Display name of the account that authorized the agent. */
  owner?: string
  brand?: AgentBrand
  /** Outside agents can share a name. Use the name as identity only when the key is absent. */
  agentKey?: string
}

export interface Presence {
  clientId: string
  /** Authenticated identity for people, shared across their connections. */
  userId?: string
  name: string
  image?: string
  color: string
  kind: ActorKind
  cursor?: { x: number; y: number }
  viewport?: PeerViewport
  activeFrameId?: string | null
  status?: string
  owner?: string
  brand?: AgentBrand
  /** Falls back to the agent's name. */
  agentKey?: string
}

/**
 * A status change closes the previous status task. Cards identified by `queuedBy` stay open across status
 * changes.
 */
export interface AgentTask {
  id: string
  /** Empty while a queued card waits for an agent. */
  agentName: string
  /** Distinguishes outside agents with the same name. */
  agentKey?: string
  owner?: string
  color: string
  status: string
  startedAt: number
  endedAt?: number
  /** Inferred from frame edits without an explicit agent status. */
  auto?: boolean
  progress?: { done: number; total: number }
  /** Carry the original start across status changes so the Live Activity timer stays continuous. */
  runStartedAt?: number
  /** Edited frames, most recent last. */
  frameIds?: string[]
  queuedBy?: string
  /** Use the account that queued the card to select model credentials. */
  queuedByUserId?: string
  claimedAt?: number
  /** Failed cards wait for an explicit retry. */
  failedAt?: number
  failureReason?: string
  reply?: string
  ranOn?: string
  /** Ordered role IDs. Absent on status tasks and older cards. */
  pipeline?: string[]
  /** IDs of reference frames uploaded with the prompt. */
  attachments?: string[]
  /** Index of the queued or running pipeline stage. */
  stage?: number
  /** The frames or elements selected when this card was queued. */
  scope?: CardScope
  /** Absent on prompt cards. */
  kind?: RepoCardKind
  payload?: RepoCardPayload
  /** Falls back to the requester's default runner. */
  runner?: RunnerPick
}

export interface CardTarget {
  frameId: string
  /** Omit to target the whole frame. */
  selector?: string
}

/** The primary target stays at the top level for saved cards and older clients. */
export interface CardScope extends CardTarget {
  additionalTargets?: CardTarget[]
}

export type RepoCardKind = 'sketch' | 'design-system'

export interface RepoScreenRef {
  kind: 'page' | 'story' | 'component' | 'static'
  route: string
  sourcePath: string
  title: string
  source: 'static' | 'placeholder'
}

/** Look up the connection at execution time. Never queue credentials with a card. */
export interface RepoCardPayload {
  connectionId: string
  repo: string
  /** Groups all cards queued by one import. */
  importId: string
  /** Omitted on design-system cards. */
  screen?: RepoScreenRef
  /** Reserved for the requester's MCP agent. Resident agents must skip these cards. */
  outside?: true
}

export type GithubImportRunner =
  | { kind: 'doop' }
  | { kind: 'plan'; online: boolean }
  | { kind: 'agent'; client?: string }

export interface TaskFeedback {
  id: string
  taskId: string
  canvasId: string
  /** Names the agent whose work received feedback. Another agent may handle it. */
  agentName: string
  /** Gives the original outside agent first chance to claim untargeted feedback. */
  agentKey?: string
  /** Routes feedback to a specific resident agent when set. */
  targetAgent?: string
  from: string
  /** Select model credentials for the person who left feedback. */
  fromUserId?: string
  /** Preserve the original runner even after the task leaves history. */
  runner?: RunnerPick
  text: string
  at: number
  /** Set when an agent claims the feedback. */
  deliveredAt?: number
  claimedBy?: string
  /** Restart recovery treats resident claims as interrupted. Names alone cannot distinguish outside agents. */
  claimedByResident?: boolean
  completedAt?: number
  /** A failed resident run requires an explicit retry. */
  failedAt?: number
  failureReason?: string
  reply?: string
  ranOn?: string
}

/** Legacy pins can lack both an element ID and coordinates. Use the anchor checks in shared/comments.ts. */
export interface ElementComment {
  id: string
  canvasId: string
  frameId?: string
  /** The element's `data-doop-id`. Element pins can also carry a clicked point. */
  elementId?: string
  /** HTML excerpt for agent context and missing anchors. Empty for frame and page pins. */
  snippet: string
  pageId?: string
  /** Clicked point: frame design coordinates, or world coordinates on a canvas page. */
  x?: number
  y?: number
  /** Element top-left at placement time; a moved element uses its current top-left. */
  elementOrigin?: { x: number; y: number }
  from: string
  /** MCP replies can also carry the authorizing account's ID. */
  fromUserId?: string
  /** Older replies may lack an author kind. Require a known human author before allowing edits to replies. */
  authorKind?: ActorKind
  editedAt?: number
  text: string
  at: number
  forAgent?: boolean
  /** Defaults to Doop for agent requests. */
  targetAgent?: string
  claimedBy?: string
  claimedAt?: number
  /** A failed request stays paused until retried. */
  failedAt?: number
  failureReason?: string
  resolvedBy?: string
  resolvedAt?: number
  /** Replies inherit the root comment's anchor. */
  parentId?: string
}

export const ACTIVITY_SHOWN = 100

export interface ActivityItem {
  id: string
  actorName: string
  actorKind: ActorKind
  actorColor: string
  message: string
  frameId?: string
  at: number
}

/** The stage dimensions let followers fit the same world region on a different screen. */
export interface PeerViewport {
  pageId?: string
  x: number
  y: number
  zoom: number
  width: number
  height: number
}

/** Missing HTML means metadata only. An empty string is a loaded, blank frame. */
export type WireFrame = Omit<Frame, 'html'> & { html?: string }

/** Room snapshots omit component history and may deliver frame HTML separately. */
export type WireCanvas = Omit<Canvas, 'frames' | 'components'> & {
  frames: WireFrame[]
  propertyWriter?: 'actor' | 'server'
  components?: WireComponentDef[]
}

export type ClientCanvas = Omit<Canvas, 'components'> & {
  components?: WireComponentDef[]
  propertyWriter?: 'actor' | 'server'
}

export type ClientMessage =
  | {
      type: 'join'
      canvasId: string
      clientId: string
      name: string
      kind: ActorKind
      /** Refuse the join (4401) when the session is gone, instead of letting the page in as a guest. */
      signedIn?: boolean
      /** Fetch HTML separately. This takes precedence over direct actor reads. */
      frameViews?: {
        mode: ViewRequest['mode']
        version: number
        /** Compatibility hint for older servers that could store expanded frames. */
        ifEnabled?: boolean
      }
      /** Without on-demand or separate reads, older clients expect HTML for the entire canvas. */
      pagesOnDemand?: boolean
      /** Request source HTML for client-side composition. */
      composesFrames?: boolean
      /** Request direct actor reads. Wait for init to confirm the server accepted them. */
      actorReads?: boolean
      pageId?: string
      frameId?: string
      /** The server closes with 1009 when uncompressed UTF-8 JSON exceeds this byte limit. */
      maxEventBytes?: number
    }
  | { type: 'room:limits' }
  | { type: 'page:load'; pageId: string }
  /** Visible pages stay resident. Loading a page for export or undo alone lets it go idle. */
  | { type: 'pages:shown'; pageIds: string[] }
  | { type: 'cursor'; x: number; y: number }
  | { type: 'viewport'; viewport: PeerViewport }
  | { type: 'editing'; frameId: string | null }
  /** Refresh while typing to prevent an agent from replacing the frame. Null ends the guard. */
  | { type: 'typing'; frameId: string | null }
  | { type: 'frame:drag'; frameId: string; x: number; y: number; width: number; height: number; rotation?: number }

export type ServerMessage =
  | { type: 'room:limits'; version: 1 }
  | {
      type: 'init'
      canvas: WireCanvas
      /** Pages sent with HTML. An empty list means none. Omission on older servers means all. */
      loadedPageIds?: string[]
      frameViews?: { mode: ViewMode; version: 1 }
      /** Read HTML from the actor. The room can still send live streams. */
      actorReads?: true
      presences: Presence[]
      activity: ActivityItem[]
      tasks: AgentTask[]
      feedback: TaskFeedback[]
      comments: ElementComment[]
      decisions: DesignDecision[]
      proposals: MemoryProposal[]
      selfColor: string
      serverBuild: string
    }
  | { type: 'role'; role: CanvasRole; approver: boolean }
  | { type: 'presence:join'; presence: Presence }
  | { type: 'presence:leave'; clientId: string }
  | { type: 'cursor'; clientId: string; x: number; y: number }
  | { type: 'viewport'; clientId: string; viewport: PeerViewport }
  | { type: 'editing'; clientId: string; frameId: string | null }
  | { type: 'status'; clientId: string; status: string | null }
  | { type: 'task'; task: AgentTask }
  | { type: 'feedback'; feedback: TaskFeedback }
  | { type: 'comment'; comment: ElementComment }
  | {
      type: 'frame:drag'
      clientId: string
      frameId: string
      x: number
      y: number
      width: number
      height: number
      rotation?: number
    }
  | { type: 'page:frames'; pageId: string; frames: Frame[] }
  | { type: 'page:failed'; pageId: string }
  /** The local copy may now be stale. Reload the page before showing it. */
  | { type: 'page:dropped'; pageId: string }
  | { type: 'frame:created'; frame: WireFrame; actor: Actor }
  /** With `rerender`, the view changed while the frame's `updatedAt` stayed the same. */
  | { type: 'frame:updated'; frame: WireFrame; actor: Actor; rerender?: true }
  | { type: 'frame:deleted'; frameId: string; actor: Actor }
  | { type: 'frame:streaming'; frameId: string; active: boolean; actor: Actor }
  | { type: 'canvas:renamed'; name: string; actor: Actor }
  /** Both link access and the Community listing have been revoked. */
  | { type: 'canvas:sharing-closed' }
  | { type: 'canvas:thumbnail'; frameId: string | null; actor: Actor }
  | { type: 'canvas:pages'; pages: CanvasPageInfo[]; actor: Actor }
  /** Null removes the ruler guide. */
  | { type: 'guide'; id: string; guide: CanvasGuide | null; actor: Actor }
  /** Replaces the entire print color map. */
  | { type: 'canvas:print-colors'; printColors: PrintColor[]; actor: Actor }
  /** Composed page readers should refresh their active views. */
  | { type: 'views:invalidate'; componentId?: string }
  /** Null removes the component. */
  | { type: 'component'; id: string; component: WireComponentDef | null; actor: Actor }
  /** Refresh available components and pending library updates. */
  | { type: 'library'; actor: Actor }
  | { type: 'team'; team: AgentRole[] }
  | { type: 'frame-statuses'; statuses: FrameStatus[] }
  /** Null removes the guide. */
  | { type: 'guidelines'; name: string; doc: GuidelineDoc | null; actor: Actor }
  /** Replaces all tokens and themes. */
  | { type: 'tokens'; tokens: DesignToken[]; themes: string[]; actor: Actor }
  | { type: 'decision'; decision: DesignDecision }
  | { type: 'decision:deleted'; id: string }
  | { type: 'decision:capture'; enabled: boolean }
  | { type: 'proposal'; proposal: MemoryProposal }
  | { type: 'asset:described'; assetId: string; description: string }
  | { type: 'canvas:deleted' }
  | { type: 'activity'; item: ActivityItem }

const CURSOR_PALETTE = [
  '#2743EE', // cursor blue — the brand accent leads
  '#0E9F6E', // green
  '#8B5CF6', // violet
  '#D0341F', // vermillion
  '#C77800', // amber
  '#D62A7E', // magenta
  '#0E8A8A', // teal
  '#8E2E5C', // plum
]

export function colorFor(key: string): string {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return CURSOR_PALETTE[h % CURSOR_PALETTE.length]!
}
