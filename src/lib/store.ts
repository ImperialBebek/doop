import { create } from 'zustand'
import { followPicks } from './followPicks'
import { hasLocalEdit, noteLocalHtml } from './localEdits'
import type { FrameStatus } from '../../shared/frameStatuses'
import { canvasPages, framePageId } from '../../shared/pages'
import { openingPageId } from './pageLink'
import { editorOpeningSearch, withPendingPosition } from './editorSession'
import { sortByStack } from '../../shared/frameStack'
import type { Mentionable } from '../../shared/personMentions'
import { sourceOf, type SharedComponent } from '../../shared/frameCompose'
import type { DesignToken } from '../../shared/designTokens'
import type { AgentRole } from '../../shared/agents'
import { ACTIVITY_SHOWN } from '../../shared/types'
import type {
  ActivityItem,
  AgentTask,
  ClientCanvas,
  CanvasGuide,
  CanvasSection,
  DesignDecision,
  ElementComment,
  Frame,
  GuidelineDoc,
  PeerViewport,
  Presence,
  WireCanvas,
  WireFrame,
} from '../../shared/types'
import { roleAllows, type CanvasRole } from '../../shared/canvasRole'
import type { SnapGuide } from './snap'
import { isCreationTool, type Tool } from './tools'
import { setOutlines } from './frameBridge'
import { readViewOptions, writeViewOptions, type ViewOption, type ViewOptions } from './viewOptions'
import { useCamera, type Viewport } from './camera'
import { readCanvasLayout } from '../hooks/use-mobile'

export type PanelTab = 'tasks' | 'comments' | 'activity' | 'memory'

export interface CommentReplyDraft {
  text: string
  mentions: readonly Mentionable[]
  sending?: symbol
  failed?: boolean
}

const EMPTY_COMMENT_REPLY_DRAFT: CommentReplyDraft = { text: '', mentions: [] }

/** Keep send status across composer unmounts. */
export type ComposerSend =
  | { canvasId: string; status: 'busy' }
  | { canvasId: string; status: 'sent'; at: number }
  | { canvasId: string; status: 'error'; message: string; at: number }

export interface NoticeDetails {
  title: string
  /** Identifies the file format that supplied the conversion notes. */
  kind?: string
  items: string[]
  downloads?: { name: string; size: number; save: () => void }[]
}

export interface Notice {
  text: string
  at: number
  busy?: boolean
  details?: NoticeDetails
}

type StreamActor = { name: string; color: string; agentKey?: string }

/** A frame title or Layers frame row can carry an open Inspector to the
 *  next frame. Surface picks, paste and undo still clear it. */
type SelectionOptions = { keepInspector?: boolean }

export interface State {
  canvas: ClientCanvas | null
  presences: Record<string, Presence>
  cursors: Record<string, { x: number; y: number }>
  /** Keep frequent camera updates from rerendering the whole presence roster. */
  peerViewports: Record<string, PeerViewport>
  activity: ActivityItem[]
  /** the Activity tab has read the canvas's lines since the room last joined */
  activityRead: boolean
  /** counts the room's joins: a read answered for an earlier one is dropped */
  activityJoin: number
  /** agent task history (newest first) — every set_status becomes a task */
  tasks: AgentTask[]
  /** element-anchored comments (newest first) */
  comments: ElementComment[]
  commentReplyDrafts: Record<string, CommentReplyDraft>
  /** design decisions captured into Memory (newest first) */
  decisions: DesignDecision[]
  panelTab: PanelTab
  /** Selection order matters. The last frame is primary. */
  selectedIds: string[]
  selectedId: string | null
  tool: Tool
  /** space bar held: the stage pans on drag instead of drawing a marquee */
  panMode: boolean
  /** a file is being dragged over the page: every frame keeps its shield up,
   *  so a drop over a frame being edited still reaches the canvas */
  fileDragging: boolean
  inspectorOpen: boolean
  pagePanelOpen: boolean
  /** open frame context menu; deferPanel hides the Inspector until it closes
   *  (right-click selecting a frame must not slide a panel in under the menu) */
  ctxMenu: { frameId: string; deferPanel: boolean } | null
  selectedElement: { frameId: string; selector: string } | null
  /** One frame's selection, primary last. Use pickedSelectors to account for a single pick. */
  selectedElements: string[]
  hoveredLayer: { frameId: string; selector: string } | null
  /** Pointer position is in world pixels. */
  commentDrag: { id: string; x: number; y: number } | null
  /** the frame a text or a comment is being written in: it stays selected without a layer of it */
  writingIn: string | null
  elementPanelOpen: boolean
  /** A manual close suppresses automatic reopening across visits. */
  propertiesClosed: boolean
  layersOpen: boolean
  agentsOpen: boolean
  layersTab: 'layers' | 'components' | 'tokens'
  /** Hiding the UI preserves the underlying panel state. */
  uiHidden: boolean
  prototypeMode: boolean
  snapGuides: SnapGuide[]
  rulers: boolean
  /** the pixel grid, other people's cursors and the comment pins; the choice sticks */
  viewOptions: ViewOptions
  selectedGuideId: string | null
  selectedSectionId: string | null
  selectedSectionIds: string[]
  outlines: boolean
  /** ⌥L asks the Layers panel to fold every row; it watches the stamp */
  layersCollapseAt: number
  find: {
    mode: 'find' | 'replace'
    /** the panel was collapsed, and is again after */ panelWasShut: boolean
  } | null
  findQuery: string
  /** the Edit menu's Find next / previous, until Find takes it */
  findStep: 1 | -1 | null
  connected: boolean
  canvasNotFound: boolean
  signInRequired: boolean
  /** a reconnect revealed a newer client bundle on the server — offer a reload */
  updateReady: boolean
  /** frameId -> color, set briefly when a remote actor updates a frame */
  flashes: Record<string, { color: string; at: number }>
  /** frame id -> the agent streaming into it (agentKey: shared/agentIdentity.ts) */
  streams: Record<string, StreamActor>
  notice: Notice | null
  limitWall: boolean
  /** bumped whenever the allowance could have changed (a model account was
   *  connected or dropped) so every meter on screen re-reads it */
  allowanceVersion: number
  flyTo:
    | { frameId: string; at: number }
    | { section: CanvasSection; reveal?: true | ((before: Viewport, after: Viewport) => void); at: number }
    | { point: { x: number; y: number }; at: number }
    | null
  openCommentThreadId: string | null
  cropRequest: { frameId: string; selector: string; at: number } | null
  /** Ignore stale focus requests when the composer remounts. */
  composerFocusAt: number
  /** the composer's unsent text per canvas — collapsing the panel or
   *  switching tabs unmounts the field and must not eat the draft */
  composerDrafts: Record<string, string>
  composerSend: ComposerSend | null
  following: string | null
  /** the agent being followed, as last seen, so the follow pill can name it
   *  while it is idle and not in `presences` */
  followedAgent: Presence | null

