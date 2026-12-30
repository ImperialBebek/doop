# Canvas access

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

Who can open a canvas and what they may do on it. Sign-in, accounts and plans are in
[accounts-and-billing.md](accounts-and-billing.md); frame statuses are in [frame-lifecycle.md](frame-lifecycle.md).

## Roles

- What a person may do (`canvasRole` in `server/workspaces/access.ts`, levels in `shared/canvasRole.ts`): `view`,
  `comment`, `edit` or nothing. It is the highest of everything that applies, and nothing takes access away.
  - A personal canvas, or one whose workspace is gone: its owner edits.
  - A workspace canvas: the workspace's owner and admins get everything, private folders included. A member gets their
    role in the canvas's top-level folder ([Folders and user groups](#folders-and-user-groups)), or `edit` on the
    workspace's top level. A folder that is gone, or is another workspace's, gives nothing, so its canvases fail closed.
  - An invite to the one canvas adds its own role (`canvas_members.role`: `view`, `comment`, or null for `edit`). It
    takes an existing Doop account.
  - The share link adds its level ([Share links](#share-links)).
  - A canvas without an owner, from before accounts, is `edit` for anyone signed in, so it can be claimed.
- Inside a workspace, having made a canvas grants nothing by itself. Someone removed from the workspace, or from a
  folder's people, loses the canvases they made there: the work stays the workspace's.
- Durable access (`hasDurableCanvasAccess(user, canvas, need = 'edit')`, `canvasesHeld`) counts everything but the share
  link. It gates what would outlive a visit: sync keys, GitHub connections, webhooks, automations, Live Activities and
  duplicating.
- What only the owner may do, the share link's level and the Community listing, takes the owner with durable edit
  (`ownsCanvas`), so an owner who lost the folder or the workspace cannot use the share link to keep that say. Deleting,
  moving, inviting, changing an invite's role and removing someone is `canManageCanvas`: that owner, or an owner or
  admin of its workspace. Anyone may remove themselves.
- Instance admins get no role from being admins: the gate is shared with MCP, where such a rule would hand an admin's
  agents every canvas. They have their own routes, and reach a canvas by viewing as its owner.
- Tests: `canvasRole.test.ts` (the access matrix, what room messages need, stored values), `access.server.test.ts`,
  `workspaces.server.test.ts` (the top level, and what someone removed loses).

## What each role reaches

- REST (`requireCanvas` and `requireFrame` in `server/http/middleware/canvasAccess.ts`): routes use the gates
  `canvas(need)`, `frame(need)` and `durableCanvas` in `server/http/middleware/gates.ts`. `need` is a required argument,
  so a route that forgets it does not compile. A role too low answers 403 with the caller's `role`; no access at all
  answers 403 without one.
  - `view`: the canvas, its members, sync flow, guideline history, frame versions, screenshots, PDF exports, activity,
    fonts and agents.
  - `comment`: writing, replying to and resolving comments, and the list of people to mention.
  - `edit`: everything else that writes, and the canvas's skills.
- An @mention of an agent makes a comment a command that agent carries out on frames, so a comment or reply that
  mentions one needs `edit`, over REST and in MCP `reply_to_comment`.
- The WebSocket room (`server/realtime/join.ts`): a join is given its role on `init.canvas.role`, with `approver`
  ([Approvers](#approvers)), and keeps it until its access changes. Every inbound message is checked against it
  (`roomMessageNeeds`): joining, loading pages, `cursor` and `viewport` need `view`; `editing`, `typing` and
  `frame:drag` need `edit`, and so does any message the function does not name, so a new type is closed until it is
  placed. A join below edit starts neither the demo nor the resident agent's waiting cards.
- MCP (`canvasFor` and `frameFor` in `server/agents/mcp/context.ts`): `need` is required here too. Reads take `view`,
  comment threads `comment`, every other write `edit`, including `set_status`, `save_decision` and `get_feedback`.
  Waiting feedback is claimed into results, and the `set_status` nudge added, only for an agent that can edit. A refusal
  on a canvas the account can read names the role it has. The run-scoped MCP of resident runs
  (`server/models/routes/localAgent.ts`, `geminiCloudMcp.ts`) takes `edit` and an account that is not banned.
- The editor below edit (`roleOf`, `canEditOpenCanvas`, `canCommentOpenCanvas`, `toolAllowed` in `src/lib/store.ts`) is
  read-only: Select and Hand, plus Comment for `comment`; frames select but do not move, resize or take text edits.
  Import, the Inspector and element panel, the agent composer, Connect AI and onboarding are gone, and the panel offers
  only its Comments tab, where a viewer reads threads without a reply field. Readers open on the Hand tool, with a "View
  only" or "Can comment" badge by the canvas name and a banner that says what the link allows (`AccessBanner`). The
  server enforces all of it regardless.
- Tests: `shareLinkRoles.server.test.ts` (REST and MCP writes refused to view and comment links, the @mention rule,
  `frame:drag` and `editing` not relayed, a live role change and disconnect).

## Share links

- Levels: a link grants `none` (private, the default), `view`, `comment` or `edit` to signed-in people who have no other
  access. `none` is stored as null in `canvases.link_access`, and a value the code does not know reads as private. The
  owner picks the level in the Share dialog.
- Changing a link, like any change of access, re-decides the canvas's room (`refreshRoomRoles` in
  `server/realtime/access.ts`): each connection is sent `{ type: 'role', role, approver }`, and one left with no access
  is closed with 4403.
- Link sharing off (`workspaces.link_sharing`, null for allowed) keeps a workspace's canvases to the team. Its owner and
  admins switch it in Workspace → General (`PATCH /api/workspaces/:id { linkSharing: 'allowed' | 'off' }`). A canvas's
  owner, invited people and members are not affected.
  - Every link in the workspace reads as `none`, whatever is stored (`sharedLinkLevel`), and its canvases go private and
    leave the Community gallery for good. Allowing sharing again reopens nothing.
  - Their rooms hear `canvas:sharing-closed`, so an open Share dialog follows, and link visitors are closed with 4403.
  - A new link (`PATCH /api/canvases/:id`) or listing (`PUT /api/canvases/:id/publish`) answers 403 `link_sharing_off`.
    A canvas moved into the workspace is made private in the move's own write. The gallery's list and copy routes skip
    such canvases.
  - The Share dialog disables the link picker, says why and hides the gallery listing.
- Switching link sharing off and deleting a workspace each change its canvases in Postgres, in the same transaction as
  the policy or the deletion, and find them there (`returning`). A listing waits for the policy
  (`persist.writeCanvasListing` reads it under a share lock) and no content save writes one, so none comes back. The
  server's copies follow: of every canvas in the workspace when sharing stops, a row made private by hand included
  (`closePublicSharing`, `server/canvas/canvasSharing.ts`), and of the moved ones when it is deleted (`detachWorkspace`).
- Tests: `workspaceLinkSharing.server.test.ts` (admins only, rooms closed, links and listings refused, a canvas moved
  in, switching back on).

## Guests

- Someone signed out may watch a canvas whose link is open at any level, and only watch (`guestCanvasRole`: `view`,
  never for a canvas without an owner). Commenting and editing need an account. Two things honour it: the room
  (`joinAsGuest` in `server/realtime/join.ts`) and `GET /api/canvases/:id/frame-views`
  (`server/canvas/routes/frameViews.ts`). The rest of REST and MCP need a session.
- A guest is silent: no presence, and nothing it sends is relayed. It gets the frames without the team's conversation.
  `init` has no comments, tasks, feedback, activity, decisions or proposals, no `guidelines`, `memberIds` or
  `memberRoles`, and presences without their `status` line, since an agent's status is its task's summary. `broadcast`
  skips the matching messages (`GUEST_HIDDEN` in `server/realtime/broadcast.ts`) and strips `status` from
  `presence:join`.
- A private canvas and a missing one close the join with the same 4401, so a guest cannot tell them apart; turning the
  link off closes a guest with 4403. On either the client sets `signInRequired` and `App.tsx` shows the sign-in form at
  the same URL.
- Only a page that opened signed out joins as a guest. One with an account open says so (`signedIn` on the join): when
  its session is gone the room closes it with 4401, whatever the link allows, and the browser goes to the sign-in page
  and back to the canvas after. A session that could not be read closes with 1011, and the browser tries again.
- `App.tsx` renders `CanvasPage guest` for `/c/<id>` and `PrototypePage guest` for its prototype player. There is no
  Share, Import, Export, settings or side panel, and `AccessBanner` offers Sign in and Sign up (`MobileGuestSheet` on a
  phone). A signup started there lands back on the link (`signupLanding` in `shared/firstCanvas.ts`), not on the
  account's first canvas.
- Tests: `guestCanvas.server.test.ts` (refusal, the view cap, what is withheld, silence, link off),
  `sessionRenewal.server.test.ts` and `lostSession.test.ts` (a signed-in page whose session is gone),
  `mobileGuestSheet.browser.test.ts`, `signupLanding.fast.test.ts`.

## Where access is read

- Every decision reads Postgres (`server/workspaces/accessReads.ts`), so a change made in the database applies without a
  restart. The person's side is their workspaces and roles, those workspaces' folders, and the folder grants that reach
  them or their groups; the canvas's side is its owner, share link, workspace (with its link-sharing and approval
  policies), folder and invites, in one query. Each person's side, and the canvases their requests read, are kept for at
  most 10 s (500 people, 50 canvases each), so a change made in the database applies within 10 s.
- Every access change made through the app (a canvas's owner, share link, workspace, folder and invites, its creation
  and deletion; workspaces, members, roles, policies, folders, grants and groups) is written to Postgres before memory
  changes and before it answers (`accessWrite`, which empties the cache once it lands): a write that fails changes
  nothing, broadcasts nothing, and answers 503 `access_not_saved` ("Couldn't save that change. Try again."; the shared
  `mustSave`, [canvas-writes.md](canvas-writes.md)). A new canvas's row is written before it is handed out
  (`store.createStoredCanvas`), so a canvas with no row gives nobody anything.
- A canvas row's access columns (`owner_id`, `link_access`, `workspace_id`, `folder_id`) are written only by the change
  that sets one, and only the columns it changed (`persist.writeCanvasAccess`, awaited before it answers), never by a
  content save, so neither a frame edit nor another access change puts back a value changed in the database
  (`tests/accessFromDatabase.server.test.ts`).
- A person's canvas list (Home, the search palette, MCP `list_canvases`, home activity: `canvasesFor`,
  `listedCanvasesFor`) holds the canvases they have for good. It reads the person once, then the rows of the canvases
  they own, are invited to or whose workspace they are in, from Postgres (`readCanvasesReaching`: the ids they are
  invited to first, then the rows through the `canvases` indexes on owner and workspace; a subquery in that `OR` would
  make Postgres read every canvas row), and decides each row as a single canvas is decided. Its name, last change, frame
  count and preview come from the server's copy, whose content saves reach the row a moment later, and for a canvas not
  in memory the frame count and preview come from its frames' rows, in one query for them all (`readListedFrames`).
- A loop over other canvases reads the person once and just those canvases' rows in one query (`canvasesAllowing`, share
  link included; `canvasesHeld`, for good): automations, Live Activities, waking the local agent on the canvases with
  work waiting that they may edit (theirs, and those an edit link opens), and the library routes. A tool that reaches
  other canvases as it goes (an agent's library tools) asks of each one as it reaches it (`canvasRole`, which needs only
  the id), and lists the person's canvases as Home does; a group of people on one canvas is one read (`durableHolders`,
  `readersOf`); MCP keeps what a tool's gate read for its notes.
