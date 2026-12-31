# Canvas actors as the writer

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## `run`

- The actor is the only writer of its canvas: it is filled once by `seed` and written only by commands
  (`run`) and browsers' edits (below). The actor commits the canvas write
  entry's commands itself: `run(command, settings, { requestId })` runs the very
  code `dryRun` runs and commits it in one transaction (an answer that is not `ok`, `needs` included, commits
  nothing; a rejection neither). Its request id is kept in `write_requests` in that transaction, with the answer
  slimmed of its documents (HTML, definitions, HTML replaced, a library carry's restyled frames), so the window of kept ids stays wide; a repeat
  (the request hashed as canonical JSON) is answered `repeated` from it and not run again, another command under
  the same id is refused (`request`). Only then does the revision move and every socket hear a small
  `committed-write` event (revision, source with request id, each frame's version and whether its HTML changed,
  the frames whose design changed, the activity lines; never a document). The window of kept ids is the last 100,
  a day and 8M characters of answers, emptied by `destroy`. Beside the answer it carries what the server files, best
  effort, in Postgres (`RunEffects`, `actors/actorRuns.ts`): each frame created, changed or deleted with its fields
  before and after (every frame write goes through `actors/actor-db/rows.ts`, which keeps a row's first state, its
  fields and HTML length, while a run captures, `capturingFrames`; the earlier HTML is read only by a write that
  carries new HTML, kept while one answer has room, else as its length and hash, and each such write, and a part
  of the command undone, records whether the HTML now differs from the original, so `htmlChanged` is the final
  state's; a created frame is `htmlChanged`), the stored HTML a version files (a write's replaced HTML; a stream's
  base whenever the command closes it, done chunk, settle or close, changed or not, read as its row goes and
  stored at rest; none per chunk) while the answer, counted first, leaves room (its length always), the frames whose HTML or size changed (`designChanged`: the server withdraws their sign-off) and
  the activity lines the command's own code said (`ActorComponentStore.log`). Tests: `tests/actorRuns.fast.test.ts` (the effects, in process), `tests/actorRun.test.ts`
  (the runtime).

## The server's side

- For an actor canvas (`isActorCanvas`), `runCanvasWrite` sends commands to its actor once the canvas is seeded
  (`server/canvas/actor/actorHost.ts`, `server/canvas/actor/actorWriters.ts`). `runOnActor` assigns ids and a seed, resolves `needs` and resends
  under the same request id. `run` and `renderedFrames` time out after 30 s. The server retries transient failures,
  including the runtime's `outcome_unknown` for a lost response body, under the same id. An actor refusal ends the request
  without a local write. Once the feeder applies the commit, the server reads the answer from memory as the local
  host does.

  **Order.** `deliver` keeps every revision once and in order: one at or below what memory holds is in already, one
  ahead of a missing revision waits for it, and a gap that does not fill (2 s) reads the canvas again from the
  actor (`recover`: its index, then every frame memory lacks or holds at another version); so does a call that
  failed every attempt or a commit that could not be applied, since the actor may have kept it, and a commit
  arriving while no baseline is known for a loaded canvas (the order replies arrive in is not the order they
  committed in). A re-read runs in
  the canvas's lane, never beside a commit being applied; it never takes away a frame the feeder made at a revision
  past its index, and the revision memory holds never goes back. One that fails is tried again with a doubling
  backoff (`feederLimits`: 250 ms to 30 s); its own waiters, and a commit that could not be applied, are rejected at
  once (`ActorBehindError`: the actor committed, the server's copy is behind), every other waiter after five failures
  in a row, and the lane keeps trying on its timer and the next commit. A command's
  `committed-write` event backs up its reply (applied only when the reply has not come), a browser's edit
  comes the same way. The feeder (`applyCommitted`) runs detached, in an operation of its own, so a caller that
  throws afterwards undoes nothing the actor kept; a revision counts as applied once it committed.

  **Before sending.** A command is sent once the commits on their way on its canvas are over (`lastCommit`), and refused
  as not saved when
  what it was built on is undone (`mustHold`): the actor would keep a frame on a page Postgres did not take, out of reach
  for good. An agent's redesign is refused then, too, when somebody has begun to type in the frame. Nothing may wait
  between these checks and the sending.

  **After the actor committed.** The actor has the change, so that operation stands, and so does the one that asked for
  the write, from before it is
  sent (`stand` in [canvas-writes.md](canvas-writes.md)): when Postgres does not take their rows (the activity line, the canvas's own
  row), the write is answered as done and they are stored later. An element's id (`stamp-element-id`) is made for a
  comment by the way, so the operation that asks for it does not stand: a comment whose row is refused is answered as not
  saved, and sending it again finds the id. For a link to an element, or a text that somebody opens, the id is all that
  was asked for, and the route keeps it once it is stored (`keep()`). A commit that cannot be applied to memory has the
  canvas read again from the actor (its activity line, and the version a browser's edit replaced, are lost).

  **Filing frames.** Each frame is filed by the function that files a local write
  (`server/canvas/actions/frameFiling.ts`: `fileNewFrame`,
  `fileFrame`, `fileDeletion`), every field as the actor committed it, sign-off included, so versions (the replaced HTML
  from memory, else the answer's), activity and room messages are those of a local write; a frame whose HTML is not in
  memory takes its fields only (`isUnread`: the version from the effect, the room told its fields and the activity line
  of a design change). A new frame whose document cannot be read is asked for once more, then made without HTML (the
  room told its fields alone, never a blank design); frames the feeder makes or
  deletes are filed under their canvas, so their writes route to its actor (`noteActorFrame`). A saved definition keeps its earlier revisions: the answer's,
  else memory's with the revision it replaced added. A page read of an actor canvas is a plain load
  (`readActorFrames` keeps nothing as last confirmed and takes nothing in).

  **Documents and rendering.** Documents an answer does not carry are read with `renderedFrames` to the end
  (`remaining`); a frame it could not
  render whole (`failed`, `lost`) keeps what memory held. Definitions a commit saved come into memory and the loaded
  frames using them are rendered again, memory only (`rerenderFromActor`).
  The feeder checks the instance counts of large frames and the definitions of compact ones before reading
  HTML. A reusable worker (`server/canvas/actor/actorRenderWorker.ts`) expands a compact snapshot from its
  original definitions and renders with the new definitions. The feeder validates frame and HTML identity,
  definitions and stream state before publishing. It retries edits and loads that overtook preparation, queuing
  any remaining races for a fresh propagation turn on the same worker.
  Reads on open and page load share two page workers with local canvases,
  with a 30 s deadline per frame including queue time. Both paths discard stale results. Local propagation
  has a separate worker. Workers exit after a minute idle.

  **Commands.** An actor canvas's follower takes nothing in. The store refuses any other write of an actor canvas's
  frames, components or tokens
  (`requireFeeder`, `ActorCacheWriteError`), and persistence keeps only its rows (nothing is saved to the actor). Every command of the entry runs on an actor canvas
  (`server/canvas/actor/actorHostCommands.ts`: each command as `run` takes it, how it is filed, and what the actor came to in the
  form the local host's function gives it, from which `server/canvas/writeAnswers.ts` makes the caller's answer or refusal
  for both).

  Tokens: the answer's tokens and themes are taken whole (`store.setTokens`), a rename's rewritten frames
  filed as annotations, and the room and feed told by the same `announceTokens`.

  Components and
  the library: a page the command added (a Components page) goes in first, saved definitions are told to the room
  before the frames of a frame write and after those of a component command, what was taken up from a library is
  said first and the tokens carried for it read from the actor's `content()` and said after; the actor's own
  activity lines, then the loaded frames using a changed definition rendered again in memory (with the queue's
  "updated … in N frames" line). Library commands carry their `libraryDryRunCommand` attachment and resend on
  `needs`.

  Streams: the actor's `streams` row is the stream; the command goes without the server's copy (`stream`
  and the settings' `streams` left out), and each step is filed by `actions.adoptStreamWrite` as the server's
  own steps are (history by burst, the room shown each chunk healed, the badge, task and activity lines), keeping a server copy of the stream as the actor left it, which the idle clock, the
  server's, and `isFrameStreaming` read; `finishStream` on an actor canvas only drops that copy and tells
  the room. A restart loses these copies, so the clock never comes to a stream left open in the actor: the frame's
  next write closes it, an agent's once it is abandoned ([canvas-writes.md](canvas-writes.md)). A version restore
  reads its version (`persist.getFrameVersion`) and is filed by
  `adoptRestoredVersion`; the batch stamp sends server-minted ids. A frame stored again in another form at the same
  version (a deleted component's instances written out) is not filed.

  The server's own on an actor canvas: a
  propagation turn renders memory again (`rerenderFromActor`, nothing sent to the actor), a detach turn is sent on
  as one `change-instances` whose `detachComponents` cuts every instance of those components loose by component
  (`detachAllOf` in shared/componentCommands.ts, the local turn's own: an instance with no id, or sharing one, goes
  too; a refusal is nothing done), and queueing every instance's detach writes nothing; a propagation turn skips
  deleted components and queues the frames of a main built from what changed.

  A commit without its answer (a repeat,
  an event standing in for a lost reply, a re-read) reads the actor's content index (`content`, then `componentsOf`
  and `revisionsOf` for each definition memory holds at another version) and takes in definitions, tokens and themes;
  any commit adds a page a frame it made sits on that memory lacks (a Components page, so named, unless the page is a
  page copy's, below; the page list is the server's row, and a canvas at its most pages takes it as the local host
  would).

  **Section moves.** A `move-frames` commit carries the page's section snapshot and the new
  positions together. When opening or reconnecting, the server requests snapshots newer than
  each page's saved revision. The actor's commit stands if Postgres refuses the write. The server
  keeps the moved frames and sections together in memory and retries persistence. Rolling back a
  later page edit preserves that revision. See [canvas actors](canvas-actors.md).

  **Page copies.** A page copy (`copy-page`, from `actions.duplicatePage`, which runs a canvas's copies one after
  another on
  either host and loads the source page first) has two owners: the server plans it (`planPageCopy`, `server/canvas/canvasCopies.ts`: the page and its name, an id per copied
  frame, the guides, the page and guide limits) and sends the actor `copy-frames`, which copies every frame as it is
  stored under its new id in the one commit (`copyFrames` in `shared/frameMetaCommands.ts`: links between the copies
  remapped, section links on the source page retargeted to the new page, no sign-off, the source's place in
  the stack; a source that is gone or an id that is taken refuses the
  whole copy, answered as `PageCopyRefusedError`). Most frames are remapped as text and never parsed. A frame that
  holds a `<doop-use>` reference is rendered, remapped and put at rest again (`copiedHtml`) when a link it shows may
  be written nowhere in its stored text: it uses a component whose template links to a copied frame, or it still
  names a copied frame once its own attributes are remapped (a prop, an override, a slot). The instance keeps the
  changed link as its override and the shared template is untouched, which is the form the local host's copy has
  once its row is read. That round runs on the command's parse budget, so a page whose linked instances need more
  than one command may parse is refused whole. The plan is kept by its page (`plannedCopies` in
  `server/canvas/actor/actorHostCommands.ts`) and the feeder adds a planned page as the copy it is (`actions.adoptCopiedPage`:
  after its source, named against the list as it then is, its guides within the limit, one "duplicated page" line and
  no "created frame" lines), whichever way the commit arrives: the reply, its event, or a re-read after a lost reply
  (the plan is kept ten minutes for that). A page with no frames is the server's alone and is not sent. The page list
  is saved with the feeder's operation, after the actor's commit, as every effect is. Tests: `tests/actorPageCopy.test.ts`.

  An
  answer that carried a library's tokens carries the canvas's tokens too (`DryRunLibraryEffects.tokens`). The actor's
  parse-budget refusals reach callers as `WorkBudgetError` with the server's wording (`budgetRefusal`: a 422 over
  REST). A restore answers the document the actor replaced, and who wrote it is asked once the actor answered. A
  settle or close the actor did not apply leaves the stream open.

  Known difference, left as it is: the
  local host makes a component's main in two writes, so it says one more "updated the design of …" line and sends one
  more `frame:updated` than the actor, which makes it in one.

  Tests seed an actor from memory (`tests/support/actorSeed.ts`). Tests: `tests/actorHost.test.ts` (the runtime: each
  command on a local
  and an actor canvas, the same answers, frames, definitions, tokens, themes, rows, versions, activity and room
  messages, the actor holding what memory holds, for every family: tokens with a rename and themes, components with
  propagation and detaching, a library round trip, a stream with its done and an idle settle, a
  restore, a batch stamp; the guard), `tests/actorHostFeeder.test.ts` (a played actor: order, gaps, a caller
  that throws, documents read to the end, a lost reply, retries, unloaded frames, re-rendering).

## Browser edits while the actor writes

- Browser edits while the actor is the writer: the browser still writes straight to the actor's socket,
  and the server is out of its path. The actor runs the `edit` as the `write-frame` command the app API's save
  runs (`editAsCommand`, the code `run` runs, one transaction), the patch being `shared/actorEdits.ts`'s
  `ACTOR_EDIT_FIELDS` (the raw edit's fields and a rotation, normalised as the route does, null straightening; a page
  move always goes through the app API, which holds the page list current) and its `ifUpdatedAt` the version check
  (settled as the edit first goes out, since opening the socket takes a while, and the same on every try),
  and answers that browser alone (`edited`, the frame as memory holds it, its fields and version alone when the
  edit left the HTML alone, which renders nothing, or when it cannot be read back) or with an error whose `code` it acts on: `conflict` carries the frame as it stands, which
  `api.updateFrame` turns into the app API's 409 (`EditConflict`); anything else (`needs`, a component a workspace
  library may publish; `definitions`, an edit that would save a component definition, a main edited by hand;
  `unconfigured`; `refused`) is saved through the app API. New base64 in a socket edit gets
  `refused` so the app API can move supported files to asset storage before retrying.
  Every edit carries one request id from first try to
  last, kept with the commit and its event in `browser_edits` (apart from `write_requests`; 500, a day): an edit
  whose answer was lost (a timeout, a closed socket) is sent again under it on a fresh socket, then through the app
  API with `requestId` (the app API alone once the page is left, when no socket opens any more), which on an actor canvas hands it to the actor (`CanvasActor.browserEdit`,
  `server/canvas/actor/actorBrowserEdits.ts` `editThroughActor`, once the canvas's commits on their way are over, as a command is sent,
  and before the route's own version check; 10 s in all from then on with one retry, else a 503 with `Retry-After`, which the browser sends again after that wait under the same id, three
  tries in all, `sendUnderRequestId` in `src/lib/api.ts`; a 409 carries the frame only whole). A repeat under a kept id is answered `repeated`, so it is never written twice. The `committed-write` of a browser's edit carries
  each frame's fields (`after`), never a document; the follower hands it to `deliverBrowserCommit`, which makes it a
  `Commit` through `browserCommit` (the one builder, `server/canvas/actor/actorHost.ts`) and `deliver`s it at once: the feeder
  reads a document only where the HTML changed and the frame is in memory, and no content (`Commit.browser`: a browser's edit changes no definitions or tokens) (the through path passes the actor's
  answer and reads none; a repeat already applied reads nothing). A frame whose HTML is not in memory has its
  version filed with the edit: what the edit replaced (`replacedHtml(revision, ids)`, the actor's `replaced_html`
  with the fields a version records, 200 entries or 8M characters) is read in the lane before the commit is
  applied (`replacedOf` in `server/canvas/actor/actorHost.ts`, bounded by `feederLimits.replacedMs`, 5 s) and filed with the
  frame's fields, or as it would have been when the frame's page was read in
  meanwhile (`fileReplacedVersion`); one not read in time or no longer kept files no version, said in one line.
  `destroy` empties `browser_edits` and `replaced_html` with the rest. What `run` takes
  with each command the actor takes from `configure(settings, { version })` (`HeldEditSettings`,
  persisted): this server's storage switches, parse budget, the canvas's fonts and pages
  (`browserEditSettingsFor`, `server/canvas/actor/actorDryRun.ts`; no streams, which are the actor's own), the higher version
  winning (`kept`). `server/canvas/actor/actorEditSettings.ts` sends them when an actor canvas opens (`noteActorCanvasOpened`: a
  font uploaded while it was out of memory was not sent), when a new canvas's seed is in, when a copy is made, when a saved canvas row moved its pages or workspace (`noteCanvasSaved`, a key
  compare) and when the font library an actor canvas designs with changes (`noteFontLibraryChanged`), only when
  they differ from what was last confirmed, each one above the version the actor holds, and a send that fails is
  retried with backoff; fonts a moment stale are what a font uploaded later is. The browser
  (`src/lib/actorFrames.ts`) sends every edit of `ACTOR_EDIT_FIELDS` to the actor, version-checked or not. Tests: `tests/actorBrowserEdits.test.ts` (the
  actor: commit and event, `replacedHtml`, conflict, retries by id on the socket, through `browserEdit`, rotation,
  `needs`, `definitions`, `unconfigured`, configure's versions, the same stored
  frame as the command path), `tests/actorBrowserCommits.test.ts` (the version filed in the lane, once, a page
  read in meanwhile, a read that fails or is not kept, the through path's reads, deadline and 409), `tests/actorBrowserEditsServer.server.test.ts` (end to end),
  `tests/actorEditSettings.test.ts`, `tests/actorFramesClient.test.ts` (the
  browser's handling of each answer, retries, page moves, missing HTML).

## New actor canvases

- Every canvas with `frame_store = 'actor'` is written by its actor from its birth; nothing switches a canvas. A
  new canvas (`store.createCanvas`) is opened from the start (it has nothing to read), and once its row is committed
  its actor is seeded with nothing in the background (`seedNewActorCanvas` in `server/canvas/actor/actorCanvases.ts`, wired as
  `onActorMade`, `server/canvas/actor/actorLoad.ts`), its baseline the seed's revision (`noteAppliedBaseline`) and its browser-edit settings sent
  once the seed is in. While the seed is on its way (`pendingSeed`) the canvas's writes wait for it
  (`runCanvasWrite`, before it sends a command), as do a ticket to its actor and its open (both through
  `actorCanvasReady`, which runs `onActorOpened`'s hooks; `store.loadPages` → `openActor` before
  the frames are read), and a room join reads frames' HTML from the room. A seed that fails is not tried again: the
  canvas is written all the same, and an actor never seeded runs commands on an empty canvas.
- A copied canvas (`duplicateCanvas` → `persist.saveCanvasCopy` → `saveCopy` in `server/canvas/actor/actorBackend.ts` →
  `seedActorCanvas`) has its fresh actor filled with the copy's frames, components with their revisions, tokens and themes
  (`CanvasActor.seed`) before the copy is answered, in parts of at most 4M characters under one seed id, each part
  one transaction, a large copy's from the text it is stored as ([frame-storage.md](frame-storage.md), Copied frames);
  the last part commits revision 1. A seed is refused, writing nothing, unless the actor holds
  nothing and has committed nothing, or only this seed's earlier parts. The copy's rows are written after the seed:
  frame rows without HTML, component rows without content, no token rows. The server notes the seed's revision
  (`noteAppliedBaseline`), follows the actor and sends its browser-edit settings. A copy whose seed or row fails has
  its actor destroyed.
- Once an actor canvas is open, the revision memory holds is noted (`noteAppliedBaseline`). An actor canvas's
  follower whose index is ahead of memory on a reconnect (`whenBehind`) gives a reply on its way the feeder's grace
  (`catchUpTo`, `gapMs`) before reading memory again. A frame filed while its HTML was out of memory has its
  `asset_refs` and `component_refs` worked out from its HTML read back, or when its page is next read (`server/canvas/actor/actorRefs.ts`); an
  upgrade made reading an actor canvas's frame is memory's alone. Tests: `tests/actorCanvases.fast.test.ts`,
  `tests/actorRefs.test.ts`, `tests/canvasWrites.test.ts`, `tests/actorHostFeeder.test.ts`, and
  `tests/actorNewCanvas.server.test.ts` (end to end).

## Browsers read frames from the actor

- The editor reads an actor canvas's frames from the actor: the frame views of
  [frame-storage.md](frame-storage.md#in-memory-and-on-the-wire), in the same form and the same batches
  (`src/lib/viewportReads.ts`), asked of the actor (`src/lib/actorViews.ts`, the socket command `views`) on a socket of
  its own (`GET /api/canvases/:id/actor?read=1`). It opens once a visit's first frames are
  in, and the server answers until then, so nothing waits for it. The room's messages still say when to
  read a frame again. One the actor holds at a later version than the room has told of waits for the room.
- The actor sends a frame as stored, with the digest of what it renders to (`actors/actorViews.ts`). The digest is
  kept in `frame_digests` with a hash of the source and the version of each component it was rendered from, and worked
  out again when one of those changes or the saved versions are malformed.
  A browser that renders something else (an engine changed by a deploy) asks for
  the frame `whole`, which answers its HTML and replaces the digest.
- The server also answers a frame being written or revealed, one with a component that is gone, and every read of the
  visit once the actor has failed twice in a row. A guest reads through the room.
  Tests: `actorViews.test.ts`, `actorViewsClient.test.ts`, `frameWindow.test.ts`, `actorBrowserReads.server.test.ts`.
- A browser that does not read frame views (they failed on this visit, or its bundle is older) reads frames another way (
  `src/lib/actorReads.ts`, `server/canvas/frames/roomFrames.ts`): a browser's `join` says `actorReads`, and on a canvas
  kept in an actor (`isActorCanvas` at the join; a canvas whose seed is still on its way, `pendingSeed`, keeps the
  room's HTML for that visit) a signed-in join that also composes and reads pages on demand is taken: `init`
  says `actorReads` and carries every frame's metadata, no HTML (`loadedPageIds: []`), and the room sends
  that connection `frame:created` / `frame:updated` as metadata alone, except a frame mid-stream or
  mid-playback on a page it shows (`roomSendsHtml`: chunks stay on the room, healed, and playback is the
  server's alone). Guests, the native apps, older bundles and every other canvas are unchanged. The browser
  opens a read socket on the actor (`GET /api/canvases/:id/actor?read=1`: the server loads no frame for it;
  any role gets one, read-only unless the person may edit, and the answer names the `role`) and reads pages
  with the socket's `read` (`CanvasActor.readForSocket`: `renderedFrames`, the form the room sends a
  composing browser, plus the frames among them with a stream open, which the browser heals with
  `shared/partialHtml.ts`; `remaining` asked again), one read in flight at a time. `requestPage` and
  `loadPages` go there instead of `page:load`. Live: each `committed-write` names the frames whose HTML
  changed, which are read unless they are this browser's own edit (its answer brought it, `noteOwnEdit`)
  or mid-stream; fields come with the room's metadata (`upsertFrameMeta` keeps the HTML here and marks no
  page stale), and a read's fields are taken only where they are as new as the room's
  (`adoptActorFrames`). A frame the room tells of without HTML held here (made, moved from a page not read)
  waits in `pendingFrames` and is read; `frameHtmlReady` and `pageHtmlReady` count it, so nothing saves or
  exports its blank copy. Components: a `component` message reads again the frames here that hold its id,
  and a `rerender` frame update reads that frame (the actor renders instances from its definitions);
  component stylesheets and tokens still come from the room and are composed here as before. Reconnects:
  the actor socket opens on its index and every frame newer there than the HTML here is read; a room
  rejoin keeps the pages read and asks the index again. Three failed opens (a ticket refused among them) join
  the room again without `actorReads`. The server keeps its memory copy (agents,
  renders, exports), the join's page load (the server follows the actor only while a page is loaded).
  Own edits are told apart by request id (`isOwnEdit`; every tab shares a clientId), and no read answer is
  laid over a frame with an edit of this tab's unconfirmed, from the store's local change (`patchFrameLocal`, `noteLocalHtml`) to its save's answer (`beginLocalEdit` in `api.updateFrame`; `src/lib/localEdits.ts`): it is
  read again once the edit's answer is in. A commit to a frame of a page being read whose answer already
  came makes the page wait for it again, so a page never settles older than the actor. A frame answered
  with placeholders (`lost`, `failed` in the answer), or one waiting that the actor lacks, is the room's:
  its page comes by `page:load` (a copy held current is kept). Two unanswered reads in a row (whatever
  socket they went on) join the room again without `actorReads`. A read keeps the room's sign-off and
  rendering count (`mergeRead`); a component re-read is skipped when `renderRev` did not move, and a
  rejoin re-reads frames of components whose `renderRev` moved while away.
  Tests: `actorReadsClient.test.ts` (room and actor played by the test), `roomFrames.fast.test.ts`,
  `actorBrowserReads.server.test.ts` (`bun run test:actors`), the non-actor case in `pageLoading.server.test.ts`.

## Tests

- Tests: `tests/canvasActors.server.test.ts`, `tests/actorRenderedFrames.test.ts`, `tests/frameReadBudget.test.ts`,
  `tests/engineWorkBudget.fast.test.ts`, `tests/actorWriter.test.ts`.
- `bun run test:actors [files]` starts an isolated local Durable Actors runtime for the tests: with no files named,
  every test file gated on one ([TESTING.md](../TESTING.md)).
  On Windows, `bun run test:linux:actors [files]` runs them in the Linux test container with Docker.
