# Canvas actors: storage, rendering and dry runs

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Which canvases live in an actor

- Canvas actors (`server/canvas/actor/actorFrames.ts`) are optional. Enable them for an account with
  `bun run flags enable canvas-actors editor@example.com`. With a runtime configured, the server can also
  enable actors at signup while fewer than `CANVAS_ACTORS_SIGNUP_CAP` accounts have the flag. The default
  is zero. A failed enrollment leaves signup working. New canvases and copies for an enabled account use
  `canvases.frame_store = 'actor'`. A `CanvasActor` (`actors/actor.ts`) stores frame HTML in SQLite.
  The `frames` rows in Postgres keep every other column, `html` empty, written with every commit the
  server applies. Such a canvas is written by its actor alone, from its birth: a new one's actor is seeded empty,
  a copy's with the copy ([actor-writes.md](actor-writes.md), New actor canvases). The actor holds each frame at rest, as a row
  does (Compact frame storage): the actor's own commands store it so, and the store writes the references out
  where it reads (`takeStoredHtml`), a frame a turn, so a changed main writes no frame there either and its frame
  versions are stored at rest. A browser writes its frame to the actor with the instances written out, and the
  actor stores it at rest like any write. Both forms are read; an actor's existing frames go to rest on their
  next write.

## Backends

- A canvas's design (frame HTML, components, tokens) is kept by its backend, `CanvasBackend` in
  `server/canvas/canvasBackend.ts`: `postgresBackend` (`server/canvas/postgresBackend.ts`) or `actorBackend`
  (`server/canvas/actor/actorBackend.ts`, over the rest of `server/canvas/actor/`). Both are here to stay: Postgres is what
  self-hosting runs on. `server/db/persist.ts` hands every save, copy and deletion to the backend, and `server/canvas/store.ts`
  every load, and neither asks which one it is. persist.ts keeps what is the same for both: the canvas row, the queue of
  frame rows, versions, history. The store keeps the canvas in memory and decides when a page or a canvas is read and
  leaves. A backend imports neither; what both use is in `server/db/writes/`.
- Loading: `isOpen` says whether a canvas's frames can be read by page. A Postgres canvas always is; an actor canvas is
  while its actor is followed. `open` settles which frames there are and reads the ones asked for, `readHtml` reads a
  later page, `close` ends it once no page is in memory. Both reads fill the memory they are handed (`CanvasMemory`, the
  store's side: which frames the canvas has, and a frame's stored HTML taken in as it renders). `begin` is for a canvas
  made here, open from the start. `contentLeftOut` answers how to read the components and tokens a canvas's rows lack.
  `/healthz/store` groups its counts by `Canvas.frameStore`, the one place the store looks at it other than to
  find the backend.
- There are two ways to find one, and they can differ. `backendOf(canvasId)` is the backend that takes the canvas's
  writes now (`server/canvas/actor/actorCanvasRegistry.ts`). `backendNamed(frameStore)` is the one the canvas or its row names, for
  a canvas the first cannot know: a copy being stored, or an account's canvas this process never read. A new actor
  canvas names its actor from the start and is Postgres's until the operation that makes it commits; `runCanvasWrite`
  refuses to write its design meanwhile. The store loads and closes by the name, as such a canvas is open on its actor
  before the commit. Tests: `tests/canvasBackend.test.ts`, `tests/actorLoad.test.ts`.
- `readStreams` answers which frames an agent is still streaming into, by what the actor has stored: a restarted server
  has forgotten its streams. Postgres stores none.
- Write commands do not go through the backend: `writerOf` in `server/canvas/canvasWrites.ts` says who runs one, this server
  or the canvas's actor. A command is implemented once for each, and `tests/actorHost.test.ts` runs every command on
  both kinds of canvas and compares what they leave. Its last test fails for a new command it does not run yet.
- Other server code does not check which kind of canvas it has (`isActorCanvas`, `frameStore === 'actor'`). When
  something new differs between the two, give `CanvasBackend` a method. The few checks left are for who runs a write
  command, browsers that talk to the actor directly, checks below the store, labels and counts.

## Rendered frames

