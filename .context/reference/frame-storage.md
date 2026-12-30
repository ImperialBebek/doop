# Frame HTML: storage, memory and page loading

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## At rest

- Frame rows (`shared/frameFields.ts`): every frames table is written by one mapping, `frameRowFields`, so a frame
  is stored the same whichever path wrote it. Postgres writes take it through `frameRow` (`server/db/contentRows.ts`:
  a live save, a canvas or page copy, the frame rows of an actor canvas, the way back from an actor); a canvas
  actor's SQLite through `frameRowOf` (`actors/actor-db/rows.ts`, and `toRow` in `actors/actor.ts`). An unset field is
  null: `hidden`, `locked` and `demo` are `true` or null, a turn of 0 is null, and the sign-off is what the frame
  carries (a copied canvas or page has none: `server/canvas/canvasCopies.ts` clears it before the copy is written). Rows from
  before the rule may hold `false` or a turn of 0; the reads (`persist.hydrate`, the actor's `toFrame`) pass every
  row through `normalizeFrameFields`, which reads both as unset. A new frame column goes into `frameRowFields`,
  `normalizeFrameFields` and both schemas. Tests: `frameRows.test.ts`.
- Compact frame storage (`shared/frameRest.ts` and `shared/frameWake.ts`, the server's entry `server/canvas/frames/frameRest.ts`; [component-model.md](component-model.md#instances-at-rest)): the compatibility view
  holds each component instance written out. At rest
  (`frames.html`, `frame_versions.html`) an instance is a reference,
  `<doop-use component="<id>" id="…" …>` with its props, overrides and slot content. The content of a slot is a
  `<template slot="<name>" data-doop-slot-key="<part key>">`: read back it goes to the slot with that key, else to the
  one with that name, and is shown nowhere while the component has neither, so renaming, swapping or removing slots
  moves no content (`assignSlots` in `shared/componentEngine/useAttrs.ts`). Content stored before the keys goes by name, or to
  the first slot, until the frame is next saved: stored text is compared through `sameStored`
  (`shared/slotKeys.ts`), which takes either form for the other, so those rows stay editable and none is rewritten
  for its keys. A frame in memory when a slot it fills is renamed is written with the new name. A component's
  template names the slots it fills the same way. Agents write names: frame text for them has no keys, and content
  given another slot's name in an edited template loses its key (`slotsAsEdited`). Tests: `slotKeys.fast.test.ts`.
  `restingHtml` makes the references where a frame row or a version is written (`server/db/writes/restingHtml.ts`;
  a canvas or page copy: Copied frames, below; `persist.restFramesThrough`, wired in
  `server/wiring.ts`, hands it the canvas's components), and
  only for an instance whose reference, expanded there and then, gives exactly the markup the write
  pipeline would hold for it; an instance of an unknown, deleted, hollow or not-yet-stored definition
  stays written out. A frame with a map (next entry) has only its changes converted, on the request
  thread. Any other local frame or history version with instance markup and at least 32,768 UTF-16 code
  units goes to a single worker (`server/canvas/frames/compactFrameWorker.ts`), which gets the definitions and which
  ones are stored. A busy worker is waited for: load never changes the form a frame is stored in. A
  conversion has a work budget of its own, not what is left of the edit's. One that finishes after a
  definition changed is kept, for a reference renders from the definition as it is when read. Only a
  worker that fails leaves the full HTML. A later save or deletion invalidates an in-flight frame row by
  its write generation, and a row that must land (`saveFrameNow`) is then written from the frame as it
  stands. Tests include `frameCompaction.test.ts`.
  `wakingHtml` writes references out where the store reads frame HTML
  (`server/canvas/frames/pageFrameWorker.ts` for page loads, `store.wakeHtml` for `renderableFrame`, the version
  preview and restore), one frame per operation, and brings instances stored written out up to their
  components' current revision; a reference it cannot render is kept as a visible placeholder
  (`data-doop-lost-use`) that the next save stores as the reference again, never dropped. So a change to
  a component's markup writes no frame: frames in memory are rendered again (`store.rerenderFrame`:
  `html` and `rendered` move, `updatedAt` does not; the room gets `frame:updated` with `rerender`), and
  the rest are rendered from the component when their page is read. Both forms are read; a frame stored
  written out goes compact on its next write. A canvas on an actor keeps its frames there by the same rule (Canvas
  actors). Rolling the code back past this needs the compact rows, and actor frames, written out first. Tests: `frameRest.test.ts`,
  `compactFrames.server.test.ts`, `frameRerenderStore.test.ts`, `frameRestBench.test.ts` (the round
  trips on a small page each run; what a heavy page costs to read and store with `RUN_BENCH=1`).
- Frame maps (`shared/frameMap.ts`, `server/canvas/frames/frameMaps.ts`): a loaded frame of at least 32,768 UTF-16 code
  units keeps where each outermost reference of its source stands in its HTML, and the reference's text, so
  that work on it costs what changed. An edited document takes back the references of the instances the edit
  left alone (`mixedDocument`), and only the small document left is converted (`shared/frameLift.ts`),
  prepared for a write (`shared/framePatch.ts`) or shown to an agent (`shared/agentFrame.ts`). The answer is
  always what the whole document gives. Where only that can tell, the map answers undefined and the caller
  reads all of it: a frame holding a component's main, a definition replaced since the map was made, markup
  left open ahead of an instance, or too much changed to parse on the request thread (`MAX_PARSE_HERE`). A row's
  save uses the map only when the HTML it is of is still in memory (`mapAtHand`): after a design is replaced whole,
  a worker converts the new one rather than the request thread writing the old one out to compare. A map
  comes from a page read, a save or a re-render and goes when the page leaves memory. Beside a frame's HTML it
  holds the references and not the source, which it puts together when asked. A function that builds one must
  not close over the source. Tests: `frameLift.fast.test.ts`, `framePatch.fast.test.ts` (each edit against the
  whole pass), `canvasWrites.test.ts`.
- Large component frames in memory (`compacted` in `server/canvas/frames/frameMaps.ts`, `setRenderedHtml` in
  `server/canvas/frames/frameHtml.ts`): a mapped frame whose source is at most half its HTML, and gives that HTML back to the
  character, holds the source alone. Reading `frame.html` writes it out from the definitions the map names, as
  they were when the frame was rendered, and keeps it in one cache for the whole server (`largeViews`), bounded
  in bytes. That costs milliseconds for a frame of a million characters, and hundreds of them where components
  nest deeply, so code that runs for every frame asks
  what was noted instead: `loadedHtmlLength`, `residentOverview`, `isCanvasElement`, `instancesShown`,
  `htmlKey`. `standingMap(frame)` is the map while the HTML is written out from it: a save stores its source and
  a component change sends it to the worker, neither reading the HTML. A write puts plain HTML on the frame until
  its save lines it up again. A frame stored without element ids gets new ones on each rendering, so it holds
  its HTML until its first save stores them (`WakeTrace.madeUp`). `DOOP_LEAN_FRAME_STORAGE` must be on. Functions made in one call share what any of them uses, so a getter
  built beside the HTML keeps it alive. What asks how a frame holds its HTML
  (`htmlLoaded`, `carriesHtml`) must know all three ways: plain, a small frame's getter and a large one's. Tests:
  `framesInMemory.test.ts` (one measures the heap), `largeFrameRoom.server.test.ts` (what open clients are sent),
  `frameCompaction.test.ts`, `propagation.test.ts`.
- One frame read by an agent (`readFrame`, `inspectFrameInstances`; `server/canvas/frames/frameRead.ts`): MCP `get_frame`, the
  Doop Agent's `get_frame_html` and `GET /api/v1/frames/:id/html` read a frame through these alone, never `frame.html`.
  A small frame is read on the request thread, and so is a large one whose answer is at hand: its map tells it without
  the HTML being written out or much of it parsed (`agentFrameAtHand`, `server/canvas/frames/framePatch.ts`), or its HTML is in
  memory and the composed document is asked for. Anything else is a job (`server/canvas/frames/frameChange/readFrame.ts`): a frame
  with a component's main in it, one whose slots have to be read from HTML that is not in memory, and every inspection
  of a large frame's instances (`server/canvas/components/instanceInspection.ts`). The answer is of the frame as it was at the call,
  whatever is written to it meanwhile, so a caller takes the version it answers with (the `ETag`) at the call too, as
  `readDesign` (`server/canvas/frames/frameRewrite.ts`) does for the agent that will send it back with a rewrite. The
  HTML a job had to write out is kept for the next reader. Tests: `frameRead.test.ts`, `largeFrameSaves.server.test.ts`.
- Many frames' HTML at once (`writtenFrames`, `server/canvas/frames/writeOut.ts`): what sends a page or a canvas whole
  first has its frames written out on a worker, and then reads each through `whole(frame)`. Read one after
  another they are written out on the request thread, every one of them on a canvas larger than `largeViews`
  holds. Frames that change meanwhile are written out again, and those who read a canvas at the same time share the
  work. `init`, `page:frames`, the frames of a copy that need it and the saves after a component change go through it; an older
  client's restyle hands its worker the references. `server/canvas/frames/writeOutGuard.ts` watches for a pass that does not:
  over 4M characters of several frames written out in one turn of the event loop is logged once per place, and
  refused in the server tests (`DOOP_WRITE_OUT_GUARD`). So is a single frame over 128K characters written out or
  parsed on the request thread by an operation that leaves those to a worker (`ON_WORKERS` there lists them).
  Tests: `writeOut.test.ts`, `largeCanvasOpen.server.test.ts`, `largeFrameSaves.server.test.ts`.
- Copied frames (`server/canvas/frames/frameCopies.ts`; `duplicateCanvas` and `copyPage` in `server/canvas/canvasCopies.ts`): up to 128K characters of them are
  copied written out, held in memory, and answered and broadcast whole, and go compact when next saved. More than that
  is copied from what is stored: a frame held as its references is stored as those, links between the copies remapped
  as text, and the copy's frames are out of memory from the start, read on a worker with their page. A frame is stored
  written out when its references do not say all it shows, or when it shows a link to a copied frame that is written in
  a component's markup, a prop, an override or a slot (`linksThroughInstances`, the actor's `copiedHtml` rule).
  A copied canvas reads no frame into memory: a frame that is there is copied as above, and any other from its stored
  text (`readStored` of its backend), read again if the frame changes meanwhile. Links are remapped in that text, in
  what its instances keep of their own (`remapStoredTargets`), and in the copied components and their revisions
  (`componentLinksFollowing`). A Community copy has the import
  identity taken out of large frames on a worker (`withoutImports`). The rows go in statements of at most
  `readBatchChars`. The answer and `frame:created` then carry the frames' fields without HTML:
  the browser reads the page when it shows it, and a connection that joined without `pagesOnDemand` is sent each frame
  whole after it (`followWithHtml`, `server/realtime/broadcast.ts`). The page route answers whole to a request without
  `pagesOnDemand`, a tab on an older bundle, which redoes the copy from the answer. Tests: `frameCopies.test.ts`,
  `largeCanvasOpen.server.test.ts`, `storePages.test.ts`.
- For direct edits to compact HTML, `server/db/writes/componentTransaction.ts` provides a
  transaction for the server writer. The writer supplies all
  definitions needed by the frame and its history, including nested ones, and checks the
  in-memory generation. After waiting on just those component queues, the transaction locks
  the canvas, frame and definitions and checks the owner, version and stored values. A missing
  or mismatched definition leaves the draft pending. Publish only after commit, as an operation of
  its own: the edit stands, and the room is told, when its activity line is not stored. The ordinary
  expanded frame queue remains available. The actor commits locally and retains pending history
  until the server records it. See `tests/componentTransaction.test.ts`, `tests/serverPropertyEdit.test.ts` and
  `tests/componentPropertyHistory.test.ts`.
- Lean frame storage (`shared/frameCompose.ts`, `server/canvas/frames/frameCompose.ts`, `src/lib/frameCompose.ts`): a
  frame's stored HTML is its source. What the canvas supplies to every frame is not in it: the
  stylesheet of each component it uses (`<style data-doop-component-css>`), the head tags those
  brought (`data-doop-component-head`) and the token block. `composeFrameHtml(source, { tokens,
  themes, components })` puts them in (component blocks at the end of the head, token block first,
  as writes always placed them) and `stripSharedBlocks` / `sourceOf` take them out, both string
  level, idempotent, and the same for a frame stored before this with stale blocks in it, so
  nothing is backfilled: such a frame goes lean on its own next write. Font faces, the hosted-font
  link, `data-doop-detached-css` and a hollow component's stylesheet stay in the frame. Writes
  prepare the composed document as before (the font scan reads it) and store `storedHtml` of it.
  A token value change (`restyledHtml`, `shared/tokenCommands.ts`) and a revision of a component's rules alone
  (`propagateIntoFrame`; an instance's `data-doop-rev` is its component's `renderRev`, which such
  a revision leaves alone, see Components in [components-and-tokens.md](components-and-tokens.md)) write a frame only when its source changes.
  A token write that renames nothing reads no frame at all unless its values (or the values they alias) name a
  font family the canvas can load, since only a font face or hosted-font link can then change one
  (`restylesNoFrame` in `shared/tokenCommands.ts`); any other restyle reads only frames whose text could change
  (`mayRestyle`), on the server as in an actor. A large local pass is worked out on a worker ahead of the write
  (`server/canvas/components/tokenRestyle.ts`, the `restyleFrames` job), which writes each frame out from its references too. Frames that
  changed meanwhile are done again there, and the whole pass where a token, font or component did, three times at most:
  then nothing is written and the answer is a 503 (`CanvasBusyError`), which the editor sends again. The write takes
  each frame by its version and never reads one it did not change. Tests in `largeTokenRename.server.test.ts` and
  `largeCanvasOpen.server.test.ts`. Every rename of
  one write (a `set_tokens` batch, a `set_token_themes` list) is applied in the same pass, so a batch reads each frame
  once, the values it set included. On the server each frame of the pass is charged to the operation's restyle budget (`restyleWork` in
  `server/canvas/workBudget.ts`, `DOOP_WORK_BUDGET_RESTYLE_MS`, 20 s): a pass that goes over refuses the whole token write,
  nothing changed, long before the stall watchdog would kill the process. Composed on the way out: the renderer (`renderDocument` in
  `server/render/screenshot.ts`, the one place every screenshot, `/i/` image, thumbnail, inspection and PDF
  export passes. A print shell or preview sheet is marked
  `wholeDocument`), MCP `get_frame` with `expand_components` and the version preview route (with the
  canvas's styles as they are now). Agents' compact form is the
  source, token block gone; `edit_frame_html` (`editInForms` in `shared/frameCommands.ts`, MCP
  and resident) matches its text in the compact form, the stored source or the composed document,
  stores the result as source, and refuses an edit that only touched what the canvas supplies, or
  one whose replacement opens or closes more `<doop-use>` / `<template>` tags than its find text,
  or closes one ahead of its opening further than the find text does, so the tags around it would
  pair up wrongly (`tagBalance` in `shared/componentEngine/useScan.ts`, `unbalancedEdit`; it reads the
  command alone, so `runCanvasWrite` refuses it before any host, an actor's included;
  `tests/editFrameHtmlBalance.test.ts`).
  `asset_refs` are projected from the composed document (`persist.viewAssetsThrough`), so an asset
  a component's stylesheet names counts, as of the frame's own last write. The browser composes too: its join says `composesFrames` and its REST
  requests carry `x-doop-composes-frames`, so it is sent sources; the store keeps sources
  (`asSource`), a frame's session, the prototype player and the drag preview post
  `frameComposer` / `useComposedFrame` / `composeFrame` output, re-posted when the tokens or a used component's
  rules change (no `frame:updated` involved), and what the runtime serializes back is stripped
  before the store, undo history, `api.updateFrame` or a canvas actor see it. Clients that page composed views get
  `views:invalidate` and read the frames they need. Older clients that do neither receive
  composed HTML in `init`, `page:frames`, frame updates and REST answers. A `tokens` or
  `component` broadcast queues their restyles (`server/canvas/frames/legacyFrames.ts`). Each room merges
  repeated changes and sends bounded batches to `server/canvas/frames/legacyRestyleWorker.ts` through Piscina.
  Only the first batch of a revision copies the component definitions and tokens. The worker
  reuses them until the next edit or the job ends, asking for them again if it restarts.
  The worker checks component instance markers and token names (including aliases and component
  rules) and composes each matching frame once for all viewers. The room checks the frame, styles,
  streaming state and current viewers again before sending a `frame:updated` to anyone whose
  last key for that frame (`composeFrame(...).shared`) differs. A worker failure closes the
  legacy connections with 1011 so they rejoin for fresh documents. A render is stamped with what it was supplied
  (`server/canvas/frames/styleVersion.ts`, `stampRender`: the frame's `updatedAt`, plus the versions of the
  tokens its document names and the components it uses, taken when the render reads its HTML),
  so the in-memory `/i/` cache and thumbnails retire a render when one of those changes. Checking a
  stamp reads no frame HTML. [Public image links](fonts-and-assets.md) can also reuse the current
  UTC day's file in the bucket without a stamp.
  `DOOP_LEAN_FRAME_STORAGE=false` is the temporary switch back to storing composed documents and
  rewriting frames on token changes; reads compose either way. Tests: `frameCompose.fast.test.ts`,
  `leanFrameStorage.test.ts`, `leanFrames.server.test.ts` (both settings, legacy and composing
  connections, renders), `legacyFrames.fast.test.ts`, `sharedStyles.browser.test.ts`, the source case in
  `canvasActors.server.test.ts`.
- Full-canvas REST reads (`GET /api/canvases/:id`, `server/canvas/canvasJson.ts`) stream one JSON object
  for large answers and canvases with compact residents. A worker expands, composes for clients
  without `x-doop-composes-frames`, and encodes frames in order from a single snapshot. Source batches
  stand alone. For composed frames, the worker caches the snapshot's shared styles. If another
  download times out and replaces the worker, the request resends those styles with the next
  unwritten batch. Batches target 524,288 characters, with one larger frame allowed alone.
  Sending waits up to 30 seconds for the socket to drain. Streamed answers omit the ETag and
  Content-Length. Above two concurrent streams for one canvas or eight in all, the route answers
  503 with Retry-After. Tests in `canvasJson.test.ts` and `canvasJson.server.test.ts`.
- Editing the source as text (`shared/htmlSlots.ts`, `shared/htmlTokens.ts`): what goes into a frame's head or
  body (the token block, font faces and web-font links, component stylesheets and head tags, an import's marker,
  policy and `<base>`, the renderer's `<base>`) is inserted at an offset, so no other byte of the source moves:
  agents edit it by find-and-replace, a sign-off holds while its bytes do, and ids are stamped by offset.
  `placeInHead(html, markup, 'start' | 'end')` and `bodySlots` find the place; `htmlTokens` reads the source as the
  browser's tokenizer splits it, so a `<head>` in a comment, a script's string or an attribute value is not one, a
  `<header>` is not a `<head>`, and a tag a stream has only half sent is never split. It reads at the speed of a
  search (a parse5 parse costs a few hundred times more, and composing runs on every streamed chunk). The
  component engine finds comments and raw text with the same reader (`opaqueRanges`, `tagEndAt`). Every insert
  goes through these; no feature searches the source for `<head` itself. Known edge: head content written after
  `</head>` is moved into the head by the parser, after an `end` insert. Tests: `htmlSlots.fast.test.ts` (each place
  checked against where parse5 puts it), `componentAttributeText.fast.test.ts`.
- Serialized markup compared as text (`shared/attrAngles.ts`): the server serializes with parse5 8.1, which writes
  `<` and `>` in attribute values as `&lt;` and `&gt;` (the HTML Standard's serializer since 2025, and what current
  browsers send back); parse5 up to 8.0 left them as they are, and frames, component templates, kept revisions,
  published copies and overrides stored then still hold that text (a Tailwind `[&>svg]:size-4`, JSON, `srcdoc`).
  Nothing is backfilled: the escaped form is what is written, and old text takes it when its element is next
  serialized. The engine compares instances as elements, so a stored instance is left byte for byte. Where
  serialized text is compared with text kept from earlier it goes through `sameMarkup` / `comparableMarkup` (the
  escapes of quoted attribute values as the characters, also in the markup an overrides attribute holds as JSON,
  whose escapes are one level down): a main against its stored template and head tags (`prepareMains` in `shared/framePipeline.ts`, so no
  revision), `rendersSame`, a definition against its published copy (`sameAsPublished`), a nested instance against
  the template's own `<doop-use>` (`isTemplateUse`, so no `use` override), a regenerated `html` override against
  the one kept, the Storybook fingerprint (taken of the comparable form, so hashes kept from 8.0 still match) and
  the CLI's "did the canvas change" hash. `edit_frame_html` whose text is not found as written (`editInForms` in `shared/frameCommands.ts`) is looked for with
  the frame's attribute values unescaped (`findInComparable`). Read with `htmlTokens`, so markup inside an SVG
  `<title>` is not normalised. Tests: `attrAngles.fast.test.ts`, `serializerForms.test.ts` (fixture
  `tests/fixtures/parse5-8.0/canvas.json`, a canvas written with parse5 8.0.1), the hash cases in
  `storybookKit.fast.test.ts` and `doopCli.server.test.ts`.
- No files inside frames (`shared/inlineData.ts` finds it, `server/canvas/frames/inlineData.ts` words it, `LEAN_FRAMES` in `server/agents/guide.ts`): an agent
  write that adds a base64 `data:` URI of any kind is refused and nothing is written, with what to
  do per kind (font, picture, SVG, media). So is one that adds a block of 4,096 or more base64
  characters that is not a data: URI (`EMBEDDED_MIN_LENGTH`: a packed script bundle, a compressed
  data file in a string literal). Checked on what the call submits: MCP `create_frame`,
  `set_frame_html`, `append_frame_html` chunks, `edit_frame_html`'s `new_str`, every component
  tool's strings, and the resident's create / set / edit / rewrite chunks. A URI already present
  can carry over once per existing occurrence so legacy frames stay editable.
  Browser saves, imports and Design Sync move supported base64 images and fonts to hosted
  [assets](fonts-and-assets.md) before writing the document. Design Sync compares the rewritten
  URLs on replay. What no asset can be made of (another type, a broken or oversized file, a new long
  block) fails an import or a sync, and stays in the frame when a person's own create or save sends it
  (`keep` in `frameAssets`, `keepInline` to an actor): undo sends back what a frame held before an edit
  or a delete, which the server can't tell from new data.
  Browser streams check each chunk together with the previous tail. Component and instance
  edits refuse new inline data, including replacements that complete a URI. So does the save of a
  typed text (`edit-element`): the editor sends one with a file in it as a whole document.
  `LEAN_FRAMES` (MCP guide and resident prompt)
  covers the rest: big traced SVGs as uploaded `<img>`, libraries from a CDN, sample data, no icon
  sprite sheets, a poster instead of video. Fonts go in with `upload_font` (MCP: `source_url`,
  `local_file` ticket or `data`; resident: `source_url`; `server/assets/canvasFontUpload.ts`): the file
  joins the library the canvas designs with (its workspace's for members, the owner's own on a
  personal canvas, refused for anyone else) through `addFont`, and the agent names the family.
  A font ticket's URL ends in `/` so curl appends the file name (`PUT /u/:token/:name`, 10 MB cap).
  Tests include `inlineData.test.ts` and `frameAssets.server.test.ts`.

## In memory and on the wire

- With the default compact storage, `server/canvas/frames/compactResident.ts` can keep verified, small,
  lossless references and supply expanded HTML on demand. Each verified view keeps its
  length, empty state and design sync marker for canvas summaries and preview cards.
  A deferred component refresh measures them on its first successful render. Larger, mixed and recovered
  frames keep the compatible view. A supported client, a signed-out visitor on a share link included,
  can negotiate metadata in the room and page documents from `GET /api/canvases/:id/frame-views`
  (`server/canvas/routes/frameViews.ts`, ahead of the session gate: `requireReader` answers a guest the same 401
  for a private canvas and a missing one). The editor
  loads the active page in batches of up to 12 frames, prioritizing explicit reads and
  frames near the current view. When at least 24 mounted iframes are waiting for their first
  document acknowledgement, automatic reads pause so browser startup work does not pile up
  across page switches. Explicit reads and selections can still proceed. An iframe stops
  counting on acknowledgement, unmount or after three seconds. The editor keeps loaded
  documents through pans and zooms. Once the
  page changes, only explicit reads, selections and edits keep its documents loaded.
  A frame the room says has changed is read again (`src/lib/viewportReads.ts`) and takes no edits until it is
  (`pendingFrames`). One this tab saved itself stays open for them: the save's answer names the version it made, whose
  HTML is here already, so the frame is only read again in the background for what the server made of it. The client id
  alone would not say so, as the tabs of a browser share it. An edit refused because the frame was waiting lets go of
  it (`dropLocalHtml`), since no frame is read while it holds an unsaved edit. Tests: `viewportReads.test.ts`,
  the quick edits in `overlappingEdits.browser.test.ts`.
  The browser verifies worker output against the server digest and can request the server expansion.
  A frame with an exact map is sent as its source at no cost, with where its references stand (`spans`): the worker
  that makes a map answers the digest of the HTML with it (`packWithDigest`, `server/canvas/frames/viewDigest.ts`). What a page of
  views does take the HTML of (`sentWhole`, `server/canvas/frames/frameViews.ts`) is written out by a worker before the page is
  put together, and frames read straight from an actor are rendered by one (`frameViewReader`). Both prepare as many
  frames as one page holds (`firstPage`), and the page ends where that does. The
  editor then saves it without the instances an edit left alone (`shared/compactSave.ts`): the server writes
  those out from its own map, checks the document's length and checksum, runs the save as one of the whole document, and answers with
  the one replacement (`htmlEdit`) that makes the browser's document the stored one. If its map does not match,
  it refuses with 422 `send_whole` before writing, and the browser sends the whole document. A canvas on an
  actor takes whole documents. Tests: `compactSave.fast.test.ts`, `compactSave.server.test.ts`,
  `compactSaveClient.test.ts`.
  Mobile asks for composed HTML. Streaming and fallback views are read-only. See
  `tests/support/frameViews.ts`.

- Frame HTML in memory (`server/canvas/store.ts`, `server/canvas/frames/frameHtml.ts`): `server/canvas/canvasLifecycle.ts` shares
  concurrent reads, tracks page use and holds, and decides which pages can leave memory. The store
  keeps every frame of an open canvas, but frame HTML (most of the data) loads per page. A canvas's open reads `frames` without `html`;
  `store.loadPages(canvasId, pageIds, frameIds?)` reads the HTML of the frames on those pages (and of
  `frameIds` wherever they are) by id, 200 ids a query (an actor canvas: `frames(ids)`), concurrent loads
  sharing each frame's read; `store.load(canvasId)` is every page, for work on the whole canvas;
  `store.loadForFrames` is a frame write's: its page plus every component main (a write that carries a main
  asks whether it lives in another frame). What a read takes into memory is the frame rendered: stored
  component references are expanded and checked for lossless storage on two shared workers
  (`server/canvas/frames/pageFrameWorker.ts`). Each load submits one frame at a time. Plain documents stay on the
  request thread. A concurrent frame write wins. After a component edit, the server rechecks the
  worker's lookups against both snapshots, including missing references, nested names and revision
  checks. Changed answers leave the frame for the next pass. Beyond 64 distinct lookups or 128
  characters per reference, any definition change requires another pass. Each load checks the
  current scope after its last read. If three passes still leave frames asleep it throws
  `CanvasLoadConflict` (HTTP 503 with `Retry-After`, or a tool error asking the agent to retry).
  Verified views seed the bounded expansion cache. Tests in `tests/lazyFrameHtml.test.ts`.
  `evictIdle` drops a page after `CANVAS_IDLE_MS` (10 min) unused,
  never while a load is on its canvas, a `store.hold` keeps it (a hold names a scope: `'all'` for an agent run,
  a job or a whole-canvas route, else the pages and frames a write or a drawing reads, `framesScope` /
  `pageScope`; releasing it counts only those pages as used), an MCP agent's presence or a stream is on the
  canvas (`inUse` true: every page), a browser in the room shows that page (`inUse` names the pages: the
  join's page until the browser says, then the ones its `pages:shown` lists; a page it only read with
  `page:load` is not one), a commit on its canvas is on its way (the frames it changed are marked unsaved after it), or
  a frame on it is unsaved
  (`persist.frameWritePending`: dirty from a save until a write at that state succeeds, so a debounce, a write
  in flight and a failed write all count; the sweep retries a failed one); a frame loaded some other way counts
  its page as used from the sweep that sees it. `isLoaded` means every frame's HTML is in memory. `GET /healthz/store` (`store.stats()`) counts the canvases, those loaded, their pages in memory,
  loads in flight and holds, and under `byStore` the Postgres and actor canvases apart: for each, how many are loaded,
  their pages and the characters of frame HTML in memory; for actor canvases also how many are open and how many still have their components and tokens in the actor
  alone (`contentAsleep`). It walks the canvases in memory only, so its canvas counts are of canvases in memory. Entry points load and hold for their length, and the rest stays synchronous.
  REST handlers run after the session gate and hold their reads until the response closes. The gate of a
  canvas route (`canvas`, `durableCanvas` in `server/http/middleware/gates.ts`) opens the canvas with its metadata,
  components and tokens and no frame HTML. A route that reads some also declares middleware from
  `server/http/middleware/canvasLoading.ts`: `loadWholeCanvas` for all pages, which takes seconds on a large canvas
  that is not in memory. Frame creation loads the target page and stacking loads the named frames' pages. An actor ticket loads the requested
  frame's page, no HTML for an actor read, or the whole canvas for a legacy client.
  Frame routes use `loadForFrames` except deletion and instance edits, which load the whole canvas.
  Comment routes load the pinned frame and any destination frame.
  Room `join` and `page:load` read one page for clients that support page loading.
  MCP tools and the agent API (`server/agents/toolLoads.ts` wraps `registerTool`) load by what the tool reads: one that
  reads a single frame loads that frame, one that writes a single frame loads it and the component mains
  (`store.frameScope`), neither its page. A tool is on one of the two lists there only when it reads no other frame's
  HTML. The compact `get_canvas` views need only the index (`store.loadPages(id, [])` for MCP and resident reads of
  another canvas). For `edit_frame_html` on an actor canvas, the actor checks the mains, so the server needs only
  the target. The full view, `list_components` and `get_component` need what each frame uses (below). Component creation,
  update, version restore and deletion also load the mains and any named target. They follow component dependencies
  up to enclosing components and use current placements to load candidate frames, checking the rendered instances
  for overrides. A saved placement list can rule out a frame only while `placements_at` matches its version.
  Missing, named or unresolved placements, lost references and expanded instances take the full read path.
  The first component operation on older rows checks the stored text and marks verified versions in one guarded
  update. Library pulls include nested publications from other libraries and load all frames if any source can
  bring tokens that restyle unrelated frames. Every other tool,
  resident sweeps, automation pulls, ingest and the local and Gemini agent endpoints load the whole canvas.
  `/i/` renders read the one frame's HTML
  (`renderableFrame`, `server/canvas/frames/unloadedFrames.ts`) instead of loading its page. Reading an unloaded frame's `html` throws
  `FrameHtmlNotLoadedError` and starts loading that frame's page, so a missed entry point fails loudly rather
  than seeing an empty design; assigning it always works. `asset_refs` is kept per write only; there is no full
  rebuild (it read all frame HTML on every boot), and a ref a failed write left behind is put right by the
  frame's next save. Tests: `lazyFrameHtml.test.ts`,
  `lazyFrameHtml.server.test.ts` (a restart, then REST, the room, MCP and an idle drop), `pageLoading.server.test.ts`.
- What a frame uses (`component_refs`, and `outline_at`, `html_length`, `colors`, `fonts`, `sync_marker`, `imported_from` on `frames`;
  `server/canvas/frames/storedText.ts` works them out, `server/db/writes/frameOutline.ts` writes them): how many instances of each
  component a frame's stored text places, and what else a list says of a frame. Written in the statement that writes the
  frame's HTML (`writeOutlined`), in a guarded property edit's transaction and in a conversion's. What a component is
  built from is stored separately in `component_dependencies`. A save writes direct reference names and ids with
  the parent. Postgres reads only dependencies written by the same transaction as their definition. Missing rows
  fall back to the template. Changing a component writes no frame placements. True while `outline_at` is the row's
  `updated_at`: a write that leaves them alone (an older release, a copied canvas or
  page) makes them unknown until the frame's next save. `loadOutlines` (`server/canvas/frames/frameOutlines.ts`) has them in memory for
  the lists, and reads the HTML of the frames whose row does not say, and of no other. It writes nothing. An actor
  canvas's rows get them right after the frame's row, from its text as the actor stores it (`fileActorOutline`); a
  frame out of memory keeps them through a move, and has them worked out with its `asset_refs` after a change of its HTML
  (`server/canvas/actor/actorRefs.ts`). `imported_from` is where an import brought the
  frame in from, by the mark it leaves in the head (`server/canvas/frames/importMarker.ts`): `''` for a frame not imported, null until
  its next save for one last saved before the column. `frameImportedFrom` answers from it, else from the stored text, and never
  reads `html`, which would write out every large frame of components on a canvas; `loadImportedFrom` has it at hand. Tests: `componentRefs.test.ts`, `lazyFrameHtml.test.ts`, `canvasActors.server.test.ts`, `importMarkers.test.ts`.
- Canvases in memory (`server/canvas/store.ts`, `server/db/persist/readCanvas.ts`; the store's parts are
  `store.content`, components and tokens with those of other canvases (`contentLoads.ts`), `store.revisions`, their
  earlier revisions (`components/revisionLoads.ts`), and `store.previews`, the frame a dashboard shows
  (`canvasPreviews.ts`)): `store.open(canvasId)` is how an
  entry point reaches a canvas: it answers the canvas with its metadata, frames (without HTML), members, components,
  tokens and guidelines in memory, reading them from the database when they are not there (one read
  however many ask; undefined when there is no row), and every load (`loadPages`, `load`, `loadForFrames`,
  `loadForPage`, `loadContent`, `withCanvas`) opens first; `store.content.loadOthers`, the read of the other canvases a reader takes components from, reads a dropped one again the same way, and counts every one it is asked for as used; an open has those of the canvas in memory with it (its workspace's libraries, found by their rows when they left memory, and the canvases its linked components come from). An entry point that names a frame alone
  uses `store.openFrame(frameId)`, which finds the frame's canvas in memory or by the frame's row; `getFrame` of a
  frame whose canvas is not in memory answers undefined (it cannot tell without a query), which is the accepted gap.
  Boot reads no canvas (`persist.hydrate`): each is read when something opens it, and whether this is a first run (no canvas: import a
  pre-database `store.json`, or make the welcome canvas) is asked of the table (`persist.anyCanvas`). The idle sweep
  drops a canvas that has not been opened for `CANVAS_IDLE_MS`, has no page in memory, nothing loading (its content being read counts) or holding
  it, no agent or stream on it and nobody in its room, no commit, frame, version or component write of it still
  on its way, and that no canvas still in use takes components from. A canvas kept on an actor also waits until its
  actor's feeder has nothing left to apply (`actorFeeding`: commits waiting, a re-read on its way or due again);
  dropping it closes its
  actor socket (`CanvasBackend.close`), and it stays known as an actor canvas (`isActorCanvas`), so a write after it
  opens again goes to its actor before any page is read. Its frame index,
  revisions and filed-revision notes go with it (its style versions stay, since kept thumbnails and previews are
  stamped with them), and what every canvas reaches is worked out again.
  A `getCanvas` of a canvas that is not in memory throws `CanvasNotLoadedError`, unless the canvas is known to
  have no row (an open found none, at most 1,000 of them, or it was deleted here, and then it is not read again
  either; both remembered for `CANVAS_IDLE_MS`), which answers undefined; `canvasIfLoaded` never throws, for a list
  that prefers the in-memory copy to its row (Home, the gallery, admin). An open, and the end of a hold, count as
  using the canvas; an open is never released. So an entry point that awaits
  anything slow after its open (a render, a model call, an import, another service) holds the canvas
  (`store.hold`, or `NO_PAGES` to keep the canvas and pin none of its pages) for its length: the REST load middleware
  holds every route until its response closes, as do `requireCanvas` and `requireFrame`; MCP tools and the agent API
  hold through `withArgsCanvases` (a call that names only `frame_id` / `frame_ids` finds their canvas with
  `openFrame`), agent runs and jobs through `hold` / `withCanvas` (a resident sweep, an automation step, a Slack
  follow-up or an import open their canvas first; a card's change opens it itself). `list_canvases` counts the
  style guides of a canvas not in memory from the table (`persist.guidelineCounts`) rather than opening it. A room
  `join` opens its canvas and holds it while it reads, and from then on the room keeps it (a canvas with anyone in
  its room is never dropped), so the room's other messages read it from memory. The public frame image (`/i/`) and
  an upload ticket (`/u/`) open and hold their canvas for the response; what runs later on its own opens the canvas
  it names when it runs: comment emails, webhook deliveries, image descriptions (held while the image is described),
  an agent's font upload, and a library's update everywhere for each canvas it reaches. Those that need only a
  canvas's metadata take the copy in memory when there is one, and open only one that is not (an open reads an actor
  canvas's content, which fails while its actor is away). The Live Activities timer opens none: it reads the names of
  canvases not in memory from their rows (`readCanvasNames`) and their tasks from the table (`readTasks`), so a canvas
  with a task left unfinished still leaves memory. Tests: `canvasOnDemand.server.test.ts` (a route opens a dropped
  canvas, by its id and by a frame's; a room joins one; Home lists one with its frames and preview; a canvas opens its
  dropped workspace library, and an import its dropped source; a restart boots with no canvas in memory and opens one), `canvasOnDemandAgents.server.test.ts` (MCP calls on a
  dropped canvas, by its id and by a frame alone), `canvasOnDemand.test.ts` (the lookup that throws).
- Pages over the room (`server/realtime/pages.ts`, `src/lib/ws.ts`, `src/lib/pages.ts`): a browser's `join` says
  `pagesOnDemand` and names the page it opens on (`pageId`: the page it shows on a rejoin or the URL names;
  `frameId`: a frame the URL links), which the server resolves with the browser's own rule (`openingPageId`,
  now in `shared/pages.ts`). `init` carries every frame's metadata (`WireCanvas`, `WireFrame`: a frame
  without `html`) and the HTML of that page alone, listed in `loadedPageIds`. Opening another page sends
  `page:load`; the server reads it and answers `page:frames` (or `page:failed`, asked again after 2 s), and from
  that answer on the room sends that browser the page's frames with their HTML (`Conn.pages`), since the room
  sends in order on one socket and nothing written after the read is missed; frames on the other pages it knew
  at the join come as metadata (`forPages`), and a page made since comes whole (`Conn.joinedPages`). A room
  message rather than a REST route for that reason. The browser keeps the pages it read; `stalePages` are the
  ones `init` left out and any a frame arrived on without its HTML, and a rejoin marks every page but the one
  `init` sent stale, so a page is never shown from an old copy; an `init` without `loadedPageIds` (a server from
  before page loading) is every page whole. The browser tells the room the pages on screen (`pages:shown`:
  the editor's page and the pages of frames `showFrames` registers, a prototype's screens), which it asks
  for whenever they are not here, after a failed read too, and the room keeps in memory while they are up. `usePageCanvas` /
  `currentPageCanvas` leave a page's frames out until it is ready (`pageReady`). Until the room sends the canvas
  and the active page is ready, the Stage and its tool rail are inert. The Stage then stays inert and covered in the
  page's own color until every frame in view has painted its first document (`doop:painted`, which a design's head
  scripts can hold back), so the designs appear together (`usePageCover`, `src/components/stage/usePageCover.ts`).
  Frames out of view come in behind it. The page opens after 8 s with what it has. A rejoin of the page on screen
  covers nothing; coming back to a page does. After 200 ms without the page the Stage shows a centred "Loading canvas…"
  on open or "Loading page…" on a switch. An empty page opens immediately. The Stage fits the page once it is there (a
  fly-to a frame there glides to its box at once and keeps it). Work on frames that may be elsewhere waits for their pages
  (`loadPages`; `loadFramePages` follows each frame to the page it is on, and rejects if one is deleted or the canvas
  changes): a client-drawn export of a frame not on screen (`frameRaster.ts`), undo and redo of an HTML or layer-name
  step (`history/frameCommands.ts`), undo of a page copy answered without its frames' HTML (`unread` in
  `history/entries.ts`, so redo can make them again) and deleting a frame
  (`history.ts`, so undo brings back the real design); `copyFrames` copies nothing while one's page is on its way, the Inspector's
  HTML field is read-only and empty until then, and `api.updateFrame` refuses HTML for a frame whose page is
  not ready, so a blank or stale copy is never saved.
  A join without `pagesOnDemand` (the native apps, a tab on an older bundle) is sent the whole canvas and every
  frame's HTML, and pins every page while it is in the room. What `init` and `page:frames` carry is made ready
  first (`readyFrames`): written out on a worker, and for a client that does not compose, composed one frame per
  event-loop turn. It passes again over any whose HTML, or the canvas's tokens or components, changed meanwhile, as
  the last wait before the message, which gathers them; it stops if the socket closes. Composed
  in one pass, a canvas of thousands of frames held the event loop for seconds. Tests: `pageLoading.server.test.ts`,
  `pageLoading.browser.test.ts` (fixture `tests/fixtures/pageLoading.html`, the room played by the test), the
  paged cases in `canvasActors.server.test.ts`, `pageWaits.test.ts`, `deletePageLoading.test.ts`,
  `inspectorPageLoading.test.tsx`.