  activePageId: string | null
  /** Metadata may be present while a page's HTML is missing or stale. */
  stalePages: Record<string, true>
  /**
   * Individual frames can be missing or evicted even on a loaded page. Check frameHtmlReady before saving or
   * exporting.
   */
  pendingFrames: Record<string, true>
  /** `keepFollow`: the follow loop itself moving to its leader's page, so the
   *  follow stays on (any other page switch lets go, as a camera move does) */
  setActivePage: (id: string, opts?: { keepFollow?: boolean }) => void
  setPages(pages: import('../../shared/types').CanvasPageInfo[], canvasId?: string): void
  setPageBackgroundLocal(pageId: string, background: string | null): void
  pageBackgroundPreview: { canvasId: string; pageId: string; color: string } | null
  setPageBackgroundPreview: (preview: State['pageBackgroundPreview']) => void
  /** An omitted loadedPageIds preserves stale pages on rejoin. Deferred frames can still lack HTML. */
  setCanvas(c: ClientCanvas | WireCanvas | null, loadedPageIds?: readonly string[], deferred?: boolean): void
  setPageFrames(pageId: string, frames: Frame[]): void
  /** the room stopped keeping this page current here (`page:dropped`): read it again before it shows */
  setPageStale: (pageId: string) => void
  setConnected(v: boolean): void
  setCanvasNotFound(v: boolean): void
  setSignInRequired(v: boolean): void
  setUpdateReady(v: boolean): void
  setPresences(list: Presence[]): void
  upsertPresence(p: Presence): void
  removePresence(clientId: string): void
  setCursor(clientId: string, x: number, y: number): void
  setEditing(clientId: string, frameId: string | null): void
  setPeerViewport(clientId: string, viewport: PeerViewport): void
  setFollowing: (clientId: string | null) => void
  /** camera write that keeps the follow alive — only the follow loop uses it */
  setViewportFollowing(v: Viewport): void
  setStatus(clientId: string, status: string | null): void
  resetActivity(): void
  /** the lines the Activity tab read during join `join`, joined to those the room sent meanwhile */
  takeActivity(items: ActivityItem[], join: number): void
  pushActivity(item: ActivityItem): void
  setTasks(tasks: AgentTask[]): void
  upsertTask(task: AgentTask): void
  setComments(comments: ElementComment[]): void
  upsertComment(c: ElementComment): void
  updateCommentReplyDraft(
    canvasId: string,
    threadId: string,
    update: (draft: CommentReplyDraft) => CommentReplyDraft,
  ): void
  /** a frame from the room; one without `html` keeps what is here, and a
   *  loaded page it lands on is loaded no more until it is read again.
   *  `theirs`: it may be as somebody else has made it, and what is picked in it another layer */
  upsertFrame(f: Frame | WireFrame, by?: { theirs: boolean }): void
  /** Room metadata can arrive ahead of the HTML. Mark only the affected frames pending. */
  upsertFrameMeta(f: WireFrame): void
  /** Accept HTML without rolling back newer fields received from the room. */
  adoptActorFrames(frames: readonly Frame[]): void
  /** a page read from the canvas's actor whole (`asked`: the frames the read named): it is
   *  shown from now on, and a frame on it the read did not name waits for its HTML */
  markPageRead(pageId: string, asked: readonly string[]): void
  patchFrameLocal(frameId: string, patch: Partial<Frame>): void
  /** several frames patched (keyed by id) and, when given, the snap guides set, in one store
   *  update: a drag step moves its whole group without every subscriber checking once per frame */
  patchFramesLocal(patches: Readonly<Record<string, Partial<Frame>>>, snapGuides?: SnapGuide[]): void
  removeFrame(frameId: string): void
  renameCanvasLocal(name: string): void
  setPrintColorsLocal(colors: import('../../shared/printColors').PrintColor[]): void
  closeSharingLocal(): void
  setThumbnailLocal(frameId: string | null): void
  /** upsert (doc set) or remove (doc null) a style guide on the open canvas */
  setGuidelineLocal(name: string, doc: GuidelineDoc | null): void
  /** a component changed in the room, or was deleted (null) */
  setComponentLocal(id: string, component: import('../../shared/components').WireComponentDef | null): void
  libraryTick: number
  bumpLibrary(): void
  /** replace the open canvas's design tokens and themes (the room sends the whole list) */
  setTokensLocal(tokens: DesignToken[], themes: string[]): void
  setTeamLocal(team: AgentRole[]): void
  setFrameStatusesLocal(statuses: FrameStatus[]): void
  setDecisionCaptureLocal(enabled: boolean): void
  setDecisions(decisions: DesignDecision[]): void
  pushDecision(decision: DesignDecision): void
  setPanelTab: (tab: PanelTab) => void
  /** show `text` as a toast for a few seconds — or, with `busy`, with a
   *  spinner until the next notice replaces it */
  pushNotice: (text: string, options?: { busy?: boolean; details?: NoticeDetails }) => void
  setLimitWall(v: boolean): void
  allowanceChanged(): void
  requestFlyTo(frameId: string): void
  requestFlyToPoint(x: number, y: number): void
  setOpenCommentThread(id: string | null): void
  requestImageCrop(frameId: string, selector: string): void
  clearCropRequest(): void
  requestComposerFocus(): void
  setComposerDraft: (canvasId: string, text: string) => void
  setComposerSend(send: ComposerSend | null): void
  select: (id: string | null, opts?: SelectionOptions) => void
  toggleSelect(id: string, opts?: SelectionOptions): void
  selectMany(ids: string[], opts?: SelectionOptions): void
  /** picks a tool the caller's role allows; drawing needs edit, the
   *  Comment tool needs comment — anything else is ignored */
  setTool: (tool: Tool) => void
  /** the share link, a folder or a setting changed under an open canvas: the
   *  caller's role now, and whether they may approve frames */
  setRole(role: CanvasRole, approver: boolean): void
  setPanMode(v: boolean): void
  setFileDragging: (v: boolean) => void
  setInspectorOpen(v: boolean): void
  showInspector(): void
  setPagePanelOpen: (v: boolean) => void
  openCtxMenu(menu: { frameId: string; deferPanel: boolean }): void
  closeCtxMenu(): void
  setSelectedElement(el: { frameId: string; selector: string } | null): void
  setHoveredLayer(el: { frameId: string; selector: string } | null): void
  setCommentDrag(drag: { id: string; x: number; y: number } | null): void
  pickElement: (el: { frameId: string; selector: string } | null, only?: boolean) => void
  toggleElement(el: { frameId: string; selector: string }): void
  /** replace the picked set with these elements of one frame, the last
   *  the primary (⌘A inside a frame, a keyboard walk of the tree) */
  pickElements: (frameId: string, selectors: string[]) => void
  setElementPanelOpen(v: boolean): void
  closeProperties(): void
  openElementPanel(): void
  openInspector(): void
  setLayersOpen(v: boolean): void
  resetLayersOpen: () => void
  setAgentsOpen: (v: boolean) => void
  setLayersTab: (tab: 'layers' | 'components' | 'tokens') => void
  openFind(mode: 'find' | 'replace'): void
  closeFind: () => void
  setFindQuery: (query: string) => void
  requestFindStep(dir: 1 | -1): void
  toggleUiHidden(): void
  setPrototypeMode(on: boolean): void
  setViewport: (v: Viewport) => void
  setSnapGuides(guides: SnapGuide[]): void
  toggleRulers: () => void
  toggleViewOption: (name: ViewOption) => void
  /** Switch hidden comment pins (⇧C) back on: someone is about to comment, and must keep seeing what they post */
  showCommentPins(): void
  toggleOutlines(): void
  requestCollapseLayers(): void
  selectGuide(id: string | null): void
  selectSection(id: string | null): void
  selectSections(ids: string[]): void
  toggleSection(id: string): void
  setSectionsLocal(pageId: string, sections: CanvasSection[]): void
  /** add or move (guide set) or remove (null) a ruler guide on the open canvas */
  setGuideLocal(id: string, guide: CanvasGuide | null): void
  flash(frameId: string, color: string): void
  setStream(frameId: string, actor: StreamActor | null): void
}

