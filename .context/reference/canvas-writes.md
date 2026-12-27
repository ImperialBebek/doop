# The write boundary and canvas writes

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Canvas writes

- `server/actions.ts` is the public entry point. It lists the exports by module. Within `server/actions/`,
  import helpers directly from the module that owns them to avoid a cycle through the entry point.
  `effects.ts` handles commit and rollback for the action modules. For a frame edit, start in `frames.ts`.
  `versions.ts` groups edits into versions, `restore.ts` restores them, `streams.ts` handles incoming chunks,
  and `playback.ts` controls what viewers see while a frame is being written.

- Write boundary (`server/journal.ts`): every operation is one transaction over the in-memory
  state. `runOperation` opens it (an MCP tool call, detached from its HTTP request; a resident tool
  call; one frame of the propagation queue; an idle stream's settling), and the HTTP middleware
  opens one per request, committed as the response starts and undone by `undoRequest` when the
  handler threw. A write changes memory at once and records its undo (`recordUndo`); everything that
  leaves the process waits for the commit in order (`afterCommit`: `persist.*` rows, room
  broadcasts, activity, frame versions, canvas events, thumbnail purges, `propagation.enqueue` /
  `resumeFrame`, kicks to the resident agents), and `postCommit` runs follow-up work as a
  transaction of its own. A throw, a `WorkBudgetError` above all, undoes in reverse and drops the
  queue. Inside an open transaction `transaction` / `atomic` is a savepoint; the frame, token and
  component actions are `atomic`, so one called outside any operation (a job, a timer) is still
  all-or-nothing. `checkpoint()` is a sub-commit, for partial progress that is meant to stay
  (a pulled component of an import, each canvas of
  `update_library_everywhere`) and before an await that depends on committed work (the element-id
  stamp's durable write). No isolation: an undo restores only what is still its own write (a
  frame's `updatedAt`, a definition's identity). Presence touches are never queued.
  `store.duplicateCanvas` / `duplicatePage` are durable first and not undone (a page copy of a canvas
  kept in an actor is the actor's commit instead: actor-writes.md). Every store write
  calls `requireBoundary`: outside a transaction and not marked with `outsideOperation(reason, …)`
  it does what `DOOP_WRITE_BOUNDARY` says (`warn` in development, `throw` in the integration
  harness, `off` in production). Tests: `journal.test.ts`, `storeJournal.test.ts`, the
  fault-injection sweep `workBudgetCommit.test.ts` (memory, a modelled database and a viewer's
  replayed copy, for every write operation) and `writeBoundary.server.test.ts` (the real server: a
  refused write leaves the canvas's rows as they were, one that lands survives a reboot).
- Background row writes (`queueRowWrite` in `server/db/writes/rowQueue.ts`): memory changes first and the row
  follows after the commit, awaited by nobody. Canvas rows, members, comments, activity, tasks,
  feedback, guidelines and their versions, tokens, library components, design memory and a canvas's
  deletion go through one queue keyed by table and row: a row's writes run one at a time
  in the order they were made, and a write that fails is tried again after 0.5, 5 and 30 s (a
  shutdown cuts the waits short) before the row's next write runs, so a retry never lands over a
  newer state. Each write carries its row as committed when it was queued, and a retry
  is the same write again (an insert of a fixed id does nothing on conflict). A canvas delete waits
  for every queued write of the canvas first. A write its caller awaits (a page copy, `saveCommentNow`)
  runs in its row's order too (`inRowOrder`), once, its failure the caller's. A frame's page
  repair, its delete and its asset refs are not retried: a frame's own saves are outside this queue,
  so a late retry could undo a newer one. Component rows
  have their own queue (`componentQueue.ts`, only the latest state waits, same retries).
  Frame versions serialize by frame in `versionQueue.ts`. Frames use `frameQueue.ts` for debounce and the
  idle sweep's retry (`retryFrameWrite`). Every failed try is counted by table, and the writes that
  failed their last try (now only in memory) apart, on `/healthz/store` under `writeFailures`
  (`{ canvases: { failed, gaveUp } }`); each is logged as `[db] <table> write failed`. Tests:
  `persistShutdown.test.ts`, `componentPersistOrder.test.ts`.
- Writes stored before they are answered (`mustSave(where, write)` in `server/notSaved.ts`): resolves once Postgres has
  the write, and only then does the caller change memory and tell the room. One that fails is reported under `where`
  and rejects with `NotSaved` ("Couldn't save that change. Try again."): over REST a 503 with `code: 'not_saved'` (the
  `notSaved` handler in `server/middleware/errors.ts`, import routes included; no `Retry-After`, which would make the
  browser send it again), to an agent the same sentence as its tool call's error, over MCP and in a Doop Agent run. It
  comes last in its operation: the journal undoes memory, not a stored row. Shutdown and `settleWrites` wait for it.
  Billing and the names of folders and groups use it, and access writes through `accessWrite`, whose
  `AccessNotSaved` keeps the code `access_not_saved` ([accounts-and-billing.md](accounts-and-billing.md)).
  Tests: `notSaved.test.ts`, `routeRejections.test.ts`, `sharedToolHandlers.test.ts`.
- Canvas writes (`server/canvasWrites.ts`): a frame's
  HTML and metadata are written through one entry, `runCanvasWrite(canvasId, command)`, which first takes
  every U+0000 out of the command's strings (`shared/nulBytes.ts`: Postgres stores none, so a frame holding
  one failed every save and was lost at the next restart). It is a typed
  command carrying intent (`create-frame`, `write-frame`, `edit-frame-html` with its find and
  replace, `frame-meta`, `restack-frames`, `set-approval`, `agent-approval`, `delete-frame`,
  `restore-version`, `stamp-element-id`, `copy-page` (a page with its frames, from
  `actions.duplicatePage`), and for streams `append-frame-html`,
  `settle-stream`, `close-stream`, and for tokens `create-tokens`, `set-tokens` (a rename rewrites
  the frames naming the token; a value change writes no frame under lean storage) and
  `set-token-themes` (a theme rename rewrites the frames naming it); each answers the tokens as
  its write left them, and a refused theme list rejects with `TokenThemesError`) and answering a typed result, read off its handler. An agent's
  command carries its surface (`inline: 'mcp' | 'resident'`) and the host checks the HTML it adds
  for inline data against the frame as the host holds it, by that surface's rule (`heldForms` for
  MCP, read lazily; stored HTML for the resident; a chunk joined to its stream's tail).
  For browser and import documents, `server/frameAssets.ts` turns new inline images and fonts
  into hosted URLs before dispatch to either host. Local browser uploads wait in the same
  per-frame queue as other saves. All streams check for inline data.
  Contract for every host: always a promise, a failure only its rejection, awaited
  inside an operation that awaits (Express 5 forwards rejected REST handlers to
  `undoRequest` in `server/middleware/errors.ts`; MCP and resident tool calls), so a
  rejection undoes the operation. The entry refuses a frame on another canvas than `canvasId`
  (`CanvasMismatchError`) and enforces a command's `ifUpdatedAt` as it writes
  (`FrameVersionConflict`, answered over REST as the 409 `requireFrame` gives). A canvas kept in an
  actor has its commands sent there, a new one's once its actor is seeded ([actor-writes.md](actor-writes.md)); every other
  canvas's host is local: the actions above, which still write synchronously when called, so writes, undo and
  `afterCommit` are as before. Routed: the REST frame routes, MCP and resident frame tools,
  version restore, `/element-id`, stream chunks (MCP, REST, the welcome demo)
  and idle settling. `wireCanvasWrites()`, called once at boot by `server/wiring.ts`, installs the
  actor canvas hooks and the idle stream settler (`settleIdleStreams`). The server starts the playback timer
  in `server/actions/playback.ts` through `startBackgroundJobs`. The timer reports a missing settler when it finds
  idle streams. A stream is settled only while it is
  still the one found idle (`lastActivity`); one whose settling fails for anything but its work
  budget is tried 3 times (`SETTLE_ATTEMPTS`, 1 s then 5 s apart), its error logged once, then
  closed unsettled, as a budget refusal is; a pass never rejects. Tokens from REST, MCP and the resident go through it. Component definitions
  go through it too (`create-component` from markup or an element, `create-components`, each
  entry its own unit, `update-component`, `delete-component`, `restore-component`,
  `restore-component-version`), from REST, MCP and the resident (`server/componentTools.ts`); each
  can answer a `view` (catalog entry and touched frames, read in the write's own step) when it
  asks (`view: true`: the agent tools; REST never asks, and pays nothing for it), and reuse notes
  are read where they always were. Instances go through it too (`insert-instance`, `change-instances`,
  from `insert_instance`, `update_instances` and REST `/api/frames/:id/instances`). A component
  made from an element links nothing else: the agent replaces other copies with `<doop-use>`
  itself (edit_frame_html), as the tool's note says (`COPIES_STAY_PLAIN`); REST answers the
  touched frame as `frames`.
  Imports and ingest go
  through it with `create-frame` / `write-frame` (webpage and website import over REST, MCP, the
  resident and the PostHog pull; Meta; `/ingest`; the GitHub sketches).
  `runImportWrite` is a savepoint of the request or tool call it runs in, else an operation of
  its own. `landImportFrame` (a website's pages, Meta) makes each frame its own unit and
  answers a refused one as that frame's failure, so pages already landed stay; only a spent work
  budget inside a request or tool call rejects. The REST import routes have no catch of their
  own: any failure goes to `importRefusal`, which undoes the request and answers the JSON 400
  they always did (422 for a work budget). Where one function both fetches and writes (MCP
  `import_webpage`, the PostHog pull,
  `/ingest`), a write's rejection is marked (`isImportWriteFailure`) so the import's own catch
  passes it on. The GitHub review round fetches inside its catch and writes outside it. Comment anchoring stamps through
  `stamp-element-id` (a new or moved comment, and a charged task is given back when the comment is not posted, `server/chargedWork.ts`). The boot
  backfill uses `stamp-element-ids` (`actions.stampElementIds`: every stamp of a frame in one
  annotation write, nothing for a frame mid-stream), one operation per frame, then stores the
  row before the comments name the ids. `server/actions/annotations.ts` loads `canvasWrites.ts`
  dynamically when it needs to write. The seed canvas at first boot
  stays a direct `store` write.
  The workspace library goes through it too: `import-component` (from a workspace library,
  linked, or a copy from any canvas the caller checked it may read), `sync-component` and
  `sync-library-updates` (one, or every waiting pull all or none; the caller's read check rides
  along as `readable`, `readableSources`), `pull-library` (one per canvas from
  `updateLibraryConsumers`, now in `server/libraryUpdates.ts`, which commits each with
  `checkpoint()` before the next, as before the entry; once a pull was committed, a refusal or a
  spent budget anywhere in a canvas's step (its load, its pull, the wait for its frames) stops the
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
  The background queue's frames go through it too (`propagate-frame`, `detach-frame`):
  `server/propagation.ts` sends each frame's turn through the routes `canvasWrites.ts` sets
  as it loads (`routeFrameTask`; unrouted, as in a test of the actions alone, the task's own
  handler does it). Each turn is its own operation, and each canvas has at most one turn in
  flight while the others take theirs. For a locally stored canvas, a frame or changed template
  of at least 32,768 UTF-16 code units goes to one reusable worker (`server/propagationThread.ts`).
  Whole documents and find-and-replace edits go through `server/frameEdit.ts` (`saveWithWorker`,
  `createWithWorker`, `editWithWorker`), whoever sends them: a person's editor, an agent, the API, an import or
  the design sync. A small one is prepared on the request thread. A large one (the frame, the document or the edit
  at least 32,768 UTF-16 code units, counting what the document's component references stand for) is prepared
  there only from what it changes, where the frame has a map (Frame maps, [frame-storage.md](frame-storage.md))
  and both texts the map compares are in memory (`mapAtHand`, `server/frameMaps.ts`). Anything else goes to a
  worker through `changeFrames` (`server/frameChange/change.ts`), the one way a change that takes heavy work on
  frame HTML is made: read what it depends on, work it out in a job (`server/frameChange/jobs.ts`), check that the
  frame, definitions and supplies still stand, commit. If they changed, it works the change out again, three times
  at most, and never on the request thread; then it throws `CanvasBusyError` with nothing written. Every
  `RetryLaterError` is a 503 with `Retry-After` over HTTP (code `busy` on the agent API) and an error message to
  an agent's tool. The editor sends such a save or new frame again after that wait, five times in all (`sendWhileBusy`,
  `src/lib/api.ts`). A save sent again leaves out the fields a later save of the frame took (`src/lib/saveOrder.ts`),
  and names the version it was made on if someone else has saved the frame meanwhile, so it gets a conflict instead
  of overwriting them. Tests in `busySaves.test.ts`.
  The job matches, checks inline data, refuses an open `<doop-use>` from an agent and prepares the write. What
  it lacks it asks for (`needs`) and is run again with: components from the workspace library, and whether a main
  still stands in another frame, read from that frame's own text (`holdsMain`, `server/storedText.ts`).
  A stream into a large frame takes the same way (`server/frameStream.ts`, job `server/frameChange/streamFrame.ts`):
  each chunk, the last one and the settling of an idle stream are worked out in the job by the rules of
  `shared/streamCommands.ts`, and filed by `actions.commitStreamStep`; the small ones are worked out on the request
  thread. A chunk that is refused, or answered busy, leaves the stream open for the same chunk to come again
  (`chunkComesAgain`). A chunk that arrives while its idle stream settles waits for that.
  Restoring a version of a large frame, or a large version, and showing one before it is restored are jobs too
  (`server/frameRestore.ts`, `server/frameChange/restoreFrame.ts`; tests in `restoreVersions.test.ts`).
  Instances placed in a large frame, changed there, or cut loose from their component are jobs too
  (`server/frameInstances.ts`, `server/frameChange/changeInstances.ts`): they run the command of
  `shared/componentCommands.ts` on the job's copy of the canvas. A frame whose turn in the detach queue was overtaken
  by another write has its turn again later. Tests in `frameInstances.test.ts`.
  A guarded property edit of a large frame (a property, a part, a detach or a slot reset in the editor) has its own
  transaction (`commitServerPropertyEdit`). Two jobs run before that takes its locks (`server/frameChange/editProperty.ts`):
  one works out the change to the source, and one the frame's new HTML where the frame's map cannot place the change.
  A component made of large markup or of an element of a large frame, and one changed, put back to a revision or
  brought back while its main is in a large frame, are jobs too (`server/frameComponents.ts`,
  `server/frameChange/changeComponent.ts`). The command runs on the job's copy of the canvas over a host that notes
  down what it does, in order (`Effect`); the commit does the same on the live store. `create-components` still runs
  on the main thread. Tests in `frameComponents.test.ts`.
  A command that names an element by its place in the document (`body > p:nth-of-type(2)`) is refused once the frame's
  document has changed since it was submitted, in the queue or on the worker (`onlyInPlace`,
  `server/frameChange/place.ts`). The editor first waits for its own saves of the frame (`whenFrameSaved`).
  An element's id is stamped into a large frame, or looked for in one, by a job too (`server/actions/annotations.ts`,
  `server/frameElement.ts`, `server/frameChange/stampElement.ts`): for a comment, a link to an element, a layer export
  and the boot backfill, which sends a large frame's comments a few at a time. A job that had to write the frame out
  answers its HTML as `prior`, and `changeFrames` keeps it for whoever reads the frame next.
  A job that reads the frame alone is not worked out again when the rest of the canvas changes (`frameAlone`), and a
  frame that lets go of its HTML for its source keeps its version (`setRenderedHtml`, `server/frameHtml.ts`).
  Jobs that prepare a document share one private copy of the canvas (`server/frameChange/canvasCopy.ts`) and one
  way to answer what it lacks (`answers.ts`); `size.ts` says which frames are large. A refusal made in a job
  (`ComponentError`, `WriteRefusedError`) reaches the caller as the same error (`REFUSALS`,
  `server/workerOperation.ts`).
  Local browser saves (frame PATCH with HTML, marked `browser` on `write-frame`) have a separate worker, so a
  burst of agent saves cannot delay typing. The writes of a frame's HTML land in the order they came
  (`server/frameChange/order.ts`): a small edit, a stream's chunk or an inserted instance waits for the whole save
  before it, and starts a turn of the event loop later, so a save is answered with its own version. A versioned
  save checks its version again after waiting. A browser save overtaken by another writer gets a conflict, even
  without a requested version; an agent's or an import's without one overwrites what is there. The server checks
  the destination page and commits the HTML and metadata together.
  Agents' whole documents are saved by `saveDocument` and `createDocument` (`server/agentDocuments.ts`) for the
  agent API, MCP and the Doop Agent. They answer the frame and a promise of its review (`server/frameReview.ts`):
  what it should have reused, and whether it reads back as it was sent. A large frame is reviewed on the worker
  too, after the save, which a failed review leaves standing.
  The workers report parse costs to the same operation. Only the server saves revisions, records issues,
  updates history and tells the room. Tests include `canvasWrites.test.ts`, `largeFrameSaves.server.test.ts` and
  `frameMutations.server.test.ts`.
  Local propagation, browser saves, all other saves and actor rendering each have a separate Piscina pool (`server/frameThread.ts`)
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
  The frame HTML commands' pieces are shared with the canvas actor's
  dry run (`shared/frameCommands.ts`: what the canvas supplies, `withCanvasSupplies`, which
  `withCanvasFaces` calls; the forms an edit matches, `editInForms`; `heldText`; and
  `prepareFrameDocument` in `shared/framePipeline.ts`, which `actions.prepareWrite` calls), as are the
  inline-data detection (`shared/inlineData.ts`; the wording per surface stays in `server/inlineData.ts`,
  `describeInlineData`) and escaped-markup repair (`shared/escapedHtml.ts`). The local host keeps its own
  sequencing of the commands (its actions write everything else a write does in the same step); the
  actor's is `runFrameCommand`, held to it by `tests/actorCommands.test.ts`. Both stores apply the same
  field rules (`shared/frameFields.ts`: placing and stacking a new frame, the z of a page move, a design
  change sending sign-off back to review, the next version, and `normalizeFrameFields`; a metadata patch
  checked, `checkFrameMetaPatch`, and a sign-off made, `signOff`), as are a main released from a deleted
  frame (`releasedMain`, `shared/components.ts`) and element-id stamping (`shared/elementIds.ts`, `stampAll`);
  the actor's sequencing of those commands is `runFrameMetaCommand`, held to the local host by
  `tests/actorFrameMetaCommands.test.ts`. The token commands
  themselves are shared: `actions.createTokens` / `setTokens` / `setTokenThemes` run `createTokensIn` /
  `setTokensIn` / `setTokenThemesIn` (`shared/tokenCommands.ts`: every check, renames, `restyledHtml` for a
  frame, the same composition every write uses: `composeWithSupplies`, `storedForm`, `sameSource`) over the
  server store, and add the room, activity and touch; only the store's token mutations
  (`server/store.ts` and `ActorTokenStore`) are two copies, held together by `tests/actorTokenCommands.test.ts`.
  For a large local restyle, `server/tokenRestyle.ts` runs the command against private token data first.
  A Piscina worker computes the frame changes in batches. The server checks definitions and supplies again
  and applies the command synchronously. It uses each result only for the exact input HTML, defers open
  streams as usual and charges worker time to the same restyle budget. Ordinary lean value changes that
  reach no font still skip every frame.
  Tests: `canvasWrites.test.ts`,
  `importWrites.test.ts`, `canvasWritesLibrary.test.ts`, `writeBoundary.server.test.ts`.