- A room connection is given its role when it joins and keeps it, with no read per message; an access change through the
  app re-decides the rooms it touches, uncached, in one read (`refreshRoomRoles`, once the change is stored). A change
  made in the database is caught by a re-check every 30 s (`recheckOpenAccess` in `server/realtime/access.ts`): every
  open room and every actor ticket (`actorTicketHolders`, with the role each was given) is decided again, uncached, in
  one read (tickets by their canvas id alone, so the re-check opens no canvas); a connection hears only a role that
  changed and is closed (4403) when it has none, and an actor canvas where anyone's role changed closes its sockets,
  which reconnect with their new role. The re-check does not refresh the server's copy of a canvas's access columns.
  `POST /test/recheck-access` runs it at once for tests.
- Nothing may read access inside a database transaction: on PGlite it would wait for the transaction itself (automations
  read first).

## Workspace membership

- Workspace membership (`server/workspaces/workspaceMembers.ts`): everything that asks who is in a workspace, or in
  which role (`owner`, `admin`, `member`), reads `workspace_members` in Postgres, so a row written there by hand counts
  without a restart. The owner has a row too. A route on a workspace gets the caller's role from its gate (`workspace()`
  in `workspaces.ts`), which answers 404 to someone outside it.
- Every add goes through `addMember` (an accepted invite through `acceptInvite`, which does the same): a workspace
  admin's invite (`POST /api/workspaces/:id/members`), the default workspace at signup, or an instance admin's Admin →
  Accounts → Add to workspace (`GET /api/admin/workspaces`, `POST /api/admin/workspaces/:id/members` with
  `{ userId, role }`), which works on a workspace the admin is not in and keeps the plan gate (402). Each one applies at
  once, refreshes the member's canvas list and syncs the seats (tests in `tests/admin.server.test.ts`).
