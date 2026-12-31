# Ruler Guides Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ruler guides can belong to a frame, Alt shows the distance to a guide, and agents can read guides.

**Architecture:** `CanvasGuide` gets an optional `frameId`; with it, `at` counts from that frame's top-left. One pure
helper in `shared/guides.ts` turns stored guides into what is drawn, for the editor and for agents alike. A frame's
page is always taken from the frame, so a frame guide's own `pageId` is never used to decide where it shows.

**Tech Stack:** TypeScript, React, Zustand, Express, zod, Vitest. No migration: `canvases.guides` is jsonb.

**Spec:** [ruler-guides.md](ruler-guides.md)

## Global Constraints

- Guides stay in `canvases.guides`, written one per request, at most `MAX_GUIDES` per canvas.
- A guide write is not a canvas or frame edit: no `updatedAt`, activity or sign-off change.
- Frame-backed and actor-backed canvases behave the same.
- Agent text says "ruler guides", never just "guides" (style guides are a different thing).
- Follow the `clean-code:typescript` skill and `.context/CODESTYLE.md`; default to no comments.
- Run only the tests the change affects. Work on branch `feat/ruler-frame-guides`.

## Review Focus

1. A guide saved before this change (no `frameId`) still draws full length, snaps and can be dragged (Task 1).
2. Delete a frame, undo: its guides come back on the recreated frame's new id (Task 4).
3. Delete a page whose frames have guides, undo: the guides return, with no "could not be put back" toast (Task 4).
4. A teammate deletes the frame while you drag a guide onto it: the save is refused and the guide goes back (Task 1).
5. A press or Delete on a frame guide acts on the stored guide, so it does not jump by the frame's offset (Task 3).

---

### Task 1: Frame ownership in the data and on the server

**Files:**

- Modify: `shared/types.ts` (`CanvasGuide`), `shared/guides.ts`, `shared/api/pages.ts`, `src/lib/api.ts` (`putGuide`),
  `server/canvas/routes/pages.ts`, `server/canvas/canvasSettings.ts` (`setPages`), `server/canvas/store.ts`
  (`deleteFrame`), `server/canvas/canvasCopies.ts` (`planPageCopy`, `duplicateCanvas`)
- Test: `tests/guides.server.test.ts`

**Interfaces:**

- Produces: `CanvasGuide.frameId?: string`; `sameGuide` compares it; `PUT .../guides/:guideId` takes
  `frameId?: string`.