const LAYERS_OPEN_KEY = 'doop:layers-open'
/* the key predates the Inspector sharing the flag: kept so a closed panel stays closed */
const PROPERTIES_CLOSED_KEY = 'doop:element-panel-closed'
const RULERS_KEY = 'doop:rulers'
/* Allow time to render and verify a large export before clearing the notice. */
const BUSY_NOTICE_MAX_MS = 5 * 60_000

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key)
    return value === null ? fallback : value === '1'
  } catch {
    return fallback
  }
}

function writeFlag(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? '1' : '0')
  } catch {
    /* private mode: the choice just doesn't stick */
  }
}

/* whether Layers is open, as last chosen in a window with room for it: a narrow
   one starts with it closed, and opening or closing it there is not remembered */
let layersChoice = readFlag(LAYERS_OPEN_KEY, true)

function layersOpenAtRest(): boolean {
  return layersChoice && readCanvasLayout() !== 'narrow'
}

/* collapsing the panel ends the Find in it */
const LAYERS_CLOSED = { layersOpen: false, find: null } satisfies Partial<State>

/** Narrow windows have room for one side panel. */
function roomForPanel(): Partial<State> {
  return readCanvasLayout() === 'narrow' ? { ...LAYERS_CLOSED, agentsOpen: false } : {}
}

/**
 * A component change can advance rendered without changing updatedAt. A late save response must not undo the
 * newer rendering.
 */
function newestRendering(incoming: Frame, held: Frame | undefined): Frame {
  if (!held || held.updatedAt !== incoming.updatedAt) return incoming
  if ((held.rendered ?? 0) <= (incoming.rendered ?? 0) || held.html === undefined) return incoming
  return { ...incoming, html: held.html, rendered: held.rendered }
}

function incomingFrame<F extends WireFrame>(canvas: WireCanvas, frame: F): F {
  return asSource(withPendingPosition(canvas, frame), canvas.components)
}

/** Strip legacy embedded styles and tokens. Display code composes them from current canvas data. */
function asSource<F extends { html?: string }>(frame: F, components: readonly SharedComponent[] | undefined): F {
  if (typeof frame.html !== 'string') return frame
  const html = sourceOf(frame.html, components ?? [])
  return html === frame.html ? frame : { ...frame, html }
}

const NO_SECTIONS = { selectedSectionId: null, selectedSectionIds: [] as string[] }

function sectionSelection(ids: string[]) {
  return { selectedSectionIds: ids, selectedSectionId: ids.at(-1) ?? null }
}

function retainSections(state: State, live: CanvasSection[] = []) {
  if (!state.selectedSectionIds.length) return NO_SECTIONS
  const ids = state.selectedSectionIds.filter((id) => live.some((section) => section.id === id))
  return ids.length === state.selectedSectionIds.length ? {} : sectionSelection(ids)
}

const UNFOLLOW = { following: null, followedAgent: null }

/* Only a live root can own an open popover or an unsent reply. */
function withComments(state: State, comments: ElementComment[]) {
  const live = (id: string) => comments.some((c) => c.id === id && !c.parentId && !c.resolvedAt)
  const open = state.openCommentThreadId
  return {
    comments,
    openCommentThreadId: open && live(open) ? open : null,
    commentReplyDrafts: Object.fromEntries(Object.entries(state.commentReplyDrafts).filter(([id]) => live(id))),
  }
}