- An invite to an address without an account waits in `workspace_invites` and is accepted once that address is verified.
  Without a mailer nobody can verify one, so production refuses such an invite (404) and development accepts it at
  signup. One whose workspace has no live plan is kept, and honoured when the workspace gets one (`acceptInvites`,
  `acceptPendingInvitesFor`).
- Removing a member deletes their folder grants and group memberships in the same transaction. The owner cannot leave or
  hand the workspace over; they delete it. Deleting returns its canvases to their owners' personal spaces and cancels
  its subscriptions.
- Everything else a workspace has (members, invites, folders, groups, fonts, agents, skills) refers to its row by a
  foreign key that deletes with it, so Postgres removes all of it or nothing, and refuses what is added to a workspace
  that is gone. Its canvases refer to it and to their folder too, but outlive both: a key that is emptied, so a canvas is
  never made in or moved to a workspace or folder that is gone. A transaction that writes more than one of these takes the workspace's row first (`holdWorkspaceRow` in
  `server/db/writes/canvasRow.ts`), as deleting it does, so the two never wait on each other.
- A workspace's name and settings are read from Postgres and stored before they answer
  (`server/workspaces/workspaces.ts`): a write Postgres refuses changes nothing and answers 503 `not_saved`
  (`access_not_saved` for link sharing and approvals).

