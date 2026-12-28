# Comments

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Comments

- Only one pin is open at a time. An outside click, Escape or another pin closes it. A pan leaves it open.
  Unsent replies and picked mentions stay in memory while the canvas is open and the thread is unresolved.
- Hover or focus a pin to preview its comment. The preview and open thread share an author color adjusted for contrast.
- Edit your own message in an open pin (`CommentThread`, `PATCH /api/comments/:id`). Save or Ctrl/Cmd+Enter
  corrects it, Escape cancels. The server requires comment access and the author's account. Agent requests and
  agent replies stay read-only. Only people start threads. Older replies lack `authorKind` and stay read-only
  because an MCP reply can carry its payer's account id. Saves preserve the sequence of recognized mentions
  and check the previous `editedAt` to avoid overwriting a newer edit. An edit broadcasts the same comment id
  with an inline (edited) label in the pin, keeping its pin, order and replies. No new post event, mail, agent work or activity
  entry. Pending digests use corrected wording. Sent mail and the original activity excerpt remain as posted.
  Tests: `canvasCommentsRoute.server.test.ts`, `commentNotifications.test.ts`, `commentReplies.test.ts`,
  `commentsPanel.test.tsx`, `commentThreadStack.browser.test.ts`.
- Blocked people (`server/workspaces/userBlocks.ts`): a comment or reply that mentions, or answers a thread of, someone who
  blocked its author is refused (403, over REST and MCP `reply_to_comment`), and the author's comments are left out
  of that person's email. How a block is made: Community safety in [accounts-and-billing.md](accounts-and-billing.md).
- Comments in memory (`server/canvas/actions/commentLog.ts`, `persist.readComments`): a canvas's newest 100 comments are in memory while
  the canvas is in use, never from boot. Callers of `server/canvas/actions.ts` use actions that read them
  when they are not in memory: `actions.comments(canvasId)`, `actions.comment(id)` (which finds the canvas from the
  comment's id in the table and opens it) and the changes (`addCanvasComment`, `addElementComment`, `replyToComment`,
  `openThread`, `resolveComment`, `moveComment`, `retryComment`), all async. The synchronous readers stay inside
  `server/canvas/actions/`, so no caller can see a canvas's comments as missing because it forgot to load them. The room join
  reads them beside the page it opens on, so pins show as the canvas opens; `/api/comments/:id/*` finds the comment
  while working out what the route loads (`commentRouteTarget`). Once read, posting, replying, moving and resolving
  work on memory, stored and then broadcast as their operation commits. A resident sweep asks the table whether
  the canvas has an open request for an agent (`loadAgentComments`) before reading them, so `wake()` over every
  canvas a person can edit reads none for the rest; a run's own claimed comments are then settled in memory.
  `evictIdleComments` drops a canvas's comments with the frame-HTML sweep once nobody has asked for them for
  `CANVAS_IDLE_MS`, the canvas is idle (`store.isBusy`: no page in memory, nothing reading, holding or using it) and
  no commit on it is on its way (`committing`, `server/db/writes/commitQueue.ts`). At boot one statement fails the requests an
  agent had claimed and not finished, and the legacy selectors are read alone. `/healthz/store` counts the canvases with
  comments in memory (`comments`). Tests: `commentsOnDemand.server.test.ts`, the cold read in
  `commentHandBack.test.ts`.