export const useStore = create<State>((set, get) => ({
  canvas: null,
  activePageId: null,
  stalePages: {},
  pendingFrames: {},
  pageBackgroundPreview: null,
  presences: {},
  cursors: {},
  peerViewports: {},
  activity: [],
  activityRead: false,
  activityJoin: 0,
  tasks: [],
  comments: [],
  commentReplyDrafts: {},
  decisions: [],
  panelTab: 'tasks',
  notice: null,
  limitWall: false,
  allowanceVersion: 0,
  flyTo: null,
  followedAgent: null,
  openCommentThreadId: null,
  cropRequest: null,
  composerFocusAt: 0,
  composerDrafts: {},
  composerSend: null,
  following: null,
  selectedIds: [],
  selectedId: null,
  tool: 'select',
  panMode: false,
  fileDragging: false,
  inspectorOpen: false,
  pagePanelOpen: false,
  ctxMenu: null,
  selectedElement: null,
  selectedElements: [],
  writingIn: null,
  hoveredLayer: null,
  commentDrag: null,
  elementPanelOpen: false,
  propertiesClosed: readFlag(PROPERTIES_CLOSED_KEY, false),
  layersOpen: layersOpenAtRest(),
  agentsOpen: false,
  layersTab: 'layers',
  uiHidden: false,
  prototypeMode: false,
  snapGuides: [],
  rulers: readFlag(RULERS_KEY, false),
  viewOptions: readViewOptions(),
  selectedGuideId: null,
  ...NO_SECTIONS,
  outlines: false,
  layersCollapseAt: 0,
  find: null,
  findQuery: '',
  findStep: null,
  connected: false,
  canvasNotFound: false,
  signInRequired: false,
  updateReady: false,
  flashes: {},
  streams: {},

  setCanvas: (wire, loadedPageIds, deferred) =>
    set((s) => {
      const canvas: ClientCanvas | null = wire && {
        ...wire,
        frames: wire.frames.map((f) => withHtml(incomingFrame(wire, f), s.canvas)),
      }
      return {
        ...pickAfter(s, canvas?.frames),
        /* the stage paints frames in array order: back to front */
        canvas: canvas && { ...canvas, frames: sortByStack(canvas.frames) },
        pendingFrames:
          canvas && deferred
            ? Object.fromEntries(canvas.frames.map((f) => [f.id, true as const]))
            : canvas && canvas.id === s.canvas?.id
              ? Object.fromEntries(
                  // A reconnect can switch from paged views to inline HTML.
                  // Only metadata still waits for a document after that join.
                  wire!.frames
                    .filter((f) => s.pendingFrames[f.id] && (!loadedPageIds || f.html === undefined))
                    .map((f) => [f.id, true as const]),
                )
              : {},
        ...(canvas?.id !== s.canvas?.id && {
          commentReplyDrafts: {},
          openCommentThreadId: null,
          flyTo: null,
          find: null,
          findQuery: '',
        }),
        stalePages: !canvas
          ? {}
          : loadedPageIds
            ? Object.fromEntries(
                canvasPages(canvas)
                  .filter((page) => !loadedPageIds.includes(page.id))
                  .map((page) => [page.id, true as const]),
              )
            : canvas.id === s.canvas?.id
              ? s.stalePages
              : {},
        uiHidden: canvas ? s.uiHidden : false,
        /* an agent follow outlives the agent's presence, not the canvas */
        ...(s.following && canvas?.id !== s.canvas?.id ? UNFOLLOW : {}),
        ...(canvas && canvas.id === s.canvas?.id
          ? retainSections(s, canvas.pages?.find((p) => p.id === s.activePageId)?.sections)
          : NO_SECTIONS),
        activePageId: canvas
          ? canvas.id === s.canvas?.id && canvasPages(canvas).some((p) => p.id === s.activePageId)
            ? s.activePageId
            : openingPageId(
                canvas,
                editorOpeningSearch(canvas.id, typeof location === 'undefined' ? '' : location.search),
              )
          : null,
      }
    }),
  setPageFrames: (pageId, frames) =>
    set((s) => {
      if (!s.canvas) return {}
      const fresh = new Map(
        frames.filter((f) => f.canvasId === s.canvas!.id).map((f) => [f.id, incomingFrame(s.canvas!, f)]),
      )
      const merged = s.canvas.frames.map((f) => fresh.get(f.id) ?? f)
      for (const f of s.canvas.frames) fresh.delete(f.id)
      const canvas = { ...s.canvas, frames: sortByStack([...merged, ...fresh.values()]) }
      /* the page whole from the room: nothing on it waits for the actor any more */
      const pendingFrames = Object.fromEntries(
        Object.keys(s.pendingFrames)
          .filter((id) => {
            const f = canvas.frames.find((candidate) => candidate.id === id)
            return !f || framePageId(canvas, f) !== pageId
          })
          .map((id) => [id, true as const]),
      )
      return { ...pickAfter(s, canvas.frames), canvas, stalePages: withoutPage(s.stalePages, pageId), pendingFrames }
    }),
  setPageStale: (pageId) =>
    set((s) => {
      if (!s.canvas || s.stalePages[pageId] || !canvasPages(s.canvas).some((p) => p.id === pageId)) return {}
      return { stalePages: { ...s.stalePages, [pageId]: true as const } }
    }),
  setActivePage: (id, opts) => {
    const s = get()
    if (!s.canvas || !canvasPages(s.canvas).some((p) => p.id === id) || s.activePageId === id) return
    /* the page switch lands before the camera resets, so a subscriber that sees the page change (the Stage keeps
       each page's camera) still reads the outgoing page's camera */
    set({
      activePageId: id,
      openCommentThreadId: null,
      selectedId: null,
      selectedIds: [],
      selectedElement: null,
      elementPanelOpen: false,
      inspectorOpen: false,
      ctxMenu: null,
      ...(opts?.keepFollow ? {} : UNFOLLOW),
      snapGuides: [],
      selectedGuideId: null,
      ...NO_SECTIONS,
    })
    useCamera.setState({ viewport: { x: 0, y: 0, zoom: 1 }, source: 'reset' })
  },
  selectSection: (id) => get().selectSections(id ? [id] : []),
  toggleSection: (id) => {
    const { selectedSectionIds: ids } = get()
    get().selectSections(ids.includes(id) ? ids.filter((current) => current !== id) : [...ids, id])
  },
  selectSections: (ids) =>
    set((s) => {
      if (!ids.length) return NO_SECTIONS
      return {
        ...frameSelection(s, []),
        ...sectionSelection([...new Set(ids)]),
        inspectorOpen: readCanvasLayout() !== 'phone' && (!s.propertiesClosed || s.pagePanelOpen),
        selectedGuideId: null,
        tool: 'select',
        openCommentThreadId: null,
      }
    }),
  setSectionsLocal: (pageId, sections) =>
    set((s) => {
      if (!s.canvas) return s
      const pages = canvasPages(s.canvas).map((page) => (page.id === pageId ? { ...page, sections } : page))
      return {
        canvas: { ...s.canvas, pages },
        ...(pageId === s.activePageId && retainSections(s, sections)),
      }
    }),
  setPageBackgroundLocal: (pageId, background) =>
    set((s) => {
      if (!s.canvas) return {}
      const pages = canvasPages(s.canvas).map((page) => {
        if (page.id !== pageId) return page
        const { background: _previous, ...rest } = page
        return background ? { ...rest, background } : rest
      })
      return { canvas: { ...s.canvas, pages } }
    }),
  setPageBackgroundPreview: (pageBackgroundPreview) => set({ pageBackgroundPreview }),
  setPages: (pages, canvasId) =>
    set((s) => {
      if (!s.canvas || (canvasId !== undefined && s.canvas.id !== canvasId)) return {}
      const firstId = canvasPages(s.canvas)[0]!.id
      const canvas = {
        ...s.canvas,
        pages,
        frames: s.canvas.frames.map((f) => (f.pageId ? f : { ...f, pageId: firstId })),
      }
      /* a deleted page takes its guides with it, as it does on the server */
      if (canvas.guides?.some((g) => !pages.some((p) => p.id === g.pageId)))
        canvas.guides = canvas.guides.filter((g) => pages.some((p) => p.id === g.pageId))
      const selectedGuideId = canvas.guides?.some((g) => g.id === s.selectedGuideId) ? s.selectedGuideId : null
      const activePageId = pages.some((p) => p.id === s.activePageId) ? s.activePageId : pages[0]!.id
      return {
        canvas,
        activePageId,
        selectedGuideId,
        ...(activePageId === s.activePageId
          ? retainSections(s, pages.find((p) => p.id === activePageId)?.sections)
          : NO_SECTIONS),
        ...(activePageId !== s.activePageId
          ? {
              openCommentThreadId: null,
              selectedId: null,
              selectedIds: [],
              selectedElement: null,
              inspectorOpen: false,
              elementPanelOpen: false,
              ctxMenu: null,
              ...UNFOLLOW,
            }
          : {}),
      }
    }),
  setConnected: (connected) => set({ connected }),
  setCanvasNotFound: (canvasNotFound) => set({ canvasNotFound }),
  setSignInRequired: (signInRequired) => set({ signInRequired }),
  setUpdateReady: (updateReady) => set({ updateReady }),
  setPresences: (list) =>
    set((s) => ({
      presences: Object.fromEntries(list.map((p) => [p.clientId, p])),
      peerViewports: Object.fromEntries(list.flatMap((p) => (p.viewport ? [[p.clientId, p.viewport]] : []))),
      /* a fresh roster (new canvas, reconnect) without our leader ends the
         follow, unless the leader is an agent: it is only idle */
      ...(s.following && !list.some((p) => p.clientId === s.following)
        ? s.followedAgent?.clientId === s.following
          ? { followedAgent: s.presences[s.following] ?? s.followedAgent }
          : UNFOLLOW
        : {}),
    })),
  upsertPresence: (p) =>
    set((s) => ({
      presences: { ...s.presences, [p.clientId]: p },
      ...(p.viewport ? { peerViewports: { ...s.peerViewports, [p.clientId]: p.viewport } } : {}),
    })),
  removePresence: (clientId) =>
    set((s) => {
      const presences = { ...s.presences }
      const cursors = { ...s.cursors }
      const peerViewports = { ...s.peerViewports }
      delete presences[clientId]
      delete cursors[clientId]
      delete peerViewports[clientId]
      /* An idle agent can leave the roster temporarily. Keep following its last known position. */
      const leader =
        s.following !== clientId
          ? {}
          : s.followedAgent?.clientId === clientId
            ? { followedAgent: s.presences[clientId] ?? s.followedAgent }
            : UNFOLLOW
      return { presences, cursors, peerViewports, ...leader }
    }),
  setPeerViewport: (clientId, viewport) =>
    set((s) => (s.presences[clientId] ? { peerViewports: { ...s.peerViewports, [clientId]: viewport } } : {})),
  setFollowing: (following) => {
    const leader = following ? get().presences[following] : undefined
    const pageId = following ? get().peerViewports[following]?.pageId : undefined
    if (pageId) get().setActivePage(pageId)
    set({ following: leader || !following ? following : null, followedAgent: leader?.kind === 'agent' ? leader : null })
  },
  setViewportFollowing: (viewport) => useCamera.setState({ viewport, source: 'follow' }),
  setCursor: (clientId, x, y) => set((s) => ({ cursors: { ...s.cursors, [clientId]: { x, y } } })),
  setEditing: (clientId, frameId) =>
    set((s) => {
      const p = s.presences[clientId]
      if (!p) return {}
      return { presences: { ...s.presences, [clientId]: { ...p, activeFrameId: frameId } } }
    }),
  setStatus: (clientId, status) =>
    set((s) => {
      const p = s.presences[clientId]
      if (!p) return {}
      return { presences: { ...s.presences, [clientId]: { ...p, status: status ?? undefined } } }
    }),
  resetActivity: () => set((s) => ({ activity: [], activityRead: false, activityJoin: s.activityJoin + 1 })),
  takeActivity: (items, join) =>
    set((s) => {
      /* asked before the room joined again: lines sent while it was away may be missing */
      if (join !== s.activityJoin) return {}
      const known = new Set(s.activity.map((a) => a.id))
      const joined = [...s.activity, ...items.filter((a) => !known.has(a.id))].sort((a, b) => b.at - a.at)
      return { activity: joined.slice(0, ACTIVITY_SHOWN), activityRead: true }
    }),
  pushActivity: (item) =>
    set((s) =>
      s.activity.some((a) => a.id === item.id) ? {} : { activity: [item, ...s.activity].slice(0, ACTIVITY_SHOWN) },
    ),
  setTasks: (tasks) => set({ tasks }),
  upsertTask: (task) =>
    set((s) => {
      const tasks = s.tasks.some((t) => t.id === task.id)
        ? s.tasks.map((t) => (t.id === task.id ? task : t))
        : [task, ...s.tasks].slice(0, 100)
      return { tasks }
    }),
  setComments: (comments) => set((s) => withComments(s, comments)),
  updateCommentReplyDraft: (canvasId, threadId, update) =>
    set((s) => {
      if (s.canvas?.id !== canvasId) return s
      const before = s.commentReplyDrafts[threadId] ?? EMPTY_COMMENT_REPLY_DRAFT
      const draft = update(before)
      if (draft === before) return s
      const commentReplyDrafts = { ...s.commentReplyDrafts }
      if (draft.text || draft.sending) commentReplyDrafts[threadId] = draft
      else delete commentReplyDrafts[threadId]
      return { commentReplyDrafts }
    }),
  upsertComment: (c) =>
    set((s) => {
      const comments = s.comments.some((x) => x.id === c.id)
        ? s.comments.map((x) => (x.id === c.id ? c : x))
        : [c, ...s.comments].slice(0, 100)
      return withComments(s, comments)
    }),
  upsertFrame: (wire, by) =>
    set((s) => {
      if (!s.canvas || wire.canvasId !== s.canvas.id) return {}
      const f = newestRendering(
        withHtml(incomingFrame(s.canvas, wire), s.canvas),
        s.canvas.frames.find((x) => x.id === wire.id),
      )
      const frames = sortByStack(
        s.canvas.frames.some((x) => x.id === f.id)
          ? s.canvas.frames.map((x) => (x.id === f.id ? f : x))
          : [...s.canvas.frames, f],
      )
      const pageId = framePageId(s.canvas, f)
      /* the room left the HTML out: this page's copy of the frame may be stale,
         so the page is read again before it shows */
      const stale = wire.html === undefined && !s.stalePages[pageId]
      /* the room sent the HTML (a stream's chunk): nothing waits for it from the actor */
      const { [f.id]: _arrived, ...pendingFrames } = s.pendingFrames
      return {
        ...(by?.theirs && pickAfter(s, frames)),
        canvas: { ...s.canvas, frames },
        ...(stale ? { stalePages: { ...s.stalePages, [pageId]: true as const } } : {}),
        ...(wire.html !== undefined && s.pendingFrames[f.id] ? { pendingFrames } : {}),
        ...offPage(s, f.id, pageId),
      }
    }),
  upsertFrameMeta: (wire) =>
    set((s) => {
      if (!s.canvas || wire.canvasId !== s.canvas.id) return {}
      const held = s.canvas.frames.find((x) => x.id === wire.id)
      const { html: _html, ...fields } = withPendingPosition(s.canvas, wire)
      const f: Frame = { ...fields, html: held?.html ?? '' }
      const frames = sortByStack(held ? s.canvas.frames.map((x) => (x.id === f.id ? f : x)) : [...s.canvas.frames, f])
      const pageId = framePageId(s.canvas, f)
      /* the HTML here is current when the frame was on a page this browser keeps current */
      const current = !!held && !s.pendingFrames[f.id] && !s.stalePages[framePageId(s.canvas, held)]
      const waits = !current && !s.stalePages[pageId] && !s.pendingFrames[f.id]
      return {
        canvas: { ...s.canvas, frames },
        ...(waits ? { pendingFrames: { ...s.pendingFrames, [f.id]: true as const } } : {}),
        ...offPage(s, f.id, pageId),
      }
    }),
  adoptActorFrames: (incoming) =>
    set((s) => {
      if (!s.canvas) return {}
      const read = new Map(
        incoming.filter((f) => f.canvasId === s.canvas!.id).map((f) => [f.id, incomingFrame(s.canvas!, f)]),
      )
      if (!read.size) return {}
      let pendingFrames = s.pendingFrames
      const frames = s.canvas.frames.map((held) => {
        const f = read.get(held.id)
        if (!f) return held
        if (pendingFrames[held.id]) {
          const { [held.id]: _done, ...rest } = pendingFrames
          pendingFrames = rest
        }
        /* fields as new as the copy here; the HTML is the read's either way */
        return f.updatedAt >= held.updatedAt ? mergeRead(held, f) : { ...held, html: f.html }
      })
      return { ...pickAfter(s, frames), canvas: { ...s.canvas, frames: sortByStack(frames) }, pendingFrames }
    }),
  markPageRead: (pageId, asked) =>
    set((s) => {
      if (!s.canvas) return {}
      const named = new Set(asked)
      const waiting = s.canvas.frames.filter(
        (f) => framePageId(s.canvas!, f) === pageId && !named.has(f.id) && !s.pendingFrames[f.id],
      )
      return {
        stalePages: withoutPage(s.stalePages, pageId),
        ...(waiting.length
          ? {
              pendingFrames: {
                ...s.pendingFrames,
                ...Object.fromEntries(waiting.map((f) => [f.id, true as const])),
              },
            }
          : {}),
      }
    }),
  patchFrameLocal: (frameId, patch) => get().patchFramesLocal({ [frameId]: patch }),
  patchFramesLocal: (patches, snapGuides) =>
    set((s) => {
      /* no guides before and none now keeps the array, so the guide layer does not render again */
      const guides = snapGuides && (snapGuides.length || s.snapGuides.length) ? { snapGuides } : {}
      const { canvas } = s
      if (!canvas) return guides
      const locals = new Map<string, Partial<Frame>>()
      for (const [frameId, patch] of Object.entries(patches)) {
        /* an edit not saved yet: no read from the canvas's actor is laid over it (src/lib/localEdits.ts) */
        if (patch.html !== undefined) noteLocalHtml(frameId)
        locals.set(frameId, asSource(patch, canvas.components))
      }
      const frames = canvas.frames.map((f) => {
        const local = locals.get(f.id)
        return local ? { ...f, ...local } : f
      })
      const restack = Object.values(patches).some((patch) => 'z' in patch)
      return { canvas: { ...canvas, frames: restack ? sortByStack(frames) : frames }, ...guides }
    }),
  removeFrame: (frameId) =>
    set((s) => {
      if (!s.canvas) return {}
      /* A peer deleting an unrelated frame must not invalidate a pending click. */
      const selectedIds = s.selectedIds.includes(frameId) ? s.selectedIds.filter((id) => id !== frameId) : s.selectedIds
      const { [frameId]: _gone, ...pendingFrames } = s.pendingFrames
      return {
        canvas: { ...s.canvas, frames: s.canvas.frames.filter((f) => f.id !== frameId) },
        pendingFrames,
        selectedIds,
        /* losing the primary promotes the last surviving member, so a group
           never sits selected with nothing driving the Inspector/presence */
        selectedId: s.selectedId === frameId ? (selectedIds[selectedIds.length - 1] ?? null) : s.selectedId,
        /* an open Inspector must not silently retarget onto the promoted frame */
        inspectorOpen: s.selectedId === frameId ? false : s.inspectorOpen,
        ctxMenu: s.ctxMenu?.frameId === frameId ? null : s.ctxMenu,
      }
    }),
  renameCanvasLocal: (name) => set((s) => (s.canvas ? { canvas: { ...s.canvas, name } } : {})),
  setPrintColorsLocal: (printColors) => set((s) => (s.canvas ? { canvas: { ...s.canvas, printColors } } : {})),
  closeSharingLocal: () =>
    set((s) =>
      s.canvas
        ? {
            canvas: {
              ...s.canvas,
              linkAccess: undefined,
              publishedAt: undefined,
              description: undefined,
              category: undefined,
            },
          }
        : {},
    ),
  setThumbnailLocal: (frameId) =>
    set((s) => (s.canvas ? { canvas: { ...s.canvas, thumbnailFrameId: frameId ?? undefined } } : {})),
  setComponentLocal: (id, component) =>
    set((s) => {
      if (!s.canvas) return {}
      const others = (s.canvas.components ?? []).filter((def) => def.id !== id)
      return { canvas: { ...s.canvas, components: component ? [...others, component] : others } }
    }),
  libraryTick: 0,
  bumpLibrary: () => set((s) => ({ libraryTick: s.libraryTick + 1 })),
  setGuidelineLocal: (name, doc) =>
    set((s) => {
      if (!s.canvas) return {}
      const docs = (s.canvas.guidelines ?? []).filter((d) => d.name !== name)
      if (doc) {
        docs.push(doc)
        docs.sort((a, b) => a.name.localeCompare(b.name))
      }
      return { canvas: { ...s.canvas, guidelines: docs } }
    }),
  setTokensLocal: (tokens, themes) =>
    set((s) => (s.canvas ? { canvas: { ...s.canvas, tokens, tokenThemes: themes } } : {})),
  setTeamLocal: (team) => set((s) => (s.canvas ? { canvas: { ...s.canvas, team } } : {})),
  setFrameStatusesLocal: (frameStatuses) => set((s) => (s.canvas ? { canvas: { ...s.canvas, frameStatuses } } : {})),
  setDecisionCaptureLocal: (decisionCaptureEnabled) =>
    set((s) => (s.canvas ? { canvas: { ...s.canvas, decisionCaptureEnabled } } : {})),
  setDecisions: (decisions) => set({ decisions }),
  pushDecision: (decision) =>
    set((s) => {
      /* upsert by id: a join can hear of a decision that `init` already brought */
      const decisions = s.decisions.some((d) => d.id === decision.id)
        ? s.decisions.map((d) => (d.id === decision.id ? decision : d))
        : [decision, ...s.decisions].slice(0, 100)
      return { decisions }
    }),
  setPanelTab: (panelTab) => set({ panelTab }),
  pushNotice: (text, options) => {
    const busy = options?.busy === true
    const at = Date.now()
    set({ notice: { text, at, busy, details: options?.details } })
    if (busy) {
      /* A request can stall. Normally its outcome replaces a busy notice long before the timeout. */
      setTimeout(() => {
        if (get().notice?.at === at) set({ notice: null })
      }, BUSY_NOTICE_MAX_MS)
      return
    }
    const duration = options?.details ? 10_000 : 5000
    setTimeout(() => {
      const cur = get().notice
      /* only clear our own notice — a newer one restarts the clock */
      if (cur && !cur.busy && Date.now() - cur.at >= duration - 100) set({ notice: null })
    }, duration)
  },
  setLimitWall: (limitWall) => set({ limitWall }),
  allowanceChanged: () => set((s) => ({ allowanceVersion: s.allowanceVersion + 1 })),
  requestFlyTo: (frameId) => {
    const s = get()
    const frame = s.canvas?.frames.find((f) => f.id === frameId)
    if (frame && s.canvas) s.setActivePage(framePageId(s.canvas, frame))
    set({ flyTo: { frameId, at: Date.now() } })
  },
  requestFlyToPoint: (x, y) => set({ flyTo: { point: { x, y }, at: Date.now() } }),
  /* a thread opens in place of an element picked in its frame */
  setOpenCommentThread: (id) =>
    set((s) => {
      const frameId = id && s.comments.find((c) => c.id === id)?.frameId
      return { openCommentThreadId: id, ...(frameId && frameId === s.selectedElement?.frameId ? NO_PICK : {}) }
    }),
  requestImageCrop: (frameId, selector) => set({ cropRequest: { frameId, selector, at: Date.now() } }),
  clearCropRequest: () => set({ cropRequest: null }),
  requestComposerFocus: () => set({ composerFocusAt: Date.now() }),
  setComposerDraft: (canvasId, text) =>
    set((s) => ({
      composerDrafts: { ...s.composerDrafts, [canvasId]: text },
      /* Keep send failures visible across tab changes until the draft changes. */
      composerSend: s.composerSend?.status === 'error' ? null : s.composerSend,
    })),
  setComposerSend: (composerSend) => set({ composerSend }),
  select: (id, opts) => get().selectMany(id ? [id] : [], opts),
  toggleSelect: (id, opts) =>
    set((s) => {
      const selectedIds = s.selectedIds.includes(id) ? s.selectedIds.filter((x) => x !== id) : [...s.selectedIds, id]
      return frameSelection(s, selectedIds, opts)
    }),
  selectMany: (ids, opts) => {
    const state = get()
    const frame = state.canvas?.frames.find((f) => f.id === ids[ids.length - 1])
    if (frame && state.canvas) state.setActivePage(framePageId(state.canvas, frame))
    set((s) => frameSelection(s, ids, opts))
  },
  /* the Frame tool opens its templates in the properties slot */
  setTool: (tool) => {
    if (!toolAllowed(tool, roleOf(get()))) return
    if (tool === 'comment') get().showCommentPins()
    set({ ...(tool === 'frame' && roomForPanel()), ...(tool !== 'select' && tool !== 'zoom' && NO_SECTIONS), tool })
  },
  setRole: (role, approver) =>
    set((s) => {
      if (!s.canvas) return {}
      const demoted = !roleAllows(role, 'edit')
      return {
        canvas: { ...s.canvas, role, approver },
        tool: toolAllowed(s.tool, role) ? s.tool : 'select',
        /* an open Design panel or Inspector would keep offering edits */
        ...(demoted ? { inspectorOpen: false, elementPanelOpen: false } : {}),
      }
    }),
  setPanMode: (panMode) => set({ panMode }),
  setFileDragging: (fileDragging) => set({ fileDragging }),
  setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
  showInspector: () => set((s) => (s.propertiesClosed ? s : { ...roomForPanel(), inspectorOpen: true })),
  setPagePanelOpen: (pagePanelOpen) => set({ ...(pagePanelOpen && roomForPanel()), pagePanelOpen }),
  openCtxMenu: (ctxMenu) => set({ ctxMenu }),
  closeCtxMenu: () => set({ ctxMenu: null }),
  setCommentDrag: (commentDrag) => set({ commentDrag }),
  setHoveredLayer: (hoveredLayer) =>
    set((s) =>
      s.hoveredLayer?.frameId === hoveredLayer?.frameId && s.hoveredLayer?.selector === hoveredLayer?.selector
        ? s
        : { hoveredLayer },
    ),
  /* re-pointing at the primary keeps the set (the frame resolving a pick
     lands here too); any other element starts a set of its own */
  setSelectedElement: (selectedElement) =>
    set((s) =>
      s.selectedElement?.frameId === selectedElement?.frameId &&
      s.selectedElement?.selector === selectedElement?.selector
        ? s
        : {
            selectedElement,
            selectedElements: selectedElement ? [selectedElement.selector] : [],
            ...(selectedElement && NO_SECTIONS),
          },
    ),
  /* `only` collapses a set onto the element — a plain click on one that is
     already picked */
  pickElement: (el, only = false) =>
    set((s) => {
      if (!el) return s.selectedElement || s.elementPanelOpen ? NO_PICK : s
      const same = s.selectedElement?.frameId === el.frameId && s.selectedElement?.selector === el.selector
      const collapse = only && pickedSelectors(s).length > 1
      if (same && (s.elementPanelOpen || s.propertiesClosed) && !collapse) return s
      return same && !collapse
        ? { elementPanelOpen: true }
        : { selectedElement: el, selectedElements: [el.selector], ...panelOnPick(s) }
    }),
  toggleElement: (el) =>
    set((s) => {
      const picked = s.selectedElement?.frameId === el.frameId ? pickedSelectors(s) : []
      if (!picked.includes(el.selector)) {
        return {
          selectedElement: el,
          selectedElements: [...picked, el.selector],
          ...panelOnPick(s),
        }
      }
      const rest = picked.filter((x) => x !== el.selector)
      const primary = rest.at(-1)
      return primary ? { selectedElement: { frameId: el.frameId, selector: primary }, selectedElements: rest } : NO_PICK
    }),
  pickElements: (frameId, selectors) => {
    const primary = selectors.at(-1)
    if (!primary) return
    set((s) => ({
      selectedElement: { frameId, selector: primary },
      selectedElements: selectors,
      ...panelOnPick(s),
    }))
  },
  setElementPanelOpen: (elementPanelOpen) => set({ elementPanelOpen }),
  closeProperties: () => {
    writeFlag(PROPERTIES_CLOSED_KEY, true)
    set({ elementPanelOpen: false, propertiesClosed: true, inspectorOpen: false })
  },
  openElementPanel: () => {
    writeFlag(PROPERTIES_CLOSED_KEY, false)
    set({ ...roomForPanel(), elementPanelOpen: true, propertiesClosed: false })
  },
  openInspector: () => {
    writeFlag(PROPERTIES_CLOSED_KEY, false)
    set({ ...roomForPanel(), inspectorOpen: true, propertiesClosed: false })
  },
  setLayersOpen: (layersOpen) => {
    if (readCanvasLayout() !== 'narrow') {
      layersChoice = layersOpen
      writeFlag(LAYERS_OPEN_KEY, layersOpen)
    }
    set(layersOpen ? { ...roomForPanel(), layersOpen } : LAYERS_CLOSED)
  },
  resetLayersOpen: () => set(layersOpenAtRest() ? { layersOpen: true } : LAYERS_CLOSED),
  setAgentsOpen: (agentsOpen) => set({ ...(agentsOpen && roomForPanel()), agentsOpen }),
  setLayersTab: (layersTab) => set({ layersTab }),
  /* Find opens a collapsed panel for as long as it is open: that is not the person's choice of panel, so the saved
     flag keeps theirs */
  openFind: (mode) =>
    set((s) => ({
      ...roomForPanel(),
      find: { mode, panelWasShut: s.find?.panelWasShut ?? !s.layersOpen },
      findStep: null,
      layersOpen: true,
      layersTab: 'layers',
    })),
  closeFind: () => set((s) => (s.find ? (s.find.panelWasShut ? LAYERS_CLOSED : { find: null }) : s)),
  setFindQuery: (findQuery) => set({ findQuery }),
  /* Find steps from the Layers tab, so another tab gives way to it */
  requestFindStep: (dir) => set({ findStep: dir, layersTab: 'layers' }),
  /* hidden guides cannot stay selected: Delete would remove one unseen */
  toggleUiHidden: () => set((s) => ({ uiHidden: !s.uiHidden, ...(s.uiHidden ? {} : { selectedGuideId: null }) })),
  setPrototypeMode: (prototypeMode) => set({ prototypeMode }),
  /* every ordinary camera move (pan, zoom, fit, fly-to) is ours, so it ends a follow */
  setViewport: (viewport) => {
    useCamera.setState({ viewport, source: 'local' })
    const s = get()
    if (s.following || s.followedAgent) set(UNFOLLOW)
  },
  /* fires on every pointermove during a drag — skip the no-op transitions
     so unsnapped drags don't render the (empty) guide layer each frame */
  setSnapGuides: (snapGuides) =>
    set((s) => (snapGuides.length === 0 && s.snapGuides.length === 0 ? s : { snapGuides })),
  toggleRulers: () =>
    set((s) => {
      writeFlag(RULERS_KEY, !s.rulers)
      return { rulers: !s.rulers, ...(s.rulers ? { selectedGuideId: null } : {}) }
    }),
  toggleOutlines: () =>
    set((s) => {
      setOutlines(!s.outlines)
      return { outlines: !s.outlines }
    }),
  requestCollapseLayers: () => set({ layersCollapseAt: Date.now() }),
  showCommentPins: () => {
    if (!get().viewOptions.comments) get().toggleViewOption('comments')
  },
  toggleViewOption: (name) =>
    set((s) => {
      const viewOptions = { ...s.viewOptions, [name]: !s.viewOptions[name] }
      writeViewOptions(viewOptions)
      /* nobody comments on a canvas that hides its pins: the new one would not show */
      return { viewOptions, ...(!viewOptions.comments && s.tool === 'comment' && { tool: 'select' }) }
    }),
  selectGuide: (selectedGuideId) =>
    set((s) => (s.selectedGuideId === selectedGuideId ? s : { selectedGuideId, ...(selectedGuideId && NO_SECTIONS) })),
  setGuideLocal: (id, guide) =>
    set((s) => {
      if (!s.canvas) return {}
      const guides = s.canvas.guides ?? []
      const next = !guide
        ? guides.filter((g) => g.id !== id)
        : guides.some((g) => g.id === id)
          ? guides.map((g) => (g.id === id ? guide : g))
          : [...guides, guide]
      return {
        canvas: { ...s.canvas, guides: next },
        ...(!guide && s.selectedGuideId === id ? { selectedGuideId: null } : {}),
      }
    }),
  setStream: (frameId, actor) =>
    set((s) => {
      const streams = { ...s.streams }
      if (actor) streams[frameId] = actor
      else delete streams[frameId]
      return { streams }
    }),
  flash: (frameId, color) => {
    set((s) => ({ flashes: { ...s.flashes, [frameId]: { color, at: Date.now() } } }))
    setTimeout(() => {
      const cur = get().flashes[frameId]
      if (cur && Date.now() - cur.at >= 1150) {
        set((s) => {
          const flashes = { ...s.flashes }
          delete flashes[frameId]
          return { flashes }
        })
      }
    }, 1200)
  },
}))

