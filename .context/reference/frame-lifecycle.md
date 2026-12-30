# Frame statuses and version history

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Statuses

- Every frame is in one status of its canvas (`shared/frameStatuses.ts`). A status has an id, a name, a color and one of
  four fixed categories: `draft`, `review`, `approved` (signed off, OK to build) and `done` (implemented). Every rule
  reads the category, never the name, so a workspace can rename and add statuses without breaking sign-off, automations
  or agents.
- The defaults are Draft, Ready for review, Approved and Implemented. A workspace's admins set its own list (Workspace →
  General, `FrameStatusesCard.tsx`, `PUT /api/workspaces/:id/frame-statuses { statuses }`, null for the defaults;
  `workspaces.frame_statuses`): at most 20, names of at most 40 characters, ids and names unique, at least one in each
  category. Personal canvases use the defaults.
- When a list changes no frame is rewritten: one whose status is gone reads as the first status of its category.
- A canvas goes by the list held with its workspace (`server/canvas/heldWorkspaces.ts`, read from Postgres when the
  canvas opens). A change is read again and sent to the open editors (`frame-statuses`), so they end on the list stored
  last. `GET /api/canvases/:id/frame-statuses` answers it alone.
- A frame's status is its `approval` record (`FrameApproval` in `shared/types.ts`, the `frames.approval` JSON column):
  `statusId`, `category`, who set it (`approvedBy`, `approvedByUserId`, and `approvedVia` when an agent did it for
  them), when (`approvedAt`) and the version they saw (`approvedFrameUpdatedAt`). A frame in the first draft status has
  no record. Each record also carries the older `status` (`ready_for_dev`, `needs_review`, `draft`), which older clients
  and agents still read; a record with nothing but that reads as `approved`, `review` or `draft`.
- Tests: `frameStatuses.test.ts` (the rules), `frameStatuses.server.test.ts` (who may change a list, how it reaches
  canvases and agents), `frameStatusList.test.ts` and `frameStatusesCard.test.tsx` (the settings card).

## Sign-off

- Entering an `approved` or `done` status signs off the current design. An actual change of the frame's HTML, width or
  height then sends it to the first `review` status (`approvalAfterDesignChange` in `shared/frameFields.ts`), whoever
  made it: a person, an agent, a stream, a sync or a restore. The record keeps the lost sign-off as `reopened`, and the
  editor shows "Changed since approval" with who had approved.
- Renaming, moving (to another page too), rotating, restacking, hiding, locking and writes that change nothing keep the
  sign-off, and so do Doop's own rewrites: a token change that restyles the frame, a component it uses changing, an
  element id stamped for a comment or link.
- Duplicated frames, pages and canvases start without a status. Restoring a design does not restore its sign-off; a
  person approves it again.
