# Canvas editor: links, camera, selection and commands

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Links and element ids

- Element ids (`shared/elementId.ts`): anything outside a frame that points at an element
  inside it uses the element's `data-doop-id` attribute, stamped into the frame HTML the first
  time something needs it (a comment, an element link, a text opened to type in, a layer rename, whose undo and redo find the element by it) and kept by agents like every other
  `data-doop-*` attribute. The server stamps (`shared/elementIds.ts`, parse5 by source offset, shared with the canvas actor's dry run,
  so nothing else is re-serialized; `actions.ensureElementId`, exposed as
  `POST /api/frames/:id/element-id` to the comment role) as an annotation (`server/canvas/actions/annotate.ts`): a
  `ready_for_dev` sign-off stands, and no version or activity line is written.
  Nor is it an edit: `updatedBy` stays the design's last author and `updatedAt` moves one step past
  the version before (`annotatedFields` in `shared/frameFields.ts`), not to now, so a save made
  against the older version is still a conflict, while agents reading `updatedBy`/`updatedAt` for
  who is mid-edit are not told a commenter just edited the frame. Every annotation writer (stamps,
  token and theme renames, component markup written out again) on both hosts files it so.
  A stamp that is stored stays, and the room is told of it, also when the request it was made for is refused.
  A positional path that does not resolve in the saved HTML (a script-made element, a frame
  mid-stream) is refused, and a comment falls back to the frame at its point. The frame runtime's
  probe reports an existing id as `elementId`; a positional path is only the editor's internal
  selection language, and `elementPath` (`shared/elementPath.ts`) is the one function that writes it.
