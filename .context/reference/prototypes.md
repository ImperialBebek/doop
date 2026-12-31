# Clickable prototypes

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

Frames become a clickable flow: an element says what happens when it is clicked (or hovered,
pressed, keyed, or after a delay), the player runs those interactions full screen, and the editor
wires them up visually. Code: `shared/prototype.ts` (model, parser, canonical writer, HTML
scanner; the frame runtime bundles the same parser), `src/frame-runtime/proto.ts` (triggers inside the frame),
`src/components/PrototypePlayer.tsx`, `src/components/player/` (`usePlayerFlow` holds the screens and overlays) and
`src/lib/prototypePlayer.ts` (player), `src/components/InteractionsPanel.tsx`,
`PrototypeOverlay.tsx` and `PrototypeAnchorPreview.tsx` (editor), `server/agents/prototypeTools.ts` and
`server/canvas/prototypeIndex.ts` (`get_prototype`, `set_prototype_start`).

## Data model

Interactions live in the frame HTML as data attributes on the element that triggers them. They
persist, sync, version and export with the frame, and agents author them with the ordinary HTML
tools; there is no interaction table or protocol message.

| attribute              | values                                                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data-doop-on`         | `click`, `hover` (pointer enters), `press` (pointer down; release reverts), `delay:<ms>` (after the frame is shown, at most 600000), `key:<Key>`                                        |
| `data-doop-action`     | `navigate:<frameId>`, `section:<pageId>/<sectionId>`, `back`, `overlay:<frameId>`, `swap-overlay:<frameId>`, `close-overlay`, `scroll-to:<css selector>`, `url:<http(s) url>` (new tab) |
| `data-doop-transition` | `instant` (default), `dissolve`, `slide-left`, `slide-right`, `slide-up`, `slide-down`, `push-left`, `push-right`                                                                       |
| `data-doop-duration`   | milliseconds, default 300, capped at 5000                                                                                                                                               |

Overlay settings, read only on an `overlay:` or `swap-overlay:` interaction (`OverlaySettings`,
always resolved on `Interaction.overlay` for those actions):

| attribute                         | JSON key       | values                                                                                                                               |
| --------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `data-doop-overlay-position`      | `position`     | `center` (default), `top-left`, `top-center`, `top-right`, `bottom-left`, `bottom-center`, `bottom-right`, `anchor` (to the trigger) |
| `data-doop-overlay-offset`        | `offset`       | `x,y` design px from the trigger's top-left to the overlay's, `anchor` only; default `0,0`, clamped to ±10000, rounded               |
| `data-doop-overlay-close-outside` | `closeOutside` | `true` (default) or `false`                                                                                                          |
| `data-doop-overlay-backdrop`      | `backdrop`     | `true` or `false`; default `true` for `center`, `false` for every other position                                                     |

A flag also reads as on when the attribute is bare (`data-doop-overlay-backdrop`); the JSON form
takes booleans, and `offset` as `"x,y"`, `[x, y]` or `{ "x": 0, "y": 40 }`. Close-outside has one
default, true, because a click on the scrim always closed a centred overlay and a dropdown
expects it too. The backdrop default follows the position, so every
overlay written before these settings still opens centred over a scrim that closes it.

`key:` takes a `KeyboardEvent.key` (`ArrowRight`, `Escape`, `Enter`; `Space` means the space bar).
Several interactions on one element use the JSON form,
`data-doop-interactions='[{"on":"click","action":"navigate:abc","transition":"dissolve"}]'`
(`on`, `action`, optional `transition`, `duration` and the overlay keys above). An element may carry both forms; the
single form is read first. `parseInteractions` drops every invalid entry rather than repairing it:
an unknown trigger, action or frame-id shape, a `url:` that is not http or https. Unknown
transitions, bad durations and bad overlay settings fall back to the defaults.

**Canonical form** (what the editor writes, `interactionAttributes`): one interaction is the
single-attribute form, with transition, duration and each overlay setting omitted at its default
(the backdrop's being its position's); two or more are
the JSON form. A write removes every attribute of the other form, so an edited element never
carries both.

**Flow start.** `CanvasPageInfo.startFrameId` names the frame a page's flow starts on (one per
page). It is set only through `PUT /api/canvases/:id/pages/:pageId/flow-start` (`{ frameId |
null }`) or the `set_prototype_start` tool; page-list saves (`PUT .../pages`, `set_canvas_pages`)
keep the server's value. Without a start, or when the start frame is gone, the flow starts on the
page's top-left visible frame (`flowStartFrame`).

**Copies.** A page or canvas copy rewrites `navigate:` / `overlay:` / `swap-overlay:` targets and `startFrameId`
through its old-to-new frame ids (`remapFrameTargets`), so the copied flow plays on the copies.
Page and section copies also remap internal section destinations, including links inherited from a main component.
Links outside the copied branch keep their targets.

**Inert outside the player.** The frame runtime ignores the attributes until the parent sends
`doop:proto { on: true }`, which only the player does; text-edit mode also suppresses them. On the
canvas a click therefore still selects. The attributes have no effect on PNG/JPG/PDF exports.

## Player

`PrototypePlayer` runs over the editor (`PresentMode`) and as a page of its own, under the desktop tab strip
(`--app-inset`), its controls in a bar above the screens, never over the design. A screen stays live: it re-posts its
frame's HTML when the store updates it.

**Section navigation.** The editor can play selected sections. A shared link to
`/c/<canvasId>/proto?page=<pageId>&section=<sectionId>` opens the section under the canvas's access rules.
The player remembers the last screen visited in each section and its ancestors until restart or exit.
Overlays and press previews leave that memory alone. A section link or menu jump rechecks membership
after the page HTML arrives. If the previous screen has left, the player tries the page's flow start inside
the branch, then the first screen in reading order. Hidden frames and standalone shapes are skipped.
Missing or empty destinations show a notice and leave history alone. Back and Forward use the frames visited.

**Scaling** is the viewer's pick (`screenLayout`, remembered under `doop:proto-scaling`). Auto, the default, fits
ordinary screens whole and fits long pages to the width, never enlarging either. At a design width of 1024px or more,
a page is long when it is taller than it is wide. Narrower frames must exceed a 20:9 height-to-width ratio. Fit shows the
entire screen, never enlarged. Fit width and Fill can enlarge it, Actual size draws it at 100%, and Responsive gives the
document the player's own size. A screen larger than the player scrolls in the player's own scroller, except in Fill,
which crops it. A wheel no box of the screen can take is handed to that scroller (`doop:proto-wheel`, `wheelRelay.ts`),
since a gesture that began on the screen's document (one a little longer than its frame) stays there and the screen
stopped. Back restores the scroll position of that visit; a new visit starts at the top.

- Each screen boots the frame runtime, renders the HTML, then turns prototype mode on. Triggers
  post `doop:proto-action` with the parsed interaction; the player re-parses it
  (`sanitizeInteraction`) before acting, since a frame script could post anything. `scroll-to`
  runs inside the frame (from a press too); `url` opens a new tab with `noopener`. A live edit
  restarts the screen's `delay:` timers from the new HTML.
- **Hidden elements do not fire `key:` or `delay:`.** An element CSS hides (`display:none`,
  `visibility:hidden`, or `opacity:0` on it or an ancestor, read with `checkVisibility`) is
  skipped when a key comes in, and a delay reads it when it comes due, not when it was set, so a
  menu closed meanwhile does not fire and a toast that faded in does. Size does not count here: an
  empty `<div>` is the usual carrier of a key or delay.
- Navigation keeps a history stack (each visit a fresh document, the last 50). A move mounts the
  target beside the current screen, waits for it to render, then animates the two wrappers with
  the Web Animations API (`transitionFrames`). `back` plays the arriving transition in reverse.
  A navigation during a running animation snaps it to its end.
- Overlays open where their position says. `center` is centred in the stage at the base screen's
  scale, shrunk to fit 94% of the stage. An edge or corner position sits against that edge of the
  part of the base screen in view, at the base screen's scale (`overlayPlacement`). `anchor` puts
  the overlay's top-left at the trigger's top-left plus the offset: the runtime sends the
  trigger's design-space rect with `doop:proto-action` (`rect`, re-checked by `sanitizeRect`),
  and the player maps it through the sending screen's iframe (the base screen or an overlay).
  The runtime reports position changes while the overlay is open, including while its screen is
  covered. It follows the trigger's `data-doop-id` or HTML `id` through live reordering and keeps
  the last position while the trigger is hidden. An overlay with an unkeyed trigger keeps its last
  position after a live HTML edit, when the old DOM node may represent a different element. A swap retains its
  opening position when it replaces the screen that sent it.
  An anchored overlay may run past the screen's edges. Behind each overlay a layer covers the
  stage: the scrim when the backdrop is on, else clear. A click on it closes the top overlay when close-outside is
  on and does nothing otherwise; either way it never reaches the covered screen. A
  `close-overlay` closes the top one; `swap-overlay` replaces the top one (opening one when none
  is up), and the focus the replaced overlay held moves into the new one; navigating closes
  them all. Only the top
  screen is in prototype mode: a covered screen or overlay is switched off (its `delay:` timers
  stop, and restart when it is uncovered), the player drops any action it still sends, and a
  screen that comes to the top takes the focus over from the screen it covers, or back from an
  overlay that closed while it held the focus.
- `press` reverts (closes the overlay, swapped ones included, or goes back) on the next pointer release in any screen,
  while what it opened is still on top. The pressed screen reports that release even after the
  navigation has switched it off.
- Keys go to the topmost screen's runtime. Escape, wherever the focus is, goes to the frame's own
  scripts first: a screen relays it as `doop:esc` only once its whole dispatch is over (a timer
  in `keyRelay.ts`, since the design's listeners on document and window register after the
  runtime's), and not at all when a script called `preventDefault()` on it or stopped it before
  document, as an in-frame dropdown closing on Escape does. Otherwise it leaves the full screen the
  player entered, else comment mode, else closes an open overlay,
  else runs the screen's `key:Escape` interaction, else exits the player when it was opened over
  the editor. Escape pressed on the player itself skips the first step. On the canvas the relay
  stays immediate. While the player is open no key reaches the editor.
- A click that hits no interaction flashes every hotspot of that screen (as Figma's hotspot
  hints do); the toolbar's hotspot button flashes them on demand. The toolbar also has Back,
  Restart, a menu to jump to any frame, comments (C, [comments.md](comments.md)), scaling, full screen (F),
  open-in-new-tab and Exit. C and F go to the screen first: its own `key:c` or `key:f` wins.
- Under the screens, Figma's ‹ n / N › pager steps through the frames of the shown screen's page in reading order
  (`pagerPlace`); its strip is kept even with nowhere to step. A click on the space around the screens hides the bar and
  the pager, keeping their room so the screens stay put, and a click there or in their room brings them back.
- Full screen covers the tab strip. Escape and closing the player leave it if it began during playback; a window already
  in full screen when playback started stays there (`usePlayerFullScreen`).
- A mouse's Back and Forward buttons (`src/lib/sideButtons.ts`, `sideButtonStep` in `shared/prototype.ts`) never
  move the browser's history on a canvas, as in Figma: there it is the pages opened before (in the desktop app,
  the last tab). `CanvasPage` and the player refuse the step in the page's document (`takeSideButtons`), and the
  frame runtime in a frame's own (`proto.ts`: a text edit, a playing screen), on `mousedown`, `mouseup` and
  `auxclick` alike. In the player Back steps the prototype (closes an overlay, else one screen back)
  and Forward does nothing; on the full-page route Forward is the history's, and Back is too while an earlier
  screen is behind (by the entry's depth, which a reload and Restart keep, not the player's stack), leaving from
  the first screen in a browser but not in the desktop shell (`sideButtonMove` in `src/lib/prototypePlayer.ts`).
  A screen sends the step over a private port the player hands its runtime (`side-button`, as the editor's keys
  travel), never as a window message, so a design's script cannot move the page's history.

Entry points: the editor's Play button starts on the selected frame, or on the page's flow start
with nothing selected. `/c/<canvasId>/proto[?frame=<id>|?page=<id>]` (`PrototypePage`) is the
shareable full-page player. Its bare URL opens the first page. Both agent surfaces return a
`?page=` link in each `get_prototype` page and as the `prototype_url` of `set_prototype_start`,
so the same link follows a later change of flow start. It joins the canvas room like the editor, so the server's
`canAccessCanvas` gate decides who may open it (signed out, a canvas shared by link plays as a
view-only guest, like the canvas itself; a private one shows the sign-in form), and each navigation is a browser history
entry,
so the browser's Back and Forward walk the flow. Each entry's state records its frame and depth
(the opening entry included, whatever its URL), and `historyStep` turns a popstate into a reversed
Back or a jump by depth, so a flow that repeats a screen walks back and forward correctly.

## Editor

The tool rail's mode switch (Edit / Prototype / Comment, under a divider below the tools) and the
element panel's Prototype tab are the same mode (`store.prototypeMode`). Comment mode is the
Comment tool, so C picks it and Esc returns to Select in the previous Edit or Prototype mode. Phones
have room for Comment only in the strip; Prototype mode toggles from the Canvas actions sheet.

- **Interactions** (Prototype tab): the picked element's interactions, each with trigger, action,
  target (a frame, a section for Navigate, a selector or a URL), transition and
  duration. Each change rewrites the element's attributes through `saveFrameHtml`, one undo step.
  Locked layers and frames are read-only; script-created elements, which have no markup, say so.
  The Flow row makes the frame its page's start.
- **Overlay settings** (overlay and swap-overlay rows): a Position select, X / Y offset fields
  (anchor only), and Close-when-clicking-outside and Darken-the-background checkboxes, each one
  write and one undo step. A switch between overlay and swap keeps the settings. A backdrop still
  at its position's default follows the new position's when the position changes (so a centred
  modal turned into a dropdown loses its scrim), while one set by hand stays. Picking anchor
  opens the overlay just below the trigger (offset `0,<trigger height>`).
- **Anchor preview** (`PrototypeAnchorPreview`, world space, beside `PrototypeOverlay`): when the
  picked element has an anchored overlay, a translucent dashed box the size of the overlay frame
  sits at the trigger's top-left plus the offset, labelled with
  the frame's name and the offset. Dragging it sets the offset, one undo step a drag; a locked
  layer's box does not drag.
- **Connectors** (`PrototypeOverlay`, world space): every visible frame on the
  page reports its hotspots through `doop:proto-scan` (script-created ones included), each outlined
  with a thin dotted line. Every link is drawn while no frame is selected; with one selected, or an element picked in
  it, only the links into and out of it, as Figma does. An interaction that opens a frame on the page gets a connector
  into that
  frame from a hollow node beside the hotspot's edge. Every other one gets an action badge: a small
  solid blue square with a white glyph (Close overlay a boxed X, Back an arrow left, scroll an arrow
  down, a URL the external-link glyph, a frame on another page an arrow right, a missing frame an
  arrow right in the failure red), joined to the hotspot's node by a short curve. The badge has no
  text; what it does (or the target it names) is its accessible name. Badges, curves and nodes never
  take the pointer: a click on one reaches the design beneath. A node sits a few pixels
  outside its hotspot's right edge, clear of a label set tight to the box; when a neighbouring
  hotspot starts closer, it centres in the gap and shrinks to fit (`placeNode`). `layoutBadges` in
  `src/lib/protoLabels.ts` places the badges: just right of the hotspot and a little above its
  middle. Hotspots of one frame less than a badge apart that do the same thing (a modal's Cancel and
  primary button, both Close overlay) share one badge beside the rightmost. Each still draws its own
  node and curve into it: the rightmost a short bend, the others one smooth noodle that arcs over
  the hotspots between (each further-left one a little higher) into the upper part of the badge's
  left side. No two badges overlap: a badge tries the rows around its spot, then hops right past
  other hotspots in its way. Only when hotspots leave it no room does it sit over one, below its
  spot, still clear of the other badges. Badges and nodes stay the same size on screen at every
  zoom. The start frame wears a Start flag.
- **Hidden hotspots**: the canvas draws nothing for a hidden element, whatever is in
  focus: no box, no node, no connector and no badge. The scan leaves out an element CSS hides (as
  above), and one with no width or height whose interactions are all click, hover or press. Drawn,
  they would sit over whatever lies where they are (a closed menu's item over the card beneath it).
  Their interactions stay in the HTML, and the Prototype tab shows and edits them when the element
  is picked (from the layers list, say).
- **Drag to connect**: the picked element has a handle on its right edge; dropping it on another
  frame replaces the element's click interactions that open a frame (navigate, overlay or swap) with
  a navigation to that frame (one undo step). A drop on a section title or its bare background
  targets the section. Frames take priority over the background, then the innermost section wins.
  The page ID in the action is URI-escaped except for colons. Selecting sections shows the connections
  into and out of their branches.

## Agents

`PROTOTYPES` in `server/agents/guide.ts` documents the attributes, the overlay settings and
`swap-overlay`, and gives a dropdown recipe (the menu its own small frame, opened anchored below
its trigger with close-outside on and no backdrop; its items swap, open or close overlays). It
says plainly that menus, dropdowns and popovers are overlays, not in-frame scripts that show and
hide hidden elements; it is the guide's "Prototypes"
section and part of the resident agents' system prompt. `get_prototype` lists each page's start
and every interaction (an overlay's non-default settings as `overlay`, in attribute form),
flagging targets that are not on the canvas; `set_prototype_start` sets or
clears a page's start and rejects unknown frames and frames on another page. Both are implemented
once in `server/agents/prototypeTools.ts` and exposed over MCP and to the resident agents, both of which
pass a null `frame_id` to clear (the resident still takes the empty string it used to).
`tests/agentToolParity.test.ts` holds the resident tool set to the MCP server's: every MCP tool is
a resident tool, an equivalent, covered by the run's context, or a listed gap, and a tool on both
takes the same parameters, defined once (`server/agents/agentToolShapes.ts`), unless the test lists why not.

The `get_prototype` reader (`server/canvas/prototypeIndex.ts`) snapshots frame order, names, flow starts and documents
in one turn. One worker expands compact instances and scans changed documents in batches. A 16 MiB cache holds up to
8,192 encoded scan results keyed by the loaded document, including negative results. A rerender or reload gets a new
key.
Each report resolves target names and missing frames against its own snapshot. Section entries include
the parent, playable count, starting screen, action and prototype link. The report flags missing or empty section targets. Concurrent callers share a scan of the
same documents. Up to two revisions per canvas and eight scans overall can be pending. A scan has 30 seconds, including
queue time. The worker refuses more than 8,388,608 characters of indexed interaction data per report before the request
thread decodes it. The caller can retry when busy or on worker failure.

## Tests

`tests/prototype.test.ts` (parser, canonical form, scanner, flows, editor writes, player helpers),
`tests/prototypeMcp.test.ts` (tools), `tests/prototypeIndex.test.ts` (the reader), `tests/prototype.browser.test.ts`
(player navigation, back,
overlays and their settings, live edits, hotspot flash, Escape, connectors, hidden hotspots, action
badges, the anchor preview, inert edit mode), `tests/sideButtons.browser.test.ts`, `tests/protoLabels.fast.test.ts`
(badge layout, node placement) and `tests/interactionsPanel.browser.test.ts` (Prototype tab editing with undo, overlay
settings, a hidden element's interactions).