- [ ] **Step 1: Write failing server tests** (use the file's `put` helper and `Client`)
  - `keeps the frame a guide belongs to`: PUT `{ pageId, axis: 'v', at: 48, frameId }`, reload the canvas, expect
    `guides[0]` to equal it. A guide PUT without `frameId` has no `frameId` key.
  - `refuses a frame that is not on the canvas`: `frameId: 'nope'` and a frame id of another canvas both answer 400.
  - `removes a deleted frame's guides`: delete the frame; only the canvas guide is left.
  - `copies frame guides with a page and a canvas`: after page duplicate, the copy has a guide whose `frameId` is the
    copied frame's id and `at` 48; after canvas duplicate the same, with no guide naming a source frame.
  - `keeps a frame guide when its frame has left the page the guide was made on`: move the frame to page two, delete
    page one, the guide survives.
- [ ] **Step 2:** `bunx vitest run tests/guides.server.test.ts` — the new tests FAIL.
- [ ] **Step 3: Implement**
  - Route: with `frameId`, refuse 400 `'frame not found'` unless `store.getFrame(frameId)?.canvasId === canvas.id`.
  - `store.deleteFrame`: `remember(c, ['guides'])` and filter out `guide.frameId === frameId`, inside the same
    boundary, so a rolled-back delete restores them. This one place covers people, agents and actor canvases.
  - `setPages`: keep every guide with a `frameId`.
  - `planPageCopy`: copy canvas guides by `pageId`, frame guides by `frameIds.has(guide.frameId)` with the mapped id;
    both get the new `pageId`. `duplicateCanvas`: remap `frameId`, drop guides of frames not copied.
- [ ] **Step 4:** `bunx vitest run tests/guides.server.test.ts tests/storePages.test.ts tests/actorPageCopy.test.ts`
      and `bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(canvas): let a ruler guide belong to a frame`

### Task 2: Placement rules (pure)

**Files:**

- Modify: `shared/guides.ts`
- Test: `tests/snapGuides.fast.test.ts`

**Interfaces:**

- Produces, in `shared/guides.ts`:
  - `type GuideFrame = Pick<Frame, 'id' | 'x' | 'y' | 'width' | 'height' | 'rotation'>`
  - `interface PlacedGuide { guide: CanvasGuide; axis: 'v' | 'h'; at: number; span: { from: number; to: number } | null }`
    (`at` and `span` in canvas px; `span` null for a canvas guide)
  - `placeGuides(guides: readonly CanvasGuide[], pageId: string | null, frames: readonly GuideFrame[]): PlacedGuide[]`
    (`frames` are the page's visible frames)
  - `frameOffset(guide: CanvasGuide, frame: GuideFrame): number | null` — `at` from the frame's top-left, or null when
    the guide is not on the frame: rotated frame, or outside `0..size`; for a canvas guide, its crossing position
  - `ownGuide(guide: CanvasGuide, under: GuideFrame | undefined): CanvasGuide` — a guide in canvas px becomes the
    frame's (`frameId`, frame-local `at`) when `under` is unrotated and `0 <= local <= size`; else unchanged

- [ ] **Step 1: Write failing tests**, with frame `{ id: 'f', x: 100, y: 200, width: 400, height: 300 }`
  - `placeGuides` of `{axis:'v', at:48, frameId:'f'}` → `at: 148`, `span: {from: 200, to: 500}`; of `axis:'h', at:10`
    → `at: 210`, `span: {from: 100, to: 500}`; a canvas guide of the page → same `at`, `span: null`; of another page
    → dropped; a frame guide whose frame is absent, rotated 10, or `at: 401` → dropped.
  - `ownGuide` of `{axis:'v', at:148}` over `f` → `{..., at: 48, frameId: 'f'}`; over nothing, over a rotated frame,
    or at 99.5 → unchanged, no `frameId`.
  - `frameOffset` of canvas guide `{axis:'v', at:148}` → 48; `at: 50` → null.
- [ ] **Step 2:** `bunx vitest run tests/snapGuides.fast.test.ts` — FAIL, not exported.
- [ ] **Step 3: Implement** the four exports. Round with `roundGuidePosition`.
- [ ] **Step 4:** same command — PASS.
- [ ] **Step 5: Commit** `feat(canvas): place frame guides`

### Task 3: Drawing, dragging and snapping

**Files:**

- Modify: `src/lib/guides.ts`, `src/components/Rulers.tsx`, `src/lib/snap.ts`, `src/components/frame/useFrameDrag.ts`,
  `src/components/frame/elementMove/startElementMove.ts`, `src/components/ElementResizeHandles.tsx`,
  `src/components/CanvasDrawing.tsx`, `src/lib/store.ts` (the page-change filter drops canvas guides only)
- Test: `tests/rulers.browser.test.ts`, `tests/guideEdits.test.ts`

**Interfaces:**

- Consumes: Task 2.
- Produces:
  - `visibleGuides(s?): PlacedGuide[]` — same switches as today, through `placeGuides`
  - `snapGuidesFor(frameId: string | null): Pick<CanvasGuide, 'axis' | 'at'>[]` — canvas guides, plus that frame's
    guides when `frameId` is given
  - `snap.ts` functions take `readonly Pick<CanvasGuide, 'axis' | 'at'>[]`

- [ ] **Step 1: Write failing tests**
  - browser: dragging from the left ruler onto a frame saves `{ frameId, at: <x from frame left> }`; the line's box
    then equals the frame's top and height; releasing on empty canvas saves no `frameId` and spans past the frame.
  - browser: dragging the frame moves the line with it and sends no guide request.
  - browser: a click on a frame guide then Delete removes that guide; a press-and-release on it sends nothing.
  - unit: `snapGuidesFor(null)` leaves frame guides out; `snapGuidesFor('f')` has them at canvas `at`; a store page
    update keeps a frame guide whose stored `pageId` is gone.
- [ ] **Step 2:** `bunx vitest run tests/rulers.browser.test.ts tests/guideEdits.test.ts` — FAIL.
- [ ] **Step 3: Implement**
  - `GuideLines`: draw from `span`, else `GUIDE_REACH`. Select with an equality on `guide`, `at` and `span`, so an
    unrelated frame edit does not redraw. Drag and Delete receive `placed.guide`.
  - `trackGuide`: while moving, the local guide is a canvas guide (full length). On release it becomes
    `ownGuide(current, frameAtPoint(canvas, pageId, pointerWorld))`. The badge counts from the frame under the
    pointer, else the selection, else the origin.
  - Snapping: `useFrameDrag` uses `snapGuidesFor(null)`; element move, element resize and drawing use
    `snapGuidesFor(<the frame>.id)`. Guide-drag snapping to frame edges stays as it is.
- [ ] **Step 4:** same command, plus `bunx vitest run tests/frameDragUpdates.browser.test.ts
  tests/drawingMove.browser.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(canvas): draw frame guides inside their frame`

### Task 4: Undo and duplicate carry guides

**Files:**

- Modify: `src/lib/history/frameCommands.ts` (`acceptFrame`, `remapId`), `src/lib/history/pageCommands.ts`
  (`guidesLeaving`), `src/lib/frameClipboard.ts` (`duplicateFrames`), `src/lib/guides.ts`
- Test: `tests/guideEdits.test.ts`

**Interfaces:**

- Produces: `copyFrameGuides(canvasId: string, fromId: string, toId: string, reuseIds: boolean): Promise<void>` in
  `src/lib/guides.ts`. It PUTs each locally held guide of `fromId` under `toId`; `reuseIds` keeps the guide ids
  (undo) instead of minting new ones (duplicate). It records no history entry of its own.

The client never prunes a deleted frame's guides: they are not drawn without the frame, and undo reads them.

- [ ] **Step 1: Write failing tests**
  - undo of a frame delete PUTs the same guide id with the new `frameId`, and an older guide-move entry undoes
    against the new id.
  - duplicating a frame with one guide PUTs one new id with the copy's `frameId` and the same `at`.
  - `guidesLeaving` returns no frame guide.
- [ ] **Step 2:** `bunx vitest run tests/guideEdits.test.ts` — FAIL.
- [ ] **Step 3: Implement**: `acceptFrame` calls `copyFrameGuides(..., true)` with the old id before `remapId`;
      `remapId` rewrites `before.frameId` / `after.frameId` of guide entries; `duplicateFrames` calls it with `false` for
      each fulfilled result, matched to its source by index. Failures report through `tellEditFailed`.
- [ ] **Step 4:** same command — PASS.
- [ ] **Step 5: Commit** `feat(canvas): keep frame guides through undo and duplicate`

### Task 5: Alt distance to a guide

**Files:**

- Modify: `src/lib/measure.ts`, `src/components/MeasureOverlay.tsx`
- Test: `tests/measure.fast.test.ts`, `tests/rulers.browser.test.ts`

**Interfaces:**

- Consumes: `visibleGuides()`.
- Produces: `measureToGuide(selection: MeasureRect, guide: { axis: 'v' | 'h'; at: number }): Measurement`

- [ ] **Step 1: Write failing tests**, selection `{ x: 100, y: 100, width: 200, height: 100 }`
  - `v` at 40 → one `x` line 40..100 at y 150; `v` at 360 → 300..360; `v` at 150 → 100..150 and 150..300;
    `v` at 100 → one line 100..300; `h` at 260 → one `y` line 200..260 at x 200.
  - browser: frame selected, Alt held, pointer on a canvas guide → a `[data-measure-distance="x"]` label with the gap;
    pointer away → the frame-to-frame reading as before.
- [ ] **Step 2:** `bunx vitest run tests/measure.fast.test.ts tests/rulers.browser.test.ts` — FAIL.
- [ ] **Step 3: Implement**: in `measureAt`, first look for a visible guide within `4 / zoom` of the pointer and inside
      its span. With frames selected, measure their bounds in canvas px. With elements selected, take `reply.rects` from
      `measureElement` and the guide in that frame's design px (`at - frame.x` / `frame.y`), `within: frame`; in a rotated
      frame fall through to today's reading.
- [ ] **Step 4:** same command — PASS.
- [ ] **Step 5: Commit** `feat(canvas): measure from the selection to a ruler guide`

### Task 6: Agents read guides, and docs

**Files:**

- Modify: `shared/guides.ts`, `server/agents/canvasOverview.ts`, `server/agents/mcp/tools/frames.ts` (`get_frame`),
  `server/agents/mcp/tools/inspection.ts`, `server/agents/resident/toolHandlers.ts` (`inspect_frame`,
  `get_frame_html`), `server/agents/mcp/tools/canvases.ts` (description), `server/agents/guide.ts` (one bullet),
  `.context/reference/editor.md`, `.context/reference/agents.md`, `.context/plans/INDEX.md`
- Test: `tests/residentCanvasReads.test.ts`, `tests/guides.server.test.ts`

**Interfaces:**

- Produces, in `shared/guides.ts`:
  - `type AgentGuide = ({ x: number } | { y: number }) & { canvas?: true }`
  - `frameRulerGuides(guides: readonly CanvasGuide[], frame: GuideFrame & { pageId: string }): AgentGuide[]` — the
    frame's own guides, and with `canvas: true` the page's canvas guides that cross it, all from its top-left
    (through `frameOffset`)
  - `canvasRulerGuides(guides: readonly CanvasGuide[]): (({ x: number } | { y: number }) & { pageId: string })[]`

- [ ] **Step 1: Write failing tests**
  - `get_canvas` (all three views except `pages`) lists top-level `rulerGuides` for canvas guides (only the asked
    page's with `page_id`), and `rulerGuides` on each frame that has some; no key when there are none.
  - reading a frame at x 100 with its own `v` guide at 48 and a canvas `h` guide crossing it answers
    `[{ x: 48 }, { y: <at - frame.y>, canvas: true }]`, on the full read and on a `query` read.
- [ ] **Step 2:** `bunx vitest run tests/residentCanvasReads.test.ts tests/guides.server.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Add the field where each read builds its answer, not inside `frameSummary`, which write
      tools also use. Guide bullet: "Ruler guides people placed show as `rulerGuides`: `x` is a vertical line, `y` a
      horizontal one, from the frame's top-left on a frame and in canvas coordinates at the top level. Align to them when
      asked; you cannot move them."
- [ ] **Step 4:** same command, plus `bunx vitest run tests/agentToolParity.test.ts`, `bun run typecheck`,
      `bun run lint`, `bun run knip`, `bun run doc-lint` — PASS.
- [ ] **Step 5:** Update the two reference pages to say how it works now, then delete both plan files and their index
      entry. **Commit** `feat(agents): let agents read ruler guides`

### Task 7: A dragged guide snaps to what is in the frame

Runs after Task 3.

**Files:**

- Modify: `src/frame-runtime/protocol.ts`, `src/frame-runtime/hit.ts` (and the runtime's message handler),
  `src/lib/frameBridge.ts`, `src/components/Rulers.tsx`, `src/lib/snap.ts`
- Test: `tests/snapGuides.fast.test.ts`, `tests/rulers.browser.test.ts`

**Interfaces:**

- Consumes: Task 3's `trackGuide`; `SNAP_PX`; `useStore.setSnapGuides`.
- Produces:
  - `snapBoxes(frameId: string): Promise<MeasureRect[]>` in `frameBridge.ts`, answered by a `doop:snap-boxes`
    request: the design-px boxes of the frame's visible elements (not `html`/`body`, not zero-sized), at most 500
  - `snapGuideAt(at: number, axis: 'v' | 'h', boxes: readonly Rect[], zoom: number): { at: number; box: Rect | null }`
    in `snap.ts`: the nearest start, centre or end of a box within `SNAP_PX / zoom`, else `at` with `box: null`

While a guide is dragged over an unrotated frame it snaps to that frame's edges and centre and to the edges and
centre of the elements in it; elsewhere it snaps to frames as before. The nearest target wins. The result is a whole
px. The snap line covers the box it caught, so the person sees what it is aligned to. Alt drags freely. Boxes are
read once per frame per drag; a reply that arrives after the drag ended is dropped.

- [ ] **Step 1: Write failing tests**
  - `snapGuideAt(45, 'v', [{ x: 48, y: 0, width: 100, height: 20 }], 1)` → `at: 48` with that box; at 96 → 98 (centre);
    at 150 → 148 (end); at 30 → 30, `box: null`; at zoom 4, 45 stays 45.
  - browser: dragging from the left ruler to within 8 screen px of a text element's left edge saves that edge and shows
    a `[data-snap-guide]`; with Alt held it saves the pointer's position; releasing clears the snap line.
- [ ] **Step 2:** `bunx vitest run tests/snapGuides.fast.test.ts tests/rulers.browser.test.ts` — FAIL.
- [ ] **Step 3: Implement** as above.
- [ ] **Step 4:** same command and `bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(canvas): snap a dragged guide to the elements in a frame`