- Element links use `/c/<canvasId>?frame=<frameId>&element=<data-doop-id>` (no selector form,
  and no backwards compatibility for the old one). `src/lib/elementLink.ts` owns copying from the
  element menu and Layers menu, stamping first when the element has no id; `stage/useStageLinks.ts`
  focuses its page and frame; `frame/useFrameSelection.ts` resolves the id in the ready iframe, including
  script-created elements, re-picks the positional path so the Layers panel follows, and falls
  back to frame details if nothing carries the id. Browser regressions in
  `tests/pageCanvas.browser.test.ts` cover initial loading, cross-page links, stamping on copy,
  clipboard round trips, history and script-created or script-removed elements.
  Links inside a frame are followed with ⌘-click (Ctrl elsewhere) in Select (`resolveFrameLink`),
  every link the way a browser would take it: a link to a frame of the open canvas moves the camera
  there (`stage/useStageLinks.ts`), a page link switches to that page, `#id` scrolls the frame's own
  document (`doop:anchor`; a bare `#` to the top), and anything else opens in a new tab (a relative
  path against Doop's origin; the system browser in the desktop shell), `mailto:` and `tel:` in
  their app. Never followed: a scheme outside http(s), mailto and tel (`javascript:`, `data:`), and
  a link into this canvas naming a frame or page that is gone or hidden. Only while the chord is
  held does a followable link wear a hand cursor and a brand outline (`useLinkModifier`, the
  runtime's `linkRect`); a plain click still selects. The browser can show a frame document's own
  cursor through the shield (a link's hand), so the frame wears the surface's cursor (`doop:cursor`,
  the runtime's `vCursorSheet`) except while text is edited; the prototype player sends none, so a
  played design keeps its cursors. In a text edit, a click on nothing editable ends the edit as
  Escape does (not the click ending a text drag that let go past the text). Leaving an untouched
  text session sends no save, so a change that arrived during selection survives. Tests:
  `frameLinkTarget.test.ts`, the link case in `tests/pageCanvas.browser.test.ts`, the cursor case in
  `richText.browser.test.ts`. Opening a text edit hands the page's keyboard to the frame
  (`enterEdit` in `frame/useFrameEditing.ts` focuses the iframe): the double-click lands on the shield, and
  the sandboxed document's own `focus()` on the text often cannot take the keyboard without a click
  of its own, so typed letters ran the canvas's tool keys (T, R…). What a double-click opens is looked for
  in the document the frame shows then: when it gets another one before that is open, nothing opens (the
  `open` turn in `src/lib/frameSession.ts`). Tests:
  `textEditTyping.browser.test.ts`, the double-click case in `drawingShapes.browser.test.ts`.
- What is typed in a text is saved as that one element (`src/lib/textEdits.ts`, `src/frame-runtime/save.ts`), so what
  others change in the rest of the frame meanwhile stays. It goes once the typing pauses, and at once when the tab, the
  canvas or its page is left: the runtime sends what it has not sent yet as its document goes, and the frame's session
  hears it out (`connect` in `src/lib/frameSession.ts`). Only a reload can still be faster than that. The element is
  named by its `data-doop-id`. A text without one gets it as it is opened: the runtime picks the id and says where the
  text stands (`text-named`; a path counted from the body, since a design may repeat an HTML id).
  `PATCH /api/frames/:id/elements/:elementId` (`server/canvas/routes/frameElements.ts`, the
  `edit-element` canvas write, `shared/elementEdit.ts`) takes what the element says now (`html`), what it said before
  (`was`) and, until the server has given it its id, that place with the version this editor read (`at`). Nothing is
  written (409) when the text is gone or no longer says what `was` there, or when it has no id yet and the frame's HTML
  was changed after that version from anywhere but this tab, since nobody can then say which text is meant.
  The frame goes on showing what others change in it while a text is open (`showDocument` in
  `src/frame-runtime/edit.ts`, `Staying` in `morph.ts`): the newer document is laid around the open text, which stays as
  it is here, with its caret. The document names the last of the runtime's edits it holds (`basis`). One that lacks an
  edit made outside the open text is refused (`outdated`) and sent again. If all that was typed is saved and somebody
  else has changed the text since, their version is taken; the caret stays in its line, beside the same character, and
  what is selected stays so unless what was at one end of it is gone (`caret.ts`). It is not taken while a word is being
  put together with an input method, which would lose its place. If both changed the text at once, the person's version
  is sent again without `was`, and a notice says that it was kept. An agent's edit of most of the frame, which is played
  back otherwise, is shown at once while somebody types there.
  The browser's own undo goes by where characters stood when they were typed. A text that has been opened keeps the
  nodes it is in as long as it says the same. Once it changes in any other way it becomes a new element, which has
  nothing to undo (`renew` in `morph.ts`). An undo that belongs to a text closed before is not carried out in the open
  one.
  What the canvas keeps on a layer's own tag (its lock, its name, whether it is hidden, its interactions) is never part
  of what is typed: the server, the editor and the runtime each leave those marks as the frame has them
  (`shared/layerMarks.ts`), through an undo too.
  The text is closed when a newer document does not have it, has it twice, or has it locked, hidden or in a component
  instance. Nothing is selected then, until the person picks something, so that ⌫ deletes no layer and no frame, and a
  notice says so if typed words were lost with it. The click that opened a text counts once more if nothing was typed
  and the same text stands there.
  Some texts are saved with their whole document, as every other edit is: one in or holding a component instance, one
  that shares its id with another element, one whose markup says something else when it is read by itself (a list in a
  button in a `<p>`), one with a file written out in it (an image dragged in from another page, which the server puts an
  address in place of), and the first one after a save that failed, whose change the server has not got.
  `src/lib/saveTurns.ts` keeps the saves in the order they were made: an element's waits for the answer to the one
  before it, and goes out at once when the page is left (`src/lib/leaving.ts`). One that the server could not store (a
  503 with `Retry-After`: nothing was written) is sent again as it was, up to five times in all, while the later ones wait
  behind it, and also at once when the page is left. After that the person is told that it was not saved.
  Undo and redo (`element` entries in `history/entries.ts`) send what the element says now as `was`: once it says
  something else, or is gone, nothing is changed and a notice says why. Undoing from the canvas ends an open text edit
  first, except for a layer rename. The room is told that somebody types (`typing`), so that no agent redesigns the frame
  meanwhile ([agents.md](agents.md)). Tests: `textEdits.test.ts`, `overlappingEdits.browser.test.ts` (a person and an
  agent in one frame), the newer documents in `richText.browser.test.ts` (the runtime alone),
  `rewriteElement.browser.test.ts` (the page and the server come to the same document),
  `frameElements.server.test.ts`, `frameElements.test.ts` (saves that are not stored, on both kinds of canvas),
  `elementEdit.fast.test.ts`, `saveTurns.fast.test.ts`.
- Page links are `/c/<canvasId>?page=<pageId>` (`src/lib/pageLink.ts`, pure). `openingPageId` opens
  the linked frame's page, then the named page, then the default (the first page, or a library's
  components page). Missing targets fall through. When a link names no page, frame, element or
  comment, `editorOpeningSearch` supplies the last page viewed on this canvas to both the room
  join and the store's `setCanvas`, so the first paint is already on that page. A rejoin
  keeps the page the person is on. `followPageInUrl` (`src/lib/pageUrl.ts`, mounted by
  `useCanvasVisit`) then keeps the address bar on the open page with `history.replaceState`,
  so Back leaves the canvas rather than walking page
  switches: `pageSearch` drops `page` on the default page, leaves a frame link on the open page
  alone, drops a frame, element or comment link to another page, and keeps every other parameter.
  A history entry that names a page opens it. The URL is this browser's view: a remote page-list
  change moves nobody, except off a deleted page. "Copy link to page" is in the page row's menu
  (`PagesPanel.tsx`, viewers too; the link always names its page). Agents get the form in the MCP
  instructions, the guide's Pages bullet and the resident kickoff. Tests: `pageLink.fast.test.ts`, the
  "pages in the URL" cases in `tests/pageCanvas.browser.test.ts`.
- Find (⌘F, ⌥⌘F with the replace fields, or the magnifier in the Pages heading; viewers too, without replace) is the
  canvas's one search. `FindPanel.tsx` takes the place of the page list and the layer tree in the Layers tab, as
  Figma's Find does. `findInCanvas` (`src/lib/find.ts`, pure) reads the open page's frame names, layer names (what the
  tree's row shows, or `div.hero` for an unnamed layer; an unnamed text layer goes by its tag, its words are the text
  search's) and text (`findText.ts`), in document order under each frame. Other pages are searched by page and frame
  name only, since a page not opened yet has no HTML here, and are listed apart. ↩ / ⇧↩, ↓ / ↑ and the Edit menu's
  Find next / previous step through the open page's results, each picked and flown to; ↩ goes to another page only when
  this one has none. From another tab they bring the Layers tab back first. A long list draws more as it is scrolled. One options button, as in Figma, holds Find / Replace, the kind to narrow to (`typeOf`,
  `narrow`) with a count of each, Match case and Whole words. Replace is for text: it lists nothing else, and picking
  another kind goes back to Find. It passes over locked layers and linked instances (a lock marks their rows), skips
  identical matches, goes on to the first match after the new text, and Replace all is one undo step across frames. The state is the store's (`find`, `findQuery`): ⌘F opens a collapsed panel (a phone's
  sheet) for as long as Find is open, without changing the saved choice; Esc or ✕ goes back to the lists. Tests:
  `find.test.ts`, `findPanel.test.tsx`, `findText.test.ts`.

## Camera and view

- Web and desktop keep the last page and up to 64 page cameras per canvas and account in local
  storage (`src/lib/canvasViews.ts`). Guests keep them in memory for the visit. `stage/usePageCamera.ts` saves after
  a move settles, before switching pages or following someone, and when hidden or closed. Reopening
  keeps the same world point centred at the saved zoom, even in a resized window. Frame and comment
  links focus their targets first. A page without a saved camera gets its usual initial fit.
  Tests include `canvasViews.test.ts`, `pageWaits.test.ts` and `pageControls.browser.test.ts`.
- During a pan, box selection or box zoom, dragging across a panel leaves its text unselected.
  `useStageGestures.ts` cancels `selectstart` until the drag ends, so the browser can still move
  focus out of an edit and a long press can open the canvas menu. The panels keep their selection
  styles throughout the drag. Tests include `stagePan.test.tsx` and `canvasRenders.browser.test.ts`.
- The camera runs from 8% to 1600% (`MAX_ZOOM`, mirrored by `FOLLOW_MAX_ZOOM`).
  Chromium keeps the world at 1× layout zoom. After 50 ms of camera rest at 400% and above,
  or 250 ms below that, `visibleFrameZoom.ts` gives each visible iframe CSS zoom k and an
  inverse scale. Loading more frames and scrolling against a zoom limit leave that deadline
  alone. Frames arriving during a density change get a follow-up pass. Chromium takes k as pixel density
  even out of process. The document keeps its design viewport. The drag preview uses the same
  density. k rounds up to a whole number from 1 to 16 so the iframe box stays on whole pixels.
  Newly mounted frames and standalone shapes start at the current density only on screen.
  A page that opens gets its density while it is still covered (`usePageCover`), with no wait and no snapshot.
  If the camera zooms out during startup they drop the excess before showing the first document.
  This avoids a stage capture during the next press (`drawingShapes.browser.test.ts`,
  `drawingGeometry.browser.test.ts`, `parkedFrames.browser.test.ts`).
  During a deep zoom out, once k reaches four times the required density, the iframe returns
  to 1× immediately so Chrome can draw the newly exposed areas before the camera settles.
  Parked documents return to 1× as well.
  From 400%, the editor also prepares one preview of the design covering the most screen area.
  It rechecks which design to use after 50 ms of rest. `frameRaster.ts` draws the live document into a canvas up to 768 px
  on its longer side. Only public local assets can be fetched for it, without credentials.
  When the camera returns to 100% or below, the preview sits behind the iframe for up to two
  seconds. It fills any missing tiles while Chrome paints, without covering live content or
  intercepting input. A document or size change, parking, or unmount discards it. Standalone
  shapes skip previews. Zooming never waits for a preview that is unavailable or still drawing.
  On browsers with scoped view transitions, each affected frame answers `doop:zoom-ready` after
  two recent animation callbacks. This avoids starting a capture while Chrome is still drawing
  a large overview. A 64 ms snapshot of the clipped stage covers the density change in either
  direction. Moving the camera cancels the wait or snapshot. While Chrome takes the snapshot it finds nothing inside the
  stage, so a press then ends the swap and is passed on to what is under it. Without scoped transitions or after
  a 150 ms readiness timeout the editor changes density directly. Tests in `frameEdge.browser.test.ts`,
  `parkedFrames.browser.test.ts` and `drawingGeometry.browser.test.ts` cover these paths.
  Other engines lay the world out at CSS zoom k and transform it by `scale(zoom / k)`.
  Each iframe undoes k with `zoom: 1/k` and `scale(k)`. `src/lib/layoutZoom.ts` snaps k to a
  float32 whose inverse multiplies back to exactly 1, since engines multiply zoom in float32.
  WebKit (Safari, the Linux desktop app) rasterizes a composited layer at its CSS size, so a transform-only
  scale went soft past 100%. Both engines tile what is on screen, so backing memory follows the
  viewport, not k. From 300% a 1px pixel grid fades in over the frames (full at 500%): the
  Stage draws it over the bare paper, under the world, and each frame draws its own over its
  document and under its chrome (`PixelGrid.tsx`, faded by `--pixel-grid`), so pins, threads,
  grips, cursors and guides stay above it. Tests: `pixelGrid.browser.test.ts`. Other people's
  cursors and name tags keep their screen size throughout a zoom. `Cursors.tsx` smooths only
  their movement (`translate`) and applies the inverse scale immediately. Frame
  names hide below 25% zoom on desktop. Phones keep them visible as tap targets for the Inspector.
  Section titles, activity indicators and status badges stay visible.
  Visible frame names keep their screen size and gap via `--zoom` and stack with their
  own frame (a later frame covers an earlier frame's name). The selected frame's size badge lives
  in a screen-space layer (`FrameLabelLayer`),
  placed from `--vx`/`--vy`/`--zoom`. The camera's offset (`--vx`/`--vy`) is written on that layer alone and
  `--zoom` on the stage only when the zoom changes: a custom property inherits into every frame's chrome, so a
  pan writes none over the frames (`frameSizeBadge.browser.test.ts`). ⇧1 / ⇧2 (fit all / fit selection), frame deep links and
  fly-tos fit into the stage area the top bar and floating panels leave open: `CanvasPage` passes
  `Stage` the `insets` its chrome covers and `fitBox` (`src/lib/viewFit.ts`) centres there.
  Pan and zoom keep the hover highlight while the pointer still hits the same element.
  `useCameraHover` tracks the pointer once per stage. While the camera moves, it checks the
  previous surface at most once per 40 ms and clears a stale highlight. After 120 ms at rest,
  the surface now under the pointer picks the next element. A zoom around the pointer usually
  leaves the design point unchanged and skips the intermediate iframe probes.
  `FrameOverlays` isolates the highlight and its solid tint. The changing zoom percentage
  has its own layer too. This limits repaints of Chromium tiles shared with the tools and Agents
  panel, which could leave gaps under graphics memory pressure. Tests: `frameHover.browser.test.ts`,
  `canvasRenders.browser.test.ts`, `viewFit.fast.test.ts`,
  `fitSelection.browser.test.ts`.
- Animations while zooming (`src/hooks/use-hold-animations.ts`, called by `Stage`; the frame runtime's `hold.ts`):
  while the camera's zoom changes, every frame's animations hold still, and they go on from where they stopped 500 ms
  after the last zoom step, past the settle's relayout. A running animation draws its frame again on every zoom step,
  at the canvas's pixel density: on a sample canvas zoomed to fit, ten landing pages with endless animations made a
  zoom run at 18 fps, the camera moving half a second after the last input; held, 36 fps. Held: every animation the
  browser runs for the document (CSS animations and transitions, a script's Web Animations) at `playbackRate` 0, and
  each outermost `<svg>`'s own clock (`<animate>`) paused; afterwards the speed each had comes back, unless the
  design set another meanwhile. Not `pause()`: once a script pauses or plays a CSS animation, the browser stops
  following the design's `animation-play-state` for it, so a hover that pauses a ticker would stop working. Not a
  stylesheet of `animation-play-state: paused`: adding and removing it restyles every element of every frame, and it
  reaches neither Web Animations nor SVG. The design's scripts (`requestAnimationFrame` loops, timers) run on: most
  draw from the clock, so a loop held back would jump ahead by the time it missed. An animation that starts while held
  runs; a frame mounted mid-zoom is held from the next zoom step (`setFramesHeld` in `frameBridge.ts` tells each
  frame once). Only a frame that animates is told: a message wakes a frame, and on 400 still frames the messages alone
  made a zoom lag (the camera still 0.6 s after the last input, 0.9 s with them). The runtime says once that its
  document animates (`doop:animates`), on the browser's own event when a CSS animation or an SVG `<animate>` starts
  (`animationstart`, `beginEvent`), so nothing is checked per render. A frame whose only animations are a script's
  Web Animations is not held. Pans and drags hold nothing (measured: little or no
  gain, and panning is how people look around), nor
  does prototype mode, whose designs are being played. Nothing is saved: an export or snapshot taken meanwhile is
  unchanged. Test: `holdAnimations.browser.test.ts`.
- Frames off screen (`src/hooks/use-parked-frames.ts`, called by `Stage`) keep their documents. Once a
  frame leaves the stage, including its turned bounds and any stroke bleed, `Element.moveBefore` moves
  its iframe into a stationary, inert, transparent container clipped to one pixel inside the viewport.
  Keeping that intersection lets Chromium retain the frame's paint. Moving it outside the viewport,
  even briefly on the way back, could leave a white rectangle until the browser painted it again.
  The iframe returns to its place in the world as soon as the frame reaches the stage. The title,
  pins and grips stay in the world until the frame is a full stage away, then the box takes
  `display: none` to avoid unnecessary style and hit testing work.
  Stationary documents avoid the per-iframe position updates that slow the camera on large pages.
  They keep their design dimensions, scripts and measurements. They can also keep running animations
  and using browser memory. The camera, stage resize and `FrameStack`'s `onDrawn` update the positions.
  Before unmount, `unpark` returns the iframe to its box so React removes them together. An open
  comment thread follows the camera while its pin has no box and measures the pin again when it returns.
  Session replay stops recording a parked document (`data-doop-park`, `src/lib/frameReplay.ts`) and
  records it afresh when it returns. Browsers without `moveBefore` leave documents in the world.
  Tests include `parkedFrames.fast.test.ts`, `parkedFrames.browser.test.ts` and `frameReplay.browser.test.ts`.
- Following (`src/lib/follow.ts`, the loop in `stage/useFollowCamera.ts`, `FollowFrame.tsx`): every face in the
  presence stack is a toggle. A person is followed by their camera (`cameraToFollow`). An agent is
  followed to the frame it works on (`agentFollowFrame`, by `locatePresence`), fitted into the open
  stage, onto its page first, and again whenever that frame changes, moves or grows. Agents leave
  the roster whenever they go idle and come back as the same `agent:<name>` clientId, so an agent
  follow outlives that (`followedAgent` keeps it named; the pill says it is idle) and ends only on a
  camera move of our own, Esc, the pill's ✕ or another canvas. When following ends without a move,
  the last followed view stays on screen. It cannot replace the saved page or camera until the
  viewer moves the camera themselves. Tests include `follow.fast.test.ts` and `pageCanvas.browser.test.ts`.
- View options (`src/lib/viewOptions.ts`, per browser under `doop:view-options`): the zoom pill's
  menu opens on a field for a typed level (`150`, `150%`; `parseZoomPercent`) and switches the
  pixel grid (⇧'), other people's cursors (⌘⌥\ / Ctrl+Alt+\) and the comment pins (⇧C), each read
  by `code` (registry actions `pixel-grid`, `comments`, `cursors`). Opening the
  Comment tool, or comment mode in the prototype player, switches hidden pins back on (`showCommentPins`), and hiding
  them puts the Comment tool away, so nobody posts a comment that does not show. A thread that is open shows either
  way. ⇧C says which it did in a toast.
  Tests: `viewOptions.test.ts`, `zoomMenu.test.tsx`, `hiddenCommentPins.browser.test.ts`.
- The canvas's layout follows the window's width and the pointer (`readCanvasLayout` in `src/hooks/use-mobile.ts`;
  `phone:` and `desktop:` in CSS): `wide` past 900px, on a touch screen too; `narrow` from 640 to 900px with a mouse or
  trackpad, the desktop editor in a split pane; `phone` under 640px, or up to 900px on a touch screen, with the tool
  rail along the bottom and panels as sheets. A narrow window folds Import, Export, Share and Present into the bar's •••
  menu and shows one side panel at a time: opening one closes Layers and Agents (`roomForPanel` in the store), and the
  properties of what is picked wait while either is open. It starts with Layers closed; opening or closing Layers there
  is not remembered (`resetLayersOpen`), so a wide window keeps its own choice. Tests: `canvasLayout.browser.test.ts`,
  `canvasLayout.test.tsx`, `canvasToolRail.browser.test.ts`.
- Canvas panel layout (Settings → Appearance → Canvas panels, `src/lib/panelLayout.ts`, per
  browser under `doop:panel-layout`): `floating` (the default) keeps the islands over a
  full-window stage. On desktop the Layers, Components and Tokens shortcuts sit above the
  drawing tools in one column. Opening a panel moves the shortcuts into its header and the
  tools to its right. The collapse button or Escape in the header restores the two islands
  (`canvasToolRail.browser.test.ts`). Getting started aligns under the tools when it fits.
  On the right, the Inspector shortcut sits in its own island above the Agents tabs.
  Each island hides while its panel is open. `docked` makes Layers, the tool rail, the icon islands, the Inspector /
  element panel and Agents flush columns (`Panel surface="docked"`), the bar a solid strip
  (`TopBar variant="docked"`), and the stage itself the gap between them (`Stage bounds`), so its
  rulers sit on its own edges and fits need no insets. Phones and ⌘. ignore it. `chromeLayout` in
  `src/components/canvas/` holds both geometries; docked panels keep the stage at least 320px wide as far as their minimums allow, and ⌘V / image drops centre on the stage (`stageViewportSize`), not the window. Tests: `panelLayout.test.ts`, the docked case in
  `fitSelection.browser.test.ts`.
- The properties slot (the frame Inspector or the element panel) opens on a click on a frame's
  name or a pick of an element. An open Inspector follows frame titles and frame rows in Layers
  without remounting. Box drafts reset for each frame. Surface picks, paste and undo still dismiss
  it on a change of frame. Closing either from the rail or the panel's ✕ keeps the frame and
  element selected and sets `propertiesClosed` (per browser under `doop:element-panel-closed`), one
  flag for the shared slot: later name clicks and picks leave it shut until the rail's button opens
  it again. A frame or element link still opens the Inspector, as an explicit ask. Phones have no
  rail, so there a tap on the name opens the slot again. Tests: `layersSelection.test.ts`.
- The Inspector HTML editor (`src/hooks/use-frame-html-editor.ts`) debounces typing for 700ms.
  Switching frames or closing the panel submits the last edit immediately. Pending and failed
  drafts belong to their frame for this canvas visit. Returning to a frame restores its draft,
  and streamed HTML waits until the field loses focus and the draft has saved.
  Tests in `inspectorAutosave.test.tsx` and `inspectorPageLoading.test.tsx`.
- Rulers and guides (`src/components/Rulers.tsx`, math in `src/lib/rulers.ts`, placement in
  `shared/guides.ts`): ⇧R or the zoom menu toggles `<canvas>` rulers docked on the stage's top and
  left edges (the top bar and the floating chrome step in by `RULER_PX`) (remembered under
  `doop:rulers`, hidden on phones and under ⌘.). Ticks step 1/2/5×10ⁿ by zoom; labels count from the
  selected section's or frames' top-left, whose extent is highlighted. Dragging out of a ruler adds a guide;
  guides drag, drop back on their ruler or Delete to remove, and undo/redo (`history.ts` `guide`
  entries). Guides live in `canvases.guides` (jsonb, client-generated ids), written one at a time
  through `PUT`/`DELETE /api/canvases/:id/guides/:guideId` behind `requireCanvas` and broadcast as
  `guide` room messages; a guide write is not a canvas or frame edit and leaves `updatedAt`,
  activity and sign-off unchanged. A guide released over a non-rotated frame belongs to the topmost
  frame under the pointer (`frameId` set, `at` counted from that frame's top-left); released
  anywhere else, including over a rotated frame, it is a canvas guide (`frameId` omitted, `at` in
  canvas coordinates with `pageId`). Dragging a guide reassigns ownership by the same rule, and
  while dragged it runs the full length with its badge counting from the frame under the pointer.
  Frame guides are drawn only inside their frame and move with it (across pages too; a frame's page
  always comes from the frame, never the guide's own `pageId`). On resize, a frame guide keeps its
  distance from the frame's top-left; one left outside the frame is hidden and stops snapping until
  the frame grows again. While a frame is rotated, its guides are hidden. Duplicating a frame, page
  or canvas copies its guides (within `MAX_GUIDES`). Deleting a frame removes its guides, and undo
  puts them back on the recreated frame's new id; deleting an empty page drops its canvas guides
  (a page with frames cannot be deleted, and `setPages` keeps frame guides), and page undo/redo
  puts them back. Writes to one guide run in order, and a
  failed one (including when a teammate deletes the frame mid-drag) rolls back only when no newer
  edit follows. While dragging a guide over a frame, it snaps to the frame's and its elements'
  edges and centres with a snap line, and elsewhere to frame and section edges and centres; Alt drags
  freely. Canvas guides join `snapFrame` (frame and
  section moves and resizes, element moves), element resize and drawing points at the same 8-screen-px tolerance.
  Frame guides snap only what is moved, resized or drawn inside their own frame, never other frames.
  Ctrl (⌃ on a Mac too) bypasses snapping on a move, and pressed or let go mid-drag drops or
  restores the snap and its guide at once; Alt bypasses it on a resize or a drawing point (frame and
  section resizes take either). A print frame's trim and safe lines join them for what is moved, resized or
  drawn inside it, rulers on or off (`printSnapGuides`, Print PDF export). Agents read them as
  `rulerGuides` regardless of whether rulers are switched on ([agents.md](agents.md)). Tests:
  `rulers.fast.test.ts`, `snapGuides.fast.test.ts`, `guides.server.test.ts`, `guideEdits.test.ts`,
  `rulers.browser.test.ts`.
- Distances (`src/lib/measure.ts`, `src/lib/measureKey.ts`, `src/components/MeasureOverlay.tsx`): holding ⌥
  with the Select tool and something selected shows, as Figma does, red lines labelled with the distance
  from the selection to what the pointer is over. A ruler guide under the pointer wins over the frame or
  element behind it, measuring from the nearest edge (or both edges when the guide runs through the
  selection). The picked elements are measured, as one box, to the
  element under the pointer in their frame (the runtime's `doop:measure`, `measureElement` in
  `frameBridge.ts`), or to the box around the primary one (its parent, the frame for a root layer) when
  the pointer is on one of them; selected frames are measured, as one box, to another frame under the
  pointer, which is also what a picked element's frame gets once the pointer is over another frame.
  Boxes that overlap are measured edge to matching edge, boxes apart across the gap, with a dashed
  extension of the target's edge when it is off to one side (`measureBetween`, pure). The overlay lives
  in the Stage's world and reads at most once a frame, on pointer events and on changes to the canvas,
  selection or camera; nothing shows during a drag, while typing in a field, or with ⌘ / Ctrl held, and
  letting ⌥ go over the canvas does not open the browser's menu bar. Turned frames and layers are
  measured by their bounds. Selected sections are measured together. Hover a section title,
  border or bare background to measure to it. Hover the selection itself for the enclosing
  section’s padding. A frame takes priority over the section behind it.
  Tests: `measure.fast.test.ts`, `measure.browser.test.ts`.

## Selection, stacking and commands

- Sections live on one page. Draw one with Shift+S or use **Wrap in new section** on selected
  frames. In `src/components/stage/CanvasSections.tsx` the backdrop is in world coordinates and
  the title is in the screen-space label layer. Parents paint behind children regardless of creation
  order. `useSectionTitles.ts` stacks crowded titles at a constant screen size. Each title pans
  offscreen with its section's top left. Drag a title or an unselected border to move the whole
  branch. A dashed outline previews the receiving parent.
  Draw, move or resize a section to snap it to ruler guides and to the edges and centers of
  other sections and visible frames. Frames also snap to sections. `canvasSnapTargets` excludes
  moving descendants during a drag. Resizing leaves the contents in place and available for
  alignment. Hold Shift to move along one axis or preserve proportions during a resize.
  Hold Ctrl to draw, move or resize freely. View and the zoom menu share the **Canvas snapping**
  preference in `doop:view-options`. It affects frames, sections and rulers. When moving a
  section or frame, labeled guides show equal gaps between siblings in the same row or column.
  A closer edge or ruler takes precedence.
  During a frame drag the receiving section lights up. Moving, drawing or resizing a section
  also previews changes on the affected frames. A plus marks entry, a minus marks exit and
  an arrow points from the previous section to the next. A nested section that changes parents
  gets one marker for the whole branch. Holding Alt while moving frames previews the copy alone.
  Escape cancels a drag, steps up one level on a selected section or clears a root selection.
  Shift+Enter walks from a frame to its owning section and up the tree. Double-click a title
  on the stage or in Pages to rename it. F2 also works on a focused row. Delete removes only
  the selected sections. Click a Pages entry or a parent or child link in the inspector to zoom
  to that section.
  Shift-click titles or Pages rows to toggle sections. A drag, arrow nudge or zoom acts on
  the selection together. Descendants of multiple selected ancestors move only once.
  Cmd/Ctrl+D, Alt-drag and copy/paste duplicate the selected branches with their styles and
  frames. `sectionClipboard.ts` uses the frame copy machinery to remap internal prototype links,
  then saves the new sections. History groups the operation into one step. A failed save
  removes provisional frames. Undo checks for other people's edits before removing copies.
  Right-click a title or its active Pages row, or open the title’s **…** menu.
  **Paste into section** places copied frames or sections in free space without displacing
  siblings. Redo checks the original destination again. Under **Copy/Paste as**, use
  Cmd/Ctrl+Alt+C and Cmd/Ctrl+Alt+V to transfer fill, opacity, stroke and corner radius
  without changing layout, padding or handoff status. **Frame actions** changes stacking,
  visibility or locking on the frames in the selected branches. For a single section,
  it also offers the prototype start frame as the canvas thumbnail. **Ungroup section** keeps
  all frames and child sections. Both the export dialog and direct PDF export wait for the page's
  HTML to load. They include only frames in the selected branches, including hidden and locked frames.
  If the selected sections contain no frames, neither export proceeds.
  Cmd/Ctrl+L, the section menu and Share can link to `?page=<page>&section=<section>`.
  A section link opens its page and zooms to the section. Permissions apply to the entire canvas.
  The section inspector edits position, size, background, opacity, stroke, corner radius and padding.
  CSS colors and page swatches set the fill and opacity in one undo step. Section fills and borders
  appear in the page palette and can bind to color tokens by name. They use the canvas default theme
  and keep the saved color and opacity if the name disappears. An explicit section opacity takes precedence
  over a translucent token. Borders remain opaque.
  Undo and redo retrace the automatic pan to a section copy until you move the camera yourself.
  Titles use the section's fill color at full opacity with black or white text for contrast.
  Sections without a custom fill use the theme surface. The corner radius scales with the section
  and defaults to 8 canvas pixels. Set it to 0 for square corners. Open the inspector from the
  section menu on a phone.
  **Wrap to contents** or a double-click on a handle fits the
  bounds to enclosed frames and nested sections with the saved padding (80 px by default).
  Changing padding refits the section. When fitting a nested section or wrapping frames that
  share a direct parent, enclosing sections grow as needed in the same undo step. A fit that
  would change the hierarchy or any frame's owner is rejected. A new wrapper must include
  all selected frames. It can include intervening screens under the same parent.
  Alignment moves the contents as a group and declines moves that would reparent a frame
  or nested section.
  `shared/sectionGeometry.ts` determines membership from full containment at the start of an
  action. The smallest enclosing section owns an overlap, with the last drawn breaking a tie.
  Locked frames stay put. A resize changes membership without scaling any frames.
  The editor, MCP and the Doop Agent share these rules. Selecting a section also scopes the
  next agent prompt to its page and section ID until that scope is dismissed. Multiple selected
  sections use a single deduplicated list of their member frames as the prompt scope.
  `src/lib/sectionEdits.ts` saves a move as one history entry. The page route checks section
  changes and the frame host checks all starting positions before moving any frame.
  See `sections.browser.test.ts`, `sectionEdits.test.ts` and `sections.server.test.ts`.

- **Dev handoff** in Section properties is a separate sign-off for each section. An approver
  can choose **Ready for dev**, **Completed** or **Clear status**, add an optional note and
  confirm. An approver must clear a handoff before anyone can remove its section or page.
  Ungrouping a parent keeps the statuses of nested sections and individual frames intact.
  The frame count includes hidden and locked frames across the entire branch. Expand it
  to see each frame's workspace status and jump to visible frames. Viewers can read the
  status, author, timestamp and note. The **Section handoffs** menu in Pages opens a marked
  section on any page. Its title and Pages row show a compact status icon.
  `shared/sectionHandoff.ts` compares the saved snapshot with current designs and membership.
  Changes to a screen, its shared styles, its enclosing section or the nested structure
  can mark the enclosing sections **Changed**. Moving the whole flow intact preserves
  approval. The server expands and compares designs in bounded worker batches. Each sign-off
  and clear advances the section's revision. Clearing a handoff invalidates earlier drafts even
  when the design hasn't changed. Undoing a section or page removal gives the restored sections
  fresh revisions. The editor ignores save responses older than the latest revision.
  The server checks approval rights and refuses sign-off on an empty section or while a member
  is streaming. For actor canvases, it checks the stored streams even after a server restart. If the actor revision
  changes during review, the approver must review the section again.
  See `sectionHandoff.browser.test.ts`, `pageControls.browser.test.ts` and `sectionsMcp.server.test.ts`.

- Picked elements: the store alone knows what is picked (`selectedElement`, `selectedElements`), whoever picked
  it: a click, a Layers row, a link, ⌘G, the caret of a text edit. `frame/useFrameSelection.ts` turns a click into a
  pick and has the frame's session ([app-shell.md](app-shell.md)) measure the picked elements after every change of
  the document. Outlines, grips and the formatting bar are drawn from those measurements. The answer to a click counts
  only while the selection is the one the click left (`holdSelection`), so a late answer never takes a newer pick back.
  An element that a change removed is let go without a word; one that a link or a Layers row names and the document has
  not got opens the frame's Inspector and says so. A chunk of a stream that was sent before the server had a change made
  here (the copy ⌘D made) does not take the pick away. Tests: `changedMeanwhile.browser.test.ts`,
  `frameHover.browser.test.ts`, `drawingMove.browser.test.ts`, `elementContextMenu.browser.test.ts`.
- Picks after somebody else's change: a pick is a path that counts elements, so another version of the frame can have
  another layer there. Where one comes into the store (`pickAfter` in `store.ts`: the room, a page or actor read, a
  rejoin, a refused save's answer) `src/lib/followPicks.ts` says where each picked layer is now. Only ids tell: the
  layer's own (`data-doop-id`, its author's `id`, or a part's key in its instance), or that of the nearest layer around
  it (else the body) while what that holds is the same. An id that is gone took its layer with it. Nothing is matched
  by content, tag or place. A layer nobody can follow is let go of; with the last one the frame is deselected too, or ⌫
  would delete it, except while a text or a comment is being written there (`writingIn`). A comment being written goes
  with its layer, or on to the frame. Markup waiting to be saved from the HTML tab follows the same way or is dropped
  with a notice, and an open Layers menu offers nothing once its frame has changed. Changes made here, undo and redo
  leave the pick as it is. Tests: `followPicks.test.ts`, `overlappingEdits.browser.test.ts`,
  `elementPanel.browser.test.ts`.
- Each canvas visit owns an editor session (`src/lib/editorSession.ts`). `useCanvasVisit` (`src/components/canvas/`) opens it
  before connecting and disposes it on exit, including when returning to the same canvas.
  Start an async command with `beginMutation` in `src/lib/editorMutation.ts`. Its `submit`
  guards callbacks by visit, reconciles rejected items and reports one failure per command.
  Use `track` for ordered queues and commands that return a promise to their caller. Submitted saves may finish, but a disposed
  session must not change the new visit's history, selection, or notices. The drawing queue
  passes the original session to each task. Queued writes to the same guide, page background
  or drawing canvas stay ordered across visits. Only a visit's own saves block its undo.
  Undo waits for frame deletes, including page loading and paste-to-replace. A refused
  delete leaves the original in place and removes only that frame from the undo step.
  A frame that undo or redo could not make again (offline, refused) keeps its step for another
  try, with a notice: until it is made, the step is the only copy of it. The entry's `cameBack` holds the
  frames of its group that were made without it, so that links between them are renamed once it is.
  See `editorSession.test.ts` and `deletePageLoading.test.ts`.
- `src/lib/history.ts` records Undo steps and owns the two stacks for the visit.
  `history/replay.ts` dispatches each entry, orders dependent writes and keeps partial
  results reversible. Frame creation, deletion, updates, names and stacking live in
  `history/frameCommands.ts`. Page lists, guides and backgrounds live in
  `history/pageCommands.ts`. The command types are in `history/entries.ts`.
- Frame edits go through `src/lib/frameMutations.ts`. Use `commitFrameEdit` for a single
  optimistic patch, `commitFrameBatch` for one command across frames, and `commitFrameGesture`
  when the preview already updated the store. Undo waits for every tracked write, including
  follow-up saves. A rejected lock or visibility change rolls back only that frame and
  removes it from the undo step. Drawing edits use `commitVersionedFrame` inside the drawing queue to check the
  version before applying a reply. See `frameMutations.test.ts`.
- Stacking (`shared/frameStack.ts`): frames and standalone elements stack per page by `frames.z`
  (nullable double, migration `0043_frame_stack`; unset stacks by `createdAt`), and `canvas.frames` is kept in that order, back
  to front, on the server and in the client store, so "topmost under a point" walks it backwards.
  A new frame lands in front of its page (a frame moved to another page too; undoing a delete
  passes its old `z`). The Layers panel lists the page front first, as Figma does: dragging a
  frame or standalone row between top-level rows (or onto the list's tail, the back) and ⌥↑/⌥↓
  restack it through `restackFrame` (`PATCH /api/frames/:id { z }`, one undo step), with a `z`
  halfway between the new neighbours, renumbering the page when doubles run out of room. An
  element dropped between root rows is lifted out through `stackRoom` + `detachLayer`: a
  renumbering the drop needed is saved first and rides in the detach's own undo step (a
  `stack` entry leading the `transfer`), or stands as its own step when the lift is called off.
  `stage/FrameStack.tsx` mounts frames in creation order and paints them by `z-index` inside an isolated
  layer, since moving an iframe in the DOM reloads it. Tests: `frameStack.fast.test.ts`,
  `frameStackStore.test.ts`, `layersStack.test.tsx`.
- Page background (`shared/pageBackground.ts`): a page may carry `background` (`#rrggbb`),
  kept across page-list saves the way `startFrameId` is and copied with the page and the
  canvas; `PUT /api/canvases/:id/pages/:pageId/background { color | null }` (edit role) and MCP
  `set_page_background` set it, peers get the page list. `PagePanel.tsx` is the page's own
  settings in the properties slot: with nothing selected, the rail's sliders icon opens it
  (`pagePanelOpen`, kept until closed) in place of the frame Inspector, as Figma's Design panel
  shows "Page" then; its Background `ColorField` edits the active page, one undo step
  (`page-background` history entry).
  `src/lib/paper.ts` resolves the paper a page shows (its color, else the theme) and its tone;
  `Stage` paints it and a standalone drawing takes its ink from that tone.
  Tests: `pageBackground.fast.test.ts`, the background cases in `storePages.test.ts`, `pages.server.test.ts`
  and `guideEdits.test.ts`.
- Selection keys (`src/lib/selectionKeys.ts`, chords in `src/lib/keys.ts`), as Figma binds them: ↩
  goes into the selected frame or element (its first layer), ⇧↩ back out to the parent (a root
  layer's parent is the frame; a standalone shape has none), Tab / ⇧Tab to the next or previous
  sibling (frames walk the page's stack the way the Layers panel lists it, wrapping), ⌘A takes
  every unlocked frame on the page or every unlocked sibling of the picked element
  (`store.pickElements`), and ⌘] / ⌘[ step the picked elements, together, or the selected frame
  forward or backward, ⌘⌥] / ⌘⌥[ to the front or back (`reorderElements` / `reorderLayers`,
  `restackFrame`), one undo step each. A picked standalone shape is its page's row: Tab, ⌘A and
  the brackets treat it as a frame, and ⌘A skips stack-locked shapes (`isStackLocked`). In the Layers panel ⇧/⌘-click on a
  top-level row (frame or canvas shape) adds it to the selection or drops it, as ⇧-click does on the canvas,
  and ⌫ in the tree deletes every selected one. ↩ and Tab act only when no control has the keyboard (`isControlTarget`) and
  something is selected, so buttons, menus and the Layers tree keep theirs. The bracket chords are
  read by `code` too, since ⌥ changes the typed character on macOS. Tests: `selectionKeys.test.ts`.
- Canvas commands (`src/lib/actions/`): every editor command is one entry in `registry.ts` (id,
  label key in the `actions` catalog, menu and section, chords, `edit`, `enabled`, `checked`,
  `run`), and the keyboard (`dispatchActionKey`, called first by `CanvasPage`'s keydown), the ⌘K
  palette (`CommandPalette.tsx`, cmdk through `ui/command.tsx`; text that names no command goes to
  the agent's composer as a prompt), the main menu off the bar's Doop mark (`MainMenu.tsx`: Go to files, then File,
  Edit, View, Object, Text, Arrange, Help) and the ⌃⇧? sheet (`ShortcutsSheet.tsx`) all read it.
  The layer right-click menu (`ElementContextMenu.tsx`) is mostly registry rows (`ActionMenuItem.tsx`),
  ordered as Figma's and Paper's (select, clipboard with a Copy/Paste as submenu, structure, stacking,
  flip, visibility); a right-click inside a multi-pick keeps it. A Layers row opens the same menu the canvas
  does (a shape's row too). No menu renames: a Layers row is renamed by a double-click. With several canvas shapes
  selected, a shape's Copy and Cut take them all, as ⌘C and ⌘X do (`cutFrames`). A selection of several frames
  or standalone shapes has no active layer inside one of them. Dragging moves them together. A plain click
  on a surface narrows the selection to that frame and picks the layer there. A late click reply cannot take the selection
  back (`drawingMove.browser.test.ts`, `canvasClipboard.browser.test.ts`, `elementContextMenu.browser.test.ts`).
  Frames and standalone shapes get Move to
  page (`MoveToPageMenu`). ⌘L copies a link and ⇧⌘C a PNG of the selection.
  `useCanvasCommands` (`src/components/canvas/`) lends the registry the page's dialogs and panels as the `ActionHost`. Chords (`chords.ts`)
  are `mod` (⌘ on a Mac, Ctrl elsewhere), ⌥ chords by `code`, `macOnly` / `notMac` per platform (⌘Y
  is outlines on a Mac, redo elsewhere), `global` for the two that act from fields (⌘K palette, ⌘/
  agent; a bare `/` opens the agent outside fields). A chord whose command is disabled or finds
  nothing falls through to the browser. ⌫, Esc, ↩/Tab and the arrows stay in `CanvasPage`'s own
  handler (their rules are shown, `hintOnly`). The primary section title handles its own selection
  keys while mounted so rename focus and keyboard nudges follow the title and pause during loading.
  In the desktop app, `CanvasPage` handles ⌘N (New canvas) for signed-in users outside
  presentation mode. Browsers reserve this shortcut ([RELEASE.md](../RELEASE.md)).
  Command implementations live in `edits.ts`. Align /
  distribute / tidy / pack (`arrange.ts`, pure geometry) move frames as one undo step
  (`patchFrames`) and layers through the runtime's `move` geometry edit; ⌘G / ⌥⌘G wrap sibling
  layers in a `div` (carrying a flex parent's flow; grid children are refused; a frame edited while
  its layout is read is left alone) and ⇧⌘G / ⌘⌫ unwrap (`groupElements` / `ungroupElements` in
  `layers.ts`); ⇧A makes a box a flex container, or wraps the pick in one, turning the space between
  the layers into `gap` and dropping their flow margins so nothing moves; ⌥⌘C / ⌥⌘V copy and paste
  computed looks (`doop:computed`), text styles only between text layers; ⇧⌘V / ⇧⌘R paste over or
  replace the selection from the canvas clip (a frame goes only once all its replacements land; one
  undo step, a single `transfer` (`replaceFramesTracked`), so undo never removes a replacement
  before its original is back; tests in `replaceFrames.test.ts`). Frame clips keep source IDs.
  Paste, duplicate and ⌥-drag use `copiedFrames.ts` to point prototype links within each copied
  group at the new frames before recording history. A copied component main becomes an instance
  of the original template. Section copies check the returned HTML for inherited links and redirect
  internal destinations on the instance, leaving the shared template alone. Undo and redo relink
  recreated groups too.
  ⇧⌘U links (`setElementLink`: an
  image or SVG is wrapped in the link, other layers' content is); ⌃C is the EyeDropper. ⌘F / ⌥⌘F open
  Find in the Layers tab (above, under the canvas's links).
  View toggles: ⇧' / ⇧C / ⌥⌘\ switch the view options (pixel grid, comment pins, cursors),
  ⌘Y outline mode (an adopted sheet in each frame's
  runtime, never saved or exported), ⌥L collapses the Layers tree. N / ⇧N zoom to the next frame in
  reading order, Home / End bring it into view, PgUp / PgDn change page. Tests:
  `actionRegistry.test.ts` (no chord bound twice per platform, nor over a tool key),
  `actionChords.fast.test.ts`, `arrange.fast.test.ts`, `groupLayers.test.ts`.

## Prototypes

Prototype mode, the player and the agents' prototype tools: [prototypes.md](prototypes.md).