- The actor can also answer its frames rendered (`renderedFrames(ids)`):
  references written out and written-out instances brought up to their components, the HTML `store.wakeHtml`
  makes of the same stored frame and definitions, by the same engine (`shared/componentEngine.ts`,
  `shared/frameWake.ts`; `server/canvas/components/componentEngine.ts` is the server's entry to it, which puts the work budget in
  front of its parses; the engine has one host a process, and `setEngineParsers` throws on a second, different
  one). An answer carries at most 3.5M characters of rendered HTML (`RENDERED_ANSWER_CHARS`, counted in
  JavaScript; one larger frame comes alone) and names the frames left to ask for again (`remaining`): rows are
  read a step of about 500K stored bytes at a time until the answer is full (sized by SQLite's `octet_length()`,
  read from the row header without loading the HTML), and a frame rendered and then not fitted is kept for the next
  call, unless the parse budget stopped it. A frame is
  rendered per turn of the event loop and on a parse budget of its own (`shared/parseBudget.ts`: 96 MB and
  2000 ms in the parser, the defaults of the server's `DOOP_WORK_BUDGET_*`; the actor does not read the
  server's environment, so a caller hands its own over as `options`: at most 1024 MB and 30000 ms, which is also what 0, the
  server's "no limit", and anything larger mean); nothing is
  carried from one piece of work to the next. One that throws or goes over comes with its references as
  placeholders, as the server reads such a frame, and is named in `failed`, as is one whose written-out
  instances could not be brought up to date. `lost` names the frames answered with a reference nothing here
  renders and `components` says how many definitions the actor holds, so a caller can tell an actor without
  its copy of the canvas's components from a component that is gone, and fall back. Calls to an actor run one
  at a time (the method is not `@Interleave`); the read still stops, keeping nothing, if the actor's revision
  moves between two turns. Everything in the actor that runs the engine reads and writes its rows
  synchronously through `actors/actor-db/rows.ts`, whose statements are built from the Drizzle schema and run on
  `this.db.exec`; it is also the one place a component, its revisions and their pruning are written, for the
  server's saves and a prepared write alike, and a failure there is a `StorageError` (a `HostFault`), which
  nothing that turns a failed render into placeholders catches. Definitions are read one way
  (`actors/actorDefinitions.ts`): kept per component while the actor is awake and read again when their row's version
  changes, the same objects from call to call, and a definition's `history` is read from SQLite only when
  the engine first reads it (a written-out instance on an older revision, a hollow definition). A reference
  is resolved by one rule wherever it is resolved (`findComponent` in `shared/components.ts`: by id, else by
  name whatever its case, the definition not deleted, else the first made), never by the order definitions
  are listed in, which differs between the server's memory, a restarted server and an actor's rows. What a read
  has to say (a lost reference, a revived definition) is logged once per wake (`WakeNotify`), since a read
  writes nothing. The server's actor host reads with it the documents a commit's answer leaves out
  ([actor-writes.md](actor-writes.md)). The engine ships
  with the actor. A caller has to handle older runtimes without the operation.

## Prepared writes and dry runs

- The pass that prepares a frame write runs against the actor's store too: the
  pipeline (`shared/framePipeline.ts`, with `shared/componentCss.ts` and `shared/frameRest.ts`) takes everything
  it reads and writes through `FrameWriteStore` (the canvas's components, a frame's HTML by id, saving a
  definition with its revision, the two storage switches, id minting, and what to do about a component the
  canvas does not have), the server's being `writeStoreFor` in `server/canvas/components/components.ts` (journal, work budget,
  library adoption) and the actor's `ActorWriteStore` (`actors/actorWriteStore.ts`), synchronous over `this.db`,
  made for one write, starting from the actor's kept definitions and meant for use inside the actor's
  transaction; it reads a frame the way the actor reads one for anybody (`readStored`, with `strict`), once a
  write whatever came of it, asks the frame as anyone is shown it where a main is, as the server asks its
  memory (a frame whose stored text does not hold the component's id at all is a no without rendering; the
  others a write looks into are rendered on one parse budget between them, apart from the write's own, by
  which alone such a read refuses the write, and what they render to is kept with the actor's definitions
  from write to write, up to 16M characters, while the frame's row and the definitions stand), refuses a write that would derive a main from
  a frame it cannot render whole (`UnrenderableFrameError`), and on `committed()` drops what the actor holds
  of exactly the definitions it wrote (a rolled-back write leaves them). Fonts and tokens are not the pipeline's: a caller passes what
  else a write does as `prepareFrameDocument`'s `finish`.

  **Dry runs.** `dryRun(command, settings)` runs a command of the canvas write entry in a transaction
  it rolls back and answers what it would have committed (the frame's fields, its HTML as held and at rest, the
  definitions saved, issues) or why it would write nothing (`refusal`: missing frame or page, an id already held
  on create (`exists`), conflict, inline data as the raw finding for the server to word, an edit not found,
  ambiguous or only in supplied blocks), the documents only while they fit an answer.

  **Frame HTML and token commands.** Today the frame HTML
  commands (`create-frame` with the id the server minted, `write-frame`, `edit-frame-html`, `edit-element`), run by
  `runFrameCommand` (`shared/frameCommands.ts`) over `ActorCommandStore` (`actors/actorCommandStore.ts`: the
  write store plus frames' fields, its own tokens and themes, and what `settings` carries: the library fonts
  and the canvas's page ids, the first being where a frame with no page is; `server/canvas/actor/actorDryRun.ts`
  `dryRunSettingsFor` builds them), and the design token commands (`create-tokens`, `set-tokens`,
  `set-token-themes`), run by `runTokenCommand` (`shared/tokenCommands.ts`) over `ActorTokenStore`
  (`actors/actorTokenStore.ts`: the tokens and themes the command leaves, written to the rows that differ, and every
  frame a rename or a change of what the canvas supplies restyles, all in the
  one call on its parse budget: only frames whose stored text could change are rendered (`mayRestyle`, never
  narrower than the rule), read as the server's memory holds them, a lost reference as its placeholder),
  answering `kind: 'tokens'` (results, tokens and themes after, the restyled frames; everything counted against
  `RENDERED_ANSWER_CHARS`, documents left out first, then frames, `omitted`) or a refused theme list
  (`refusal: themes`).

  **Section moves.** The actor saves the resulting section list, request ID and revision with the
  frame positions. The server saves the applied revision alongside the page in Postgres. On recovery
  and cold open, the server's index read requests only newer snapshots. A late move event triggers
  the same recovery. Browser index reads omit these snapshots. Deploy the actor with `move-frames`
  and the updated `copy-frames` before the server. Keep the section-aware page save handler
  on rollback so renaming or reordering a page retains its sections.

  **Frame metadata commands.** The commands beyond a frame's HTML (`frame-meta`, `move-frames`, `restack-frames`, `set-approval`,
  `agent-approval`, `delete-frame`, `restore-version`, `stamp-element-id`, `stamp-element-ids`) run by
  `runFrameMetaCommand` (`shared/frameMetaCommands.ts`) over `ActorCommandStore` and answer `kind: 'frames'`
  (`DryRunFramesAnswer`: the frames written, a deletion, the HTML of a restore or a stamp, mains a deletion
  released, element ids, what a restore replaced; everything counted, documents and definitions left out
  first); what only the server knows comes in the command (`streaming`; a restored version's stored HTML and
  size, since versions stay in Postgres; the element ids a stamp writes, which the server minted and its local
  host writes too, so both hosts stamp the same ids), and sign-off is kept on the actor's frame rows. Whether an
  agent wrote what a restore replaced stays the server's. A stamp is made into the frame rendered whole (a
  frame that cannot be is refused, never stamped as placeholders), at most `MAX_STAMPS_PER_WRITE` selectors a
  write (the boot backfill sends a frame's comments in writes of that size); in the actor its parses go through
  the engine's host parsers (`StampParsers`), so it is charged to the command's parse budget, while the server's
  stamps keep parsing off the work budget; a restored version is rendered on the command's budget too. Their
  refusals are kinds the server words (`frameMetaError` in `server/canvas/pageTools.ts` for a metadata patch).

  **Component commands.** The
  component commands (`create-component` from markup or an element, `create-components`,
  `update-component`, `delete-component`, `restore-component`, `restore-component-version`,
  `insert-instance`, `change-instances`) run by
  `runComponentCommand` (`shared/componentCommands.ts`, the write half of `server/canvas/components/componentActions.ts` moved
  there; the server's local host runs the same functions over `componentStoreFor` in
  `server/canvas/components/componentCommandStore.ts`) over `ActorComponentStore` (`actors/actorComponentStore.ts`: every frame
  written as a frame command writes one, `applyWrite` and `create-frame`. SQLite stores direct template references in
  `component_dependencies` and per-frame markers and placements in `frame_component_refs` in the same transaction.
  Older frames get their rows on first usage lookup. `actorCounts` resolves names against the current definitions
  and follows parents with `nestingOf`. Ambiguous counts still require rendering. Deleting a component freezes its
  instances. `snapshotRows` and `restoreRows` undo a refused `create-components` entry without a savepoint) and
  answer `kind: 'components'` (`DryRunComponentsAnswer`: the entry's answer with definitions by
  id, the frames written, their issues, a Components page added, the components the server would queue; a
  changed main writes no other frame there). Ids come in the command (`ids`: definitions, frames, a page, and a
  `seed` the server's entry mints for each command, from which both hosts draw element ids and part keys in
  order, `withIdStream` in `shared/elementId.ts`; the local host takes them too and mints the rest as before; an
  id given that a frame or component has already refuses the command), the Components page in the settings
  (`componentsPage`).

  **Workspace library.** The workspace library ("server resolves, actor applies";
  `shared/libraryCommands.ts`, whose rules the server's own adoption, pulls, copies and token carry run too:
  `adoptionOf`, `relinked`, `pullLinked`, `importDependencies`, `libraryTokensMissing`): a frame, meta or component
  command whose pipeline meets a name the canvas lacks (`missingComponent` in `ActorCommandStore`) answers
  `refusal: needs` with the names, unless it says the server resolved them (`libraryChecked`) or attaches what they
  resolve to (`library`, a `LibraryAttachment`: the published snapshots and each name's closure, a name two
  libraries publish as its `library_ambiguous` issue, which snapshots their library deleted, the library tokens
  they name; a name none publishes listed alone, as unknown). `server/canvas/components/libraryAttachment.ts` builds it from the
  server's library state with the resolver its own writes use (`resolveInLibraries`; `libraryAttachmentFor`,
  `withLibraryAttached`: entitlement `libraryBlock` and ambiguity decided there, as today). A name the attachment
  does not list (one only an adopted template names) is answered `needs` again, and `runResolvingLibraries`
  resends with every name asked so far until nothing new is needed (`MAX_LIBRARY_ROUNDS`, 4). Both hosts take a
  name up by one rule (`takeUpNamed`), stamped by the host's clock (the store's `now`, never `Date.now` in the
  shared rules); the actor in the same transaction (local names won already; `MAX_COMPONENTS` and an id that is
  the canvas's own checked inside, as the server's `unknown_component` issue), then creates the tokens they name
  (`actors/actorLibraryTokens.ts`, the create-tokens batch, as the server's carry after such a write lands; the
  frames it restyles are written by the command, so `wroteFrames` and the answer show them as left), and answers
  `library: { adopted, carried, restyled }`.

  The library commands (`import-component`, `sync-component`,
  `sync-library-updates`, `pull-library`, `carry-library-tokens`) read other canvases, so
  `libraryDryRunCommand` attaches what they read (the publication, each linked definition's latest one as
  `origins`, a copy's source definitions with their stylesheets as this canvas takes them, only where the caller
  may read them) and throws the server's refusals before anything is sent; they run by `runLibraryCommand` over
  `ActorComponentStore` and answer `kind: 'components'`. Views, reuse notes and
  activity stay the server's.

  **Stream commands.** The stream commands (`append-frame-html`, `settle-stream`, `close-stream`) run by
  `runStreamCommand`
  (`shared/streamCommands.ts`) over `ActorStreamStore` (`actors/actorStreamStore.ts`) and answer `kind: 'stream'`
  (the frame, its documents, the stream after it, `applied: false` for a stream not the one found idle). A
  stream's state (`StreamRecord`: writer, escaped latch, `base`, `tail`, carried issues, renames waiting for the
  close, last activity) is a row beside its frame (`streams`, actor migration `0004_streams`); a command may
  carry the stream the server holds (`stream`, `actions.streamState`), which is kept in place of the row first
  (null: none open; its `base` may be left out once the actor holds the stream, and is written once per
  stream, answered only as a length and SHA-256); on an actor canvas the server sends none, and
  the actor's row is the stream. Every dry run's settings carry the server's open
  streams too (`DryRunSettings.streams`, `actions.openStreams`, without bases), kept in place of the rows first:
  a token restyle defers a frame being streamed into, and a whole-HTML write (`write-frame`,
  `edit-frame-html`, a component command's frame writes; `restore-version` before it writes) closes the frame's stream as the server's
  `finishStream` does (`FrameCommandStore.closeStream`). The server runs the same rules (`chunkWrite`, `chunkInlineData`,
  `streamClosing`, `settlingWrite`, `deferRename`) over its in-memory streams (`memoryStreams` in `server/canvas/actions/playback.ts`,
  `streamHost` in `server/canvas/actions/streams.ts`); a token restyle in either host defers a frame being streamed into.

  **Checks.** A command or
  settings not of their shape (`checkDryRun` in
  `actors/actorCommandStore.ts`: `checkCommandObject` first, then `checkTokenCommand`, `checkLibraryCommand`, or
  `checkComponentCommand`, `checkStreamCommand`, `checkFrameMetaCommand` or `checkFrameHtmlCommand` with
  `checkLibraryFields`, and `checkCommandSettings`) and a parse budget
  overrun reject the call. `run` runs the same code and commits it ([actor-writes.md](actor-writes.md)); `dryRun`
  itself is called by tests only.

  Ids: the server mints a new frame's id, a component command's ids and an id
  seed into the command (`withMintedIds` in `server/canvas/actor/actorDryRun.ts`), and the actor draws element ids and part
  keys from that seed (`DryRunSettings.seed`), so a repeat of the command mints the same ids. Only what the
  command itself mints draws from it: reading a stored frame and working out its stored form (`wakingHtml`,
  `readStored`, `restingHtml`) never draw from an open stream (`withoutIdStream`); a restore's read of its
  version is the one opt-in (`ReadIds.ownIds`), on both hosts. The engine never draws for a nested instance:
  its id is derived from its owner's and its part key, or its place among the owner's keyless uses.

  Parity tests: `tests/actorWriteStore.test.ts`,
  `tests/actorCommands.test.ts`, `tests/actorTokenCommands.test.ts`, `tests/actorFrameMetaCommands.test.ts`,
  `tests/actorComponentCommands.test.ts`, `tests/actorStreamCommands.test.ts` and `tests/actorLibraryCommands.test.ts` in
  process on Node's SQLite with the actor's schema,
  `tests/actorPreparedWrite.test.ts` in the local runtime.

  **Types.** A type an actor operation takes or answers must be
  declared in `actors/actor.ts` itself (the actor compiler's declaration pass does not follow imports under the
  project's tsconfig: `actors:generate` refuses it as an "unbundled public type dependency"), so the server and the
  browser import those types from there, with `import type` (the one edge into `actors/` the layer rule allows,
  [CODESTYLE.md](../CODESTYLE.md#layer-boundaries)).

## Content in the actor

- The actor also keeps what its frames are rendered from
  (`components`, `component_revisions`, `design_tokens`, `canvas_settings` in its SQLite; `content` lists them
  with their sizes, `componentsOf` and `revisionsOf` read them a bounded few at a time), each kept as the JSON
  the server hands over. Its actor is the only place an actor canvas's components, their revisions, its tokens
  and its token themes are kept, and its commands change them: a new canvas starts with none, a copy is seeded
  into its actor whole ([actor-writes.md](actor-writes.md), New actor canvases). So
  `persist.saveToken` / `deleteToken` keep no rows for it, and a component's row has none of its content (below;
  `canvases.token_themes` is written with the canvas row but not read; the actor's `tokenThemes` setting is), a read of the canvas loads none of them, and `canvas.components` / `canvas.tokens` are accessors that throw
  `CanvasContentNotLoadedError` until read (`server/canvas/canvasContent.ts`, as an unloaded frame's `html` does; not
  enumerable, so a spread leaves them out).
  `store.loadContent(canvasId)` reads an actor canvas's content (`loadActorContent` in `server/canvas/actor/actorContent.ts`: the index, then components and
  revisions in reads of at most 4M characters), shared by concurrent calls and kept until the canvas leaves memory, and fails
  when the canvas's own actor does not answer. With it come the canvases reading it reaches into
  (`contentReachOf`: the canvases its linked components came from and its workspace's libraries, not the
  canvases using a library), through `store.content.loadOthers(ids, { tolerant })`, the one way other canvases'
  content is brought into memory: tolerant, a canvas whose actor is away is logged, left asleep and left out
  (`store.componentsIfLoaded` / `tokensIfLoaded` answer nothing for it, which is how `librariesForCanvas`,
  `libraryConsumers`, `libraryOrigin` and `carryLibraryTokens` read another canvas), and asked again by the
  next call. A canvas loaded with its reach is remembered (`reachLoaded`), so `loadContent` works nothing out
  for it until `store.content.reachChanged` (a component linked from another canvas, a publish or withdrawal, a
  workspace move). `loadPages` awaits `loadContent` before any
  frame is woken, as do `loadForFrames` / `loadForPage`, `renderableFrame`, the REST middleware for every
  canvas, frame and comment route (the HTML-free ones load content alone) and the room join. What reads
  across canvases loads them where it is asked: an import its source (not tolerant: a 503), the list of
  importable components every readable canvas (one away is `unavailable`), and the answers about a library's
  consumers every canvas of its workspace, its ids listed from Postgres (`workspaceCanvases`, read by
  `libraryConsumers`: `GET …/library` for a library, update-everywhere, and
  the tools `publish_library` and `update_component` on a library, before their write). Every definition in
  memory of an actor canvas came from its actor, so `atRest` may refer to any of them.
  `bun run flags move-back` (`server/canvas/canvasMoves.ts`) copies its frames, components, their revisions, tokens and
  themes from its actor back into their Postgres tables and clears `frame_store`, in one transaction, with a log
  line of what it moved. Tests: `canvasContent.fast.test.ts` (the accessors), `contentLoads.test.ts`
  (a library that cannot be read, the reach worked out once) and the content cases of `canvasActors.server.test.ts`.
- An actor canvas has a `components` row per component without its content (template, CSS, head, props, slots and code
  are empty; `actorComponentRow` in `server/db/contentRows.ts`), as its `frames` rows have no HTML. The rows are for what is
  asked of many canvases at once, today the workspace's list of its libraries: which components there are, their
  `source` and `status`. Nothing renders from them, and the canvas itself never reads them. They are written as the
  server files the actor's commit, with a copy, and, for what it did not hear, when the canvas's content is next
  read (`fileMissedComponents` in `server/canvas/actor/actorComponentRows.ts`). At boot `fillActorComponentRows` writes them,
  one canvas at a time in the background, for the actor canvases that have none in workspaces that have a library.
  Tests: `actorComponentRows.test.ts`.

## Loading and following an actor canvas

- Everything else
  about it is the same: the server holds it in memory like any
  canvas while it is open (metadata from its rows, no actor asked), pages, history and activity stay in Postgres, the
  room carries its frames. Its actor is read and followed only while a page of the canvas is loaded: the
  first `store.loadPages` (`openActor` in `server/canvas/actor/actorLoad.ts`, `openActorCanvas`) reads the actor as an index (`index`: ids,
  versions, HTML sizes in bytes) and then, in reads of at most 4M characters (`frames`, three at once; one answer
  with every frame whole stopped coming back past tens of megabytes), the frames of the pages asked for plus
  any frame the rows lack or hold at another version, takes that as the authority over the rows (rows brought in
  line, `alignActorFrameRows`; a frame the index lacks leaves) and opens the server's socket. A later page is
  `frames(ids of that page)` in the same bounded batches (`readActorFrames`). What the actor commits (a
  command's, a browser's edit) comes on the socket as a `committed-write` event, which the feeder applies
  ([actor-writes.md](actor-writes.md)); the socket opens on the index, and memory behind it is read again.
  `evictIdle` drops its pages like any other canvas's, and
  once none is left `closeActor` closes the socket. `/healthz/store` counts actor canvases apart (`byStore.actor`, [frame-storage.md](frame-storage.md)). A load
  whose actor does not answer fails, never an empty canvas: a room join closes with 1011 and the browser
  retries. The flag points are the canvas's backend (Backends, above), `placeCanvas` in `store.createCanvas` /
  `duplicateCanvas`, and `api.updateFrame` on the client, which
  sends plain edits on such a canvas straight to its actor (`src/lib/actorFrames.ts`, ticket from
  `GET /api/canvases/:id/actor?frameId=`, which loads that frame's page, the whole canvas when no frame is
  named), falling back to the app API in the same per-frame
  queue. Boot reads no actor canvas, and an idle one leaves memory whole like any other canvas
  ([frame-storage.md](frame-storage.md), Canvases in memory), once its feeder is done. The actor checks a
  socket's access version on open and on each command. Every access change (`server/canvas/canvasSharing.ts`: `setLinkAccess`, `removeMember`, `setWorkspace`, `deleteWorkspace`,
  `workspaces.removeMember`, a ban or account deletion through the auth hooks) calls `revokeActorAccess` after
  commit, retried until the actor confirms, loaded or not (a socket can outlive its canvas's time in memory): a
  canvas not known in memory to be on an actor is looked up by its row (`frame_store`, one query for all the
  canvases of a change, `accessReads.readActorRevocations`), and a deleted canvas's revocation stops. A
  ban or deletion revokes every canvas the account can reach and canvases recorded in `actor_ticket_holders`,
  including visits before the server restarted (`revokeUserActorAccess`). A workspace change rechecks all ticket holders against Postgres and
  closes sockets on canvases where a role changed, plus every actor canvas filed in that workspace
  (including sockets from before boot). A failed lookup falls back to all actors. Workspace deletion
  uses the actor ids and tokens returned by the move to personal space, including canvases out of memory.
  Workspace member removal, workspace deletion and `writeCanvasAccess` store a fresh
  `canvases.pending_actor_revoke` token with the change. A canvas access write starts revocation
  from its returned token even if the canvas left memory during the write. Boot retries outstanding tokens and each
  confirmation clears only its own token. Other retries live in memory. An old socket can still work
  until the actor advances the version. A deleted canvas's actor is destroyed once its in-flight saves land, retried, with a
  durable note in `actor_cleanups` that boot resumes. Canvases never move automatically: existing ones stay
  put, turning the flag off only affects new canvases, and `move-back` (server stopped) closes the actor's
  sockets and copies an owner's actor canvases back into Postgres (Content in the actor).

## Tooling

- `bun run dev:actors` and `test:actors` start a local Durable Actors 0.26.2 runtime (Bun 1.4.2+).
- `actors:migrations` generates migrations for the actor's SQLite database in `actors/actor-db/`.
- `bun run actors:generate` and `bun run actors:check` generate or check `generated/actors/` against
  the locally compiled contract.
- For an existing runtime, set `DURABLE_ACTORS_CONTROL_PLANE_URL`, `DURABLE_ACTORS_PROJECT_ID` and
  `DURABLE_ACTORS_API_KEY` on the server. Use HTTPS for remote connections.
- Stop the server before moving canvases back to Postgres. Use `bun run actors:move-back editor@example.com`
  for the local runtime and `bun run flags move-back editor@example.com` for a configured runtime.
  With `DATABASE_URL` set, both commands require an explicit `DURABLE_ACTORS_CONTROL_PLANE_URL`
  before opening the database. Only the embedded database can start a local runtime automatically on move-back.
- `actors:inspect <canvasId> [frameId]` prints
  what a canvas's actor holds (each frame's size, form and version, or one frame's stored HTML) through the
  actor's read operations alone.
