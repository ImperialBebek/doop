# Drawing, moving, resizing and rotating

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Tools and shapes

- `src/lib/tools.ts` defines bottom-toolbar tools and shortcuts. `Stage.tsx` delegates drawing
  gestures and world-space previews to `CanvasDrawing.tsx`; Space/middle-button panning takes
  precedence over drawing.
- Zoom tool (Z, keyboard only; math in `src/lib/zoomTool.ts`): a click doubles the
  zoom about the pointer, ⌥-click halves it (the cursor turns to zoom-out while ⌥ is down), and a
  drag zooms onto the box it draws, filling the stage's open area. Z is the tool only while held:
  letting go returns to the previous tool, and the tool rail has no button for it.
  Tests: `zoomTool.fast.test.ts`, the Zoom cases in `tools.fast.test.ts`.
- A finished drawing never leaves the screen: from the release (or the end of a text or path) until its frame shows it,
  `landDrawing` (`src/lib/landings.ts`) keeps it in sight, drawn from the markup the frame gets
  (`LandingDrawings.tsx`). Drawn on the canvas, it is shown there, in the ring its selection will wear. Drawn into a
  frame, it is shown by that frame's view, over the document, so the frame cuts it off, stacks, moves, turns and hides
  it. `saveDrawing` names the frame through `onPlaced` and `drawingShown` waits for its document, however slowly it
  loads (30 seconds at most); an undo or a failed save ends it sooner. A frame drawn around shapes stays see-through
  meanwhile, so they stay in sight. Tests: `drawingLanding.browser.test.ts`.
