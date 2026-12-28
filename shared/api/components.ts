import { z } from 'zod'
import type { DeleteResult, InstanceChange, RestoreResult, UpdateResult } from '../componentCommands.ts'
import type { PropertyCommand, ReferenceChange } from '../componentPropertyCommand.ts'
import {
  PROP_TYPES,
  type ComponentCode,
  type ComponentDef,
  type ComponentSnapshot,
  type LibraryChange,
  type WireComponentDef,
} from '../components.ts'
import { keyed } from '../schemaFields.ts'
import type { Frame } from '../types.ts'
import { actor, anyNumber, anyText, orDefault, orIgnored, readByWrite } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* A component's props and its code: also the input of the agents' tools (server/agents/componentTools.ts),
   which is who the descriptions are for. */

export const propSchema = z.object({
  name: z.string().describe('Lowercase, it becomes an attribute: "label", "tone", "show-icon"'),
  type: z.enum(PROP_TYPES).optional().describe('text (default), image, link, boolean, or enum with options'),
  default: z.string().optional().describe('enum and boolean only; text-like defaults are the template content'),
  options: z
    .array(z.string())
    .optional()
    .describe('enum values. An enum sets data-<name> on the root, for CSS to key on'),
  description: z.string().optional().describe('When to use it, in a line'),
})

export const codeSchema = z
  .object({
    path: z.string().max(500).optional().describe('Source file or package, e.g. "src/components/ui/button.tsx"'),
    name: z.string().max(200).optional().describe('Export name, e.g. "Button"'),
    snippet: z.string().max(4000).optional().describe('How it is used in code, or how props map to it'),
  })
  .describe('Where this lives in code, read by whoever implements a design that uses it')

const described = z.object({
  name: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  props: z.array(propSchema).optional(),
  code: codeSchema.optional(),
  html: z.string().optional(),
  css: z.string().optional(),
})

/** Components by id or name; all of them when it is left out. */
const picked = z.object({ components: z.array(z.string().max(200)).max(500).optional() })

/** A component as an answer has it: put through `wireComponent`. One straight from the store still
 *  has its earlier revisions, and does not compile as this. */
type Wire = WireComponentDef & { history?: undefined }
type Wired<Result extends { component: ComponentDef }> = Omit<Result, 'component'> & { component: Wire }

/** What the server says about a component beyond the definition itself; agents are told more of it
 *  (`componentDetail`, server/canvas/components/componentActions.ts). */
interface ComponentInfo {
  id: string
  name: string
  signature: string
  description?: string
  usage: string
  instances: number
  main_missing?: boolean
  code?: ComponentCode
  library_update_available?: { from_rev: number; to_rev: number; canvas_id: string }
  rev: number
  usage_by_frame: { id: string; name: string; instances: number; approved: boolean }[]
}

/** A sheet of the component in HTML, or a picture of it once there is one. */
export type ComponentPreview = { html: string; width: number; height: number; variants: number } | { image: string }

export interface ComponentLibrary {
  id: string
  name: string
  /** a library the canvas's workspace has published, rather than a canvas to copy from */
  library?: boolean
  /** a canvas to copy from: when it was last edited, the frame Home shows for it,
   *  and whether someone else owns it */
  updatedAt?: number
  previewFrameId?: string
  shared?: boolean
  /** a canvas to copy from that could not be read just now: listed without its components */
  unavailable?: boolean
  components: {
    id: string
    name: string
    signature: string
    description?: string
    usage: string
    code?: ComponentCode
    instances: number
    /** a published library's version of the component; absent on a canvas to copy from */
    rev?: number
  }[]
}

export interface CommunityComponent {
  id: string
  name: string
  signature: string
  description: string
  dependencies: string[] | null
  localName?: string
  conflict?: string
}

export interface LibraryChangeEntry {
  id: string
  name: string
  change: LibraryChange
}

/** A canvas as a library: what it has published, and what publishing now would change. */
export interface LibraryStatus {
  /** whether this canvas has published anything */
  library: boolean
  changes: LibraryChangeEntry[]
  published_at?: number
  published_by?: string
}