- `PUT /api/frames/:id/approval` takes `statusId`, or the older `status: ready_for_dev | draft`, and requires
  `expectedUpdatedAt`: a frame that has moved on answers 409, so nobody signs off a design they have not seen. It takes
  edit access and, where the workspace keeps approval to approvers, being one (403 `not_approver`,
  [Approvers](access.md#approvers)). An unknown status is 400, and a sign-off while an agent streams into the frame, or
  its write is played back, is 409. Who approved comes from the session, and no other frame write can set the record.
  The change is an activity line.
- In the editor, the Inspector's Development section has a status menu grouped by category (`FrameApprovalControl`), and
  the frame's context menu sets the status of every selected frame. The frame's title and its Layers row carry a badge
  once it has left the first draft status (`FrameApprovalBadge`).
- The editor waits for the server before it shows a new status and reports what failed, a partly failed selection
  included (`setFramesStatus` in `src/lib/frameApproval.ts`). It offers no sign-off while the frame streams or has
  changes unsaved: `src/lib/frameSaves.ts` counts each frame's queued drafts and requests in flight, so a sign-off
  cannot race the Inspector's 700 ms autosave.
- Agents read the status. `get_canvas` lists the canvas's `frameStatuses` and, with `get_frame` and the resident agent's
  reads, gives each frame's `status` (its name), `statusCategory`, `approvalStatus` (the older value) and `approval`.
  `get_canvas` filters frames by `status` (a name or a category) or the older `approval_status`. The guide tells agents
  that only `approved` and `done` are human sign-off, to read a frame again before building it, and that a sign-off
  assigns no work.
- Agents set it only when a person asks: MCP `set_frame_approval` and the resident tool of that name take a status by
  name, category or older value and run the `agent-approval` canvas write. The status is recorded as the person's (the
  MCP connection's account, or whoever asked for the resident run), with the agent as `approvedVia`; the activity line
  is the agent's ("moved … to Approved for Alex"). That person needs edit access and approver rights. A sign-off during
  a stream or playback is refused.
- A resident run holding work an automation queued (`runState.automated`) may not change a status, so an approval
  workflow cannot approve its own drafts and start itself again. Otherwise a status an agent sets starts automations
  like any other ([integrations-and-analytics.md](integrations-and-analytics.md#automations)).
- Tests: `frameApproval.server.test.ts` (access, attribution, version conflicts, activity, what reopens a sign-off,
  agents, copies, restores, a restart), `residentApproval.test.ts`, `approvalAutomations.test.ts`,
  `frameApprovalControl.test.tsx` (pending and failed saves, streamed and unsaved changes, late answers, partly failed
  selections).

## Version history

Agents replace whole documents, and the browser's undo (`src/lib/history.ts`) is local to one tab and never reverts
someone else's work. So the server keeps the designs a frame had, and people and agents can put one back.

- History is kept per burst of edits, not per write (`server/canvas/actions/versions.ts`): a stream's chunks, an agent's
  tweak right after its redesign and a person typing in the Inspector are each one burst. What is filed is the HTML and
  size a burst starts from. Each burst's result is thus filed once, when the next begins, and the frame on the canvas is
  the open burst's.
- A full replace always opens a burst: `set_frame_html` (`replace: true`, however much of the old document it keeps), a
  stream's opening chunk, a restore, and any other write that shares less than half of the old or the new document with
  the other. What two documents share is their common start plus their common end (`sharedSpan` in `playback.ts`), the
  measure that also decides between playing a write back and changing it in place.
- A tweak, such as `edit_frame_html`, an element-panel edit or Inspector typing, joins the open burst when the same
  actor (name and kind) last wrote the frame within 2 minutes (`BURST_IDLE_MS`), and opens one otherwise. An agent's
  tweak also opens one when no version of the frame was filed in the last 30 s (`AGENT_VERSION_MS`), so each step of an
  agent's work can be restored away.
- A stream's later chunks and its settling, and a component rendered into the frame again, follow the 2-minute rule
  alone.
- A version is attributed to the burst that wrote it. Bursts live in memory, so the first write to a frame after a
  restart files what it replaces under the frame's own `updatedBy` and `updatedAt`, with no `saved_by_kind` (person or
  agent). An empty design, as of a frame created to be streamed into, is not filed.
- Storage (`frame_versions`, on actor canvases too): HTML, size, author and time, the newest 50 per frame
  (`MAX_FRAME_VERSIONS` in `server/db/persist/frameVersions.ts`). Nothing is stored when the newest version already has that HTML at
  that size, as after a burst that ended where it began. Deleting a frame or canvas deletes its versions; a duplicate
  starts with none.
- Versions are written behind the answer, in a queue per frame (`server/db/writes/versionQueue.ts`), except a direct
  property edit (`server/canvas/frames/serverPropertyEdit.ts`), which stores its version with the edit; on an actor
  canvas the actor keeps that version until Postgres has it. A deletion waits its turn in that queue, or a late write
  would put history back. Listing waits for the frame's queued writes, and shutdown for all of them.
- A version keeps the frame's source: component instances as references ([frame-storage.md](frame-storage.md)). A
  preview (`versionAsShown`) and a restore render them from the canvas's components as they are now, not as they were
  then.
- Restoring (`restoreFrameVersion` in `server/canvas/actions/restore.ts`; a large design on a worker,
  `server/canvas/frames/frameRestore.ts`) ends any stream or playback on the frame, files the design it replaces, so a
  restore can be undone, and writes the version's HTML and size. Name and position stay. Putting back the design the
  frame already has writes nothing.
- REST: `GET /api/frames/:id/versions` (newest first, without HTML) and `GET …/versions/:versionId` take view access,
  `POST …/versions/:versionId/restore` edit. A version id counts only on its own frame. The restore answers the frame,
  the design it `replaced` and `replacedByAgent`. The browser's undo entry is made from `replaced`, since its own copy
  holds only part of a design that is being played back.
- MCP and the resident agent have `list_frame_versions` and `restore_frame_version`, and the guide points agents to them
  when a person asks for the previous version.
- The dialog (`src/components/FrameHistoryModal.tsx`) opens from the frame's context menu, the Inspector's footer, the
  main menu and ⌘K. It lists the current design and each version, and previews one at its own size in a sandboxed iframe
  that runs no scripts. Someone who cannot edit browses without restoring, and undo reverts a restore.
- Not built: comparing two versions side by side, naming or pinning one, restoring name and position, and snapshots of a
  whole canvas.
- Tests: `frameVersionBursts.test.ts` (what opens a burst), `frameVersions.server.test.ts` (REST, attribution, access, a
  restart), `restoreVersions.test.ts` (restoring on a worker), `residentFrameVersions.test.ts`.
