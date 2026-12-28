# Folders, user groups and approvers

A workspace used by several teams needs lanes: marketing sees marketing, sales sees sales, an exec folder nobody else
sees, admins see everything; people who only look, people who edit, and separate people who sign designs off; and no
canvas made by a member or their agent falling into a personal space nobody else can see. Folders hold the canvases,
user groups hold the people, and a folder is shared with people and groups the way Figma, Miro, Canva and Notion do it.

## Model

- **Folders** (`folders`, `shared/folders.ts`, `server/workspaces/folders.ts`) belong to a workspace. `canvases.folder_id` files a
  canvas in one; null is the workspace's top level. Folders nest (`parent_id`, ten levels at most), but access is set
  on **top-level folders only**: a subfolder is for sorting and follows its top-level folder. So the check is one hop
  from the canvas to its top folder, and nobody has to work out why one subfolder is visible and its sibling is not.
- A top-level folder has an `access` level for the workspace's other members: `none` (private: hidden from everyone
  it is not shared with), `view`, `comment` or `edit` (null in the column, the default: a new folder is as open as the
  top level until an admin changes it).
- **Grants** (`folder_grants`) share a top-level folder with a person or a **user group** at `view`, `comment`,
  `edit` or `approve`. `approve` edits like `edit` and may also sign frames off where the workspace keeps approval to
  approvers.
- **User groups** (`user_groups`, `user_group_members`) are named sets of a workspace's members. Someone added to or
  removed from a group gains or loses what it was given. Deleting a group deletes its grants.
- Folders, grants and groups live in Postgres alone. A change is stored before it is answered, and `canvasRole` reads
  what reaches a person from there, kept for at most 10 s (`server/workspaces/accessReads.ts`).

## Who may do what on a canvas

`canvasRole` (`server/workspaces/access.ts`) is the highest of everything that applies; nothing takes access away.

- A personal canvas: its owner edits; invited members get their invite's role.
- A workspace canvas: the workspace's owner and admins `approve` everywhere, private folders included. A member gets
  the canvas's top-level folder's role for them (its `access`, or their own and their groups' grants, whichever is
  more), or `edit` on the top level. A folder that is gone gives nothing (fails closed).
- **Inside a workspace, having made a canvas grants nothing by itself.** A person removed from the workspace, or from
  a folder's people, loses the canvases they made there. This is the offboarding rule: the work stays the
  workspace's. (It replaces "removing a member leaves them the canvases they own".)
- An invite to one canvas (`canvas_members.role`: `view`, `comment` or null for `edit`) and the share link add to that.
- What only the owner may do (link access, the Community listing) takes the owner with durable edit (`ownsCanvas`), so
  an owner who lost the folder or the workspace cannot use the share link to keep that say. Inviting, changing an
  invite's role and removing someone is `canManageCanvas`: that owner, or a workspace owner or admin; anyone may
  remove themselves.
- `hasDurableCanvasAccess(user, canvas, need = 'edit')` counts everything but the share link; its callers
  (sync keys, webhooks, automations, live activities, duplicating) keep edit. A copy lands beside its source when the
  copier may add there; a folder's canvas copied by someone who may not (invited to the one canvas) goes to their
  personal space, and is refused where their workspace keeps every canvas, so a copy is never seen by more people
  than its folder lets.
- `canManageCanvas` (delete, move, invite, set invite roles): the owner while they can still edit it, or a workspace
  owner or admin.

## Approvers

`workspaces.approvals`: `editors` (null, the default: anyone who can edit approves, as before) or `approvers`. With
approvers, `canApproveCanvas` allows the workspace's owner and admins and people whose folder role is `approve`;
canvases on the top level are approved by admins only. Enforced on `PUT /api/frames/:id/approval`, MCP
`set_frame_approval` and the resident tool of that name, which all act as a person: an agent on an editor's account
cannot sign its own work off. The canvas GET, the room's `init` and every `role` message carry `approver`, and the
Inspector's toggle and the frame menu's item are disabled without it.

## Personal canvases off

`workspaces.personal_canvases`: `allowed` (null) or `off`. Off, for that workspace's members:

- `POST /api/canvases` and MCP `create_canvas` without a workspace or folder file the canvas in that workspace's top
  level (`workspaces.personalCanvasHome`); a member of two such workspaces has to say which (400
  `personal_canvases_off`).