function frameSelection(s: State, selectedIds: string[], opts?: SelectionOptions): Partial<State> {
  const selectedId = selectedIds.at(-1) ?? null
  const sameFrame = selectedId === s.selectedId
  if (sameFrame && selectedIds.length <= 1 && !s.selectedSectionId) return { selectedIds }
  return {
    selectedIds,
    selectedId,
    ...NO_SECTIONS,
    inspectorOpen: !!selectedId && (sameFrame || !!opts?.keepInspector) && s.inspectorOpen,
    selectedElement: null,
    elementPanelOpen: false,
  }
}

const NO_PICK: Partial<State> = { selectedElement: null, selectedElements: [], elementPanelOpen: false }

/** The pick once somebody else's version of its frame is among `frames`. With no layer left the frame is let go of too,
 *  or the next ⌫ would take all of it. */
export function pickAfter(s: State, frames: readonly Frame[] = []): Partial<State> {
  if (!s.selectedElement) return {}
  const { frameId } = s.selectedElement
  const htmlIn = (list: readonly Frame[] = []) => list.find((f) => f.id === frameId)?.html
  const [before, after] = [htmlIn(s.canvas?.frames), htmlIn(frames)]
  if (!before || after === undefined || before === after) return {}
  const picked = pickedSelectors(s)
  const selectors = followPicks(before, after, picked, hasLocalEdit(frameId))
  const primary = selectors.at(-1)
  if (primary) {
    if (selectors.join() === picked.join()) return {}
    return { selectedElement: { frameId, selector: primary }, selectedElements: selectors }
  }
  if (s.writingIn === frameId) return NO_PICK
  const others = s.selectedIds.filter((id) => id !== frameId)
  return { ...frameSelection(s, others), ...NO_PICK }
}

