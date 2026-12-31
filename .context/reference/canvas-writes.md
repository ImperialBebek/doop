# The write boundary and canvas writes

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Canvas writes

- Memory changes in one place per kind, and only the actions, the write entry and the routes call them: frames,
  components and tokens in `server/canvas/store.ts`, pages, guides, name and thumbnail in `canvasSettings.ts`, style
  guides in `canvasGuidelines.ts`, who can open a canvas in `canvasSharing.ts`, copies in `canvasCopies.ts`.
- `server/canvas/actions.ts` is the public entry point. It lists the exports by module. Within `server/canvas/actions/`,
  import helpers directly from the module that owns them to avoid a cycle through the entry point.
  `effects.ts` handles commit and rollback for the action modules. For a write of a frame's document, start in
  `frames.ts`; for one of its other fields, in `frameDetails.ts`. `frameFiling.ts` keeps what either wrote and tells
  the room, the activity feed and the design history. `versions.ts` groups edits into versions, `restore.ts` restores
  them, `streams.ts` handles incoming chunks, and `playback.ts` controls what viewers see while a frame is being
  written.

- Write boundary (`server/db/writes/journal.ts`): every operation is one transaction over the in-memory
  state. `runOperation` opens it (an MCP tool call, detached from its HTTP request; a resident tool
  call; one frame of the propagation queue; an idle stream's settling), and the HTTP middleware
  opens one per request, committed as the response starts and undone by `undoRequest` when the
  handler threw. A write changes memory at once and records its undo (`recordUndo`); everything that
  leaves the process waits for the commit: its rows (`storeRow`), which are stored first (next entry), then, in
  order, what `afterCommit` queued (frame versions, thumbnail purges, `propagation.enqueue` / `resumeFrame`, kicks
  to the resident agents) and what `atCommit` did, for effects that depend on a record (room broadcasts and canvas
  events, through `atCommitOn`; saves and deletions of frames and components). `postCommit` runs follow-up work as a
  transaction of its own. A throw, a `WorkBudgetError` above all, undoes in reverse and drops the queue. Inside an open transaction `transaction` / `atomic` is a savepoint; the frame, token
  and component actions are `atomic`, so one called outside any operation (a job, a timer) is still
  all-or-nothing. `await checkpoint()` is a sub-commit, for partial progress that is meant to stay
  (a pulled component of an import). No isolation: an undo takes back only its own change (`rememberFields`,
  `server/canvas/ownChange.ts`): field by field, and lists item by item, it leaves what someone else has written since.
  Presence touches are never queued.
  `duplicateCanvas` / `duplicatePage` are durable first and not undone (`stand`, next entry; a page copy of a
  canvas kept in an actor is the actor's commit instead: actor-writes.md). Every store write and every `storeRow`
  calls `requireBoundary`: outside a transaction and not marked with `outsideOperation(reason, …)`
  it does what `DOOP_WRITE_BOUNDARY` says (`warn` in development, `throw` in the integration
  harness, `off` in production). Tests: `journal.test.ts`, `storeJournal.test.ts`, the
  fault-injection sweep `workBudgetCommit.test.ts` (memory, a modelled database and a viewer's
  replayed copy, for every write operation) and `writeBoundary.server.test.ts` (the real server: a
  refused write leaves the canvas's rows as they were, one that lands survives a reboot).
- Commits (`server/db/writes/commitQueue.ts`): the rows an operation changed are in Postgres before its caller is answered and
  before the room hears of it. Those are the canvas's own row, activity, tasks, guidelines and
  their versions, tokens, library components and decisions. The commit puts each as it is by then into one
  `RowBatch` (`server/db/writes/rowBatch.ts`), a single statement: all of them land or none, and no transaction is
  held open (PGlite has one connection). The HTTP middleware holds the response back meanwhile
  (`startWhenStored` in `server/http/middleware/operation.ts`); a `transaction` of async work resolves after it.
  - Order: the commits on a canvas go one at a time, in the order they were made, so two changes of a row, and what
    the room hears of them, stay in order. A write of its rows that is awaited by itself (a page copy) takes its turn
    among them (`inCanvasOrder`).
  - What is said is as of the commit too: memory goes on changing while the rows are on their way, by operations that
    may yet be undone and otherwise tell of it with their own commit. A room message or a canvas event carries its
    records as they were (`asItStands` in `server/canvas/actions/effects.ts`; a frame's HTML goes along as it is held,
    neither copied nor written out), and whether a frame or component still is to be saved or deleted is decided then
    (`atCommit`). Only presence and the settings an actor canvas is sent are of the moment they leave.
  - When Postgres does not take a commit, nothing is sent again. The operation is undone, and so is every change
    made on its canvases since, whose operations fail with it. Each caller is told: `NotSaved` (the entry on `mustSave`
    below), or, only the one whose rows they are, `WriteRefusedError` (422) for a value or a reference Postgres does
    not take (SQLSTATE classes 22 and 23). All of the request was undone, so its 503
    has a `Retry-After: 1` (`resend`): the editor sends a design write again by itself (`sendWhileBusy` in
    `src/lib/api.ts`), and shows the failure of any other. A person who joined, or a read answered, in between keeps
    seeing the change until the next load. What an operation stored by itself on the way (a new canvas's
    row, an access change) stays. A canvas's own row is stored with what an operation still at work has changed of it (its
    name, pages, guides): when that one is undone, the row keeps this until the next change stored there. If the canvas
    is loaded again before that, memory has it too, and it stays.
  - What an answer rests on: an operation that changes nothing because "it is already so", or that refuses because of
    what it finds, has read changes that may be undone. `restOn(canvasId)` makes its end wait for the commits on their
    way there and fail with them; one that changed nothing also fails when a commit there was undone while it was at
    work. Every request with more than view access to a canvas (`checkRole`) and every tool call that can write
    rests on its canvas; a read does not. An operation fails too when an earlier
    part of it (`checkpoint()`) was undone.
  - It is undone or failed for others' changes only when nothing it was asked for stays, or whoever asked would do it a
    second time. That stays once a checkpoint of it is stored, once it is stored at once (`keep()` before the write: an
    invitation, link access, a copy, an uploaded or generated picture; or as soon as it is known to be stored: a guarded
    property edit, the id of an element to link to or of a text someone opened), or once it is stored elsewhere. The
    operation's rows are then stored as they are without the changes that were undone. Whatever else it writes at once
    does not count and needs no call (the pictures in a frame it saves, a token renewed, a task charged): nobody sees
    that when the rest is undone, and to be told "done" would lose the rest unheard. An operation that was undone already
    writes nothing at once (`onWrite` in `server/db/writes/lifecycle.ts`).
  - What is stored at once is told at once, `detached` from the operation (a workspace's sharing, statuses or agents, a
    canvas that moved: `startAccessChecks` in `server/realtime/access.ts`). With `afterCommit`, or a room message sent
    as part of the operation, open tabs would not hear of it when the operation fails later. Nothing that can fail goes
    between the write and telling of it.
  - What is stored elsewhere stands: a page copy, a guarded property edit, a write on an actor, a card, a canvas's
    deletion. The operation calls `stand()` before it sends it, which refuses one that was undone already, and is not
    undone for its own rows either: the ones Postgres does not take are kept and stored later (`owe`), without the ones
    a later commit has newer.
  - Work nobody waits for (a job, a timer, the propagation queue) goes through `unattended` or `untilStored`: when it is
    not stored it is done over from the start after 0.5 and 5 s and then every 30 s, for up to an hour. At a shutdown it
    gets one last try. After that it is logged and left undone. Top-level work
    that is not a promise is answered at once; a commit of it that fails is undone and logged.
  - A commit on a canvas waits for those before it, so none may wait for ever: the time limits are in
    [operations.md](operations.md) (Database pool). When a statement gets no answer (a lost connection), whether it
    landed is unknown, so the batch is sent once more on another connection: the same rows again, which changes nothing
    if they are there. The first one cannot land any more by then.
  - Text: Postgres holds no U+0000, and its jsonb no half of a surrogate pair. `storable` (`shared/storableText.ts`)
    takes the one out and puts U+FFFD for the other, in every JSON body before a route sees it (`storableBody`,
    `server/http/http.ts`), in every canvas command, and in every row as it is stored.
  - Deleting a canvas (`actions.deleteCanvas`) is an operation of its own. The canvas leaves memory first and is not
    read again (`CanvasLifecycle.noteDeleted`), then the commit deletes every row it has (`deleteCanvasRows`), in one
    transaction and in the order other transactions take those rows. A background sweep deletes what a frame, version
    or component write on its way put back.

  Failed commits are counted as `operations` on `/healthz/store` under `writeFailures`. Tests: `commitQueue.test.ts`,
  `rowBatch.test.ts`, `ownChange.fast.test.ts`, `storeJournal.test.ts`, `requestOperation.test.ts`,
  `refusedCommit.test.ts` (requests that overlap one that is refused), and `writeBoundary.server.test.ts` (a refused
  row, a killed server, two quick changes, a canvas deleted while it is worked on).

- Background writes: frames and components are written behind the answer, through queues in `server/db/writes/`.
  `frameWrites.ts` has one queue per frame, for everything the tables hold of it: its row with its asset refs, its
  versions, and its deletion, which removes all of them in one transaction. They go one at a time, in the order they
  were asked for, so a deletion waits for a save on its way, which could otherwise reach Postgres after it and put the
  row back. `frameQueue.ts` in front of it has a frame's debounce and the idle sweep's retry (`retryFrameWrite`). A
  deleted canvas is swept once its frames' queues are empty. In `componentQueue.ts` only a
  component's latest state waits, and a write that fails is tried again after 0.5, 5 and 30 s (a shutdown cuts the
  waits short). A frame's page repair, its delete and its asset refs are not retried: a late retry could undo a
  newer save. Every failed try is counted by table on `/healthz/store` under `writeFailures`
  (`{ components: { failed, gaveUp } }`), and the writes that failed their last try (now only in memory) apart.
  Tests: `frameWriteOrder.test.ts`, `persistShutdown.test.ts`, `componentPersistOrder.test.ts`.
- Writes stored before they are answered (`mustSave(where, write)` in `server/db/writes/notSaved.ts`): resolves once Postgres has
  the write, and only then does the caller change memory and tell the room. One that fails is reported under `where`
  and rejects with `NotSaved` ("Couldn't save that change. Try again."): over REST a 503 with `code: 'not_saved'` (the
  `notSaved` handler in `server/http/middleware/errors.ts`, import routes included; no `Retry-After`, which would make the
  browser send it again), to an agent the same sentence as its tool call's error, over MCP and in a Doop Agent run. A
  job does its work over, as after any `RetryLaterError`. The write comes last in its operation: the journal undoes
  memory, not a stored row. Shutdown and `settleWrites` wait for it.
  Billing, comments and the names of folders and groups use it, and access writes through `accessWrite`, whose
  `AccessNotSaved` keeps the code `access_not_saved`; a route defined with a `failure` text answers that one as a 500
  in those words ([access.md](access.md#folders-and-user-groups)).
  Tests: `notSaved.test.ts`, `routeRejections.test.ts`, `sharedToolHandlers.test.ts`.
- A section move puts the new frame positions and the page's section list in the same
  `RowBatch`. An older frame write finishes first. A later save or delete waits for the move.
  The position update preserves the stored version and HTML. Actor canvases recover moves
  through the [actor index](canvas-actors.md).
- Canvas writes (`server/canvas/canvasWrites.ts`): a frame's
  HTML and metadata are written through one entry, `runCanvasWrite(canvasId, command)`. It is a typed
  command carrying intent (`create-frame`, `write-frame`, `edit-frame-html` with its find and
  replace, `edit-element` with the element's id and new markup, `frame-meta`, `move-frames`, `restack-frames`, `set-approval`, `agent-approval`, `delete-frame`,
  `restore-version`, `stamp-element-id`, `copy-page` (a page with its frames, from
  `actions.duplicatePage`), and for streams `append-frame-html`,
  `settle-stream`, `close-stream`, and for tokens `create-tokens`, `set-tokens` (a rename rewrites
  the frames naming the token; a value change writes no frame under lean storage) and
  `set-token-themes` (a theme rename rewrites the frames naming it); each answers the tokens as
  its write left them, and a refused theme list rejects with `TokenThemesError`) and answering a typed result, made
  in one place for both hosts (One function per command, below).

  **Inline data.** An agent's
  command carries its surface (`inline: 'mcp' | 'resident'`) and the host checks the HTML it adds
  for inline data against the frame as the host holds it, by that surface's rule (`heldText` for
  MCP, read lazily; stored HTML for the resident; a chunk joined to its stream's tail).
  For browser and import documents, `server/canvas/frames/frameAssets.ts` turns new inline images and fonts
  into hosted URLs before dispatch to either host. Local browser uploads wait in the same
  per-frame queue as other saves. All streams check for inline data.

  Contract for every host: always a promise, a failure only its rejection, awaited
  inside an operation that awaits (Express 5 forwards rejected REST handlers to
  `undoRequest` in `server/http/middleware/errors.ts`; MCP and resident tool calls), so a
  rejection undoes the operation. The entry refuses a frame on another canvas than `canvasId`
  (`CanvasMismatchError`) and enforces a command's `ifUpdatedAt` as it writes
  (`FrameVersionConflict`, answered over REST as the 409 `requireFrame` gives). On an actor canvas a version newer
  than the frame here goes on to the actor, which a browser reads from and which can be ahead. It also refuses an
  agent's new design for a frame somebody types in ([agents.md](agents.md)). A canvas kept in an
  actor has its commands sent there, a new one's once its actor is seeded ([actor-writes.md](actor-writes.md)); every other
  canvas's host is local: the actions above, which still write synchronously when called, so writes, undo and
  `afterCommit` are as before.

  Routed: the REST frame routes, MCP and resident frame tools,
  version restore, `/element-id`, stream chunks (MCP, REST, the welcome demo)
  and idle settling. `wireCanvasWrites()`, called once at boot by `server/wiring.ts`, installs the
  actor canvas hooks and the idle stream settler (`settleIdleStreams`). The server starts the playback timer
  in `server/canvas/actions/playback.ts` through `startBackgroundJobs`. The timer reports a missing settler when it finds
  idle streams. A stream is settled only while it is
  still the one found idle (`lastActivity`); one whose settling fails for anything but its work
  budget is tried 3 times (`SETTLE_ATTEMPTS`, 1 s then 5 s apart), its error logged once, then
  closed unsettled, as a budget refusal is; a pass never rejects.

  **Tokens and components.** Tokens from REST, MCP and the resident go through it. Component definitions
  go through it too (`create-component` from markup or an element, `create-components`, each
  entry its own unit, `update-component`, `delete-component`, `restore-component`,
  `restore-component-version`), from REST, MCP and the resident (`server/agents/componentTools.ts`); each
  can answer a `view` (catalog entry and touched frames, read in the write's own step) when it
  asks (`view: true`: the agent tools; REST never asks, and pays nothing for it), and reuse notes
  are read where they always were. Instances go through it too (`insert-instance`, `change-instances`,
  from `insert_instance`, `update_instances` and REST `/api/frames/:id/instances`). A component
  made from an element links nothing else: the agent replaces other copies with `<doop-use>`
  itself (edit_frame_html), as the tool's note says (`COPIES_STAY_PLAIN`); REST answers the
  touched frame as `frames`.

  **Imports.** Imports and ingest go
  through it with `create-frame` / `write-frame` (webpage and website import over REST, MCP, the
  resident and the PostHog pull; Meta; `/ingest`; the GitHub sketches).
  `runImportWrite` is a savepoint of the request or tool call it runs in, else an operation of
  its own. `landImportFrame` (a website's pages, Meta) makes each frame its own unit and
  answers a refused one as that frame's failure, so pages already landed stay; only a spent work
  budget inside a request or tool call rejects. The REST import routes answer any failure with
  `refuseImport`, which undoes the request and is the JSON 400 they always gave (422 for a work
  budget). Where one function both fetches and writes (MCP
  `import_webpage`, the PostHog pull,
  `/ingest`), a write's rejection is marked (`isImportWriteFailure`) so the import's own catch
  passes it on. The GitHub review round fetches inside its catch and writes outside it.

  **Element ids.** Comment anchoring stamps through
  `stamp-element-id` (a new or moved comment, and a charged task is given back when the comment is not posted, `server/workspaces/chargedWork.ts`). The boot
  backfill uses `stamp-element-ids` (`actions.stampElementIds`: every stamp of a frame in one
  annotation write, nothing for a frame mid-stream), one operation per frame, then stores the
  row before the comments name the ids. `server/canvas/actions/annotations.ts` loads `canvasWrites.ts`
  dynamically when it needs to write. The seed canvas at first boot
  stays a direct `store` write.

  **Workspace library.** The workspace library goes through it too: `import-component` (from a workspace library,
  linked, or a copy from any canvas the caller checked it may read), `sync-component` and
  `sync-library-updates` (one, or every waiting pull all or none; the caller's read check rides
  along as `readable`, `readableSources`), `pull-library` (one per canvas from
  `updateLibraryConsumers` in `server/canvas/components/libraryUpdates.ts`, each an operation of its own, stored
  before the next; once a pull was committed, a refusal, a spent budget or a pull that was not stored
  anywhere in a canvas's step (its load, its pull, the wait for its frames) stops the
  walk and is reported in `skipped`, the canvases not reached that still use the library as
  `not_reached`; anything else is logged and fails the call) and `carry-library-tokens` (the
  tokens of components a frame write took up, sent once that write lands through
  `carryAdoptedTokensWith`, which `wireCanvasWrites()` installs; unwired, they are carried
  directly and that is logged once; the adoption itself is part of the frame write), from REST
  (`/components/import`, `/components/:id/sync`, `/library/update-consumers`), MCP and the
  resident; `view: true` builds the catalog entry and frames in the write's step, never failing
  it. Copying from a canvas that is not a library still sub-commits per component it updates
  (`checkpoint()`). Publishing writes the library's publication, not
  a canvas, and is not routed.

  **Background queue.** The background queue's frames go through it too (`propagate-frame`, `detach-frame`):
  `server/canvas/frames/propagation.ts` sends each frame's turn through the routes `canvasWrites.ts` sets
  as it loads (`routeFrameTask`; unrouted, as in a test of the actions alone, the task's own
  handler does it). Each turn is its own operation, and each canvas has at most one turn in
  flight while the others take theirs. For a locally stored canvas, a frame or changed template
  of at least 32,768 UTF-16 code units goes to one reusable worker (`server/canvas/frames/propagationThread.ts`).

  **Large frames.** Whole documents and find-and-replace edits go through `writeDocument`
  (`server/canvas/frames/frameEdit.ts`), whoever sends
  them: a person's editor, an agent, the API, an import or the design sync. A small one is prepared on the request
  thread. A large one (the frame, the document or the edit
  at least 32,768 UTF-16 code units, counting what the document's component references stand for) is prepared
  there only from what it changes, where the frame has a map (Frame maps, [frame-storage.md](frame-storage.md))
  and both texts the map compares are in memory (`mapAtHand`, `server/canvas/frames/frameMaps.ts`). Anything else goes to a
  worker through `changeFrames` (`server/canvas/frames/frameChange/change.ts`), the one way a change that takes heavy work on
  frame HTML is made: read what it depends on, work it out in a job (`server/canvas/frames/frameChange/jobs.ts`), check that the
  frame, definitions and supplies still stand, commit. If they changed, it works the change out again, three times
  at most, and never on the request thread; then it throws `CanvasBusyError` with nothing written. Every
  `RetryLaterError` is a 503 with `Retry-After` over HTTP (code `busy` on the agent API) and an error message to
  an agent's tool. The editor sends such a save or new frame again after that wait, five times in all (`sendWhileBusy`,
  `src/lib/api.ts`). A save sent again leaves out the fields a later save of the frame took (`src/lib/saveOrder.ts`),
  and names the version it was made on if someone else has saved the frame meanwhile, so it gets a conflict instead
  of overwriting them. Tests in `busySaves.test.ts`.

  The job matches, checks inline data, refuses an open `<doop-use>` from an agent and prepares the write, which is
  then made as a small one is, with the job's document in place of its own. What
  it lacks it asks for (`needs`) and is run again with: components from the workspace library, and whether a main
  still stands in another frame, read from that frame's own text (`holdsMain`, `server/canvas/frames/storedText.ts`).

  **Streams.** A stream takes the same way whatever the size of its frame (`server/canvas/frames/frameStream.ts`, job
  `server/canvas/frames/frameChange/streamFrame.ts`): each chunk, the last one and the settling of an idle stream are
  worked out in the job by the rules of `shared/streamCommands.ts`, and filed by `commitStreamStep`
  (`server/canvas/actions/streams.ts`). A chunk that is refused, or answered busy, leaves the stream open for the same
  chunk to come again (`chunkComesAgain`). A chunk that arrives while its idle stream settles waits for that. A test
  that owns the clock or the random bytes runs the jobs on its own thread (`tests/support/frameJobsHere.ts`).

  **Instances.** Placed in a frame, changed there, or cut loose from their component, they are jobs whatever the frame's
  size (`server/canvas/frames/frameInstances.ts`, `server/canvas/frames/frameChange/changeInstances.ts`), which run the
  command of `shared/componentCommands.ts` on the job's copy of the canvas. A frame whose turn in the detach queue was
  overtaken by another write has its turn again later. Tests in `frameInstances.test.ts`.

  **Components.** One made, changed, put back to a revision or brought back is a job, whatever its size
  (`server/canvas/frames/frameComponents.ts`, `server/canvas/frames/frameChange/changeComponent.ts`). The command runs on
  the job's copy of the canvas over a host that notes down what it does, in order (`Effect`); the commit does the same on
  the live store. `create-components` and `delete-component` still run on the main thread. Tests in
  `frameComponents.test.ts`.

  **Order.** A canvas's writes
  run in the order they were sent where one changes what the other changes or reads (`turnOf`, `server/canvas/canvasWrites.ts`;
  `inOrder`, `server/canvas/frames/frameChange/order.ts`): writes of one frame, writes of components, and a write of a
  frame beside one of components. So a component may use the one sent just before it, and none makes another write
  start over. Two frames do not wait for each other, and token writes wait for nobody. Tests in `frameComponents.test.ts`
  and `canvasWrites.test.ts`.

  **Other jobs.** Restoring a version of a frame, and showing one before it is restored, are jobs too
  (`server/canvas/frames/frameRestore.ts`, `server/canvas/frames/frameChange/restoreFrame.ts`; tests in `restoreVersions.test.ts`).
  A guarded property edit of a large frame (a property, a part, a detach or a slot reset in the editor) has its own
  transaction (`commitServerPropertyEdit`). Two jobs run before that takes its locks (`server/canvas/frames/frameChange/editProperty.ts`):
  one works out the change to the source, and one the frame's new HTML where the frame's map cannot place the change.
  **Elements named by place.** A command that names an element by its place in the document (`body > p:nth-of-type(2)`)
  is refused once the frame's
  document has changed since it was submitted, in the queue or on the worker (`onlyInPlace`,
  `server/canvas/frames/frameChange/place.ts`). The editor first waits for its own saves of the frame (`whenFrameSaved`).
  An element's id is stamped into a frame, or looked for in one, by a job too (`server/canvas/actions/annotations.ts`,
  `server/canvas/frames/frameElement.ts`, `server/canvas/frames/frameChange/stampElement.ts`): for a comment, a link to an element, a layer export
  and the boot backfill, which sends a large frame's comments a few at a time. A job that had to write the frame out
  answers its HTML as `prior`, and `changeFrames` keeps it for whoever reads the frame next.
  A job that reads the frame alone is not worked out again when the rest of the canvas changes (`frameAlone`), and a
  frame that lets go of its HTML for its source keeps its version (`setRenderedHtml`, `server/canvas/frames/frameHtml.ts`).
  Jobs that prepare a document share one private copy of the canvas (`server/canvas/frames/frameChange/canvasCopy.ts`) and one
  way to answer what it lacks (`answers.ts`); `size.ts` says which frames are large. A refusal made in a job
  (`ComponentError`, `WriteRefusedError`) reaches the caller as the same error (`REFUSALS`,
  `server/canvas/frames/workerOperation.ts`).

  **Order of saves.** Local browser saves (frame PATCH with HTML, marked `browser` on `write-frame`) have a separate
  worker, so a
  burst of agent saves cannot delay typing. The writes of a frame's HTML land in the order they came
  (`server/canvas/frames/frameChange/order.ts`): a small edit, a stream's chunk or an inserted instance waits for the whole save
  before it, and starts a turn of the event loop later, so a save is answered with its own version. A versioned
  save checks its version again after waiting. A browser save overtaken by another writer gets a conflict, even
  without a requested version; an agent's or an import's without one overwrites what is there. The server checks
  the destination page and commits the HTML and metadata together.

  **Agents' documents.** Agents' whole documents are saved by `saveDocument` and `createDocument`
  (`server/agents/agentDocuments.ts`) for the
  agent API, MCP and the Doop Agent. They answer the frame and a promise of its review (`server/agents/frameReview.ts`):
  what it should have reused, and whether it reads back as it was sent. A large frame is reviewed on the worker
  too, after the save, which a failed review leaves standing.
  The workers report parse costs to the same operation. Only the server saves revisions, records issues,
  updates history and tells the room. Tests include `canvasWrites.test.ts`, `largeFrameSaves.server.test.ts` and
  `frameMutations.server.test.ts`.

  **Workers.** Local propagation, browser saves, all other saves and actor rendering each have a separate Piscina pool
  (`server/canvas/frames/frameThread.ts`)
  with at most one thread. Each queue submits one job at a time so the deadline starts at dispatch.
  The propagation worker prepares the frame and compares the stored forms on a private copy. A library
  lookup or a read of another main's frame sends its preparation back to the live store. Only
  the server commits, after checking the frame, definitions and canvas supplies again.
  The server keeps a private copy of the supplies so it can detect in-place token edits.
  A conflicting edit queues another visit. The worker exits after a minute idle.
  The 30 s turn timeout (`TURN_TIMEOUT_MS`) pauses while waiting for the worker. On timeout,
  the signal cancels the render, Piscina retires the busy thread and the canvas moves on.
  A canvas deleted mid-turn, or a job that ended,
  keeps nothing of the answer and reports nothing. A failing turn is undone, said and
  skipped, as before, and a tick never rejects. Detaching every instance is `detach-instances`
  (delete_component's `detach_instances`, REST `/detach-instances`), answering the ids it
  queued, and the frames only when asked (`frames: true`, the agent tools). Every server write
  to a canvas's frames, components and tokens now goes through the entry.

  **Token restyles.** For a large local restyle, `server/canvas/components/tokenRestyle.ts` runs the command against
  private token data first.
  A Piscina worker computes the frame changes in batches. The server checks definitions and supplies again
  and applies the command synchronously. It uses each result only for the exact input HTML, defers open
  streams as usual and charges worker time to the same restyle budget. Ordinary lean value changes that
  reach no font still skip every frame.

  Tests: `canvasWrites.test.ts`,
  `importWrites.test.ts`, `canvasWritesLibrary.test.ts`, `writeBoundary.server.test.ts`.

- One function per command: what a command does to a canvas (its checks, their order, the frame it leaves) is one
  function in `shared/`, which reads and writes the canvas through a store. Both hosts run it, each over its own store:

  | Commands                                                         | Function                                                 | Server's store                                                            | Actor's store         |
  | ---------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------- |
  | `create-frame`, `write-frame`, `edit-frame-html`, `edit-element` | `runFrameCommand` (`shared/frameCommands.ts`)            | `documentStoreOf` (`server/canvas/actions/frames.ts`)                     | `ActorCommandStore`   |
  | a frame's other fields, stack, sign-off, deletion, element ids   | `runFrameDetailsCommand` (`shared/frameMetaCommands.ts`) | `detailsStoreOf` (`server/canvas/actions/frameDetails.ts`)                | `ActorCommandStore`   |
  | tokens and themes                                                | `runTokenCommand` (`shared/tokenCommands.ts`)            | `tokenStoreOf` (`server/canvas/actions/tokens.ts`)                        | `ActorTokenStore`     |
  | components and instances                                         | `shared/componentCommands.ts`                            | `componentStoreFor` (`server/canvas/components/componentCommandStore.ts`) | `ActorComponentStore` |

  A rule goes into the shared function, never into a store or a handler. Around it, for both hosts alike:
  `server/canvas/writeCommands.ts` makes the function's command from the entry's, with what only the server knows (is an agent
  streaming into the frame, the workspace's statuses); `server/canvas/actions/frameFiling.ts` files each frame the function
  wrote; `server/canvas/writeAnswers.ts` makes the caller's answer, refusals included, from what the function came to and the
  canvas as memory holds it right after. An actor canvas goes through the same three around the actor's commit
  ([actor-writes.md](actor-writes.md)).
  An agent's write into a frame another agent is streaming into is refused, unless it replaces the whole document
  (`refusesUnclosed`, `shared/frameCommands.ts`). A stream with no chunk for 30 s is abandoned (`isAbandoned`, which the
  idle clock goes by too) and holds nobody up: the refusal names it, and `runCanvasWrite` settles it, or closes it if
  that fails, and makes the write again. Settling comes first because the stream may have left a component tag open,
  which is not for the other agent to close.
  Streams, version restores and page copies still run in the server's own order, by the shared rules.
  Tests: `actorCommands.test.ts`, `actorFrameMetaCommands.test.ts`, `actorTokenCommands.test.ts`,
  `actorComponentCommands.test.ts` and `actorStreamCommands.test.ts` run each command over both stores and compare
  what is left.