- A duplicate of a canvas outside the workspace, and a Community copy, go there too.
- A canvas in the workspace cannot move to a personal space (403 `personal_canvases_off`).
- Canvases already in someone's personal space stay there, and the signup canvas is still personal.

## Who changes what

- Any member adds a top-level folder; anyone who can edit a folder adds subfolders in it.
- Only workspace owners and admins change a top-level folder's `access` and grants, rename or delete a top-level
  folder, and manage groups. Anyone who can edit in a subfolder renames or deletes it.
- Only an empty folder is deleted (409 `folder_not_empty`), so deleting never shows its canvases to more people.
- Moving a canvas into or out of a folder (`PUT /api/canvases/:id/folder`) takes `canManageCanvas` and the right to
  add canvases where it goes.
- Any change to who may see what in a workspace (folder access, grants, groups, a member's role or departure, the
  approval setting) refreshes every open room in it (`refreshRoomRoles`: new role and approver flag, 4403 for anyone
  left out) and pings the members' dashboards.

## Lists and mail

`canvasesFor` (`server/workspaces/access.ts`) lists the canvases a person has for good, so Home, ⌘K search, MCP `list_canvases`
and the resident agent's cross-canvas reads never show a private folder's canvases. Comment emails go to the owner,
invited people and workspace members only while they have durable access, so a share link at any level never mails a
private folder's comments to the rest of the workspace; someone who wrote in the thread through the link keeps hearing
of it while the link lets them in. The @mention list only names people with durable access.

A component library in a private folder (top-level `access` `none`) serves only the canvases under that same folder;
anywhere else in the workspace (its top level, a folder open to everyone) it serves the whole workspace. The
workspace's Libraries pane lists each person the libraries they can open.

## API

- `GET|POST /api/workspaces/:id/folders`, `GET|PATCH|DELETE /api/workspaces/:id/folders/:folderId`,
  `PUT /api/workspaces/:id/folders/:folderId/grants { principalType, principalId, role | null }`.
- `GET|POST /api/workspaces/:id/groups`, `PATCH|DELETE /api/workspaces/:id/groups/:groupId`,
  `PUT|DELETE /api/workspaces/:id/groups/:groupId/members/:userId`.
- `PATCH /api/workspaces/:id { approvals, personalCanvases }`.
- `POST /api/canvases { folderId }`, `PUT /api/canvases/:id/folder { folderId | null }`,
  `POST /api/canvases/:id/members { email, role }`, `PATCH /api/canvases/:id/members/:userId { role }`.
- MCP: `list_folders`, `create_canvas { folder_id }`, `list_canvases` rows carry `folder_id` / `folder_name`.
  `create_folder { name, workspace_id | parent_id }`, `update_folder { folder_id, name }` and
  `delete_folder { folder_id }` (empty folders only) follow the folder routes' rules, and
  `move_canvas { canvas_id, folder_id | null }` the canvas folder route's (`server/agents/mcp/tools/folders.ts`).
  `delete_canvas { canvas_id, name }` is the canvas delete route's (owner or a workspace admin) and also
  takes the canvas's exact name, so a wrong id deletes nothing. Sharing (access, grants, groups) and moving
  a folder under another stay out of MCP. All of these are MCP-only: a resident run is scoped to its canvas
  (`agentToolParity.test.ts`).

## UI

- Home: the open workspace's top-level folders in the rail; folder tiles above the canvases; a folder view with its
  path, access line, subfolders, New folder, Share and Rename / Delete; New canvas, prompts and imports land in the
  folder in view when the person may add there; "Move to folder…" on a canvas's menu.
- The folder Share dialog: what everyone else in the workspace can do, the people and groups it is shared with and
  their roles, editable by admins and read-only for everyone else. A subfolder shows its top folder's.
- Workspace → Groups (owners and admins); Workspace → Settings: who can approve frames, personal canvases.
- The canvas Share dialog: a role per invite, and the folder's access line for a canvas in a folder.

## Not built

SCIM or identity-provider group sync, a "closed" folder people ask to join, per-subfolder access, moving folders,
groups in @mentions, free viewer seats, and a per-person default folder for agents.

Tests: `tests/folders.test.ts` (REST, room and MCP), `tests/workspaces.test.ts` (top level and offboarding).