- Comment anchors (`shared/comments.ts`): an element comment is `frameId` + `elementId` (the
  element's `data-doop-id`) + `snippet`; a frame comment is `frameId` + design-px `x`/`y` and no
  `elementId` (the Comment tool makes one on the frame's background, or from its name, which
  outlines the whole frame on hover and pins the comment just inside its top-left corner); a canvas comment is `pageId` + world `x`/`y`. One whose element is gone keeps the
  frame and snippet only and is listed without a pin. The browser still sends the runtime's
  positional selector (plus `elementId` when the element already wears one, and always the
  point); the server stamps and stores the id. `frame/FrameComments.tsx` places pins by
  `doop:locate` on `[data-doop-id="…"]`. Comments stored before element ids carry their old
  selector in the `selector` column, which `actions.backfillElementIds` resolves once after the
  server starts listening (reading each one's canvas's comments for it), frame by frame with awaited, ordered writes (the stamped frame, then
  the comments naming its ids); unresolvable paths become lost anchors, a row that throws or a
  frame write that fails is logged and left for the next boot. Tests: `elementIdBackfill.test.ts`.
- Agents answer in the thread (`server/agents/resident/comments.ts`): a resident run about `@mentioned` comments
  posts its closing summary as the agent's reply in each thread (one message per thread) before
  resolving it, and a failed run posts the reason and marks the comment failed for a retry
  (`settleComments`). The kickoff lists each comment's id, and the resident has
  `reply_to_comment` and `resolve_comment` as tools (`replyInThread`: this canvas only, never
  metered, a resident `@mention` in the agent's words becomes a plain name through
  `withoutMentions` so it cannot queue itself); a thread the agent answered itself gets no
  second reply from the summary. A question the agent needs answered first is
  `reply_to_comment` with `awaiting_answer`: when the run ends the request is handed back
  (`actions.handBackComment`: unclaimed, no longer an agent item in memory and in its row, the thread open), so the
  person's `@mention` answer queues fresh work carrying the whole conversation. MCP agents have
  had the same two tools all along. Tests: `residentComments.test.ts`, `agentToolParity.test.ts`.
- People in comments (`shared/personMentions.ts`, `server/canvas/canvasPeople.ts`, `src/components/MentionPicker.tsx`):
  a mention is `@` plus the person's account name in the text (`@Ana Souza`, longest name first,
  no case, a name ends where no letter, combining mark, digit or `_` follows). Typing `@` in the
  composer, a thread reply or the Comments panel's reply lists the canvas's people (owner,
  members, workspace members, from `GET /api/canvases/:id/people`, comment role, names and faces
  only, asked again whenever a field mounts) and, for editors, its agents; the thread draws
  mentions in brand, and bare `http(s)://` and `www.` addresses as links that open in a new tab
  (`src/lib/linkify.ts`, less a sentence's trailing punctuation; a click in a Comments panel row
  opens the link, not the thread). Names are not unique, so the picker sends the ids it picked as `mentions`
  beside the text (the latest pick of a name in the draft; an agent picked over a person
  named like its handle rides as `agent:<id>`, so the agent gets it). The routes, MCP `reply_to_comment` and the resident's reply resolve the text
  once (`checkCommentRecipients` → `resolvePersonMentions`) against everyone eligible (those
  people plus the thread's authors) before any filtering: a name several people share reaches
  only the picked ones, and nobody when none was picked. The result's `roleText` (people
  blanked out) is what the agent matcher, the edit-access check and the meter read, so
  `@Doop Fan` is not `@doop`; the resident strips agent mentions only outside people's
  (`withoutAgentMentions`). The ids ride the `comment.created` / `comment.replied` event, and
  `commentNotifications.ts` emails each at once (`mentionEmail`) and leaves them out of that
  comment's digest. The author, someone who switched comment emails off, a banned account or
  someone who lost access is not written to. Comment links (`src/lib/commentLink.ts`, the shape
  of `server/lib/links.ts`'s `commentLink`): "Copy link to comment" on a pin's right-click menu, an
  open Comments panel row's, and the link button in the thread footer, beside Resolve when available. Opening one,
  `Stage` follows the root to its current frame, not the one the link names. Tests:
  `personMentions.fast.test.ts`, `linkify.fast.test.ts`, `commentLink.fast.test.ts`, the `@mentions` cases in
  `commentNotifications.test.ts`, the picker cases in `commentsPanel.test.tsx`, the mention and
  `/people` cases in `canvasCommentsRoute.server.test.ts`, the person case in `residentComments.test.ts`.
- Comment pins move by drag (`src/lib/commentMove.ts`, gesture in `CommentPin`): anyone who may
  comment drags a thread's root pin; a ghost rides the pointer in the world layer
  (`CanvasComments`), above every frame, since the pin itself sits inside a clipped frame surface.
  On release the drop point is resolved in order: the topmost visible frame under it is probed
  (`doop:probe`) for an element, else the frame as a whole at that design point, else the canvas
  at that world point, so a thread changes kind either way (element → canvas comment and back).
  `PATCH /api/comments/:id/anchor` (comment role; `CommentAnchorInput` in `shared/comments.ts`)
  re-anchors the root and its replies together and broadcasts each; a drop on the same anchor
  sends nothing, Esc mid-drag puts the pin back. A move the server was too busy for is sent again only
  while the thread is still where it was moved from. Tests: `commentMove.fast.test.ts`,
  `canvasCommentsRoute.server.test.ts`, `elementIds.fast.test.ts`, the drag case in `drawingGeometry.browser.test.ts`.

## Comment email

- Comment email (`server/canvas/commentNotifications.ts`) tells people about comments and replies they were not on the
  canvas to see. It listens to the canvas event bus (`server/canvas/events.ts`,
  [Outbound webhooks](integrations-and-analytics.md#outbound-webhooks)) for `comment.created` and `comment.replied`, so
  REST and MCP comments both count. A resolve sends no email, being low signal for the person who left the comment; it
  is a webhook event instead.
- Who gets it (`recipientsFor`): the canvas's owner, invited members, the members of its workspace, and everyone who
  already wrote in the thread, which is the only lasting trace a share-link visitor leaves. All of them only while they
  can open the canvas, where the share link counts for the thread's writers alone. The author of a person's comment is
  left out. An agent's reply also goes to the account that ran it, which did not type the words.
- When: a review comes as a burst, so each person's mail for a canvas is held for `COALESCE_MS` (2 minutes) and sent as
  one plain-text digest. Held mail is in memory only and a restart inside the window drops it, which is acceptable for a
  courtesy email. Someone the comment `@mentions` is mailed at once instead (People in comments, above).
- At send time everything is checked again: nothing goes to someone who lost access, was banned or switched comment
  emails off (`mailableForComments`), or for a deleted canvas, and comments by someone the recipient blocked are left
  out. An edited comment is quoted in its latest wording.
- Links open the thread: `/c/<canvasId>?frame=<frameId>&comment=<rootId>`, with `?page=` instead of `?frame=` for a
  canvas comment, always with the root's id since only roots have pins.
- Delivery is SMTP (`server/ops/mailer.ts`). Without `SMTP_HOST` nothing is queued.
- The switch (`server/accounts/notificationPrefs.ts`, table `notification_prefs`): a row exists only for someone who
  changed it, and no row means on. `GET` and `PUT /api/notifications` (`shared/notifications.ts`) also answer
  `emailConfigured`, so Settings → Your account can say why the switch does nothing on a server without SMTP.
- Tests: `commentNotifications.test.ts`, `notificationPrefs.test.ts`, `canvasEvents.test.ts` (the bus).
