import { MAX_CANVAS_NAME } from '../../../../shared/pages.ts'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { store } from '../../../canvas/store.ts'
import { TOOL_SHAPES } from '../../agentToolShapes.ts'
import { canvasesFor, folderAccess, folderRoleFor, mayFileIn } from '../../../workspaces/access.ts'
import { workspaceActive } from '../../../workspaces/workspaceBilling.ts'
import * as workspaces from '../../../workspaces/workspaces.ts'
import { isWorkspaceMember, workspaceRolesOf } from '../../../workspaces/workspaceMembers.ts'
import * as folders from '../../../workspaces/folders.ts'
import * as persist from '../../../db/persist.ts'
import { canvasOverview, isCompactCanvasView } from '../../canvasOverview.ts'
import { text, err } from '../responses.ts'
import { agentName, type ToolContext } from '../context.ts'

export function registerCanvasTools(server: McpServer, ctx: ToolContext): void {
  const { owner, ownerId, canvasFor, noCanvas, withRepoCardsNotice, arrive, sharedHandler, previewMeta, withPreview } =
    ctx

  server.registerTool(
    'list_canvases',
    {
      title: 'List canvases',
      description:
        "List the connected user's design canvases with their ids and names — personal ones, ones shared with them, and every canvas in their workspaces they may open (workspace_id / workspace_name set, and folder_id / folder_name for one filed in a folder).",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    /* '' matches no ownerId: a session without a user sees nothing */
    async () => {
      const listed = await canvasesFor(ownerId ?? '')
      /* a canvas not in memory is counted from the table, never opened for a list */
      const unloaded = listed.filter((m) => !store.canvasIfLoaded(m.id)).map((m) => m.id)
      const [stored, folderNames, workspaceNames] = await Promise.all([
        unloaded.length ? persist.guidelineCounts(unloaded) : new Map<string, number>(),
        folders.folderNames(listed.flatMap((m) => m.folderId ?? [])),
        workspaces.workspaceNames(listed.flatMap((m) => m.workspaceId ?? [])),
      ])
      return text(
        listed.map((m) => ({
          ...m,
          ...(m.workspaceId ? { workspace_id: m.workspaceId, workspace_name: workspaceNames.get(m.workspaceId) } : {}),
          ...(m.folderId ? { folder_id: m.folderId, folder_name: folderNames.get(m.folderId) } : {}),
          guidelinesCount: store.canvasIfLoaded(m.id)?.guidelines?.length ?? stored.get(m.id) ?? 0,
        })),
      )
    },
  )

  server.registerTool(
    'list_folders',
    {
      title: 'List workspace folders',
      description:
        "List the folders of the connected user's workspaces that they may open: id, name, workspace, parent folder, and their role in it (view, comment, edit or approve). A new canvas goes in a folder with create_canvas's folder_id, which needs edit or approve, and an existing one with move_canvas; create_folder, update_folder and delete_folder add, rename and remove folders. What a folder holds is visible only to the people it is shared with.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        workspace_id: z.string().optional().describe('Only this workspace’s folders'),
      },
    },
    async ({ workspace_id }) => {
      const ids = [...(await workspaceRolesOf(ownerId ?? '')).keys()].filter(
        (id) => !workspace_id || id === workspace_id,
      )
      const [theirs, ofThem, workspaceNames] = await Promise.all([
        folderAccess(ownerId),
        folders.foldersIn(ids),
        workspaces.workspaceNames(ids),
      ])
      return text(
        ids.flatMap((id) =>
          ofThem
            .filter((folder) => folder.workspaceId === id)
            .flatMap((folder) => {
              const role = theirs.role(folder.id)
              if (!role) return []
              return [
                {
                  id: folder.id,
                  name: folder.name,
                  workspace_id: id,
                  workspace_name: workspaceNames.get(id),
                  ...(folder.parentId ? { parent_id: folder.parentId } : {}),
                  role,
                  can_add_canvases: theirs.mayFileIn(id, folder.id),
                },
              ]
            }),
        ),
      )
    },
  )

  /* ChatGPT shows this when several Doop accounts are connected — the
     `openai/profile` flag marks it as the one that tells them apart. */
  server.registerTool(
    'get_profile',
    {
      title: 'Get the connected account',
      description:
        'Return the Doop account this connection is signed in as (stable id and display name). Read-only; use it to confirm whose canvases you are working on.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { 'openai/profile': true },
      inputSchema: {},
      outputSchema: { id: z.string(), name: z.string() },
    },
    async () => {
      if (!ownerId) return err('this connection is not signed in to a Doop account')
      const profile = { id: ownerId, name: owner ?? '' }
      return { content: [{ type: 'text' as const, text: JSON.stringify(profile) }], structuredContent: profile }
    },
  )

  server.registerTool(
    'create_canvas',
    {
      title: 'Create a canvas',
      description:
        'Create a new design canvas. Returns the canvas id, which is part of the shareable URL (/c/<id>). Pass workspace_id (from list_canvases) to create it inside a shared workspace, and folder_id (from list_folders) to file it in one of its folders, where only the people the folder is shared with see it. A workspace that keeps every canvas (no personal canvases) takes it when you pass neither.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        name: z.string().trim().min(1).max(MAX_CANVAS_NAME).describe('Canvas name'),
        workspace_id: z.string().optional().describe('Create inside this shared workspace'),
        folder_id: z.string().optional().describe('File it in this folder of the workspace (list_folders)'),
        agent_name: agentName.optional(),
      },
    },
    async ({ name, workspace_id: workspaceArg, folder_id: folderArg }) => {
      /* a client that fills in every optional field sends '' for one it leaves
         out: that is no workspace named, never a way round personal canvases off */
      const workspace_id = workspaceArg || undefined
      const folder_id = folderArg || undefined
      const folder = folder_id ? await folders.getFolder(folder_id) : undefined
      if (folder_id && (!folder || !(await folderRoleFor(ownerId, folder.id))))
        return err(`no folder with id ${folder_id}`)
      if (folder && workspace_id && folder.workspaceId !== workspace_id)
        return err(`folder ${folder.id} is not in workspace ${workspace_id}`)
      const home = workspace_id || folder ? null : await workspaces.personalCanvasHome(ownerId ?? '')
      if (home === 'ambiguous')
        return err(
          'your workspaces keep every canvas (no personal canvases): pass workspace_id to say which one this goes in (list_canvases shows them)',
        )
      const workspaceId = workspace_id ?? folder?.workspaceId ?? home?.workspaceId
      if (workspaceId) {
        const ws = await workspaces.getWorkspace(workspaceId)
        if (!ws || !(await isWorkspaceMember(ws.id, ownerId))) return err(`no workspace with id ${workspaceId}`)
        if (!(await workspaceActive(ws.id)))
          return err(`workspace "${ws.name}" needs a Team plan before canvases can be added`)
      }
      if (folder && !(await mayFileIn(ownerId, folder.workspaceId, folder.id)))
        return err(`this account may only view the folder "${folder.name}": it cannot add canvases there`)
      /* owned by the connecting user — an ownerless canvas would be invisible
         on every dashboard (and was once visible on all of them) */
      const canvas = await store.createStoredCanvas(name, ownerId, workspaceId, folder?.id)
      return text({
        id: canvas.id,
        name: canvas.name,
        url: `/c/${canvas.id}`,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        ...(folder ? { folder_id: folder.id } : {}),
      })
    },
  )

  server.registerTool(
    'update_canvas',
    {
      title: 'Rename a canvas',
      description:
        'Rename a canvas: the name on its tab, in the dashboard and in get_canvas. Everyone viewing it sees the new name at once. Pages are renamed with set_canvas_pages, frames with update_frame.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.update_canvas,
        agent_name: agentName,
      },
    },
    sharedHandler('update_canvas'),
  )

  server.registerTool(
    'get_canvas',
    {
      title: 'Get a canvas and its frames',
      _meta: previewMeta('Reading the canvas…', 'Canvas loaded'),
      description:
        'For large canvases, use view="pages" for page IDs and counts or view="layout" for frame positions and sizes. Use list_sections for each flow’s frame IDs and nested sections. Add query to find frames by name. The default full overview includes the design system, canvas name, pages (id, name, prototype start frame), the frame statuses its workspace uses (frameStatuses: id, name, category), any ruler guides people placed (`rulerGuides`: canvas coordinates at the top level, from the frame\'s top-left on each frame), and its frames with pageId, position, size, status (the status\'s name), statusCategory and who set it (not the HTML — use get_frame for that). Categories: draft, review, approved (signed off, OK to build) and done (implemented); only approved and done are sign-off. Pass page_id to see one page\'s frames only; filter status to a status name or a category (approved finds screens approved for implementation). Use this to see the current layout before adding or editing frames. Pass your agent_name so people on the canvas see you are there.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.get_canvas,
        agent_name: agentName.optional(),
      },
    },
    async ({ canvas_id, agent_name, ...input }) => {
      const c = await canvasFor(canvas_id, 'view')
      if (!c) return noCanvas(canvas_id)
      const overview = await canvasOverview(c, input, 'mcp')
      if (!overview.ok) return err(overview.error)
      arrive(canvas_id, agent_name)
      // A preview duplicates the frame list and reads HTML to tell whether each frame is empty.
      const compact = isCompactCanvasView(input.view)
      const result = await withRepoCardsNotice(text(compact ? JSON.stringify(overview.data) : overview.data), canvas_id)
      return compact ? result : withPreview(result, canvas_id, overview.shown)
    },
  )
}