/** Use the primary pick when there is no explicit multi-selection. */
export function pickedSelectors(s: Pick<State, 'selectedElement' | 'selectedElements'>): string[] {
  const primary = s.selectedElement?.selector
  if (!primary) return []
  return s.selectedElements.at(-1) === primary ? s.selectedElements : [primary]
}

export function pickedIn(frameId: string): string[] {
  const s = useStore.getState()
  return s.selectedElement?.frameId === frameId ? pickedSelectors(s) : []
}

/** Tells later whether the selection is still the one it is now. What a click asked a frame
 *  answers late on a busy page: a pick made meanwhile is the newer one, and stays. */
export function holdSelection(): () => boolean {
  const { selectedIds, selectedElement, selectedElements } = useStore.getState()
  return () => {
    const now = useStore.getState()
    return (
      now.selectedIds === selectedIds &&
      now.selectedElement === selectedElement &&
      now.selectedElements === selectedElements
    )
  }
}

/** The caller's role on the open canvas. A canvas without one (an older
 *  server) is treated as editable; the server enforces it either way. */
export function roleOf(s: Pick<State, 'canvas'>): CanvasRole {
  return s.canvas?.role ?? 'edit'
}

export function canEditOpenCanvas(s: Pick<State, 'canvas'>): boolean {
  return roleAllows(roleOf(s), 'edit')
}