- `src/lib/drawing.ts` creates rectangles, circles, straight and cubic Bézier SVG paths, text and empty
  frames through the existing frame API. Drawing inside a frame appends a positioned HTML/SVG
  layer. Standalone elements use frame persistence with a `data-doop-canvas-element` body marker
  for transparent canvas chrome; no separate shape schema or protocol is required. Pasted and
  dropped images (`src/lib/frameClipboard.ts`) are standalone elements too: one
  `<img data-doop-drawing="image">` named after its file. A standalone text or path takes its ink
  from the theme the person drew under (`drawingInk`: the dark theme's `--ink`, else `DRAWING_INK`),
  since it sits on the canvas paper; inside a frame the dark ink stays. The Layers
  panel shows one as a single layer at the root (no frame row, no name label on the canvas) and
  its rows drag between frames and the root: a drop on another frame's row moves the element
  there (`transferLayer` in `src/lib/layerTransfers.ts`, removing a standalone's shell), a drop on
  the band above a root row or the list's tail lifts it onto the canvas at its rendered spot
  (`detachLayer`, measured through the frame bridge). On the canvas a standalone element moves
  through the frame drag (live, snapping, one undo step) and, let go over a frame, goes into it
  through `moveDrawing`. A layer leaving its frame takes the CSS it
  relies on along (`src/lib/styleCarry.ts`: the matching rules, their keyframes, font faces and
  custom properties, as one `<style data-doop-carried>`, every rule scoped through a
  `data-doop-carried-scope` mark on the moved root so the destination's own layers keep their
  look); copy/paste across frames carries it the same way. Pasting standalone shapes into a selected
  editable frame centres them together, keeping their sizes, spacing and stacking order in one undo step.
  The clipboard keeps the standalone versions for later pastes on empty canvas. A cropped picture keeps
  its clipping box. Copies that include a whole frame stay together on the canvas, as do copies pasted
  over a locked, hidden or still loading frame.
  With nothing selected or a standalone shape
  selected, pasting copied or cut layers creates a standalone element per outermost layer, selected
  together as one undo step. The keyboard centres them in the view and the canvas menu places them
  at the right-click. `elementClipboard.ts` measures them before a cut so they keep their spacing and
  size. A missing or zero-sized measurement gets a 120×120 box. A pasted row or cell gets its own
  table, and a flipped layer keeps its direction. Tests: `canvasClipboard.browser.test.ts`,
  `layerTransfer.test.ts`, `layersDragAcross.test.tsx`, `styleCarry.test.ts`.
- Layers placed by hand (`src/lib/groupLayout.ts`): a shape drawn into a frame is
  `position:absolute; left; top; width; height`, and moving an absolute layer (drag, nudge, X/Y)
  rewrites its `left`/`top` (`moveByOffsets` in the runtime) instead of adding a `translate`;
  layers in flow still move by `translate`. ⌘G / ⌥⌘G / ⇧A on layers that all sit absolute make one
  absolute group marked `data-doop-drawing="group"` where they were: a flex row or column
  (`planGroup`: direction from the wider run, gap the mean space, `align-items` the shared edge,
  children reordered to the flow and given `flex-shrink:0`) when they do not overlap along it, else
  pinned (an absolute box of their bounds, children re-based). Layers in flow keep the
  flow-carrying group. ⇧⌘G on an absolute group puts its layers back absolute where they show. Shapes on the canvas
  (`src/lib/canvasGroups.ts`): ⌘G on two or more unlocked, unturned standalone shapes of one page keeps the
  frontmost one's frame (its id, comments, versions and stack place) and moves the others' layers into it,
  inside one `data-doop-drawing="group"` layer placed by percentages so the frame's grips scale them; the
  others' frames go, all as one undo step (`recordShellRewrite`). A shape whose frame would go is refused
  when it carries comments or a component main. ⇧⌘G on such a group gives each layer a frame of its own
  just behind, the group's frame keeping the frontmost. Every write is conditional: a shape a teammate edited
  meanwhile stays on the canvas and leaves the group (`keepShell`), and the step is `guarded`: undo or redo
  refuses once someone else (as the room reports, `src/lib/theirSaves.ts`) has saved a frame it would overwrite or delete since its own save (`noteSaved`); this browser's later steps and their undo do not count. It checks again before each write, and each write is conditional on the newest version this browser knows, so a save landing meanwhile is a conflict, not overwritten. Refused
  too: moving the frame's corner under comments pinned to the frame (they are frame-relative), splitting a
  group turned or flipped as a whole, and splitting one whose wrapper has comments; a hidden group splits into hidden shapes. A split is tracked whole, so an undo pressed meanwhile waits for it, and
  it selects the new shapes only if the selection and page are still the ones it started from. Tests: `canvasGroups.test.ts`. A
  click picks the outermost canvas group around the hit, a double-click on a picked group goes one
  level in, and with a layer inside picked clicks pick its siblings (`groupLevel`); comments still
  pin to the element under the pointer. Drops (`src/frame-runtime/drop.ts`, canvas drags of layers and
  of shapes on the frame, and Layers panel moves through `layerPlacement`): into a flex or grid box
  an absolute layer becomes a flow item; into a box that places its layers by hand (`freeform`:
  the body, a canvas group, or a box already holding absolute layers, with nothing else in flow)
  it goes absolute where it was let go; a canvas group left empty is removed. A layer placed by its
  own inline styles has them removed on a flow drop; only a stylesheet-placed one gets the
  `position: relative !important` override. Tests: `groupLayout.test.ts`, `groupDrawn.browser.test.ts`,
  `layersMove.test.ts`.
- A vector's stroke spills past its box, as in Figma (`src/lib/frameBleed.ts`,
  `src/frame-runtime/bleed.ts`): a drawn path's `<svg>` paints its overflow (a runtime sheet), and a standalone
  shape's iframe, which can paint nothing past its own edge, reaches a margin past the frame on every
  side. The runtime asks for it (`doop:bleed-want`, half of the widest stroke past the box through the
  shape's transform, a miter join or square cap further, in 16px steps up to 1024) and insets its body
  once `FrameView` has grown the iframe (`doop:bleed`); the surface stops clipping a standalone, and the
  margin takes no pointer events. Everything the runtime says or hears stays in the frame's design px:
  only its viewport calls (`elementsFromPoint`, `caretRangeFromPoint`, `getBoundingClientRect`, event
  `clientX`, `innerWidth`) see the margin, and editor code measuring the iframe element takes it off
  (`documentRect`, `iframeBleed`). W/H stay the path's geometry. Server renders and exports still clip
  at the frame. Tests: `vectorPaint.browser.test.ts`, the thick-stroke case in `drawingShapes.browser.test.ts`.

## Pen and paths

- The pen snaps to the nearest anchor on its unfinished path within eight screen pixels,
  highlights the target, and previews a closed curve when approaching the first anchor.
  Alt bypasses snapping. Double-clicking a native path opens `PathEditor.tsx`: anchors and
  Bézier handles can be dragged, and points can switch between corners and curves or be deleted.
  Inside an unselected frame the path waits for the double-click's own layer hit test to select
  the frame, even when the mouse is already up. A newer selection cancels that pending click.
  Drawing and editing use 0.75px guide strokes, 5px anchor markers and 4px handle markers at every
  zoom. Invisible 18px editing targets keep the smaller markers easy to grab.
  Each completed edit is one undo step. Alt moves a handle independently; Shift constrains
  its angle. `pathEditing.ts` reads existing line/cubic SVGs, preserves their affine transforms,
  resizes standalone bounds, and refuses to overwrite a concurrently changed path. The editor
  overlays the world canvas while the iframe hides the original through a transient marker.
  It refreshes geometry from the latest store state after saves, undo/redo, and remote changes,
  so an undo issued while a save finishes cannot leave stale anchors in the editor.
  Selecting an anchor or handle does not edit it until the pointer moves two screen pixels.
  Path saves send `expectedUpdatedAt` to the frame PATCH route. The server checks it synchronously
  before writing and returns HTTP 409 with the current frame on a conflict; the editor reloads
  that version without recording an undo step. Frame timestamps advance monotonically, even
  for multiple writes in the same millisecond, so concurrent saves cannot share a version.
  Delayed HTTP save responses cannot replace a newer frame received through the room.
- The path editor (`PathEditor.tsx`, `src/lib/pathEditing.ts`) edits any `d` the parser reads,
  compound paths included (`EditablePath.subpaths`; anchors are numbered flat across strokes);
  clicking the outline splits the segment there (`splitSegment`, a line stays linear in `t`);
  deleting the last-but-one anchor of a stroke removes the stroke when others remain. The runtime's
  `doop:path` probe finds a shape inside an imported group (no standalone-root collapse) and
  reports `parentBox`; `updatePathFrame` keeps a grouped shape in percentages of its group and
  grows the group (the standalone's frame, or the root's px box inside a frame) around a point
  dragged past its edge, re-placing the sibling shapes. Cursors follow Figma's (`cursor-pen*`,
  `cursor-node`, `cursor-handle` utilities in `src/styles.css`, each SVG tagged `data-cursor`): the
  Path tool wears the nib, with a ring over the first anchor (close) and a square over one it
  already placed (`penCursor` from `useCanvasDrawing`, forced over frames by `Stage`); the editor
  shows a node badge on anchors, a dot badge on handles and the pen with + on the outline.

## Moving, resizing and rotating

- Saves are serialized, tracked by undo/redo, and scoped to the originating canvas/page. Each
  completed gesture has its own undo entry. The Layers panel shows the drawing's `data-name`.
  Completed saves survive navigation; unfinished drafts are cancelled. Drawing shortcuts leave
  native fields and rich-text editors alone, except for the drawing textarea's keys: ⌘/Ctrl+Enter,
  Esc and a blur all commit the typed text (an empty draft is dropped).
- `useElementMove` (`src/components/frame/elementMove/`) takes a press as a layer (`layerHold`) or a floating
  drawing (`drawingHold`). It moves a drawing over its own frame in place, as a layer, so it keeps its
  place in the stacking (`leaving` in `layerHold`); only once the pointer
  leaves the frame does it travel as an unclipped copy under the pointer, highlighting the
  destination frame, and a release there lands it through `moveDrawing`. The original is hidden
  in its frame (`doop:drawing-moving`) once the copy paints, and the copy stays until the frames
  show the save, one just made for the shape included (`showFrameDocument`), so the shape itself
  follows the drag. Snap guides (`SnapGuides.tsx`) paint above
  that copy. While anything moves (a drawing, a layer, a standalone shape) its outline,
  grips and size badge stay hidden. Drawings and layers snap to their frame's edges and centre,
  their parent box and their siblings (`snapRects` on the runtime's hit replies) as well as the
  ruler guides. Tests: the stacking and snap cases in `drawingGeometry.browser.test.ts`.
  Ordinary HTML/SVG layers move in place through the runtime's geometry/style gesture bridge,
  preserving layout and transforms and committing one undo step per drag. A drag on one of
  several picked layers (or inside one) moves them all: the rest ride the gesture as `followers`
  (`styleGesture` `begin`), each translated by the pressed layer's delta, put back on Escape and
  saved with it as one step; a multi-pick never takes a layout drop, and the pressed layer
  becomes the pick's primary. ⌥ on such a drag copies every picked layer instead
  (`styledCopies`, each copy right after its original and in a carried-style scope of its own):
  the copies are the gesture and its followers, the originals stay, and the copies become the
  pick. A locked layer in the pick stops the copy, as it stops ⌘D. Only a single copy can be
  dragged off its frame; several stay inside it, as a multi-pick move does.
  The iframe runtime hit-tests the pointer in browser paint order and measures CSS layout
  size separately from transformed bounds. Pending pointer events are buffered until its
  reply, so fast drags and cancellation remain reliable. `src/lib/drawingMove.ts` preserves markup and translates coordinates when
  moving drawings into, between, and out of frames. Transfers save the destination before
  removing the source and use one undo entry; a failed prerequisite leaves the original intact.
  Rollback keeps a detached copy if its content, name, geometry, page, or flags changed after creation.
- A selected element inside a frame is dressed the way Paper draws a selection: a one-pixel
  outline, a square grip in each corner, grabbable unmarked edges, and a `W × H` badge underneath
  (`ElementResizeHandles.tsx`; geometry in `src/lib/elementResize.ts`). A drag opens the runtime's
  style gesture (`styleGesture` begin / commit / cancel in `frameBridge.ts`), previews inline
  `width` / `height` in the live document on every move and commits once on release as a discrete
  undo step, the same properties the Design panel's Size fields write. Pulling a west or north
  side outward still grows the box (flow layout places the element; the drag changes its size,
  never its place). Deltas are measured from the computed size, so a content-box element keeps
  its padding, divided by the element's render scale, and re-anchored while a pinch owns the
  finger. Shift keeps the aspect ratio (letting go puts the other axis back); Esc, or the grips
  leaving mid-drag, cancels. The runtime's hit info carries `sizable` and `locked`, so inline
  text runs, rotated or skewed elements, locked layers, locked frames and the Comment tool get no
  grips. An edit is not an interaction: while the runtime morphs in a new version of the html,
  applies any style (Design panel values, rotation and flip, nudges) or holds a style gesture
  open, an adopted sheet (`holdStill` / `releaseStill`) sets `transition: none !important` on
  everything from a cascade layer, which outranks a design's unlayered `!important` (an inline
  `!important` transition still wins), so an element under
  `transition: all` jumps to its new box, tracks the pointer, and is outlined at the size it
  settles at; the design's own transitions are back once the edit lands.
  `tests/elementResize.fast.test.ts` covers the geometry and `tests/elementResize.browser.test.ts`
  drags the grips in Chromium.
- A selected frame wears the same furniture as a selected element (`FrameResizeHandles.tsx`,
  geometry in `src/lib/frameResize.ts`): a grip in each corner, grabbable edges, a two-pixel
  ring, all in screen px at every zoom, and a `W × H` badge under the frame in the label layer.
  A west or north pull moves that edge and keeps the far one still; Shift keeps the ratio; the
  dragged edges snap to neighbours and guides (`snapFrame` takes the handle). Frames go down to
  1×1 (`MIN_FRAME_SIZE`, also the Inspector's floor). `tests/frameResize.fast.test.ts` covers the
  geometry, `tests/frameResize.browser.test.ts` drags the grips in Chromium.
  ⌥ on a frame's grip resizes it from its centre (no snapping while held), and an edge grip with the ratio kept (Shift, or an image's locked one) grows the other axis about the opposite edge's centre. A pasted image
  (a standalone `<img data-doop-drawing="image">` shell) resizes in three ways (`src/lib/imageCrop.ts`): a
  plain drag keeps its proportions and scales the whole picture, ⌃ on a Mac squishes it (`object-fit: fill`,
  from any grip; the grips swallow ⌃-click's context menu), ⌘ (Ctrl elsewhere) crops it, the picture keeping
  its size and place on the canvas (in the frame's own axes when it is turned) while the edges cut it or uncover
  more. The `<img>` box is percentages of the shell and the document clips it; only a squish changes how it
  fits its picture, stretching the picture's own drawn box (`pictureBox`). While dragging, the frame's
  document is hidden and a plain `<img>` with the image's own styles shows each move (`flushSync` with the
  store's resize, so a crop is never drawn against the old size); the markup is written once at the release,
  and the stand-in stays until the document shows it.
  Images (`<img>` layers, CSS background fills and standalone pasted image shells) also have an interactive crop
  mode (`ImageCropEditor.tsx`, #637): double-clicking an image or picking Crop in the Image popover's Sizing menu
  (`ImageFill.tsx`; any other sizing there drops the crop) shows the whole picture faded around
  its box, dragging pans it, dragging handles scales or crops it (writing `object-fit: cover` + `object-position`
  and `object-view-box: inset(...)` for `<img>`, `background-size` + `background-position` for backgrounds, or
  percentage shell coordinates for standalone pasted images), Enter, Save or clicking outside applies as one undo step,
  and Esc or Cancel discards. A panned picture snaps to the box's centre (Alt bypasses); the bar's zoom is a `Slider`. Tests: `imageCrop.test.ts`, `imageCrop.browser.test.ts`.
  The frame Inspector's X / Y / W / H are the same `NumberField` the element panel uses
  (`src/components/ui/property-field.tsx`): the field's icon is the drag handle, the unit when it
  has none (`useValueScrub`, `data-scrub`; Shift ×10, Alt ×0.1, Esc cancels) and ↑/↓ nudge. A click on the
  handle or the unit that does not drag selects the value to be typed over, as a click on the glyph of a number
  in the Tokens panel does. A drag
  previews every step through `patchFrameLocal` and, through `PropertyScrubContext`, commits once
  on release as one discrete undo step and one PATCH; Esc puts the frame's box back and saves
  nothing. A field given `slider={[min, max]}` (element and fill opacity, corner radius) is also a
  slider (`useValueSlide`). Corner radius shows a track and thumb on hover. Percentage fields show only the
  number and unit. Dragging across a field moves the value by the share of the width travelled (never jumping to the
  pointer); a click still types, mouse and pen only. What was typed shows until the panel has read the layer again
  with that edit in it, then the layer's value does, also when it is the one from before (`PropertyReadContext`).
  Tests: `inspectorScrub.test.tsx`, `valueScrub.test.tsx`, `valueSlide.test.tsx`, `propertyField.test.tsx`,
  `elementPanel.browser.test.ts`, `components.browser.test.ts`.
- Frame fill (`FrameFillSection` in `Inspector.tsx`, `rootFill` in `src/frame-runtime/inspect.ts`): the frame
  Inspector has a Fill section, as a Figma frame does, and it is the element panel's own
  (`src/components/element/FillSection.tsx`: color, opacity, token binding, image fill). It edits the
  background of the root element that paints the frame, read live through `doop:root-fill`:
  `<body>`, whose paint covers the whole frame while `<html>` has none, unless `<html>` is painted
  and the body is not, or covers under half the frame (a centred column). It is read again after every
  change of the document, as the element panel is (`src/hooks/use-frame-reads.ts`). Until the frame
  answers the section says so. Writes are ordinary runtime
  style edits (`readFrameFill` with a patch returns the updated fill in the same reply),
  saved and undone like any other. While changes are saving, the Status menu explains why approval
  is disabled so the inspector fields stay in place. Not shown for a locked frame or a standalone shape. Tests:
  `frameFill.browser.test.ts`.
- Background fills (`src/components/fill/`): frames and single HTML layers share a front-to-back stack.
  Plus adds white to an empty stack or a translucent black overlay to a painted one and opens the new fill's
  picker to choose its type. Minus removes one row.
  Solid fills and gradient stops use the same `ColorPicker` as the other inspector swatches and token editor.
  The picker remembers the last format (Hex, RGB, HSL, HSB or CSS). Switching formats leaves the paint intact.
  Pick a page swatch, sample the screen where supported, or search, create and bind color tokens from Libraries.
  Editing RGB keeps the original opacity. A CSS value with an alpha channel sets both.
  Drag a grip to the nearest gap (the line switches at row centres) or focus it and use the up and down arrows.
  Solid colours and each fill's opacity edit inline. Image and gradient opacity below 100% uses
  `-webkit-cross-fade` against a transparent gradient where supported, keeping source sizing and stop alphas.
  The swatch opens Solid, Gradient and Image controls. A new image takes effect after a successful upload or
  a checked HTTP(S) link. Use image link opens a blank field, keeping stored URLs out of the panel.
  Crop is available for a single CSS image and for native images. An `<img>` keeps its own source above
  its CSS backgrounds. SVG paint and multi-selection retain their own controls.
  The gradient preview sets a linear angle or a radial or angular (CSS conic) centre. You can rotate the gradient,
  choose a radial shape, edit its CSS and set the layer blend mode. During a drag the editor sends the latest
  sample once per animation frame and flushes any pending change on release. Edit stops on the ramp
  or in their rows. Arrow keys move the focused stop, with a burst counting as one undo. One stop remains a
  gradient. Inline colour tokens and wide-gamut values survive geometry edits. The hex field approximates them
  in sRGB. Unsupported CSS has its own row and stays intact until that row is removed or replaced.
  `stack.ts` maps a plain bottom solid to `background-color`. Higher solids and solids with image settings
  use two identical implicit gradient stops. CSS image settings travel with each row, including when a short
  list repeats across layers. Switching a gradient to solid multiplies the selected stop's alpha by the
  layer opacity. Switching back uses that colour as the first stop. Images and gradients share layer opacity.
  A new image starts centred at cover size unless the row already has custom settings.
  When a variable supplies a list of sizes, reordering writes the resolved sizes in the new order.
- Frame rotation (`shared/frameRotation.ts`, `src/lib/frameRotate.ts`): a selected frame wears a
  zone just outside each corner (`data-frame-rotate-handle`, 18 screen px, clear of the corner
  grip) that shows Figma's curved double-arrow cursor, turned to curve around its corner and with
  the frame's own rotation (`rotateCursor`, tagged `data-cursor="rotate"`). A drag there turns the
  frame about its centre with the pointer (`startFrameRotation` in `frame/frameRotation.ts`; Shift snaps to 15°,
  Esc puts it back), broadcast live as `frame:drag`'s `rotation` and saved once on release as one
  discrete undo step. `Frame.rotation` is degrees clockwise about the centre, stored in
  `frames.rotation` (migration `0048_frame_rotation`) normalised to (-180, 180] with 0 unset;
  `x`/`y`/`width`/`height` stay the unrotated box and the wrapper carries `rotate()`, so the
  frame's name, grips and pins turn with it. The Inspector's Layout group has the rotation field (Lucide's `Angle` icon), the
  size badge sits under the turned bounds, and a press inside a turned frame
  is turned back into design px (`unrotatePoint`, `frameDesignPoint` for the element move hook and the
  path editor's `frameTurnMatrix`) before the runtime is probed; the frame's own grips pull along
  its axes with the far corner held still (`keepAnchorTurned`) and do not snap while turned. MCP `update_frame`
  takes `rotation` through `server/canvas/pageTools.ts` (normalisation and page validation), and
  `get_canvas` lists it when set; copy, paste and duplicate
  (`frameClipboard.ts`) carry it. A drawing dragged in, out of or between turned frames lands
  through `turnedDropRect` (its centre carried through each frame's turn), and a turn whose frame,
  page or canvas goes mid-drag ends unsaved. Not yet turned: marquee selection,
  snapping and exports read the unrotated box. Tests: `frameRotation.fast.test.ts`,
  `frameMutations.server.test.ts`, `frameRotate.browser.test.ts`.
- Element rotation (`src/lib/elementRotate.ts`): an element inside a frame wears the same rotate
  zones (`data-rotate-handle` in `ElementResizeHandles.tsx`); a drag there turns it about its centre
  through the runtime's `rotate` geometry edit inside a style gesture (preview per move, one
  discrete save on release, Shift snaps to 15°, Esc cancels), the same way the Design panel's
  Rotation field sets it. The runtime reports an element's own turn (`ownRotation`: its `rotate`
  plus a plain 2D `transform` angle; skew, flip and 3D stay out) and its box before that turn
  (`box`, via a uniform render scale read off the turned bounds) in hit info, `inspect` and
  `doop:locate`; `selectionBox` draws the outline, grips and zones on that box, centred on the
  bounds and turned with it, so a turned layer keeps its grips and resizes along its own axes
  (`derotateDelta`; no guide snapping while turned). `sizable` now admits the element's own turn
  and still refuses a turned, skewed, 3D or nonuniformly scaled ancestor; unsupported transforms
  use the axis-aligned rendered bounds for the selection outline. Tests: `elementRotate.fast.test.ts`,
  `elementRotate.browser.test.ts`, the turned cases in `elementResize.browser.test.ts`.

## Tests

- `tests/drawing.test.ts` covers geometry, serialization and persistence. Four browser files
  exercise the toolbar and gestures in Chromium on one shared page setup (`tests/drawingPage.ts`):
  `drawingShapes.browser.test.ts` (the tools, Bézier paths, text, mobile input),
  `drawingMove.browser.test.ts` (dragging and copying layers, cancellation),
  `drawingReorder.browser.test.ts` (groups, reparenting, reordering, delayed hit-test replies) and
  `drawingGeometry.browser.test.ts` (transformed shapes, stacking, canvas comment pins and reply
  fields). They are separate files so vitest's workers and CI's two browser jobs can share them
  out (vitest assigns a file to a shard by the hash of its path).
  `tests/drawingMove.test.ts` covers transfer persistence, locks, failed saves and rollbacks,
  creation queued with transfers, and undo/redo. Browser regressions cover transformed shapes,
  stacking contexts, covered shapes, and delayed hit-test replies.