## Folders and user groups

Folders hold a workspace's canvases and user groups hold its people, so teams that share a workspace each see their own
work. Code: `shared/folders.ts`, `server/workspaces/folders.ts`, `server/workspaces/routes/folders.ts`,
`src/components/FolderModals.tsx`.

- Folders (`folders`): `canvases.folder_id` files a canvas in one, null being the workspace's top level. They nest
  (`parent_id`, `MAX_FOLDER_DEPTH` 10), but access is set on top-level folders only: a subfolder is for sorting and
  follows its top-level folder. The check is one hop from the canvas to that folder, and nobody has to work out why one
  subfolder is visible and its sibling is not.
- A top-level folder has an `access` level for the workspace's other members: `none` (hidden from everyone it is not
  shared with), `view`, `comment` or `edit` (stored as null, the default, so a new folder is as open as the top level
  until an admin changes it).
- Grants (`folder_grants`) share a top-level folder with a person or a user group at `view`, `comment`, `edit` or
  `approve`, which edits like `edit` and also approves ([Approvers](#approvers)). A member has the higher of the
  folder's `access` and their own and their groups' grants.
- User groups (`user_groups`, `user_group_members`; Workspace → Groups) are named sets of members. Joining or leaving
  one gains or loses what it was given, and deleting it deletes its grants.
- Who changes what: any member adds a top-level folder, and whoever can edit in a folder adds subfolders there and
  renames or deletes those below it. Only the workspace's owner and admins rename or delete a top-level folder, change
  its access and grants, and manage groups; every member can list the groups.
- Only an empty folder is deleted (409 `folder_not_empty`), so deleting one never shows its canvases to more people.
- Moving a canvas in, out or between folders (`PUT /api/canvases/:id/folder`) takes `canManageCanvas` and the right to
  add canvases where it goes (`mayFileIn`). Only a canvas's owner moves it into another workspace, where it lands on the
  top level; the owner or a workspace admin moves it out, to its owner's personal space
  (`server/canvas/canvasPlacement.ts`).
- A copy lands beside its source when the copier may add there (`copyHome`). Someone who may not, such as a person
  invited to one canvas of a folder, gets it in their personal space, or 403 `folder_copy_refused` where their workspace
  keeps every canvas, so a copy is never seen by more people than its folder allows.
- The server keeps no copy of folders for these reads: every read of a folder, grant or group is a query (a list is one,
  whatever its length), so a row changed in the database shows in the next answer, and only who may open what follows
  the 10 s above. What a frame write goes by of its workspace (folders, plan, statuses) is held while a canvas of it is
  open (`server/canvas/heldWorkspaces.ts`).
- Every change, a rename included, is stored before it answers and before anyone hears of it. One Postgres refuses
  changes nothing and answers 503: `not_saved` for a rename, `access_not_saved` for the rest, except that changing a
  folder's access or a grant, deleting a group and taking someone out of one answer a 500 that says what failed. What
  two requests at once could break is decided inside the write's transaction: a group's name is taken once per
  workspace, a folder nests ten deep at most, and none is deleted with something in it.
- A change of who may see what in a workspace (folder access, grants, groups, a member's role or departure, the approval
  setting) re-decides every open room on the server, since the database may file a canvas elsewhere than the server's
  copy does. It also closes the workspace's actor sockets, which reconnect, and pings its members' dashboards
  (`folders.onAccessChanged`).
- Lists and mail follow durable access: Home, ⌘K, MCP `list_canvases` and the libraries an agent lists never show a
  private folder's canvases to someone it is not shared with, and comment mail and the @mention list reach only people
  who have the canvas for good. Someone who wrote in a thread through the share link keeps hearing of it while the link
  lets them in. A resident run opens another canvas by its id where the person it works for has `view`, a share link
  included (`server/agents/resident/toolAccess.ts`).
- A component library in a private folder (top-level `access` `none`) serves only the canvases under that same folder;
  anywhere else in the workspace it serves the whole workspace (`serves` in
  `server/canvas/components/componentLibrary.ts`). `GET /api/workspaces/:id/libraries` lists each person the libraries
  they can open.
- Home shows folders in the rail and as tiles, with a folder view, its Share dialog (read-only for anyone but admins; a
  subfolder shows its top-level folder's) and "Move to folder…". New canvases, prompts and imports land in the folder in
  view when the person may add there.
- MCP has `list_folders`, `create_canvas { folder_id }`, folder ids and names on `list_canvases` rows, and in
  `server/agents/mcp/tools/folders.ts` `create_folder`, `update_folder` (its name), `delete_folder`, `duplicate_canvas`,
  `move_canvas` (to a `folder_id` or a `workspace_id`) and `delete_canvas`, which takes the canvas's exact name too, so
  a wrong id deletes nothing. They follow the routes' rules. Sharing a folder and managing groups stay out of MCP, and
  none of these is a resident agent's tool, since a run is scoped to its canvas (`agentToolParity.test.ts`).
- Not built: group sync from an identity provider, folders people can ask to join, access on a subfolder, moving a
  folder, groups in @mentions, free viewer seats, and a default folder per person for agents.
- Tests: `folders.server.test.ts` (REST, room and MCP), `folderWrites.server.test.ts` (refused and simultaneous writes).

## Approvers

- `workspaces.approvals`: `editors` (null, the default) lets anyone who can edit set a frame's status; `approvers` keeps
  it to the workspace's owner and admins and people whose folder role is `approve` (`canApproveCanvas`), so on the top
  level only the owner and admins approve. It covers every status change, not only a sign-off
  ([frame-lifecycle.md](frame-lifecycle.md)).
- REST (403 `not_approver`), MCP and the resident tool all check the person they act for, so with `approvers` an agent
  on an editor's account cannot sign its own work off. The canvas, the room's `init` and every `role` message carry
  `approver` to the editor, which disables its status controls.

## Personal canvases off

- `workspaces.personal_canvases`: `off` (null is `allowed`) sends a member's canvas made without a workspace (REST, MCP,
  duplicates, Community copies) to the workspace that keeps them, on its top level (`personalCanvasHome`). A member of
  two such workspaces has to say which (400 `personal_canvases_off`).
- Nothing moves out of it to a personal space (403 `personal_canvases_off`). Canvases already in someone's personal
  space stay there, and an account's first canvas is still personal.