/** A canvas and its workspace's library: may it have one, what it has published,
 *  and which of its linked components have a newer published state. */
export interface CanvasLibrary extends LibraryStatus {
  /** whether this server sells plans at all; off on a self-hosted one */
  billing: boolean
  entitled: boolean
  blocked?: 'no_workspace' | 'plan_required'
  workspaceId?: string
  /** the workspace lets this viewer publish (it may keep that to its owner and admins) */
  canPublish: boolean
  /** linked components with a newer publication to pull; a summary leaves the count out */
  updates: { id: string; name: string; instances?: number }[]
  /** as a library: the canvases using it that are on an older publication */
  behind?: { id: string; name: string; components: string[] }[]
}

export interface LibraryConsumerUpdate {
  canvas_id: string
  canvas_name: string
  /** the linked components brought up to the publication */
  updated: string[]
  /** frames that show the update: rendered again from their components, and written only
   *  where what they store changed too */
  frames_changed: number
  /** always 0: a frame following its components keeps its sign-off (2026-11-12). Kept so
   *  readers of the report do not break */
  approvals_withdrawn: number
}

export interface LibrarySkippedConsumer {
  /** absent for a canvas the account cannot open */
  canvas_id?: string
  canvas_name?: string
  /** `not_reached`: the update stopped at an earlier canvas, and left this one as it was */
  reason: 'no_edit_access' | 'failed' | 'not_reached'
  message: string
}

/** What "Update everywhere" did, canvas by canvas. */
export interface LibraryUpdateReport {
  library: { canvas_id: string; canvas_name: string }
  canvases: LibraryConsumerUpdate[]
  skipped: LibrarySkippedConsumer[]
}

/** A property edit that is in. `patch` is the change to the frame's stored source, for an editor
 *  that can compose the frame from it; `frame` the whole frame, when a patch does not serve. */
interface PropertyEdited {
  kind: 'committed' | 'repeated'
  changed: boolean
  version: number
  frame?: Frame
  patch?: { frame: Omit<Frame, 'html'>; reference: ReferenceChange; digest: string }
}