export function canCommentOpenCanvas(s: Pick<State, 'canvas'>): boolean {
  return roleAllows(roleOf(s), 'comment')
}

/** May the caller mark the open canvas's frames approved? Editors may, unless
 *  the workspace keeps approval to approvers (server/workspaces/access.ts canApproveCanvas). */
export function canApproveOpenCanvas(s: Pick<State, 'canvas'>): boolean {
  return canEditOpenCanvas(s) && s.canvas?.approver !== false
}

/** Select, Hand and the Comment tool for commenters; every tool for editors. */
export function toolAllowed(tool: Tool, role: CanvasRole): boolean {
  if (isCreationTool(tool)) return roleAllows(role, 'edit')
  if (tool === 'comment') return roleAllows(role, 'comment')
  return true
}

/** Respect an explicit close even when the selection changes. */
function panelOnPick(s: State): Partial<State> {
  return {
    ...NO_SECTIONS,
    elementPanelOpen: !s.propertiesClosed,
    ...(s.propertiesClosed && { inspectorOpen: false }),
  }
}

/** A selected frame that landed on another page than the one shown is let go. */
function offPage(s: State, frameId: string, pageId: string): Partial<State> {
  if (!s.selectedIds.includes(frameId) || pageId === s.activePageId) return {}
  return {
    selectedIds: s.selectedIds.filter((id) => id !== frameId),
    selectedId: null,
    selectedElement: null,
    inspectorOpen: false,
    elementPanelOpen: false,
  }
}

/** Approval belongs to the room. Keep its rendering counter only when the versions agree. */
function mergeRead(held: Frame, read: Frame): Frame {
  const { rendered, approval, ...rest } = held
  const { approval: _actorApproval, ...fields } = read
  return {
    ...rest,
    ...fields,
    ...(approval !== undefined ? { approval } : {}),
    ...(rendered !== undefined && read.updatedAt === held.updatedAt ? { rendered } : {}),
  }
}

function withHtml(frame: Frame | WireFrame, canvas: ClientCanvas | null): Frame {
  if (typeof frame.html === 'string') return frame as Frame
  const kept = canvas?.id === frame.canvasId ? canvas.frames.find((f) => f.id === frame.id)?.html : undefined
  return { ...frame, html: kept ?? '' }
}

function withoutPage(pages: Record<string, true>, pageId: string): Record<string, true> {
  const { [pageId]: _dropped, ...rest } = pages
  return rest
}