/** A canvas's components, the library it shares with its workspace, and the instances in frames. */
export const componentRoutes = {
  /** the ones in use: the deleted ride along in the canvas itself */
  'GET /api/canvases/:id/components': { answer: json<ComponentInfo[]>() },
  'POST /api/canvases/:id/components': {
    /** made from an element of a frame, which becomes its main, or from `html` */
    body: described.extend({
      frameId: z.string().optional(),
      element: z.string().optional(),
      autoProps: z.boolean().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
    }),
    /** `frames`: the element's, as the write left it, so an editor can undo it as one step.
     *  `converted` stays, always empty, for an editor loaded before replace_matching went: it reads
     *  it after every create, and would report a made component as a failure. Remove it in a later
     *  release */
    answer: json<{ component: Wire; frames?: Frame[]; converted: [] }>(),
  },
  'PATCH /api/canvases/:id/components/:componentId': {
    body: described.extend({
      code: codeSchema.nullable().optional(),
      find: z.string().optional(),
      replace: z.string().optional(),
      expectedRev: z.number().optional(),
    }),
    answer: json<Wired<UpdateResult>>(),
  },
  /** a soft delete: no frame changes, instances keep their markup, and it can be undone */
  'DELETE /api/canvases/:id/components/:componentId': { answer: json<DeleteResult>() },
  'POST /api/canvases/:id/components/:componentId/undelete': { answer: json<Wired<RestoreResult>>() },
  /** its kept earlier revisions, oldest first: not part of the canvas the room sends */
  'GET /api/canvases/:id/components/:componentId/revisions': {
    answer: json<{ rev: number; revisions: ComponentSnapshot[] }>(),
  },
  /** back to one of them, as a new revision */
  'POST /api/canvases/:id/components/:componentId/restore': {
    body: z.object({ rev: anyNumber }),
    answer: json<Wired<UpdateResult>>(),
  },
  /** every instance turned into plain markup, in the background */
  'POST /api/canvases/:id/components/:componentId/detach-instances': {
    answer: json<{ queued: boolean; instances: number; frames: number }>(),
  },
  /** what it was copied or linked from, pulled again */
  'POST /api/canvases/:id/components/:componentId/sync': {
    answer: json<{ component: Wire; updated: boolean }>(),
  },
  /** `library`: the component as that canvas last published it, before this one uses it */
  'GET /api/canvases/:id/components/:componentId/preview': {
    query: z.object({ thumbnail: orIgnored(z.literal('1')), library: orIgnored(z.string()) }),
    answer: json<ComponentPreview>(),
  },
  'POST /api/canvases/:id/components/import': {
    body: z.object({ sourceCanvasId: anyText, component: anyText }),
    answer: json<Wire>(),
  },
  /** what the canvas can take components from: its workspace's libraries first, then (unless
   *  `published`) every other canvas the person can open */
  'GET /api/canvases/:id/component-libraries': {
    query: z.object({ published: orIgnored(z.literal('1')) }),
    answer: json<ComponentLibrary[]>(),
  },
  /** what a listed community canvas offers this one, and a version of it to copy by */
  'GET /api/canvases/:id/community-components/:listing': {
    answer: json<{ components: CommunityComponent[]; version: string }>(),
  },
  'POST /api/canvases/:id/community-components/:listing': {
    body: z.object({ selected: z.array(z.string().max(200)).min(1).max(500), version: z.string().length(64) }),
    answer: json<{ count: number }>(),
  },
  'GET /api/canvases/:id/library': {
    query: z.object({ summary: orIgnored(z.literal('1')) }),
    answer: json<CanvasLibrary>(),
  },
  'POST /api/canvases/:id/library/publish': {
    body: picked,
    answer: json<{ published: LibraryChangeEntry[]; removed: LibraryChangeEntry[]; library: LibraryStatus }>(),
  },
  'DELETE /api/canvases/:id/library': {
    body: picked,
    answer: json<{ unpublished: { id: string; name: string }[]; library: LibraryStatus }>(),
  },
  /** pull the library's latest publication into every canvas of the workspace using it */
  'POST /api/canvases/:id/library/update-consumers': { answer: json<LibraryUpdateReport>() },
  /** `usedBy`: how many canvases use it; `behind`: how many of those are on an older publication */
  'GET /api/workspaces/:id/libraries': {
    answer:
      json<{ id: string; name: string; components: number; publishedAt: number; usedBy: number; behind: number }[]>(),
  },
  'POST /api/frames/:id/instances': {
    body: z.object({
      component: anyText,
      props: orDefault(keyed(z.string())),
      /** inside or beside this element (its id, or a selector); the end of the page without it */
      target: orDefault(z.string()),
      position: orIgnored(z.enum(['append', 'prepend', 'before', 'after'])),
    }),
    answer: json<{ frame: Frame; instanceId: string }>(),
  },
  'PATCH /api/frames/:id/instances': {
    body: z.object({
      changes: z.preprocess(
        (sent: InstanceChange[]) => (Array.isArray(sent) ? sent : []),
        z.array(
          readByWrite<InstanceChange>().refine(
            (change) => typeof change?.instanceId === 'string',
            'every change needs an instanceId',
          ),
        ),
      ),
      actor,
    }),
    /** `missing`: the instances that were not in the frame any more */
    answer: json<{ frame: Frame; missing: string[] }>(),
  },
  /** one guarded edit, which is safe to send again. Refused with its own `kind` and `reason` */
  'PATCH /api/frames/:id/component-property': {
    body: z.object({
      command: readByWrite<PropertyCommand>(),
      includeFrame: orIgnored(z.literal(true)),
      /** 1: a patch will do instead of the frame */
      framePatch: orIgnored(z.literal(1)),
      actor,
    }),
    answer: json<PropertyEdited>(),
  },
} satisfies RouteTable
